// Playwright helpers for Paseo's web UI, shared by the screenshot script and the E2E suite.
// All Paseo-owned locators live in SEL: fix them here when Paseo's UI changes.

import type { BrowserContext, Locator, Page } from "@playwright/test";
import { errorMessage } from "../../shared/errors.ts";
import { PLUGIN_ID } from "./paseo-daemon.ts";

/** Attributes in Paseo's composer DOM, for code that runs in the page and can't use locators. */
export const COMPOSER_ATTRS = {
  editor: "data-prompt-editor",
  /** A pill's source text, which can differ from its label. */
  tokenSource: "data-token-source",
};

/** Locators most likely to drift with Paseo UI changes. Each must match at most one element. */
export const SEL = {
  // "Add host" also labels the client-hosts row button; the testID is unique.
  addHostButton: (page: Page) => page.getByTestId("settings-add-host"),
  addHostDirect: (page: Page) => page.getByTestId("add-host-method-direct"),
  directHostInput: (page: Page) => page.getByTestId("direct-host-input"),
  directPortInput: (page: Page) => page.getByTestId("direct-port-input"),
  directPasswordInput: (page: Page) => page.getByTestId("direct-password-input"),
  directConnectButton: (page: Page) => page.getByRole("button", { name: "Connect", exact: true }),
  skipSetupButton: (page: Page) => page.getByRole("button", { name: "Skip setup" }),
  pluginTrustAllow: (root: Page | Locator) => root.getByTestId("plugin-execution-approval-allow"),
  pluginTrustSheet: (page: Page, serverId: string) => {
    const id = escapeRegExp(serverId);
    return page
      .getByTestId("plugin-execution-approval")
      .filter({
        has: page.getByTestId("plugin-execution-approval-plugin").filter({
          hasText: new RegExp(`^Slash Commands \\(${escapeRegExp(PLUGIN_ID)}\\)$`),
          visible: true,
        }),
      })
      .filter({
        has: page.getByTestId("plugin-execution-approval-host").filter({
          hasText: new RegExp(`^(?:${id}|\\S.* \\(${id}\\))$`),
          visible: true,
        }),
      });
  },
  pluginHeader: (page: Page) => page.getByText("Slash Commands", { exact: true }),
  settingsSearch: (page: Page) => page.getByPlaceholder("Search", { exact: true }),
  editorBody: (page: Page) => page.getByText("Template", { exact: true }),
  sidebarProject: (page: Page, name: string) =>
    page.getByTestId(/^sidebar-project-row-/).filter({ hasText: name }),
  sidebarNewWorkspace: (row: Locator) => row.getByTestId(/^sidebar-project-new-worktree-/),
  sidebarWorkspace: (page: Page, name: string) =>
    page
      .getByTestId(/^sidebar-workspace-title-/)
      .filter({ hasText: new RegExp(`^${escapeRegExp(name)}$`) }),
  workspaceNewTab: (page: Page) =>
    page.getByTestId("workspace-new-tab-button").filter({ visible: true }),
  workspaceNewAgent: (page: Page) => page.getByTestId("workspace-new-tab-menu-agent"),
  activeDraftTab: (page: Page) =>
    page
      .getByTestId(/^workspace-tab-draft_/)
      .and(page.locator('[aria-selected="true"]'))
      .filter({ visible: true }),
  /** An agent's tab in its workspace; agent titles must be unique. */
  agentTab: (page: Page, title: string) => page.getByRole("button", { name: title, exact: true }),
  /** The visible composer input, on the new-workspace page or an agent (desktop or compact). */
  composerInput: (page: Page) =>
    page.getByRole("textbox", { name: "Message agent..." }).filter({ visible: true }),
  /** The command or file pill standing for `source` in a composer. */
  composerPill: (composer: Locator, source: string) =>
    composer.locator(`[${COMPOSER_ATTRS.tokenSource}=${JSON.stringify(source)}]`),
  composerBox: (page: Page) =>
    page.getByTestId("message-input-root").filter({ visible: true }).first(),
  /** The composer's attachment menu button ("Add attachment"). */
  attachButton: (page: Page) =>
    page.getByTestId("message-input-attach-button").filter({ visible: true }),
  /** The attachment menu's "Add image" item, which opens a file chooser on web. */
  attachImageItem: (page: Page) => page.getByRole("menuitem", { name: "Add image", exact: true }),
  /** Image attachment pills in the visible composer. */
  imageAttachments: (page: Page) =>
    page.getByTestId("composer-image-attachment-pill").filter({ visible: true }),
  /** The composer toolbar's Commands button, which opens the slash command picker. */
  commandsButton: (page: Page) => page.getByRole("button", { name: "Commands", exact: true }),
  /** The slash command picker dialog, with or without commands (found by its title). */
  slashCommandPicker: (page: Page) =>
    page.getByRole("dialog").filter({ has: page.getByText("Slash Commands", { exact: true }) }),
  /** Present below 600px wide, where composer items move into a sheet and modals become sheets. */
  compactShell: (page: Page) => page.getByTestId("compact-shell"),
  /** A Paseo bottom sheet in compact layout. */
  bottomSheet: (page: Page) => page.getByRole("slider", { name: "Bottom Sheet", exact: true }),
  /** The compact composer's model button, which opens the sheet holding its toolbar items. */
  compactComposerSettings: (page: Page) => page.getByRole("button", { name: /^Select model/ }),
  /**
   * The compact settings sheet's selected values. Its text also lists every option and the saved
   * profiles, so matching a label there doesn't show that it's selected.
   */
  compactModel: (page: Page, label: string) =>
    SEL.bottomSheet(page).getByRole("button", { name: `Select model (${label})`, exact: true }),
  compactThinking: (page: Page, label: string) =>
    SEL.bottomSheet(page).getByLabel(`Select thinking option (${label})`, { exact: true }),
  compactMode: (page: Page, label: string) =>
    SEL.bottomSheet(page).getByRole("radio", { name: label, exact: true }),
  compactCommandsButton: (page: Page) =>
    SEL.bottomSheet(page).getByRole("button", { name: "Commands", exact: true }),
  /** The slash command picker as a compact-layout sheet. */
  slashCommandSheet: (page: Page) =>
    SEL.bottomSheet(page).filter({ has: page.getByText("Slash Commands", { exact: true }) }),
  /** A compact sheet's Close button. */
  sheetClose: (sheet: Locator) => sheet.getByRole("button", { name: "Close", exact: true }),
  slashCommandShortcut: (picker: Locator) => picker.getByText(/^(?:Ctrl\+Alt\+|⌥⌘)\/$/),
  slashCommandSearch: (page: Page) => page.getByLabel("Search slash commands", { exact: true }),
  /** The picker's live status: the highlighted command, or why nothing is highlighted. */
  slashCommandStatus: (page: Page) =>
    page
      .getByRole("dialog")
      .filter({ has: SEL.slashCommandSearch(page) })
      .getByRole("status"),
  /**
   * A picker row, named `/name` or `/name, description`, or in arguments mode
   * `/name, arguments: …` or `/name, no arguments`.
   */
  slashCommandRow: (page: Page, name: string) =>
    page
      .getByRole("dialog")
      .filter({ has: SEL.slashCommandSearch(page) })
      .getByRole("button", { name: new RegExp(`^/${escapeRegExp(name)}(,|$)`) }),
  /** A picker row's → button, which starts `/name ` in the search field. */
  addArgumentsButton: (page: Page, name: string) =>
    page
      .getByRole("dialog")
      .filter({ has: SEL.slashCommandSearch(page) })
      .getByRole("button", { name: `Add arguments to /${name}`, exact: true }),
  /** The picker's Manage commands button (empty-state button or list footer). */
  manageCommandsButton: (page: Page) =>
    SEL.slashCommandPicker(page).getByRole("button", { name: "Manage commands", exact: true }),
  commandCenterInput: (page: Page) =>
    page.getByTestId("command-center-input").filter({ visible: true }),
  commandCenterResults: (page: Page) =>
    page.getByTestId("command-center-results").filter({ visible: true }),
  commandCenterSlashCommand: (page: Page) =>
    SEL.commandCenterResults(page).getByRole("button", { name: /^Insert slash command\b/ }),
  autocomplete: (page: Page) =>
    page.getByTestId("composer-autocomplete-popover").filter({ visible: true }).first(),
  /** Toasts and timeline messages render as plain text. */
  text: (page: Page, text: string) => page.getByText(text, { exact: true }),
};

