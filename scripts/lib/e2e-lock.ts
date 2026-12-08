import { randomBytes } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { isAlive } from "./paseo-daemon.ts";

// Per-checkout lock: Playwright clears test-results/ on start, so overlapping runs in one checkout
// would destroy each other's artifacts.
export async function acquireLock(lockDir: string): Promise<() => Promise<void>> {
  await fsp.mkdir(lockDir, { recursive: true });
  const lock = path.join(lockDir, "lock");
  const token = randomBytes(8).toString("hex");
  const contents = `${process.pid}:${token}`;
  for (let attempt = 0; attempt < 5; attempt++) {
    // Publish a complete file with link() (atomic, fails if the lock exists) so no run sees an empty lock.
    const staged = path.join(lockDir, `.lock-${process.pid}-${token}.tmp`);
    await fsp.writeFile(staged, contents);
    try {
      await fsp.link(staged, lock);
      return async () => {
        const current = await fsp.readFile(lock, "utf8").catch(() => null);
        if (current === contents) await fsp.unlink(lock).catch(() => {});
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      await fsp.unlink(staged).catch(() => {});
    }
    const holder = await fsp.readFile(lock, "utf8").catch(() => null);
    if (holder === null) continue;
    const pid = Number(holder.split(":")[0]);
    if (isAlive(pid)) {
      throw new Error(
        `Another E2E run (pid ${pid}) is using this checkout. Wait for it, or remove ${lock} if it is stale.`,
      );
    }
    // shortcut: stale-lock removal isn't serialized against a second run seeing the same dead lock; fine for one developer per checkout.
    await fsp.unlink(lock).catch(() => {});
  }
  throw new Error(`Could not acquire ${lock}`);
}
