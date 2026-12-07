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
    const forbidden = ["HOME", "PATH", "PASEO_HOME", "PASEO_PASSWORD", "PASEO_PORT", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL"];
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

describe("startThrowawayDaemon lifecycle", () => {
  async function writeFakePaseo(dir: string, script: string): Promise<PaseoInstall> {
    const bin = path.join(dir, "fake-paseo.mjs");
    await fsp.writeFile(bin, `#!/usr/bin/env node\n${script}`, { mode: 0o755 });
    return {
      bin,
      version: "0.0.0-test",
      hashDaemonPassword: (pw) => `plain:${pw}`,
    };
  }

  it("does not leak a temp dir when passEnv or extraEnv is invalid", async () => {
    const prefix = `paseo-harness-leak-${process.pid}-${Date.now()}-`;
    const before = (await fsp.readdir(os.tmpdir())).filter((name) => name.startsWith(prefix));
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

    const after = (await fsp.readdir(os.tmpdir())).filter((name) => name.startsWith(prefix));
    expect(after).toEqual(before);
  });

  it("waits for a late paseo.pid when aborted mid-start and stops the detached daemon", async () => {
    const work = await makeTempDir();
    const eventsFile = path.join(work, "events.log");
    const pidOutFile = path.join(work, "late-pid.txt");
    const startedFile = path.join(work, "start-entered");

    const paseo = await writeFakePaseo(
      work,
      `
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const homeIdx = args.indexOf("--home");
const paseoHome = homeIdx >= 0 ? args[homeIdx + 1] : process.env.PASEO_HOME;
const eventsFile = ${JSON.stringify(eventsFile)};
const pidOutFile = ${JSON.stringify(pidOutFile)};
const startedFile = ${JSON.stringify(startedFile)};

if (args[0] === "start") {
  // Spawn a detached sleeper that writes paseo.pid 250ms later, after start is killed.
  const child = spawn(
    process.execPath,
    [
      "-e",
      \`
      const fs = require("node:fs");
      const path = require("node:path");
      setTimeout(() => {
        fs.writeFileSync(path.join(\${JSON.stringify(paseoHome)}, "paseo.pid"), JSON.stringify({ pid: process.pid }));
        fs.writeFileSync(\${JSON.stringify(pidOutFile)}, String(process.pid));
      }, 250);
      setTimeout(() => process.exit(0), 15000);
      \`,
    ],
    { detached: true, stdio: "ignore" },
  );
  child.unref();
  fs.writeFileSync(startedFile, "1");
  setTimeout(() => process.exit(0), 15000);
} else if (args[0] === "daemon" && args[1] === "stop") {
  const pidFile = path.join(paseoHome, "paseo.pid");
  const hasPid = fs.existsSync(pidFile);
  fs.appendFileSync(eventsFile, \`stop:hasPid=\${hasPid}\\n\`);
  if (hasPid) {
    const { pid } = JSON.parse(fs.readFileSync(pidFile, "utf8"));
    try { process.kill(pid, "SIGTERM"); } catch {}
    fs.rmSync(pidFile, { force: true });
  }
  process.exit(0);
}
`,
    );

    const controller = new AbortController();
    const startPromise = startThrowawayDaemon({
      paseo,
      tmpPrefix: "paseo-harness-midstart-",
      signal: controller.signal,
    });

    const entered = await waitFor(async () => fs.existsSync(startedFile), { timeoutMs: 5_000, intervalMs: 25 });
    expect(entered).toBe(true);
    controller.abort();

    await expect(startPromise).rejects.toBeInstanceOf(AbortedError);

    const events = await fsp.readFile(eventsFile, "utf8");
    expect(events).toContain("stop:hasPid=true");

    const latePid = Number((await fsp.readFile(pidOutFile, "utf8")).trim());
    expect(Number.isInteger(latePid)).toBe(true);
    expect(isAlive(latePid)).toBe(false);
  });

  it("copies daemon.log without invoking plugin logs when startup fails with logDir", async () => {
    const work = await makeTempDir();
    const logDir = path.join(work, "collected-logs");
    const eventsFile = path.join(work, "events.log");

    const paseo = await writeFakePaseo(
      work,
      `
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const homeIdx = args.indexOf("--home");
const paseoHome = homeIdx >= 0 ? args[homeIdx + 1] : process.env.PASEO_HOME;
const eventsFile = ${JSON.stringify(eventsFile)};
const serverInfoFile = path.join(paseoHome, "server.json");

if (args[0] === "start") {
  fs.writeFileSync(path.join(paseoHome, "daemon.log"), "daemon startup line\\n");
  // Spawn a server that wrongly accepts unauthenticated /api/status (HTTP 200) so startThrowawayDaemon fails closed.
  const child = spawn(
    process.execPath,
    [
      "-e",
      \`
      const fs = require("node:fs");
      const http = require("node:http");
      const path = require("node:path");
      const server = http.createServer((req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      server.listen(0, "127.0.0.1", () => {
        const { port } = server.address();
        fs.writeFileSync(path.join(\${JSON.stringify(paseoHome)}, "paseo.pid"), JSON.stringify({ pid: process.pid }));
        fs.writeFileSync(\${JSON.stringify(serverInfoFile)}, JSON.stringify({ port }));
      });
      setTimeout(() => process.exit(0), 20000);
      \`,
    ],
    { detached: true, stdio: "ignore" },
  );
  child.unref();
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(serverInfoFile) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  console.log(JSON.stringify({ ok: true }));
  process.exit(0);
} else if (args[0] === "daemon" && args[1] === "status") {
  const { port } = JSON.parse(fs.readFileSync(serverInfoFile, "utf8"));
  console.log(JSON.stringify({ listen: \`127.0.0.1:\${port}\`, serverId: "srv-test", hostname: "test-host" }));
  process.exit(0);
} else if (args[0] === "plugin" && args[1] === "logs") {
  fs.appendFileSync(eventsFile, "plugin:logs\\n");
  console.log("unexpected plugin logs");
  process.exit(0);
} else if (args[0] === "daemon" && args[1] === "stop") {
  const pidFile = path.join(paseoHome, "paseo.pid");
  if (fs.existsSync(pidFile)) {
    const { pid } = JSON.parse(fs.readFileSync(pidFile, "utf8"));
    try { process.kill(pid, "SIGTERM"); } catch {}
    fs.rmSync(pidFile, { force: true });
  }
  process.exit(0);
}
`,
    );

    await expect(
      startThrowawayDaemon({
        paseo,
        tmpPrefix: "paseo-harness-logdir-",
        signal: new AbortController().signal,
        logDir,
      }),
    ).rejects.toThrow(/unauthenticated request \(HTTP 200\)/);

    expect(await fsp.readFile(path.join(logDir, "daemon.log"), "utf8")).toBe("daemon startup line\n");
    expect(fs.existsSync(path.join(logDir, "plugin-slash-commands.log"))).toBe(false);
    expect(fs.existsSync(eventsFile)).toBe(false);
  });

  it("ignores the startup signal in installPlugin and does not kill daemon stop on abort()", async () => {
    const work = await makeTempDir();
    const eventsFile = path.join(work, "events.log");
    const stopEnteredFile = path.join(work, "stop-entered");
    const stopReleaseFile = path.join(work, "stop-release");

    const paseo = await writeFakePaseo(
      work,
      `
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const homeIdx = args.indexOf("--home");
const paseoHome = homeIdx >= 0 ? args[homeIdx + 1] : process.env.PASEO_HOME;
const eventsFile = ${JSON.stringify(eventsFile)};
const stopEnteredFile = ${JSON.stringify(stopEnteredFile)};
const stopReleaseFile = ${JSON.stringify(stopReleaseFile)};
const serverInfoFile = path.join(paseoHome, "server.json");
const lsCountFile = path.join(paseoHome, "ls-count");

if (args[0] === "start") {
  const cfg = JSON.parse(fs.readFileSync(path.join(paseoHome, "config.json"), "utf8"));
  const password = String(cfg.daemon.auth.password).replace(/^plain:/, "");
  const child = spawn(
    process.execPath,
    [
      "-e",
      \`
      const fs = require("node:fs");
      const http = require("node:http");
      const path = require("node:path");
      const server = http.createServer((req, res) => {
        if (req.url === "/api/status") {
          const auth = req.headers.authorization;
          if (auth === "Bearer " + \${JSON.stringify(password)}) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
          } else {
            res.writeHead(401);
            res.end("unauthorized");
          }
          return;
        }
        res.writeHead(404);
        res.end();
      });
      server.listen(0, "127.0.0.1", () => {
        const { port } = server.address();
        fs.writeFileSync(path.join(\${JSON.stringify(paseoHome)}, "paseo.pid"), JSON.stringify({ pid: process.pid }));
        fs.writeFileSync(\${JSON.stringify(serverInfoFile)}, JSON.stringify({ port }));
      });
      setTimeout(() => process.exit(0), 20000);
      \`,
    ],
    { detached: true, stdio: "ignore" },
  );
  child.unref();
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(serverInfoFile) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  console.log(JSON.stringify({ ok: true }));
  process.exit(0);
} else if (args[0] === "daemon" && args[1] === "status") {
  const { port } = JSON.parse(fs.readFileSync(serverInfoFile, "utf8"));
  console.log(JSON.stringify({ listen: \`127.0.0.1:\${port}\`, serverId: "srv-test", hostname: "test-host" }));
  process.exit(0);
} else if (args[0] === "plugin" && args[1] === "install") {
  process.exit(0);
} else if (args[0] === "plugin" && args[1] === "ls") {
  const n = fs.existsSync(lsCountFile) ? Number(fs.readFileSync(lsCountFile, "utf8")) : 0;
  fs.writeFileSync(lsCountFile, String(n + 1));
  const status = n === 0 ? "starting" : "running";
  console.log(JSON.stringify([{ id: "slash-commands", status }]));
  process.exit(0);
} else if (args[0] === "daemon" && args[1] === "stop") {
  process.on("SIGTERM", () => {
    fs.appendFileSync(eventsFile, "stop:killed-by-sigterm\\n");
    process.exit(143);
  });
  fs.writeFileSync(stopEnteredFile, "1");
  const deadline = Date.now() + 5000;
  const poll = setInterval(() => {
    if (!fs.existsSync(stopReleaseFile) && Date.now() < deadline) return;
    clearInterval(poll);
    const pidFile = path.join(paseoHome, "paseo.pid");
    if (fs.existsSync(pidFile)) {
      const { pid } = JSON.parse(fs.readFileSync(pidFile, "utf8"));
      try { process.kill(pid, "SIGTERM"); } catch {}
      fs.rmSync(pidFile, { force: true });
    }
    fs.appendFileSync(eventsFile, "stop:completed\\n");
    process.exit(0);
  }, 15);
}
`,
    );

    const startupController = new AbortController();
    const daemon = await startThrowawayDaemon({
      paseo,
      tmpPrefix: "paseo-harness-lifecycle-",
      signal: startupController.signal,
    });

    try {
      // Aborting the startup signal after startup must not affect installPlugin.
      startupController.abort();
      const installed = await daemon.installPlugin(work, { id: "slash-commands" });
      expect(installed.status).toBe("running");

      const daemonPid = JSON.parse(await fsp.readFile(path.join(daemon.state.paseoHome, "paseo.pid"), "utf8")).pid as number;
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
      expect(fs.existsSync(daemon.state.tmp)).toBe(false);
    } finally {
      await fsp.writeFile(stopReleaseFile, "1").catch(() => {});
      await daemon.stop().catch(() => {});
    }
  });
});