/** Console errors that are expected noise from the web UI probing other endpoints. */
const IGNORED_CONSOLE: readonly RegExp[] = [
  /:6767\b/,
  /ERR_FAILED/,
  /WebSocket/i,
  /Failed to load resource/,
];

export interface PageErrors {
  /** Page errors and unexpected trust prompts. */
  fatal: string[];
  /** Console errors not matching IGNORED_CONSOLE. */
  console: string[];
}

export function createPageErrors(): PageErrors {
  return { fatal: [], console: [] };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function visible(locator: Locator, label: string, timeout = 15_000): Promise<Locator> {
  try {
    await locator.waitFor({ state: "visible", timeout });
  } catch (error) {
    throw new Error(
      `timed out waiting for ${label}: ${error instanceof Error ? error.message.split("\n")[0] : error}`,
      { cause: error },
    );
  }
  return locator;
}

/**
 * Allows HTTP(S) and WebSocket traffic only to this daemon (127.0.0.1 and localhost on `port`, which
 * the web UI uses interchangeably) and aborts everything else, including the user's real daemon on
 * :6767. Call before any page exists; routes miss service-worker traffic, so create the context with
 * `serviceWorkers: "block"`.
 */
export async function installContextGuards(
  context: BrowserContext,
  { port }: { port: number },
): Promise<void> {
  const blocked = (url: URL) => {
    if (!/^(https?|wss?):$/.test(url.protocol)) return false;
    return !(
      (url.hostname === "127.0.0.1" || url.hostname === "localhost") &&
      url.port === String(port)
    );
  };
  await context.routeWebSocket(blocked, (ws) => ws.close());
  // shortcut: context.route() checks initial request URLs only, not HTTP 3xx redirect hops
  // (avoiding proxying every allowed daemon request through route.fetch({ maxRedirects: 0 }));
  // acceptable because the only allowed origin is our own local throwaway daemon.
  await context.route(blocked, (route) => route.abort());
}

/**
 * Dismisses "Skip setup", approves only this plugin's trust prompt, and records errors. Await it once
 * on each page right after creating it and before navigating.
 */
export async function installPageGuards(
  page: Page,
  errors: PageErrors,
  serverId: string,
): Promise<void> {
  if (!serverId.trim()) throw new Error("Missing sandbox server ID");
  await page.addLocatorHandler(SEL.pluginTrustAllow(page), async () => {
    // The display name loads late. Keep both identities in the click locator through retries.
    try {
      await SEL.pluginTrustAllow(SEL.pluginTrustSheet(page, serverId)).click({ timeout: 10_000 });
    } catch (error) {
      // Throwing from a locator handler crashes the run.
      errors.fatal.push(
        `could not approve plugin trust prompt; expected Slash Commands on ${serverId}: ${errorMessage(error)}`,
      );
    }
  });
  await page.addLocatorHandler(SEL.skipSetupButton(page), async (button) => {
    await button.click();
  });
  page.on("pageerror", (error) => errors.fatal.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const text = message.text();
    if (IGNORED_CONSOLE.some((re) => re.test(text))) return;
    errors.console.push(text);
  });
}

