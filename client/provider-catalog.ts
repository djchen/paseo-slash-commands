// Reach a host with `getPaseoClient(hostId)` when a read starts, and don't keep or dispose the
// result: it borrows the app's connection, returns at once, and throws if the host is offline.
// `paseo.hosts.client()` is for reaching other hosts through this one; its wait needs a timeout,
// cancellation and disposal.
import type { PluginPaseoApi } from "@getpaseo/plugin/client";
import { readErrorText, withTimeout } from "./connection";

export type Providers = Pick<PluginPaseoApi["providers"], "snapshot" | "listModes">;
type ProviderEntry = Awaited<ReturnType<Providers["snapshot"]>>["entries"][number];
export type Model = NonNullable<ProviderEntry["models"]>[number];
type Mode = NonNullable<ProviderEntry["modes"]>[number];

const READ_TIMEOUT_MS = 10_000;
/** How long applying a preset waits for its provider to load before asking the user to try again. */
const LOADING_WAIT_MS = 3_000;

/** A provider's catalog, or why there isn't one. */
export type ProviderCatalog =
  | { status: "ready"; models: readonly Model[]; modes: readonly Mode[] }
  /** The host lists the provider as missing, disabled, or not installed. */
  | { status: "unavailable"; message: string }
  /** Nothing is known yet: still loading (`loading`), a provider error, or an unreachable host. */
  | { status: "unverifiable"; message: string; loading?: boolean };

export type ProvidersSnapshot = Awaited<ReturnType<Providers["snapshot"]>>;

/** The host's providers as they are now. Entries can still be loading. */
export async function readProviders(
  providers: Providers,
  options: { cwd?: string } = {},
): Promise<ProvidersSnapshot> {
  return withTimeout(
    providers.snapshot(options),
    READ_TIMEOUT_MS,
    "the host's providers didn't respond in time",
  );
}

/**
 * `provider`'s catalog for applying a preset; never rejects. Paseo's first snapshot for a directory
 * always says "loading", even when the provider is ready, so `listModes`, which answers once it has
 * loaded, goes first. Its answer is ignored: only the snapshot has models, and a refresh can make
 * `listModes` answer early. A provider that needs longer is reported as loading: nothing has changed
 * yet, so trying again is safe and simpler than following it.
 */
export async function checkProvider(
  providers: Providers,
  provider: string,
  options: { cwd?: string } = {},
): Promise<ProviderCatalog> {
  try {
    await withTimeout(providers.listModes(provider, options), LOADING_WAIT_MS, "still loading");
  } catch {
    // The snapshot says why.
  }
  try {
    return snapshotCatalog(await readProviders(providers, options), provider);
  } catch (error) {
    return unverifiableCatalog(provider, readErrorText(error));
  }
}

function unverifiableCatalog(provider: string, detail: string): ProviderCatalog {
  return {
    status: "unverifiable",
    message: `Couldn't check the ${provider} provider on this host: ${detail}`,
  };
}

/** What `snapshot` says about `provider`. */
export function snapshotCatalog(snapshot: ProvidersSnapshot, provider: string): ProviderCatalog {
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
  if (entry.status === "loading")
    return {
      status: "unverifiable",
      message: `Paseo is still loading ${entry.label || provider} on this host`,
      loading: true,
    };
  if (entry.status !== "ready")
    return unverifiableCatalog(provider, entry.error ?? `it is ${entry.status}`);
  return { status: "ready", models: entry.models ?? [], modes: entry.modes ?? [] };
}
