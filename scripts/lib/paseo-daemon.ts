// Throwaway Paseo daemon harness shared by the screenshot script and the E2E launcher.
// Dev-only: no Playwright here. Every child process gets an allowlisted environment with a sandboxed
// HOME/XDG_*/PASEO_HOME, and every `paseo` call targets this daemon's home, so a run never touches the
// developer's real config, providers, or daemon.

import { execFile, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

export const PLUGIN_ID = "slash-commands";

export const REVIEW_CHANGE_MD = `---
description: Review a change for bugs
---
Review $ARGUMENTS for bugs and suggest the smallest fix for each finding.
`;

export const DEMO_FILES: Readonly<Record<string, string>> = {
  "README.md": "# demo-app\n\nA tiny demo project.\n",
  "math.js":
    "export function add(a, b) {\n  return a + b;\n}\n\nexport function average(values) {\n  return values.reduce(add, 0) / values.length;\n}\n",
};

// ---------------------------------------------------------------------------
// Types

export interface PaseoInstall {
  bin: string;
  version: string;
  hashDaemonPassword: (password: string) => string;
}

export interface ThrowawayDaemonOptions {
  paseo: PaseoInstall;
  /** mkdtemp prefix under os.tmpdir(), e.g. "paseo-e2e-". */
  tmpPrefix: string;
  /** Aborting during startup kills children, stops any started daemon, collects logs, removes tmp, and rejects. Ignored once started. */
  signal: AbortSignal;
  /** Where a failed or aborted startup copies the daemon logs before removing tmp. */
  logDir?: string;
  /** Deep-merged into config.json. May not set the fixed invariants (listen, relay, auth, plugins, web UI, skills). */
  config?: Record<string, unknown>;
  /** Extra variables for `paseo` children. May not set HOME, PATH, XDG_*, GIT_CONFIG_*, or PASEO_* except PASEO_NODE_ENV. */
  extraEnv?: Record<string, string>;
  /** Parent variables to forward to `paseo` children (credential opt-ins); same restrictions as `extraEnv`. */
  passEnv?: readonly string[];
  /** fileName → contents, written to the commands folder before start. */
  commands?: Record<string, string>;
  /** Runs before `paseo start`, e.g. to copy credentials into the sandboxed HOME. */
  prepare?: (paths: { tmp: string; home: string }) => Promise<void>;
  log?: (msg: string) => void;
}

/** Everything a client needs to reach a running daemon; JSON-serialisable. */
export interface DaemonState {
  tmp: string;
  home: string;
  paseoHome: string;
  commandsDir: string;
  pluginSettingsDir: string;
  baseUrl: string;
  port: number;
  serverId: string;
  hostname: string;
  password: string;
  paseoBin: string;
  paseoVersion: string;
  workspaceId?: string;
  repoPath?: string;
}

export interface RunResult {
  stdout: string;
  stderr: string;
}

export interface Turn {
  agentId: string;
  status: string;
}

export interface TimelineItem {
  type: string;
  text?: string;
  status?: string;
  [key: string]: unknown;
}

export interface PluginEntry {
  id: string;
  status: string;
  [key: string]: unknown;
}

export interface RunAgentOptions {
  workspaceId: string;
  provider: string;
  mode?: string;
  thinking?: string;
  title: string;
  prompt: string;
  /** `paseo run --wait-timeout` (e.g. "30s", "2m"). Default "2m". */
  waitTimeout?: string;
  /** false: `--no-wait`, and the turn must be `running`. Default true: the turn must be `completed`. */
  wait?: boolean;
}

/** CLI access to a running daemon. No lifecycle control; can't override env or --home. */
export interface DaemonClient {
  readonly state: DaemonState;
  paseo(args: string[], opts?: { timeoutMs?: number; cwd?: string }): Promise<RunResult>;
  paseoJson<T = unknown>(args: string[], opts?: { timeoutMs?: number; cwd?: string }): Promise<T>;
  pluginLogs(id: string): Promise<string>;
  runAgent(opts: RunAgentOptions): Promise<Turn>;
  /** `paseo logs <id> --json` items, oldest first. */
  agentTimeline(agentId: string): Promise<TimelineItem[]>;
}

export interface Daemon extends DaemonClient {
  /** `npm pack`s repoDir into <tmp>/pack and extracts it; returns the extracted `package/` directory. */
  packPlugin(repoDir: string): Promise<string>;
  /** Installs a plugin directory and waits for it to be `running`; throws with its logs otherwise. */
  installPlugin(dir: string, opts: { id: string }): Promise<PluginEntry>;
  /** Creates a committed git repo under tmp (default `demo-app` with DEMO_FILES) and returns its real path. */
  createDemoRepo(opts?: { name?: string; files?: Record<string, string> }): Promise<string>;
  createWorkspace(repoPath: string, opts?: { title?: string }): Promise<{ projectId: string; workspaceId: string }>;
  /** Copies `<paseoHome>/daemon.log` and plugin logs into destDir. Never throws. */
  collectLogs(destDir: string): Promise<void>;
  /** Cancels in-flight child processes; later CLI calls reject. Resolves false if a child didn't exit. */
  abort(): Promise<boolean>;
  /** Idempotent. Stops the daemon, confirms its pid is gone, and removes tmp; `keep` leaves it running and prints how to stop it. */
  stop(opts?: { keep?: boolean }): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Small helpers

export class AbortedError extends Error {
  constructor() {
    super("Interrupted");
  }
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    if (signal?.aborted || errnoCode(error) === "ABORT_ERR") throw new AbortedError();
    throw error;
  }
}

/** Polls `check` until it returns a truthy value or the timeout passes (→ null). Rejects if `signal` aborts. */
export async function waitFor<T>(
  check: () => Promise<T | null | undefined | false>,
  opts: { timeoutMs: number; intervalMs?: number; signal?: AbortSignal },
): Promise<T | null> {
  const deadline = Date.now() + opts.timeoutMs;
  for (;;) {
    if (opts.signal?.aborted) throw new AbortedError();
    const result = await check();
    if (result) return result;
    if (Date.now() > deadline) return null;
    await sleep(opts.intervalMs ?? 250, opts.signal);
  }
}

// react-native's global `class AbortSignal` (loaded via client/ in root tsconfig) shadows @types/node's static `any`/`timeout`.
const NodeAbortSignal = AbortSignal as typeof AbortSignal & {
  any(signals: readonly AbortSignal[]): AbortSignal;
  timeout(milliseconds: number): AbortSignal;
};

/** fetch with a 10 s timeout that also aborts with `signal`. */
async function fetchWithTimeout(url: string, init: RequestInit, signal: AbortSignal): Promise<Response> {
  if (signal.aborted) throw new AbortedError();
  try {
    return await fetch(url, { ...init, signal: NodeAbortSignal.any([signal, NodeAbortSignal.timeout(10_000)]) });
  } catch (error) {
    if (signal.aborted) throw new AbortedError();
    throw error;
  }
}

function raceTimeout(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

function parseJson<T>(text: string, what: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`Could not parse JSON from ${what}:\n${text.slice(0, 2000)}`);
  }
}

