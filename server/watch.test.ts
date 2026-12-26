import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { EventEmitter } from "node:events";
import * as nodeFs from "node:fs";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCommandStore as createClientCommandStore } from "../client/command-store";
import { createRegistrar } from "../client/register";
import contribute from "../index.server";
import {
  deleteCommand,
  getCommand,
  saveCommand,
  watchCommands,
  type Command,
  type SaveInput,
  type Snapshot,
} from "../shared/commands";
import { createCommandStore, defaultCommandsDir, type CommandStore } from "./store";
import * as commandWatch from "./watch";
import { createCommandsWatcher, type CommandsWatcher } from "./watch";
import { deferred } from "../test/deferred";

// Paseo supplies `getPaseoClient` to the client bundle at runtime; the host stays online here.
const agentApi = vi.hoisted(() => ({ ref: (_agentId: string): unknown => undefined }));
vi.mock("@getpaseo/plugin/client", () => ({
  getPaseoClient: () => ({ agents: { ref: (agentId: string) => agentApi.ref(agentId) } }),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof nodeFs>();
  return { ...actual, watch: vi.fn(actual.watch) };
});

let root: string;
let dir: string;
let store: CommandStore;
let watcher: CommandsWatcher;
let scans: number;
let scanError: Error | undefined;
let logs: string[];
let snapshots: Snapshot[];
let release: () => void;

const latest = () => snapshots.at(-1);
const names = () =>
  latest()?.commands.map((command) => `${command.name}:${command.template}`) ?? null;

async function waitFor(check: () => boolean, timeoutMs = 3000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const pollMs = 60;

/** A fake folder watch that the next `fs.watch` call returns, wired to the watcher's listener. */
function fakeFsWatcher() {
  const events: nodeFs.FSWatcher = Object.assign(new EventEmitter(), {
    // Like a real FSWatcher, keeps its listeners, so the watcher's own guard must ignore stale events.
    close: vi.fn(),
    ref: () => events,
    unref: () => events,
  });
  vi.mocked(nodeFs.watch).mockImplementationOnce((_file, ...args) => {
    events.on("change", args.at(-1)!);
    return events;
  });
  return events;
}

/** Runs the plugin's server contribution against a fake server, capturing its handlers. */
function contributeServer() {
  const handlers = new Map<unknown, unknown>();
  const server: Pick<PluginServerContext, "handle"> = {
    handle(contract: unknown, handler: unknown) {
      handlers.set(contract, handler);
    },
  };
  const dispose = contribute(server as PluginServerContext);
  const watchHandler = handlers.get(watchCommands) as (
    input: Record<string, never>,
    ctx: { push: (snapshot: Snapshot) => Promise<void> },
  ) => () => void;
  return { handlers, dispose, watchHandler };
}

async function startWatcher() {
  release = watcher.subscribe((snapshot) => void snapshots.push(snapshot));
  await waitFor(() => snapshots.length === 1);
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "slash-watch-"));
  dir = path.join(root, "commands");
  await fs.mkdir(dir);
  store = createCommandStore(dir);
  scans = 0;
  scanError = undefined;
  logs = [];
  snapshots = [];
  watcher = createCommandsWatcher({
    dir,
    debounceMs: 40,
    pollMs,
    scan: () => {
      scans++;
      if (scanError !== undefined) throw scanError;
      return store.scan();
    },
    log: (message) => void logs.push(message),
  });
});

afterEach(async () => {
  watcher.close();
  vi.mocked(nodeFs.watch).mockReset();
  vi.restoreAllMocks();
  vi.useRealTimers();
  await fs.rm(root, { recursive: true, force: true });
});

