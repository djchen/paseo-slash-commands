#!/usr/bin/env node
// Regenerates the README screenshots in docs/images/ against a throwaway Paseo daemon.
// Dev-only: see the "update-screenshots" project skill and README → Development.
//
//   npm run screenshots                         # all four, needs Claude credentials for autocomplete
//   npm run screenshots -- --skip-agent         # skip the Haiku turn and autocomplete.png
//   npm run screenshots -- --only settings      # one image (repeatable)
//   npm run screenshots -- --keep               # leave the daemon running for debugging

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IMAGES_DIR = path.join(REPO_ROOT, "docs", "images");
const TMP_PREFIX = "paseo-screens-";
const DEBUG_PREFIX = "paseo-screens-debug-";
const PLUGIN_ID = "slash-commands";
const DEFAULT_PROVIDER = "claude/claude-haiku-5-5";
const VIEWPORT = { width: 1440, height: 900 };
const NEUTRAL_MOUSE = { x: VIEWPORT.width - 2, y: VIEWPORT.height - 2 };
const REDACTED_HOST = "localhost";
/** After a `run()` timeout: wait this long after SIGTERM before SIGKILL, then this long for 'close'. */

/** Capture manifest, in capture order. */
const SHOTS = ["settings", "editor", "new-agent-picker", "autocomplete"];

const REVIEW_CHANGE_MD = `---
description: Review a change for bugs
---
Review $ARGUMENTS for bugs and suggest the smallest fix for each finding.
`;

/** Seeded labels that may be visible in shots: the repo folder, its branch/workspace title, and the git author. */
const FIXTURE_LABELS = ["demo-app", "main", "demo"];

const DEMO_FILES = {
  "README.md": "# demo-app\n\nA tiny demo project.\n",
  "math.js": "export function add(a, b) {\n  return a + b;\n}\n\nexport function average(values) {\n  return values.reduce(add, 0) / values.length;\n}\n",
};

// ---------------------------------------------------------------------------
// CLI

function usage() {
  return `Usage: npm run screenshots -- [options]

Options:
  --only <name>             Capture only this screenshot (repeatable): ${SHOTS.join(" | ")}
  --skip-agent              Skip the provider bootstrap turn and autocomplete.png
  --provider <claude/model> Claude model for the bootstrap agent (default: ${DEFAULT_PROVIDER})
  --inherit-anthropic-env   Forward ambient ANTHROPIC_* vars (e.g. custom API gateways)
  --keep                    Don't clean up; leave the throwaway daemon running
  -h, --help                Show this help`;
}

function parseCli(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        only: { type: "string", multiple: true },
        "skip-agent": { type: "boolean", default: false },
        provider: { type: "string", default: DEFAULT_PROVIDER },
        "inherit-anthropic-env": { type: "boolean", default: false },
        keep: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      allowPositionals: false,
    });
  } catch (error) {
    throw new UsageError(error.message);
  }
  const { values } = parsed;
  if (values.help) {
    console.log(usage());
    process.exit(0);
  }
  const only = values.only ?? [];
  for (const name of only) {
    if (!SHOTS.includes(name)) throw new UsageError(`Unknown --only value "${name}". Expected one of: ${SHOTS.join(", ")}`);
  }
  if (values["skip-agent"] && only.includes("autocomplete")) {
    throw new UsageError("--only autocomplete needs the agent; drop --skip-agent.");
  }
  if (!/^claude\/[\w.:\[\]-]+$/.test(values.provider)) {
    throw new UsageError(`--provider must be a Claude model like "${DEFAULT_PROVIDER}", got "${values.provider}"`);
  }
  const selected = SHOTS.filter((name) => only.length === 0 || only.includes(name));
  return {
    selected: values["skip-agent"] ? selected.filter((name) => name !== "autocomplete") : selected,
    provider: values.provider,
    inheritAnthropicEnv: values["inherit-anthropic-env"],
    keep: values.keep,
  };
}

class UsageError extends Error {}

// ---------------------------------------------------------------------------
// Process helpers

/** Environment for child paseo/git processes: no leaked agent-session state, isolated HOME. */
function sanitizedEnv(home, { inheritAnthropicEnv = false } = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.startsWith("PASEO_") || key === "XDG_CONFIG_HOME" || key === "CLAUDECODE") continue;
    if (key.startsWith("CLAUDE_") && key !== "CLAUDE_CODE_OAUTH_TOKEN") continue;
    if (!inheritAnthropicEnv && key.startsWith("ANTHROPIC_") && key !== "ANTHROPIC_API_KEY") continue;
    env[key] = value;
  }
  env.HOME = home;
  return env;
}

