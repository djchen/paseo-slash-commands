import { promises as fs, watch, type FSWatcher } from "node:fs";
import type { Snapshot } from "../shared/commands";
import { errorMessage } from "../shared/errors";
import { describeFsError, errorCode } from "./fs-errors";

export type SnapshotListener = (snapshot: Snapshot) => void | Promise<void>;

export interface CommandsWatcher {
  /** Sends the latest full list until the returned function runs. Slow subscribers may skip intermediate states. */
  subscribe(listener: SnapshotListener): () => void;
  /** Rescans now and offers the result to subscribers without waiting for delivery. */
  refresh(): Promise<void>;
  close(): void;
}

export interface WatcherOptions {
  dir: string;
  /** Change detection keys commands by `(fileName, revision)`, so `revision` must change when any command field changes. */
  scan(): Promise<Snapshot>;
  debounceMs?: number;
  pollMs?: number;
  log?: (message: string) => void;
  /** Runs when the last subscriber leaves or the watcher closes, to release what scans keep. */
  onIdle?: () => void;
}

function snapshotKey(snapshot: Snapshot): string {
  return JSON.stringify([
    snapshot.commands.map(({ fileName, revision }) => [fileName, revision]),
    snapshot.problems,
    snapshot.error ?? null,
  ]);
}

interface Delivery {
  attemptedKey?: string;
}

interface Activation {
  ready: Promise<void>;
  queued?: Promise<void>;
  polling?: boolean;
}

/**
 * One `fs.watch` on the commands folder, shared by every subscriber. Events are hints to rescan.
 * A poll reconciles changes the folder watch misses, including edits to symlink targets.
 */
