import { spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireLock } from "./lib/e2e-lock.ts";
import { isAlive } from "./lib/paseo-daemon.ts";

describe.skipIf(process.platform === "win32")("acquireLock", () => {
  let lockDir: string;

  beforeEach(async () => {
    lockDir = await fsp.mkdtemp(path.join(os.tmpdir(), "e2e-lock-"));
  });

  afterEach(async () => {
    await fsp.rm(lockDir, { recursive: true, force: true });
  });
  it("acquires and releases a lock, cleaning up the lock file", async () => {
    const lock = path.join(lockDir, "lock");
    const release = await acquireLock(lockDir);
    expect(await fsp.readFile(lock, "utf8")).toMatch(new RegExp(`^${process.pid}:[0-9a-f]{16}$`));

    await release();
    expect(await fsp.readdir(lockDir)).toEqual([]);
  });

  it("rejects a second acquireLock while an active lock is held", async () => {
    const release = await acquireLock(lockDir);
    try {
      await expect(acquireLock(lockDir)).rejects.toThrow(`Another E2E run (pid ${process.pid})`);
    } finally {
      await release();
    }
  });

  it("recovers and replaces a stale lock with a dead PID", async () => {
    const child = spawnSync(process.execPath, ["-e", ""]);
    const deadPid = child.pid;
    expect(deadPid).toBeGreaterThan(0);
    expect(isAlive(deadPid)).toBe(false);

    const lock = path.join(lockDir, "lock");
    const stale = `${deadPid}:0000000000000000`;
    await fsp.writeFile(lock, stale);

    const release = await acquireLock(lockDir);
    try {
      const current = await fsp.readFile(lock, "utf8");
      expect(current).not.toBe(stale);
      expect(current).toMatch(new RegExp(`^${process.pid}:[0-9a-f]{16}$`));
    } finally {
      await release();
    }
    expect(fs.existsSync(lock)).toBe(false);
  });

  it("does not unlink a lock file whose contents changed underneath it", async () => {
    const lock = path.join(lockDir, "lock");
    const release = await acquireLock(lockDir);
    const replaced = `${process.pid}:ffffffffffffffff`;
    await fsp.writeFile(lock, replaced);

    await release();
    expect(await fsp.readFile(lock, "utf8")).toBe(replaced);
  });
});