function run(command, args, { env, cwd, timeoutMs = 120_000, track = true, allowDuringShutdown = false } = {}) {
  if (signalled && !allowDuringShutdown) return Promise.reject(new Error("Interrupted"));
  const label = `${path.basename(command)} ${args.join(" ")}`;
  return new Promise((resolve, reject) => {
    const options = { env, cwd, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024 };
    const child = execFile(command, args, options, (error, stdout, stderr) => {
      if (!error) return resolve({ stdout, stderr });
      if (typeof error.code === "string" && error.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return reject(error);
      if (error.killed && !signalled) return reject(new Error(`${label} timed out after ${timeoutMs}ms`));
      const detail = (stderr.trim() || stdout.trim()).split("\n").slice(-20).join("\n");
      reject(new Error(`${label} exited with ${error.signal ?? error.code}${detail ? `:\n${detail}` : ""}`));
    });
    child.stdin?.end();
    if (!track) return;
    // Track the process's actual exit, not the callback, so cleanup can wait for it before stopping the daemon.
    const entry = {
      child,
      done: new Promise((done) => {
        child.once("exit", done);
        child.once("error", done);
      }),
    };
    state.activeChildren.add(entry);
    entry.done.then(() => state.activeChildren.delete(entry));
  });
}

function parseJson(text, what) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Could not parse JSON from ${what}:\n${text.slice(0, 2000)}`);
  }
}

function which(bin) {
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

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function readPid(paseoHome) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(paseoHome, "paseo.pid"), "utf8"));
    return typeof data.pid === "number" ? data.pid : null;
  } catch {
    return null;
  }
}

async function waitFor(check, { timeoutMs, intervalMs = 250 }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() > deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

// ---------------------------------------------------------------------------
// State and cleanup

const state = {
  opts: null,
  paseoBin: null,
  hashDaemonPassword: null,
  tmp: null,
  paseoHome: null,
  home: null,
  env: null,
  daemonStarted: false,
  daemonStarting: false,
  activeChildren: new Set(),
  credentialCopies: [],
  browser: null,
  page: null,
  step: "preflight",
  baseUrl: null,
  port: null,
  daemonPassword: null,
  cleanupPromise: null,
};

function cleanup() {
  state.cleanupPromise ??= doCleanup();
  return state.cleanupPromise;
}

function raceTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function killIfRunning(child, signal) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill(signal);
  } catch {}
}

/** Terminates tracked child processes (e.g. an in-flight `paseo start`) and awaits their exit. */
async function cancelActiveChildren() {
  const entries = [...state.activeChildren];
  if (entries.length === 0) return true;
  for (const { child } of entries) killIfRunning(child, "SIGTERM");
  const allDone = Promise.all(entries.map((e) => e.done)).then(() => true);
  if (await raceTimeout(allDone, 5_000)) return true;
  for (const { child } of entries) killIfRunning(child, "SIGKILL");
  return raceTimeout(allDone, 2_000);
}

async function doCleanup() {
  let ok = true;
  const wasStartingDaemon = state.daemonStarting;
  const childrenExited = await cancelActiveChildren();
  if (!childrenExited) {
    console.error("cleanup: timed out waiting for active child processes to exit");
    ok = false;
  }
  if (state.browser) {
    try {
      await state.browser.close();
    } catch (error) {
      console.error(`cleanup: closing browser failed: ${error.message}`);
    }
  }
  if (state.opts?.keep && state.tmp) {
    let pwFile = null;
    if (state.daemonPassword) {
      pwFile = path.join(state.tmp, "daemon-password");
      try {
        await fsp.writeFile(pwFile, `${state.daemonPassword}\n`, { mode: 0o600 });
      } catch (error) {
        console.error(`cleanup: could not write daemon password file: ${error.message}`);
        pwFile = null;
      }
    }
    console.log(`\n--keep: throwaway daemon left running at ${state.baseUrl ?? "(not started)"}`);
    console.log(`  temp dir: ${state.tmp}`);
    if (pwFile) console.log(`  daemon password file (0600): ${pwFile}`);
    console.log(`  stop it with: paseo daemon stop --home ${state.paseoHome} --force && rm -rf ${state.tmp}`);
    if (state.credentialCopies.length) console.log(`  (contains copied credentials: ${state.credentialCopies.join(", ")})`);
    return;
  }
  let daemonGone = true;
  if (state.daemonStarted || (state.paseoHome && readPid(state.paseoHome))) {
    daemonGone = childrenExited
      ? await stopDaemon(state.paseoHome, state.env, { settleMissingPid: wasStartingDaemon })
      : false;
    if (!daemonGone) ok = false;
  }
  for (const file of state.credentialCopies) {
    try {
      await fsp.unlink(file);
    } catch (error) {
      if (error.code !== "ENOENT") {
        console.error(`cleanup: could not remove copied credential file ${file}: ${error.message}`);
        ok = false;
      }
    }
  }
  if (state.tmp) {
    if (daemonGone) {
      try {
        await fsp.rm(state.tmp, { recursive: true, force: true, maxRetries: 3 });
      } catch (error) {
        console.error(`cleanup: could not remove ${state.tmp}: ${error.message}`);
        ok = false;
      }
    } else {
      console.error(`cleanup: daemon exit not confirmed; preserved ${state.tmp}. Stop it with: paseo daemon stop --home ${state.paseoHome} --force`);
    }
  }
  if (!ok) process.exitCode ||= 1;
}

/** Stops a throwaway daemon. `--force` tries graceful shutdown first. */
async function stopDaemon(paseoHome, env, { settleMissingPid = false } = {}) {
  let pid = readPid(paseoHome);
  // If `paseo start` was interrupted mid-launch, a detached daemon may still be writing paseo.pid.
  if (pid === null && settleMissingPid) {
    pid = await waitFor(() => readPid(paseoHome), { timeoutMs: 2_000, intervalMs: 100 });
  }
  const bin = state.paseoBin ?? "paseo";
  const stopOpts = { env, timeoutMs: 30_000, track: false, allowDuringShutdown: true };
  const forceStop = () =>
    run(bin, ["daemon", "stop", "--home", paseoHome, "--timeout", "10", "--force"], stopOpts)
      .catch((error) => console.error(`cleanup: daemon stop failed: ${error.message}`));
  await forceStop();
  // If a detached daemon wrote paseo.pid while the first stop ran, stop it now.
  if (pid === null) {
    const latePid = readPid(paseoHome);
    if (latePid !== null) {
      pid = latePid;
      if (isAlive(pid)) await forceStop();
    }
  }
  const gone = () => {
    const currentPid = pid ?? readPid(paseoHome);
    return currentPid !== null ? !isAlive(currentPid) : true;
  };
  return Boolean(await waitFor(gone, { timeoutMs: 10_000 }));
}

process.on("uncaughtException", (error) => fatal(error));
process.on("unhandledRejection", (error) => fatal(error));

function fatal(error) {
  if (signalled) return;
  signalled = true;
  console.error(`\nScreenshots crashed at step "${state.step}": ${error?.stack ?? error}`);
  cleanup().finally(() => process.exit(1));
}

let signalled = false;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    if (signalled) return;
    signalled = true;
    console.error(`\nReceived ${signal}, cleaning up…`);
    cleanup().finally(() => process.exit(128 + (os.constants.signals[signal] ?? 1)));
  });
}

// ---------------------------------------------------------------------------
// Preflight

async function preflight() {
  if (process.platform === "win32") {
    throw new UsageError("npm run screenshots supports Linux and macOS only.");
  }
  const paseoBin = which("paseo");
  if (!paseoBin) throw new Error("`paseo` not found on PATH. Install Paseo (see README → Install).");
  // Pin the resolved CLI so a concurrent global npm relink (or fnm shim churn) can't break a run midway.
  state.paseoBin = fs.realpathSync(paseoBin);
  // `paseo start` launches a managed daemon, which drops PASEO_PASSWORD from its environment, so the
  // password must go in config.json — which only accepts the daemon's own bcrypt hash. Use the
  // installed server's hasher rather than a second bcrypt copy.
  let authModule;
  try {
    authModule = createRequire(state.paseoBin).resolve("@getpaseo/server/auth");
  } catch (error) {
    throw new Error(`Could not resolve @getpaseo/server/auth next to ${state.paseoBin}: ${error.message}`);
  }
  const { hashDaemonPassword } = await import(pathToFileURL(authModule).href);
  if (typeof hashDaemonPassword !== "function") {
    throw new Error(`${authModule} does not export hashDaemonPassword`);
  }
  state.hashDaemonPassword = hashDaemonPassword;
}

// ---------------------------------------------------------------------------
// Setup

function paseo(args, options = {}) {
  return run(state.paseoBin, [...args, "--home", state.paseoHome], { env: state.env, ...options });
}

async function paseoJson(args, options) {
  const { stdout } = await paseo([...args, "--json"], options);
  return parseJson(stdout, `paseo ${args.join(" ")}`);
}

// Only copy auth/onboarding fields from .claude.json — never user-scoped mcpServers, projects, or history.
const CLAUDE_CONFIG_AUTH_KEYS = ["oauthAccount", "hasCompletedOnboarding", "userID"];

async function writeMinimalClaudeConfig(source, dest) {
  const raw = parseJson(await fsp.readFile(source, "utf8"), source);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Expected JSON object in ${source}`);
  }
  const minimal = {};
  for (const key of CLAUDE_CONFIG_AUTH_KEYS) {
    if (Object.hasOwn(raw, key)) minimal[key] = raw[key];
  }
  state.credentialCopies.push(dest);
  await fsp.writeFile(dest, JSON.stringify(minimal, null, 2) + "\n", { mode: 0o600 });
}