/** Adds the daemon as a direct, password-authenticated host in the web UI. */
export async function connectAuthenticatedHost(
  page: Page,
  { baseUrl, port, password }: { baseUrl: string; port: number; password: string },
): Promise<void> {
  await page.goto(`${baseUrl}/settings/hosts`);
  await (await visible(SEL.addHostButton(page), "Add host button", 30_000)).click();
  await (await visible(SEL.addHostDirect(page), "Direct connection method")).click();
  await (await visible(SEL.directHostInput(page), "Direct host input")).fill("127.0.0.1");
  await (await visible(SEL.directPortInput(page), "Direct port input")).fill(String(port));
  await (await visible(SEL.directPasswordInput(page), "Direct password input")).fill(password);
  await (await visible(SEL.directConnectButton(page), "Connect button")).click();
  await SEL.directPasswordInput(page).waitFor({ state: "hidden", timeout: 20_000 });
}

function pluginSettingsPath(serverId: string): string {
  return `/plugins/hosts/${encodeURIComponent(serverId)}/${PLUGIN_ID}/commands`;
}

export const isCommandsSettings = (serverId: string) => (url: URL) =>
  url.pathname === pluginSettingsPath(serverId);

/** Wait for the plugin itself to render before checking the final route. */
export async function openPluginSettings(
  page: Page,
  { baseUrl, serverId }: { baseUrl: string; serverId: string },
): Promise<void> {
  await page.goto(`${baseUrl}${pluginSettingsPath(serverId)}`);
  await visible(
    page.getByRole("button", { name: "New command", exact: true }),
    "New command button",
    30_000,
  );
  if (!isCommandsSettings(serverId)(new URL(page.url()))) {
    throw new Error(`landed on ${page.url()}, expected ${pluginSettingsPath(serverId)}`);
  }
}

