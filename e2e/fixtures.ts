// Shared fixtures for the E2E suite. Run through `npm run test:e2e`, which starts the daemon these attach to.

import { randomUUID } from "node:crypto";
import {
  test as base,
  expect,
  type BrowserContext,
  type Locator,
  type Page,
  type WebSocketRoute,
} from "@playwright/test";
import { createE2EDaemon, type E2EDaemon, type TimelineItem } from "../scripts/lib/e2e-rpc.ts";
import {
  REVIEW_CHANGE_MD,
  reviewChangeExpanded,
  type DaemonClient,
  type DaemonState,
  type RunAgentOptions,
} from "../scripts/lib/paseo-daemon.ts";
import {
  COMPOSER_ATTRS,
  SEL,
  connectAuthenticatedHost,
  createPageErrors,
  installContextGuards,
  installPageGuards,
  isCommandsSettings,
  openAgent,
  openNewWorkspaceComposer,
  openPluginSettings,
} from "../scripts/lib/paseo-ui.ts";
import { assertSandbox, commandFiles, type CommandFiles } from "../scripts/lib/sandbox-files.ts";

export { expect, isCommandsSettings, REVIEW_CHANGE_MD, reviewChangeExpanded, SEL };

interface Agent {
  agentId: string;
  title: string;
}

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

export interface WorkerFixtures {
  daemon: E2EDaemon;
  /** Authenticated host + plugin trust approval, captured once per worker. */
  authState: StorageState;
  /** Shared idle mock agent (`mode: "load-test"`) for tests that don't mutate agent settings. */
  sharedAgent: Agent;
}

export interface TestFixtures {
  reset: void;
  commands: CommandFiles;
  /** Plugin settings, loaded with the Commands section ready. */
  settingsPage: Page;
  /** Creates a mock agent in workspace `main` with a unique title starting with `prefix`. */
  agent: (
    prefix: string,
    opts?: Partial<Pick<RunAgentOptions, "prompt" | "wait" | "waitTimeoutSec">>,
  ) => Promise<Agent>;
  /** Opens an agent created with `agent` and returns its composer. */
  openAgent: (agent: Agent) => Promise<Locator>;
  /** Opens a new-workspace composer in project `demo-app` and returns it. Loads nothing until called. */
  openNewWorkspace: () => Promise<Locator>;
}

// The web UI reaches the daemon as `localhost` even though the host was added as 127.0.0.1.
const LOOPBACK = new Set(["127.0.0.1", "localhost"]);

/**
 * Matches the page's WebSockets to the daemon, for `page.routeWebSocket`: only `ws:`/`wss:` on its
 * loopback host and exact port, so everything else stays with the context guard.
 */
const isDaemonSocket = (port: number) => (url: URL) =>
  (url.protocol === "ws:" || url.protocol === "wss:") &&
  LOOPBACK.has(url.hostname) &&
  url.port === String(port);

/**
 * Install before navigation: Playwright can't route sockets that are already open. Use `hold` and
 * `release` for a slow connection (`hold(filter)` for only some replies), or `block`, `mute` and
 * `unblock` for an outage. Don't mix the two: `unblock` strands held replies, and `release` cancels
 * `mute`.
 */
export async function proxyDaemonSockets(page: Page, port: number) {
  let blocked: false | "refuse" | "hang" = false;
  let replies: "send" | "hold" | "mute" = "send";
  let holds: (reply: string | Buffer) => boolean = () => true;
  let muted = 0;
  const live = new Set<{
    client: WebSocketRoute;
    server: WebSocketRoute;
    held: (string | Buffer)[];
  }>();
  const hanging = new Set<WebSocketRoute>();
  await page.routeWebSocket(isDaemonSocket(port), (client) => {
    if (blocked === "refuse") {
      void client.close();
      return;
    }
    if (blocked === "hang") {
      // Leave the handshake pending so Paseo holds requests instead of failing them.
      hanging.add(client);
      client.onMessage(() => {});
      client.onClose(() => hanging.delete(client));
      return;
    }
    const server = client.connectToServer();
    const pair = { client, server, held: [] as (string | Buffer)[] };
    live.add(pair);
    client.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (replies === "mute") muted++;
      else if (replies === "hold" && holds(message)) pair.held.push(message);
      else client.send(message);
    });
    client.onClose((code, reason) => {
      live.delete(pair);
      void server.close({ code, reason });
    });
    server.onClose((code, reason) => {
      live.delete(pair);
      void client.close({ code, reason });
    });
  });
  return {
    block({ hang = false }: { hang?: boolean } = {}) {
      blocked = hang ? "hang" : "refuse";
      for (const { client, server } of live) {
        void client.close();
        void server.close();
      }
      live.clear();
    },
    mute() {
      replies = "mute";
    },
    muted: () => muted,
    unblock() {
      blocked = false;
      replies = "send";
      for (const client of hanging) void client.close();
      hanging.clear();
    },
    hanging: () => hanging.size,
    hold(filter: typeof holds = () => true) {
      replies = "hold";
      holds = filter;
    },
    hasReplies: () => [...live].some(({ held }) => held.length > 0),
    release() {
      for (const { client, held } of live)
        for (const message of held.splice(0)) client.send(message);
      replies = "send";
    },
  };
}

