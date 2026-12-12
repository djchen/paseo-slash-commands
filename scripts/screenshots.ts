// Regenerates the README screenshots in docs/images/ and the registry listing images in
// docs/listing/ against a throwaway Paseo daemon.
// Dev-only (Node 24+): see the "update-screenshots" project skill and README → Development.
//
//   npm run screenshots                         # all; autocomplete and listing-run need Claude credentials
//   npm run screenshots -- --skip-agent         # skip the Haiku turn, autocomplete, and listing-run
//                                               # (editor still needs the Claude CLI; it's skipped without it)
//   npm run screenshots -- --only settings      # one image (repeatable)
//   npm run screenshots -- --keep               # leave the daemon running for debugging

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium, expect, type Browser, type Locator, type Page } from "@playwright/test";
import {
  AbortedError,
  PLUGIN_ID,
  REVIEW_PANEL_MD,
  copyClaudeCredentials,
  resolvePaseo,
  startThrowawayDaemon,
  waitFor,
  type Daemon,
} from "./lib/paseo-daemon.ts";
import {
  LISTING_CANVAS,
  compositionHtml,
  type CloseUp,
  type Composition,
  type Picture,
} from "./lib/listing.ts";
import {
  SEL,
  connectAuthenticatedHost,
  createPageErrors,
  installContextGuards,
  installPageGuards,
  openAgent,
  openNewWorkspaceComposer,
  openPluginSettings,
  openWorkspace,
  visible,
} from "./lib/paseo-ui.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IMAGES_DIR = path.join(REPO_ROOT, "docs", "images");
const DEBUG_PREFIX = "paseo-screens-debug-";
const DEFAULT_PROVIDER = "claude/claude-haiku-5-5";
const VIEWPORT = { width: 1440, height: 900 };
/** For `autocomplete`, so its crop matches the proportions of `new-agent` beside it in the README. */
const NARROW_VIEWPORT = { width: 960, height: 720 };
const REDACTED_HOST = "localhost";
const AGENT_TITLE = "Empty-array average";
/**
 * The bootstrap turn. Full-window listing shots show it, so it reads like real work. It names the
 * code instead of asking the agent to open it: default mode would stop for permission to read.
 */
const AGENT_PROMPT =
  "average([]) in math.js divides by zero and returns NaN. Should it throw or return a default? Answer in two sentences, without opening files.";

/**
 * Registry listing images: 16:10, composed around full-window captures. Not in the npm package;
 * `media` in paseo-plugin.json links them on raw.githubusercontent.com from `main`.
 */
const LISTING_DIR = path.join(REPO_ROOT, "docs", "listing");
const LISTING_VIEWPORT = { width: 1280, height: 800 };

/** Capture manifest, in capture order. `listing-*` shots publish to docs/listing/. */
const SHOTS = [
  "settings",
  "editor",
  "listing-write",
  // Before any shot that opens a draft agent tab, so the cover's tab strip shows only the agent.
  "listing-run",
  "new-agent",
  "expand",
  "autocomplete",
] as const;
type ShotName = (typeof SHOTS)[number];
/** Shots that need the bootstrap agent turn. */
const AGENT_SHOTS: readonly ShotName[] = ["autocomplete", "listing-run"];

function outputPath(name: ShotName): string {
  return name.startsWith("listing-")
    ? path.join(LISTING_DIR, `${name.slice("listing-".length)}.png`)
    : path.join(IMAGES_DIR, `${name}.png`);
}

/** Seeded labels that may be visible in shots: the repo folder, its branch/workspace title, and the git author. */
const FIXTURE_LABELS = ["demo-app", "main", "demo"];

// ---------------------------------------------------------------------------
// CLI

interface Options {
  selected: ShotName[];
  /** The shots named with `--only`: a missing Claude CLI fails these instead of skipping them. */
  only: readonly ShotName[];
  provider: string;
  inheritAnthropicEnv: boolean;
  keep: boolean;
}

function usage(): string {
  return `Usage: npm run screenshots -- [options]

Options:
  --only <name>             Capture only this screenshot (repeatable): ${SHOTS.join(" | ")}
  --skip-agent              Skip the provider bootstrap turn, autocomplete, and listing-run.
                            editor still needs the Claude CLI installed (no credentials) to
                            offer Claude and an Opus model; without it, editor is skipped
  --provider <claude/model> Claude model for the bootstrap agent (default: ${DEFAULT_PROVIDER})
  --inherit-anthropic-env   Forward ambient ANTHROPIC_* vars (e.g. custom API gateways)
  --keep                    Don't clean up; leave the throwaway daemon running
  -h, --help                Show this help`;
}

