import { execFileSync, spawn } from "node:child_process";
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
  isGroupAlive,
  killGroup,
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
     * A fake detached worker: writes its pid to `pidFile` (if given), then atomically to `<PASEO_HOME>/worker.pid`, then
     * lingers for `lingerMs` after its supervisor is gone, like the real worker's heartbeat fallback. The
     * supervisor is its parent, or FAKE_SUPERVISOR_PID when spawned through an intermediate process.
     */
    function fakeWorker(opts: { lingerMs: number; pidFile?: string }): string {
      return `
const fs = require("node:fs");
const path = require("node:path");
const parent = Number(process.env.FAKE_SUPERVISOR_PID) || process.ppid;
${opts.pidFile ? `fs.writeFileSync(${JSON.stringify(opts.pidFile)}, String(process.pid));` : ""}
const workerFile = path.join(process.env.PASEO_HOME, "worker.pid");
fs.writeFileSync(workerFile + ".tmp", String(process.pid));
fs.renameSync(workerFile + ".tmp", workerFile);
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
     * It listens only once the worker has written worker.pid, as the real one waits for its worker.
     */
    function fakeSupervisor(opts: {
      checkAuth: boolean;
      workerSrc?: string;
      orphanWorker?: boolean;
    }): string {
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
const listen = () =>
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    fs.writeFileSync(pidFile, JSON.stringify({ pid: process.pid, listen: "127.0.0.1:" + port }));
  });
${
  opts.workerSrc
    ? `const wait = setInterval(() => {
  if (fs.existsSync(path.join(process.env.PASEO_HOME, "worker.pid"))) {
    clearInterval(wait);
    listen();
  }
}, 20);`
    : "listen();"
}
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

    /** A fake CLI script: `script` is an if/else chain, and `paseo daemon stop` runs fakeDaemonStop. */
    const withDaemonStop = (script: string) => `${FAKE_DAEMON_STOP}
${script.trim()}
else if (args[0] === "daemon" && args[1] === "stop") {
  fakeDaemonStop();
  process.exit(0);
}
`;

    async function tmpEntries(prefix: string): Promise<string[]> {
      return (await fsp.readdir(os.tmpdir())).filter((name) => name.startsWith(prefix));
    }

    function uniquePrefix(name: string): string {
      return `paseo-harness-${name}-${process.pid}-${Date.now()}-`;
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

    it("stops the wrapper and supervisor when aborted before paseo.pid exists", async () => {
      const work = await makeTempDir();
      const wrapperPidFile = path.join(work, "wrapper.pid");
      const childPidFile = path.join(work, "child.pid");
      const prefix = uniquePrefix("prepid");

      // No SIGTERM handler: dies on the group SIGTERM. It never writes paseo.pid, so only the group
      // signal can stop it; the checks below that both recorded pids are gone catch a survivor.
      const supervisor = `setTimeout(() => {}, 30000);`;
      const paseo = await writeFakePaseo(
        work,
        withDaemonStop(`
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
}
`),
      );

      const controller = new AbortController();
      const startPromise = startThrowawayDaemon({
        paseo,
        tmpPrefix: prefix,
        signal: controller.signal,
      });
      const spawned = await waitFor(
        async () => fs.existsSync(wrapperPidFile) && fs.existsSync(childPidFile),
        {
          timeoutMs: 5_000,
          intervalMs: 25,
        },
      );
      expect(spawned).toBe(true);
      controller.abort();

      await expect(startPromise).rejects.toBeInstanceOf(AbortedError);
      const wrapperPid = Number(await fsp.readFile(wrapperPidFile, "utf8"));
      const childPid = Number(await fsp.readFile(childPidFile, "utf8"));
      expect(wrapperPid).toBeGreaterThan(0);
      expect(childPid).toBeGreaterThan(0);
      expect(isAlive(wrapperPid)).toBe(false);
      expect(isAlive(childPid)).toBe(false);
      expect(await tmpEntries(prefix)).toEqual([]);
    }, 10_000);

    it("fails fast with the exit code and both log tails when the daemon exits before ready", async () => {
      const work = await makeTempDir();
      const prefix = uniquePrefix("early-exit");
      const paseo = await writeFakePaseo(
        work,
        withDaemonStop(`