function daemonState(): DaemonState {
  const raw = process.env.PASEO_E2E_STATE;
  if (!raw) throw new Error("Run E2E tests with npm run test:e2e");
  const state = JSON.parse(raw) as DaemonState;
  assertSandbox(state);
  return state;
}

async function createMockAgent(
  daemon: DaemonClient,
  prefix: string,
  opts: Partial<Pick<RunAgentOptions, "prompt" | "wait" | "waitTimeoutSec">> = {},
): Promise<Agent> {
  const { workspaceId } = daemon.state;
  if (!workspaceId) throw new Error("PASEO_E2E_STATE has no workspaceId");
  const title = `${prefix} ${randomUUID().slice(0, 8)}`;
  const { agentId } = await daemon.runAgent({
    workspaceId,
    provider: "mock",
    mode: "load-test",
    title,
    prompt: "hello",
    waitTimeoutSec: 30,
    ...opts,
  });
  return { agentId, title };
}

export const test = base.extend<TestFixtures, WorkerFixtures>({
  daemon: [
    async ({}, provide) => {
      const { daemon, close } = createE2EDaemon(daemonState());
      try {
        await provide(daemon);
      } finally {
        await close();
      }
    },
    { scope: "worker" },
  ],

  authState: [
    async ({ browser, daemon }, provide) => {
      // Playwright fills in the configured context options (viewport, locale, …) here too.
      const context = await browser.newContext({ serviceWorkers: "block" });
      const errors = createPageErrors();
      let state: StorageState;
      try {
        await installContextGuards(context, { port: daemon.state.port });
        const page = await context.newPage();
        await installPageGuards(page, errors, daemon.state.serverId);
        await connectAuthenticatedHost(page, daemon.state);
        // Visit plugin settings once so the Slash Commands trust approval is saved in storageState.
        await openPluginSettings(page, daemon.state);
        state = await context.storageState();
      } catch (cause) {
        if (!errors.fatal.length) throw cause;
        throw new Error(`Auth setup failed:\n${errors.fatal.join("\n")}`, { cause });
      } finally {
        await context.close();
      }
      expect(errors.fatal, "auth setup page errors or unexpected trust prompts").toEqual([]);
      await provide(state);
    },
    { scope: "worker" },
  ],

  sharedAgent: [
    async ({ daemon }, provide) => {
      await provide(await createMockAgent(daemon, "Shared"));
    },
    { scope: "worker" },
  ],

  commands: async ({ daemon }, provide) => {
    await provide(commandFiles(daemon.state.commandsDir));
  },

  reset: [
    async ({ commands }, provide) => {
      await commands.reset();
      await provide();
    },
    { auto: true },
  ],

  // Overriding `storageState` would launch Chromium for HTTP-only tests via `_setupArtifacts`.
  context: async ({ authState, context, daemon }, provide) => {
    await installContextGuards(context, { port: daemon.state.port });
    await context.setStorageState(authState);
    await provide(context);
  },

  page: async ({ page, reset, daemon }, provide, testInfo) => {
    void reset; // The commands folder must be reset before the page loads.
    const errors = createPageErrors();
    await installPageGuards(page, errors, daemon.state.serverId);
    await provide(page);
    if (errors.console.length) {
      await testInfo.attach("console-errors", {
        body: errors.console.join("\n"),
        contentType: "text/plain",
      });
    }
    expect(errors.fatal, "page errors or unexpected trust prompts").toEqual([]);
  },

  settingsPage: async ({ page, daemon }, provide) => {
    await openPluginSettings(page, daemon.state);
    await provide(page);
  },

  agent: async ({ daemon }, provide) => {
    await provide((prefix, opts) => createMockAgent(daemon, prefix, opts));
  },

  openAgent: async ({ page, daemon }, provide) => {
    await provide((agent) =>
      openAgent(page, { baseUrl: daemon.state.baseUrl, workspace: "main", title: agent.title }),
    );
  },

  openNewWorkspace: async ({ page, daemon }, provide) => {
    await provide(() =>
      openNewWorkspaceComposer(page, { baseUrl: daemon.state.baseUrl, project: "demo-app" }),
    );
  },
});

