// Command presets: checking a preset against a host's provider catalog, applying it to a composer,
// and comparing it with a running agent. Picking a command applies its preset to drafts only; a
// running agent's settings change only when the user asks from the preset notice.
//
// Applying: validate IDs against the catalog first (setters can accept unknown IDs or silently
// fall back), then await provider → model → mode → thinking, skipping fields that already match
// (even setting the same provider resets the model). Re-read `composer.agent` after each setter and
// verify the earlier fields. Never time out a setter: Paseo already bounds running-agent setter
// RPCs (60 s) and draft setters are local, so a plugin timeout would only race a late apply. Never
// roll back partial changes. Unlike setters, host and catalog reads are bounded with timeouts; they
// dispose their host clients and wait only for the requested provider via `snapshot()`.
import type { PluginComposer, PluginPaseoApi } from "@getpaseo/plugin/client";
import {
  PRESET_FIELDS,
  type Command,
  type PresetField,
  type PresetValues,
} from "../shared/commands";
import { errorMessage } from "../shared/errors";
import { requireCommand, type CommandStore } from "./command-store";
import { errorText, joinList } from "./settings/names";

type Providers = Pick<
  PluginPaseoApi["providers"],
  "snapshot" | "subscribe" | "listModels" | "listModes"
>;
type ProviderEntry = Awaited<ReturnType<Providers["snapshot"]>>["entries"][number];
type Model = NonNullable<ProviderEntry["models"]>[number];
type Mode = NonNullable<ProviderEntry["modes"]>[number];

const CATALOG_TIMEOUT_MS = 10_000;
/** How often a provider that is still loading is re-read, in case its update was missed. */
const LOADING_POLL_MS = 500;
const HOST_TIMEOUT_MS = 15_000;
export const AGENT_TIMEOUT_MS = 10_000;

/**
 * Rejects with `message` unless `promise` settles within `ms`. The read itself isn't cancelled, so
 * only wrap reads: a late result must not reach a setter or a send.
 */
export function withTimeout<T>(promise: PromiseLike<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    Promise.resolve(promise)
      .then(resolve, reject)
      .finally(() => clearTimeout(timer));
  });
}

export type HostClient = Awaited<ReturnType<PluginPaseoApi["hosts"]["client"]>>;

/**
 * A caller-owned client for `hostId`; pass it to `disposeHostClient` when done. Bounded, since
 * Paseo can hold the request while the host is unreachable; one that arrives late is disposed.
 */
export async function openHostClient(
  paseo: Pick<PluginPaseoApi, "hosts">,
  hostId: string,
): Promise<HostClient> {
  const pending = paseo.hosts.client(hostId);
  try {
    return await withTimeout(pending, HOST_TIMEOUT_MS, "the host didn't respond in time");
  } catch (error) {
    void pending.then(disposeHostClient, () => {});
    throw error;
  }
}

/** Releases a host client without waiting, so cleanup never holds a lock or masks an error. */
export function disposeHostClient(api: HostClient): void {
  void Promise.resolve()
    .then(() => api.dispose())
    .catch(() => {});
}

/** `provider`'s catalog on `hostId`; a host that can't be reached is reported as unverifiable. */
export async function loadHostCatalog(
  paseo: Pick<PluginPaseoApi, "hosts">,
  hostId: string,
  provider: string,
  /** Omit for host defaults. A pending directory lookup overlaps opening the host client. */
  options: { cwd?: string | Promise<string | undefined> } = {},
): Promise<ProviderCatalog> {
  let api: HostClient;
  try {
    api = await openHostClient(paseo, hostId);
  } catch (error) {
    return { status: "unverifiable", message: errorMessage(error) };
  }
  try {
    const cwd = await options.cwd;
    if (options.cwd !== undefined && !cwd)
      return { status: "unverifiable", message: "Couldn't read this agent's working directory" };
    return await loadProviderCatalog(api.providers, provider, cwd === undefined ? {} : { cwd });
  } finally {
    disposeHostClient(api);
  }
}