function which(bin: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, bin);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

export function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoCode(error) === "EPERM";
  }
}

function readPid(paseoHome: string): number | null {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(paseoHome, "paseo.pid"), "utf8")) as { pid?: unknown };
    return typeof data.pid === "number" ? data.pid : null;
  } catch {
    return null;
  }
}

/** "30s" | "2m" | "1h" | "500ms" | bare seconds → milliseconds. */
export function durationMs(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(value.trim());
  if (!match) throw new Error(`Unrecognised duration "${value}"`);
  const n = Number(match[1]);
  const unit = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[(match[2] ?? "s") as "ms" | "s" | "m" | "h"];
  return n * unit;
}

// ---------------------------------------------------------------------------
// Child processes

interface RunOptions {
  env: Record<string, string>;
  cwd?: string;
  timeoutMs?: number;
  /** Run even after abort() (used by stop()). */
  duringShutdown?: boolean;
}

interface Runner {
  run(command: string, args: string[], opts: RunOptions): Promise<RunResult>;
  abort(): Promise<boolean>;
}

function killIfRunning(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill(signal);
  } catch {}
}

/** execFile with its own child tracking, so abort() can terminate in-flight children and wait for them. */
function createRunner(): Runner {
  const active = new Set<{ child: ChildProcess; done: Promise<unknown> }>();
  let aborted = false;

  function run(command: string, args: string[], opts: RunOptions): Promise<RunResult> {
    if (aborted && !opts.duringShutdown) return Promise.reject(new AbortedError());
    const label = `${path.basename(command)} ${args.join(" ")}`;
    const timeoutMs = opts.timeoutMs ?? 120_000;
    return new Promise((resolve, reject) => {
      const child = execFile(
        command,
        args,
        { env: opts.env, cwd: opts.cwd, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if (!error) return resolve({ stdout, stderr });
          const code = (error as { code?: unknown }).code;
          if (typeof code === "string" && code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return reject(error);
          if (aborted && !opts.duringShutdown) return reject(new AbortedError());
          if (error.killed) return reject(new Error(`${label} timed out after ${timeoutMs}ms`));
          const detail = (stderr.trim() || stdout.trim()).split("\n").slice(-20).join("\n");
          reject(new Error(`${label} exited with ${error.signal ?? code}${detail ? `:\n${detail}` : ""}`));
        },
      );
      child.stdin?.end();
      if (opts.duringShutdown) return;
      // Track the process's actual exit, not the callback, so abort() can wait for it.
      const entry = {
        child,
        done: new Promise((done) => {
          child.once("exit", done);
          child.once("error", done);
        }),
      };
      active.add(entry);
      void entry.done.then(() => active.delete(entry));
    });
  }

  async function abort(): Promise<boolean> {
    aborted = true;
    const entries = [...active];
    if (entries.length === 0) return true;
    for (const { child } of entries) killIfRunning(child, "SIGTERM");
    const allDone = Promise.all(entries.map((e) => e.done));
    if (await raceTimeout(allDone, 5_000)) return true;
    for (const { child } of entries) killIfRunning(child, "SIGKILL");
    return raceTimeout(allDone, 2_000);
  }

  return { run, abort };
}

// ---------------------------------------------------------------------------
// Environment (allowlist, never a filtered copy of process.env)

const PARENT_ENV_ALLOWLIST = ["LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "TERM", "CI"];

/** Base environment for every child (paseo, git, npm, tar): sandboxed HOME/XDG, isolated git config. */
function baseEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of PARENT_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  // Resolve node/npm (and the paseo shebang) to the running Node rather than version-manager shims
  // that would look under the sandboxed HOME.
  env.PATH = [path.dirname(process.execPath), process.env.PATH ?? ""].filter(Boolean).join(path.delimiter);
  env.HOME = home;
  env.XDG_CONFIG_HOME = path.join(home, ".config");
  env.XDG_DATA_HOME = path.join(home, ".local", "share");
  env.XDG_STATE_HOME = path.join(home, ".local", "state");
  env.XDG_CACHE_HOME = path.join(home, ".cache");
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  return env;
}

function assertAllowedEnvKey(key: string, what: string): void {
  if (key === "PASEO_NODE_ENV") return;
  if (
    key === "HOME" ||
    key === "PATH" ||
    key.startsWith("PASEO_") ||
    key.startsWith("XDG_") ||
    key.startsWith("GIT_CONFIG_")
  ) {
    throw new Error(`${what} may not set ${key}`);
  }
}

export function paseoEnv(
  state: Pick<DaemonState, "home" | "paseoHome" | "password">,
  opts: { passEnv?: readonly string[]; extraEnv?: Record<string, string> } = {},
): Record<string, string> {
  const env = baseEnv(state.home);
  for (const key of opts.passEnv ?? []) {
    assertAllowedEnvKey(key, "passEnv");
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(opts.extraEnv ?? {})) {
    assertAllowedEnvKey(key, "extraEnv");
    env[key] = value;
  }
  env.PASEO_HOME = state.paseoHome;
  // The CLI's client credential. The daemon itself reads the password hash from config.json.
  env.PASEO_PASSWORD = state.password;
  return env;
}

// ---------------------------------------------------------------------------
// Config

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMerge(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...target };
  for (const [key, value] of Object.entries(source)) {
    const existing = out[key];
    out[key] = isPlainObject(existing) && isPlainObject(value) ? deepMerge(existing, value) : value;
  }
  return out;
}