/** Opens the new-workspace composer for `project` from the sidebar; resolves once the Commands button shows. */
export async function openNewWorkspaceComposer(
  page: Page,
  { baseUrl, project }: { baseUrl: string; project: string },
): Promise<Locator> {
  await page.goto(baseUrl);
  const row = await visible(
    SEL.sidebarProject(page, project),
    `sidebar project "${project}"`,
    30_000,
  );
  await row.hover();
  await (
    await visible(SEL.sidebarNewWorkspace(row), 'sidebar "+" (new workspace) button', 5_000)
  ).click();
  const composer = await visible(SEL.composerInput(page), "new-workspace composer");
  await visible(SEL.commandsButton(page), "Commands button");
  return composer;
}

/** Opens `workspace` from the sidebar. */
async function openWorkspace(
  page: Page,
  { baseUrl, workspace }: { baseUrl: string; workspace: string },
): Promise<void> {
  await page.goto(baseUrl);
  await (
    await visible(SEL.sidebarWorkspace(page, workspace), `sidebar workspace "${workspace}"`, 30_000)
  ).click();
}

/** Opens the agent titled `title` in `workspace`; resolves with its composer. */
export async function openAgent(
  page: Page,
  { baseUrl, workspace, title }: { baseUrl: string; workspace: string; title: string },
): Promise<Locator> {
  await openWorkspace(page, { baseUrl, workspace });
  await (await visible(SEL.agentTab(page, title), `agent tab "${title}"`, 30_000)).click();
  return visible(SEL.composerInput(page), "agent composer", 30_000);
}

/** Opens a new agent draft in `workspace` and returns its composer. */
export async function openWorkspaceDraft(
  page: Page,
  options: { baseUrl: string; workspace: string },
): Promise<Locator> {
  await openWorkspace(page, options);
  await (await visible(SEL.workspaceNewTab(page), "new tab button")).click();
  await (await visible(SEL.workspaceNewAgent(page), "new tab → Agent")).click();
  await visible(SEL.activeDraftTab(page), "new agent draft tab");
  return visible(SEL.composerInput(page), "draft composer");
}
