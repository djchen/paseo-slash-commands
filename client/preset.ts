// Command presets: checking a preset against a host's provider catalog, applying it to a draft
// composer, and comparing it with a running agent. Presets configure drafts for launch; a running
// agent's settings are never changed.
import type { PluginComposer, PluginPaseoApi } from "@getpaseo/plugin/client";
import {
  PRESET_FIELDS,
  presetSummary,
  type Command,
  type PresetField,
  type PresetValues,
} from "../shared/commands";

type Providers = Pick<PluginPaseoApi["providers"], "waitForReady" | "listModels" | "listModes">;
type ProviderEntry = Awaited<ReturnType<Providers["waitForReady"]>>["entries"][number];
type Model = NonNullable<ProviderEntry["models"]>[number];
type Mode = NonNullable<ProviderEntry["modes"]>[number];

const CATALOG_TIMEOUT_MS = 10_000;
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

/** User-facing names for each field. */
export const PRESET_LABELS: Readonly<Record<PresetField, string>> = {
  provider: "provider",
  model: "model",
  mode: "mode",
  thinking: "thinking",
};

/** A provider's catalog, or why it couldn't be read. */
export type ProviderCatalog =
  | { status: "ready"; entry: ProviderEntry; models: readonly Model[]; modes: readonly Mode[] }
  /** The host lists the provider as missing, disabled, or not installed. */
  | { status: "unavailable"; message: string }
  /** The catalog couldn't be read: offline, still loading, or a provider error. */
  | { status: "unverifiable"; message: string };

/**
 * Reads one provider's models and modes, listing them separately when the snapshot lacks them.
 * One deadline covers the whole read: `waitForReady` only starts its own timeout once Paseo's
 * provider subscription is ready, which waits out a disconnect. Pass `snapshot` when the caller
 * already waited for it.
 */
export async function loadProviderCatalog(
  providers: Providers,
  provider: string,
  options: { cwd?: string; snapshot?: ProvidersSnapshot } = {},
): Promise<ProviderCatalog> {
  try {
    return await withTimeout(
      readProviderCatalog(providers, provider, options),
      CATALOG_TIMEOUT_MS,
      "it didn't respond in time",
    );
  } catch (error) {
    return unverifiableCatalog(provider, errorDetail(error));
  }
}

export type ProvidersSnapshot = Awaited<ReturnType<Providers["waitForReady"]>>;