/** Config paths the harness owns; callers may not set them. */
const FIXED_CONFIG_PATHS = [
  ["version"],
  ["daemon", "listen"],
  ["daemon", "relay"],
  ["daemon", "auth"],
  ["pluginsEnabled"],
  ["features", "webUi"],
  ["agents", "skills"],
];

export function buildConfig(extra: Record<string, unknown> | undefined, passwordHash: string): Record<string, unknown> {
  for (const keys of FIXED_CONFIG_PATHS) {
    let node: unknown = extra;
    for (const key of keys) node = isPlainObject(node) ? node[key] : undefined;
    if (node !== undefined) throw new Error(`config may not set ${keys.join(".")}`);
  }
  return deepMerge(extra ?? {}, {
    version: 1,
    daemon: {
      listen: "127.0.0.1:0",
      relay: { enabled: false },
      auth: { password: passwordHash },
    },
    pluginsEnabled: true,
    features: { webUi: { enabled: true } },
    agents: { skills: { selection: { mode: "custom", skills: [] } } },
  });
}

// ---------------------------------------------------------------------------
// Paseo install

/** PASEO_BIN (from the parent env) or `paseo` on PATH, pinned to its real path, plus its bundled password hasher. */
export async function resolvePaseo(): Promise<PaseoInstall> {
  const found = process.env.PASEO_BIN || which("paseo");
  if (!found) throw new Error("`paseo` not found on PATH (or set PASEO_BIN). Install Paseo (see README → Install).");
  // Pin the resolved CLI so a concurrent global npm relink (or version-manager shim churn) can't break a run midway.
  const bin = fs.realpathSync(found);
  // `paseo start` launches a managed daemon, which drops PASEO_PASSWORD from its environment, so the
  // password must go in config.json, which only accepts the daemon's own bcrypt hash. Use the
  // installed server's hasher rather than a second bcrypt copy.
  let authModule: string;
  try {
    authModule = createRequire(bin).resolve("@getpaseo/server/auth");
  } catch (error) {
    throw new Error(`Could not resolve @getpaseo/server/auth next to ${bin}: ${errorMessage(error)}`);
  }
  const { hashDaemonPassword } = (await import(pathToFileURL(authModule).href)) as { hashDaemonPassword?: unknown };
  if (typeof hashDaemonPassword !== "function") throw new Error(`${authModule} does not export hashDaemonPassword`);
  const { stdout } = await createRunner().run(bin, ["--version"], {
    env: { PATH: baseEnv(os.tmpdir()).PATH ?? "" },
    timeoutMs: 30_000,
  });
  return { bin, version: stdout.trim(), hashDaemonPassword: hashDaemonPassword as (password: string) => string };
}