interface ComposerNode {
  nodeType: number;
  textContent: string | null;
  childNodes: Iterable<ComposerNode>;
  getAttribute?(name: string): string | null;
  contains(node: ComposerNode): boolean;
}

interface PromptEditor extends ComposerNode {
  matches(selector: string): boolean;
  children: Iterable<ComposerNode>;
  ownerDocument: {
    getSelection(): {
      isCollapsed: boolean;
      anchorNode: ComposerNode | null;
      anchorOffset: number;
      focusNode: ComposerNode | null;
      focusOffset: number;
    } | null;
    createRange(): {
      setStart(node: ComposerNode, offset: number): void;
      setEnd(node: ComposerNode, offset: number): void;
      cloneContents(): ComposerNode;
    };
  };
}

// Runs in the page, so Paseo's attribute names come in as an argument. Like Paseo's composer
// helpers, count pill source text and paragraph breaks.
function readComposer(
  nodes: unknown[],
  { checkCaret, attrs }: { checkCaret: boolean; attrs: typeof COMPOSER_ATTRS },
) {
  if (nodes.length > 1) throw new Error("Multiple visible composers");
  const editor = nodes[0] as PromptEditor | undefined;
  if (!editor?.matches(`[${attrs.editor}]`)) return null;
  const textOf = (node: ComposerNode): string => {
    if (node.nodeType === 3) return node.textContent ?? "";
    return node.getAttribute?.(attrs.tokenSource) ?? Array.from(node.childNodes, textOf).join("");
  };
  const lines = Array.from(editor.children);
  const sources = lines.map(textOf);
  const text = sources.join("\n");
  if (!checkCaret) return text;

  const selection = editor.ownerDocument.getSelection();
  if (!selection?.isCollapsed || !selection.anchorNode || !selection.focusNode) return null;
  const offsetOf = (node: ComposerNode, offset: number) => {
    if (!editor.contains(node)) return null;
    const index = node === editor ? offset : lines.findIndex((line) => line.contains(node));
    const start = sources.slice(0, index).reduce((sum, source) => sum + source.length + 1, 0);
    if (node === editor) return Math.min(start, text.length);
    const line = lines[index];
    if (!line) return null;
    const before = editor.ownerDocument.createRange();
    before.setStart(line, 0);
    before.setEnd(node, offset);
    return start + textOf(before.cloneContents()).length;
  };
  const anchor = offsetOf(selection.anchorNode, selection.anchorOffset);
  const focus = offsetOf(selection.focusNode, selection.focusOffset);
  return anchor === text.length && focus === text.length;
}

export async function expectComposerText(
  composer: Locator,
  expected: string,
  options?: { timeout?: number },
) {
  const args = { checkCaret: false, attrs: COMPOSER_ATTRS };
  await expect.poll(() => composer.evaluateAll(readComposer, args), options).toBe(expected);
}

export async function expectCaretAtEnd(composer: Locator) {
  const args = { checkCaret: true, attrs: COMPOSER_ATTRS };
  await expect.poll(() => composer.evaluateAll(readComposer, args)).toBe(true);
}

/** Text of each `user_message` in an agent's timeline, oldest first. */
export async function userMessages(daemon: E2EDaemon, agentId: string): Promise<string[]> {
  return (await daemon.agentTimeline(agentId))
    .filter((item: TimelineItem) => item.type === "user_message")
    .map((item) => item.text ?? "");
}

/** Count of agents the daemon knows about (including archived and background). */
export async function agentCount(daemon: E2EDaemon): Promise<number> {
  return (await daemon.listAgents()).length;
}

/** Markdown for a command file. */
export function commandMd(description: string, template: string): string {
  return `---\ndescription: ${description}\n---\n${template}\n`;
}

export const PROBE_MD = commandMd("Check a file", "Check  $ARGUMENTS\n\nThen report.");

/** A command whose preset differs from the mock provider's defaults. */
export const PRESET_MD = `---
description: Review with a preset
paseo-provider: mock
paseo-model: ten-second-stream
paseo-mode: approval-test
paseo-thinking: high
---
Review $ARGUMENTS
`;