function parseCli(argv: string[]): Options {
  const { values } = parseArgs({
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
  if (values.help) {
    console.log(usage());
    process.exit(0);
  }
  const only = values.only ?? [];
  for (const name of only) {
    if (!(SHOTS as readonly string[]).includes(name)) {
      throw new Error(`Unknown --only value "${name}". Expected one of: ${SHOTS.join(", ")}`);
    }
  }
  const needsAgent = only.filter((name) => AGENT_SHOTS.includes(name as ShotName));
  if (values["skip-agent"] && needsAgent.length) {
    throw new Error(`--only ${needsAgent.join(", ")} needs the agent; drop --skip-agent.`);
  }
  if (!/^claude\/[\w.:[\]-]+$/.test(values.provider)) {
    throw new Error(
      `--provider must be a Claude model like "${DEFAULT_PROVIDER}", got "${values.provider}"`,
    );
  }
  const selected = SHOTS.filter((name) => only.length === 0 || only.includes(name));
  return {
    selected: values["skip-agent"]
      ? selected.filter((name) => !AGENT_SHOTS.includes(name))
      : selected,
    only: only as ShotName[],
    provider: values.provider,
    inheritAnthropicEnv: values["inherit-anthropic-env"],
    keep: values.keep,
  };
}

// ---------------------------------------------------------------------------
// State, signals, and cleanup

const controller = new AbortController();
const pageErrors = createPageErrors();
const run: {
  opts: Options | null;
  daemon: Daemon | null;
  browser: Browser | null;
  page: Page | null;
  step: string;
  outDir: string | null;
} = { opts: null, daemon: null, browser: null, page: null, step: "preflight", outDir: null };

let cleanupPromise: Promise<boolean> | null = null;

function cleanup(): Promise<boolean> {
  cleanupPromise ??= (async () => {
    let ok = true;
    if (run.browser) {
      await run.browser
        .close()
        .catch((error: unknown) => console.error(`cleanup: closing browser failed: ${error}`));
    }
    if (run.daemon) ok = await run.daemon.stop({ keep: run.opts?.keep ?? false });
    if (run.outDir) await fsp.rm(run.outDir, { recursive: true, force: true }).catch(() => {});
    return ok;
  })();
  return cleanupPromise;
}

let interrupted: NodeJS.Signals | null = null;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    // The first signal unwinds main(), which owns cleanup; later ones are ignored so cleanup finishes.
    if (interrupted) return;
    interrupted = signal;
    console.error(`\nReceived ${signal}, cleaning up…`);
    controller.abort();
    void run.daemon?.abort();
    void run.browser?.close().catch(() => {});
  });
}

// `reason`, not `error`: this is an uncaughtException/unhandledRejection handler, not a Node-style callback.
function fatal(reason: unknown): void {
  if (interrupted) return;
  console.error(
    `\nScreenshots crashed at step "${run.step}": ${reason instanceof Error ? reason.stack : reason}`,
  );
  void cleanup().finally(() => process.exit(1));
}
process.on("uncaughtException", fatal);
process.on("unhandledRejection", fatal);

// ---------------------------------------------------------------------------
// Setup