async function copyCredentials({ inheritAnthropicEnv = false } = {}) {
  if (
    process.env.CLAUDE_CODE_OAUTH_TOKEN ||
    process.env.ANTHROPIC_API_KEY ||
    (inheritAnthropicEnv && process.env.ANTHROPIC_AUTH_TOKEN)
  ) {
    return true;
  }
  const realHome = os.homedir();
  const customConfigDir = Boolean(process.env.CLAUDE_CONFIG_DIR);
  const configDir = process.env.CLAUDE_CONFIG_DIR ?? path.join(realHome, ".claude");
  const credsFile = path.join(configDir, ".credentials.json");
  const configJson = customConfigDir
    ? [path.join(process.env.CLAUDE_CONFIG_DIR, ".claude.json"), path.join(realHome, ".claude.json")].find((p) => fs.existsSync(p))
    : path.join(realHome, ".claude.json");
  const hasCreds = fs.existsSync(credsFile);
  const hasConfig = Boolean(configJson && fs.existsSync(configJson));
  // On macOS Claude Code keeps OAuth tokens in Keychain alongside .claude.json; Linux uses .credentials.json.
  // Custom CLAUDE_CONFIG_DIR keys its macOS Keychain entry to that directory, which breaks once sanitizedEnv strips CLAUDE_CONFIG_DIR.
  if (!hasCreds && !(process.platform === "darwin" && !customConfigDir && hasConfig)) {
    if (process.platform === "darwin" && customConfigDir && hasConfig) {
      console.warn(
        "warning: macOS Keychain logins under a custom CLAUDE_CONFIG_DIR are not supported with an isolated HOME; set CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY",
      );
    }
    return false;
  }
  const destDir = path.join(state.home, ".claude");
  await fsp.mkdir(destDir, { recursive: true, mode: 0o700 });
  if (hasCreds) {
    const dest = path.join(destDir, ".credentials.json");
    state.credentialCopies.push(dest);
    await fsp.copyFile(credsFile, dest);
    await fsp.chmod(dest, 0o600);
  }
  if (hasConfig) {
    await writeMinimalClaudeConfig(configJson, path.join(state.home, ".claude.json"));
  }
  return true;
}

