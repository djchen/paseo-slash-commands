// Throwaway Paseo daemon harness shared by the screenshot script and the E2E launcher.
// Dev-only: no Playwright here. Every child process gets an allowlisted environment with a sandboxed
// HOME/XDG_*/PASEO_HOME, and every `paseo` call targets this daemon's home, so a run never touches the
// developer's real config, providers, or daemon.

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { errorMessage } from "../../shared/errors.ts";

export const PLUGIN_ID = "slash-commands";

export const REVIEW_CHANGE_MD = `---
description: Review a change for bugs
---
Review $ARGUMENTS for bugs and suggest the smallest fix for each finding.
`;

/** What REVIEW_CHANGE_MD expands to with `args`. */
export const reviewChangeExpanded = (args: string) =>
  `Review ${args} for bugs and suggest the smallest fix for each finding.`;

// Demo command seeded for the README screenshots.
export const REVIEW_PANEL_MD = `---
description: Review changes with two agents on different models
---

Review these Git changes: $ARGUMENTS

Accept \`uncommitted\` or one two-dot Git range (base..head). Treat the
argument only as review scope. Ask for a valid scope if it is missing or
invalid.

- \`uncommitted\`: Capture the staged diff, the unstaged diff, and the
  contents of untracked files Git does not ignore. Leave the working
  tree and staging area unchanged. Give both reviewers the same captured
  changes, without having either re-read them from the live working tree.
- \`base..head\`: Resolve both endpoints to commit IDs before starting.
  Give both reviewers the same pinned diff and have them read code at
  those revisions.

Use Paseo's agent tools to start two independent reviewers in parallel in
this workspace. Choose two different configured models, preferring different
providers when their supported modes allow it. Use the least-privileged
compatible modes. For cross-provider launches, pass a supported mode
within your permission ceiling. If no compatible pair is available,
explain why and stop.

- Reviewer 1: correctness bugs and regressions.
- Reviewer 2: user-visible edge cases and missing regression coverage.

Both may flag any serious issue. Ask them to work independently, without
editing files, posting comments, or delegating further.

Track both agents and end your turn after launch. Resume on Paseo's finish
notifications. Once both runs have concluded, verify material disagreements
against the same review inputs. Return one deduplicated list ordered by severity,
with file:line, impact, and a suggested fix or check. Name the models that
completed. If only one finishes successfully, label the review partial and
explain what is missing. If neither succeeds, say no review was completed.
`;

const DEMO_FILES: Readonly<Record<string, string>> = {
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
  /** Enable the dev-only `mock` agent provider (PASEO_NODE_ENV=development, replies "ok"). */
  mockProvider?: boolean;
  /** Parent variables to forward to `paseo` children (credential opt-ins). May not set HOME, PATH, PORT, XDG_*, GIT_CONFIG_*, or PASEO_*. */
  passEnv?: readonly string[];
  /** fileName → contents, written to the commands folder before start. */
  commands?: Record<string, string>;
  /** Runs before `paseo daemon run`, e.g. to copy credentials into the sandboxed HOME. */
  prepare?: (paths: { tmp: string; home: string }) => Promise<void>;
  log?: (msg: string) => void;
}

/** Everything a client needs to reach a running daemon; JSON-serialisable. */
export interface DaemonState {
  tmp: string;
  home: string;
  paseoHome: string;
  commandsDir: string;
  baseUrl: string;
  port: number;
  serverId: string;
  hostname: string;
  password: string;
  paseoBin: string;
  workspaceId?: string;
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
  /** `paseo run --wait-timeout`, in seconds. Default 120. */
  waitTimeoutSec?: number;
  /** false: `--no-wait`, and the turn must be `running`. Default true: the turn must be `completed`. */
  wait?: boolean;
}

/** CLI access to a running daemon. No lifecycle control; can't override env or --home. */
export interface DaemonClient {
  readonly state: DaemonState;
  paseo(args: string[], opts?: { timeoutMs?: number }): Promise<RunResult>;
  paseoJson<T = unknown>(args: string[], opts?: { timeoutMs?: number }): Promise<T>;
  runAgent(opts: RunAgentOptions): Promise<Turn>;
  /** `paseo logs <id> --json` items, oldest first. */
  agentTimeline(agentId: string): Promise<TimelineItem[]>;
}

export interface Daemon extends DaemonClient {
  /** `npm pack`s repoDir into <tmp>/pack and extracts it; returns the extracted `package/` directory. */
  packPlugin(repoDir: string): Promise<string>;
  /** Installs a plugin directory and waits for it to be `running`; throws with its logs otherwise. */
  installPlugin(dir: string, opts: { id: string }): Promise<PluginEntry>;
  /** Creates a committed git repo `<tmp>/demo-app` with DEMO_FILES and returns its real path. */
  createDemoRepo(): Promise<string>;
  /** Creates a local workspace titled `main` for repoPath and returns its id. */
  createWorkspace(repoPath: string): Promise<string>;
  /** Copies `<paseoHome>/daemon.log`, `daemon-run.log` (CLI wrapper output), and plugin logs into destDir. Never throws. */
  collectLogs(destDir: string): Promise<void>;
  /** Cancels in-flight child processes; later CLI calls reject. Resolves false if a child didn't exit. */
  abort(): Promise<boolean>;
  /** Idempotent. Stops the daemon, confirms its processes are gone, and removes tmp; `keep` leaves it running and prints how to stop it. */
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
async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  signal: AbortSignal,
): Promise<Response> {
  if (signal.aborted) throw new AbortedError();
  try {
    return await fetch(url, {
      ...init,
      signal: NodeAbortSignal.any([signal, NodeAbortSignal.timeout(10_000)]),
    });
  } catch (error) {
    if (signal.aborted) throw new AbortedError();
    throw error;
  }
}

