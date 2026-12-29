import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserContext, Locator, Page } from "@playwright/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AbortedError,
  REVIEW_CHANGE_MD,
  buildConfig,
  copyClaudeCredentials,
  extractBuiltinClientCommands,
  isAlive,
  paseoEnv,
  readBuiltinClientCommands,
  reviewChangeExpanded,
  startThrowawayDaemon,
  waitFor,
  type PaseoInstall,
} from "./paseo-daemon.ts";
import { createPageErrors, installContextGuards, installPageGuards } from "./paseo-ui.ts";

describe.skipIf(process.platform === "win32")("paseo harness (Linux/macOS only)", () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix = "paseo-harness-test-"): Promise<string> {
    const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("keeps reviewChangeExpanded in sync with REVIEW_CHANGE_MD", () => {
    // A hand-written copy, not derived, so E2E checks don't expand with the code under test.
    expect(REVIEW_CHANGE_MD).toContain(`\n${reviewChangeExpanded("$ARGUMENTS")}\n`);
  });

  // Copied verbatim from Paseo 0.20.1's web UI index bundle (unchanged in 0.20.3).
  const PASEO_CLIENT_COMMANDS_JS =
    'const t=[{name:"exit",aliases:["quit","q"],description:"Archive the current agent",descriptionKey:"composer.clientCommands.archiveAgent",argumentHint:"",kind:"archive-agent",execution:"immediate"},{name:"clear",aliases:["new"],description:"Archive this agent and start a fresh draft",descriptionKey:"composer.clientCommands.freshDraft",argumentHint:"",kind:"replace-agent-with-draft",execution:"immediate"}],n=new Map';

  describe("extractBuiltinClientCommands", () => {
    it("reads Paseo's client commands and aliases in source order", () => {
      expect(extractBuiltinClientCommands(PASEO_CLIENT_COMMANDS_JS)).toEqual([
        "exit",
        "quit",
        "q",
        "clear",
        "new",
      ]);
    });

    it("throws when a command object has nested braces", () => {
      const js = PASEO_CLIENT_COMMANDS_JS.replace(
        "],n=new Map",
        ',{name:"model",run(){return 1},descriptionKey:"composer.clientCommands.model"}],n=new Map',
      );
      expect(() => extractBuiltinClientCommands(js)).toThrow(
        /Found 3 composer\.clientCommands strings but parsed 2/,
      );
    });

    it("throws when aliases aren't a literal string list", () => {
      const js =
        '[{name:"exit",aliases:["quit","q",...extra],descriptionKey:"composer.clientCommands.x"}]';
      expect(() => extractBuiltinClientCommands(js)).toThrow(/literal string list/);
    });

    it("returns nothing for a script without client commands", () => {
      expect(extractBuiltinClientCommands('const a={name:"exit",aliases:["q"]};')).toEqual([]);
    });
  });

  describe("readBuiltinClientCommands", () => {
    it("refuses an off-origin script before fetching it", async () => {
      const fetchMock = vi.fn(
        async () => new Response('<script src="https://cdn.example.com/a.js"></script>'),
      );
      vi.stubGlobal("fetch", fetchMock);
      await expect(readBuiltinClientCommands("http://127.0.0.1:4000")).rejects.toThrow(
        /Refusing to fetch https:\/\/cdn\.example\.com\/a\.js/,
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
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

    it("forwards opted-in passEnv and sets PASEO_NODE_ENV only for the mock provider", () => {
      vi.stubEnv("ANTHROPIC_API_KEY", "sk-test");
      vi.stubEnv("PASEO_NODE_ENV", "development");
      vi.stubEnv("MISSING_VAR", "");
      delete process.env.MISSING_VAR;
      const env = paseoEnv(baseState, { passEnv: ["ANTHROPIC_API_KEY", "MISSING_VAR"] });
      expect(env.ANTHROPIC_API_KEY).toBe("sk-test");
      expect("MISSING_VAR" in env).toBe(false);
      expect(env.PASEO_NODE_ENV).toBeUndefined();
      expect(paseoEnv(baseState, { mockProvider: true }).PASEO_NODE_ENV).toBe("development");
    });

    it.each([
      "HOME",
      "PATH",
      "PORT",
      "PASEO_HOME",
      "PASEO_PASSWORD",
      "PASEO_PORT",
      "PASEO_NODE_ENV",
      "XDG_CONFIG_HOME",
      "GIT_CONFIG_GLOBAL",
    ])("rejects the forbidden sandbox key %s in passEnv", (key) => {
      expect(() => paseoEnv(baseState, { passEnv: [key] })).toThrow(`passEnv may not set ${key}`);
    });
  });

  describe("buildConfig", () => {
    const fixed = {
      version: 1,
      daemon: {
        listen: "127.0.0.1:0",
        relay: { enabled: false },
        auth: { password: "$2b$hash" },
        usage: { enabled: false },
      },
      pluginsEnabled: true,
      features: {
        webUi: { enabled: true },
        dictation: { enabled: false },
        voiceMode: { enabled: false },
      },
    };
    const skills = { selection: { mode: "custom", skills: [] } };
    const disabled = {
      antigravity: { enabled: false },
      codex: { enabled: false },
      copilot: { enabled: false },
      "mistral-vibe": { enabled: false },
      muse: { enabled: false },
      opencode: { enabled: false },
      pi: { enabled: false },
    };

    it("leaves Claude available for screenshots", () => {
      expect(buildConfig("$2b$hash")).toEqual({
        ...fixed,
        agents: { providers: disabled, skills },
      });
    });

    it("disables Claude and adds the mock provider and reviewer profile for E2E", () => {
      expect(buildConfig("$2b$hash", { mockProvider: true })).toEqual({
        ...fixed,
        daemon: {
          ...fixed.daemon,
          agentProfiles: [
            {
              id: "mock-reviewer",
              name: "Mock reviewer",
              provider: "mock",
              model: "ten-second-stream",
              modeId: "approval-test",
              thinkingOptionId: "high",
              systemPrompt: "This prompt must stay out of the command.",
            },
          ],
        },
        agents: {
          providers: {
            ...disabled,
            claude: { enabled: false },
            mock: { options: { mockAssistantResponse: "ok" } },
          },
          skills,
        },
      });
    });
  });

  describe("copyClaudeCredentials", () => {
    function clearClaudeEnv(realHome: string): void {
      vi.stubEnv("HOME", realHome);
      vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
      vi.stubEnv("ANTHROPIC_API_KEY", "");
      vi.stubEnv("CLAUDE_CONFIG_DIR", "");
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.CLAUDE_CONFIG_DIR;
    }

    /** A real home (with `.claude/` when `claudeDir`) and an empty sandbox home, with Claude env cleared. */
    async function homes({ claudeDir = false } = {}) {
      const root = await makeTempDir();
      const realHome = path.join(root, "real");
      const sandboxHome = path.join(root, "sandbox");
      await fsp.mkdir(claudeDir ? path.join(realHome, ".claude") : realHome, { recursive: true });
      await fsp.mkdir(sandboxHome, { recursive: true });
      clearClaudeEnv(realHome);
      return { root, realHome, sandboxHome };
    }

    it("short-circuits without copying when env credentials are present", async () => {
      const { realHome, sandboxHome } = await homes();

      // An empty real home has nothing to copy.
      expect(await copyClaudeCredentials(sandboxHome)).toBe(false);

      await fsp.mkdir(path.join(realHome, ".claude"));
      await fsp.writeFile(path.join(realHome, ".claude", ".credentials.json"), '{"token":"abc"}\n');
      await fsp.writeFile(path.join(realHome, ".claude.json"), JSON.stringify({ userID: "u" }));
      const copied = () =>
        [".claude.json", path.join(".claude", ".credentials.json")].filter((file) =>
          fs.existsSync(path.join(sandboxHome, file)),
        );

      vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "oauth");
      expect(await copyClaudeCredentials(sandboxHome)).toBe(true);
      expect(copied()).toEqual([]);
    });

    it("copies .credentials.json and filters .claude.json to auth keys only", async () => {
      const { realHome, sandboxHome } = await homes({ claudeDir: true });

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

      expect(await copyClaudeCredentials(sandboxHome)).toBe(true);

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
      const { root, sandboxHome } = await homes();
      const customDir = path.join(root, "custom-claude");
      await fsp.mkdir(customDir);
      vi.stubEnv("CLAUDE_CONFIG_DIR", customDir);

      await fsp.writeFile(path.join(customDir, ".credentials.json"), '{"from":"custom"}\n');
      await fsp.writeFile(
        path.join(customDir, ".claude.json"),
        JSON.stringify({ userID: "custom", mcpServers: {} }),
      );

      expect(await copyClaudeCredentials(sandboxHome)).toBe(true);
      expect(
        JSON.parse(await fsp.readFile(path.join(sandboxHome, ".claude.json"), "utf8")),
      ).toEqual({
        userID: "custom",
      });
      expect(
        await fsp.readFile(path.join(sandboxHome, ".claude", ".credentials.json"), "utf8"),
      ).toBe('{"from":"custom"}\n');
    });

    it("falls back to ~/.claude/.credentials.json when CLAUDE_CONFIG_DIR is empty", async () => {
      const { realHome, sandboxHome } = await homes({ claudeDir: true });
      vi.stubEnv("CLAUDE_CONFIG_DIR", "");

      await fsp.writeFile(
        path.join(realHome, ".claude", ".credentials.json"),
        '{"from":"default"}\n',
      );
      await fsp.writeFile(
        path.join(realHome, ".claude.json"),
        JSON.stringify({ userID: "u-default", mcpServers: {} }),
      );

      expect(await copyClaudeCredentials(sandboxHome)).toBe(true);
      expect(
        await fsp.readFile(path.join(sandboxHome, ".claude", ".credentials.json"), "utf8"),
      ).toBe('{"from":"default"}\n');
      expect(
        JSON.parse(await fsp.readFile(path.join(sandboxHome, ".claude.json"), "utf8")),
      ).toEqual({
        userID: "u-default",
      });
    });
  });

  describe("installContextGuards", () => {
    it("allows only 127.0.0.1/localhost on the daemon port and aborts everything else", async () => {
      let httpMatcher: ((url: URL) => boolean) | undefined;
      let httpHandler: ((route: { abort: () => void }) => void) | undefined;
      let wsMatcher: ((url: URL) => boolean) | undefined;
      let wsHandler: ((ws: { close: () => void }) => void) | undefined;

      const fakeContext = {
        async route(
          matcher: (url: URL) => boolean,
          handler: (route: { abort: () => void }) => void,
        ) {
          httpMatcher = matcher;
          httpHandler = handler;
        },
        async routeWebSocket(
          matcher: (url: URL) => boolean,
          handler: (ws: { close: () => void }) => void,
        ) {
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
    const serverId = "sandbox.1";
    const plugin = "Slash Commands (slash-commands)";
    const sheet = "plugin-execution-approval";

    function createFakePage(host = serverId, display = plugin) {
      const handlers = new Map<string, Array<(locator: Locator) => Promise<void>>>();
      const listeners = new Map<string, Array<(arg: unknown) => void>>();
      const allow = vi.fn();
      const fields: Record<string, string> = {
        [`${sheet}-plugin`]: "slash-commands",
        [`${sheet}-host`]: host,
      };

      const page = {
        getByRole(role: string, options?: { name?: string | RegExp }) {
          return { key: `role:${role}:${String(options?.name ?? "")}` };
        },
        getByTestId(testId: string) {
          const checks: (() => boolean)[] = [];
          return {
            key: `testid:${testId}`,
            matches: () => checks.every((check) => check()),
            filter({
              hasText,
              has,
              visible,
            }: {
              hasText?: RegExp;
              has?: { matches: () => boolean };
              visible?: boolean;
            }) {
              if (hasText) checks.push(() => !!visible && hasText.test(fields[testId] ?? ""));
              if (has) checks.push(has.matches);
              return this;
            },
            getByTestId(child: string) {
              return {
                click: async ({ timeout }: { timeout: number }) => {
                  if (testId !== sheet || child !== `${sheet}-allow`)
                    throw new Error("wrong scope");
                  // Simulate Playwright retrying after the display name loads.
                  if (!this.matches() && timeout === 10_000) fields[`${sheet}-plugin`] = display;
                  if (!this.matches()) throw new Error("timeout");
                  allow(fields[`${sheet}-plugin`]);
                },
              };
            },
          };
        },
        async addLocatorHandler(
          locator: { key: string },
          handler: (button: Locator) => Promise<void>,
        ) {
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
        allow,
        emit(event: string, arg: unknown) {
          for (const fn of listeners.get(event) ?? []) fn(arg);
        },
        async triggerApproval() {
          const key = `testid:${sheet}-allow`;
          expect([...handlers.keys()]).toEqual([key, "role:button:Skip setup"]);
          for (const handler of handlers.get(key)!)
            await handler({ click: allow } as unknown as Locator);
        },
      };
    }

    it.each([serverId, `Demo (${serverId})`])("waits for Slash Commands on %s", async (host) => {
      const fake = createFakePage(host);
      const errors = createPageErrors();
      await installPageGuards(fake.page, errors, serverId);
      await fake.triggerApproval();

      expect(fake.allow).toHaveBeenCalledExactlyOnceWith(plugin);
      expect(errors.fatal).toEqual([]);
    });

    it.each(["", "  "])("rejects a blank sandbox ID %j before installing handlers", async (id) => {
      await expect(
        installPageGuards(createFakePage().page, createPageErrors(), id),
      ).rejects.toThrow("Missing sandbox server ID");
    });

    it.each([
      [`${serverId} (other)`, plugin],
      [`other-${serverId}`, plugin],
      [`  (${serverId})`, plugin],
      ["Demo (sandboxX1)", plugin],
      ["", plugin],
      [serverId, `Other ${plugin}`],
      [serverId, `${plugin} extra`],
      [serverId, "slash-commands"],
      [serverId, ""],
    ])("refuses an unexpected trust prompt: host %s, plugin %s", async (host, display) => {
      const fake = createFakePage(host, display);
      const errors = createPageErrors();
      await installPageGuards(fake.page, errors, serverId);
      await fake.triggerApproval();

      expect(fake.allow).not.toHaveBeenCalled();
      expect(errors.fatal).toEqual([
        `could not approve plugin trust prompt; expected Slash Commands on ${serverId}: timeout`,
      ]);
    });

    it("records pageerror and real console errors while ignoring IGNORED_CONSOLE", async () => {
      const fake = createFakePage();
      const errors = createPageErrors();
      await installPageGuards(fake.page, errors, serverId);

      fake.emit("pageerror", new Error("boom"));
      fake.emit("console", { type: () => "warning", text: () => "ignored warning" });
      fake.emit("console", {
        type: () => "error",
        text: () => "connect http://127.0.0.1:6767/api failed",
      });
      fake.emit("console", { type: () => "error", text: () => "net::ERR_FAILED" });
      fake.emit("console", { type: () => "error", text: () => "WebSocket connection closed" });
      fake.emit("console", { type: () => "error", text: () => "Failed to load resource: 404" });
      fake.emit("console", { type: () => "error", text: () => "Unhandled plugin render error" });

      expect(errors.fatal).toEqual(["pageerror: boom"]);
      expect(errors.console).toEqual(["Unhandled plugin render error"]);
    });
  });

  describe("waitFor", () => {
    it("rejects immediately when signal is already aborted or aborts mid-sleep", async () => {
      const already = new AbortController();
      already.abort();
      await expect(
        waitFor(async () => false, { timeoutMs: 1_000, signal: already.signal }),
      ).rejects.toBeInstanceOf(AbortedError);

      const mid = new AbortController();
      setTimeout(() => mid.abort(), 20);
      await expect(
        waitFor(async () => false, { timeoutMs: 5_000, intervalMs: 2_000, signal: mid.signal }),
      ).rejects.toBeInstanceOf(AbortedError);
    });
  });

  describe("startThrowawayDaemon lifecycle", () => {
    const trackedPidFiles = new Set<string>();

    function killPid(pid: number | null | undefined): void {
      if (!pid || !Number.isInteger(pid) || pid <= 0) return;
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }

    function readPidSync(file: string): number | null {
      try {
        const pid = Number(fs.readFileSync(file, "utf8").trim());
        return Number.isInteger(pid) && pid > 0 ? pid : null;
      } catch {
        return null;
      }
    }

    /** Registers a PID file before launch so afterEach cleans up survivors even on setup failure. */
    function trackPidFile(file: string): string {
      trackedPidFiles.add(file);
      return file;
    }

    /** Untracks a PID file once the test confirmed the process exited, avoiding stale-PID kills. */
    function markPidStopped(file: string): void {
      trackedPidFiles.delete(file);
    }

    /** Polls on real time via waitFor (node:timers/promises stays native under fake setTimeout). */
    function pollReal<T>(
      check: () => T | null | undefined | false,
      timeoutMs = 5_000,
    ): Promise<T | null> {
      return waitFor(async () => check(), { timeoutMs, intervalMs: 15 });
    }

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      for (const file of trackedPidFiles) killPid(readPidSync(file));
      trackedPidFiles.clear();
    });

    /** Fake `paseo` CLI. The script sees `args`, `paseoHome`, `fs`, `path`, `spawn`, and `isAlive`. */
    async function writeFakePaseo(
      dir: string,
      script: string,
      opts: { fileName?: string; callsFile?: string } = {},
    ): Promise<PaseoInstall> {
      const bin = path.join(dir, opts.fileName ?? "fake-paseo.mjs");
      const recordCall = opts.callsFile
        ? `fs.appendFileSync(${JSON.stringify(opts.callsFile)}, JSON.stringify({ args, paseoHome, envPaseoHome: process.env.PASEO_HOME, hasPassword: process.env.PASEO_PASSWORD !== undefined }) + "\\n");\n`
        : "";
      const prelude = `#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const homeIdx = args.indexOf("--home");
const paseoHome = homeIdx >= 0 ? args[homeIdx + 1] : process.env.PASEO_HOME;
${recordCall}function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}
`;
      await fsp.writeFile(bin, prelude + script, { mode: 0o755 });
      return { bin, version: "0.0.0-test", hashDaemonPassword: (pw) => `fake-hash:${pw}` };
    }

    /**
     * Independent fake HTTP daemon (`node -e`) launched by fake `daemon start` with ignored stdio.
     * Serves `/api/status` and publishes `<PASEO_HOME>/paseo.pid` with `{ pid, listen }`.
     * When `checkAuth` is true, fails closed if PASEO_PASSWORD leaked into its env or auth doesn't match.
     */
    function fakeDaemonServer(opts: { checkAuth: boolean; pidFile?: string }): string {
      return `
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const pidFile = path.join(process.env.PASEO_HOME, "paseo.pid");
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
  const payload = JSON.stringify({ pid: process.pid, listen: "127.0.0.1:" + port });
  fs.writeFileSync(pidFile + ".tmp", payload);
  fs.renameSync(pidFile + ".tmp", pidFile);
  ${opts.pidFile ? `fs.writeFileSync(${JSON.stringify(opts.pidFile)}, String(process.pid));` : ""}
});
process.on("SIGTERM", () => {
  fs.rmSync(pidFile, { force: true });
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
});
setTimeout(() => process.exit(0), 30000);
`;
    }

    /**
     * Fake `paseo daemon start` + `daemon status`: spawns the independent HTTP daemon with ignored
     * stdio, waits for `<paseoHome>/paseo.pid` with `listen`, and exits 0.
     */
    function fakeDaemonStartAndStatus(
      daemonSrc: string,
      opts: { daemonLog?: string } = {},
    ): string {
      return `
if (args[0] === "daemon" && args[1] === "start") {
  ${opts.daemonLog ? `fs.writeFileSync(path.join(paseoHome, "daemon.log"), ${JSON.stringify(opts.daemonLog)});` : ""}
  const child = spawn(process.execPath, ["-e", ${JSON.stringify(daemonSrc)}], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, PASEO_HOME: paseoHome },
  });
  child.unref();
  const pidFile = path.join(paseoHome, "paseo.pid");
  const deadline = Date.now() + 5000;
  const poll = setInterval(() => {
    try {
      const info = JSON.parse(fs.readFileSync(pidFile, "utf8"));
      if (info.pid && info.listen) {
        clearInterval(poll);
        process.exit(0);
      }
    } catch {}
    if (Date.now() >= deadline) {
      clearInterval(poll);
      console.error("fake daemon start timed out");
      process.exit(1);
    }
  }, 15);
} else if (args[0] === "daemon" && args[1] === "status") {
  const info = JSON.parse(fs.readFileSync(path.join(paseoHome, "paseo.pid"), "utf8"));
  console.log(JSON.stringify({ listen: info.listen, serverId: "srv-test", hostname: "test-host", pid: info.pid }));
  process.exit(0);
}
`;
    }

    /**
     * Fake `paseo daemon stop`: waits for actual daemon exit with a deadline and succeeds when already stopped.
     */
    function fakeDaemonStopHelper(): string {
      return `
function fakeDaemonStop(onDone) {
  const pidFile = path.join(paseoHome, "paseo.pid");
  let pid = null;
  try {
    const info = JSON.parse(fs.readFileSync(pidFile, "utf8"));
    if (Number.isInteger(info.pid) && info.pid > 0) pid = info.pid;
  } catch {}
  if (!pid || !isAlive(pid)) {
    fs.rmSync(pidFile, { force: true });
    console.log("Daemon is not running.");
    onDone(0);
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {}
  const deadline = Date.now() + 5000;
  const poll = setInterval(() => {
    if (!isAlive(pid)) {
      clearInterval(poll);
      fs.rmSync(pidFile, { force: true });
      onDone(0);
      return;
    }
    if (Date.now() >= deadline) {
      clearInterval(poll);
      console.error("fake daemon stop timed out waiting for pid " + pid);
      onDone(1);
    }
  }, 15);
}
`;
    }

    const withDaemonStop = (script: string) => `${fakeDaemonStopHelper()}
${script.trim()}
else if (args[0] === "daemon" && args[1] === "stop") {
  fakeDaemonStop((code) => process.exit(code));
}
`;

    async function tmpEntries(prefix: string): Promise<string[]> {
      return (await fsp.readdir(os.tmpdir())).filter((name) => name.startsWith(prefix));
    }

    function uniquePrefix(name: string): string {
      return `paseo-harness-${name}-${process.pid}-${Date.now()}-`;
    }

    /** Stubs HOME with fake Claude credentials so `copyClaudeCredentials` writes files we can assert on. */
    async function setupFakeClaudeHome(work: string): Promise<string> {
      const realHome = path.join(work, "fake-real-home");
      await fsp.mkdir(path.join(realHome, ".claude"), { recursive: true });
      await fsp.writeFile(path.join(realHome, ".claude", ".credentials.json"), '{"token":"t"}\n');
      await fsp.writeFile(path.join(realHome, ".claude.json"), JSON.stringify({ userID: "u1" }));
      vi.stubEnv("HOME", realHome);
      vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
      vi.stubEnv("ANTHROPIC_API_KEY", "");
      vi.stubEnv("CLAUDE_CONFIG_DIR", "");
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.CLAUDE_CONFIG_DIR;
      return realHome;
    }

    function readCalls(
      callsFile: string,
    ): Array<{ args: string[]; paseoHome: string; envPaseoHome: string; hasPassword: boolean }> {
      if (!fs.existsSync(callsFile)) return [];
      return fs
        .readFileSync(callsFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    }

    it("does not leak a temp dir when passEnv is invalid", async () => {
      const prefix = uniquePrefix("leak");
      const paseo: PaseoInstall = {
        bin: "/nonexistent",
        version: "0.0.0",
        hashDaemonPassword: (pw) => pw,
      };

      await expect(
        startThrowawayDaemon({
          paseo,
          tmpPrefix: prefix,
          signal: new AbortController().signal,
          passEnv: ["PASEO_HOME"],
        }),
      ).rejects.toThrow("passEnv may not set PASEO_HOME");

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

    it("removes the sandbox without invoking the CLI when prepare fails", async () => {
      const work = await makeTempDir();
      const callsFile = path.join(work, "calls.jsonl");
      const prefix = uniquePrefix("prepare-fail");
      const paseo = await writeFakePaseo(work, "process.exit(0);", { callsFile });

      await expect(
        startThrowawayDaemon({
          paseo,
          tmpPrefix: prefix,
          signal: new AbortController().signal,
          prepare: async () => {
            throw new Error("prepare boom");
          },
        }),
      ).rejects.toThrow("prepare boom");

      expect(fs.existsSync(callsFile)).toBe(false);
      expect(await tmpEntries(prefix)).toEqual([]);
    });

    it("passes exact lifecycle args, matches --home and PASEO_HOME, omits password at start, and enforces auth", async () => {
      const work = await makeTempDir();
      const callsFile = path.join(work, "calls.jsonl");
      const daemonPidFile = trackPidFile(path.join(work, "daemon.pid"));
      const prefix = uniquePrefix("happy");
      const paseo = await writeFakePaseo(
        work,
        withDaemonStop(
          fakeDaemonStartAndStatus(fakeDaemonServer({ checkAuth: true, pidFile: daemonPidFile })),
        ),
        { callsFile },
      );

      const daemon = await startThrowawayDaemon({
        paseo,
        tmpPrefix: prefix,
        signal: new AbortController().signal,
      });
      const daemonPid = readPidSync(daemonPidFile);
      try {
        expect(daemonPid).toBeGreaterThan(0);
        expect(isAlive(daemonPid!)).toBe(true);

        const anon = await fetch(`${daemon.state.baseUrl}/api/status`);
        expect(anon.status).toBe(401);
        const authed = await fetch(`${daemon.state.baseUrl}/api/status`, {
          headers: { authorization: `Bearer ${daemon.state.password}` },
        });
        expect(authed.status).toBe(200);

        // Concurrent stops share one cleanup.
        expect(await Promise.all([daemon.stop(), daemon.stop()])).toEqual([true, true]);
        expect(isAlive(daemonPid!)).toBe(false);
        markPidStopped(daemonPidFile);
        expect(fs.existsSync(daemon.state.tmp)).toBe(false);

        const calls = readCalls(callsFile);
        expect(calls).toEqual([
          {
            args: ["daemon", "start", "--home", daemon.state.paseoHome],
            paseoHome: daemon.state.paseoHome,
            envPaseoHome: daemon.state.paseoHome,
            hasPassword: false,
          },
          {
            args: ["daemon", "status", "--json", "--home", daemon.state.paseoHome],
            paseoHome: daemon.state.paseoHome,
            envPaseoHome: daemon.state.paseoHome,
            hasPassword: true,
          },
          {
            args: ["daemon", "stop", "--force", "--home", daemon.state.paseoHome],
            paseoHome: daemon.state.paseoHome,
            envPaseoHome: daemon.state.paseoHome,
            hasPassword: true,
          },
        ]);
      } finally {
        if (await daemon.stop().catch(() => false)) markPidStopped(daemonPidFile);
      }
    });

    it("refuses an anonymous HTTP 200 and copies daemon.log without invoking plugin logs", async () => {
      const work = await makeTempDir();
      const logDir = path.join(work, "collected-logs");
      const eventsFile = path.join(work, "events.log");
      const daemonPidFile = trackPidFile(path.join(work, "daemon.pid"));
      const prefix = uniquePrefix("unauth");

      const paseo = await writeFakePaseo(
        work,
        withDaemonStop(`
${fakeDaemonStartAndStatus(fakeDaemonServer({ checkAuth: false, pidFile: daemonPidFile }), {
  daemonLog: "daemon startup line\n",
})}
else if (args[0] === "plugin" && args[1] === "logs") {
  fs.appendFileSync(${JSON.stringify(eventsFile)}, "plugin:logs\\n");
  console.log("unexpected plugin logs");
  process.exit(0);
}
`),
      );

      await expect(
        startThrowawayDaemon({
          paseo,
          tmpPrefix: prefix,
          signal: new AbortController().signal,
          logDir,
        }),
      ).rejects.toThrow(/unauthenticated request \(HTTP 200\)/);

      const daemonPid = readPidSync(daemonPidFile);
      expect(daemonPid).toBeGreaterThan(0);
      expect(isAlive(daemonPid!)).toBe(false);
      markPidStopped(daemonPidFile);
      expect(await fsp.readFile(path.join(logDir, "daemon.log"), "utf8")).toBe(
        "daemon startup line\n",
      );
      expect(fs.existsSync(path.join(logDir, "plugin-slash-commands.log"))).toBe(false);
      expect(fs.existsSync(eventsFile)).toBe(false);
      expect(await tmpEntries(prefix)).toEqual([]);
    });

    it("aborts start with a single SIGTERM, completes start cleanup before stop, skips status, and throws AbortedError", async () => {
      const work = await makeTempDir();
      const readyMarker = path.join(work, "start-ready");
      const eventsFile = path.join(work, "events.log");
      const startPidFile = trackPidFile(path.join(work, "start.pid"));
      const prefix = uniquePrefix("abort-start");

      const paseo = await writeFakePaseo(
        work,
        `
if (args[0] === "daemon" && args[1] === "start") {
  fs.writeFileSync(${JSON.stringify(startPidFile)}, String(process.pid));
  let sigterms = 0;
  process.on("SIGTERM", () => {
    sigterms += 1;
    fs.appendFileSync(${JSON.stringify(eventsFile)}, "start:sigterm:" + sigterms + "\\n");
    setTimeout(() => {
      fs.appendFileSync(${JSON.stringify(eventsFile)}, "start:cleanup-done\\n");
      // Exit 0 to prove abort still rejects even when the CLI exits zero.
      process.exit(0);
    }, 80);
  });
  fs.writeFileSync(${JSON.stringify(readyMarker)}, "1");
  setTimeout(() => process.exit(0), 30000);
} else if (args[0] === "daemon" && args[1] === "status") {
  fs.appendFileSync(${JSON.stringify(eventsFile)}, "status:called\\n");
  process.exit(0);
} else if (args[0] === "daemon" && args[1] === "stop") {
  fs.appendFileSync(${JSON.stringify(eventsFile)}, "stop:called\\n");
  process.exit(0);
}
`,
      );

      const controller = new AbortController();
      const startPromise = startThrowawayDaemon({
        paseo,
        tmpPrefix: prefix,
        signal: controller.signal,
      });
      startPromise.catch(() => {});

      expect(await pollReal(() => fs.existsSync(readyMarker))).toBe(true);
      const startPid = readPidSync(startPidFile);

      controller.abort();
      await expect(startPromise).rejects.toBeInstanceOf(AbortedError);

      const events = (await fsp.readFile(eventsFile, "utf8")).trim().split("\n");
      expect(events).toEqual(["start:sigterm:1", "start:cleanup-done", "stop:called"]);
      expect(isAlive(startPid!)).toBe(false);
      markPidStopped(startPidFile);
      expect(await tmpEntries(prefix)).toEqual([]);
    }, 10_000);

    it("times out start with controlled timers, escalates SIGTERM to SIGKILL, and quotes daemon.log", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const work = await makeTempDir();
      const readyMarker = path.join(work, "start-ready");
      const eventsFile = path.join(work, "events.log");
      const startPidFile = trackPidFile(path.join(work, "start.pid"));
      const prefix = uniquePrefix("timeout-start");

      const paseo = await writeFakePaseo(
        work,
        `
if (args[0] === "daemon" && args[1] === "start") {
  fs.appendFileSync(${JSON.stringify(eventsFile)}, "start:invoked\\n");
  fs.writeFileSync(${JSON.stringify(startPidFile)}, String(process.pid));
  fs.writeFileSync(path.join(paseoHome, "daemon.log"), "boot line 1\\nstill waiting on port\\n");
  process.on("SIGTERM", () => {
    // Mimic Paseo 0.23.0 printing a generic abort message on SIGTERM while daemon.log has the real detail.
    console.error("Error: The operation was aborted");
    fs.appendFileSync(${JSON.stringify(eventsFile)}, "start:sigterm\\n");
  });
  fs.writeFileSync(${JSON.stringify(readyMarker)}, "1");
  setTimeout(() => process.exit(0), 60000);
} else if (args[0] === "daemon" && args[1] === "stop") {
  fs.appendFileSync(${JSON.stringify(eventsFile)}, "stop:invoked\\n");
  process.exit(0);
}
`,
      );

      const startPromise = startThrowawayDaemon({
        paseo,
        tmpPrefix: prefix,
        signal: new AbortController().signal,
      });
      startPromise.catch(() => {});

      expect(await pollReal(() => fs.existsSync(readyMarker))).toBe(true);
      const startPid = readPidSync(startPidFile)!;

      await vi.advanceTimersByTimeAsync(30_000);
      expect(
        await pollReal(
          () =>
            fs.existsSync(eventsFile) &&
            fs.readFileSync(eventsFile, "utf8").includes("start:sigterm"),
        ),
      ).toBe(true);
      expect(isAlive(startPid)).toBe(true);

      await vi.advanceTimersByTimeAsync(20_000);
      expect(await pollReal(() => !isAlive(startPid))).toBe(true);
      markPidStopped(startPidFile);

      let caught: Error | undefined;
      try {
        await startPromise;
      } catch (error) {
        caught = error as Error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught!.message).toMatch(
        /timed out after 30s[\s\S]*daemon\.log \(last 40 lines\):[\s\S]*still waiting on port/,
      );
      expect(caught!.message).not.toContain("The operation was aborted");

      const events = (await fsp.readFile(eventsFile, "utf8")).trim().split("\n");
      expect(events).toEqual(["start:invoked", "start:sigterm", "stop:invoked"]);
      expect(await tmpEntries(prefix)).toEqual([]);
    }, 10_000);

    it("falls back to daemon-start.log on start timeout when daemon.log does not exist", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const work = await makeTempDir();
      const readyMarker = path.join(work, "start-ready");
      const startPidFile = trackPidFile(path.join(work, "start.pid"));
      const prefix = uniquePrefix("timeout-stderr");

      const paseo = await writeFakePaseo(
        work,
        withDaemonStop(`
if (args[0] === "daemon" && args[1] === "start") {
  fs.writeFileSync(${JSON.stringify(startPidFile)}, String(process.pid));
  console.error("stalled waiting for lock before daemon.log");
  fs.writeFileSync(${JSON.stringify(readyMarker)}, "1");
  setTimeout(() => process.exit(0), 60000);
}
`),
      );

      const startPromise = startThrowawayDaemon({
        paseo,
        tmpPrefix: prefix,
        signal: new AbortController().signal,
      });
      startPromise.catch(() => {});

      expect(await pollReal(() => fs.existsSync(readyMarker))).toBe(true);
      const startPid = readPidSync(startPidFile)!;

      await vi.advanceTimersByTimeAsync(30_000);
      expect(await pollReal(() => !isAlive(startPid))).toBe(true);
      markPidStopped(startPidFile);

      await expect(startPromise).rejects.toThrow(
        /timed out after 30s[\s\S]*daemon-start\.log \(last 40 lines\):[\s\S]*stalled waiting for lock before daemon\.log/,
      );
      expect(await tmpEntries(prefix)).toEqual([]);
    }, 10_000);

    it("cleans up without invoking stop when the paseo executable is missing", async () => {
      const work = await makeTempDir();
      const prefix = uniquePrefix("missing-bin");
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const paseo: PaseoInstall = {
        bin: path.join(work, "does-not-exist"),
        version: "0.0.0-test",
        hashDaemonPassword: (pw) => `fake-hash:${pw}`,
      };

      await expect(
        startThrowawayDaemon({
          paseo,
          tmpPrefix: prefix,
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow(/ENOENT/);

      expect(errSpy).not.toHaveBeenCalled();
      expect(await tmpEntries(prefix)).toEqual([]);
    });

    it("preserves Paseo's failure headline plus 30 log lines without duplicating daemon.log", async () => {
      const work = await makeTempDir();
      const logDir = path.join(work, "collected-logs");
      const eventsFile = path.join(work, "events.log");
      const prefix = uniquePrefix("headline-30");
      const logLines = Array.from(
        { length: 30 },
        (_, i) => `log-line-${String(i + 1).padStart(2, "0")}`,
      );
      const logBody = `${logLines.join("\n")}\n`;

      const paseo = await writeFakePaseo(
        work,
        withDaemonStop(`
if (args[0] === "daemon" && args[1] === "start") {
  const logPath = path.join(paseoHome, "daemon.log");
  const body = ${JSON.stringify(logBody)};
  fs.writeFileSync(logPath, body);
  console.error("Daemon failed to start (exit 1). Logs: " + logPath + "\\n" + body.trimEnd());
  process.exit(1);
} else if (args[0] === "plugin" && args[1] === "logs") {
  fs.appendFileSync(${JSON.stringify(eventsFile)}, "plugin:logs\\n");
  process.exit(0);
}
`),
      );

      let caught: Error | undefined;
      try {
        await startThrowawayDaemon({
          paseo,
          tmpPrefix: prefix,
          signal: new AbortController().signal,
          logDir,
        });
      } catch (error) {
        caught = error as Error;
      }

      expect(caught).toBeInstanceOf(Error);
      expect(caught!.message).toContain("Daemon failed to start (exit 1).");
      expect(caught!.message).toContain("log-line-01");
      expect(caught!.message).toContain("log-line-30");
      expect(caught!.message.split("log-line-30")).toHaveLength(2);
      expect(await fsp.readFile(path.join(logDir, "daemon.log"), "utf8")).toBe(logBody);
      expect(fs.existsSync(path.join(logDir, "plugin-slash-commands.log"))).toBe(false);
      expect(fs.existsSync(eventsFile)).toBe(false);
      expect(await tmpEntries(prefix)).toEqual([]);
    });

    it("preserves the directory, prints quoted recovery instructions, and removes copied credentials when stop fails", async () => {
      const work = await makeTempDir();
      await setupFakeClaudeHome(work);
      const daemonPidFile = trackPidFile(path.join(work, "daemon.pid"));
      const prefix = uniquePrefix("stop-fail");

      // Include a space and apostrophe in the CLI filename to verify safe shell quoting.
      const paseo = await writeFakePaseo(
        work,
        `${fakeDaemonStartAndStatus(fakeDaemonServer({ checkAuth: true, pidFile: daemonPidFile }))}
else if (args[0] === "daemon" && args[1] === "stop") {
  console.error("terminal cleanup not confirmed");
  process.exit(1);
}
`,
        { fileName: "fake paseo's bin.mjs" },
      );

      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const daemon = await startThrowawayDaemon({
        paseo,
        tmpPrefix: prefix,
        signal: new AbortController().signal,
        prepare: async ({ home }) => {
          expect(await copyClaudeCredentials(home)).toBe(true);
        },
      });
      try {
        expect(await daemon.stop()).toBe(false);
        const stderr = errSpy.mock.calls.flat().join("\n");
        expect(stderr).toContain("terminal cleanup not confirmed");
        expect(stderr).toContain(daemon.state.tmp);
        expect(stderr).toContain(`'${paseo.bin.replaceAll("'", "'\\''")}' daemon stop --home`);
        expect(stderr).toContain(`'${daemon.state.paseoHome}'`);
        expect(fs.existsSync(daemon.state.tmp)).toBe(true);
        expect(fs.existsSync(path.join(daemon.state.home, ".claude", ".credentials.json"))).toBe(
          false,
        );
        expect(fs.existsSync(path.join(daemon.state.home, ".claude.json"))).toBe(false);
      } finally {
        await fsp.rm(daemon.state.tmp, { recursive: true, force: true }).catch(() => {});
      }
    });

    it("kills a hung daemon stop with SIGKILL at 35s without waiting a grace period and preserves the sandbox", async () => {
      const work = await makeTempDir();
      const daemonPidFile = trackPidFile(path.join(work, "daemon.pid"));
      const stopReady = path.join(work, "stop-ready");
      const stopPidFile = trackPidFile(path.join(work, "stop.pid"));
      const prefix = uniquePrefix("stop-timeout");

      const paseo = await writeFakePaseo(
        work,
        `${fakeDaemonStartAndStatus(fakeDaemonServer({ checkAuth: true, pidFile: daemonPidFile }))}
else if (args[0] === "daemon" && args[1] === "stop") {
  fs.writeFileSync(${JSON.stringify(stopPidFile)}, String(process.pid));
  process.on("SIGTERM", () => {});
  console.error("stop CLI hung waiting for supervisor");
  fs.writeFileSync(${JSON.stringify(stopReady)}, "1");
  setTimeout(() => process.exit(0), 60000);
}
`,
      );

      const daemon = await startThrowawayDaemon({
        paseo,
        tmpPrefix: prefix,
        signal: new AbortController().signal,
      });

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const stopPromise = daemon.stop();
        expect(await pollReal(() => fs.existsSync(stopReady))).toBe(true);
        const stopPid = readPidSync(stopPidFile)!;

        // 35s deadline sends SIGKILL directly (SIGTERM is trapped above, so SIGTERM would stay alive).
        await vi.advanceTimersByTimeAsync(35_000);
        expect(await pollReal(() => !isAlive(stopPid))).toBe(true);
        markPidStopped(stopPidFile);

        expect(await stopPromise).toBe(false);
        const stderr = errSpy.mock.calls.flat().join("\n");
        expect(stderr).toMatch(
          /paseo daemon stop --force timed out after 35s[\s\S]*daemon-stop\.log \(last 40 lines\):[\s\S]*stop CLI hung waiting for supervisor/,
        );
        expect(stderr).toContain(`preserved ${daemon.state.tmp}`);
        expect(fs.existsSync(daemon.state.tmp)).toBe(true);
      } finally {
        await fsp.rm(daemon.state.tmp, { recursive: true, force: true }).catch(() => {});
      }
    }, 10_000);

    /** A tiny npm package: packed files, an unpacked sentinel, and (optionally) a lockfile. */
    async function writePackageFixture(dir: string, lockfile: boolean): Promise<string | null> {
      await fsp.mkdir(path.join(dir, "lib"));
      await fsp.writeFile(
        path.join(dir, "package.json"),
        JSON.stringify({ name: "fixture", version: "1.0.0", files: ["lib/"] }, null, 2) + "\n",
      );
      await fsp.writeFile(path.join(dir, "lib", "index.js"), "export const x = 1;\n");
      await fsp.writeFile(path.join(dir, "sentinel.txt"), "not packed\n");
      if (!lockfile) return null;
      const lock = '{\n  "name": "fixture",\n  "lockfileVersion": 3,\n  "packages": {}\n}\n';
      await fsp.writeFile(path.join(dir, "package-lock.json"), lock);
      return lock;
    }

    async function startFakeDaemon(work: string, name: string) {
      const daemonPidFile = trackPidFile(path.join(work, `${name}-daemon.pid`));
      const paseo = await writeFakePaseo(
        work,
        withDaemonStop(
          fakeDaemonStartAndStatus(fakeDaemonServer({ checkAuth: true, pidFile: daemonPidFile })),
        ),
      );
      const daemon = await startThrowawayDaemon({
        paseo,
        tmpPrefix: uniquePrefix(name),
        signal: new AbortController().signal,
      });
      return { daemon, daemonPidFile };
    }

    it("packs the plugin into a committed Git source with the lockfile", async () => {
      const work = await makeTempDir();
      const repo = path.join(work, "repo");
      await fsp.mkdir(repo);
      const lock = await writePackageFixture(repo, true);
      const { daemon, daemonPidFile } = await startFakeDaemon(work, "pack");
      try {
        const source = await daemon.packPlugin(repo);
        expect(source.startsWith("file://")).toBe(true);
        const pkgDir = fileURLToPath(source);
        expect(pkgDir.startsWith(daemon.state.tmp + path.sep)).toBe(true);
        const git = (...args: string[]) =>
          execFileSync("git", args, { cwd: pkgDir, encoding: "utf8" }).trim();
        expect(git("rev-parse", "--show-toplevel")).toBe(fs.realpathSync(pkgDir));
        expect(git("status", "--porcelain")).toBe("");
        expect(git("ls-tree", "-r", "--name-only", "HEAD").split("\n").sort()).toEqual([
          "lib/index.js",
          "package-lock.json",
          "package.json",
        ]);
        expect(git("show", "HEAD:package-lock.json") + "\n").toBe(lock);
        // The developer's checkout is untouched.
        expect(fs.existsSync(path.join(repo, ".git"))).toBe(false);
      } finally {
        if (await daemon.stop()) markPidStopped(daemonPidFile);
      }
    });

    it("fails packPlugin when the repository has no lockfile", async () => {
      const work = await makeTempDir();
      const repo = path.join(work, "repo");
      await fsp.mkdir(repo);
      await writePackageFixture(repo, false);
      const { daemon, daemonPidFile } = await startFakeDaemon(work, "nolock");
      try {
        await expect(daemon.packPlugin(repo)).rejects.toThrow(/package-lock\.json/);
      } finally {
        if (await daemon.stop()) markPidStopped(daemonPidFile);
      }
    });

    it("ignores the startup signal in installPlugin and does not kill daemon stop on abort()", async () => {
      const work = await makeTempDir();
      const eventsFile = path.join(work, "events.log");
      const stopEnteredFile = path.join(work, "stop-entered");
      const stopReleaseFile = path.join(work, "stop-release");
      const daemonPidFile = trackPidFile(path.join(work, "daemon.pid"));

      const paseo = await writeFakePaseo(
        work,
        `${fakeDaemonStopHelper()}
const lsCountFile = path.join(paseoHome, "ls-count");
${fakeDaemonStartAndStatus(fakeDaemonServer({ checkAuth: true, pidFile: daemonPidFile }))}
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
    fakeDaemonStop((code) => {
      fs.appendFileSync(${JSON.stringify(eventsFile)}, "stop:completed\\n");
      process.exit(code);
    });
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
      const daemonPid = readPidSync(daemonPidFile);

      try {
        // Aborting the startup signal after startup must not affect installPlugin.
        startupController.abort();
        const installed = await daemon.installPlugin(work);
        expect(installed.status).toBe("running");

        const stopping = daemon.stop();
        const entered = await waitFor(async () => fs.existsSync(stopEnteredFile), {
          timeoutMs: 5_000,
          intervalMs: 15,
        });
        expect(entered).toBe(true);

        // Calling abort() while daemon stop is running must not kill daemon stop.
        expect(await daemon.abort()).toBe(true);
        await fsp.writeFile(stopReleaseFile, "1");
        expect(await stopping).toBe(true);

        const events = await fsp.readFile(eventsFile, "utf8");
        expect(events).toContain("stop:completed");
        expect(events).not.toContain("stop:killed-by-sigterm");
        expect(isAlive(daemonPid!)).toBe(false);
        markPidStopped(daemonPidFile);
        expect(fs.existsSync(daemon.state.tmp)).toBe(false);
      } finally {
        await fsp.writeFile(stopReleaseFile, "1").catch(() => {});
        if (await daemon.stop().catch(() => false)) markPidStopped(daemonPidFile);
      }
    });

    it.each([
      { when: "the child is still running", childExits: false },
      { when: "the child already exited 0", childExits: true },
    ])(
      "abort() releases stdio pipes a grandchild holds when $when",
      async ({ childExits }) => {
        const work = await makeTempDir();
        const daemonPidFile = trackPidFile(path.join(work, "daemon.pid"));
        const childPidFile = path.join(work, "child.pid");
        const grandchildPidFile = trackPidFile(path.join(work, "grandchild.pid"));
        const paseo = await writeFakePaseo(
          work,
          withDaemonStop(`
${fakeDaemonStartAndStatus(fakeDaemonServer({ checkAuth: true, pidFile: daemonPidFile }))}
else if (args[0] === "leave-grandchild") {
  const grandchild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
    detached: true,
    stdio: ["ignore", 1, 2],
  });
  fs.writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));
  fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(grandchild.pid));
  grandchild.unref();
  if (!${childExits}) setTimeout(() => {}, 30000);
}
`),
        );

        const daemon = await startThrowawayDaemon({
          paseo,
          tmpPrefix: uniquePrefix("grandchild-pipe"),
          signal: new AbortController().signal,
        });
        try {
          const inflight = daemon.paseo(["leave-grandchild"]);
          inflight.catch(() => {});
          const grandchildPid = await waitFor(
            async () => {
              const pid = Number(await fsp.readFile(grandchildPidFile, "utf8").catch(() => ""));
              return Number.isInteger(pid) && pid > 0 ? pid : null;
            },
            { timeoutMs: 5_000, intervalMs: 25 },
          );
          expect(grandchildPid).toBeGreaterThan(0);
          if (childExits) {
            const childPid = Number(await fsp.readFile(childPidFile, "utf8"));
            const exited = await waitFor(async () => !isAlive(childPid), {
              timeoutMs: 5_000,
              intervalMs: 25,
            });
            expect(exited).toBe(true);
          }

          const started = Date.now();
          expect(await daemon.abort()).toBe(true);
          await expect(inflight).rejects.toBeInstanceOf(AbortedError);
          // Settled immediately via pipe destruction instead of waiting for the 30s grandchild.
          expect(Date.now() - started).toBeLessThan(3_000);
          expect(isAlive(grandchildPid!)).toBe(true);
        } finally {
          if (await daemon.stop().catch(() => false)) markPidStopped(daemonPidFile);
        }
      },
      20_000,
    );

    it.each([
      { state: "live", killBeforeKeep: false, withCreds: true },
      { state: "already-dead", killBeforeKeep: true, withCreds: false },
    ])(
      "keep mode skips stop, prints unverified details, and writes the password file for a $state daemon",
      async ({ killBeforeKeep, withCreds }) => {
        const work = await makeTempDir();
        if (withCreds) await setupFakeClaudeHome(work);
        const callsFile = path.join(work, "calls.jsonl");
        const daemonPidFile = trackPidFile(path.join(work, "daemon.pid"));
        const paseo = await writeFakePaseo(
          work,
          withDaemonStop(
            fakeDaemonStartAndStatus(fakeDaemonServer({ checkAuth: true, pidFile: daemonPidFile })),
          ),
          { callsFile },
        );

        const daemon = await startThrowawayDaemon({
          paseo,
          tmpPrefix: uniquePrefix(`keep-${killBeforeKeep ? "dead" : "live"}`),
          signal: new AbortController().signal,
          prepare: withCreds
            ? async ({ home }) => {
                expect(await copyClaudeCredentials(home)).toBe(true);
              }
            : undefined,
        });
        const daemonPid = readPidSync(daemonPidFile)!;

        const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
          if (killBeforeKeep) {
            killPid(daemonPid);
            expect(
              await waitFor(async () => !isAlive(daemonPid), {
                timeoutMs: 5_000,
                intervalMs: 25,
              }),
            ).toBe(true);
            markPidStopped(daemonPidFile);
          }

          expect(await daemon.stop({ keep: true })).toBe(true);

          // Only startup's start + status calls ran: no stop and no extra status check.
          expect(readCalls(callsFile).map((c) => c.args.slice(0, 2))).toEqual([
            ["daemon", "start"],
            ["daemon", "status"],
          ]);

          const output = [...logSpy.mock.calls, ...warnSpy.mock.calls].flat().join("\n");
          expect(output).toContain("unverified");
          expect(output).toContain(daemon.state.baseUrl);
          expect(output).toContain(daemon.state.tmp);
          expect(output).toContain(daemon.state.paseoHome);
          expect(output).toContain(`'${paseo.bin}' daemon stop --home '${daemon.state.paseoHome}'`);
          expect(output).not.toContain("left running");
          expect(output).not.toContain(daemon.state.password);

          const pwFile = path.join(daemon.state.tmp, "daemon-password");
          expect(output).toContain(pwFile);
          expect(await fsp.readFile(pwFile, "utf8")).toBe(`${daemon.state.password}\n`);
          expect((await fsp.stat(pwFile)).mode & 0o777).toBe(0o600);

          if (withCreds) {
            expect(output).toContain("contains copied Claude credentials");
          } else {
            expect(output).not.toContain("contains copied Claude credentials");
          }
          expect(isAlive(daemonPid)).toBe(!killBeforeKeep);
        } finally {
          await fsp.rm(daemon.state.tmp, { recursive: true, force: true }).catch(() => {});
        }
      },
    );

    it("reports a keep-mode password write failure without printing the path", async () => {
      const work = await makeTempDir();
      const { daemon } = await startFakeDaemon(work, "keep-pw-fail");
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const pwFile = path.join(daemon.state.tmp, "daemon-password");
        await fsp.mkdir(pwFile);
        expect(await daemon.stop({ keep: true })).toBe(false);
        expect(logSpy.mock.calls.flat().join("\n")).not.toContain("password:");
        expect(errSpy.mock.calls.flat().join("\n")).toContain(`could not write ${pwFile}`);
      } finally {
        await fsp.rm(daemon.state.tmp, { recursive: true, force: true }).catch(() => {});
      }
    });
  });
});