/** Waits for the host's providers, bounded like `loadProviderCatalog`. */
export function waitForProviders(providers: Providers): Promise<ProvidersSnapshot> {
  return withTimeout(
    providers.waitForReady({ timeoutMs: CATALOG_TIMEOUT_MS }),
    CATALOG_TIMEOUT_MS,
    "the host's providers didn't respond in time",
  );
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
): Promise<ProviderCatalog> {
  const unverifiable = (detail: string) => unverifiableCatalog(provider, detail);
  let snapshot = known;
  if (!snapshot) {
    try {
      snapshot = await providers.waitForReady({ ...options, timeoutMs: CATALOG_TIMEOUT_MS });
    } catch (error) {
      return unverifiable(errorDetail(error));
    }
  }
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
  try {
    if (!models) {
      const listed = await providers.listModels(provider, options);
      if (listed.error) return unverifiable(listed.error);
      models = listed.models ?? [];
    }
    if (!modes) {
      const listed = await providers.listModes(provider, options);
      if (listed.error) return unverifiable(listed.error);
      modes = listed.modes ?? [];
    }
  } catch (error) {
    return unverifiable(errorDetail(error));
  }
  return { status: "ready", entry, models, modes };
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The model with this exact ID, if it can be selected. Aliases don't count. */
export function findModel(models: readonly Model[], id: string): Model | undefined {
  return models.find((model) => model.id === id && model.isSelectable !== false);
}

/** Why `preset` can't run against `catalog`, or null when every ID is in it. */
export function presetProblem(
  catalog: Extract<ProviderCatalog, { status: "ready" }>,
  preset: PresetValues,
): string | null {
  const missing: string[] = [];
  const model = preset.model === undefined ? undefined : findModel(catalog.models, preset.model);
  if (preset.model !== undefined && !model) missing.push(`model ${preset.model}`);
  if (preset.mode !== undefined && !catalog.modes.some((mode) => mode.id === preset.mode))
    missing.push(`mode ${preset.mode}`);
  if (
    preset.thinking !== undefined &&
    model &&
    !model.thinkingOptions?.some((option) => option.id === preset.thinking)
  )
    missing.push(`thinking ${preset.thinking}`);
  return missing.length ? `${preset.provider} on this host has no ${missing.join(", ")}` : null;
}

/** Thrown when a preset can't be checked or applied; the message says what may have changed. */
export class PresetError extends Error {}

/** The draft stopped belonging to the pick; the message is the reason ("the message changed"). */
export class OwnershipLost extends Error {}

/**
 * Returns the draft's latest composer, or throws `OwnershipLost` when it no longer belongs to the
 * pick.
 */
export type OwnedComposer = () => PluginComposer;

/**
 * Checks `preset` against the host catalog, then sets provider → model → mode → thinking on the
 * draft, skipping values that already read back and re-reading after each await, since a setter
 * can reset later controls. Never rolls back; a `PresetError` says what may have changed.
 */
export async function applyPreset(
  name: string,
  preset: PresetValues,
  providers: Providers,
  owned: OwnedComposer,
): Promise<void> {
  // The host-default catalog: the SDK exposes no workspace cwd for a draft.
  const catalog = await loadProviderCatalog(providers, preset.provider);
  owned();
  if (catalog.status !== "ready")
    throw new PresetError(`/${name} wasn't applied. ${catalog.message}.`);
  const problem = presetProblem(catalog, preset);
  if (problem) throw new PresetError(`/${name} wasn't applied: ${problem}.`);

  const changed: PresetField[] = [];
  const fail = (detail: string) => {
    const touched = changed.length ? ` Its ${listFields(changed)} may already have changed.` : "";
    return new PresetError(`/${name}'s preset wasn't fully applied: ${detail}.${touched}`);
  };
  for (const field of PRESET_FIELDS) {
    const value = preset[field];
    if (value === undefined) continue;
    // Before the first setter, nothing changed, so a lost draft is reported as is.
    const composer = changed.length ? ownedOrFail(owned, fail) : owned();
    if (composer.agent[field] === value) continue;
    changed.push(field);
    try {
      await setField(composer, field, value);
    } catch (error) {
      throw fail(`Paseo refused ${PRESET_LABELS[field]} ${value} (${errorDetail(error)})`);
    }
    const actual = ownedOrFail(owned, fail).agent[field];
    if (actual !== value)
      throw fail(`${PRESET_LABELS[field]} reads ${actual ?? "the default"}, not ${value}`);
  }
  const final = ownedOrFail(owned, fail).agent;
  const reset = PRESET_FIELDS.filter((field) => {
    const value = preset[field];
    return value !== undefined && final[field] !== value;
  });
  if (reset.length) throw fail(`${listFields(reset)} changed while applying`);
}

function ownedOrFail(owned: OwnedComposer, fail: (detail: string) => PresetError): PluginComposer {
  try {
    return owned();
  } catch (error) {
    throw fail(errorDetail(error));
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

/** `model`, `model and mode`, `provider, model and mode`. */
export function listFields(fields: readonly PresetField[]): string {
  const names = fields.map((field) => PRESET_LABELS[field]);
  return names.length <= 1
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** What the picker and Quick Expand say about a command's preset, or null when it has none. */
export function presetNote(command: Pick<Command, "preset">): string | null {
  if (!command.preset) return null;
  if (command.preset.errors.length) return "Preset has errors";
  return presetSummary(command.preset.values);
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

/**
 * The fields where `agent` differs from `preset`, resolving null (default) settings from
 * `catalog`, and the fields whose default couldn't be resolved.
 */
export function presetMismatch(
  preset: PresetValues,
  agent: AgentSettings,
  catalog: ProviderCatalog | null,
): { mismatches: { field: PresetField; actual: string | null }[]; unresolved: PresetField[] } {
  if (agent.provider !== preset.provider)
    return { mismatches: [{ field: "provider", actual: agent.provider }], unresolved: [] };
  const resolved = resolveDefaults(agent, catalog?.status === "ready" ? catalog : null);
  const mismatches: { field: PresetField; actual: string | null }[] = [];
  const unresolved: PresetField[] = [];
  for (const field of PRESET_FIELDS) {
    const value = preset[field];
    if (value === undefined || resolved[field] === value) continue;
    if (resolved[field] === null) unresolved.push(field);
    else mismatches.push({ field, actual: resolved[field] });
  }
  return { mismatches, unresolved };
}

/** Whether comparing `agent` with `preset` needs the catalog to resolve a default. */
export function needsDefaults(preset: PresetValues, agent: AgentSettings): boolean {
  return (
    agent.provider === preset.provider &&
    ((preset.model !== undefined && agent.model === null) ||
      (preset.mode !== undefined && agent.mode === null) ||
      (preset.thinking !== undefined && agent.thinking === null))
  );
}

/** The error for a typed `/name` whose preset doesn't match the agent. */
export function mismatchMessage(
  name: string,
  preset: PresetValues,
  mismatches: readonly { field: PresetField; actual: string | null }[],
): string {
  const parts = mismatches.map(
    ({ field, actual }) =>
      `${PRESET_LABELS[field]} ${preset[field]} (this agent uses ${actual ?? "the default"})`,
  );
  return `/${name} needs ${parts.join(", ")}. Start a new agent and pick /${name}, or change the agent's settings.`;
}