/** A provider's catalog, or why it couldn't be read. */
export type ProviderCatalog =
  | { status: "ready"; entry: ProviderEntry; models: readonly Model[]; modes: readonly Mode[] }
  /** The host lists the provider as missing, disabled, or not installed. */
  | { status: "unavailable"; message: string }
  /** The catalog couldn't be read: offline, still loading, or a provider error. */
  | { status: "unverifiable"; message: string };

/**
 * Whether a read was stopped, and a way to run cleanup when it is. A plain closure rather than
 * `AbortController`, which is a DOM global.
 */
export interface StopSignal {
  readonly stopped: boolean;
  /** Runs `fn` once on stop (at once if already stopped); the returned function unregisters it. */
  onStop(fn: () => void): () => void;
}

export function createStop(): StopSignal & { stop(): void } {
  let stopped = false;
  let listeners: (() => void)[] = [];
  return {
    get stopped() {
      return stopped;
    },
    onStop(fn) {
      if (stopped) {
        fn();
        return () => {};
      }
      listeners.push(fn);
      return () => {
        listeners = listeners.filter((listener) => listener !== fn);
      };
    },
    stop() {
      if (stopped) return;
      stopped = true;
      const pending = listeners;
      listeners = [];
      for (const fn of pending) fn();
    },
  };
}

const STOPPED = Symbol("Stopped");

/** `promise`'s result, or `STOPPED` as soon as `stop` fires. The promise itself keeps running. */
function unlessStopped<T>(promise: PromiseLike<T>, stop: StopSignal): Promise<T | typeof STOPPED> {
  return new Promise((resolve, reject) => {
    const off = stop.onStop(() => resolve(STOPPED));
    Promise.resolve(promise).then(resolve, reject).finally(off);
  });
}

/**
 * Reads one provider's models and modes, listing them separately when the snapshot lacks them.
 * Only that provider has to finish loading: one slow provider doesn't hold up the others. Pass
 * `snapshot` when the caller already read one; it's re-read if the provider was still loading.
 * The read stops, and stops polling the host, after `CATALOG_TIMEOUT_MS` or once `stop` fires.
 */
export async function loadProviderCatalog(
  providers: Providers,
  provider: string,
  { stop, ...options }: { cwd?: string; snapshot?: ProvidersSnapshot; stop?: StopSignal } = {},
): Promise<ProviderCatalog> {
  const read = createStop();
  const timer = setTimeout(read.stop, CATALOG_TIMEOUT_MS);
  const unlink = stop?.onStop(read.stop);
  try {
    const result = await unlessStopped(
      readProviderCatalog(providers, provider, options, read),
      read,
    );
    if (result !== STOPPED) return result;
    return unverifiableCatalog(
      provider,
      stop?.stopped ? "the read was stopped" : "it didn't respond in time",
    );
  } catch (error) {
    return unverifiableCatalog(provider, errorMessage(error));
  } finally {
    clearTimeout(timer);
    unlink?.();
    read.stop();
  }
}

export type ProvidersSnapshot = Awaited<ReturnType<Providers["snapshot"]>>;

/**
 * The host's providers as they are now, bounded like `loadProviderCatalog`. Entries can still be
 * loading; `loadProviderCatalog` waits for the one it reads.
 */
export function readProviders(providers: Providers): Promise<ProvidersSnapshot> {
  return withTimeout(
    providers.snapshot(),
    CATALOG_TIMEOUT_MS,
    "the host's providers didn't respond in time",
  );
}

const isLoading = (snapshot: ProvidersSnapshot, provider: string) =>
  snapshot.entries.some((entry) => entry.provider === provider && entry.status === "loading");

/**
 * A snapshot in which `provider` has finished loading, or the last one read when it doesn't
 * finish in time. Re-reads on each provider update, and every `LOADING_POLL_MS` in case an update
 * arrived before the subscription was live. Returns `STOPPED` as soon as `read` stops, even while
 * a snapshot is pending, so the subscription is always released.
 */
