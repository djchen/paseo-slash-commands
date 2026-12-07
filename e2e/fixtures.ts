// Shared fixtures for the E2E suite. Run through `npm run test:e2e`, which starts the daemon these attach to.

import { randomUUID } from "node:crypto";
import { test as base, expect, type Locator, type Page } from "@playwright/test";
import {
  REVIEW_CHANGE_MD,
  attachDaemon,
  type DaemonClient,
  type DaemonState,
  type RunAgentOptions,
  type TimelineItem,
} from "../scripts/lib/paseo-daemon.ts";
import {
  SEL,
  connectAuthenticatedHost,
  createPageErrors,
  installContextGuards,
  installPageGuards,
  openAgent,
  openPluginSettings,
} from "../scripts/lib/paseo-ui.ts";
import { commandFiles, sandboxPaths, writeComposerSettings, type CommandFiles } from "../scripts/lib/sandbox-files.ts";

export { expect, REVIEW_CHANGE_MD, SEL };

export interface Agent {
  agentId: string;
  title: string;
}

export interface WorkerFixtures {
  daemon: DaemonClient;
  /** Commands folder and plugin settings folder, derived from the canonical run root. */
  sandbox: { commandsDir: string; pluginSettingsDir: string };
}

export interface TestFixtures {
  /** Values for the plugin's `composer` host settings, applied before the page loads. */
  hostSettings: Record<string, unknown>;
  reset: void;
  commands: CommandFiles;
  /** Plugin settings, loaded with the Commands section ready. */
  settingsPage: Page;
  /** Creates a mock agent in workspace `main` with a unique title starting with `prefix`. */
  agent: (prefix: string, opts?: Partial<Pick<RunAgentOptions, "prompt" | "wait" | "waitTimeout">>) => Promise<Agent>;
  /** Opens an agent created with `agent` and returns its composer. */
  openAgent: (agent: Agent) => Promise<Locator>;
}

function daemonState(): DaemonState {
  const raw = process.env.PASEO_E2E_STATE;
  if (!raw) throw new Error("Run E2E tests with npm run test:e2e");
  return JSON.parse(raw) as DaemonState;
}

export const test = base.extend<TestFixtures, WorkerFixtures>({
  daemon: [
    async ({}, use) => {
      await use(attachDaemon(daemonState()));
    },
    { scope: "worker" },
  ],

  sandbox: [
    async ({ daemon }, use) => {
      const { commandsDir, pluginSettingsDir } = sandboxPaths(daemon.state);
      await use({ commandsDir, pluginSettingsDir });
    },
    { scope: "worker" },
  ],

  hostSettings: [{}, { option: true }],

  commands: async ({ sandbox }, use) => {
    await use(commandFiles(sandbox.commandsDir));
  },

  reset: [
    async ({ commands, sandbox, hostSettings }, use) => {
      await commands.reset();
      await writeComposerSettings(sandbox.pluginSettingsDir, hostSettings);
      await use();
    },
    { auto: true },
  ],

  context: async ({ context, daemon }, use) => {
    // Before any page exists, so the guards cover every request and socket.
    await installContextGuards(context, { port: daemon.state.port });
    await use(context);
  },

  page: async ({ page, daemon, reset }, use, testInfo) => {
    void reset; // Files and settings must be in place before the page loads.
    const errors = createPageErrors();
    await installPageGuards(page, errors);
    await connectAuthenticatedHost(page, daemon.state);
    await use(page);
    if (errors.console.length) {
      await testInfo.attach("console-errors", { body: errors.console.join("\n"), contentType: "text/plain" });
    }
    expect(errors.fatal, "page errors or unexpected trust prompts").toEqual([]);
  },

  settingsPage: async ({ page, daemon }, use) => {
    await openPluginSettings(page, daemon.state);
    await expect(page.getByRole("button", { name: "New command", exact: true })).toBeVisible();
    await use(page);
  },

  agent: async ({ daemon }, use) => {
    const { workspaceId } = daemon.state;
    if (!workspaceId) throw new Error("PASEO_E2E_STATE has no workspaceId");
    await use(async (prefix, opts = {}) => {
      const title = `${prefix} ${randomUUID().slice(0, 8)}`;
      const { agentId } = await daemon.runAgent({
        workspaceId,
        provider: "mock",
        mode: "load-test",
        title,
        prompt: "hello",
        waitTimeout: "30s",
        ...opts,
      });
      return { agentId, title };
    });
  },

  openAgent: async ({ page, daemon }, use) => {
    await use((agent) => openAgent(page, { baseUrl: daemon.state.baseUrl, workspace: "main", title: agent.title }));
  },
});

/** Text of each `user_message` in an agent's timeline, oldest first. */
export async function userMessages(daemon: DaemonClient, agentId: string): Promise<string[]> {
  return (await daemon.agentTimeline(agentId))
    .filter((item: TimelineItem) => item.type === "user_message")
    .map((item) => item.text ?? "");
}

/** Count of agents the daemon knows about (`paseo ls --json`). */
export async function agentCount(daemon: DaemonClient): Promise<number> {
  const agents = await daemon.paseoJson<unknown[]>(["ls", "--all"]);
  return agents.length;
}

/** Markdown for a command file. */
export function commandMd(description: string, template: string): string {
  return `---\ndescription: ${description}\n---\n${template}\n`;
}
