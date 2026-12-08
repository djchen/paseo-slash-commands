import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BrowserContext, Locator, Page } from "@playwright/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AbortedError,
  buildConfig,
  copyClaudeCredentials,
  durationMs,
  isGroupAlive,
  killGroup,
  paseoEnv,
  startThrowawayDaemon,
  waitFor,
  type PaseoInstall,
} from "./paseo-daemon.ts";
import { createPageErrors, installContextGuards, installPageGuards } from "./paseo-ui.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "paseo-harness-test-"): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

afterEach(async () => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("durationMs", () => {
  it("parses ms, s, m, h, decimals, and bare seconds", () => {
    expect(durationMs("500ms")).toBe(500);
    expect(durationMs("30s")).toBe(30_000);
    expect(durationMs("2m")).toBe(120_000);
    expect(durationMs("1.5h")).toBe(5_400_000);
    expect(durationMs(" 45 ")).toBe(45_000);
  });

  it("rejects invalid durations", () => {
    for (const bad of ["", "abc", "-5s", "10d", "s"]) {
      expect(() => durationMs(bad)).toThrow(/Unrecognised duration/);
    }
  });
});

describe("paseoEnv", () => {
  const baseState = {
    home: "/tmp/sandbox/home",
    paseoHome: "/tmp/sandbox/paseo",
    password: "secret-password",
  };

  it("uses an allowlist and isolates HOME, XDG, git, and Paseo credentials", () => {
    vi.stubEnv("LANG", "C.UTF-8");
    vi.stubEnv("TZ", "UTC");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "do-not-leak");
    vi.stubEnv("ANTHROPIC_API_KEY", "do-not-leak");
    vi.stubEnv("PASEO_TOKEN", "do-not-leak");

    const env = paseoEnv(baseState);
    expect(env.HOME).toBe(baseState.home);
    expect(env.XDG_CONFIG_HOME).toBe(path.join(baseState.home, ".config"));
    expect(env.XDG_DATA_HOME).toBe(path.join(baseState.home, ".local", "share"));
    expect(env.XDG_STATE_HOME).toBe(path.join(baseState.home, ".local", "state"));
    expect(env.XDG_CACHE_HOME).toBe(path.join(baseState.home, ".cache"));
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(env.PASEO_HOME).toBe(baseState.paseoHome);
    expect(env.PASEO_PASSWORD).toBe(baseState.password);
    expect(env.PATH?.split(path.delimiter)[0]).toBe(path.dirname(process.execPath));
    expect(env.LANG).toBe("C.UTF-8");
    expect(env.TZ).toBe("UTC");
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.PASEO_TOKEN).toBeUndefined();
  });

  it("forwards opted-in passEnv and applies extraEnv including PASEO_NODE_ENV", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-test");
    const env = paseoEnv(baseState, {
      passEnv: ["ANTHROPIC_API_KEY", "MISSING_VAR"],
      extraEnv: { PASEO_NODE_ENV: "development", CUSTOM_FLAG: "1" },
    });
    expect(env.ANTHROPIC_API_KEY).toBe("sk-test");
    expect("MISSING_VAR" in env).toBe(false);
    expect(env.PASEO_NODE_ENV).toBe("development");
    expect(env.CUSTOM_FLAG).toBe("1");
  });

  it("rejects forbidden sandbox keys in passEnv and extraEnv", () => {
    const forbidden = ["HOME", "PATH", "PORT", "PASEO_HOME", "PASEO_PASSWORD", "PASEO_PORT", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL"];
    for (const key of forbidden) {
      expect(() => paseoEnv(baseState, { passEnv: [key] })).toThrow(`passEnv may not set ${key}`);
      expect(() => paseoEnv(baseState, { extraEnv: { [key]: "x" } })).toThrow(`extraEnv may not set ${key}`);
    }
  });
});

describe("buildConfig", () => {
  it("enforces fixed invariants and deep-merges allowed extra settings", () => {
    const cfg = buildConfig(
      {
        daemon: { logLevel: "debug" },
        agents: { providers: { mock: { options: { mockAssistantResponse: "ok" } } } },
      },
      "$2b$hash",
    );
    expect(cfg).toEqual({
      version: 1,
      daemon: {
        logLevel: "debug",
        listen: "127.0.0.1:0",
        relay: { enabled: false },
        auth: { password: "$2b$hash" },
      },
      pluginsEnabled: true,
      features: { webUi: { enabled: true } },
      agents: {
        providers: { mock: { options: { mockAssistantResponse: "ok" } } },
        skills: { selection: { mode: "custom", skills: [] } },
      },
    });
  });

  it("rejects overrides of any fixed invariant path", () => {
    const badConfigs: Array<[Record<string, unknown>, string]> = [
      [{ version: 2 }, "version"],
      [{ daemon: { listen: "127.0.0.1:6767" } }, "daemon.listen"],
      [{ daemon: { relay: { enabled: true } } }, "daemon.relay"],
      [{ daemon: { auth: null } }, "daemon.auth"],
      [{ pluginsEnabled: false }, "pluginsEnabled"],
      [{ features: { webUi: { enabled: false } } }, "features.webUi"],
      [{ agents: { skills: {} } }, "agents.skills"],
    ];
    for (const [extra, expectedPath] of badConfigs) {
      expect(() => buildConfig(extra, "$2b$hash")).toThrow(`config may not set ${expectedPath}`);
    }
  });
});