async function providerSnapshot(
  providers: Providers,
  provider: string,
  options: { cwd?: string },
  known: ProvidersSnapshot | undefined,
  read: StopSignal,
): Promise<ProvidersSnapshot | typeof STOPPED> {
  if (read.stopped) return STOPPED;
  const first = known ?? (await unlessStopped(providers.snapshot(options), read));
  if (first === STOPPED || read.stopped) return STOPPED;
  let snapshot = first;
  if (!isLoading(snapshot, provider)) return snapshot;
  let wake: (() => void) | undefined;
  // Leaves time before CATALOG_TIMEOUT_MS to say the provider is still loading. Timed rather than
  // counted in polls, so a provider sending frequent updates while it loads still reaches it.
  let expired = false;
  const deadline = setTimeout(
    () => {
      expired = true;
      wake?.();
    },
    CATALOG_TIMEOUT_MS - 2 * LOADING_POLL_MS,
  );
  const unsubscribe = providers.subscribe(() => wake?.());
  const offStop = read.onStop(() => wake?.());
  try {
    while (!read.stopped) {
      if (expired) break;
      const timer = setTimeout(() => wake?.(), LOADING_POLL_MS);
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
      clearTimeout(timer);
      wake = undefined;
      if (read.stopped) return STOPPED;
      const next = await unlessStopped(providers.snapshot(options), read);
      if (next === STOPPED) return STOPPED;
      snapshot = next;
      if (!isLoading(snapshot, provider)) break;
    }
    return snapshot;
  } finally {
    clearTimeout(deadline);
    offStop();
    unsubscribe();
  }
}

function unverifiableCatalog(provider: string, detail: string): ProviderCatalog {
  return {
    status: "unverifiable",
    message: `Couldn't check the ${provider} provider on this host: ${detail}`,
  };
}

async function readProviderCatalog(
  providers: Providers,
  provider: string,
  { snapshot: known, ...options }: { cwd?: string; snapshot?: ProvidersSnapshot },
  read: StopSignal,
): Promise<ProviderCatalog> {
  const unverifiable = (detail: string) => unverifiableCatalog(provider, detail);
  // A stopped read's result is discarded by `loadProviderCatalog`; it only has to end here.
  const stopped = () => unverifiable("the read was stopped");
  const snapshot = await providerSnapshot(providers, provider, options, known, read);
  if (snapshot === STOPPED || read.stopped) return stopped();
  const entry = snapshot.entries.find((candidate) => candidate.provider === provider);
  if (!entry)
    return { status: "unavailable", message: `The ${provider} provider isn't on this host` };
  if (entry.enabled === false)
    return {
      status: "unavailable",
      message: `The ${provider} provider is turned off on this host`,
    };
  if (entry.status === "unavailable")
    return {
      status: "unavailable",
      message: `The ${provider} provider isn't installed on this host`,
    };
  if (entry.status !== "ready") return unverifiable(entry.error ?? `it is ${entry.status}`);

  let models = entry.models;
  let modes = entry.modes;
  if (!models) {
    const listed = await providers.listModels(provider, options);
    if (read.stopped) return stopped();
    if (listed.error) return unverifiable(listed.error);
    models = listed.models ?? [];
  }
  if (!modes) {
    const listed = await providers.listModes(provider, options);
    if (read.stopped) return stopped();
    if (listed.error) return unverifiable(listed.error);
    modes = listed.modes ?? [];
  }
  return { status: "ready", entry, models, modes };
}

/** The model with this exact ID, if it can be selected. Aliases don't count. */
export function findModel(models: readonly Model[], id: string): Model | undefined {
  return models.find((model) => model.id === id && model.isSelectable !== false);
}

/** A preset field that names an ID; provider is the catalog itself, so it's never missing here. */
export type CheckedField = Exclude<PresetField, "provider">;

/**
 * The fields whose IDs `catalog` lacks, in apply order. A model must be listed and selectable
 * (`findModel`). Thinking is checked only against a model the host has. Provider isn't checked:
 * the caller already has that provider's ready catalog.
 */
