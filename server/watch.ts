import { promises as fs, watch, type FSWatcher } from "node:fs";
import type { Snapshot } from "../shared/commands";

export type SnapshotListener = (snapshot: Snapshot) => void | Promise<void>;

export interface CommandsWatcher {
  /** Sends the full list now and after every change, until the returned function runs. */
  subscribe(listener: SnapshotListener): () => void;
  /** Rescans now and pushes the result if it changed. Resolves after the push. */
  refresh(): Promise<void>;
  close(): void;
}

export interface WatcherOptions {
  dir: string;
  scan(): Promise<Snapshot>;
  debounceMs?: number;
  pollMs?: number;
  log?: (message: string) => void;
}

const EMPTY: Snapshot = { commands: [], problems: [] };

/**
 * One `fs.watch` on the commands folder, shared by every subscriber. Events are hints to rescan.
 * A poll re-attaches when the folder is deleted, recreated, or replaced.
 */
export function createCommandsWatcher(options: WatcherOptions): CommandsWatcher {
  const { dir, debounceMs = 100, pollMs = 3000 } = options;
  const listeners = new Map<SnapshotListener, { delivered: boolean }>();
  let watcher: FSWatcher | null = null;
  let identity: string | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let latest: Snapshot | null = null;
  let latestKey = "";
  let scanning: Promise<void> | null = null;
  let queued: Promise<void> | null = null;
  let polling = false;

  function deliver(listener: SnapshotListener, snapshot: Snapshot) {
    const state = listeners.get(listener);
    if (!state) return;
    state.delivered = true;
    try {
      Promise.resolve(listener(snapshot)).catch(() => {});
    } catch {
      // One subscriber failing doesn't stop the others.
    }
  }

  async function doScan(): Promise<void> {
    let snapshot: Snapshot;
    try {
      snapshot = await options.scan();
    } catch (error) {
      options.log?.(`scan failed: ${error instanceof Error ? error.message : String(error)}`);
      snapshot = EMPTY;
    }
    const key = JSON.stringify(snapshot);
    const changed = key !== latestKey;
    latest = snapshot;
    latestKey = key;
    for (const [listener, state] of listeners) {
      if (changed || !state.delivered) deliver(listener, snapshot);
    }
  }

  /** Scans never overlap; a request during a scan gets one more scan after it. */
  function requestScan(): Promise<void> {
    if (!scanning) {
      scanning = doScan().finally(() => {
        scanning = null;
      });
      return scanning;
    }
    if (!queued) {
      queued = scanning.then(() => {
        queued = null;
        return requestScan();
      });
    }
    return queued;
  }

  function scheduleScan() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void requestScan();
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

  /** Attaches to the folder if it exists and isn't already watched. Returns true if it changed. */
  async function sync(): Promise<boolean> {
    const current = await folderIdentity();
    if (current !== null && current === identity && watcher) return false;
    if (current === null) {
      if (!watcher && identity === null) return false;
      detach();
      return true;
    }
    detach();
    try {
      const next = watch(dir, { persistent: false }, () => scheduleScan());
      next.on("error", () => {
        if (watcher !== next) return;
        detach();
        void requestScan();
      });
      watcher = next;
      identity = current;
    } catch (error) {
      options.log?.(`watch failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    return true;
  }

  async function poll() {
    if (polling || listeners.size === 0) return;
    polling = true;
    try {
      if (await sync()) await requestScan();
    } finally {
      polling = false;
    }
  }

  async function activate() {
    pollTimer = setInterval(() => void poll(), pollMs);
    // Attach before the first read so no change is missed.
    await sync();
  }

  function deactivate() {
    if (pollTimer) clearInterval(pollTimer);
    if (debounceTimer) clearTimeout(debounceTimer);
    pollTimer = null;
    debounceTimer = null;
    detach();
    latest = null;
    latestKey = "";
  }

  return {
    subscribe(listener) {
      const first = listeners.size === 0;
      listeners.set(listener, { delivered: false });
      const ready = first ? activate() : Promise.resolve();
      void ready.then(() => requestScan()).then(() => {
        const state = listeners.get(listener);
        if (state && !state.delivered && latest) deliver(listener, latest);
      });
      return () => {
        if (!listeners.delete(listener)) return;
        if (listeners.size === 0) deactivate();
      };
    },
    refresh() {
      if (listeners.size === 0) return Promise.resolve();
      return requestScan();
    },
    close() {
      listeners.clear();
      deactivate();
    },
  };
}
