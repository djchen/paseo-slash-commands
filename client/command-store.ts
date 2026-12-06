import type { PluginClientContext, PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import { isUsableName, watchCommands, type Command, type Snapshot } from "../shared/commands";
import { isReserved } from "../shared/reserved";

type CommandList = Pick<Snapshot, "commands" | "problems">;

export type CommandStoreState =
  | { status: "loading" }
  | { status: "error" | "unreadable"; error: string; lastGood: CommandList | null }
  | { status: "ready"; snapshot: CommandList };

/** For display and name registration, even when the catalog is stale. */
export function lastGoodSnapshot(state: CommandStoreState): CommandList | null {
  if (state.status === "ready") return state.snapshot;
  return state.status === "loading" ? null : state.lastGood;
}

export function loadError(state: CommandStoreState): string | null {
  if (state.status === "loading" || state.status === "ready") return null;
  const stale = state.lastGood ? " Showing the last successful scan. Slash commands are unavailable." : "";
  if (state.status === "error") return `Couldn't load commands: ${state.error}. Retrying…${stale}`;
  return `Couldn't read the commands folder: ${state.error}${stale}`;
}

export interface CommandStore {
  getState(): CommandStoreState;
  listen(listener: () => void): () => void;
  dispose(): void;
}

/** The commands Paseo can run: usable names that aren't reserved. */
export function runnableCommands(snapshot: Pick<Snapshot, "commands">): Command[] {
  return snapshot.commands.filter((command) => isUsableName(command.name) && !isReserved(command.name));
}

/** Resolve queued invocations against the current catalog, never the last good list. */
export function requireCommand(store: CommandStore, name: string): Command {
  const state = store.getState();
  if (state.status === "unreadable") {
    throw new Error("Slash commands are unavailable because the commands folder couldn't be read. See Slash Commands in Settings.");
  }
  if (state.status !== "ready") {
    throw new Error("Slash commands are unavailable. Wait for the command list to refresh and try again.");
  }
  const command = runnableCommands(state.snapshot).find((candidate) => candidate.name === name);
  if (!command) throw new Error(`/${name} was removed`);
  return command;
}

const MIN_RETRY_MS = 1000;
const MAX_RETRY_MS = 30_000;

/**
 * One subscription feeds the agent commands, draft picker, and settings for this host.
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
    retryTimer = setTimeout(() => {
      retryTimer = null;
      start();
    }, retryMs);
    retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
    setState({ status: "error", error: message(error), lastGood: lastGoodSnapshot(state) });
    void old?.release().catch(() => {});
  }

  function start() {
    if (disposed) return;
    const current = ++attempt;
    let subscription: PluginSubscriptionHandle;
    try {
      subscription = client.subscribe(
        watchCommands,
        {},
        ({ commands, problems, error }) => {
          if (disposed || current !== attempt) return;
          retryMs = MIN_RETRY_MS;
          if (error === undefined) {
            setState({ status: "ready", snapshot: { commands, problems } });
          } else {
            setState({ status: "unreadable", error, lastGood: lastGoodSnapshot(state) });
          }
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
    void subscription.ready.catch((error) => fail(current, error));
    // A close can arrive before subscribe returns its handle.
    if (disposed || current !== attempt) void subscription.release().catch(() => {});
    else handle = subscription;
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
