import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Snapshot } from "../shared/commands";
import { createCommandStore, type CommandStore } from "./store";
import { createCommandsWatcher, type CommandsWatcher } from "./watch";

let root: string;
let dir: string;
let store: CommandStore;
let watcher: CommandsWatcher;
let scans: number;
let snapshots: Snapshot[];
let release: () => void;

const latest = () => snapshots.at(-1);
const names = () => latest()?.commands.map((command) => `${command.name}:${command.template}`) ?? null;

async function waitFor(check: () => boolean, timeoutMs = 3000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "slash-watch-"));
  dir = path.join(root, "commands");
  await fs.mkdir(dir);
  store = createCommandStore(dir);
  scans = 0;
  snapshots = [];
  watcher = createCommandsWatcher({
    dir,
    debounceMs: 40,
    pollMs: 60,
    scan: () => {
      scans++;
      return store.scan();
    },
  });
  release = watcher.subscribe((snapshot) => void snapshots.push(snapshot));
  await waitFor(() => snapshots.length === 1);
});

afterEach(async () => {
  watcher.close();
  await fs.rm(root, { recursive: true, force: true });
});

describe("watcher", () => {
  it("sends the list on start", () => {
    expect(latest()).toEqual({ commands: [], problems: [] });
  });

  it("sees an editor's rename-save", async () => {
    await fs.writeFile(path.join(dir, "fix.md"), "Old");
    await waitFor(() => names()?.[0] === "fix:Old");
    const temp = path.join(dir, ".fix.md.swp");
    await fs.writeFile(temp, "New");
    await fs.rename(temp, path.join(dir, "fix.md"));
    await waitFor(() => names()?.[0] === "fix:New");
  });

  it("empties the list when the folder is deleted and recovers when it's recreated", async () => {
    await fs.writeFile(path.join(dir, "a.md"), "A");
    await waitFor(() => names()?.length === 1);
    await fs.rm(dir, { recursive: true });
    await waitFor(() => names()?.length === 0);
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, "b.md"), "B");
    await waitFor(() => names()?.[0] === "b:B");
    // The new folder is watched, not just polled once.
    await fs.writeFile(path.join(dir, "c.md"), "C");
    await waitFor(() => names()?.length === 2);
  });

  it("re-attaches when the folder is replaced by another at the same path", async () => {
    const other = path.join(root, "other");
    await fs.mkdir(other);
    await fs.writeFile(path.join(other, "x.md"), "X");
    await fs.rename(dir, path.join(root, "old"));
    await fs.rename(other, dir);
    await waitFor(() => names()?.[0] === "x:X");
    await fs.writeFile(path.join(dir, "y.md"), "Y");
    await waitFor(() => names()?.length === 2);
    // Writes to the old folder no longer count.
    await fs.writeFile(path.join(root, "old", "z.md"), "Z");
    await sleep(200);
    expect(names()).toEqual(["x:X", "y:Y"]);
  });

  it("scans once for a burst of changes", async () => {
    await sleep(150);
    const before = scans;
    for (let i = 0; i < 10; i++) await fs.writeFile(path.join(dir, `c${i}.md`), `Body ${i}`);
    await waitFor(() => names()?.length === 10);
    await sleep(150);
    expect(scans - before).toBe(1);
  });

  it("pushes on refresh without waiting for the watcher", async () => {
    // A write through a symlink isn't seen by the folder watcher.
    const target = path.join(root, "target.md");
    await fs.writeFile(target, "Old");
    await fs.symlink(target, path.join(dir, "linked.md"));
    await waitFor(() => names()?.[0] === "linked:Old");
    await fs.writeFile(target, "New");
    await watcher.refresh();
    expect(names()).toEqual(["linked:New"]);
  });

  it("only pushes when the list changed", async () => {
    const count = snapshots.length;
    await watcher.refresh();
    await watcher.refresh();
    expect(snapshots.length).toBe(count);
  });

  it("sends the current list to a late subscriber and stops after release", async () => {
    await fs.writeFile(path.join(dir, "a.md"), "A");
    await waitFor(() => names()?.length === 1);
    const second: Snapshot[] = [];
    const off = watcher.subscribe((snapshot) => void second.push(snapshot));
    await waitFor(() => second.length === 1);
    expect(second[0]!.commands).toHaveLength(1);
    off();
    release();
    await fs.writeFile(path.join(dir, "b.md"), "B");
    await sleep(200);
    expect(second).toHaveLength(1);
  });
});
