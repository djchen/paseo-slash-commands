import type { PluginClientContext, PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import { watchCommands, type Snapshot } from "../shared/commands";

export type CommandStoreState =
  | { status: "loading" }
  | { status: "error"; error: string }
  | { status: "ready"; snapshot: Snapshot };

export interface CommandStore {
  getState(): CommandStoreState;
  listen(listener: () => void): () => void;
  dispose(): void;
}

const MIN_RETRY_MS = 1000;
const MAX_RETRY_MS = 30_000;

/**
 * The latest `{ commands, problems }` from this host. One subscription feeds both the slash
 * command registrations and the settings screen.
 */
export function createCommandStore(client: Pick<PluginClientContext, "subscribe">): CommandStore {
  const listeners = new Set<() => void>();
  let state: CommandStoreState = { status: "loading" };
  let handle: PluginSubscriptionHandle | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryMs = MIN_RETRY_MS;
  let disposed = false;
  /** Bumped per attempt so a late callback from an old subscription is ignored. */
  let attempt = 0;

  function setState(next: CommandStoreState) {
    state = next;
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // A failing listener doesn't stop the others.
      }
    }
  }

  function message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  function fail(current: number, error: unknown) {
    if (disposed || current !== attempt) return;
    attempt++;
    const old = handle;
    handle = null;
    void old?.release().catch(() => {});
    // Keep showing the last list while retrying; only report the error when there's none.
    if (state.status !== "ready") setState({ status: "error", error: message(error) });
    retryTimer = setTimeout(() => {
      retryTimer = null;
      start();
    }, retryMs);
    retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
  }

  function start() {
    if (disposed) return;
    const current = ++attempt;
    try {
      handle = client.subscribe(
        watchCommands,
        {},
        (snapshot) => {
          if (disposed || current !== attempt) return;
          retryMs = MIN_RETRY_MS;
          setState({ status: "ready", snapshot });
        },
        {
          onClosed: ({ error }) => fail(current, error ?? new Error("Command list closed")),
        },
      );
    } catch (error) {
      // `attempt` is already `current`, so fail() schedules the retry.
      fail(current, error);
      return;
    }
    handle.ready.catch((error) => fail(current, error));
  }

  start();

  return {
    getState: () => state,
    listen(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      attempt++;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      const old = handle;
      handle = null;
      void old?.release().catch(() => {});
      listeners.clear();
    },
  };
}
