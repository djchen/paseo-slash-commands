// Shared per-agent provider catalog cache and composer handle identity registry. The preset pill
// observes composer handles with their agentId; existing-agent expansions look up the same handle
// weakly so default checks reuse the agent's working-directory catalog instead of host defaults.
import { getPaseoClient, type PluginComposer, type PluginPaseoApi } from "@getpaseo/plugin/client";
import { AGENT_TIMEOUT_MS, loadHostCatalog, withTimeout, type ProviderCatalog } from "./preset";

/** How long a catalog loaded for an agent's own cwd is reused before it is read again. */
const CATALOG_TTL_MS = 30_000;
/** How soon a catalog that couldn't be read for the agent's cwd is tried again. */
const CATALOG_RETRY_MS = 5_000;

/** The agent's working directory, read through its host; undefined if it can't be read in time. */
export async function agentCwd(hostId: string, agentId: string): Promise<string | undefined> {
  try {
    // The host's own API: a bare id through `paseo` would resolve on the default host.
    const read = getPaseoClient(hostId).agents.ref(agentId).refresh();
    return (await withTimeout(read, AGENT_TIMEOUT_MS, "timed out"))?.agent.cwd;
  } catch {
    return undefined;
  }
}

interface CatalogEntry {
  cwd: string | undefined;
  /** Infinity while loading. */
  expires: number;
  promise: Promise<ProviderCatalog>;
  catalog?: ProviderCatalog;
}

export interface AgentCatalogs {
  /** Associates an observed composer handle with its host and agent; kept weakly without removal. */
  trackComposer(hostId: string, agentId: string, composer: PluginComposer): void;
  /** Calls `listener` whenever an entry is replaced or settles, so `fresh` may have changed. */
  subscribe(listener: () => void): () => void;
  /** A completed, unexpired catalog for this agent and provider, pruning expired entries. */
  fresh(hostId: string, agentId: string, provider: string): ProviderCatalog | undefined;
  /**
   * Shares reads for this agent, overlapping directory lookup with opening the host. A caller with
   * a known `cwd` reuses an in-flight or ready entry for that exact directory and replaces
   * pending-directory, failed, or different-directory reads.
   */
  load(
    paseo: Pick<PluginPaseoApi, "hosts">,
    hostId: string,
    agentId: string,
    provider: string,
    cwd?: string,
  ): Promise<{ catalog: ProviderCatalog; expires: number }>;
  /**
   * Reads `provider`'s catalog for `composer` on `hostId`: uses the shared agent cache on an exact
   * same-host handle match, or falls back to host defaults without populating the agent cache.
   */
  loadForComposer(
    paseo: Pick<PluginPaseoApi, "hosts">,
    hostId: string,
    composer: PluginComposer,
    provider: string,
  ): Promise<ProviderCatalog>;
}

/** The cache key for one agent's provider catalog. */
export const catalogKey = (hostId: string, agentId: string, provider: string) =>
  `${hostId}\n${agentId}\n${provider}`;

export function createAgentCatalogs(): AgentCatalogs {
  const composers = new WeakMap<PluginComposer, { hostId: string; agentId: string }>();
  const catalogs = new Map<string, CatalogEntry>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };

  /** An unexpired entry (including in-flight); expired entries are dropped on the way. */
  const freshEntry = (key: string): CatalogEntry | undefined => {
    const cached = catalogs.get(key);
    if (cached && Date.now() < cached.expires) return cached;
    catalogs.delete(key);
    return undefined;
  };

  const load: AgentCatalogs["load"] = async (paseo, hostId, agentId, provider, cwd) => {
    const key = catalogKey(hostId, agentId, provider);
    const cached = freshEntry(key);
    let entry: CatalogEntry;
    if (
      cached &&
      (cwd === undefined ||
        (cached.cwd === cwd && (!cached.catalog || cached.catalog.status === "ready")))
    ) {
      entry = cached;
    } else {
      const now = Date.now();
      for (const [other, existing] of catalogs) if (existing.expires <= now) catalogs.delete(other);
      const next: CatalogEntry = {
        cwd,
        expires: Infinity,
        promise: loadHostCatalog(paseo, hostId, provider, {
          cwd:
            cwd ??
            agentCwd(hostId, agentId).then((value) => {
              if (!next.catalog) next.cwd = value;
              return value;
            }),
        }).then((catalog) => {
          const kept = catalog.status === "ready" && next.cwd !== undefined;
          next.catalog = catalog;
          next.expires = Date.now() + (kept ? CATALOG_TTL_MS : CATALOG_RETRY_MS);
          notify();
          return catalog;
        }),
      };
      catalogs.set(key, next);
      entry = next;
      notify();
    }
    const catalog = await entry.promise;
    // A send can supply the directory while an earlier read is pending; prefer its result, but
    // keep a ready read for the same directory if the replacement fails.
    if (cwd === undefined) {
      const latest = freshEntry(key);
      if (latest && latest !== entry) {
        const replacement = await latest.promise;
        if (
          replacement.status !== "ready" &&
          catalog.status === "ready" &&
          entry.cwd === latest.cwd
        ) {
          if (catalogs.get(key) === latest) {
            catalogs.set(key, entry);
            notify();
          }
        } else {
          return { catalog: replacement, expires: latest.expires };
        }
      }
    }
    return { catalog, expires: entry.expires };
  };

  return {
    trackComposer(hostId, agentId, composer) {
      composers.set(composer, { hostId, agentId });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    fresh(hostId, agentId, provider) {
      return freshEntry(catalogKey(hostId, agentId, provider))?.catalog;
    },
    load,
    async loadForComposer(paseo, hostId, composer, provider) {
      const tracked = composers.get(composer);
      if (tracked?.hostId !== hostId) return loadHostCatalog(paseo, hostId, provider);
      return (await load(paseo, hostId, tracked.agentId, provider)).catalog;
    },
  };
}