describe("copyClaudeCredentials", () => {
  function clearClaudeEnv(realHome: string): void {
    vi.stubEnv("HOME", realHome);
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "");
    vi.stubEnv("CLAUDE_CONFIG_DIR", "");
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    delete process.env.CLAUDE_CONFIG_DIR;
  }

  it("short-circuits without copying when env credentials are present", async () => {
    const root = await makeTempDir();
    const realHome = path.join(root, "real");
    const sandboxHome = path.join(root, "sandbox");
    await fsp.mkdir(realHome, { recursive: true });
    await fsp.mkdir(sandboxHome, { recursive: true });
    clearClaudeEnv(realHome);

    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "tok");
    expect(await copyClaudeCredentials(sandboxHome, { inheritAnthropicEnv: false })).toBe(false);
    expect(await copyClaudeCredentials(sandboxHome, { inheritAnthropicEnv: true })).toBe(true);
    expect(fs.existsSync(path.join(sandboxHome, ".claude.json"))).toBe(false);

    delete process.env.ANTHROPIC_AUTH_TOKEN;
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "oauth");
    expect(await copyClaudeCredentials(sandboxHome, { inheritAnthropicEnv: false })).toBe(true);
  });

  it("copies .credentials.json and filters .claude.json to auth keys only", async () => {
    const root = await makeTempDir();
    const realHome = path.join(root, "real");
    const sandboxHome = path.join(root, "sandbox");
    await fsp.mkdir(path.join(realHome, ".claude"), { recursive: true });
    await fsp.mkdir(sandboxHome, { recursive: true });
    clearClaudeEnv(realHome);

    await fsp.writeFile(path.join(realHome, ".claude", ".credentials.json"), '{"token":"abc"}\n');
    await fsp.writeFile(
      path.join(realHome, ".claude.json"),
      JSON.stringify({
        oauthAccount: { emailAddress: "dev@example.com" },
        hasCompletedOnboarding: true,
        userID: "u-123",
        mcpServers: { secret: { command: "npx" } },
        projects: { "/private/repo": { history: ["secret"] } },
        history: ["secret"],
      }),
    );

    expect(await copyClaudeCredentials(sandboxHome, { inheritAnthropicEnv: false })).toBe(true);

    const credsDest = path.join(sandboxHome, ".claude", ".credentials.json");
    const configDest = path.join(sandboxHome, ".claude.json");
    expect(await fsp.readFile(credsDest, "utf8")).toBe('{"token":"abc"}\n');
    expect((await fsp.stat(credsDest)).mode & 0o777).toBe(0o600);
    expect((await fsp.stat(configDest)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await fsp.readFile(configDest, "utf8"))).toEqual({
      oauthAccount: { emailAddress: "dev@example.com" },
      hasCompletedOnboarding: true,
      userID: "u-123",
    });
  });

  it("respects CLAUDE_CONFIG_DIR when copying credentials", async () => {
    const root = await makeTempDir();
    const realHome = path.join(root, "real");
    const customDir = path.join(root, "custom-claude");
    const sandboxHome = path.join(root, "sandbox");
    await fsp.mkdir(realHome, { recursive: true });
    await fsp.mkdir(customDir, { recursive: true });
    await fsp.mkdir(sandboxHome, { recursive: true });
    clearClaudeEnv(realHome);
    vi.stubEnv("CLAUDE_CONFIG_DIR", customDir);

    await fsp.writeFile(path.join(customDir, ".credentials.json"), '{"from":"custom"}\n');
    await fsp.writeFile(path.join(customDir, ".claude.json"), JSON.stringify({ userID: "custom", mcpServers: {} }));

    expect(await copyClaudeCredentials(sandboxHome, { inheritAnthropicEnv: false })).toBe(true);
    expect(JSON.parse(await fsp.readFile(path.join(sandboxHome, ".claude.json"), "utf8"))).toEqual({ userID: "custom" });
  });

  it("falls back to ~/.claude/.credentials.json when CLAUDE_CONFIG_DIR is empty", async () => {
    const root = await makeTempDir();
    const realHome = path.join(root, "real");
    const sandboxHome = path.join(root, "sandbox");
    await fsp.mkdir(path.join(realHome, ".claude"), { recursive: true });
    await fsp.mkdir(sandboxHome, { recursive: true });
    clearClaudeEnv(realHome);
    vi.stubEnv("CLAUDE_CONFIG_DIR", "");

    await fsp.writeFile(path.join(realHome, ".claude", ".credentials.json"), '{"from":"default"}\n');
    await fsp.writeFile(path.join(realHome, ".claude.json"), JSON.stringify({ userID: "u-default", mcpServers: {} }));

    expect(await copyClaudeCredentials(sandboxHome, { inheritAnthropicEnv: false })).toBe(true);
    expect(await fsp.readFile(path.join(sandboxHome, ".claude", ".credentials.json"), "utf8")).toBe('{"from":"default"}\n');
    expect(JSON.parse(await fsp.readFile(path.join(sandboxHome, ".claude.json"), "utf8"))).toEqual({ userID: "u-default" });
  });
});

