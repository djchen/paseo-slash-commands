// Fast WebSocket RPC wrapper for E2E daemon checks (listAgents, inspectAgent, agentTimeline).
// Kept free of Playwright so Vitest can check connection sharing, teardown, and paging directly.

import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { attachDaemon, type DaemonClient, type DaemonState } from "./paseo-daemon.ts";

export interface TimelineItem {
  type: string;
  text?: string;
  status?: string;
  [key: string]: unknown;
}

interface AgentSnapshot {
  id: string;
  status: string;
  provider: string;
  model: string | null;
  mode: string;
  thinking: string;
}

/** DaemonClient extended with fast in-process WebSocket RPCs over one worker connection. */
export interface E2EDaemon extends DaemonClient {
  agentTimeline(agentId: string): Promise<TimelineItem[]>;
  listAgents(): Promise<AgentSnapshot[]>;
  inspectAgent(agentId: string): Promise<AgentSnapshot>;
  /** Merges into a provider's daemon config. Providers can't be removed, so disable added ones. */
  configureProvider(id: string, config: Record<string, unknown>): Promise<void>;
}

interface RawAgent {
  id: string;
  status: string;
  provider: string;
  model?: string | null;
  runtimeInfo?: { model?: string | null } | null;
  currentModeId?: string | null;
  effectiveThinkingOptionId?: string | null;
}

export interface PaseoRpcClient {
  connect(): Promise<void>;
  close(): Promise<void>;
  config: { patch(config: { providers: Record<string, unknown> }): Promise<unknown> };
  agents: {
    list(options?: {
      filter?: { includeArchived?: boolean; includeBackground?: boolean };
      sort?: Array<{ key: "created_at"; direction: "desc" }>;
      page?: { limit?: number; cursor?: string };
    }): Promise<{
      entries: Array<{ agent: RawAgent }>;
      pageInfo: { nextCursor?: string | null };
    }>;
    ref(agentId: string): {
      refresh(): Promise<{ agent: RawAgent } | null>;
      timeline: {
        refetch(options: { direction: "tail"; limit: 0; projection: "projected" }): Promise<{
          entries: Array<{ item: TimelineItem }>;
        }>;
      };
    };
  };
}

function toAgentSnapshot(raw: RawAgent): AgentSnapshot {
  const runtimeModel = raw.runtimeInfo?.model?.trim();
  const configuredModel = raw.model?.trim();
  const model =
    runtimeModel ||
    (configuredModel && configuredModel.toLowerCase() !== "default" ? configuredModel : null);
  return {
    id: raw.id,
    status: raw.status,
    provider: raw.provider,
    model,
    mode: raw.currentModeId ?? "default",
    thinking: raw.effectiveThinkingOptionId ?? "auto",
  };
}

async function openPaseoRpc(state: DaemonState): Promise<PaseoRpcClient> {
  const clientModule = createRequire(state.paseoBin).resolve("@getpaseo/client");
  const mod = (await import(pathToFileURL(clientModule).href)) as {
    createPaseoClient?: unknown;
  };
  if (typeof mod.createPaseoClient !== "function") {
    throw new Error(`${clientModule} does not export createPaseoClient`);
  }
  const createClient = mod.createPaseoClient as (config: {
    url: string;
    password: string;
    connectTimeoutMs: number;
    reconnect: { enabled: boolean };
    livenessHeartbeat: boolean;
  }) => PaseoRpcClient;
  const rpc = createClient({
    url: `ws://127.0.0.1:${state.port}/ws`,
    password: state.password,
    connectTimeoutMs: 10_000,
    reconnect: { enabled: false },
    // Missed pings would drop the socket if the worker stalls (e.g. paused in a debugger).
    livenessHeartbeat: false,
  });
  try {
    await rpc.connect();
    return rpc;
  } catch (error) {
    await rpc.close().catch(() => {});
    throw error;
  }
}

/**
 * Lazily opens one persistent `@getpaseo/client` WebSocket next to `state.paseoBin`, avoiding
 * spawning a full Node.js `paseo` CLI process on every `ls`, `logs`, and `inspect` poll, while
 * leaving HTTP-only tests (such as the reserved-names drift guard) free of WebSocket setup.
 */
export function createE2EDaemon(
  state: DaemonState,
  openClient: (state: DaemonState) => Promise<PaseoRpcClient> = openPaseoRpc,
): {
  daemon: E2EDaemon;
  close: () => Promise<void>;
} {
  const cli = attachDaemon(state);
  let rpcPromise: Promise<PaseoRpcClient> | null = null;
  let closed = false;

  // No reconnect or retry: nothing restarts the daemon mid-run, and Playwright replaces the worker
  // (and this connection) after a failed test.
  const getRpc = async (): Promise<PaseoRpcClient> => {
    if (closed) throw new Error("Daemon RPC client is closed");
    rpcPromise ??= openClient(state);
    const rpc = await rpcPromise;
    if (closed) throw new Error("Daemon RPC client is closed");
    return rpc;
  };

  const listAgents = async (): Promise<AgentSnapshot[]> => {
    const rpc = await getRpc();
    const raw: RawAgent[] = [];
    let cursor: string | undefined;
    do {
      const page = await rpc.agents.list({
        filter: { includeArchived: true, includeBackground: true },
        sort: [{ key: "created_at", direction: "desc" }],
        page: { limit: 200, ...(cursor ? { cursor } : {}) },
      });
      raw.push(...page.entries.map((entry) => entry.agent));
      cursor = page.pageInfo.nextCursor ?? undefined;
    } while (cursor);
    return raw.map(toAgentSnapshot);
  };

  const inspectAgent = async (agentId: string): Promise<AgentSnapshot> => {
    const rpc = await getRpc();
    const result = await rpc.agents.ref(agentId).refresh();
    if (!result) throw new Error(`Agent not found: ${agentId}`);
    return toAgentSnapshot(result.agent);
  };

  const agentTimeline = async (agentId: string): Promise<TimelineItem[]> => {
    const rpc = await getRpc();
    // `limit: 0` returns all matching rows for the window in one oldest-first response.
    const page = await rpc.agents.ref(agentId).timeline.refetch({
      direction: "tail",
      limit: 0,
      projection: "projected",
    });
    return page.entries.map((entry) => entry.item);
  };

  const configureProvider = async (id: string, config: Record<string, unknown>) => {
    const rpc = await getRpc();
    await rpc.config.patch({ providers: { [id]: config } });
  };

  const close = async () => {
    closed = true;
    // Waits for a pending connect, so a late socket is closed too.
    const rpc = await rpcPromise?.catch(() => null);
    await rpc?.close().catch(() => {});
  };

  return {
    daemon: { ...cli, agentTimeline, listAgents, inspectAgent, configureProvider },
    close,
  };
}