if (args[0] === "daemon" && args[1] === "run") {
  fs.appendFileSync(path.join(paseoHome, "daemon.log"), "fatal: invalid config for test\\n");
  console.error("Error: boom\\n    at wrapperFrame (cli.js:1:1)");
  process.exit(1);
}
`),
      );

      const started = Date.now();
      await expect(
        startThrowawayDaemon({ paseo, tmpPrefix: prefix, signal: new AbortController().signal }),
      ).rejects.toThrow(
        /Daemon exited before ready \(code 1\)[\s\S]*daemon\.log[\s\S]*fatal: invalid config for test[\s\S]*daemon-run\.log[\s\S]*at wrapperFrame/,
      );
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(await tmpEntries(prefix)).toEqual([]);
    }, 15_000);

    it("reports and collects wrapper output when the CLI fails before daemon.log exists", async () => {
      const work = await makeTempDir();
      const logDir = path.join(work, "collected-logs");
      const prefix = uniquePrefix("wrapper-exit");
      const paseo = await writeFakePaseo(
        work,
        withDaemonStop(`
if (args[0] === "daemon" && args[1] === "run") {
  console.error("Error: Cannot find module '@getpaseo/server'");
  process.exit(2);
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
      ).rejects.toThrow(
        /\(code 2\)[\s\S]*daemon-run\.log[\s\S]*Cannot find module '@getpaseo\/server'/,
      );
      expect(await fsp.readFile(path.join(logDir, "daemon-run.log"), "utf8")).toContain(
        "Cannot find module",
      );
      expect(fs.existsSync(path.join(logDir, "daemon.log"))).toBe(false);
      expect(await tmpEntries(prefix)).toEqual([]);
    }, 15_000);

    it("copies daemon.log without invoking plugin logs when startup fails with logDir", async () => {
      const work = await makeTempDir();
      const logDir = path.join(work, "collected-logs");
      const eventsFile = path.join(work, "events.log");
      const prefix = uniquePrefix("logdir");

      const paseo = await writeFakePaseo(
        work,
        withDaemonStop(`
if (args[0] === "daemon" && args[1] === "run") {
  fs.writeFileSync(path.join(paseoHome, "daemon.log"), "daemon startup line\\n");
}
${fakeDaemonRun(fakeSupervisor({ checkAuth: false }))}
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

      expect(await fsp.readFile(path.join(logDir, "daemon.log"), "utf8")).toBe(
        "daemon startup line\n",
      );
      expect(fs.existsSync(path.join(logDir, "plugin-slash-commands.log"))).toBe(false);
      expect(fs.existsSync(eventsFile)).toBe(false);
      expect(await tmpEntries(prefix)).toEqual([]);
    });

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
      const paseo = await writeFakePaseo(
        work,
        withDaemonStop(fakeDaemonRun(fakeSupervisor({ checkAuth: true }))),
      );
      return startThrowawayDaemon({
        paseo,
        tmpPrefix: uniquePrefix(name),
        signal: new AbortController().signal,
      });
    }

    it("packs the plugin into a committed Git source with the lockfile", async () => {
      const work = await makeTempDir();
      const repo = path.join(work, "repo");
      await fsp.mkdir(repo);
      const lock = await writePackageFixture(repo, true);
      const daemon = await startFakeDaemon(work, "pack");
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
        await daemon.stop();
      }
    });

    it("fails packPlugin when the repository has no lockfile", async () => {
      const work = await makeTempDir();
      const repo = path.join(work, "repo");
      await fsp.mkdir(repo);
      await writePackageFixture(repo, false);
      const daemon = await startFakeDaemon(work, "nolock");
      try {
        await expect(daemon.packPlugin(repo)).rejects.toThrow(/package-lock\.json/);
      } finally {
        await daemon.stop();
      }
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
        const installed = await daemon.installPlugin(work);
        expect(installed.status).toBe("running");

        const daemonPid = JSON.parse(
          await fsp.readFile(path.join(daemon.state.paseoHome, "paseo.pid"), "utf8"),
        ).pid as number;
        const wrapperPid = Number(await fsp.readFile(wrapperPidFile, "utf8"));
        expect(isAlive(wrapperPid)).toBe(true);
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
        expect(isAlive(daemonPid)).toBe(false);
        expect(isAlive(wrapperPid)).toBe(false);
        expect(fs.existsSync(daemon.state.tmp)).toBe(false);
      } finally {
        await fsp.writeFile(stopReleaseFile, "1").catch(() => {});
        await daemon.stop().catch(() => {});
      }
    });

    it.each([
      { when: "the child is still running", childExits: false },
      { when: "the child already exited 0", childExits: true },
    ])(
      "abort() releases stdio pipes a grandchild holds when $when",
      async ({ childExits }) => {
        const work = await makeTempDir();
        const childPidFile = path.join(work, "child.pid");
        const grandchildPidFile = path.join(work, "grandchild.pid");
        const paseo = await writeFakePaseo(
          work,
          withDaemonStop(`
${fakeDaemonRun(fakeSupervisor({ checkAuth: true }))}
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
        let grandchildPid: number | null = null;
        try {
          const inflight = daemon.paseo(["leave-grandchild"]);
          inflight.catch(() => {});
          grandchildPid = await waitFor(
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
          if (grandchildPid) {
            try {
              process.kill(grandchildPid, "SIGKILL");
            } catch {}
          }
          await daemon.stop().catch(() => {});
        }
      },
      20_000,
    );

    it("waits for the worker reported as workerPid before removing tmp", async () => {
      const work = await makeTempDir();
      const paseo = await writeFakePaseo(
        work,
        withDaemonStop(`
${fakeDaemonRun(fakeSupervisor({ checkAuth: true, workerSrc: fakeWorker({ lingerMs: 1_500 }), orphanWorker: true }))}
`),
      );

      const daemon = await startThrowawayDaemon({
        paseo,
        tmpPrefix: uniquePrefix("worker"),
        signal: new AbortController().signal,
      });
      const workerPid = Number(
        await fsp.readFile(path.join(daemon.state.paseoHome, "worker.pid"), "utf8"),
      );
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
        withDaemonStop(`
${fakeDaemonRun(supervisor)}
`),
      );

      const controller = new AbortController();
      const startPromise = startThrowawayDaemon({
        paseo,
        tmpPrefix: prefix,
        signal: controller.signal,
      });
      startPromise.catch(() => {}); // Asserted below; startup may reject while we poll.
      // The pid file can exist before the worker's write lands, so wait for a real pid.
      const workerPid = await waitFor(
        async () => {
          const pid = Number(await fsp.readFile(workerPidFile, "utf8").catch(() => ""));
          return Number.isInteger(pid) && pid > 0 ? pid : null;
        },
        { timeoutMs: 5_000, intervalMs: 25 },
      );
      controller.abort();
      // Await cleanup first so a timeout can't race afterEach, and a real startup error isn't masked.
      await expect(startPromise).rejects.toBeInstanceOf(AbortedError);
      if (!workerPid) throw new Error("worker never wrote its pid");
      expect(isAlive(workerPid)).toBe(false);
      expect(await tmpEntries(prefix)).toEqual([]);
    }, 20_000);

    it("refreshes a stale workerPid at stop instead of waiting on a reused pid", async () => {
      const work = await makeTempDir();
      const prefix = uniquePrefix("stale-worker");
      // Stands in for an unrelated process that reused the first worker's pid.
      const unrelated = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
        stdio: "ignore",
      });
      try {
        const paseo = await writeFakePaseo(
          work,
          withDaemonStop(`
${fakeDaemonRun(fakeSupervisor({ checkAuth: true }))}
`),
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
        withDaemonStop(`
${fakeDaemonRun(fakeSupervisor({ checkAuth: true }), { wrapperPidFile })}
`),
      );

      const daemon = await startThrowawayDaemon({
        paseo,
        tmpPrefix: uniquePrefix("keep-wrapper"),
        signal: new AbortController().signal,
      });
      const wrapperPid = Number(await fsp.readFile(wrapperPidFile, "utf8"));
      const supervisorPid = JSON.parse(
        await fsp.readFile(path.join(daemon.state.paseoHome, "paseo.pid"), "utf8"),
      ).pid as number;
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        process.kill(wrapperPid, "SIGKILL");
        expect(
          await waitFor(async () => !isAlive(wrapperPid), { timeoutMs: 5_000, intervalMs: 25 }),
        ).toBe(true);
        expect(isAlive(supervisorPid)).toBe(true);

        expect(await daemon.stop({ keep: true })).toBe(true);
        expect(log.mock.calls.flat().join("\n")).toMatch(
          /left running[\s\S]*wrapper exited with signal SIGKILL/,
        );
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
});
