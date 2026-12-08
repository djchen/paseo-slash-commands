// E2E launcher: owns one throwaway Paseo daemon per run, runs `playwright test` as a child process,
// and always stops the daemon, whether the run passes, fails, hits Playwright's globalTimeout, or is
// interrupted. Playwright's own globalSetup/teardown can't guarantee that.
//
//   npm run test:e2e [-- <playwright test args>]
//   npm run test:e2e:ui
//   E2E_KEEP=1 npm run test:e2e   # leave the daemon running afterwards

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  AbortedError,
  PLUGIN_ID,
  errorMessage,
  isAlive,
  resolvePaseo,
  startThrowawayDaemon,
  waitFor,
  type Daemon,
  type DaemonState,
} from "./lib/paseo-daemon.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOCK_DIR = path.join(REPO_ROOT, "node_modules", ".cache", "paseo-e2e");
const LOG_DIR = path.join(REPO_ROOT, "test-results", "daemon");
const PLAYWRIGHT_CLI = createRequire(import.meta.url).resolve("@playwright/test/cli");
const PASSTHROUGH = new Set(["--help", "-h", "--version", "-V", "--list"]);
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

// ---------------------------------------------------------------------------
// Per-checkout lock: Playwright clears test-results/ on start, so overlapping runs in one checkout
// would destroy each other's artifacts.

export async function acquireLock(lockDir = LOCK_DIR): Promise<() => Promise<void>> {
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
      throw new Error(`Another E2E run (pid ${pid}) is using this checkout. Wait for it, or remove ${lock} if it is stale.`);
    }
    // shortcut: stale-lock removal isn't serialized against a second run seeing the same dead lock; fine for one developer per checkout.
    await fsp.unlink(lock).catch(() => {});
  }
  throw new Error(`Could not acquire ${lock}`);
}

// ---------------------------------------------------------------------------

function spawnPlaywright(args: string[], env: NodeJS.ProcessEnv): ChildProcess {
  // process.execPath, not the bin shebang, so Playwright runs on this Node.
  return spawn(process.execPath, [PLAYWRIGHT_CLI, "test", ...args], { cwd: REPO_ROOT, stdio: "inherit", env });
}

function waitForExit(child: ChildProcess): Promise<[number | null, NodeJS.Signals | null]> {
  return new Promise((resolve, reject) => {
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      child.off("error", onError);
      resolve([code, signal]);
    };
    const onError = (error: Error) => {
      child.off("exit", onExit);
      reject(error);
    };
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

function exitCodeOf(code: number | null, signal: NodeJS.Signals | null): number {
  if (signal) return 128 + (os.constants.signals[signal] ?? 1);
  return code ?? 1;
}

async function main(): Promise<number> {
  if (process.platform === "win32") throw new Error("npm run test:e2e supports Linux and macOS only.");
  const args = process.argv.slice(2);

  if (args.some((arg) => PASSTHROUGH.has(arg))) {
    const [code, signal] = await waitForExit(spawnPlaywright(args, process.env));
    return exitCodeOf(code, signal);
  }

  const releaseLock = await acquireLock();
  const controller = new AbortController();
  let daemon: Daemon | null = null;
  let child: ChildProcess | null = null;
  let killTimer: NodeJS.Timeout | null = null;
  let signalled: NodeJS.Signals | null = null;
  let stopping = false;

  const isChildRunning = () => child !== null && child.exitCode === null && child.signalCode === null;
  const killChild = (signal: NodeJS.Signals) => {
    if (!isChildRunning()) return;
    try {
      child!.kill(signal);
    } catch {}
  };

  const onSignal = (signal: NodeJS.Signals) => {
    if (stopping) return;
    if (signalled) {
      if (!isChildRunning()) return;
      // Second signal: don't wait for Playwright any longer.
      console.error(`\nReceived ${signal} again; killing Playwright`);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      killChild("SIGKILL");
      return;
    }
    signalled = signal;
    console.error(`\nReceived ${signal}, stopping…`);
    controller.abort();
    if (isChildRunning()) {
      killChild(signal);
      killTimer = setTimeout(() => {
        if (!isChildRunning()) return;
        console.error("\nPlaywright did not exit within 30s; sending SIGKILL");
        killChild("SIGKILL");
      }, 30_000);
    } else {
      void daemon?.abort();
    }
  };
  for (const signal of SIGNALS) process.on(signal, onSignal);

  let exitCode = 1;
  try {
    // Under the lock, so an early setup failure doesn't leave the previous run's logs looking current.
    await fsp.rm(LOG_DIR, { recursive: true, force: true });
    const paseo = await resolvePaseo();
    console.log(`Using Paseo ${paseo.version} (${paseo.bin})`);
    daemon = await startThrowawayDaemon({
      paseo,
      tmpPrefix: "paseo-e2e-",
      signal: controller.signal,
      logDir: LOG_DIR,
      extraEnv: { PASEO_NODE_ENV: "development" },
      config: { agents: { providers: { mock: { options: { mockAssistantResponse: "ok" } } } } },
      log: (msg) => console.log(msg),
    });

    console.log("Installing the packed plugin");
    await daemon.installPlugin(await daemon.packPlugin(REPO_ROOT), { id: PLUGIN_ID });
    const repoPath = await daemon.createDemoRepo();
    const { workspaceId } = await daemon.createWorkspace(repoPath, { title: "main" });

    const mock = await waitFor(
      async () => {
        const providers = await daemon!.paseoJson<Array<{ provider?: string; status?: string }>>(["provider", "ls"]);
        return providers.find((p) => p.provider === "mock" && p.status === "available");
      },
      { timeoutMs: 30_000, intervalMs: 500, signal: controller.signal },
    );
    if (signalled) throw new AbortedError();
    if (!mock) throw new Error("mock provider unavailable; check PASEO_NODE_ENV=development reached the daemon");

    const state: DaemonState = { ...daemon.state, workspaceId, repoPath };
    console.log(`Daemon ready at ${state.baseUrl}; running Playwright`);
    if (args.includes("--ui")) {
      console.log("Note: UI mode uses the plugin packed at startup; restart npm run test:e2e:ui after editing plugin code.");
    }
    child = spawnPlaywright(args, { ...process.env, PASEO_E2E_STATE: JSON.stringify(state) });
    const [code, signal] = await waitForExit(child);
    exitCode = exitCodeOf(code, signal);
  } catch (error) {
    if (!(error instanceof AbortedError) || !signalled) console.error(`\nE2E setup failed: ${errorMessage(error)}`);
    exitCode = 1;
  } finally {
    if (killTimer) clearTimeout(killTimer);
    stopping = true;
    if (daemon) {
      // After Playwright exits, which clears its outputDir on start.
      await daemon.collectLogs(LOG_DIR);
      const keep = process.env.E2E_KEEP === "1";
      if (!(await daemon.stop({ keep })) && exitCode === 0) exitCode = 1;
    }
    await releaseLock();
    if (signalled) exitCode = child ? exitCode || exitCodeOf(null, signalled) : exitCodeOf(null, signalled);
  }
  return exitCode;
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return (
      pathToFileURL(fs.realpathSync(process.argv[1])).href ===
      pathToFileURL(fs.realpathSync(fileURLToPath(import.meta.url))).href
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(errorMessage(error));
    process.exitCode = 1;
  }
}