// shortcut: parsed from Paseo's minified web bundle; replace if Paseo ever exposes its built-in commands.
// Relies on every built-in having a `composer.clientCommands.*` descriptionKey (required by Paseo's
// ClientSlashCommand type) and on the list being in a script index.html loads directly. Shapes it
// doesn't recognize throw rather than being skipped, but it can't prove the list is complete.
// Counts every quoted or template `composer.clientCommands.*` string, however the property is spelled.
const CLIENT_COMMAND_KEY = /["'`]composer\.clientCommands\./g;
// Only array elements count, so an inner object nested in a command leaves the count mismatched.
const CLIENT_COMMAND_OBJECT =
  /(?<=[[,]\s*)\{[^{}]*descriptionKey:\s*["']composer\.clientCommands\.[^"']*["'][^{}]*\}/g;
// `name` must be the first field (as in Paseo's source), so text inside other strings can't match.
const COMMAND_NAME = /^\{\s*name:\s*(?:"([^"]*)"|'([^']*)')\s*[,}]/;
// Any spelling of `aliases:`, including quoted keys and text inside strings, must be the one real field.
const COMMAND_ALIASES_FIELD = /\baliases["']?\s*:/g;
// The literal array must be the whole value, so `["a"].concat(…)` doesn't parse as `["a"]`.
const COMMAND_ALIASES = /[{,\s]aliases:\s*\[([^\]]*)\]\s*[,}]/;
const STRING_LIST = /^\s*(?:(?:"[^"]*"|'[^']*')\s*(?:,\s*(?:"[^"]*"|'[^']*')\s*)*,?\s*)?$/;
const STRING_LITERAL = /"([^"]*)"|'([^']*)'/g;
// Spreads, computed keys, and shorthand properties can carry `aliases` without spelling `aliases:`.
// Checked with strings blanked, so their text can't match.
const ANY_STRING_LITERAL = /"[^"]*"|'[^']*'|`[^`]*`/g;
const UNREADABLE_PROPERTY = /[{,]\s*(?:\.\.\.|\[|[A-Za-z_$][\w$]*\s*[,}])/;

/**
 * Paseo's built-in client command names and aliases, in source order, from one web UI script.
 * Returns `[]` when the script has none. Throws when a command object can't be fully parsed: it
 * has nested braces, doesn't start with a literal `name`, has a spread, computed, or shorthand
 * property, or has anything other than one `aliases` field whose whole value is a literal list of
 * strings.
 */
export function extractBuiltinClientCommands(js: string): string[] {
  const objects = [...js.matchAll(CLIENT_COMMAND_OBJECT)].map(([object]) => object);
  const keyCount = [...js.matchAll(CLIENT_COMMAND_KEY)].length;
  if (keyCount !== objects.length) {
    throw new Error(
      `Found ${keyCount} composer.clientCommands strings but parsed ${objects.length} command objects; the bundle shape changed`,
    );
  }
  const names: string[] = [];
  for (const object of objects) {
    const name = COMMAND_NAME.exec(object);
    if (!name) throw new Error(`Paseo client command doesn't start with a literal name: ${object}`);
    names.push(name[1] ?? name[2]!);
    if (UNREADABLE_PROPERTY.test(object.replace(ANY_STRING_LITERAL, '""'))) {
      throw new Error(
        `Paseo client command has a spread, computed, or shorthand property: ${object}`,
      );
    }
    const aliasFields = object.match(COMMAND_ALIASES_FIELD)?.length ?? 0;
    if (aliasFields === 0) continue;
    const aliases = aliasFields === 1 ? COMMAND_ALIASES.exec(object)?.[1] : undefined;
    if (aliases === undefined || !STRING_LIST.test(aliases)) {
      throw new Error(`Paseo client command aliases aren't a literal string list: ${object}`);
    }
    for (const alias of aliases.matchAll(STRING_LITERAL)) names.push(alias[1] ?? alias[2]!);
  }
  return names;
}

/**
 * Throws unless `url` is on the throwaway daemon, matching the browser's `installContextGuards`: the
 * web UI uses 127.0.0.1 and localhost interchangeably.
 */
function assertDaemonUrl(url: string, daemon: URL): void {
  const { protocol, hostname, port } = new URL(url);
  if (
    protocol !== daemon.protocol ||
    (hostname !== "127.0.0.1" && hostname !== "localhost") ||
    port !== daemon.port
  ) {
    throw new Error(`Refusing to fetch ${url}: not on the throwaway daemon at ${daemon.origin}`);
  }
}

/**
 * The body and final URL (after redirects) of a web UI file on the throwaway daemon.
 * shortcut: a redirect is checked only after it's followed, so an off-daemon hop is requested once
 * before this throws; acceptable for read-only GETs whose only expected redirects stay on the daemon.
 */
async function fetchWebUi(url: string, daemon: URL): Promise<{ text: string; url: string }> {
  assertDaemonUrl(url, daemon);
  const response = await fetch(url, { signal: NodeAbortSignal.timeout(10_000) });
  if (response.url) assertDaemonUrl(response.url, daemon);
  if (!response.ok) {
    const authHint =
      response.status === 401 || response.status === 403
        ? "; Paseo may now serve the web UI behind auth, so send the bearer header"
        : "";
    throw new Error(`GET ${url} failed with HTTP ${response.status}${authHint}`);
  }
  return { text: await response.text(), url: response.url || url };
}

/** Paseo's built-in client command names and aliases, sorted, from the daemon's served web UI. */
export async function readBuiltinClientCommands(baseUrl: string): Promise<string[]> {
  const daemon = new URL(baseUrl);
  const indexUrl = new URL("/", daemon).href;
  const index = await fetchWebUi(indexUrl, daemon);
  const scriptUrls = [
    ...index.text.matchAll(/<script\b[^>]*\ssrc=(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi),
  ].map((match) => new URL(match[1] ?? match[2] ?? match[3]!, index.url).href);
  if (scriptUrls.length === 0) {
    throw new Error(`No <script src> tags in ${indexUrl}; Paseo's web UI shape changed`);
  }
  const names = new Set<string>();
  for (const url of scriptUrls) {
    for (const name of extractBuiltinClientCommands((await fetchWebUi(url, daemon)).text))
      names.add(name);
  }
  if (names.size === 0) {
    throw new Error(
      `No Paseo client commands found in the web UI scripts; the bundle shape changed:\n${scriptUrls.join("\n")}`,
    );
  }
  return [...names].sort();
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

/** A real process group id: never 0 (own group), 1, or negative, since `process.kill(-1, sig)` signals every process. */
function isValidPgid(pgid: number | undefined): pgid is number {
  return Number.isInteger(pgid) && (pgid as number) > 1;
}

/** Signals every process in the group `pgid`; ignores an already-empty group. */
export function killGroup(pgid: number | undefined, signal: NodeJS.Signals): void {
  if (!isValidPgid(pgid)) return;
  try {
    process.kill(-pgid, signal);
  } catch (error) {
    if (errnoCode(error) !== "ESRCH") throw error;
  }
}

export function isGroupAlive(pgid: number | undefined): boolean {
  if (!isValidPgid(pgid)) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return errnoCode(error) === "EPERM";
  }
}

/**
 * The supervisor's `paseo.pid`. It is created empty and later rewritten in place (truncate + write), so
 * empty or partial reads mean "not yet". `listen` stays null until the worker is listening.
 */
function readPidInfo(paseoHome: string): { pid: number | null; listen: string | null } {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(paseoHome, "paseo.pid"), "utf8")) as {
      pid?: unknown;
      listen?: unknown;
    };
    const pid =
      Number.isInteger(data.pid) && (data.pid as number) > 0 ? (data.pid as number) : null;
    const listen = typeof data.listen === "string" && data.listen !== "" ? data.listen : null;
    return { pid, listen };
  } catch {
    return { pid: null, listen: null };
  }
}