describe("watcher", () => {
  beforeEach(startWatcher);

  it("sends the list on start", () => {
    expect(latest()).toEqual({ commands: [], problems: [] });
  });

  it("reports a failed scan and retries until the same folder can be read", async () => {
    scanError = new Error("EACCES: permission denied");
    await watcher.refresh();
    expect(latest()).toEqual({ commands: [], problems: [], error: "EACCES: permission denied" });
    const before = scans;
    await waitFor(() => scans >= before + 2);
    expect(logs).toEqual(["scan failed: EACCES: permission denied"]);

    scanError = undefined;
    await waitFor(() => latest()?.error === undefined);
    expect(latest()).toEqual({ commands: [], problems: [] });
  });

  it.skipIf(process.platform === "win32")(
    "reports EACCES when the commands folder loses search permission and recovers",
    async ({ skip }) => {
      const file = path.join(dir, "a.md");
      await fs.writeFile(file, "A");
      await watcher.refresh();
      expect(names()).toEqual(["a:A"]);
      const good = latest();
      const mode = (await fs.stat(dir)).mode & 0o7777;

      await fs.chmod(dir, 0o600);
      try {
        const listed = await fs.readdir(dir).then(
          (files) => files.includes("a.md"),
          (error: NodeJS.ErrnoException) => {
            if (error.code !== "EACCES") throw error;
            return false;
          },
        );
        if (!listed) return skip();

        const blocked = await fs.lstat(file).then(
          () => false,
          (error: NodeJS.ErrnoException) => {
            if (error.code !== "EACCES") throw error;
            return true;
          },
        );
        if (!blocked) return skip();

        await watcher.refresh();
        expect(latest()).toEqual({
          commands: [],
          problems: [],
          error: "permission denied",
        });
      } finally {
        await fs.chmod(dir, mode);
      }

      await watcher.refresh();
      expect(latest()).toEqual(good);
    },
  );

  it("reports ENOTDIR when the commands path is a file and recovers when it's a folder again", async () => {
    await fs.rmdir(dir);
    await fs.writeFile(dir, "Not a directory");
    await watcher.refresh();
    expect(latest()).toEqual({
      commands: [],
      problems: [],
      error: "the folder or one of its parents is a file",
    });
    expect(logs).toEqual([expect.stringContaining("scan failed: ENOTDIR")]);

    await fs.unlink(dir);
    await fs.mkdir(dir);
    await watcher.refresh();
    expect(latest()).toEqual({ commands: [], problems: [] });
  });

  it("delivers alternating failures but logs each message once until a successful scan", async () => {
    const denied = "EACCES: permission denied";
    const busy = "EBUSY: resource busy";
    for (const message of [denied, busy, denied, busy]) {
      scanError = new Error(message);
      await watcher.refresh();
    }
    expect(snapshots.map((snapshot) => snapshot.error)).toEqual([
      undefined,
      denied,
      busy,
      denied,
      busy,
    ]);
    expect(logs).toEqual([`scan failed: ${denied}`, `scan failed: ${busy}`]);

    scanError = undefined;
    await watcher.refresh();
    scanError = new Error(denied);
    await watcher.refresh();
    expect(logs).toEqual([
      `scan failed: ${denied}`,
      `scan failed: ${busy}`,
      `scan failed: ${denied}`,
    ]);
  });

  it("logs each errno once even when the failing path changes", async () => {
    const failure = (code: string, file: string) =>
      Object.assign(new Error(`${code}: too many open files, open '${file}'`), { code });
    for (const error of [
      failure("EMFILE", "a.md"),
      failure("EMFILE", "b.md"),
      failure("ENFILE", "c.md"),
    ]) {
      scanError = error;
      await watcher.refresh();
    }
    expect(logs).toEqual([
      "scan failed: EMFILE: too many open files, open 'a.md'",
      "scan failed: ENFILE: too many open files, open 'c.md'",
    ]);
    expect(snapshots.map((snapshot) => snapshot.error)).toEqual([undefined, "too many open files"]);

    scanError = undefined;
    await watcher.refresh();
    scanError = failure("EMFILE", "b.md");
    await watcher.refresh();
    expect(logs).toHaveLength(3);
    expect(logs[2]).toBe("scan failed: EMFILE: too many open files, open 'b.md'");
  });

  it("reports a scan that runs out of file descriptors and recovers after", async () => {
    await fs.writeFile(path.join(dir, "a.md"), "A");
    await watcher.refresh();
    expect(names()).toEqual(["a:A"]);

    const open = vi
      .spyOn(fs, "open")
      .mockRejectedValue(
        Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" }),
      );
    await watcher.refresh();
    expect(latest()).toEqual({ commands: [], problems: [], error: "too many open files" });

    open.mockRestore();
    await watcher.refresh();
    expect(names()).toEqual(["a:A"]);
  });

  it("empties the list when the folder is deleted and recovers when it's recreated", async () => {
    await fs.writeFile(path.join(dir, "a.md"), "A");
    await waitFor(() => names()?.length === 1);
    await fs.rm(dir, { recursive: true });
    await waitFor(() => names()?.length === 0);
    expect(latest()?.error).toBeUndefined();
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, "b.md"), "B");
    await waitFor(() => names()?.[0] === "b:B");
  });

  it("only pushes when the list changed", async () => {
    const count = snapshots.length;
    await watcher.refresh();
    await watcher.refresh();
    expect(snapshots.length).toBe(count);
  });

  it("pushes a preset-only edit", async () => {
    const file = path.join(dir, "run.md");
    await fs.writeFile(file, "---\npaseo-provider: mock\n---\nRun\n");
    await watcher.refresh();
    const first = latest()!.commands.find((command) => command.name === "run")!;
    const count = snapshots.length;

    await fs.writeFile(file, "---\npaseo-provider: other\n---\nRun\n");
    await watcher.refresh();
    expect(snapshots.length).toBe(count + 1);
    const second = latest()!.commands.find((command) => command.name === "run")!;
    expect(second.revision).not.toBe(first.revision);
    expect(second.preset?.values.provider).toBe("other");
  });

  it("pushes when a problem's error changes even if its symlink revision stays the same", async () => {
    const target = path.join(root, "target");
    // "dir" matches the folder created below on Windows; POSIX ignores the type argument.
    await fs.symlink(target, path.join(dir, "broken.md"), "dir");
    await watcher.refresh();
    const first = latest()!.problems[0]!;
    expect(first.error).toBe("Symlink target is missing");

    await fs.mkdir(target);
    await watcher.refresh();
    const second = latest()!.problems[0]!;
    expect(second.revision).toBe(first.revision);
    expect(second.error).toBe("Is a folder, not a file");
  });

  it("sends the current list to a late subscriber and stops after release", async () => {
    await fs.writeFile(path.join(dir, "a.md"), "A");
    await watcher.refresh();
    expect(names()).toEqual(["a:A"]);
    const second: Snapshot[] = [];
    const off = watcher.subscribe((snapshot) => void second.push(snapshot));
    await waitFor(() => second.length === 1);
    expect(second[0]!.commands).toHaveLength(1);

    off();
    await fs.writeFile(path.join(dir, "b.md"), "B");
    await watcher.refresh();
    expect(names()).toEqual(["a:A", "b:B"]);
    expect(second).toHaveLength(1);

    // The last release deactivates the watcher, so a refresh resolves without scanning.
    release();
    const before = scans;
    await fs.writeFile(path.join(dir, "c.md"), "C");
    await watcher.refresh();
    expect(scans).toBe(before);
  });

  // Real timers: the poll backs up fs.watch if it misses or merges the rename.
  it("sees an editor's rename-save", async () => {
    await fs.writeFile(path.join(dir, "fix.md"), "Old");
    await watcher.refresh();
    expect(names()).toEqual(["fix:Old"]);
    const temp = path.join(dir, ".fix.md.swp");
    await fs.writeFile(temp, "New");
    await fs.rename(temp, path.join(dir, "fix.md"));
    await waitFor(() => names()?.[0] === "fix:New");
  });
});