export function missingFields(
  catalog: Extract<ProviderCatalog, { status: "ready" }>,
  values: Partial<Record<PresetField, string>>,
): CheckedField[] {
  const missing: CheckedField[] = [];
  const model = values.model === undefined ? undefined : findModel(catalog.models, values.model);
  if (values.model !== undefined && !model) missing.push("model");
  if (values.mode !== undefined && !catalog.modes.some((mode) => mode.id === values.mode))
    missing.push("mode");
  if (
    values.thinking !== undefined &&
    model &&
    !model.thinkingOptions?.some((option) => option.id === values.thinking)
  )
    missing.push("thinking");
  return missing;
}

/** Why `preset` can't run against `catalog`, or null when every ID is in it. */
export function presetProblem(
  catalog: Extract<ProviderCatalog, { status: "ready" }>,
  preset: PresetValues,
): string | null {
  const missing = missingFields(catalog, preset).map((field) => `${field} ${preset[field]!}`);
  return missing.length ? `${preset.provider} on this host has no ${missing.join(", ")}` : null;
}

const OWNERSHIP_LOST = Symbol("OwnershipLost");
type OwnershipLostError = Error & { readonly [OWNERSHIP_LOST]: true };

/** The draft or agent stopped belonging to the pick; the message is the reason ("the message changed"). */
export function ownershipLost(message: string): OwnershipLostError {
  return Object.assign(new Error(message), {
    name: "OwnershipLost",
    [OWNERSHIP_LOST]: true as const,
  });
}

export function isOwnershipLost(error: unknown): error is OwnershipLostError {
  return typeof error === "object" && error !== null && OWNERSHIP_LOST in error;
}

/** The current `/name`, or an `ownershipLost()` error once it's unavailable or past `revision`. */
export function ownedCommand(store: CommandStore, name: string, revision: string): Command {
  let command: Command;
  try {
    command = requireCommand(store, name);
  } catch (error) {
    // Say why it's unavailable (e.g. reconnecting); callers add their own punctuation.
    throw ownershipLost(errorText(error).replace(/\.$/, ""));
  }
  if (command.revision !== revision) throw ownershipLost(`/${name} changed`);
  return command;
}

/**
 * Returns the draft's latest composer, or throws an `ownershipLost()` error when it no longer
 * belongs to the pick.
 */
export type OwnedComposer = () => PluginComposer;

/**
 * Checks `preset` against the host catalog, then sets provider → model → mode → thinking.
 * A setter can reset later controls, but earlier ones must still match before we continue.
 * If any control changed since `start` while the catalog loaded, nothing is set.
 * Never rolls back; the error says what may have changed.
 */
export async function applyPreset(
  name: string,
  preset: PresetValues,
  providers: Providers,
  owned: OwnedComposer,
  start: PluginComposer["agent"],
  /** Resolves once input made so far (during the lookup or a setter) has reached `owned()`'s composer. */
  settle: () => Promise<void> = async () => {},
  /** A running agent's working directory; drafts use the host default (the SDK exposes none). */
  cwd?: string,
): Promise<void> {
  // Nothing signals that the draft or agent is gone, so check while the catalog loads: a lost
  // read stops polling the host and releases the apply lock.
  const stop = createStop();
  let lost: unknown;
  const check = () => {
    try {
      owned();
    } catch (error) {
      lost = error;
      stop.stop();
      return;
    }
    timer = setTimeout(check, LOADING_POLL_MS);
  };
  let timer = setTimeout(check, LOADING_POLL_MS);
  const catalog = await loadProviderCatalog(
    providers,
    preset.provider,
    cwd === undefined ? { stop } : { cwd, stop },
  );
  clearTimeout(timer);
  if (stop.stopped) throw lost;
  await settle();
  const current = owned().agent;
  if (catalog.status !== "ready") throw new Error(`/${name} wasn't applied. ${catalog.message}.`);
  const problem = presetProblem(catalog, preset);
  if (problem) throw new Error(`/${name} wasn't applied: ${problem}.`);
  // Every control, not just the preset's: a setter can reset a later one (a model resets thinking).
  const moved = PRESET_FIELDS.filter((field) => current[field] !== start[field]);
  if (moved.length)
    throw new Error(
      `/${name} wasn't applied because the ${joinList(moved)} changed while its preset was being checked. Pick it again to apply it.`,
    );

  const changed: PresetField[] = [];
  const fail = (detail: string) => {
    const touched = changed.length ? ` Its ${joinList(changed)} may already have changed.` : "";
    return new Error(`/${name}'s preset wasn't fully applied: ${detail}.${touched}`);
  };
  const checked: PresetField[] = [];
  const verify = (agent: PluginComposer["agent"]) => {
    const reset = checked.filter((field) => agent[field] !== preset[field]);
    if (reset.length) throw fail(`${joinList(reset)} changed while applying`);
  };
  for (const field of PRESET_FIELDS) {
    const value = preset[field];
    if (value === undefined) continue;
    // Before the first setter, nothing changed, so a lost draft is reported as is. After one, wait
    // for typing during its await to publish, so a draft the user took over gets no further setters.
    let composer: PluginComposer;
    if (changed.length) {
      await settle();
      composer = ownedOrFail(owned, fail);
      verify(composer.agent);
    } else composer = owned();
    checked.push(field);
    if (composer.agent[field] === value) continue;
    changed.push(field);
    try {
      await setField(composer, field, value);
    } catch (error) {
      throw fail(`Paseo refused ${field} ${value} (${errorMessage(error)})`);
    }
    const actual = ownedOrFail(owned, fail).agent[field];
    if (actual !== value) throw fail(`${field} reads ${actual ?? "the default"}, not ${value}`);
  }
  verify(ownedOrFail(owned, fail).agent);
}

