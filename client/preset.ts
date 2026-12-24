// Command presets: checking a preset against a host's provider catalog, applying it to a composer,
// and comparing it with a running agent. Picking a command applies its preset to drafts only; a
// running agent's settings change only when the user asks from the preset notice.
//
// Applying: validate IDs against the catalog first (setters can accept unknown IDs or silently
// fall back), then await provider → model → mode → thinking, skipping fields that already match
// (even setting the same provider resets the model). Re-read `composer.agent` after each setter and
// verify the earlier fields. Never time out a setter: Paseo already bounds running-agent setter
// RPCs (60 s) and draft setters are local, so a plugin timeout would only race a late apply. Never
// roll back partial changes. Unlike setters, catalog reads are bounded with timeouts, and wait only
// for the requested provider via `snapshot()`.
//
// Reach a host with `getPaseoClient(hostId)` when a read starts, and don't keep or dispose the
// result: it borrows the app's connection, returns at once, and throws if the host is offline.
// `paseo.hosts.client()` is for reaching other hosts through this one; its wait needs a timeout,
// cancellation and disposal.
import { getPaseoClient, type PluginComposer, type PluginPaseoApi } from "@getpaseo/plugin/client";
import {
  PRESET_FIELDS,
  type Command,
  type PresetField,
  type PresetValues,
} from "../shared/commands";
import { errorMessage } from "../shared/errors";
import { requireCommand, type CommandStore } from "./command-store";
import { readErrorText } from "./connection";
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

/** `hostId`'s providers, for applying `/name`'s preset. Throws a message for the user when offline. */
export function presetProviders(name: string, hostId: string): Providers {
  try {
    return getPaseoClient(hostId).providers;
  } catch (cause) {
    // Paseo's own message ends in the host's internal ID.
    throw new Error(
      `/${name} wasn't applied because the host couldn't be reached. Try again once it reconnects.`,
      { cause },
    );
  }
}

/**
 * `provider`'s catalog on `hostId`; a host that can't be reached is reported as unverifiable.
 * Takes `loadProviderCatalog`'s options. A `snapshot` that already answers needs no connection, so
 * the editor can still switch providers while the host is offline.
 */
export async function loadHostCatalog(
  hostId: string,
  provider: string,
  /** Omit `cwd` for host defaults. */
  {
    cwd: directory,
    ...options
  }: {
    cwd?: string | Promise<string | undefined>;
    snapshot?: ProvidersSnapshot;
    signal?: AbortSignal;
  } = {},
): Promise<ProviderCatalog> {
  const { snapshot } = options;
  if (directory === undefined && snapshot && !isLoading(snapshot, provider)) {
    const known = snapshotCatalog(snapshot, provider);
    if (known) return known;
  }
  let providers: Providers;
  try {
    providers = getPaseoClient(hostId).providers;
  } catch (error) {
    return unverifiableCatalog(provider, readErrorText(error));
  }
  if (directory === undefined) return loadProviderCatalog(providers, provider, options);
  const cwd = await directory;
  if (!cwd)
    return { status: "unverifiable", message: "Couldn't read this agent's working directory" };
  return loadProviderCatalog(providers, provider, { ...options, cwd });
}

/** A provider's catalog, or why it couldn't be read. */
export type ProviderCatalog =
  | { status: "ready"; entry: ProviderEntry; models: readonly Model[]; modes: readonly Mode[] }
  /** The host lists the provider as missing, disabled, or not installed. */
  | { status: "unavailable"; message: string }
  /** The catalog couldn't be read: offline, still loading, or a provider error. */
  | { status: "unverifiable"; message: string };

/** Runs `fn` when `signal` aborts (at once if it already has); the returned function detaches it. */
export function onAbort(signal: AbortSignal, fn: () => void): () => void {
  if (signal.aborted) {
    fn();
    return () => {};
  }
  signal.addEventListener("abort", fn);
  return () => signal.removeEventListener("abort", fn);
}

const ABORTED = Symbol("Aborted");

/** `promise`'s result, or `ABORTED` as soon as `signal` aborts. The promise itself keeps running. */
function unlessAborted<T>(
  promise: PromiseLike<T>,
  signal: AbortSignal,
): Promise<T | typeof ABORTED> {
  return new Promise((resolve, reject) => {
    const detach = onAbort(signal, () => resolve(ABORTED));
    Promise.resolve(promise).then(resolve, reject).finally(detach);
  });
}

/**
 * Reads one provider's models and modes, listing them separately when the snapshot lacks them.
 * Only that provider has to finish loading: one slow provider doesn't hold up the others. Pass
 * `snapshot` when the caller already read one; it's re-read if the provider was still loading.
 * The read stops, and stops polling the host, after `CATALOG_TIMEOUT_MS` or once `signal` aborts.
 */