// ---------------------------------------------------------------------------
// Client

function createClient(
  state: DaemonState,
  runner: Runner,
  env: Record<string, string>,
): DaemonClient {
  function paseo(args: string[], opts: { timeoutMs?: number; cwd?: string } = {}): Promise<RunResult> {
    return runner.run(state.paseoBin, [...args, "--home", state.paseoHome], { env, ...opts });
  }

  async function paseoJson<T = unknown>(args: string[], opts?: { timeoutMs?: number; cwd?: string }): Promise<T> {
    const { stdout } = await paseo([...args, "--json"], opts);
    return parseJson<T>(stdout, `paseo ${args.join(" ")}`);
  }

  async function pluginLogs(id: string): Promise<string> {
    return (await paseo(["plugin", "logs", id], { timeoutMs: 30_000 })).stdout;
  }

  async function agentTimeline(agentId: string): Promise<TimelineItem[]> {
    const result = await paseoJson<{ items?: TimelineItem[] } | TimelineItem[]>(["logs", agentId], { timeoutMs: 30_000 });
    const items = Array.isArray(result) ? result : result?.items;
    if (!Array.isArray(items)) throw new Error(`paseo logs ${agentId} returned no items`);
    return items;
  }

  async function runAgent(opts: RunAgentOptions): Promise<Turn> {
    const wait = opts.wait ?? true;
    const waitTimeout = opts.waitTimeout ?? "2m";
    const args = ["run", "--workspace", opts.workspaceId, "--provider", opts.provider, "--title", opts.title];
    if (opts.mode) args.push("--mode", opts.mode);
    if (opts.thinking) args.push("--thinking", opts.thinking);
    args.push(...(wait ? ["--wait-timeout", waitTimeout] : ["--no-wait"]));
    args.push(opts.prompt);
    const turn = await paseoJson<Partial<Turn> | null>(args, {
      timeoutMs: (wait ? durationMs(waitTimeout) : 0) + 60_000,
    });
    // `paseo run` exits 0 on a failed, timed-out, or permission-blocked turn and reports it only in `status`.
    const expected = wait ? "completed" : "running";
    if (!turn?.agentId || turn.status !== expected) {
      throw new Error(`${opts.provider} agent "${opts.title}" ended with status ${JSON.stringify(turn?.status)} (expected ${expected})`);
    }
    return { agentId: turn.agentId, status: turn.status };
  }

  return { state, paseo, paseoJson, pluginLogs, runAgent, agentTimeline };
}