async function setup(opts: Options): Promise<void> {
  const paseo = await resolvePaseo();
  console.log(`Using Paseo ${paseo.version} (${paseo.bin})`);
  run.outDir = await fsp.mkdtemp(path.join(os.tmpdir(), "paseo-screens-out-"));

  let wantAgent = opts.selected.some((name) => AGENT_SHOTS.includes(name));
  const passEnv = wantAgent
    ? [
        "CLAUDE_CODE_OAUTH_TOKEN",
        "ANTHROPIC_API_KEY",
        ...(opts.inheritAnthropicEnv
          ? Object.keys(process.env).filter((key) => key.startsWith("ANTHROPIC_"))
          : []),
        // Claude Code's macOS Keychain lookup is keyed to the login user.
        ...(process.platform === "darwin" ? ["USER"] : []),
      ]
    : [];

  run.step = "daemon-start";
  run.daemon = await startThrowawayDaemon({
    paseo,
    tmpPrefix: "paseo-screens-",
    signal: controller.signal,
    passEnv,
    commands: { "review-panel.md": REVIEW_PANEL_MD },
    usage: false,
    log: (msg) => console.log(msg),
    async prepare({ home }) {
      if (!wantAgent) return;
      run.step = "credentials";
      if (!(await copyClaudeCredentials(home, { inheritAnthropicEnv: opts.inheritAnthropicEnv }))) {
        opts.selected = opts.selected.filter((name) => !AGENT_SHOTS.includes(name));
        if (opts.selected.length === 0) {
          throw new Error(
            `${AGENT_SHOTS.join(" and ")} require CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY, or a local Claude Code login.`,
          );
        }
        console.warn(
          "warning: no CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY, or local Claude Code login found; behaving as --skip-agent",
        );
        wantAgent = false;
      }
      run.step = "daemon-start";
    },
  });
  const daemon = run.daemon;

  run.step = "plugin-install";
  console.log("Installing plugin from working tree");
  await daemon.installPlugin(REPO_ROOT, { id: PLUGIN_ID });

  run.step = "workspace";
  const repo = await daemon.createDemoRepo();
  const workspaceId = await daemon.createWorkspace(repo);

  if (wantAgent) {
    run.step = "agent";
    console.log(`Bootstrapping a ${opts.provider} agent (one short turn)`);
    try {
      await daemon.runAgent({
        workspaceId,
        provider: opts.provider,
        thinking: "medium",
        mode: "default",
        title: AGENT_TITLE,
        waitTimeoutSec: 120,
        prompt: AGENT_PROMPT,
      });
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : error}; check the provider login`,
        { cause: error },
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Browser helpers

const firstVisible = (locator: Locator, label: string, timeout?: number) =>
  visible(locator.first(), label, timeout);

async function waitHidden(locator: Locator, label: string, timeout = 15_000): Promise<void> {
  try {
    await locator.first().waitFor({ state: "hidden", timeout });
  } catch {
    throw new Error(`[${run.step}] ${label} did not disappear`);
  }
}

function daemonState() {
  if (!run.daemon) throw new Error("daemon not started");
  return run.daemon.state;
}

/**
 * Shown instead of the working tree's path in the plugin's Details → Source row: what a GitHub
 * install (the README's `paseo plugin add git:…`) shows, the remote and the 12-character commit.
 * The commit is the local HEAD, which may not reach `main`; no current shot shows this row.
 */
function githubSourceLabel(): string {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
    repository?: { url?: string };
  };
  const remote = pkg.repository?.url?.replace(/^git\+/, "");
  if (!remote?.startsWith("https://github.com/")) {
    throw new Error("package.json repository.url must be a https://github.com/ URL");
  }
  const head = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd: REPO_ROOT })
    .toString()
    .trim();
  return `git:${remote} · ${head}`;
}

let sourceLabel: string | undefined;

/**
 * Replaces the daemon host name in rendered text nodes, and a text node that is exactly the
 * plugin's source path. Other paths under it stay as they are, for assertNoPersonalText to catch.
 */
async function redactHost(page: Page): Promise<void> {
  const { hostname } = daemonState();
  sourceLabel ??= githubSourceLabel();
  await page.evaluate(
    ({ paths, label, host }) => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const nodes: Node[] = [];
      for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node);
      for (const node of nodes) {
        let text = node.nodeValue ?? "";
        if (paths.includes(text.trim())) text = label;
        if (host) text = text.split(host.from).join(host.to);
        if (text !== node.nodeValue) node.nodeValue = text;
      }
    },
    {
      paths: [REPO_ROOT, fs.realpathSync(REPO_ROOT)],
      label: sourceLabel,
      host: hostname === REDACTED_HOST ? null : { from: hostname, to: REDACTED_HOST },
    },
  );
}

interface Clip {
  x: number;
  y: number;
  width: number;
  height: number;
}

async function assertNoPersonalText(page: Page, clip: Clip): Promise<void> {
  const { hostname, password } = daemonState();
  // `exempt` lists seeded fixture labels to ignore for that check only (as whole tokens), so a username
  // like "demo" or "main" doesn't trip on them. Paths, hostname, and password still see the full text.
  const forbidden = [
    { kind: "hostname", value: REDACTED_HOST.includes(hostname) ? null : hostname },
    {
      kind: "username",
      value: os.userInfo().username,
      // The Source row's public GitHub URL may contain the repo owner, who can match the username.
      exempt: [...FIXTURE_LABELS, (sourceLabel ??= githubSourceLabel())],
    },
    { kind: "home directory", value: os.homedir() },
    { kind: "daemon password", value: password },
  ].filter((entry): entry is { kind: string; value: string; exempt?: string[] } =>
    Boolean(entry.value && entry.value.length >= 3),
  );
  const found = await page.evaluate(
    ({ area, entries }) => {
      const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const strip = (text: string, labels: string[]) =>
        labels.reduce(
          (t, label) => t.replace(new RegExp(`(?<![\\w-])${escape(label)}(?![\\w-])`, "g"), " "),
          text,
        );
      const hits: string[] = [];
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const texts: Array<[Node, string]> = [];
      for (let node = walker.nextNode(); node; node = walker.nextNode())
        texts.push([node, node.nodeValue ?? ""]);
      for (const field of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
        "input, textarea",
      )) {
        texts.push([field, field.value ?? ""]);
      }
      for (const [node, text] of texts) {
        const match = entries.find(({ value, exempt }) =>
          (exempt ? strip(text, exempt) : text).includes(value),
        );
        if (!match) continue;
        const element = node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as Element);
        if (!element) continue;
        const style = getComputedStyle(element);
        if (
          style.visibility === "hidden" ||
          style.display === "none" ||
          Number(style.opacity) === 0
        )
          continue;
        let rects: ArrayLike<DOMRect>;
        if (node.nodeType === Node.TEXT_NODE) {
          const range = document.createRange();
          range.selectNodeContents(node);
          rects = range.getClientRects();
        } else {
          rects = [(node as Element).getBoundingClientRect()];
        }
        for (const r of Array.from(rects)) {
          if (r.width === 0 || r.height === 0) continue;
          if (
            r.right > area.x &&
            r.left < area.x + area.width &&
            r.bottom > area.y &&
            r.top < area.y + area.height
          ) {
            // Name the category, never the value: the error ends up in terminal and CI logs.
            hits.push(match.kind);
            break;
          }
        }
      }
      return hits;
    },
    { area: clip, entries: forbidden },
  );
  if (found.length)
    throw new Error(
      `[${run.step}] personal details visible in crop: ${[...new Set(found)].join(", ")}`,
    );
}

function assertNoPageErrors(): void {
  const errors = [
    ...pageErrors.fatal.splice(0),
    ...pageErrors.console.splice(0).map((text) => `console: ${text}`),
  ];
  if (errors.length) throw new Error(`[${run.step}] page errors:\n  ${errors.join("\n  ")}`);
}

/** Rings a control in the captured page so a screenshot can point at it. */
async function highlight(locator: Locator): Promise<void> {
  await locator.evaluate((element: HTMLElement) => {
    // Inset: the composer's overflow clips an outer outline's top and bottom.
    element.style.boxShadow = "inset 0 0 0 2px #5fd39a";
    element.style.backgroundColor = "rgba(95, 211, 154, 0.14)";
    element.style.borderRadius = "8px";
  });
}

/** Parks the mouse in the viewport's bottom-right corner so nothing shows a hover state. */
async function moveMouseAway(page: Page): Promise<void> {
  const { width, height } = page.viewportSize() ?? VIEWPORT;
  await page.mouse.move(width - 2, height - 2);
}

async function prepareShot(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await redactHost(page);
  // Let hover-out transitions and layout settle.
  await page.waitForTimeout(400);
}

type Pad = number | { top: number; right: number; bottom: number; left: number };

/** Screenshots the padded union of `locators`' boxes into the staging dir. `pad` is in CSS pixels. */
async function shot(page: Page, name: ShotName, locators: Locator[], pad: Pad = 16): Promise<void> {
  const p = typeof pad === "number" ? { top: pad, right: pad, bottom: pad, left: pad } : pad;
  const viewport = page.viewportSize() ?? VIEWPORT;
  await locators[0]!.scrollIntoViewIfNeeded();
  await moveMouseAway(page);
  await prepareShot(page);
  const boxes = [];
  for (const locator of locators) {
    const box = await locator.boundingBox();
    if (!box) throw new Error(`[${run.step}] no bounding box for ${locator}`);
    boxes.push(box);
  }
  const x0 = Math.max(0, Math.min(...boxes.map((b) => b.x)) - p.left);
  const y0 = Math.max(0, Math.min(...boxes.map((b) => b.y)) - p.top);
  const x1 = Math.min(viewport.width, Math.max(...boxes.map((b) => b.x + b.width)) + p.right);
  const y1 = Math.min(viewport.height, Math.max(...boxes.map((b) => b.y + b.height)) + p.bottom);
  const clip = {
    x: Math.round(x0),
    y: Math.round(y0),
    width: Math.round(x1 - x0),
    height: Math.round(y1 - y0),
  };
  if (clip.width < 300 || clip.height < 100)
    throw new Error(`[${run.step}] crop collapsed to ${clip.width}x${clip.height}`);
  await assertNoPersonalText(page, clip);
  assertNoPageErrors();
  await page.screenshot({
    path: path.join(run.outDir!, `${name}.png`),
    clip,
    animations: "disabled",
  });
  console.log(`  captured ${name} (${clip.width}x${clip.height} CSS px)`);
}

/**
 * Dismisses the sidebar's worktree-scripts tip, and fails if the sidebar shows provider usage (the
 * account's real plan usage).
 */
async function tidyWindow(page: Page): Promise<void> {
  const tip = page.getByText("Set up worktree scripts", { exact: true });
  if (await tip.isVisible()) {
    const callout = page.getByRole("alert").filter({ has: tip });
    await callout.getByRole("button", { name: "Dismiss", exact: true }).click();
    await waitHidden(tip, "worktree scripts tip", 5_000);
  }
  await assertNoUsage(page);
}

/**
 * Fails if the sidebar shows provider usage. Run it again right before a capture: a meter that
 * resolves after the first check would otherwise be photographed.
 */
async function assertNoUsage(page: Page): Promise<void> {
  // The daemon runs with usage reporting off; fail rather than publish real account usage. Since
  // Paseo 0.21 `sidebar-usage` is also the plain "Usage" nav entry, and a loading meter carries
  // the same label (with `aria-busy`), so let loading settle, then fail on any usage values (their
  // own test IDs, or an entry named with more than its label).
  const entries = page.getByTestId("sidebar-usage").filter({ visible: true });
  const busy = entries.and(page.locator('[aria-busy="true"]'));
  const deadline = Date.now() + 15_000;
  while ((await busy.count()) > 0) {
    if (Date.now() > deadline)
      throw new Error(`[${run.step}] the sidebar usage meter kept loading`);
    await page.waitForTimeout(100);
  }
  const values = page.getByTestId(/^sidebar-usage-(source|pinned-value|error)$/);
  const names = await Promise.all(
    (await entries.all()).map(async (entry) => (await entry.getAttribute("aria-label")) ?? ""),
  );
  if (
    (await values.filter({ visible: true }).count()) > 0 ||
    names.some((name) => name !== "" && name !== "Usage")
  ) {
    throw new Error(`[${run.step}] the sidebar usage meter is visible`);
  }
}

/** Captures the whole viewport: the full Paseo window, for a listing composition. */
async function windowShot(page: Page): Promise<Picture> {
  await tidyWindow(page);
  await moveMouseAway(page);
  await prepareShot(page);
  await assertNoUsage(page);
  const { width, height } = page.viewportSize() ?? LISTING_VIEWPORT;
  await assertNoPersonalText(page, { x: 0, y: 0, width, height });
  assertNoPageErrors();
  const png = await page.screenshot({ animations: "disabled" });
  return { png, width, height };
}

/** Captures the padded union of `locators`' boxes as a close-up for a listing composition. */
async function detailShot(page: Page, locators: Locator[], pad = 12): Promise<CloseUp> {
  await tidyWindow(page);
  await moveMouseAway(page);
  await prepareShot(page);
  await assertNoUsage(page);
  const boxes = [];
  for (const locator of locators) {
    const box = await locator.boundingBox();
    if (!box) throw new Error(`[${run.step}] no bounding box for ${locator}`);
    boxes.push(box);
  }
  const viewport = page.viewportSize() ?? LISTING_VIEWPORT;
  const x0 = Math.max(0, Math.min(...boxes.map((b) => b.x)) - pad);
  const y0 = Math.max(0, Math.min(...boxes.map((b) => b.y)) - pad);
  const x1 = Math.min(viewport.width, Math.max(...boxes.map((b) => b.x + b.width)) + pad);
  const y1 = Math.min(viewport.height, Math.max(...boxes.map((b) => b.y + b.height)) + pad);
  const clip = {
    x: Math.round(x0),
    y: Math.round(y0),
    width: Math.round(x1 - x0),
    height: Math.round(y1 - y0),
  };
  await assertNoPersonalText(page, clip);
  assertNoPageErrors();
  const png = await page.screenshot({ clip, animations: "disabled" });
  return { png, width: clip.width, height: clip.height, origin: { x: clip.x, y: clip.y } };
}

/** Renders a listing composition at 2x into the staging dir. */
async function compose(name: ShotName, composition: Omit<Composition, "icon">): Promise<void> {
  const context = await run.browser!.newContext({
    viewport: LISTING_CANVAS,
    deviceScaleFactor: 2,
    colorScheme: "dark",
  });
  try {
    // Data URLs only: block every request so the page can't reach the network.
    await context.route("**/*", (route) => route.abort());
    const page = await context.newPage();
    const icon = await fsp.readFile(path.join(REPO_ROOT, "assets", "icon.png"));
    await page.setContent(compositionHtml({ ...composition, icon }));
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all([...document.images].map((img) => img.decode()));
    });
    await page.screenshot({ path: path.join(run.outDir!, `${name}.png`), animations: "disabled" });
    console.log(`  composed ${name}`);
  } finally {
    await context.close();
  }
}

async function launchBrowser(): Promise<Page> {
  run.step = "browser";
  if (interrupted) throw new AbortedError();
  run.browser = await chromium.launch({
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
  });
  if (interrupted) throw new AbortedError();
  const context = await run.browser.newContext({
    viewport: VIEWPORT,
    deviceScaleFactor: 2,
    colorScheme: "dark",
    reducedMotion: "reduce",
    locale: "en-US",
    timezoneId: "UTC",
    serviceWorkers: "block",
  });
  await installContextGuards(context, { port: daemonState().port });
  const page = await context.newPage();
  run.page = page;
  await installPageGuards(page, pageErrors);
  return page;
}

// ---------------------------------------------------------------------------
// Captures

async function sharedPrep(page: Page): Promise<void> {
  const state = daemonState();
  run.step = "prep-auth";
  await connectAuthenticatedHost(page, state);

  run.step = "prep-theme";
  await page.goto(`${state.baseUrl}/settings/appearance`);
  const dark = await firstVisible(
    page.getByRole("radio", { name: "Dark" }),
    "Appearance → Theme → Dark",
    30_000,
  );
  if ((await dark.getAttribute("aria-checked")) !== "true") await dark.click();
  await waitFor(async () => (await dark.getAttribute("aria-checked")) === "true", {
    timeoutMs: 5_000,
  });

  run.step = "prep-plugin-page";
  await openPluginSettings(page, state);
  const addExamples = await firstVisible(
    page.getByRole("button", { name: "Add example commands" }),
    "Add example commands",
    30_000,
  );
  await addExamples.click();
  const rows = page.getByRole("button", { name: /^Edit \// });
  const three = await waitFor(async () => (await rows.count()) === 3, { timeoutMs: 15_000 });
  if (!three) throw new Error(`[${run.step}] expected 3 command rows, found ${await rows.count()}`);
  await waitHidden(page.getByText(/Added \/ponytail-review/), "example-commands toast", 20_000);
  assertNoPageErrors();
}

/** The editor's preset picker doesn't offer Claude or an Opus model: the Claude CLI is missing. */
class ClaudeUnavailable extends Error {}

/**
 * Picks Claude, an Opus model, Plan Mode, and High thinking through the editor's preset pills.
 * Throws `ClaudeUnavailable` when the daemon offers no Claude provider or Opus model, which
 * needs the Claude CLI installed (credentials aren't needed).
 */
async function choosePreset(page: Page): Promise<void> {
  const pill = (field: string) =>
    page.getByRole("button", { name: new RegExp(`^Preset ${field}: `) });
  // The open picker: a Modal whose options are a radio group.
  const picker = page.getByRole("dialog").filter({ has: page.getByRole("radiogroup") });
  const pick = async (label: string, name: RegExp) => {
    const option = await firstVisible(picker.getByRole("radio", { name }), `${label} option`);
    await option.click();
    await waitHidden(picker, `${label} picker`);
  };
  await (
    await firstVisible(page.getByRole("button", { name: "Add preset", exact: true }), "Add preset")
  ).click();
  const offered = async (name: RegExp, what: string, timeoutMs: number) => {
    const option = picker.getByRole("radio", { name }).first();
    if (!(await waitFor(() => option.isVisible(), { timeoutMs, signal: controller.signal })))
      throw new ClaudeUnavailable(`the preset picker offers no ${what}`);
  };
  await offered(/^Claude$/, "Claude provider", 15_000);
  await pick("Provider", /^Claude$/);
  await (await firstVisible(pill("model"), "Model pill")).click();
  // Model labels come from the installed Claude CLI. Pick an Opus model, so the README's alt text
  // ("Opus …, Plan Mode, and High thinking") stays true and the Thinking pill appears.
  await offered(/Opus/, "Opus model", 30_000);
  await picker.getByLabel("Filter models").fill("Opus");
  await page.keyboard.press("Enter");
  await waitHidden(picker, "Model picker");
  await expect(pill("model")).toHaveAccessibleName(/Opus/);
  await (await firstVisible(pill("mode"), "Mode pill")).click();
  await pick("Mode", /^Plan Mode(,|$)/);
  await (await firstVisible(pill("thinking"), "Thinking pill")).click();
  await pick("Thinking", /^High(,|$)/);
}

/** Closes the editor, discarding the unsaved preset, and restores the viewport. */
async function closeEditor(page: Page, cancel: Locator): Promise<void> {
  // A preset picker left open by `choosePreset` covers Cancel.
  const picker = page.getByRole("dialog").filter({ has: page.getByRole("radiogroup") });
  if (await picker.isVisible()) {
    await page.keyboard.press("Escape");
    await waitHidden(picker, "preset picker");
  }
  await cancel.click();
  // The preset makes the draft dirty, so Cancel asks first.
  const discard = page.getByRole("button", { name: "Discard", exact: true }).first();
  if (await waitFor(() => discard.isVisible(), { timeoutMs: 5_000, signal: controller.signal }))
    await discard.click();
  await waitHidden(page.getByText("Edit /review-panel", { exact: true }), "editor");
  await page.setViewportSize(VIEWPORT);
}

const captures: Record<ShotName, (page: Page) => Promise<void>> = {
  async settings(page) {
    const header = await firstVisible(SEL.pluginHeader(page), "plugin header");
    // The whole row, including the duplicate/delete icons the edit button stops short of.
    const lastRow = page.getByTestId("slash-command-row").last();
    // Stop above "Details" (plugin source path).
    await shot(page, "settings", [header, lastRow, SEL.settingsSearch(page)], {
      top: 20,
      right: 16,
      bottom: 12,
      left: 16,
    });
  },

  async editor(page) {
    // Tall enough for the whole editor, including the Preset group above Save.
    await page.setViewportSize({ width: 1000, height: 1400 });
    await page.getByRole("button", { name: /^Edit \/review-panel(,|$)/ }).click();
    const title = await firstVisible(
      page.getByText("Edit /review-panel", { exact: true }),
      '"Edit /review-panel" title',
    );
    const cancel = await firstVisible(
      page.getByRole("button", { name: "Cancel", exact: true }),
      "Cancel button",
    );
    const save = await firstVisible(
      page.getByRole("button", { name: "Save", exact: true }),
      "Save button",
    );
    // The editor's fields have a fixed width; fail rather than capture a clipped description.
    const description = page.getByRole("textbox", { name: "Command description", exact: true });
    const clipped = await description.evaluate((el) => el.scrollWidth > el.clientWidth);
    if (clipped) throw new Error("Command description is clipped in the editor; widen the field");
    // Show a filled-in preset without saving it: the demo file stays preset-free, so the other
    // shots (Quick Expand, the typed command on the Claude agent) are unaffected. Cancel discards it.
    try {
      await choosePreset(page);
    } catch (error) {
      if (error instanceof ClaudeUnavailable) await closeEditor(page, cancel);
      throw error;
    }
    await save.scrollIntoViewIfNeeded();
    const saveBox = await save.boundingBox();
    if (!saveBox || saveBox.y + saveBox.height > (page.viewportSize()?.height ?? 0))
      throw new Error("The editor doesn't fit the viewport; make the editor capture taller");
    await shot(page, "editor", [title, cancel, save, SEL.editorBody(page)]);
    await closeEditor(page, cancel);
  },

  async "new-agent"(page) {
    await openWorkspace(page, { baseUrl: daemonState().baseUrl, workspace: "main" });
    await (await firstVisible(SEL.workspaceNewTab(page), "new tab button")).click();
    await (await firstVisible(SEL.workspaceNewAgent(page), "new tab → Agent")).click();
    await firstVisible(SEL.activeDraftTab(page), "new agent draft tab");
    await firstVisible(SEL.composerInput(page), "draft composer");
    await (await firstVisible(SEL.commandsButton(page), "Commands button")).click();
    const search = await firstVisible(SEL.slashCommandSearch(page), "slash command search");
    await search.pressSequentially("review");
    await firstVisible(SEL.slashCommandRow(page, "review-panel"), "/review-panel in picker");
    await firstVisible(SEL.slashCommandRow(page, "ponytail-review"), "/ponytail-review in picker");
    const rows = SEL.slashCommandPicker(page).getByRole("button", { name: /^\// });
    const title = await firstVisible(
      SEL.slashCommandPicker(page).getByText("Slash Commands", { exact: true }),
      '"Slash Commands" title',
    );
    await shot(page, "new-agent", [title, search, rows.last()], {
      top: 28,
      right: 28,
      bottom: 24,
      left: 16,
    });
    await page.keyboard.press("Escape");
  },

  async expand(page) {
    await page.setViewportSize({ ...VIEWPORT, width: 780 });
    const composer = await openNewWorkspaceComposer(page, {
      baseUrl: daemonState().baseUrl,
      project: "demo-app",
    });
    await composer.fill("/review-panel uncommitted");
    const expand = await firstVisible(
      page.getByRole("button", { name: "Expand /review-panel", exact: true }),
      "Expand /review-panel button",
    );
    await highlight(expand);
    await shot(page, "expand", [SEL.composerBox(page)]);
    await page.setViewportSize(VIEWPORT);
  },

  async autocomplete(page) {
    await page.setViewportSize(NARROW_VIEWPORT);
    // By title: `new-agent` leaves a draft tab open in the same workspace.
    const composer = await openAgent(page, {
      baseUrl: daemonState().baseUrl,
      workspace: "main",
      title: AGENT_TITLE,
    });
    await composer.click();
    await composer.pressSequentially("/review");
    const popup = await firstVisible(SEL.autocomplete(page), "autocomplete popup");
    await firstVisible(popup.getByText("/review-panel"), "/review-panel option");
    await firstVisible(popup.getByText("/ponytail-review"), "/ponytail-review option");
    await firstVisible(popup.getByText("Skill", { exact: true }), "Skill-tagged option", 30_000);
    await moveMouseAway(page);
    await firstVisible(popup, "autocomplete popup after mouse reset", 2_000);
    // No top padding: the agent's reply sits just above the popup.
    await shot(page, "autocomplete", [popup, SEL.composerBox(page)], {
      top: 0,
      right: 16,
      bottom: 16,
      left: 16,
    });
    await page.setViewportSize(VIEWPORT);
  },

  async "listing-run"(page) {
    await page.setViewportSize(LISTING_VIEWPORT);
    const composer = await openAgent(page, {
      baseUrl: daemonState().baseUrl,
      workspace: "main",
      title: AGENT_TITLE,
    });
    // The window before typing: the magnified close-up covers its composer, so nothing peeks out.
    const window = await windowShot(page);
    await composer.click();
    await composer.pressSequentially("/review");
    const popup = await firstVisible(SEL.autocomplete(page), "autocomplete popup");
    await firstVisible(popup.getByText("/review-panel"), "/review-panel option");
    await firstVisible(popup.getByText("Skill", { exact: true }), "Skill-tagged option", 30_000);
    const detail = await detailShot(page, [popup, SEL.composerBox(page)], 0);
    // Leave the composer empty for later shots of this agent.
    await composer.fill("");
    await compose("listing-run", {
      layout: "split",
      eyebrow: "Slash Commands for Paseo",
      titleHtml: "Your best prompts, one <code>/command</code> away.",
      subtitle:
        "Type / in any agent, on any provider. Your saved prompts show up beside its skills.",
      steps: ["Save a prompt", "Type /name", "Send"],
      window,
      // The whole window fits beside the copy, so nothing peeks out around the close-up.
      frame: { x: 510, y: 154, width: 740 },
      callouts: [{ content: detail, magnify: 1.4 }],
    });
    await page.setViewportSize(VIEWPORT);
  },

  async "listing-write"(page) {
    await page.setViewportSize(LISTING_VIEWPORT);
    await openPluginSettings(page, daemonState());
    await page.getByRole("button", { name: /^Edit \/review-panel(,|$)/ }).click();
    const cancel = await firstVisible(
      page.getByRole("button", { name: "Cancel", exact: true }),
      "Cancel button",
    );
    const window = await windowShot(page);
    await cancel.click();
    await waitHidden(page.getByText("Edit /review-panel", { exact: true }), "editor");
    await compose("listing-write", {
      layout: "stacked",
      eyebrow: "Slash Commands for Paseo",
      titleHtml: "Commands are reusable prompts in Markdown.",
      subtitle: "Like skills, but they run only when you type /name.",
      window,
      frame: { x: 56, y: 218, width: 800 },
      callouts: [
        {
          content: {
            path: "~/.config/paseo-commands/review-panel.md",
            text: REVIEW_PANEL_MD,
            highlight: ["$ARGUMENTS"],
            maxLines: 14,
          },
          at: { x: 690, y: 308, width: 540 },
        },
      ],
    });
    await page.setViewportSize(VIEWPORT);
  },
};

async function capture(opts: Options): Promise<void> {
  const page = await launchBrowser();
  await sharedPrep(page);
  const skipped: ShotName[] = [];
  for (const name of opts.selected) {
    if (interrupted) throw new AbortedError();
    run.step = name;
    console.log(`Capturing ${name}`);
    try {
      await captures[name](page);
    } catch (error) {
      if (!(error instanceof ClaudeUnavailable)) throw error;
      const reason = `${error.message}; the ${name} screenshot needs the Claude CLI installed (credentials aren't needed)`;
      if (opts.only.includes(name)) throw new Error(`[${name}] ${reason}.`, { cause: error });
      console.warn(`warning: ${reason}. Skipping ${name}; the existing image is kept.`);
      skipped.push(name);
    }
  }
  // Publish only what was captured.
  opts.selected = opts.selected.filter((name) => !skipped.includes(name));
}