describe("installContextGuards", () => {
  it("allows only 127.0.0.1/localhost on the daemon port and aborts everything else", async () => {
    let httpMatcher: ((url: URL) => boolean) | undefined;
    let httpHandler: ((route: { abort: () => void }) => void) | undefined;
    let wsMatcher: ((url: URL) => boolean) | undefined;
    let wsHandler: ((ws: { close: () => void }) => void) | undefined;

    const fakeContext = {
      async route(matcher: (url: URL) => boolean, handler: (route: { abort: () => void }) => void) {
        httpMatcher = matcher;
        httpHandler = handler;
      },
      async routeWebSocket(matcher: (url: URL) => boolean, handler: (ws: { close: () => void }) => void) {
        wsMatcher = matcher;
        wsHandler = handler;
      },
    } as unknown as BrowserContext;

    await installContextGuards(fakeContext, { port: 43210 });
    expect(httpMatcher).toBeTypeOf("function");
    expect(wsMatcher).toBeTypeOf("function");

    const allowed = [
      "http://127.0.0.1:43210/api/status",
      "http://localhost:43210/settings",
      "ws://127.0.0.1:43210/ws",
      "ws://localhost:43210/ws",
      "data:image/png;base64,AAAA",
      "blob:http://127.0.0.1:43210/123",
      "about:blank",
    ];
    for (const url of allowed) {
      expect(httpMatcher!(new URL(url)), url).toBe(false);
      expect(wsMatcher!(new URL(url)), url).toBe(false);
    }

    const blocked = [
      "http://127.0.0.1:6767/api/status",
      "http://localhost:6767/api/status",
      "ws://127.0.0.1:6767/ws",
      "http://127.0.0.1:43211/",
      "http://127.0.0.1/",
      "https://example.com:43210/",
      "wss://example.com/ws",
    ];
    for (const url of blocked) {
      expect(httpMatcher!(new URL(url)), url).toBe(true);
      expect(wsMatcher!(new URL(url)), url).toBe(true);
    }

    const abort = vi.fn();
    httpHandler!({ abort });
    expect(abort).toHaveBeenCalledOnce();

    const close = vi.fn();
    wsHandler!({ close });
    expect(close).toHaveBeenCalledOnce();
  });
});

describe("installPageGuards", () => {
  interface FakeLocator {
    key: string;
    waitFor?: (opts?: { state?: string; timeout?: number }) => Promise<void>;
  }

  function createFakePage(opts: { trustDetailsVisible?: boolean; failAddLocatorHandlerAt?: number } = {}) {
    const handlers = new Map<string, Array<(locator: Locator) => Promise<void>>>();
    const listeners = new Map<string, Array<(arg: unknown) => void>>();
    let addCalls = 0;

    const page = {
      getByRole(role: string, options?: { name?: string | RegExp }): FakeLocator {
        return { key: `role:${role}:${String(options?.name ?? "")}` };
      },
      getByTestId(testId: string | RegExp): FakeLocator {
        return { key: `testid:${String(testId)}` };
      },
      getByText(text: string | RegExp): FakeLocator {
        return {
          key: `text:${String(text)}`,
          async waitFor() {
            if (text === "Slash Commands (slash-commands)" && opts.trustDetailsVisible) return;
            throw new Error(`timeout waiting for ${String(text)}`);
          },
        };
      },
      async addLocatorHandler(locator: FakeLocator, handler: (button: Locator) => Promise<void>) {
        addCalls += 1;
        if (opts.failAddLocatorHandlerAt === addCalls) {
          throw new Error(`addLocatorHandler failed at call ${addCalls}`);
        }
        const list = handlers.get(locator.key) ?? [];
        list.push(handler);
        handlers.set(locator.key, list);
      },
      on(event: string, listener: (arg: unknown) => void) {
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
        return page;
      },
    } as unknown as Page;

    return {
      page,
      handlers,
      listeners,
      emit(event: string, arg: unknown) {
        for (const fn of listeners.get(event) ?? []) fn(arg);
      },
      async triggerHandler(key: string, button: { click: () => Promise<void> }) {
        const list = handlers.get(key) ?? [];
        expect(list.length).toBeGreaterThan(0);
        for (const handler of list) await handler(button as unknown as Locator);
      },
    };
  }

  it("approves the trust prompt when Slash Commands (slash-commands) is visible", async () => {
    const fake = createFakePage({ trustDetailsVisible: true });
    const errors = createPageErrors();
    await installPageGuards(fake.page, errors);

    const allowButton = { click: vi.fn(async () => {}) };
    await fake.triggerHandler("testid:plugin-execution-approval-allow", allowButton);

    expect(allowButton.click).toHaveBeenCalledOnce();
    expect(errors.fatal).toEqual([]);
  });

  it("refuses an unexpected plugin trust prompt and records a fatal error", async () => {
    const fake = createFakePage({ trustDetailsVisible: false });
    const errors = createPageErrors();
    await installPageGuards(fake.page, errors);

    const allowButton = { click: vi.fn(async () => {}) };
    await fake.triggerHandler("testid:plugin-execution-approval-allow", allowButton);

    expect(allowButton.click).not.toHaveBeenCalled();
    expect(errors.fatal).toEqual(["unexpected plugin trust prompt (not Slash Commands); not approving it"]);
  });

  it("records pageerror and real console errors while ignoring IGNORED_CONSOLE", async () => {
    const fake = createFakePage();
    const errors = createPageErrors();
    await installPageGuards(fake.page, errors);

    fake.emit("pageerror", new Error("boom"));
    fake.emit("console", { type: () => "warning", text: () => "ignored warning" });
    fake.emit("console", { type: () => "error", text: () => "connect http://127.0.0.1:6767/api failed" });
    fake.emit("console", { type: () => "error", text: () => "net::ERR_FAILED" });
    fake.emit("console", { type: () => "error", text: () => "WebSocket connection closed" });
    fake.emit("console", { type: () => "error", text: () => "Failed to load resource: 404" });
    fake.emit("console", { type: () => "error", text: () => "Unhandled plugin render error" });

    expect(errors.fatal).toEqual(["pageerror: boom"]);
    expect(errors.console).toEqual(["Unhandled plugin render error"]);
  });

  it("is idempotent for the same PageErrors, throws for a different one, and rolls back on failure", async () => {
    const fake = createFakePage();
    const errors = createPageErrors();

    await installPageGuards(fake.page, errors);
    await installPageGuards(fake.page, errors);
    expect(fake.handlers.get("testid:plugin-execution-approval-allow")?.length).toBe(1);
    expect(fake.listeners.get("pageerror")?.length).toBe(1);
    expect(fake.listeners.get("console")?.length).toBe(1);

    await expect(installPageGuards(fake.page, createPageErrors())).rejects.toThrow(
      "installPageGuards already installed on this page with a different PageErrors",
    );

    const failing = createFakePage({ failAddLocatorHandlerAt: 2 });
    const retryErrors = createPageErrors();
    await expect(installPageGuards(failing.page, retryErrors)).rejects.toThrow("addLocatorHandler failed at call 2");
    expect(failing.listeners.get("pageerror")).toBeUndefined();
    expect(failing.listeners.get("console")).toBeUndefined();

    // Retry succeeds cleanly once registration stops failing.
    await installPageGuards(failing.page, retryErrors);
    expect(failing.listeners.get("pageerror")?.length).toBe(1);
    expect(failing.listeners.get("console")?.length).toBe(1);
  });
});

