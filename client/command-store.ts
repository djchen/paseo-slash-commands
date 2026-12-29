// The `commands.watch` subscription shared by the registrar, picker, preset pill and Settings.
// Invariants: arm timers before notifying listeners (a listener may dispose the store); keep the
// last good list through outages so names stay registered and submissions fail visibly; after
// losing `ready`, report a stalled reconnect after `RECONNECT_GRACE_MS` even mid-retry.
import type { PluginClientContext, PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import { watchCommands, type Command, type Snapshot } from "../shared/commands";
import { isReserved } from "../shared/reserved";
import { errorText, inlineReason } from "./settings/names";

type CommandList = Pick<Snapshot, "commands" | "problems">;

export type CommandStoreState =
  | { status: "loading" }
  /** A ready subscription failed; retrying quietly. Not ready: nothing runs or expands. */
  | { status: "reconnecting"; lastGood: CommandList }
  | { status: "error" | "unreadable"; error: string; lastGood: CommandList | null }
  | { status: "ready"; snapshot: CommandList };

/** For display and name registration, even when the catalog is stale. */
export function lastGoodSnapshot(state: CommandStoreState): CommandList | null {
  if (state.status === "ready") return state.snapshot;
  return state.status === "loading" ? null : state.lastGood;
}

export interface LoadNotice {
  tone: "muted" | "warning" | "danger";
  text: string;
  detail?: string;
}

const RECONNECTING =
  "Reconnecting… Showing the last list; slash commands won't run until it's back.";

/** What Settings shows above the list while the catalog isn't ready, or null. */
export function loadNotice(state: CommandStoreState): LoadNotice | null {
  switch (state.status) {
    case "loading":
    case "ready":
      return null;
    case "reconnecting":
      return { tone: "muted", text: RECONNECTING };
    case "error": {
      const text = state.lastGood ? RECONNECTING : "Couldn't load commands. Retrying…";
      return state.error
        ? { tone: "warning", text, detail: `Last error: ${state.error}` }
        : { tone: "warning", text };
    }
    case "unreadable": {
      const stale = state.lastGood
        ? " Showing the last list; slash commands won't run until the folder can be read."
        : "";
      return {
        tone: "danger",
        text: `Couldn't read the commands folder: ${inlineReason(state.error)}.${stale}`,
      };
    }
  }
}

export interface CommandStore {
  getState(): CommandStoreState;
  listen(listener: () => void): () => void;
  dispose(): void;
}

/**
 * The commands Paseo can run: those a built-in doesn't shadow. The daemon already reports unusable
 * names as problems, so they never reach the list.
 */
export function runnableCommands(snapshot: Pick<Snapshot, "commands">): Command[] {
  return snapshot.commands.filter((command) => !isReserved(command.name));
}

/** The commands Paseo still routes to the plugin, including the last good list while reconnecting. */
export function routedCommands(state: CommandStoreState): Command[] {
  const snapshot = lastGoodSnapshot(state);
  return snapshot ? runnableCommands(snapshot) : [];
}

/** Resolve queued invocations against the current catalog, never the last good list. */
export function requireCommand(store: CommandStore, name: string): Command {
  const state = store.getState();
  if (state.status === "unreadable") {
    throw new Error(
      `Slash commands won't run because the commands folder couldn't be read. See ${SETTINGS_PATH}.`,
    );
  }
  if (state.status !== "ready") {
    throw new Error(
      "Slash commands won't run until the command list is back. Try again in a moment.",
    );
  }
  const command = runnableCommands(state.snapshot).find((candidate) => candidate.name === name);
  if (!command) throw missingCommandError(name);
  return command;
}

const SETTINGS_PATH = "Settings → Plugins → Installed → Slash Commands";

/** A command that isn't in the runnable list or that the server couldn't read. */
export function missingCommandError(name: string): Error {
  return new Error(`/${name} was removed or can't be read. See ${SETTINGS_PATH}.`);
}

const MIN_RETRY_MS = 1000;
const MAX_RETRY_MS = 30_000;
/**
 * How long a failure from `ready` stays quiet. `paseo plugin reload` closes the subscription and
 * refuses new ones until the plugin is ready, after which Paseo replaces the client installation.
 */
const RECONNECT_GRACE_MS = 5000;

/**
 * One subscription feeds the agent commands, draft picker, and settings for this host.
 */
export function createCommandStore(client: Pick<PluginClientContext, "subscribe">): CommandStore {
  const listeners = new Set<() => void>();
  let state: CommandStoreState = { status: "loading" };
  let handle: PluginSubscriptionHandle | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryMs = MIN_RETRY_MS;
  /** Set only while reconnecting; when it fires, the outage is reported even if a retry is pending. */
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  let lastFailure: unknown = null;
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

  function clearGrace() {
    if (graceTimer) clearTimeout(graceTimer);
    graceTimer = null;
  }

  function onGraceExpired() {
    graceTimer = null;
    // Report even with an attempt in flight: it may never settle. A later snapshot still recovers.
    if (state.status === "reconnecting") {
      setState({ status: "error", error: errorText(lastFailure), lastGood: state.lastGood });
    }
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
    lastFailure = error;
    // Timers are armed before setState: a listener may dispose the store.
    if (state.status === "ready") {
      graceTimer = setTimeout(onGraceExpired, RECONNECT_GRACE_MS);
      setState({ status: "reconnecting", lastGood: state.snapshot });
    } else if (state.status !== "reconnecting") {
      setState({ status: "error", error: errorText(error), lastGood: lastGoodSnapshot(state) });
    }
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
          clearGrace();
          retryMs = MIN_RETRY_MS;
          if (error === undefined) {
            setState({ status: "ready", snapshot: { commands, problems } });
          } else {
            setState({ status: "unreadable", error, lastGood: lastGoodSnapshot(state) });
          }
        },
        {
          onClosed: ({ error }) =>
            fail(current, error ?? new Error("Lost connection to the command list")),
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
      clearGrace();
      const old = handle;
      handle = null;
      void old?.release().catch(() => {});
      listeners.clear();
    },
  };
}