/** CLI access to a daemon started elsewhere (e.g. by the E2E launcher, from a Playwright worker). */
export function attachDaemon(state: DaemonState): DaemonClient {
  return createClient(state, createRunner(), paseoEnv(state));
}

// ---------------------------------------------------------------------------
// Throwaway daemon

export async function startThrowawayDaemon(options: ThrowawayDaemonOptions): Promise<Daemon> {
  const log = options.log ?? (() => {});
  const { signal } = options;
  if (signal.aborted) throw new AbortedError();
  for (const key of options.passEnv ?? []) assertAllowedEnvKey(key, "passEnv");
  for (const key of Object.keys(options.extraEnv ?? {})) assertAllowedEnvKey(key, "extraEnv");

  const tmp = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), options.tmpPrefix)));
  const home = path.join(tmp, "home");
  const paseoHome = path.join(tmp, "paseo");
  const commandsDir = path.join(home, ".config", "paseo-commands");
  const password = randomBytes(24).toString("base64url");
  // Filled in once `paseo start` reports the listener.
  const state: DaemonState = {
    tmp,
    home,
    paseoHome,
    commandsDir,
    pluginSettingsDir: path.join(paseoHome, "plugin-settings", PLUGIN_ID),
    baseUrl: "",
    port: 0,
    serverId: "",
    hostname: "",
    password,
    paseoBin: options.paseo.bin,
    paseoVersion: options.paseo.version,
  };
  const runner = createRunner();
  const childEnv = baseEnv(home);
  const env = paseoEnv(state, { passEnv: options.passEnv, extraEnv: options.extraEnv });
  const client = createClient(state, runner, env);
  let daemonStarted = false;
  let daemonStarting = false;
  let pluginInstalled = false;
  let stopPromise: Promise<boolean> | null = null;

  async function stopDaemon(settleMissingPid: boolean): Promise<boolean> {
    let pid = readPid(paseoHome);
    // If `paseo start` was interrupted mid-launch, a detached daemon may still be writing paseo.pid.
    if (pid === null && settleMissingPid) {
      pid = await waitFor(async () => readPid(paseoHome), { timeoutMs: 2_000, intervalMs: 100 });
    }
    // `--force` tries a graceful shutdown first.
    const forceStop = () =>
      runner
        .run(state.paseoBin, ["daemon", "stop", "--home", paseoHome, "--timeout", "10", "--force"], {
          env,
          timeoutMs: 30_000,
          duringShutdown: true,
        })
        .catch((error: unknown) => console.error(`cleanup: daemon stop failed: ${errorMessage(error)}`));
    await forceStop();
    // If a detached daemon wrote paseo.pid while the first stop ran, stop it now.
    if (pid === null) {
      const latePid = readPid(paseoHome);
      if (latePid !== null) {
        pid = latePid;
        if (isAlive(pid)) await forceStop();
      }
    }
    const gone = async () => {
      const current = pid ?? readPid(paseoHome);
      return current === null || !isAlive(current);
    };
    return Boolean(await waitFor(gone, { timeoutMs: 10_000 }));
  }

  async function doStop(keep: boolean): Promise<boolean> {
    let ok = true;
    const wasStarting = daemonStarting;
    const childrenExited = await runner.abort();
    if (!childrenExited) {
      console.error("cleanup: timed out waiting for child processes to exit");
      ok = false;
    }
    if (keep) {
      const pwFile = path.join(tmp, "daemon-password");
      await fsp.writeFile(pwFile, `${password}\n`, { mode: 0o600 }).catch(() => {});
      console.log(`\nkeep: throwaway daemon left running at ${state.baseUrl || "(not started)"}`);
      console.log(`  temp dir:    ${tmp}`);
      console.log(`  paseo home:  ${paseoHome}`);
      console.log(`  password:    ${pwFile} (0600)`);
      console.log(`  stop it with: paseo daemon stop --home ${paseoHome} --force && chmod -R u+rwx ${tmp} && rm -rf ${tmp}`);
      if (credentialHomes.has(home)) console.log("  (contains copied Claude credentials under home/)");
      return ok;
    }
    let daemonGone = true;
    if (daemonStarted || readPid(paseoHome) !== null) {
      daemonGone = childrenExited ? await stopDaemon(wasStarting) : false;
      if (!daemonGone) ok = false;
    }
    // Copied credentials go even when tmp has to be preserved for a still-running daemon.
    for (const file of credentialHomes.has(home) ? credentialFiles(home) : []) {
      await fsp.unlink(file).catch((error: unknown) => {
        if (errnoCode(error) === "ENOENT") return;
        console.error(`cleanup: could not remove copied credential file ${file}: ${errorMessage(error)}`);
        ok = false;
      });
    }
    if (!daemonGone) {
      console.error(`cleanup: daemon exit not confirmed; preserved ${tmp}. Stop it with: paseo daemon stop --home ${paseoHome} --force`);
      return false;
    }
    // A test may have left the commands folder unreadable, which would make rm fail with EACCES.
    await fsp.chmod(commandsDir, 0o755).catch(() => {});
    try {
      await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      console.error(`cleanup: could not remove ${tmp}: ${errorMessage(error)}`);
      ok = false;
    }
    return ok;
  }

  const daemon: Daemon = {
    ...client,

    async packPlugin(repoDir) {
      const packDir = path.join(tmp, "pack");
      await fsp.mkdir(packDir);
      // The allowlisted environment, so npm lifecycle scripts don't see the parent's.
      const { stdout } = await runner.run("npm", ["pack", "--pack-destination", packDir, "--silent"], {
        env: childEnv,
        cwd: repoDir,
        timeoutMs: 120_000,
      });
      const tarball = stdout.trim().split("\n").pop() ?? "";
      if (!tarball.endsWith(".tgz")) throw new Error(`npm pack printed no tarball name:\n${stdout}`);
      await runner.run("tar", ["-xzf", path.join(packDir, tarball), "-C", packDir], { env: childEnv, timeoutMs: 60_000 });
      return path.join(packDir, "package");
    },

    async installPlugin(dir, { id }) {
      await client.paseo(["plugin", "install", dir], { timeoutMs: 180_000 });
      pluginInstalled = true;
      const entry = await waitFor(
        async () => {
          const list = await client.paseoJson<PluginEntry[] | { plugins?: PluginEntry[] }>(["plugin", "ls"]);
          const entries = Array.isArray(list) ? list : (list.plugins ?? []);
          const found = entries.find((p) => p.id === id);
          return found?.status === "running" || found?.status === "failed" ? found : null;
        },
        { timeoutMs: 60_000, intervalMs: 500 },
      );
      if (entry?.status !== "running") {
        const logs = await client.pluginLogs(id).catch((error: unknown) => errorMessage(error));
        throw new Error(`Plugin ${id} is ${entry?.status ?? "not running"}. Logs:\n${logs}`);
      }
      return entry;
    },

    async createDemoRepo({ name = "demo-app", files = DEMO_FILES } = {}) {
      const repo = path.join(tmp, name);
      await fsp.mkdir(repo);
      for (const [file, content] of Object.entries(files)) {
        await fsp.mkdir(path.dirname(path.join(repo, file)), { recursive: true });
        await fsp.writeFile(path.join(repo, file), content);
      }
      // No password or credentials for git; fixed identity and dates keep the repo reproducible.
      const gitEnv = {
        ...childEnv,
        GIT_AUTHOR_DATE: "2026-01-01T12:00:00Z",
        GIT_COMMITTER_DATE: "2026-01-01T12:00:00Z",
      };
      const git = (...args: string[]) =>
        runner.run(
          "git",
          ["-c", "commit.gpgsign=false", "-c", "user.name=demo", "-c", "user.email=demo@example.com", ...args],
          { env: gitEnv, cwd: repo },
        );
      await git("init", "-q", "-b", "main");
      await git("add", ".");
      await git("commit", "-q", "-m", "Initial commit");
      return fs.realpathSync(repo);
    },

    async createWorkspace(repoPath, { title = "main" } = {}) {
      const { projectId } = await client.paseoJson<{ projectId?: string }>(["project", "create", repoPath]);
      if (!projectId) throw new Error("paseo project create returned no projectId");
      const { workspaceId } = await client.paseoJson<{ workspaceId?: string }>([
        "workspace", "create", "--isolation", "local", "--path", repoPath, "--project", projectId, "--title", title,
      ]);
      if (!workspaceId) throw new Error("paseo workspace create returned no workspaceId");
      return { projectId, workspaceId };
    },

    async collectLogs(destDir) {
      try {
        await fsp.mkdir(destDir, { recursive: true });
        await fsp.copyFile(path.join(paseoHome, "daemon.log"), path.join(destDir, "daemon.log")).catch(() => {});
        if (pluginInstalled && !stopPromise) {
          const logs = await runner
            .run(state.paseoBin, ["plugin", "logs", PLUGIN_ID, "--home", paseoHome], { env, timeoutMs: 30_000, duringShutdown: true })
            .then(({ stdout }) => stdout, (error: unknown) => `(unavailable: ${errorMessage(error)})`);
          await fsp.writeFile(path.join(destDir, `plugin-${PLUGIN_ID}.log`), logs);
        }
      } catch (error) {
        console.error(`could not collect daemon logs into ${destDir}: ${errorMessage(error)}`);
      }
    },

    abort: () => runner.abort(),

    stop({ keep = false } = {}) {
      stopPromise ??= doStop(keep);
      return stopPromise;
    },
  };

  const onAbort = () => void runner.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await fsp.mkdir(commandsDir, { recursive: true });
    await fsp.mkdir(paseoHome, { recursive: true });
    await fsp.writeFile(
      path.join(paseoHome, "config.json"),
      JSON.stringify(buildConfig(options.config, options.paseo.hashDaemonPassword(password)), null, 2) + "\n",
    );
    for (const [fileName, contents] of Object.entries(options.commands ?? {})) {
      if (path.basename(fileName) !== fileName) throw new Error(`commands key must be a bare file name: ${fileName}`);
      await fsp.writeFile(path.join(commandsDir, fileName), contents);
    }
    await options.prepare?.({ tmp, home });
    if (signal.aborted) throw new AbortedError();

    log("Starting throwaway daemon");
    daemonStarted = true;
    daemonStarting = true;
    await client.paseo(["start", "--timeout", "30", "--json"], { timeoutMs: 60_000 });
    daemonStarting = false;
    const status = await client.paseoJson<{ listen?: string; serverId?: string; hostname?: string }>(["daemon", "status"]);
    const listen = status.listen ?? "";
    const port = Number(/^127\.0\.0\.1:(\d+)$/.exec(listen)?.[1]);
    if (!port) throw new Error(`Unexpected daemon listen address: ${listen}`);
    if (port === 6767) throw new Error("Throwaway daemon bound to 6767; refusing to continue");
    if (!status.serverId || !status.hostname) throw new Error("paseo daemon status is missing serverId/hostname");
    state.port = port;
    state.baseUrl = `http://${listen}`;
    state.serverId = status.serverId;
    state.hostname = status.hostname;

    // Fail closed: the CLI calls above succeed either way, so prove the listener enforces the password
    // before installing anything on it.
    const statusUrl = `${state.baseUrl}/api/status`;
    const anonymous = await fetchWithTimeout(statusUrl, {}, signal);
    if (anonymous.status !== 401) {
      throw new Error(`Throwaway daemon accepted an unauthenticated request (HTTP ${anonymous.status}); refusing to continue`);
    }
    const authed = await fetchWithTimeout(statusUrl, { headers: { authorization: `Bearer ${password}` } }, signal);
    if (!authed.ok) throw new Error(`Throwaway daemon rejected its password (HTTP ${authed.status})`);
    if (signal.aborted) throw new AbortedError();
  } catch (error) {
    signal.removeEventListener("abort", onAbort);
    if (options.logDir) await daemon.collectLogs(options.logDir);
    await daemon.stop();
    throw signal.aborted ? new AbortedError() : error;
  }
  signal.removeEventListener("abort", onAbort);
  return daemon;
}