export async function loadProviderCatalog(
  providers: Providers,
  provider: string,
  { signal, ...options }: { cwd?: string; snapshot?: ProvidersSnapshot; signal?: AbortSignal } = {},
): Promise<ProviderCatalog> {
  const read = new AbortController();
  const abort = () => read.abort();
  const timer = setTimeout(abort, CATALOG_TIMEOUT_MS);
  const detach = signal && onAbort(signal, abort);
  try {
    const result = await unlessAborted(
      readProviderCatalog(providers, provider, options, read.signal),
      read.signal,
    );
    if (result !== ABORTED) return result;
    return unverifiableCatalog(
      provider,
      signal?.aborted ? "the read was stopped" : "it didn't respond in time",
    );
  } catch (error) {
    return unverifiableCatalog(provider, readErrorText(error));
  } finally {
    clearTimeout(timer);
    detach?.();
    abort();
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
 * arrived before the subscription was live. Returns `ABORTED` as soon as `signal` aborts, even while
 * a snapshot is pending, so the subscription is always released.
 */
async function providerSnapshot(
  providers: Providers,
  provider: string,
  options: { cwd?: string },
  known: ProvidersSnapshot | undefined,
  signal: AbortSignal,
): Promise<ProvidersSnapshot | typeof ABORTED> {
  if (signal.aborted) return ABORTED;
  const first = known ?? (await unlessAborted(providers.snapshot(options), signal));
  if (first === ABORTED || signal.aborted) return ABORTED;
  let snapshot = first;
  if (!isLoading(snapshot, provider)) return snapshot;
  let wake: (() => void) | undefined;
  // Outside the loop, where closures aren't allowed (see AGENTS.md).
  const wakeUp = () => wake?.();
  const setWake = (resolve: () => void) => void (wake = resolve);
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
  const unsubscribe = providers.subscribe(wakeUp);
  const detach = onAbort(signal, wakeUp);
  try {
    while (!signal.aborted) {
      if (expired) break;
      const timer = setTimeout(wakeUp, LOADING_POLL_MS);
      await new Promise<void>(setWake);
      clearTimeout(timer);
      wake = undefined;
      if (signal.aborted) return ABORTED;
      const next = await unlessAborted(providers.snapshot(options), signal);
      if (next === ABORTED) return ABORTED;
      snapshot = next;
      if (!isLoading(snapshot, provider)) break;
    }
    return snapshot;
  } finally {
    clearTimeout(deadline);
    detach();
    unsubscribe();
  }
}

function unverifiableCatalog(provider: string, detail: string): ProviderCatalog {
  return {
    status: "unverifiable",
    message: `Couldn't check the ${provider} provider on this host: ${detail}`,
  };
}

/**
 * What `snapshot` alone says about `provider`, or null when it's ready but its models or modes have
 * to be listed separately.
 */
function snapshotCatalog(snapshot: ProvidersSnapshot, provider: string): ProviderCatalog | null {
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
  if (entry.status !== "ready")
    return unverifiableCatalog(provider, entry.error ?? `it is ${entry.status}`);
  const { models, modes } = entry;
  return models && modes ? { status: "ready", entry, models, modes } : null;
}

async function readProviderCatalog(
  providers: Providers,
  provider: string,
  { snapshot: known, ...options }: { cwd?: string; snapshot?: ProvidersSnapshot },
  signal: AbortSignal,
): Promise<ProviderCatalog> {
  const unverifiable = (detail: string) => unverifiableCatalog(provider, detail);
  // A stopped read's result is discarded by `loadProviderCatalog`; it only has to end here.
  const stopped = () => unverifiable("the read was stopped");
  const snapshot = await providerSnapshot(providers, provider, options, known, signal);
  if (snapshot === ABORTED || signal.aborted) return stopped();
  const answered = snapshotCatalog(snapshot, provider);
  if (answered) return answered;
  // `snapshotCatalog` returns null only for a listed, ready entry.
  const entry = snapshot.entries.find((candidate) => candidate.provider === provider)!;

  let models = entry.models;
  let modes = entry.modes;
  if (!models) {
    const listed = await providers.listModels(provider, options);
    if (signal.aborted) return stopped();
    if (listed.error) return unverifiable(listed.error);
    models = listed.models ?? [];
  }
  if (!modes) {
    const listed = await providers.listModes(provider, options);
    if (signal.aborted) return stopped();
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
 * Aborting `stop` ends the catalog read at once, but never a setter in progress: once the catalog
 * loads, only `owned()` can stop the preset.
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
  stop?: AbortSignal,
): Promise<void> {
  // `stop` only covers a dismissal. Nothing signals that the draft or agent is gone, so check while
  // the catalog loads: a lost read stops polling the host and releases the apply lock.
  const controller = new AbortController();
  const { signal } = controller;
  let lost: unknown;
  const check = () => {
    try {
      owned();
    } catch (error) {
      lost = error;
      controller.abort();
      return;
    }
    timer = setTimeout(check, LOADING_POLL_MS);
  };
  let timer = setTimeout(check, LOADING_POLL_MS);
  const detach = stop && onAbort(stop, () => controller.abort());
  const catalog = await loadProviderCatalog(
    providers,
    preset.provider,
    cwd === undefined ? { signal } : { cwd, signal },
  );
  clearTimeout(timer);
  detach?.();
  if (signal.aborted) {
    if (lost === undefined) owned(); // Throws the caller's reason for stopping.
    throw lost ?? ownershipLost("the request was stopped");
  }
  await settle();
  const current = owned().agent;
  if (catalog.status !== "ready") throw new Error(`/${name} wasn't applied. ${catalog.message}.`);
  const problem = presetProblem(catalog, preset);
  if (problem) throw new Error(`/${name} wasn't applied: ${problem}.`);
  // Every control, not just the preset's: a setter can reset a later one (a model resets thinking).
  const moved = PRESET_FIELDS.filter((field) => current[field] !== start[field]);
  if (moved.length)
    throw new Error(
      `/${name} wasn't applied because the ${joinList(moved)} changed while its preset was being checked. Try again to apply it.`,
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