/**
 * The last `lines` lines of daemon.log and of the CLI wrapper's daemon-run.log, skipping missing or empty
 * files. Both: some failures (stack traces, wrapper exceptions) only reach the wrapper's stderr.
 */
function logTail(paseoHome: string, lines = 30): string {
  let out = "";
  for (const name of ["daemon.log", "daemon-run.log"]) {
    try {
      const text = fs.readFileSync(path.join(paseoHome, name), "utf8").trimEnd();
      if (text)
        out += `\n${name} (last ${lines} lines):\n${text.split("\n").slice(-lines).join("\n")}`;
    } catch {}
  }
  return out;
}

function parseWorkerPid(value: unknown): number | undefined {
  return Number.isInteger(value) && (value as number) > 0 ? (value as number) : undefined;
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
        {
          env: opts.env,
          cwd: opts.cwd,
          timeout: timeoutMs,
          killSignal: "SIGKILL",
          maxBuffer: 64 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          if (!error) return resolve({ stdout, stderr });
          const code = (error as { code?: unknown }).code;
          if (typeof code === "string" && code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
            return reject(error);
          if (aborted && !opts.duringShutdown) return reject(new AbortedError());
          if (error.killed) return reject(new Error(`${label} timed out after ${timeoutMs}ms`));
          const detail = (stderr.trim() || stdout.trim()).split("\n").slice(-20).join("\n");
          reject(
            new Error(
              `${label} exited with ${error.signal ?? code}${detail ? `:\n${detail}` : ""}`,
            ),
          );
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
  env.PATH = [path.dirname(process.execPath), process.env.PATH ?? ""]
    .filter(Boolean)
    .join(path.delimiter);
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
  if (
    key === "HOME" ||
    key === "PATH" ||
    key === "PORT" ||
    key.startsWith("PASEO_") ||
    key.startsWith("XDG_") ||
    key.startsWith("GIT_CONFIG_")
  ) {
    throw new Error(`${what} may not set ${key}`);
  }
}

export function paseoEnv(
  state: Pick<DaemonState, "home" | "paseoHome" | "password">,
  opts: { passEnv?: readonly string[]; mockProvider?: boolean } = {},
): Record<string, string> {
  const env = baseEnv(state.home);
  for (const key of opts.passEnv ?? []) {
    assertAllowedEnvKey(key, "passEnv");
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  if (opts.mockProvider) env.PASEO_NODE_ENV = "development";
  env.PASEO_HOME = state.paseoHome;
  // The CLI's client credential. The daemon reads the password hash from config.json; `paseo daemon run`
  // is spawned without this variable (see daemonRunEnv) so agents and plugins never see it.
  env.PASEO_PASSWORD = state.password;
  return env;
}

// ---------------------------------------------------------------------------
// Config

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function buildConfig(
  passwordHash: string,
  opts: { mockProvider?: boolean } = {},
): Record<string, unknown> {
  return {
    version: 1,
    daemon: {
      listen: "127.0.0.1:0",
      relay: { enabled: false },
      auth: { password: passwordHash },
    },
    pluginsEnabled: true,
    features: { webUi: { enabled: true } },
    agents: {
      ...(opts.mockProvider
        ? { providers: { mock: { options: { mockAssistantResponse: "ok" } } } }
        : {}),
      skills: { selection: { mode: "custom", skills: [] } },
    },
  };
}

// ---------------------------------------------------------------------------
// Paseo install

/** PASEO_BIN (from the parent env) or `paseo` on PATH, pinned to its real path, plus its version and bundled password hasher. */
export async function resolvePaseo(): Promise<PaseoInstall> {
  const found = process.env.PASEO_BIN || which("paseo");
  if (!found)
    throw new Error(
      "`paseo` not found on PATH (or set PASEO_BIN). Install Paseo (see README → Install).",
    );
  // Pin the resolved CLI so a concurrent global npm relink (or version-manager shim churn) can't break a run midway.
  const bin = fs.realpathSync(found);
  // The daemon would also accept PASEO_PASSWORD from its environment, but `paseo daemon run` doesn't strip
  // it from the supervisor, worker, terminals, or agents. So the password goes in config.json, which only
  // accepts the daemon's own bcrypt hash. Use the installed server's hasher rather than a second bcrypt copy.
  let authModule: string;
  try {
    authModule = createRequire(bin).resolve("@getpaseo/server/auth");
  } catch (error) {
    throw new Error(
      `Could not resolve @getpaseo/server/auth next to ${bin}: ${errorMessage(error)}`,
      { cause: error },
    );
  }
  const { hashDaemonPassword } = (await import(pathToFileURL(authModule).href)) as {
    hashDaemonPassword?: unknown;
  };
  if (typeof hashDaemonPassword !== "function")
    throw new Error(`${authModule} does not export hashDaemonPassword`);
  const { stdout } = await createRunner().run(bin, ["--version"], {
    env: { PATH: baseEnv(os.tmpdir()).PATH ?? "" },
    timeoutMs: 30_000,
  });
  return {
    bin,
    version: stdout.trim(),
    hashDaemonPassword: hashDaemonPassword as (password: string) => string,
  };
}

// ---------------------------------------------------------------------------
// Client

function createClient(
  state: DaemonState,
  runner: Runner,
  env: Record<string, string>,
): DaemonClient {
  function paseo(args: string[], opts: { timeoutMs?: number } = {}): Promise<RunResult> {
    return runner.run(state.paseoBin, [...args, "--home", state.paseoHome], { env, ...opts });
  }

  async function paseoJson<T = unknown>(args: string[], opts?: { timeoutMs?: number }): Promise<T> {
    const { stdout } = await paseo([...args, "--json"], opts);
    return parseJson<T>(stdout, `paseo ${args.join(" ")}`);
  }

  async function agentTimeline(agentId: string): Promise<TimelineItem[]> {
    const result = await paseoJson<{ items?: TimelineItem[] } | TimelineItem[]>(["logs", agentId], {
      timeoutMs: 30_000,
    });
    const items = Array.isArray(result) ? result : result?.items;
    if (!Array.isArray(items)) throw new Error(`paseo logs ${agentId} returned no items`);
    return items;
  }

  async function runAgent(opts: RunAgentOptions): Promise<Turn> {
    const wait = opts.wait ?? true;
    const waitTimeoutSec = opts.waitTimeoutSec ?? 120;
    const args = [
      "run",
      "--workspace",
      opts.workspaceId,
      "--provider",
      opts.provider,
      "--title",
      opts.title,
    ];
    if (opts.mode) args.push("--mode", opts.mode);
    if (opts.thinking) args.push("--thinking", opts.thinking);
    args.push(...(wait ? ["--wait-timeout", `${waitTimeoutSec}s`] : ["--no-wait"]));
    args.push(opts.prompt);
    const turn = await paseoJson<Partial<Turn> | null>(args, {
      timeoutMs: (wait ? waitTimeoutSec * 1000 : 0) + 60_000,
    });
    // `paseo run` exits 0 on a failed, timed-out, or permission-blocked turn and reports it only in `status`.
    const expected = wait ? "completed" : "running";
    if (!turn?.agentId || turn.status !== expected) {
      throw new Error(
        `${opts.provider} agent "${opts.title}" ended with status ${JSON.stringify(turn?.status)} (expected ${expected})`,
      );
    }
    return { agentId: turn.agentId, status: turn.status };
  }

  return { state, paseo, paseoJson, runAgent, agentTimeline };
}

/** CLI access to a daemon started elsewhere (e.g. by the E2E launcher, from a Playwright worker). */
export function attachDaemon(state: DaemonState): DaemonClient {
  return createClient(state, createRunner(), paseoEnv(state));
}

// ---------------------------------------------------------------------------
// Throwaway daemon

// oxlint-disable-next-line complexity -- sequential setup steps, each with its own failure handling
export async function startThrowawayDaemon(options: ThrowawayDaemonOptions): Promise<Daemon> {
  const log = options.log ?? (() => {});
  const { signal } = options;
  if (signal.aborted) throw new AbortedError();
  for (const key of options.passEnv ?? []) assertAllowedEnvKey(key, "passEnv");

  const tmp = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), options.tmpPrefix)));
  const home = path.join(tmp, "home");
  const paseoHome = path.join(tmp, "paseo");
  const commandsDir = path.join(home, ".config", "paseo-commands");
  const password = randomBytes(24).toString("base64url");
  // Filled in once the daemon reports its listener.
  const state: DaemonState = {
    tmp,
    home,
    paseoHome,
    commandsDir,
    baseUrl: "",
    port: 0,
    serverId: "",
    hostname: "",
    password,
    paseoBin: options.paseo.bin,
  };
  const runner = createRunner();
  const childEnv = baseEnv(home);
  const env = paseoEnv(state, { passEnv: options.passEnv, mockProvider: options.mockProvider });
  const client = createClient(state, runner, env);
  // The daemon authenticates from config.json; keep the plaintext password away from it and everything it spawns.
  const { PASEO_PASSWORD: _password, ...daemonRunEnv } = env;
  // `paseo daemon run` wrapper: leader of its own process group, which also holds the supervisor.
  let daemonChild: ChildProcess | undefined;
  let daemonExit: { code: number | null; signal: NodeJS.Signals | null; error?: Error } | null =
    null;
  // Latched once the group is known empty after the wrapper exited, so a reused PGID is never signalled.
  let groupEmpty = false;
  let workerPid: number | undefined;
  let pluginInstalled = false;
  let stopPromise: Promise<boolean> | null = null;

  function daemonGroupAlive(pgid: number): boolean {
    if (groupEmpty) return false;
    const alive = isGroupAlive(pgid);
    if (!alive && daemonExit !== null) groupEmpty = true;
    return alive;
  }

  function signalDaemonGroup(pgid: number, sig: NodeJS.Signals): void {
    if (groupEmpty) return;
    try {
      killGroup(pgid, sig);
    } catch (error) {
      console.error(
        `cleanup: could not send ${sig} to daemon process group ${pgid}: ${errorMessage(error)}`,
      );
    }
  }

  function describeExit(exit: NonNullable<typeof daemonExit>): string {
    if (exit.error) return exit.error.message;
    return exit.signal ? `signal ${exit.signal}` : `code ${exit.code}`;
  }

  /**
   * Processes started by a member of the daemon group but running outside it: the supervisor's detached
   * worker. Snapshotted before signalling, because once the supervisor dies the worker is reparented and
   * can no longer be traced to it. Covers stops where `daemon status` never reported `workerPid`.
   */
  async function detachedChildren(pgid: number): Promise<number[]> {
    if (groupEmpty) return [];
    try {
      const { stdout } = await runner.run("ps", ["-A", "-o", "pid=,ppid=,pgid="], {
        env: childEnv,
        timeoutMs: 10_000,
        duringShutdown: true,
      });
      const rows = stdout
        .trim()
        .split("\n")
        .map((line) => line.trim().split(/\s+/).map(Number))
        .filter(
          (row): row is [number, number, number] =>
            row.length === 3 && row.every((n) => Number.isInteger(n) && n > 0),
        );
      const members = new Set(rows.filter(([, , g]) => g === pgid).map(([pid]) => pid));
      return rows.filter(([, ppid, g]) => g !== pgid && members.has(ppid)).map(([pid]) => pid);
    } catch (error) {
      console.error(`cleanup: could not list daemon child processes: ${errorMessage(error)}`);
      return [];
    }
  }

  /**
   * The worker pid as `paseo daemon status` reports it now. The supervisor restarts crashed workers, so the
   * pid seen at startup can be stale (and reused by an unrelated process). Falls back to that pid on failure.
   */
  async function currentWorkerPid(): Promise<number | undefined> {
    if (workerPid === undefined || groupEmpty) return workerPid; // never ready, or the daemon is already gone
    try {
      const { stdout } = await runner.run(
        state.paseoBin,
        ["daemon", "status", "--home", paseoHome, "--json"],
        {
          env,
          timeoutMs: 5_000,
          duringShutdown: true,
        },
      );
      return parseWorkerPid(
        parseJson<{ workerPid?: unknown }>(stdout, "paseo daemon status").workerPid,
      );
    } catch (error) {
      console.error(`cleanup: could not refresh the daemon worker pid: ${errorMessage(error)}`);
      return workerPid;
    }
  }

  /** `paseo daemon stop --force`: graceful first, then a tree-kill that reaches the detached worker; reaps terminal workers. */
  async function forceStop(): Promise<boolean> {
    try {
      await runner.run(
        state.paseoBin,
        ["daemon", "stop", "--home", paseoHome, "--timeout", "10", "--force"],
        {
          env,
          timeoutMs: 30_000,
          duringShutdown: true,
        },
      );
      return true;
    } catch (error) {
      console.error(`cleanup: daemon stop failed: ${errorMessage(error)}`);
      return false;
    }
  }

  async function stopDaemon(): Promise<boolean> {
    const pgid = daemonChild?.pid;
    if (pgid === undefined) return true; // never spawned, or spawn failed
    const groupGone = (ms: number) =>
      waitFor(async () => !daemonGroupAlive(pgid), { timeoutMs: ms, intervalMs: 100 });
    const workers = new Set(await detachedChildren(pgid));
    const reportedWorker = await currentWorkerPid();
    if (reportedWorker !== undefined) workers.add(reportedWorker);
    // Probes rather than trusting the latch: if the supervisor outlived the wrapper and has since exited, the
    // PGID may belong to an unrelated group by now.
    if (daemonGroupAlive(pgid)) {
      // Wrapper + supervisor, before or after paseo.pid exists. Sent at most once: the wrapper's handlers are
      // single-shot, so a second SIGTERM would kill it without waiting for the supervisor.
      signalDaemonGroup(pgid, "SIGTERM");
      // Above the wrapper's 15 s pre-ready wait before it tree-kills the supervisor; returns as soon as the group exits.
      await groupGone(17_000);
    }
    // Always sweep once: releases a stale paseo.pid and reaps terminal workers, and if the supervisor ignored
    // SIGTERM it tree-kills it while it is still alive, which reaches the detached worker. Fails closed
    // (e.g. TERMINAL_CLEANUP_NOT_CONFIRMED leaves closing records under paseoHome).
    let swept = await forceStop();
    if (!(await groupGone(2_000))) {
      // Last resort: wrapper/supervisor still alive after daemon stop (e.g. hung before writing paseo.pid).
      signalDaemonGroup(pgid, "SIGKILL");
      await groupGone(2_000);
      swept = await forceStop();
    }
    // The detached worker exits on its own once its supervisor is gone (heartbeat fallback: up to ~4.5 s).
    const gone = await waitFor(
      async () => daemonExit !== null && !daemonGroupAlive(pgid) && ![...workers].some(isAlive),
      { timeoutMs: 10_000, intervalMs: 100 },
    );
    if (!gone) {
      const alive = [...workers].filter(isAlive);
      if (alive.length > 0)
        console.error(`cleanup: daemon worker process(es) still running: ${alive.join(", ")}`);
    }
    return swept && Boolean(gone);
  }

  async function doStop(keep: boolean): Promise<boolean> {
    let ok = true;
    const childrenExited = await runner.abort();
    if (!childrenExited) {
      console.error("cleanup: timed out waiting for child processes to exit");
      ok = false;
    }
    const stopCommand = `paseo daemon stop --home ${paseoHome} --force && chmod -R u+rwx ${tmp} && rm -rf ${tmp}`;
    if (keep) {
      daemonChild?.unref();
      // The group, not the wrapper: if only the wrapper died, the supervisor in its group may still be serving.
      const running = daemonChild?.pid !== undefined && daemonGroupAlive(daemonChild.pid);
      if (!running) {
        console.warn(
          `\nkeep: the throwaway daemon is not running${daemonExit ? ` (exited with ${describeExit(daemonExit)})` : ""}; preserved its files`,
        );
        console.warn(`  temp dir:    ${tmp}`);
        console.warn(`  paseo home:  ${paseoHome}`);
        console.warn(`  clean up with: ${stopCommand}`);
        if (credentialHomes.has(home))
          console.warn("  (contains copied Claude credentials under home/)");
        return false;
      }
      const pwFile = path.join(tmp, "daemon-password");
      await fsp.writeFile(pwFile, `${password}\n`, { mode: 0o600 }).catch(() => {});
      console.log(`\nkeep: throwaway daemon left running at ${state.baseUrl || "(not started)"}`);
      if (daemonExit)
        console.log(
          `  (its \`paseo daemon run\` wrapper exited with ${describeExit(daemonExit)}; the supervisor is still running)`,
        );
      console.log(`  temp dir:    ${tmp}`);
      console.log(`  paseo home:  ${paseoHome}`);
      console.log(`  password:    ${pwFile} (0600)`);
      console.log(`  stop it with: ${stopCommand}`);
      if (credentialHomes.has(home))
        console.log("  (contains copied Claude credentials under home/)");
      return ok;
    }
    // Stop the daemon even if a CLI helper is stuck: it isn't a runner child, so nothing else would.
    const daemonGone = await stopDaemon();
    if (!daemonGone) ok = false;
    // Copied credentials go even when tmp has to be preserved for a still-running daemon.
    for (const file of credentialHomes.has(home) ? credentialFiles(home) : []) {
      await fsp.unlink(file).catch((error: unknown) => {
        if (errnoCode(error) === "ENOENT") return;
        console.error(
          `cleanup: could not remove copied credential file ${file}: ${errorMessage(error)}`,
        );
        ok = false;
      });
    }
    if (!daemonGone) {
      console.error(
        `cleanup: daemon exit not confirmed; preserved ${tmp}. Stop it with: ${stopCommand}`,
      );
      return false;
    }
    if (!childrenExited) {
      console.error(`cleanup: preserved ${tmp} because child processes did not exit`);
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
      const { stdout } = await runner.run(
        "npm",
        ["pack", "--pack-destination", packDir, "--silent"],
        {
          env: childEnv,
          cwd: repoDir,
          timeoutMs: 120_000,
        },
      );
      const tarball = stdout.trim().split("\n").pop() ?? "";
      if (!tarball.endsWith(".tgz"))
        throw new Error(`npm pack printed no tarball name:\n${stdout}`);
      await runner.run("tar", ["-xzf", path.join(packDir, tarball), "-C", packDir], {
        env: childEnv,
        timeoutMs: 60_000,
      });
      return path.join(packDir, "package");
    },

    async installPlugin(dir, { id }) {
      await client.paseo(["plugin", "install", dir], { timeoutMs: 180_000 });
      pluginInstalled = true;
      const entry = await waitFor(
        async () => {
          const list = await client.paseoJson<PluginEntry[] | { plugins?: PluginEntry[] }>([
            "plugin",
            "ls",
          ]);
          const entries = Array.isArray(list) ? list : (list.plugins ?? []);
          const found = entries.find((p) => p.id === id);
          return found?.status === "running" || found?.status === "failed" ? found : null;
        },
        { timeoutMs: 60_000, intervalMs: 500 },
      );
      if (entry?.status !== "running") {
        const logs = await client.paseo(["plugin", "logs", id], { timeoutMs: 30_000 }).then(
          (r) => r.stdout,
          (error: unknown) => errorMessage(error),
        );
        throw new Error(`Plugin ${id} is ${entry?.status ?? "not running"}. Logs:\n${logs}`);
      }
      return entry;
    },

    async createDemoRepo() {
      const repo = path.join(tmp, "demo-app");
      await fsp.mkdir(repo);
      for (const [file, content] of Object.entries(DEMO_FILES))
        await fsp.writeFile(path.join(repo, file), content);
      // No password or credentials for git; fixed identity and dates keep the repo reproducible.
      const gitEnv = {
        ...childEnv,
        GIT_AUTHOR_DATE: "2026-01-01T12:00:00Z",
        GIT_COMMITTER_DATE: "2026-01-01T12:00:00Z",
      };
      const git = (...args: string[]) =>
        runner.run(
          "git",
          [
            "-c",
            "commit.gpgsign=false",
            "-c",
            "user.name=demo",
            "-c",
            "user.email=demo@example.com",
            ...args,
          ],
          { env: gitEnv, cwd: repo },
        );
      await git("init", "-q", "-b", "main");
      await git("add", ".");
      await git("commit", "-q", "-m", "Initial commit");
      return fs.realpathSync(repo);
    },

    async createWorkspace(repoPath) {
      const { projectId } = await client.paseoJson<{ projectId?: string }>([
        "project",
        "create",
        repoPath,
      ]);
      if (!projectId) throw new Error("paseo project create returned no projectId");
      const { workspaceId } = await client.paseoJson<{ workspaceId?: string }>([
        "workspace",
        "create",
        "--isolation",
        "local",
        "--path",
        repoPath,
        "--project",
        projectId,
        "--title",
        "main",
      ]);
      if (!workspaceId) throw new Error("paseo workspace create returned no workspaceId");
      return workspaceId;
    },

    async collectLogs(destDir) {
      try {
        await fsp.mkdir(destDir, { recursive: true });
        await fsp
          .copyFile(path.join(paseoHome, "daemon.log"), path.join(destDir, "daemon.log"))
          .catch(() => {});
        // CLI wrapper output: captures failures before the supervisor starts writing daemon.log.
        const wrapperLog = path.join(paseoHome, "daemon-run.log");
        if ((await fsp.stat(wrapperLog).catch(() => null))?.size) {
          await fsp.copyFile(wrapperLog, path.join(destDir, "daemon-run.log")).catch(() => {});
        }
        if (pluginInstalled && !stopPromise) {
          const logs = await runner
            .run(state.paseoBin, ["plugin", "logs", PLUGIN_ID, "--home", paseoHome], {
              env,
              timeoutMs: 30_000,
              duringShutdown: true,
            })
            .then(
              ({ stdout }) => stdout,
              (error: unknown) => `(unavailable: ${errorMessage(error)})`,
            );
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
      JSON.stringify(
        buildConfig(options.paseo.hashDaemonPassword(password), {
          mockProvider: options.mockProvider,
        }),
        null,
        2,
      ) + "\n",
    );
    for (const [fileName, contents] of Object.entries(options.commands ?? {})) {
      if (path.basename(fileName) !== fileName)
        throw new Error(`commands key must be a bare file name: ${fileName}`);
      await fsp.writeFile(path.join(commandsDir, fileName), contents);
    }
    await options.prepare?.({ tmp, home });
    if (signal.aborted) throw new AbortedError();

    log("Starting throwaway daemon");
    // Foreground deployment mode, in its own process group (detached: the wrapper leads a new session), so:
    // the harness can signal the wrapper and supervisor before paseo.pid exists; terminal Ctrl-C/SIGHUP
    // don't reach the daemon. Wrapper output goes to a file
    // (no pipes to drain or keep the event loop alive) to capture CLI failures that never reach daemon.log.
    const out = fs.openSync(path.join(paseoHome, "daemon-run.log"), "a", 0o600);
    try {
      daemonChild = spawn(state.paseoBin, ["daemon", "run", "--home", paseoHome], {
        env: daemonRunEnv,
        detached: true,
        stdio: ["ignore", out, out],
      });
    } finally {
      fs.closeSync(out);
    }
    const child = daemonChild;
    const onDaemonExit = (exit: NonNullable<typeof daemonExit>) => {
      if (daemonExit !== null) return;
      daemonExit = exit;
      if (child.pid !== undefined && !isGroupAlive(child.pid)) groupEmpty = true;
    };
    child.once("exit", (code, sig) => onDaemonExit({ code, signal: sig }));
    child.once("error", (error) => onDaemonExit({ code: null, signal: null, error }));

    // Foreground mode never times out on its own. Check daemonExit first so a crashed supervisor's stale
    // paseo.pid can't pass.
    const exitedError = (exit: NonNullable<typeof daemonExit>) =>
      new Error(`Daemon exited before ready (${describeExit(exit)})${logTail(paseoHome)}`);
    const pidInfo = await waitFor(
      async () => {
        if (daemonExit) throw exitedError(daemonExit);
        const info = readPidInfo(paseoHome);
        return info.pid !== null && info.listen !== null ? info : null;
      },
      { timeoutMs: 30_000, intervalMs: 200, signal },
    );
    if (!pidInfo) {
      if (daemonExit) throw exitedError(daemonExit);
      throw new Error(`Daemon not ready after 30s${logTail(paseoHome)}`);
    }

    const status = await client.paseoJson<{
      listen?: string;
      serverId?: string;
      hostname?: string;
      workerPid?: unknown;
    }>(["daemon", "status"], { timeoutMs: 10_000 });
    workerPid = parseWorkerPid(status.workerPid);
    const listen = status.listen ?? "";
    const port = Number(/^127\.0\.0\.1:(\d+)$/.exec(listen)?.[1]);
    if (!port) throw new Error(`Unexpected daemon listen address: ${listen}`);
    if (port === 6767) throw new Error("Throwaway daemon bound to 6767; refusing to continue");
    if (!status.serverId || !status.hostname)
      throw new Error("paseo daemon status is missing serverId/hostname");
    state.port = port;
    state.baseUrl = `http://${listen}`;
    state.serverId = status.serverId;
    state.hostname = status.hostname;

    // Fail closed: the CLI calls above succeed either way, so prove the listener enforces the password
    // before installing anything on it.
    const statusUrl = `${state.baseUrl}/api/status`;
    const anonymous = await fetchWithTimeout(statusUrl, {}, signal);
    if (anonymous.status !== 401) {
      throw new Error(
        `Throwaway daemon accepted an unauthenticated request (HTTP ${anonymous.status}); refusing to continue`,
      );
    }
    const authed = await fetchWithTimeout(
      statusUrl,
      { headers: { authorization: `Bearer ${password}` } },
      signal,
    );
    if (!authed.ok)
      throw new Error(`Throwaway daemon rejected its password (HTTP ${authed.status})`);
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
// oxlint-disable-next-line complexity -- per-platform credential sources with fallbacks
export async function copyClaudeCredentials(
  home: string,
  opts: { inheritAnthropicEnv: boolean },
): Promise<boolean> {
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
    ? [path.join(customConfigDir, ".claude.json"), path.join(realHome, ".claude.json")].find((p) =>
        fs.existsSync(p),
      )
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