// ---------------------------------------------------------------------------
// Claude credentials (screenshots only)

// Only copy auth/onboarding fields from .claude.json, never user-scoped mcpServers, projects, or history.
const CLAUDE_CONFIG_AUTH_KEYS = ["oauthAccount", "hasCompletedOnboarding", "userID"];

/** Sandboxed homes copyClaudeCredentials wrote to. */
const credentialHomes = new Set<string>();

function credentialFiles(home: string): string[] {
  return [path.join(home, ".claude", ".credentials.json"), path.join(home, ".claude.json")];
}

/**
 * Makes a Claude Code login available under the sandboxed `home`. Returns true if credentials come from
 * the environment (forward them with `passEnv`) or were copied, false if none were found.
 * Copies are removed by `stop()`.
 */
export async function copyClaudeCredentials(home: string, opts: { inheritAnthropicEnv: boolean }): Promise<boolean> {
  if (
    process.env.CLAUDE_CODE_OAUTH_TOKEN ||
    process.env.ANTHROPIC_API_KEY ||
    (opts.inheritAnthropicEnv && process.env.ANTHROPIC_AUTH_TOKEN)
  ) {
    return true;
  }
  const realHome = os.homedir();
  const customConfigDir = process.env.CLAUDE_CONFIG_DIR || undefined;
  const configDir = customConfigDir ?? path.join(realHome, ".claude");
  const credsFile = path.join(configDir, ".credentials.json");
  const configJson = customConfigDir
    ? [path.join(customConfigDir, ".claude.json"), path.join(realHome, ".claude.json")].find((p) => fs.existsSync(p))
    : path.join(realHome, ".claude.json");
  const hasCreds = fs.existsSync(credsFile);
  const hasConfig = Boolean(configJson && fs.existsSync(configJson));
  // On macOS Claude Code keeps OAuth tokens in Keychain alongside .claude.json; Linux uses .credentials.json.
  // A custom CLAUDE_CONFIG_DIR keys its macOS Keychain entry to that directory, which the sandbox doesn't forward.
  if (!hasCreds && !(process.platform === "darwin" && !customConfigDir && hasConfig)) {
    if (process.platform === "darwin" && customConfigDir && hasConfig) {
      console.warn(
        "warning: macOS Keychain logins under a custom CLAUDE_CONFIG_DIR are not supported with an isolated HOME; set CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY",
      );
    }
    return false;
  }
  const [credsDest, configDest] = credentialFiles(home) as [string, string];
  credentialHomes.add(home);
  await fsp.mkdir(path.dirname(credsDest), { recursive: true, mode: 0o700 });
  if (hasCreds) {
    await fsp.copyFile(credsFile, credsDest);
    await fsp.chmod(credsDest, 0o600);
  }
  if (hasConfig && configJson) {
    const raw = parseJson<unknown>(await fsp.readFile(configJson, "utf8"), configJson);
    if (!isPlainObject(raw)) throw new Error(`Expected a JSON object in ${configJson}`);
    const minimal: Record<string, unknown> = {};
    for (const key of CLAUDE_CONFIG_AUTH_KEYS) if (Object.hasOwn(raw, key)) minimal[key] = raw[key];
    await fsp.writeFile(configDest, JSON.stringify(minimal, null, 2) + "\n", { mode: 0o600 });
  }
  return true;
}
