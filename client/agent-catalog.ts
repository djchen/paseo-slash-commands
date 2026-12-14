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
  replacedBy?: CatalogEntry;
}

export interface AgentCatalogs {
  /** Associates an observed composer handle with its host and agent; kept weakly without removal. */
  trackComposer(hostId: string, agentId: string, composer: PluginComposer): void;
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

  /** An unexpired entry (including in-flight); expired entries are dropped on the way. */
  const freshEntry = (key: string): CatalogEntry | undefined => {
    const cached = catalogs.get(key);
    if (cached && Date.now() < cached.expires) return cached;
    catalogs.delete(key);
    return undefined;
  };

  const getEntry = (
    paseo: Pick<PluginPaseoApi, "hosts">,
    hostId: string,
    agentId: string,
    provider: string,
    cwd?: string,
  ) => {
    const key = catalogKey(hostId, agentId, provider);
    const cached = freshEntry(key);
    if (
      cached &&
      (cwd === undefined ||
        (cached.cwd === cwd && (!cached.catalog || cached.catalog.status === "ready")))
    ) {
      return cached;
    }
    const now = Date.now();
    for (const [other, existing] of catalogs) if (existing.expires <= now) catalogs.delete(other);
    const entry: CatalogEntry = {
      cwd,
      expires: Infinity,
      promise: loadHostCatalog(paseo, hostId, provider, {
        cwd:
          cwd ??
          agentCwd(hostId, agentId).then((value) => {
            if (!entry.catalog) entry.cwd = value;
            return value;
          }),
      }).then((catalog) => {
        const kept = catalog.status === "ready" && entry.cwd !== undefined;
        entry.catalog = catalog;
        entry.expires = Date.now() + (kept ? CATALOG_TTL_MS : CATALOG_RETRY_MS);
        return catalog;
      }),
    };
    if (cached) cached.replacedBy = entry;
    catalogs.set(key, entry);
    return entry;
  };

  const load: AgentCatalogs["load"] = async (paseo, hostId, agentId, provider, cwd) => {
    const key = catalogKey(hostId, agentId, provider);
    let entry = getEntry(paseo, hostId, agentId, provider, cwd);
    for (;;) {
      const catalog = await entry.promise;
      // A send can supply the directory while the picker and pill are still waiting for it.
      // An expired replacement may already have been pruned while this read was pending.
      let current = catalogs.get(key) ?? entry;
      while (current.replacedBy) current = current.replacedBy;
      if (cwd !== undefined || current === entry) return { catalog, expires: entry.expires };
      if (Date.now() < current.expires) {
        entry = current;
      } else if (
        catalog.status === "ready" &&
        entry.cwd === current.cwd &&
        Date.now() < entry.expires
      ) {
        entry.replacedBy = undefined;
        catalogs.set(key, entry);
        return { catalog, expires: entry.expires };
      } else {
        // The replacement expired before the superseded read settled; retry for its directory
        // rather than returning either the expired failure or a catalog from a different cwd.
        entry = getEntry(paseo, hostId, agentId, provider, current.cwd);
      }
    }
  };

  return {
    trackComposer(hostId, agentId, composer) {
      composers.set(composer, { hostId, agentId });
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