describe("watcher with controlled polls", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  });

  it("pushes on refresh without waiting for the watcher", async () => {
    // A write through a symlink isn't seen by the folder watcher.
    const target = path.join(root, "target.md");
    await fs.writeFile(target, "Old");
    await fs.symlink(target, path.join(dir, "linked.md"));
    await startWatcher();
    expect(names()).toEqual(["linked:Old"]);
    await fs.writeFile(target, "New");
    await watcher.refresh();
    expect(names()).toEqual(["linked:New"]);
  });

  describe("with fake debounce timers", () => {
    beforeEach(() => {
      vi.useRealTimers();
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"],
      });
    });

    /**
     * Subscribes to the current watcher and waits for its first snapshot. `waitFor` needs a real
     * `setTimeout`, so these tests wait on deliveries instead; `onSnapshot` sees every one.
     */
    async function subscribeAndWait(onSnapshot?: (snapshot: Snapshot) => void) {
      const first = deferred();
      release = watcher.subscribe((snapshot) => {
        snapshots.push(snapshot);
        first.resolve();
        onSnapshot?.(snapshot);
      });
      await first.promise;
    }

    /** Waits for the first delivery with a command, through `subscribeAndWait`'s callback. */
    function recoveredOnCommand() {
      const recovered = deferred();
      return {
        onSnapshot: (snapshot: Snapshot) => {
          if (snapshot.commands.length > 0) recovered.resolve();
        },
        promise: recovered.promise,
      };
    }

    it("re-attaches when the folder is replaced by another at the same path", async () => {
      const first = fakeFsWatcher();
      const second = fakeFsWatcher();
      const watch = vi.mocked(nodeFs.watch);
      let arrived = deferred();
      await subscribeAndWait(() => arrived.resolve());
      expect(names()).toEqual([]);

      const other = path.join(root, "other");
      await fs.mkdir(other);
      await fs.writeFile(path.join(other, "x.md"), "X");
      await fs.rename(dir, path.join(root, "old"));
      await fs.rename(other, dir);
      arrived = deferred();
      await vi.advanceTimersByTimeAsync(pollMs);
      await arrived.promise;
      expect(names()).toEqual(["x:X"]);
      expect(watch).toHaveBeenCalledTimes(2);
      expect(first.close).toHaveBeenCalledOnce();

      // An event on the old handle schedules nothing; only the poll interval remains.
      const before = scans;
      first.emit("change", "rename", "z.md");
      expect(vi.getTimerCount()).toBe(1);

      await fs.writeFile(path.join(dir, "y.md"), "Y");
      arrived = deferred();
      second.emit("change", "rename", "y.md");
      // The debounce ends before the next poll.
      await vi.advanceTimersByTimeAsync(40);
      await arrived.promise;
      expect(names()).toEqual(["x:X", "y:Y"]);
      expect(scans).toBe(before + 1);
    });

    it("scans once for a burst of changes before the poll runs", async () => {
      const events = fakeFsWatcher();
      const updated = deferred();
      await subscribeAndWait(() => {
        if (snapshots.length > 1) updated.resolve();
      });
      const before = scans;
      for (let i = 0; i < 10; i++) {
        const file = `c${i}.md`;
        await fs.writeFile(path.join(dir, file), `Body ${i}`);
        events.emit("change", "rename", file);
        if (i === 4) await vi.advanceTimersByTimeAsync(10);
      }
      // Pass the first events' deadline without reaching the last event's or the poll.
      await vi.advanceTimersByTimeAsync(39);
      expect(scans).toBe(before);
      await vi.advanceTimersByTimeAsync(1);
      await updated.promise;
      expect(names()).toHaveLength(10);
      expect(scans - before).toBe(1);
    });

    it("scans a busy folder without waiting for the poll or a quiet moment", async () => {
      const events = fakeFsWatcher();
      const scan = vi.fn(() => store.scan());
      watcher.close();
      watcher = createCommandsWatcher({ dir, scan });
      const recovered = recoveredOnCommand();
      await subscribeAndWait(recovered.onSnapshot);
      await fs.writeFile(path.join(dir, "a.md"), "A");
      events.emit("change", "rename", "a.md");
      // Another file's events keep restarting the 100 ms debounce, up to ten times its length (1 s).
      for (let elapsed = 0; elapsed < 1050; elapsed += 75) {
        expect(scan).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(75);
        events.emit("change", "change", "log.txt");
      }
      await vi.advanceTimersByTimeAsync(25);
      await recovered.promise;
      expect(names()).toEqual(["a:A"]);
      expect(scan).toHaveBeenCalledTimes(2);

      // Events that couldn't postpone that scan didn't lose their own: a new one starts a debounce.
      events.emit("change", "change", "log.txt");
      await vi.advanceTimersByTimeAsync(99);
      expect(scan).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(scan).toHaveBeenCalledTimes(3);
    });

    it("rescans for an event that arrives just before a busy folder's scan", async () => {
      const events = fakeFsWatcher();
      const scan = vi.fn(() => store.scan());
      watcher.close();
      watcher = createCommandsWatcher({ dir, scan });
      const locked = deferred();
      const recovered = recoveredOnCommand();
      await subscribeAndWait((snapshot) => {
        if (snapshot.problems.length > 0) locked.resolve();
        recovered.onSnapshot(snapshot);
      });
      events.emit("change", "change", "log.txt");
      for (let elapsed = 0; elapsed < 990; elapsed += 90) {
        await vi.advanceTimersByTimeAsync(90);
        events.emit("change", "change", "log.txt");
      }
      // The last event left the scan due at 1090 ms; this one can't postpone it.
      await vi.advanceTimersByTimeAsync(98);
      await fs.writeFile(path.join(dir, "a.md"), "A");
      // A lock that clears without another event.
      vi.spyOn(fs, "open").mockRejectedValueOnce(
        Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" }),
      );
      events.emit("change", "rename", "a.md");
      await vi.advanceTimersByTimeAsync(2);
      await locked.promise;
      expect(scan).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(99);
      expect(scan).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      await recovered.promise;
      expect(names()).toEqual(["a:A"]);
      expect(scan).toHaveBeenCalledTimes(3);
      // Only the poll interval remains, so the follow-up doesn't repeat.
      expect(vi.getTimerCount()).toBe(1);
    });

    it("closes the watch when Windows keeps reporting the removed folder", async () => {
      const events = fakeFsWatcher();
      const next = fakeFsWatcher();
      const removed = deferred();
      const recovered = recoveredOnCommand();
      await fs.writeFile(path.join(dir, "a.md"), "A");
      await subscribeAndWait((snapshot) => {
        if (snapshot.commands.length === 0) removed.resolve();
      });
      await fs.rm(dir, { recursive: true });
      const before = scans;
      // Windows repeats this event, named by the folder's own absolute path, until the close.
      for (let i = 0; i < 3; i++) events.emit("change", "rename", dir);
      expect(events.close).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(40);
      await removed.promise;
      expect(scans).toBe(before + 1);

      // The poll watches the folder again once it's back.
      watcher.subscribe(recovered.onSnapshot);
      await fs.mkdir(dir);
      await fs.writeFile(path.join(dir, "b.md"), "B");
      await vi.advanceTimersByTimeAsync(pollMs);
      await recovered.promise;
      expect(names()).toEqual(["b:B"]);
      expect(nodeFs.watch).toHaveBeenCalledTimes(2);
      expect(next.close).not.toHaveBeenCalled();
    });

    it("keeps an event's scan when a refresh runs during its debounce", async () => {
      const events = fakeFsWatcher();
      await subscribeAndWait();
      const before = scans;
      await fs.writeFile(path.join(dir, "a.md"), "A");
      events.emit("change", "rename", "a.md");
      await watcher.refresh();
      expect(names()).toEqual(["a:A"]);
      expect(scans).toBe(before + 1);
      // The poll interval plus the event's debounce.
      expect(vi.getTimerCount()).toBe(2);
      await vi.advanceTimersByTimeAsync(40);
      expect(scans).toBe(before + 2);
      expect(vi.getTimerCount()).toBe(1);
    });

    it("scans again for an event that arrives during a scan", async () => {
      const events = fakeFsWatcher();
      let gate: ReturnType<typeof deferred<void>> | undefined;
      let started = deferred();
      const scan = vi.fn(async () => {
        started.resolve();
        await gate?.promise;
        return store.scan();
      });
      watcher.close();
      watcher = createCommandsWatcher({ dir, scan, debounceMs: 40, pollMs });
      await subscribeAndWait();

      gate = deferred();
      started = deferred();
      const scanning = watcher.refresh();
      await started.promise;
      await fs.writeFile(path.join(dir, "a.md"), "A");
      events.emit("change", "rename", "a.md");
      gate.resolve();
      await scanning;
      // The gated scan read the directory after the write, so it already delivered the change.
      expect(names()).toEqual(["a:A"]);
      expect(scan).toHaveBeenCalledTimes(2);

      // The event during that scan still gets its own scan.
      gate = undefined;
      await vi.advanceTimersByTimeAsync(40);
      expect(scan).toHaveBeenCalledTimes(3);
    });

    it.each([
      {
        cause: "the refresh fails",
        fail: () => void (scanError = new Error("transient")),
        recover: () => void (scanError = undefined),
        failed: (snapshot?: Snapshot) => expect(snapshot?.error).toBe("transient"),
      },
      {
        // A lock that clears without another event, which the scan reports as a problem, not a throw.
        cause: "the refresh couldn't read a file",
        fail: () =>
          void vi
            .spyOn(fs, "open")
            .mockRejectedValueOnce(
              Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" }),
            ),
        recover: () => {},
        failed: (snapshot?: Snapshot) =>
          expect(snapshot?.problems.map(({ fileName }) => fileName)).toEqual(["a.md"]),
      },
    ])("still runs an event's scan when $cause", async ({ fail, recover, failed }) => {
      const events = fakeFsWatcher();
      const recovered = recoveredOnCommand();
      await subscribeAndWait(recovered.onSnapshot);
      const before = scans;
      await fs.writeFile(path.join(dir, "a.md"), "A");
      events.emit("change", "rename", "a.md");
      // A refresh during the debounce fails.
      fail();
      await watcher.refresh();
      failed(snapshots.at(-1));
      expect(scans).toBe(before + 1);
      // The poll interval plus the event's debounce.
      expect(vi.getTimerCount()).toBe(2);

      // The event's scan recovers before the poll.
      recover();
      await vi.advanceTimersByTimeAsync(40);
      await recovered.promise;
      expect(names()).toEqual(["a:A"]);
      expect(scans).toBe(before + 2);
      expect(vi.getTimerCount()).toBe(1);
    });

    it.each([false, true])(
      "keeps an event's scan through two failed refreshes (new event: %s)",
      async (newEvent) => {
        const events = fakeFsWatcher();
        const recovered = recoveredOnCommand();
        await subscribeAndWait(recovered.onSnapshot);
        await fs.writeFile(path.join(dir, "a.md"), "A");
        events.emit("change", "rename", "a.md");
        const busy = Object.assign(new Error("File locked"), { code: "EBUSY" });
        vi.spyOn(fs, "open").mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
        await watcher.refresh();
        await vi.advanceTimersByTimeAsync(20);
        if (newEvent) events.emit("change", "change", "a.md");
        await watcher.refresh();
        expect(vi.getTimerCount()).toBe(2);
        const before = scans;
        await vi.advanceTimersByTimeAsync(newEvent ? 40 : 20);
        expect(scans).toBe(before + 1);
        await recovered.promise;
        expect(names()).toEqual(["a:A"]);
        expect(vi.getTimerCount()).toBe(1);
      },
    );

    it("recovers from a delivered read failure on an event's scan after a refresh", async () => {
      const events = fakeFsWatcher();
      const recovered = recoveredOnCommand();
      await fs.writeFile(path.join(dir, "a.md"), "A");
      const busy = Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      vi.spyOn(fs, "open").mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
      await subscribeAndWait(recovered.onSnapshot);
      expect(snapshots.at(-1)?.problems.map(({ fileName }) => fileName)).toEqual(["a.md"]);
      const before = scans;
      // The writer finishes, then a refresh runs while the file is still briefly locked.
      events.emit("change", "change", "a.md");
      await watcher.refresh();
      expect(scans).toBe(before + 1);
      expect(snapshots.at(-1)?.problems.map(({ fileName }) => fileName)).toEqual(["a.md"]);
      // The lock clears with no further event: the event's own scan catches it before the poll.
      await vi.advanceTimersByTimeAsync(40);
      await recovered.promise;
      expect(names()).toEqual(["a:A"]);
      expect(scans).toBe(before + 2);
      expect(vi.getTimerCount()).toBe(1);
    });

    it.each([
      { cause: "scans keep failing", fail: async () => void (scanError = new Error("lasting")) },
      {
        cause: "a file problem persists",
        fail: () => fs.writeFile(path.join(dir, "Bad_Name.md"), "Body"),
      },
    ])("runs an event's scan only once while $cause", async ({ fail }) => {
      const events = fakeFsWatcher();
      await subscribeAndWait();
      const before = scans;
      await fail();
      events.emit("change", "rename", "a.md");
      await watcher.refresh();
      expect(scans).toBe(before + 1);
      expect(vi.getTimerCount()).toBe(2);
      // The event's scan fails too, and nothing reschedules it, so only the poll interval is left.
      await vi.advanceTimersByTimeAsync(40);
      expect(scans).toBe(before + 2);
      expect(vi.getTimerCount()).toBe(1);
    });
  });

  it("polls for external symlink target edits and atomic replacements", async () => {
    const target = path.join(root, "target.md");
    await fs.writeFile(target, "Old");
    await fs.symlink(target, path.join(dir, "linked.md"));
    await startWatcher();
    expect(names()).toEqual(["linked:Old"]);

    await fs.writeFile(target, "Edited");
    await vi.advanceTimersByTimeAsync(pollMs);
    await waitFor(() => names()?.[0] === "linked:Edited");

    const replacement = path.join(root, "replacement.md");
    await fs.writeFile(replacement, "Replaced");
    await fs.rename(replacement, target);
    await vi.advanceTimersByTimeAsync(pollMs);
    await waitFor(() => names()?.[0] === "linked:Replaced");
    expect(snapshots).toHaveLength(3);
  });

  it("submits saved templates and refuses deleted commands while the poll is blocked", async () => {
    vi.spyOn(os, "homedir").mockReturnValue(root);
    const commandsDir = defaultCommandsDir();
    const target = path.join(root, "target.md");
    const slowTarget = path.join(root, "slow-target.md");
    await fs.mkdir(commandsDir, { recursive: true });
    await fs.writeFile(target, "Old");
    await fs.writeFile(slowTarget, "Before poll");
    await fs.symlink(target, path.join(commandsDir, "linked.md"));
    await fs.symlink(slowTarget, path.join(commandsDir, "slow.md"));
    const slowPath = await fs.realpath(slowTarget);

    const watcherFactory = vi.spyOn(commandWatch, "createCommandsWatcher");
    const { handlers, dispose, watchHandler } = contributeServer();
    const liveWatcher = watcherFactory.mock.results[0]!.value as CommandsWatcher;
    const saveHandler = handlers.get(saveCommand) as (
      input: SaveInput,
    ) => Promise<{ revision: string }>;
    const deleteHandler = handlers.get(deleteCommand) as (input: {
      fileName: string;
      revision: string;
    }) => Promise<{ ok: true }>;
    const getHandler = handlers.get(getCommand) as (input: {
      name: string;
    }) => Promise<{ command: Command | null }>;
    // Paseo runs the handler's returned cleanup when the subscription ends.
    let cleanup: unknown;
    const clientStore = createClientCommandStore({
      subscribe: vi.fn((_contract, _input, onEvent) => {
        cleanup = watchHandler(
          {},
          {
            async push(snapshot) {
              snapshots.push(snapshot);
              onEvent(snapshot);
            },
          },
        );
        return Object.assign(() => {}, {
          ready: Promise.resolve(),
          release: async () => {
            if (typeof cleanup === "function") cleanup();
          },
        });
      }),
    });
    let pushedAfterRelease = -1;
    type AgentCommand = Extract<
      Parameters<PluginClientContext["addSlashCommand"]>[0],
      { context: "agent" }
    >;
    const registered = new Map<string, AgentCommand>();
    const disposeRegistrar = createRegistrar(
      {
        addSlashCommand(command) {
          if (command.context === "agent") registered.set(command.name, command);
          return () => void registered.delete(command.name);
        },
      },
      clientStore,
    );
    const paused = deferred();
    let pending: Promise<unknown> | undefined;
    async function whilePaused<T>(work: T | Promise<T>): Promise<T> {
      let settled = false;
      const result = Promise.resolve(work).finally(() => {
        settled = true;
      });
      pending = result.catch(() => {});
      await waitFor(() => settled, 1000);
      return result;
    }
    try {
      await waitFor(() => snapshots.length === 1);
      const initial = ["linked:Old", "slow:Before poll"];
      expect(names()).toEqual(initial);
      const { revision } = latest()!.commands[0]!;
      const contribution = registered.get("linked")!;
      const send = vi.fn(async () => {});
      const rpc = vi.fn((contract: typeof getCommand, input: { name: string }) => {
        expect(contract).toBe(getCommand);
        return getHandler(input);
      });
      agentApi.ref = () => ({ send });
      const submit = () =>
        contribution.onSubmit({
          args: "the diff",
          agent: { id: "agent-1" },
          workspace: { hostId: "srv_1" },
          rpc,
        } as unknown as Parameters<AgentCommand["onSubmit"]>[0]);
      // The stale poll differs from the previous snapshot, so deduplication can't hide a bad push.
      await fs.writeFile(slowTarget, "During poll");
      const open = fs.open.bind(fs);
      let blocked = false;
      vi.spyOn(fs, "open").mockImplementation(async (file, flags, ...args) => {
        const handle = await open(file, flags, ...args);
        if (!blocked && flags !== "wx" && String(file) === slowPath) {
          blocked = true;
          await paused.promise;
        }
        return handle;
      });
      await vi.advanceTimersByTimeAsync(3000);
      await waitFor(() => blocked);
      const { revision: savedRevision } = await whilePaused(
        saveHandler({
          name: "linked",
          previousName: "linked",
          revision,
          description: "",
          template: "New: $ARGUMENTS",
        }),
      );
      expect(await fs.readFile(target, "utf8")).toBe("New: $ARGUMENTS\n");
      expect(names()).toEqual(initial);
      await whilePaused(submit());
      expect(send).toHaveBeenCalledExactlyOnceWith("New: the diff", {
        activeTurnBehavior: "steer",
      });

      await expect(
        whilePaused(deleteHandler({ fileName: "linked.md", revision: savedRevision })),
      ).resolves.toEqual({ ok: true });
      expect(names()).toEqual(initial);
      await expect(whilePaused(submit())).rejects.toThrow("/linked was removed or can't be read");
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      paused.resolve();
      try {
        await pending;
        await liveWatcher.refresh();
      } finally {
        disposeRegistrar();
        // Releases the subscription. Probe before dispose(): closing the watcher would hide a leak.
        clientStore.dispose();
        await Promise.resolve();
        const before = snapshots.length;
        await fs.writeFile(slowTarget, "After release");
        await liveWatcher.refresh();
        pushedAfterRelease = snapshots.length - before;
        dispose();
      }
    }
    expect(cleanup).toBeTypeOf("function");
    expect(pushedAfterRelease).toBe(0);
    expect(
      snapshots.map(({ commands }) => commands.map(({ name, template }) => `${name}:${template}`)),
    ).toEqual([["linked:Old", "slow:Before poll"], ["slow:During poll"]]);
  });

  it("polls for changes even when the folder watch cannot attach", async () => {
    const watch = vi.mocked(nodeFs.watch).mockImplementation(() => {
      throw new Error("watch unavailable");
    });
    await startWatcher();
    await fs.writeFile(path.join(dir, "a.md"), "A");
    await vi.advanceTimersByTimeAsync(pollMs);
    await waitFor(() => names()?.[0] === "a:A");
    expect(watch).toHaveBeenCalledTimes(2);
    expect(logs).toEqual(["watch failed: watch unavailable"]);

    const events = fakeFsWatcher();
    await vi.advanceTimersByTimeAsync(pollMs);
    await waitFor(() => watch.mock.calls.length === 3);
    await watcher.refresh();

    events.emit("error", new Error("watch reset"));
    await vi.advanceTimersByTimeAsync(pollMs);
    await waitFor(() => watch.mock.calls.length === 4);
    expect(logs).toEqual(["watch failed: watch unavailable", "watch failed: watch unavailable"]);
  });

  it("logs a rejected send once without retrying an unchanged snapshot", async () => {
    await startWatcher();
    const send = vi
      .fn<(snapshot: Snapshot) => Promise<void>>()
      .mockRejectedValue(new Error("push failed"));
    watcher.subscribe(send);
    await waitFor(() => send.mock.calls.length === 1);
    const before = scans;
    await vi.advanceTimersByTimeAsync(pollMs);
    await waitFor(() => scans > before);
    await watcher.refresh();

    expect(send.mock.calls).toEqual([[latest()]]);
    expect(snapshots).toHaveLength(1);
    expect(logs).toEqual(["snapshot delivery failed: push failed"]);
  });

  it.each(["resolves", "rejects"])(
    "sends a slow subscriber the latest result as soon as its pending send %s",
    async (outcome) => {
      await startWatcher();
      const first = deferred();
      const send = vi
        .fn<(snapshot: Snapshot) => void | Promise<void>>()
        .mockImplementationOnce(() => first.promise);
      watcher.subscribe(send);
      await waitFor(() => send.mock.calls.length === 1);
      const initial = latest();

      for (const body of ["Intermediate", "Latest"]) {
        await fs.writeFile(path.join(dir, "a.md"), body);
        await watcher.refresh();
        expect(names()).toEqual([`a:${body}`]);
        expect(send).toHaveBeenCalledTimes(1);
      }

      if (outcome === "rejects") first.reject(new Error("push failed"));
      else first.resolve();
      await waitFor(() => send.mock.calls.length === 2);
      expect(send.mock.calls).toEqual([[initial], [latest()]]);
      expect(snapshots).toHaveLength(3);
      expect(logs).toEqual(outcome === "rejects" ? ["snapshot delivery failed: push failed"] : []);
    },
  );

  it.each(["resolves", "rejects"])(
    "waits for a removed listener's pending send before delivering to its replacement when it %s",
    async (outcome) => {
      await startWatcher();
      const first = deferred();
      const send = vi
        .fn<(snapshot: Snapshot) => void | Promise<void>>()
        .mockImplementationOnce(() => first.promise);
      const off = watcher.subscribe(send);
      await waitFor(() => send.mock.calls.length === 1);
      off();
      watcher.subscribe(send);
      off();
      await watcher.refresh();
      expect(send).toHaveBeenCalledTimes(1);

      if (outcome === "rejects") first.reject(new Error("push failed"));
      else first.resolve();
      await waitFor(() => send.mock.calls.length === 2);
      expect(send.mock.calls).toEqual([[latest()], [latest()]]);
    },
  );

  it("does not deliver a queued snapshot after a rejected listener is released", async () => {
    await startWatcher();
    const first = deferred();
    const send = vi.fn<(snapshot: Snapshot) => Promise<void>>().mockReturnValue(first.promise);
    const off = watcher.subscribe(send);
    await waitFor(() => send.mock.calls.length === 1);
    await fs.writeFile(path.join(dir, "a.md"), "A");
    await watcher.refresh();
    expect(names()).toEqual(["a:A"]);

    off();
    first.reject(new Error("push failed"));
    await waitFor(() => logs.length === 1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(["release", "close"])(
    "does not attach or scan when %s interrupts startup",
    async (stop) => {
      const paused = deferred();
      const folder = await fs.stat(dir);
      const stat = vi.spyOn(fs, "stat").mockImplementationOnce(async () => {
        await paused.promise;
        return folder;
      });
      const off = watcher.subscribe(() => {});
      await waitFor(() => stat.mock.calls.length === 1);
      const refresh = watcher.refresh();
      if (stop === "release") off();
      else watcher.close();

      paused.resolve();
      await refresh;
      await fs.writeFile(path.join(dir, "a.md"), "A");
      await vi.advanceTimersByTimeAsync(pollMs);
      expect(vi.getTimerCount()).toBe(0);
      expect(nodeFs.watch).not.toHaveBeenCalled();
      expect(scans).toBe(0);
    },
  );

  it("can restart while an old folder attachment is still pending", async () => {
    const paused = deferred();
    const folder = await fs.stat(dir);
    const stat = vi.spyOn(fs, "stat").mockImplementationOnce(async () => {
      await paused.promise;
      return folder;
    });
    const off = watcher.subscribe(() => {});
    await waitFor(() => stat.mock.calls.length === 1);
    const oldRefresh = watcher.refresh();
    off();

    await startWatcher();
    paused.resolve();
    await oldRefresh;
    expect(nodeFs.watch).toHaveBeenCalledTimes(1);
    expect(scans).toBe(1);
  });

  it("discards a pending scan from a previous activation", async () => {
    const paused = deferred();
    const stale: Snapshot = { commands: [], problems: [], error: "stale" };
    const scan = vi
      .fn(() => store.scan())
      .mockImplementationOnce(async () => {
        await paused.promise;
        return stale;
      });
    watcher = createCommandsWatcher({ dir, scan, pollMs });
    const off = watcher.subscribe(() => {});
    await waitFor(() => scan.mock.calls.length === 1);
    off();
    const restarted = startWatcher();
    await waitFor(() => vi.mocked(nodeFs.watch).mock.calls.length === 2);
    expect(scan).toHaveBeenCalledTimes(1);
    paused.resolve();
    await restarted;
    expect(snapshots).toEqual([{ commands: [], problems: [] }]);
    expect(scan).toHaveBeenCalledTimes(2);
  });
});