describe("waitFor", () => {
  it("rejects immediately when signal is already aborted or aborts mid-sleep", async () => {
    const already = new AbortController();
    already.abort();
    await expect(waitFor(async () => false, { timeoutMs: 1_000, signal: already.signal })).rejects.toBeInstanceOf(AbortedError);

    const mid = new AbortController();
    setTimeout(() => mid.abort(), 20);
    await expect(waitFor(async () => false, { timeoutMs: 5_000, intervalMs: 2_000, signal: mid.signal })).rejects.toBeInstanceOf(
      AbortedError,
    );
  });
});

describe("killGroup / isGroupAlive", () => {
  it("never signals an invalid or special process group", () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      for (const pgid of [0, 1, -1, -5, 1.5, Number.NaN, undefined]) {
        killGroup(pgid, "SIGTERM");
        expect(isGroupAlive(pgid)).toBe(false);
      }
      expect(kill).not.toHaveBeenCalled();

      killGroup(4242, "SIGTERM");
      expect(kill).toHaveBeenLastCalledWith(-4242, "SIGTERM");
      expect(isGroupAlive(4242)).toBe(true);
      expect(kill).toHaveBeenLastCalledWith(-4242, 0);
    } finally {
      kill.mockRestore();
    }
  });

  it("ignores ESRCH and reports an empty group as not alive", () => {
    const esrch = Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw esrch;
    });
    try {
      expect(() => killGroup(4242, "SIGKILL")).not.toThrow();
      expect(isGroupAlive(4242)).toBe(false);
    } finally {
      kill.mockRestore();
    }
  });
});