// ---------------------------------------------------------------------------
// Publish

async function publish(opts: Options): Promise<void> {
  run.step = "publish";
  if (interrupted) throw new AbortedError();
  for (const name of opts.selected) {
    if (interrupted) throw new AbortedError();
    // Stage next to the destination so the rename is atomic (os.tmpdir() may be another filesystem).
    const dest = outputPath(name);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    const tmp = path.join(
      path.dirname(dest),
      `.${path.basename(dest, ".png")}.${process.pid}.${randomBytes(6).toString("hex")}.png.tmp`,
    );
    try {
      await fsp.copyFile(path.join(run.outDir!, `${name}.png`), tmp, fs.constants.COPYFILE_EXCL);
      if (interrupted) throw new AbortedError();
      await fsp.rename(tmp, dest);
    } catch (error) {
      await fsp.unlink(tmp).catch(() => {});
      throw error;
    }
  }
}

// ---------------------------------------------------------------------------

async function saveDebug(): Promise<void> {
  if (!run.page || run.page.isClosed()) return;
  let dir: string | undefined;
  try {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), DEBUG_PREFIX));
    const file = path.join(dir, `debug-${run.step}.png`);
    await run.page.screenshot({ path: file, fullPage: true, timeout: 10_000 });
    console.error(`Debug screenshot (unredacted, may show host name and paths): ${file}`);
  } catch (error) {
    console.error(
      `Could not save debug screenshot: ${error instanceof Error ? error.message : error}`,
    );
    if (dir) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function main(): Promise<void> {
  try {
    run.opts = parseCli(process.argv.slice(2));
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : error}\n\n${usage()}`);
    process.exit(2);
  }
  if (process.platform === "win32") {
    console.error("npm run screenshots supports Linux and macOS only.");
    process.exit(2);
  }
  try {
    await setup(run.opts);
    await capture(run.opts);
    await publish(run.opts);
  } catch (error) {
    if (!interrupted) {
      process.exitCode = 1;
      console.error(
        `\nScreenshots failed at step "${run.step}": ${error instanceof Error ? error.message : error}`,
      );
      await saveDebug();
    }
  } finally {
    if (!(await cleanup())) process.exitCode ||= 1;
    if (interrupted) process.exitCode = 128 + (os.constants.signals[interrupted] ?? 1);
  }
}

await main();
