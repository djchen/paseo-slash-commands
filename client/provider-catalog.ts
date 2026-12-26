// Reach a host with `getPaseoClient(hostId)` when a read starts, and don't keep or dispose the
// result: it borrows the app's connection, returns at once, and throws if the host is offline.
// `paseo.hosts.client()` is for reaching other hosts through this one; its wait needs a timeout,
// cancellation and disposal.
import { getPaseoClient, type PluginPaseoApi } from "@getpaseo/plugin/client";
import { readErrorText, withTimeout } from "./connection";

export type Providers = Pick<PluginPaseoApi["providers"], "snapshot" | "listModes">;
type ProviderEntry = Awaited<ReturnType<Providers["snapshot"]>>["entries"][number];
export type Model = NonNullable<ProviderEntry["models"]>[number];
type Mode = NonNullable<ProviderEntry["modes"]>[number];

const CATALOG_TIMEOUT_MS = 10_000;
const RECHECK_MS = 2_000;

// React Native provides this clock but omits it from its global types.
declare const performance: { now(): number };
// Keep retry delays in whole milliseconds so timers don't truncate a fractional final delay.
const now = () => Math.floor(performance.now());

/**
 * `provider`'s catalog on `hostId`, with host defaults; a host that can't be reached is reported as
 * unverifiable. A `snapshot` that already answers needs no connection, so the editor can still switch
 * providers while the host is offline.
 */
export async function loadHostCatalog(
  hostId: string,
  provider: string,
  options: { snapshot: ProvidersSnapshot; signal?: AbortSignal },
): Promise<ProviderCatalog> {
  const { snapshot } = options;
  if (!isLoading(snapshot, provider)) return snapshotCatalog(snapshot, provider);
  let providers: Providers;
  try {
    providers = getPaseoClient(hostId).providers;
  } catch (error) {
    return unverifiableCatalog(provider, readErrorText(error));
  }
  return loadProviderCatalog(providers, provider, options);
}

/** A provider's catalog, or why it couldn't be read. */
export type ProviderCatalog =
  | { status: "ready"; models: readonly Model[]; modes: readonly Mode[] }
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
 * Reads one provider's models and modes. Only that provider has to finish loading: one slow
 * provider doesn't hold up the others. Pass `snapshot` when the caller already read one; it's
 * re-read if the provider was still loading. The read stops, and asks the host for nothing more,
 * after `CATALOG_TIMEOUT_MS` or once `signal` aborts.
 */
export async function loadProviderCatalog(
  providers: Providers,
  provider: string,
  { signal, ...options }: { cwd?: string; snapshot?: ProvidersSnapshot; signal?: AbortSignal } = {},
): Promise<ProviderCatalog> {
  const stopped = () => unverifiableCatalog(provider, "the read was stopped");
  if (signal?.aborted) return stopped();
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
    return signal?.aborted ? stopped() : unverifiableCatalog(provider, "the check timed out");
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
export function readProviders(hostId: string): Promise<ProvidersSnapshot> {
  return withTimeout(
    getPaseoClient(hostId).providers.snapshot(),
    CATALOG_TIMEOUT_MS,
    "the host's providers didn't respond in time",
  );
}

const isLoading = (snapshot: ProvidersSnapshot, provider: string) =>
  snapshot.entries.some((entry) => entry.provider === provider && entry.status === "loading");

function unverifiableCatalog(provider: string, detail: string): ProviderCatalog {
  return {
    status: "unverifiable",
    message: `Couldn't check the ${provider} provider on this host: ${detail}`,
  };
}

/** What `snapshot` says about `provider`. */
function snapshotCatalog(snapshot: ProvidersSnapshot, provider: string): ProviderCatalog {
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
  return { status: "ready", models: entry.models ?? [], modes: entry.modes ?? [] };
}

/**
 * A refresh can replace a stalled load without waking its listModes callers. Ask again
 * periodically and let the first reply win. Paseo can't cancel the others; their late
 * replies and rejections settle the same already-settled promise.
 */
async function firstAnswer(
  ask: () => Promise<unknown>,
  signal: AbortSignal,
  delay: number | null,
  lastAskAt: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let detach: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const send = () => {
        if (signal.aborted) return;
        const remaining = lastAskAt - now();
        if (remaining > 0) timer = setTimeout(send, Math.min(RECHECK_MS, remaining));
        void ask().then(() => resolve(), reject);
      };
      detach = onAbort(signal, resolve);
      // After the final check, only cancellation or the original timeout can wake us.
      if (delay === null) return;
      if (delay > 0) timer = setTimeout(send, delay);
      else send();
    });
  } finally {
    clearTimeout(timer);
    detach?.();
  }
}

async function readProviderCatalog(
  providers: Providers,
  provider: string,
  { snapshot: known, ...options }: { cwd?: string; snapshot?: ProvidersSnapshot },
  signal: AbortSignal,
): Promise<ProviderCatalog> {
  // Leave a second for the final answer and snapshot, including on a slow first read.
  const lastAskAt = now() + CATALOG_TIMEOUT_MS - 1_000;
  let askedAt = 0;
  // A disconnected borrowed client can throw synchronously, even on a timer.
  const ask = async () => {
    askedAt = now();
    return providers.listModes(provider, options);
  };
  let snapshot = known ?? (await providers.snapshot(options));
  let delay: number | null = 0;
  let backoff = 500;
  while (!signal.aborted && isLoading(snapshot, provider)) {
    await firstAnswer(ask, signal, delay, lastAskAt);
    if (signal.aborted) break;
    // Only the snapshot distinguishes missing, disabled and failed providers.
    snapshot = await providers.snapshot(options);
    // Pace from the latest retry.
    delay =
      askedAt >= lastAskAt ? null : Math.max(0, Math.min(askedAt + backoff, lastAskAt) - now());
    backoff = Math.min(backoff * 2, RECHECK_MS);
  }
  return snapshotCatalog(snapshot, provider);
}