describe("startThrowawayDaemon lifecycle", () => {
  /** Fake `paseo` CLI. The script sees `args`, `paseoHome`, `fs`, `path`, and `spawn`. */
  async function writeFakePaseo(dir: string, script: string): Promise<PaseoInstall> {
    const bin = path.join(dir, "fake-paseo.mjs");
    const prelude = `#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const homeIdx = args.indexOf("--home");
const paseoHome = homeIdx >= 0 ? args[homeIdx + 1] : process.env.PASEO_HOME;
`;
    await fsp.writeFile(bin, prelude + script, { mode: 0o755 });
    return { bin, version: "0.0.0-test", hashDaemonPassword: (pw) => `fake-hash:${pw}` };
  }

  /**
   * A fake detached worker: writes its pid to `<PASEO_HOME>/worker.pid` (and `pidFile`, if given), then
   * lingers for `lingerMs` after its supervisor is gone, like the real worker's heartbeat fallback. The
   * supervisor is its parent, or FAKE_SUPERVISOR_PID when spawned through an intermediate process.
   */
  function fakeWorker(opts: { lingerMs: number; pidFile?: string }): string {
    return `
const fs = require("node:fs");
const path = require("node:path");
const parent = Number(process.env.FAKE_SUPERVISOR_PID) || process.ppid;
fs.writeFileSync(path.join(process.env.PASEO_HOME, "worker.pid"), String(process.pid));
${opts.pidFile ? `fs.writeFileSync(${JSON.stringify(opts.pidFile)}, String(process.pid));` : ""}
const poll = setInterval(() => {
  try {
    process.kill(parent, 0);
  } catch {
    clearInterval(poll);
    setTimeout(() => process.exit(0), ${opts.lingerMs});
  }
}, 50);
process.on("SIGTERM", () => {});
setTimeout(() => process.exit(0), 30000);
`;
  }

  function spawnWorker(workerSrc: string, orphan: boolean): string {
    const direct = `spawn(process.execPath, ["-e", ${JSON.stringify(workerSrc)}], { detached: true, stdio: "ignore" }).unref();`;
    if (!orphan) return direct;
    const intermediate = `const { spawn } = require("node:child_process"); ${direct}`;
    return `spawn(process.execPath, ["-e", ${JSON.stringify(intermediate)}], {
  stdio: "ignore",
  env: { ...process.env, FAKE_SUPERVISOR_PID: String(process.pid) },
});`;
  }

  /**
   * A fake supervisor (`node -e`) that serves /api/status and writes paseo.pid with `listen` once bound,
   * like the real one. With `checkAuth`, /api/status requires the password whose fake hash is in
   * config.json, and fails closed if the daemon can see PASEO_PASSWORD; otherwise it wrongly accepts anyone.
   * With `workerSrc`, it first spawns a detached worker (its own process group), like the real supervisor;
   * with `orphanWorker`, through a short-lived intermediate, so `ps` can't trace the worker to the group.
   */
  function fakeSupervisor(opts: { checkAuth: boolean; workerSrc?: string; orphanWorker?: boolean }): string {
    return `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const pidFile = path.join(process.env.PASEO_HOME, "paseo.pid");
${opts.workerSrc ? spawnWorker(opts.workerSrc, opts.orphanWorker ?? false) : ""}
const config = JSON.parse(fs.readFileSync(path.join(process.env.PASEO_HOME, "config.json"), "utf8"));
const hash = config.daemon.auth.password;
const server = http.createServer((req, res) => {
  const ok =
    !${opts.checkAuth} ||
    (process.env.PASEO_PASSWORD === undefined && "fake-hash:" + (req.headers.authorization ?? "").replace(/^Bearer /, "") === hash);
  res.writeHead(ok ? 200 : 401);
  res.end(ok ? "{}" : "unauthorized");
});
server.listen(0, "127.0.0.1", () => {
  const { port } = server.address();
  fs.writeFileSync(pidFile, JSON.stringify({ pid: process.pid, listen: "127.0.0.1:" + port }));
});
process.on("SIGTERM", () => {
  fs.rmSync(pidFile, { force: true });
  process.exit(0);
});
setTimeout(() => process.exit(0), 30000);
`;
  }

  /**
   * Like `paseo daemon run`: a non-detached supervisor child (so it shares the wrapper's process group),
   * SIGTERM forwarded to it, and the wrapper exits with the supervisor's code. `daemon status` reports the
   * supervisor as `pid` and the worker (if any) as `workerPid`, like the real CLI.
   */
  function fakeDaemonRun(supervisorSrc: string, opts: { wrapperPidFile?: string } = {}): string {
    return `
if (args[0] === "daemon" && args[1] === "run") {
  ${opts.wrapperPidFile ? `fs.writeFileSync(${JSON.stringify(opts.wrapperPidFile)}, String(process.pid));` : ""}
  const child = spawn(process.execPath, ["-e", ${JSON.stringify(supervisorSrc)}], {
    stdio: "ignore",
    env: { ...process.env, PASEO_HOME: paseoHome },
  });
  process.on("SIGTERM", () => child.kill("SIGTERM"));
  child.once("exit", (code) => process.exit(code ?? 1));
} else if (args[0] === "daemon" && args[1] === "status") {
  const info = JSON.parse(fs.readFileSync(path.join(paseoHome, "paseo.pid"), "utf8"));
  const workerFile = path.join(paseoHome, "worker.pid");
  const workerPid = fs.existsSync(workerFile) ? Number(fs.readFileSync(workerFile, "utf8")) : null;
  console.log(JSON.stringify({ listen: info.listen, serverId: "srv-test", hostname: "test-host", pid: info.pid, workerPid }));
  process.exit(0);
}
`;
  }

  /** `paseo daemon stop`: SIGTERM the paseo.pid process (if any) and release the lock; idempotent. */
  const FAKE_DAEMON_STOP = `
function fakeDaemonStop() {
  const pidFile = path.join(paseoHome, "paseo.pid");
  try {
    const { pid } = JSON.parse(fs.readFileSync(pidFile, "utf8"));
    process.kill(pid, "SIGTERM");
  } catch {}
  fs.rmSync(pidFile, { force: true });
}
`;

  async function tmpEntries(prefix: string): Promise<string[]> {
    return (await fsp.readdir(os.tmpdir())).filter((name) => name.startsWith(prefix));
  }

  function uniquePrefix(name: string): string {
    return `paseo-harness-${name}-${process.pid}-${Date.now()}-`;
  }

  it("does not leak a temp dir when passEnv or extraEnv is invalid", async () => {
    const prefix = uniquePrefix("leak");
    const paseo: PaseoInstall = { bin: "/nonexistent", version: "0.0.0", hashDaemonPassword: (pw) => pw };

    await expect(
      startThrowawayDaemon({
        paseo,
        tmpPrefix: prefix,
        signal: new AbortController().signal,
        extraEnv: { PASEO_HOME: "/tmp/nope" },
      }),
    ).rejects.toThrow("extraEnv may not set PASEO_HOME");

    await expect(
      startThrowawayDaemon({
        paseo,
        tmpPrefix: prefix,
        signal: new AbortController().signal,
        passEnv: ["HOME"],
      }),
    ).rejects.toThrow("passEnv may not set HOME");

    expect(await tmpEntries(prefix)).toEqual([]);
  });

  it(
    "stops the wrapper and supervisor when aborted before paseo.pid exists",
    async () => {
      const work = await makeTempDir();
      const wrapperPidFile = path.join(work, "wrapper.pid");
      const childPidFile = path.join(work, "child.pid");
      const sentinel = path.join(work, "supervisor-survived");
      const prefix = uniquePrefix("prepid");

      // No SIGTERM handler: dies on the group SIGTERM. Survivors would write the sentinel, then paseo.pid,
      // after more than 3.5 s (longer than the old 2 s late-pid window).
      const supervisor = `
const fs = require("node:fs");
const path = require("node:path");
setTimeout(() => {
  fs.writeFileSync(${JSON.stringify(sentinel)}, "1");
  fs.writeFileSync(path.join(process.env.PASEO_HOME, "paseo.pid"), JSON.stringify({ pid: process.pid }));
}, 4000);
setTimeout(() => {}, 30000);
`;
      const paseo = await writeFakePaseo(
        work,
        `${FAKE_DAEMON_STOP}
if (args[0] === "daemon" && args[1] === "run") {
  fs.writeFileSync(${JSON.stringify(wrapperPidFile)}, String(process.pid));
  const child = spawn(process.execPath, ["-e", ${JSON.stringify(supervisor)}], {
    stdio: "ignore",
    env: { ...process.env, PASEO_HOME: paseoHome },
  });
  fs.writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));
  // Deliberately does not forward SIGTERM: only a process-group signal reaches the supervisor.
  process.on("SIGTERM", () => {});
  child.once("exit", (code) => process.exit(code ?? 1));
} else if (args[0] === "daemon" && args[1] === "stop") {
  fakeDaemonStop();
  process.exit(0);
}
`,
      );

      const controller = new AbortController();
      const startPromise = startThrowawayDaemon({ paseo, tmpPrefix: prefix, signal: controller.signal });
      const spawned = await waitFor(async () => fs.existsSync(wrapperPidFile) && fs.existsSync(childPidFile), {
        timeoutMs: 5_000,
        intervalMs: 25,
      });
      expect(spawned).toBe(true);
      controller.abort();

      await expect(startPromise).rejects.toBeInstanceOf(AbortedError);
      const wrapperPid = Number(await fsp.readFile(wrapperPidFile, "utf8"));
      const childPid = Number(await fsp.readFile(childPidFile, "utf8"));
      expect(isAlive(wrapperPid)).toBe(false);
      expect(isAlive(childPid)).toBe(false);
      expect(await tmpEntries(prefix)).toEqual([]);
      // Give a surviving supervisor time to show itself.
      await new Promise((resolve) => setTimeout(resolve, 4_500));
      expect(fs.existsSync(sentinel)).toBe(false);
    },
    15_000,
  );

  it(
    "fails fast with the exit code and daemon.log tail when the daemon exits before ready",
    async () => {
      const work = await makeTempDir();
      const prefix = uniquePrefix("early-exit");
      const paseo = await writeFakePaseo(
        work,
        `${FAKE_DAEMON_STOP}
if (args[0] === "daemon" && args[1] === "run") {
  fs.appendFileSync(path.join(paseoHome, "daemon.log"), "fatal: invalid config for test\\n");
  process.exit(1);
} else if (args[0] === "daemon" && args[1] === "stop") {
  fakeDaemonStop();
  process.exit(0);
}
`,
      );

      const started = Date.now();
      await expect(
        startThrowawayDaemon({ paseo, tmpPrefix: prefix, signal: new AbortController().signal }),
      ).rejects.toThrow(/Daemon exited before ready \(code 1\)[\s\S]*fatal: invalid config for test/);
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(await tmpEntries(prefix)).toEqual([]);
    },
    15_000,
  );

  it(
    "reports and collects wrapper output when the CLI fails before daemon.log exists",
    async () => {
      const work = await makeTempDir();
      const logDir = path.join(work, "collected-logs");
      const prefix = uniquePrefix("wrapper-exit");
      const paseo = await writeFakePaseo(
        work,
        `${FAKE_DAEMON_STOP}
if (args[0] === "daemon" && args[1] === "run") {
  console.error("Error: Cannot find module '@getpaseo/server'");
  process.exit(2);
} else if (args[0] === "daemon" && args[1] === "stop") {
  fakeDaemonStop();
  process.exit(0);
}
`,
      );

      await expect(
        startThrowawayDaemon({ paseo, tmpPrefix: prefix, signal: new AbortController().signal, logDir }),
      ).rejects.toThrow(/\(code 2\)[\s\S]*daemon-run\.log[\s\S]*Cannot find module '@getpaseo\/server'/);
      expect(await fsp.readFile(path.join(logDir, "daemon-run.log"), "utf8")).toContain("Cannot find module");
      expect(fs.existsSync(path.join(logDir, "daemon.log"))).toBe(false);
      expect(await tmpEntries(prefix)).toEqual([]);
    },
    15_000,
  );

  it("copies daemon.log without invoking plugin logs when startup fails with logDir", async () => {
    const work = await makeTempDir();
    const logDir = path.join(work, "collected-logs");
    const eventsFile = path.join(work, "events.log");
    const prefix = uniquePrefix("logdir");

    const paseo = await writeFakePaseo(
      work,
      `${FAKE_DAEMON_STOP}
if (args[0] === "daemon" && args[1] === "run") {
  fs.writeFileSync(path.join(paseoHome, "daemon.log"), "daemon startup line\\n");
}
${fakeDaemonRun(fakeSupervisor({ checkAuth: false }))}
else if (args[0] === "plugin" && args[1] === "logs") {
  fs.appendFileSync(${JSON.stringify(eventsFile)}, "plugin:logs\\n");
  console.log("unexpected plugin logs");
  process.exit(0);
} else if (args[0] === "daemon" && args[1] === "stop") {
  fakeDaemonStop();
  process.exit(0);
}
`,
    );

    await expect(
      startThrowawayDaemon({ paseo, tmpPrefix: prefix, signal: new AbortController().signal, logDir }),
    ).rejects.toThrow(/unauthenticated request \(HTTP 200\)/);

    expect(await fsp.readFile(path.join(logDir, "daemon.log"), "utf8")).toBe("daemon startup line\n");
    expect(fs.existsSync(path.join(logDir, "plugin-slash-commands.log"))).toBe(false);
    expect(fs.existsSync(eventsFile)).toBe(false);
    expect(await tmpEntries(prefix)).toEqual([]);
  });

  it("ignores the startup signal in installPlugin and does not kill daemon stop on abort()", async () => {
    const work = await makeTempDir();
    const eventsFile = path.join(work, "events.log");
    const stopEnteredFile = path.join(work, "stop-entered");
    const stopReleaseFile = path.join(work, "stop-release");
    const wrapperPidFile = path.join(work, "wrapper.pid");

    const paseo = await writeFakePaseo(
      work,
      `${FAKE_DAEMON_STOP}
const lsCountFile = path.join(paseoHome, "ls-count");
${fakeDaemonRun(fakeSupervisor({ checkAuth: true }), { wrapperPidFile })}
else if (args[0] === "plugin" && args[1] === "install") {
  process.exit(0);
} else if (args[0] === "plugin" && args[1] === "ls") {
  const n = fs.existsSync(lsCountFile) ? Number(fs.readFileSync(lsCountFile, "utf8")) : 0;
  fs.writeFileSync(lsCountFile, String(n + 1));
  const status = n === 0 ? "starting" : "running";
  console.log(JSON.stringify([{ id: "slash-commands", status }]));
  process.exit(0);
} else if (args[0] === "daemon" && args[1] === "stop") {
  process.on("SIGTERM", () => {
    fs.appendFileSync(${JSON.stringify(eventsFile)}, "stop:killed-by-sigterm\\n");
    process.exit(143);
  });
  fs.writeFileSync(${JSON.stringify(stopEnteredFile)}, "1");
  const deadline = Date.now() + 5000;
  const poll = setInterval(() => {
    if (!fs.existsSync(${JSON.stringify(stopReleaseFile)}) && Date.now() < deadline) return;
    clearInterval(poll);
    fakeDaemonStop();
    fs.appendFileSync(${JSON.stringify(eventsFile)}, "stop:completed\\n");
    process.exit(0);
  }, 15);
}
`,
    );

    const startupController = new AbortController();
    const daemon = await startThrowawayDaemon({
      paseo,
      tmpPrefix: uniquePrefix("lifecycle"),
      signal: startupController.signal,
    });

    try {
      // Aborting the startup signal after startup must not affect installPlugin.
      startupController.abort();
      const installed = await daemon.installPlugin(work, { id: "slash-commands" });
      expect(installed.status).toBe("running");

      const daemonPid = JSON.parse(await fsp.readFile(path.join(daemon.state.paseoHome, "paseo.pid"), "utf8")).pid as number;
      const wrapperPid = Number(await fsp.readFile(wrapperPidFile, "utf8"));
      expect(isAlive(wrapperPid)).toBe(true);
      const stopping = daemon.stop();
      const entered = await waitFor(async () => fs.existsSync(stopEnteredFile), { timeoutMs: 5_000, intervalMs: 15 });
      expect(entered).toBe(true);

      // Calling abort() while daemon stop is running must not kill daemon stop.
      expect(await daemon.abort()).toBe(true);
      await fsp.writeFile(stopReleaseFile, "1");
      expect(await stopping).toBe(true);

      const events = await fsp.readFile(eventsFile, "utf8");
      expect(events).toContain("stop:completed");
      expect(events).not.toContain("stop:killed-by-sigterm");
      expect(isAlive(daemonPid)).toBe(false);
      expect(isAlive(wrapperPid)).toBe(false);
      expect(fs.existsSync(daemon.state.tmp)).toBe(false);
    } finally {
      await fsp.writeFile(stopReleaseFile, "1").catch(() => {});
      await daemon.stop().catch(() => {});
    }
  });

  it("waits for the worker reported as workerPid before removing tmp", async () => {
    const work = await makeTempDir();
    const workerPidFile = path.join(work, "worker.pid");
    const paseo = await writeFakePaseo(
      work,
      `${FAKE_DAEMON_STOP}
${fakeDaemonRun(fakeSupervisor({ checkAuth: true, workerSrc: fakeWorker({ lingerMs: 1_500, pidFile: workerPidFile }), orphanWorker: true }))}
else if (args[0] === "daemon" && args[1] === "stop") {
  fakeDaemonStop();
  process.exit(0);
}
`,
    );

    const daemon = await startThrowawayDaemon({
      paseo,
      tmpPrefix: uniquePrefix("worker"),
      signal: new AbortController().signal,
    });
    const workerPid = Number(await fsp.readFile(workerPidFile, "utf8"));
    expect(isAlive(workerPid)).toBe(true);
    // Not traceable through ps (its parent exited), so only the reported workerPid makes stop wait.
    expect(await daemon.stop()).toBe(true);
    expect(isAlive(workerPid)).toBe(false);
    expect(fs.existsSync(daemon.state.tmp)).toBe(false);
  }, 20_000);

  it("waits for a detached worker whose pid was never reported when aborted before ready", async () => {
    const work = await makeTempDir();
    const workerPidFile = path.join(work, "worker.pid");
    const prefix = uniquePrefix("worker-prepid");
    // Spawns the worker but never writes paseo.pid, so `daemon status` never runs.
    const supervisor = `
const { spawn } = require("node:child_process");
${spawnWorker(fakeWorker({ lingerMs: 1_500, pidFile: workerPidFile }), false)}
setTimeout(() => {}, 30000);
`;
    const paseo = await writeFakePaseo(
      work,
      `${FAKE_DAEMON_STOP}
${fakeDaemonRun(supervisor)}
else if (args[0] === "daemon" && args[1] === "stop") {
  fakeDaemonStop();
  process.exit(0);
}
`,
    );

    const controller = new AbortController();
    const startPromise = startThrowawayDaemon({ paseo, tmpPrefix: prefix, signal: controller.signal });
    const spawned = await waitFor(async () => fs.existsSync(workerPidFile), { timeoutMs: 5_000, intervalMs: 25 });
    expect(spawned).toBe(true);
    const workerPid = Number(await fsp.readFile(workerPidFile, "utf8"));
    controller.abort();

    await expect(startPromise).rejects.toBeInstanceOf(AbortedError);
    expect(isAlive(workerPid)).toBe(false);
    expect(await tmpEntries(prefix)).toEqual([]);
  }, 20_000);

  it("includes both daemon.log and wrapper output when the daemon exits before ready", async () => {
    const work = await makeTempDir();
    const prefix = uniquePrefix("both-logs");
    const paseo = await writeFakePaseo(
      work,
      `${FAKE_DAEMON_STOP}
if (args[0] === "daemon" && args[1] === "run") {
  fs.appendFileSync(path.join(paseoHome, "daemon.log"), "supervisor: starting\\n");
  console.error("Error: boom\\n    at wrapperFrame (cli.js:1:1)");
  process.exit(1);
} else if (args[0] === "daemon" && args[1] === "stop") {
  fakeDaemonStop();
  process.exit(0);
}
`,
    );

    await expect(
      startThrowawayDaemon({ paseo, tmpPrefix: prefix, signal: new AbortController().signal }),
    ).rejects.toThrow(/daemon\.log[\s\S]*supervisor: starting[\s\S]*daemon-run\.log[\s\S]*at wrapperFrame/);
    expect(await tmpEntries(prefix)).toEqual([]);
  }, 15_000);

  it("refreshes a stale workerPid at stop instead of waiting on a reused pid", async () => {
    const work = await makeTempDir();
    const prefix = uniquePrefix("stale-worker");
    // Stands in for an unrelated process that reused the first worker's pid.
    const unrelated = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    try {
      const paseo = await writeFakePaseo(
        work,
        `${FAKE_DAEMON_STOP}
${fakeDaemonRun(fakeSupervisor({ checkAuth: true }))}
else if (args[0] === "daemon" && args[1] === "stop") {
  fakeDaemonStop();
  process.exit(0);
}
`,
      );
      // The first `daemon status` reports the unrelated pid as the worker.
      const daemon = await startThrowawayDaemon({
        paseo,
        tmpPrefix: prefix,
        signal: new AbortController().signal,
        prepare: async ({ tmp }) => {
          await fsp.writeFile(path.join(tmp, "paseo", "worker.pid"), String(unrelated.pid));
        },
      });
      // The worker "restarted" and is gone; status now reports no worker.
      await fsp.rm(path.join(daemon.state.paseoHome, "worker.pid"));

      const started = Date.now();
      expect(await daemon.stop()).toBe(true);
      expect(Date.now() - started).toBeLessThan(8_000);
      expect(isAlive(unrelated.pid as number)).toBe(true);
      expect(await tmpEntries(prefix)).toEqual([]);
    } finally {
      unrelated.kill("SIGKILL");
    }
  }, 20_000);

  it("keep reports the daemon as running when only the wrapper died", async () => {
    const work = await makeTempDir();
    const wrapperPidFile = path.join(work, "wrapper.pid");
    const paseo = await writeFakePaseo(
      work,
      `${FAKE_DAEMON_STOP}
${fakeDaemonRun(fakeSupervisor({ checkAuth: true }), { wrapperPidFile })}
else if (args[0] === "daemon" && args[1] === "stop") {
  fakeDaemonStop();
  process.exit(0);
}
`,
    );

    const daemon = await startThrowawayDaemon({
      paseo,
      tmpPrefix: uniquePrefix("keep-wrapper"),
      signal: new AbortController().signal,
    });
    const wrapperPid = Number(await fsp.readFile(wrapperPidFile, "utf8"));
    const supervisorPid = JSON.parse(await fsp.readFile(path.join(daemon.state.paseoHome, "paseo.pid"), "utf8")).pid as number;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      process.kill(wrapperPid, "SIGKILL");
      expect(await waitFor(async () => !isAlive(wrapperPid), { timeoutMs: 5_000, intervalMs: 25 })).toBe(true);
      expect(isAlive(supervisorPid)).toBe(true);

      expect(await daemon.stop({ keep: true })).toBe(true);
      expect(log.mock.calls.flat().join("\n")).toMatch(/left running[\s\S]*wrapper exited with signal SIGKILL/);
      expect(warn.mock.calls.flat().join("\n")).not.toContain("not running");
      expect(fs.existsSync(path.join(daemon.state.tmp, "daemon-password"))).toBe(true);
    } finally {
      log.mockRestore();
      warn.mockRestore();
      try {
        process.kill(supervisorPid, "SIGKILL");
      } catch {}
      await fsp.rm(daemon.state.tmp, { recursive: true, force: true });
    }
  }, 20_000);
});