function ownedOrFail(owned: OwnedComposer, fail: (detail: string) => Error): PluginComposer {
  try {
    return owned();
  } catch (error) {
    throw fail(errorMessage(error));
  }
}

function setField(composer: PluginComposer, field: PresetField, value: string): Promise<void> {
  switch (field) {
    case "provider":
      return composer.setProvider(value);
    case "model":
      return composer.setModel(value);
    case "mode":
      return composer.setMode(value);
    case "thinking":
      return composer.setThinking(value);
  }
}

/** A running agent's settings as Paseo reports them; null means the provider's default. */
export interface AgentSettings {
  provider: string;
  model: string | null;
  mode: string | null;
  thinking: string | null;
}

/** `agent`'s settings with null (default) values filled in from `ready` where it reports one. */
function resolveDefaults(
  agent: AgentSettings,
  ready: Extract<ProviderCatalog, { status: "ready" }> | null,
): Record<PresetField, string | null> {
  const model = agent.model ?? ready?.models.find((candidate) => candidate.isDefault)?.id ?? null;
  const entry =
    model === null ? undefined : ready?.models.find((candidate) => candidate.id === model);
  return {
    provider: agent.provider,
    model,
    mode: agent.mode ?? ready?.entry.defaultModeId ?? null,
    thinking:
      agent.thinking ??
      entry?.defaultThinkingOptionId ??
      entry?.thinkingOptions?.find((option) => option.isDefault)?.id ??
      null,
  };
}

/** A preset field the agent doesn't match. */
export interface PresetDifference {
  field: PresetField;
  /** The agent's value, with defaults resolved; null when its default couldn't be confirmed. */
  actual: string | null;
}

/**
 * The fields where `agent` differs from `preset`, resolving null (default) settings from
 * `catalog`, and the fields whose default couldn't be resolved.
 */
export function presetMismatch(
  preset: PresetValues,
  agent: AgentSettings,
  catalog: ProviderCatalog | null,
): { mismatches: PresetDifference[]; unresolved: PresetField[] } {
  if (agent.provider !== preset.provider)
    return { mismatches: [{ field: "provider", actual: agent.provider }], unresolved: [] };
  const resolved = resolveDefaults(agent, catalog?.status === "ready" ? catalog : null);
  const mismatches: PresetDifference[] = [];
  const unresolved: PresetField[] = [];
  for (const field of PRESET_FIELDS) {
    const value = preset[field];
    if (value === undefined || resolved[field] === value) continue;
    if (resolved[field] === null) unresolved.push(field);
    else mismatches.push({ field, actual: resolved[field] });
  }
  return { mismatches, unresolved };
}