export function createCommandsWatcher(options: WatcherOptions): CommandsWatcher {
  const { dir, debounceMs = 100, pollMs = 3000 } = options;
  const listeners = new Map<SnapshotListener, Delivery>();
  const sending = new WeakSet<SnapshotListener>();
  let active: Activation | null = null;
  let watcher: FSWatcher | null = null;
  let identity: string | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let retryPending = false;
  let latest: Snapshot | null = null;
  let latestKey = "";
  const loggedScanFailures = new Set<string>();
  const loggedWatchFailures = new Set<string>();
  let scanning: Promise<void> | null = null;

  /** Logs each failure once until `seen` is cleared. */
  function logOnce(seen: Set<string>, line: string) {
    if (seen.has(line)) return;
    seen.add(line);
    options.log?.(line);
  }

  async function deliver(listener: SnapshotListener) {
    const state = listeners.get(listener);
    if (!state || !latest || sending.has(listener) || state.attemptedKey === latestKey) return;
    // A rejected push is a validation failure, so only a changed snapshot is worth offering again.
    state.attemptedKey = latestKey;
    sending.add(listener);
    try {
      await listener(latest);
    } catch (error) {
      options.log?.(`snapshot delivery failed: ${errorMessage(error)}`);
    } finally {
      sending.delete(listener);
    }
    // A reused listener waits for its old send, but inherits none of its state.
    void deliver(listener);
  }

  async function doScan(activation: Activation): Promise<void> {
    if (active !== activation) return;
    // A refresh can cover a pending event, but a retry needs its delay for a lock to clear.
    const consumedDebounce = retryPending ? null : debounceTimer;
    if (consumedDebounce) {
      clearTimeout(consumedDebounce);
      debounceTimer = null;
    }
    let snapshot: Snapshot;
    try {
      snapshot = await options.scan();
    } catch (error) {
      if (active !== activation) return;
      logOnce(loggedScanFailures, `scan failed: ${errorMessage(error)}`);
      // Clients show the reason without the errno prefix or path; the log keeps both. Listing
      // `<dir>/.` gives ENOTDIR when the folder itself is a file, not only a parent.
      const reason =
        errorCode(error) === "ENOTDIR"
          ? "the folder or one of its parents is a file"
          : describeFsError(error);
      snapshot = { commands: [], problems: [], error: reason };
    }
    if (active !== activation) return;
    // Give back the retry this scan consumed, once, if it failed or found a new problem: a transient
    // read error may clear without another event. Problems already delivered wait for the poll, and
    // a newer event's timer already covers its change.
    if (
      consumedDebounce &&
      !debounceTimer &&
      (snapshot.error !== undefined ||
        (snapshot.problems.length > 0 &&
          JSON.stringify(snapshot.problems) !== JSON.stringify(latest?.problems)))
    ) {
      retryPending = true;
      scheduleScan(activation);
    }
    if (snapshot.error === undefined) loggedScanFailures.clear();
    const key = snapshotKey(snapshot);
    if (key !== latestKey) {
      latest = snapshot;
      latestKey = key;
    }
    for (const listener of listeners.keys()) void deliver(listener);
  }

  /** Scans never overlap; a request during a scan gets one more scan after it. */
  async function requestScan(activation: Activation): Promise<void> {
    await activation.ready;
    if (active !== activation) return;
    if (!scanning) {
      scanning = Promise.resolve()
        .then(() => doScan(activation))
        .finally(() => {
          scanning = null;
        });
      return scanning;
    }
    if (!activation.queued) {
      activation.queued = scanning.then(() => {
        activation.queued = undefined;
        return requestScan(activation);
      });
    }
    return activation.queued;
  }

  function scheduleScan(activation: Activation) {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      retryPending = false;
      void requestScan(activation);
    }, debounceMs);
  }

  function detach() {
    watcher?.close();
    watcher = null;
    identity = null;
  }

  async function folderIdentity(): Promise<string | null> {
    try {
      const stat = await fs.stat(dir);
      return stat.isDirectory() ? `${stat.dev}:${stat.ino}` : null;
    } catch {
      return null;
    }
  }

  async function sync(activation: Activation): Promise<void> {
    const current = await folderIdentity();
    if (active !== activation || (current === identity && watcher)) return;
    detach();
    if (current === null) return;
    try {
      const next = watch(dir, { persistent: false }, () => {
        if (watcher === next) scheduleScan(activation);
      });
      next.on("error", () => {
        if (watcher !== next) return;
        detach();
        void requestScan(activation);
      });
      watcher = next;
      identity = current;
      loggedWatchFailures.clear();
    } catch (error) {
      logOnce(loggedWatchFailures, `watch failed: ${errorMessage(error)}`);
    }
  }

  async function poll(activation: Activation) {
    if (active !== activation || activation.polling) return;
    activation.polling = true;
    try {
      await sync(activation);
      if (active !== activation) return;
      await requestScan(activation);
    } finally {
      activation.polling = false;
    }
  }

  function activate(): Activation {
    async function start(): Promise<void> {
      if (active !== activation) return;
      // Attach before the first read so no change is missed.
      await sync(activation);
      if (active === activation) pollTimer = setInterval(() => void poll(activation), pollMs);
    }
    // Deferred so `active` is assigned before start() checks it.
    const activation: Activation = { ready: Promise.resolve().then(start) };
    active = activation;
    return activation;
  }

  function deactivate() {
    // Idle already: `sync` and `start` recheck the activation, so nothing outlives it to clean up.
    if (!active) return;
    active = null;
    if (pollTimer) clearInterval(pollTimer);
    if (debounceTimer) clearTimeout(debounceTimer);
    pollTimer = null;
    debounceTimer = null;
    retryPending = false;
    detach();
    latest = null;
    latestKey = "";
    loggedScanFailures.clear();
    loggedWatchFailures.clear();
    options.onIdle?.();
  }

  return {
    subscribe(listener) {
      const state: Delivery = {};
      listeners.set(listener, state);
      void requestScan(active ?? activate());
      return () => {
        if (listeners.get(listener) !== state) return;
        listeners.delete(listener);
        if (listeners.size === 0) deactivate();
      };
    },
    refresh() {
      return active ? requestScan(active) : Promise.resolve();
    },
    close() {
      listeners.clear();
      deactivate();
    },
  };
}