async function setup() {
  const opts = state.opts;
  state.tmp = await fsp.mkdtemp(path.join(os.tmpdir(), TMP_PREFIX));
  state.paseoHome = path.join(state.tmp, "paseo");
  state.home = path.join(state.tmp, "home");
  state.outDir = path.join(state.tmp, "out");
  state.daemonPassword = randomBytes(24).toString("base64url");
  // A per-run daemon password so other local users on a shared host can't connect to 127.0.0.1. The daemon
  // reads its hash from config.json (below); the env var is only the CLI's client credential.
  state.env = {
    ...sanitizedEnv(state.home, { inheritAnthropicEnv: opts.inheritAnthropicEnv }),
    PASEO_PASSWORD: state.daemonPassword,
  };
  const commandsDir = path.join(state.home, ".config", "paseo-commands");
  await fsp.mkdir(commandsDir, { recursive: true });
  await fsp.mkdir(state.paseoHome, { recursive: true });
  await fsp.mkdir(state.outDir, { recursive: true });

  await fsp.writeFile(
    path.join(state.paseoHome, "config.json"),
    JSON.stringify(
      {
        version: 1,
        daemon: {
          listen: "127.0.0.1:0",
          relay: { enabled: false },
          auth: { password: state.hashDaemonPassword(state.daemonPassword) },
        },
        pluginsEnabled: true,
        features: { webUi: { enabled: true } },
        agents: { skills: { selection: { mode: "custom", skills: [] } } },
      },
      null,
      2,
    ) + "\n",
  );
  await fsp.writeFile(path.join(commandsDir, "review-change.md"), REVIEW_CHANGE_MD);

  state.step = "demo-repo";
  const demoApp = path.join(state.tmp, "demo-app");
  await fsp.mkdir(demoApp);
  for (const [name, content] of Object.entries(DEMO_FILES)) await fsp.writeFile(path.join(demoApp, name), content);
  const gitEnv = {
    ...Object.fromEntries(
      Object.entries(state.env).filter(([key]) => !key.startsWith("GIT_") && key !== "PASEO_PASSWORD"),
    ),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_DATE: "2026-01-01T12:00:00Z",
    GIT_COMMITTER_DATE: "2026-01-01T12:00:00Z",
  };
  const git = (...args) =>
    run("git", ["-c", "commit.gpgsign=false", "-c", "user.name=demo", "-c", "user.email=demo@example.com", ...args], { env: gitEnv, cwd: demoApp });
  await git("init", "-q", "-b", "main");
  await git("add", ".");
  await git("commit", "-q", "-m", "Initial commit");
  state.demoApp = fs.realpathSync(demoApp);

  state.step = "credentials";
  let wantAgent = opts.selected.includes("autocomplete");
  if (wantAgent && !(await copyCredentials({ inheritAnthropicEnv: opts.inheritAnthropicEnv }))) {
    opts.selected = opts.selected.filter((name) => name !== "autocomplete");
    if (opts.selected.length === 0) {
      throw new Error("autocomplete requires CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY, or a local Claude Code login.");
    }
    console.warn("warning: no CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY, or local Claude Code login found; behaving as --skip-agent");
    wantAgent = false;
  }

  state.step = "daemon-start";
  console.log("Starting throwaway daemon");
  state.daemonStarted = true;
  state.daemonStarting = true;
  try {
    await paseo(["start", "--timeout", "30", "--json"], { timeoutMs: 60_000 });
  } finally {
    state.daemonStarting = false;
  }
  const status = await paseoJson(["daemon", "status"]);
  const port = Number(/:(\d+)$/.exec(status.listen ?? "")?.[1]);
  if (!/^127\.0\.0\.1:\d+$/.test(status.listen ?? "") || !port) throw new Error(`Unexpected daemon listen address: ${status.listen}`);
  if (port === 6767) throw new Error("Throwaway daemon bound to 6767; refusing to continue");
  if (!status.serverId || !status.hostname) throw new Error("daemon status is missing serverId/hostname");
  state.serverId = status.serverId;
  state.hostname = status.hostname;
  state.port = port;
  state.baseUrl = `http://${status.listen}`;

  // Fail closed: the CLI calls above succeed either way, so prove the listener enforces the password
  // before installing the plugin or copying an agent onto it.
  state.step = "daemon-auth";
  const statusUrl = `${state.baseUrl}/api/status`;
  const anonymous = await fetch(statusUrl, { signal: AbortSignal.timeout(10_000) });
  if (anonymous.status !== 401) {
    throw new Error(`Throwaway daemon accepted an unauthenticated request (HTTP ${anonymous.status}); refusing to continue`);
  }
  const authed = await fetch(statusUrl, {
    headers: { authorization: `Bearer ${state.daemonPassword}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!authed.ok) throw new Error(`Throwaway daemon rejected its password (HTTP ${authed.status})`);

  state.step = "plugin-install";
  console.log("Installing plugin from working tree");
  await paseo(["plugin", "install", REPO_ROOT], { timeoutMs: 180_000 });
  const plugin = await waitFor(
    async () => {
      const list = await paseoJson(["plugin", "ls"]);
      const entries = Array.isArray(list) ? list : (list.plugins ?? []);
      const entry = entries.find((p) => p.id === PLUGIN_ID);
      if (entry?.status === "failed") return entry;
      return entry?.status === "running" ? entry : null;
    },
    { timeoutMs: 60_000, intervalMs: 500 },
  );
  if (!plugin || plugin.status !== "running") {
    let logs = "";
    try {
      logs = (await paseo(["plugin", "logs", PLUGIN_ID])).stdout;
    } catch (error) {
      logs = error.message;
    }
    throw new Error(`Plugin ${PLUGIN_ID} is ${plugin?.status ?? "not running"}. Logs:\n${logs}`);
  }

  state.step = "workspace";
  const project = await paseoJson(["project", "create", state.demoApp]);
  const { projectId } = project;
  const workspace = await paseoJson(["workspace", "create", "--isolation", "local", "--path", state.demoApp, "--project", projectId, "--title", "main"]);
  const { workspaceId } = workspace;
  if (!projectId || !workspaceId) throw new Error("project/workspace create returned no id");

  if (wantAgent) {
    state.step = "agent";
    console.log(`Bootstrapping a ${opts.provider} agent (one short turn)`);
    const turn = await paseoJson(
      [
        "run",
        "--workspace", workspaceId,
        "--provider", opts.provider,
        "--thinking", "medium",
        "--mode", "default",
        "--title", "Demo",
        "--wait-timeout", "2m",
        "Reply with one word: ready. Do not use tools.",
      ],
      { timeoutMs: 180_000 },
    );
    // `paseo run` exits 0 on a failed, timed-out, or permission-blocked turn and reports it only in `status`.
    if (turn?.status !== "completed") {
      throw new Error(`${opts.provider} bootstrap turn ended with status ${JSON.stringify(turn?.status)}; check the provider login`);
    }
  }
}

// ---------------------------------------------------------------------------
// Browser helpers

async function waitVisible(locator, label, timeout = 15_000) {
  try {
    await locator.first().waitFor({ state: "visible", timeout });
  } catch {
    throw new Error(`[${state.step}] timed out waiting for ${label}`);
  }
  return locator.first();
}

async function waitHidden(locator, label, timeout = 15_000) {
  try {
    await locator.first().waitFor({ state: "hidden", timeout });
  } catch {
    throw new Error(`[${state.step}] ${label} did not disappear`);
  }
}

/** Replaces the daemon host name in rendered text nodes. */
async function redactHost(page) {
  if (state.hostname === REDACTED_HOST) return;
  await page.evaluate(
    ({ hostname, replacement }) => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const hits = [];
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (node.nodeValue && node.nodeValue.includes(hostname)) hits.push(node);
      }
      for (const node of hits) {
        node.nodeValue = node.nodeValue.split(hostname).join(replacement);
      }
    },
    { hostname: state.hostname, replacement: REDACTED_HOST },
  );
}

async function assertNoPersonalText(page, clip) {
  // `exempt` lists seeded fixture labels to ignore for that check only (as whole tokens), so a username
  // like "demo" or "main" doesn't trip on them. Paths, hostname, and password still see the full text.
  const forbidden = [
    { kind: "hostname", value: REDACTED_HOST.includes(state.hostname) ? null : state.hostname },
    { kind: "username", value: os.userInfo().username, exempt: FIXTURE_LABELS },
    { kind: "home directory", value: os.homedir() },
    { kind: "daemon password", value: state.daemonPassword },
  ].filter(({ value }) => value && value.length >= 3);
  const found = await page.evaluate(
    ({ clip, forbidden }) => {
      const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const strip = (text, labels) =>
        labels.reduce((t, label) => t.replace(new RegExp(`(?<![\\w-])${escape(label)}(?![\\w-])`, "g"), " "), text);
      const hits = [];
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const texts = [];
      for (let node = walker.nextNode(); node; node = walker.nextNode()) texts.push([node, node.nodeValue ?? ""]);
      for (const field of document.querySelectorAll("input, textarea")) texts.push([field, field.value ?? ""]);
      for (const [node, text] of texts) {
        const match = forbidden.find(({ value, exempt }) => (exempt ? strip(text, exempt) : text).includes(value));
        if (!match) continue;
        const element = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        if (!element) continue;
        const style = getComputedStyle(element);
        if (style.visibility === "hidden" || style.display === "none" || Number(style.opacity) === 0) continue;
        let rects;
        if (node.nodeType === Node.TEXT_NODE) {
          const range = document.createRange();
          range.selectNodeContents(node);
          rects = range.getClientRects();
        } else {
          rects = [node.getBoundingClientRect()];
        }
        for (const r of rects) {
          if (r.width === 0 || r.height === 0) continue;
          if (r.right > clip.x && r.left < clip.x + clip.width && r.bottom > clip.y && r.top < clip.y + clip.height) {
            // Name the category, never the value: the error ends up in terminal and CI logs.
            hits.push(match.kind);
            break;
          }
        }
      }
      return hits;
    },
    { clip, forbidden },
  );
  if (found.length) throw new Error(`[${state.step}] personal details visible in crop: ${[...new Set(found)].join(", ")}`);
}

async function prepareShot(page) {
  await page.mouse.move(NEUTRAL_MOUSE.x, NEUTRAL_MOUSE.y);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await redactHost(page);
  // Let hover-out transitions and layout settle.
  await page.waitForTimeout(400);
}

/**
 * Screenshots the padded union of `locators`' boxes into the staging dir.
 * `pad` is a number or { top, right, bottom, left } in CSS pixels.
 */
async function shot(page, name, locators, pad = 16) {
  const p = typeof pad === "number" ? { top: pad, right: pad, bottom: pad, left: pad } : pad;
  await locators[0].scrollIntoViewIfNeeded();
  await prepareShot(page);
  const boxes = [];
  for (const locator of locators) {
    const box = await locator.boundingBox();
    if (!box) throw new Error(`[${state.step}] no bounding box for ${locator}`);
    boxes.push(box);
  }
  const x0 = Math.max(0, Math.min(...boxes.map((b) => b.x)) - p.left);
  const y0 = Math.max(0, Math.min(...boxes.map((b) => b.y)) - p.top);
  const x1 = Math.min(VIEWPORT.width, Math.max(...boxes.map((b) => b.x + b.width)) + p.right);
  const y1 = Math.min(VIEWPORT.height, Math.max(...boxes.map((b) => b.y + b.height)) + p.bottom);
  const clip = { x: Math.round(x0), y: Math.round(y0), width: Math.round(x1 - x0), height: Math.round(y1 - y0) };
  if (clip.width < 300 || clip.height < 100) throw new Error(`[${state.step}] crop collapsed to ${clip.width}x${clip.height}`);
  await assertNoPersonalText(page, clip);
  assertNoPageErrors();
  const file = path.join(state.outDir, `${name}.png`);
  await page.screenshot({ path: file, clip, animations: "disabled" });
  console.log(`  captured ${name} (${clip.width}x${clip.height} CSS px)`);
}

const pageErrors = [];
const IGNORED_CONSOLE = [/:6767\b/, /ERR_FAILED/, /WebSocket/i, /Failed to load resource/];

function assertNoPageErrors() {
  if (pageErrors.length) {
    const errors = pageErrors.splice(0);
    throw new Error(`[${state.step}] page errors:\n  ${errors.join("\n  ")}`);
  }
}

async function launchBrowser() {
  state.step = "browser";
  state.browser = await chromium.launch({ handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
  const context = await state.browser.newContext({
    viewport: VIEWPORT,
    deviceScaleFactor: 2,
    colorScheme: "dark",
    reducedMotion: "reduce",
    locale: "en-US",
    timezoneId: "UTC",
  });
  // Never let the web UI fall back to the user's real daemon on 127.0.0.1:6767.
  await context.routeWebSocket(/:6767\b/, (ws) => ws.close());
  await context.route(/:6767\b/, (route) => route.abort());
  const page = await context.newPage();
  state.page = page;
  page.on("pageerror", (error) => pageErrors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const text = message.text();
    if (IGNORED_CONSOLE.some((re) => re.test(text))) return;
    pageErrors.push(`console: ${text}`);
  });
  await page.addLocatorHandler(page.getByRole("button", { name: "Skip setup" }), async (button) => {
    await button.click();
  });
  const trust = page.getByTestId("plugin-execution-approval-allow");
  await page.addLocatorHandler(trust, async (button) => {
    // Only approve our own plugin. The dialog's details can render after the button, so wait for them.
    // Errors thrown from a locator handler crash the process, so record them instead.
    const ours = await page
      .getByText(`Slash Commands (${PLUGIN_ID})`, { exact: true })
      .waitFor({ state: "visible", timeout: 10_000 })
      .then(() => true, () => false);
    if (ours) await button.click();
    else pageErrors.push("unexpected plugin trust prompt (not Slash Commands); not approving it");
  });
  return page;
}

// ---------------------------------------------------------------------------
// Captures

const pluginPath = () => `/settings/hosts/${encodeURIComponent(state.serverId)}/plugins/${PLUGIN_ID}`;

async function connectAuthenticatedHost(page) {
  state.step = "prep-auth";
  await page.goto(`${state.baseUrl}/settings/hosts`);
  const addHost = await waitVisible(SEL.addHostButton(page), "Add host button", 30_000);
  await addHost.click();
  await (await waitVisible(SEL.addHostDirect(page), "Direct connection method")).click();
  const hostInput = await waitVisible(SEL.directHostInput(page), "Direct host input");
  await hostInput.fill("127.0.0.1");
  await (await waitVisible(SEL.directPortInput(page), "Direct port input")).fill(String(state.port));
  await (await waitVisible(SEL.directPasswordInput(page), "Direct password input")).fill(state.daemonPassword);
  await (await waitVisible(SEL.directConnectButton(page), "Connect button")).click();
  await waitHidden(SEL.directPasswordInput(page), "Add host dialog", 20_000);
}

async function sharedPrep(page) {
  await connectAuthenticatedHost(page);

  state.step = "prep-theme";
  await page.goto(`${state.baseUrl}/settings/appearance`);
  const dark = await waitVisible(page.getByRole("radio", { name: "Dark" }), "Appearance → Theme → Dark", 30_000);
  if ((await dark.getAttribute("aria-checked")) !== "true") await dark.click();
  await waitFor(async () => (await dark.getAttribute("aria-checked")) === "true", { timeoutMs: 5_000 });

  state.step = "prep-plugin-page";
  await page.goto(`${state.baseUrl}${pluginPath()}`);
  if (!page.url().includes(state.serverId)) throw new Error(`[${state.step}] landed on ${page.url()}, not the throwaway daemon ${state.serverId}`);
  const addExamples = await waitVisible(page.getByRole("button", { name: "Add example commands" }), "Add example commands", 30_000);
  await addExamples.click();
  const rows = page.getByRole("button", { name: /^Edit \// });
  const three = await waitFor(async () => (await rows.count()) === 3, { timeoutMs: 15_000 });
  if (!three) throw new Error(`[${state.step}] expected 3 command rows, found ${await rows.count()}`);
  await waitHidden(page.getByText(/Added \/ponytail-review/), "example-commands toast", 20_000);
  assertNoPageErrors();
}

const captures = {
  async settings(page) {
    const header = await waitVisible(SEL.pluginHeader(page), "plugin header");
    // The whole row, including the duplicate/delete icons the edit button stops short of.
    const lastRow = page.getByTestId("slash-command-row").last();
    // Stop above "Details" (plugin source path).
    await shot(page, "settings", [header, lastRow, SEL.settingsSearch(page)], { top: 20, right: 16, bottom: 12, left: 16 });
  },

  async editor(page) {
    await page.getByRole("button", { name: /^Edit \/review-change(,|$)/ }).click();
    const title = await waitVisible(page.getByText("Edit /review-change", { exact: true }), '"Edit /review-change" title');
    const cancel = await waitVisible(page.getByRole("button", { name: "Cancel", exact: true }), "Cancel button");
    const save = await waitVisible(page.getByRole("button", { name: "Save", exact: true }), "Save button");
    await shot(page, "editor", [title, cancel, save, SEL.editorBody(page)]);
    await cancel.click();
    await waitHidden(page.getByText("Edit /review-change", { exact: true }), "editor");
  },

  async "new-agent-picker"(page) {
    await page.goto(state.baseUrl);
    const composer = await openNewWorkspaceComposer(page);
    await composer.click();
    await composer.pressSequentially("the last commit");
    await page.getByRole("button", { name: "Commands", exact: true }).click();
    const popup = await waitVisible(SEL.picker(page), "Commands picker");
    await waitVisible(popup.getByText("/review-change"), "/review-change in picker");
    const title = await waitVisible(SEL.newWorkspaceTitle(page), '"New workspace" title');
    await shot(page, "new-agent-picker", [title, popup, SEL.composerBox(page)], { top: 16, right: 16, bottom: 8, left: 16 });
    await page.keyboard.press("Escape");
  },

  async autocomplete(page) {
    await page.goto(state.baseUrl);
    await (await waitVisible(SEL.sidebarWorkspace(page, "main"), 'sidebar workspace "main"', 30_000)).click();
    const composer = await waitVisible(page.getByPlaceholder(/^Message the agent/), "agent composer", 30_000);
    await composer.click();
    await composer.pressSequentially("/review");
    const popup = await waitVisible(SEL.autocomplete(page), "autocomplete popup");
    await waitVisible(popup.getByText("/review-change"), "/review-change option");
    await waitVisible(popup.getByText("/ponytail-review"), "/ponytail-review option");
    await waitVisible(popup.getByText("Skill", { exact: true }), "Skill-tagged option", 30_000);
    await page.mouse.move(NEUTRAL_MOUSE.x, NEUTRAL_MOUSE.y);
    await waitVisible(popup, "autocomplete popup after mouse reset", 2_000);
    await shot(page, "autocomplete", [popup, SEL.composerBox(page)]);
  },
};

async function openNewWorkspaceComposer(page) {
  const row = await waitVisible(page.getByTestId(/^sidebar-project-row-/).filter({ hasText: "demo-app" }), 'sidebar project "demo-app"');
  await row.hover();
  const plus = await waitVisible(row.getByTestId(/^sidebar-project-new-worktree-/), 'sidebar "+" (new workspace) button', 5_000);
  await plus.click();
  const composer = await waitVisible(page.getByPlaceholder(/^Message the agent/), "new-workspace composer");
  await waitVisible(page.getByRole("button", { name: "Commands", exact: true }), "Commands button");
  return composer;
}

/** Locators most likely to drift with Paseo UI changes. */
const SEL = {
  addHostButton: (page) => page.getByRole("button", { name: "Add host", exact: true }),
  addHostDirect: (page) => page.getByTestId("add-host-method-direct"),
  directHostInput: (page) => page.getByTestId("direct-host-input"),
  directPortInput: (page) => page.getByTestId("direct-port-input"),
  directPasswordInput: (page) => page.getByTestId("direct-password-input"),
  directConnectButton: (page) => page.getByRole("button", { name: "Connect", exact: true }),
  pluginHeader: (page) => page.getByText("Slash Commands", { exact: true }),
  settingsSearch: (page) => page.getByPlaceholder("Search", { exact: true }),
  editorBody: (page) => page.getByText("Template", { exact: true }),
  // The sidebar also has a "New workspace" link; the composer heading is the one outside the sidebar.
  newWorkspaceTitle: (page) =>
    page.getByText("New workspace", { exact: true }).filter({ visible: true }).and(page.locator(":not([data-testid^='sidebar'] *)")),
  composerBox: (page) => page.getByTestId("message-input-root").filter({ visible: true }).first(),
  picker: (page) => page.getByTestId("combobox-desktop-container").filter({ visible: true }).first(),
  autocomplete: (page) => page.getByTestId("composer-autocomplete-popover").filter({ visible: true }).first(),
  sidebarWorkspace: (page, name) => page.getByTestId(/^sidebar-workspace-title-/).filter({ hasText: new RegExp(`^${name}$`) }),
};

async function capture() {
  const page = await launchBrowser();
  await sharedPrep(page);
  for (const name of state.opts.selected) {
    state.step = name;
    console.log(`Capturing ${name}`);
    await captures[name](page);
  }
}

// ---------------------------------------------------------------------------
// Publish

async function publish() {
  state.step = "publish";
  for (const name of state.opts.selected) {
    // Stage next to the destination so the rename is atomic (os.tmpdir() may be another filesystem).
    const tmp = path.join(IMAGES_DIR, `.${name}.${process.pid}.${randomBytes(6).toString("hex")}.png.tmp`);
    try {
      await fsp.copyFile(path.join(state.outDir, `${name}.png`), tmp, fs.constants.COPYFILE_EXCL);
      await fsp.rename(tmp, path.join(IMAGES_DIR, `${name}.png`));
    } catch (error) {
      await fsp.unlink(tmp).catch(() => {});
      throw error;
    }
  }
}

// ---------------------------------------------------------------------------

async function saveDebug() {
  if (!state.page || state.page.isClosed()) return;
  let dir;
  try {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), DEBUG_PREFIX));
    const file = path.join(dir, `debug-${state.step}.png`);
    await state.page.screenshot({ path: file, fullPage: true, timeout: 10_000 });
    console.error(`Debug screenshot (unredacted, may show host name and paths): ${file}`);
  } catch (error) {
    console.error(`Could not save debug screenshot: ${error.message}`);
    if (dir) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function main() {
  try {
    state.opts = parseCli(process.argv.slice(2));
  } catch (error) {
    console.error(`${error.message}\n\n${usage()}`);
    process.exit(2);
  }
  try {
    await preflight();
    await setup();
    await capture();
    await publish();
  } catch (error) {
    if (signalled) return; // the signal/crash handler owns cleanup and the exit code
    process.exitCode = error instanceof UsageError ? 2 : 1;
    console.error(`\nScreenshots failed at step "${state.step}": ${error.message}`);
    await saveDebug();
  } finally {
    await cleanup();
  }
}

await main();
