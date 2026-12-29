// Existing-agent flows against Paseo's dev-only `mock` provider. Read-only and append-only tests
// share `sharedAgent`; tests that mutate agent mode or hold a running turn create their own.

import type { Locator, Page } from "@playwright/test";
import {
  PROBE_MD,
  REVIEW_CHANGE_MD,
  SEL,
  commandMd,
  expect,
  expectComposerText,
  isCommandsSettings,
  proxyDaemonSockets,
  reviewChangeExpanded,
  test,
  userMessages,
} from "./fixtures.ts";

/** Types `/review-change`, checks autocomplete offers it, then types the arguments and waits for the popover to close. */
async function typeCommand(page: Page, composer: Locator, args: string): Promise<void> {
  await composer.click();
  await composer.pressSequentially("/review-change");
  const popover = SEL.autocomplete(page);
  await expect(popover.getByText("/review-change", { exact: true })).toBeVisible();
  await expect(popover.getByText("Review a change for bugs", { exact: true })).toBeVisible();
  await composer.pressSequentially(` ${args}`);
  await expect(popover).toBeHidden();
}

test("typed /cmd shows argument hints in autocomplete and sends the expanded template", async ({
  page,
  daemon,
  commands,
  agent,
  openAgent,
}) => {
  await commands.write("review-change.md", REVIEW_CHANGE_MD);
  await commands.write(
    "e2e-hinted.md",
    '---\ndescription: Fix a file\nargument-hint: "[file] [focus]"\n---\nFix $1 for $2\n',
  );
  await commands.write("e2e-derived.md", commandMd("Compare two", "Compare $1 with $2"));
  const demo = await agent("Typed");
  const composer = await openAgent(demo);

  // Autocomplete shows explicit and derived argument hints beside the command names.
  await composer.click();
  await composer.pressSequentially("/e2e-");
  const popover = SEL.autocomplete(page);
  await expect(popover.getByText("/e2e-hinted", { exact: true })).toBeVisible();
  await expect(popover.getByText("[file] [focus]", { exact: true })).toBeVisible();
  await expect(popover.getByText("/e2e-derived", { exact: true })).toBeVisible();
  await expect(popover.getByText("[arg1] [arg2…]", { exact: true })).toBeVisible();
  await composer.fill("");

  await typeCommand(page, composer, "the last commit");
  await composer.press("Enter");

  // Paseo keeps earlier agent tabs mounted but hidden; on a retry, one may hold the same message.
  await expect(
    SEL.text(page, reviewChangeExpanded("the last commit")).filter({ visible: true }),
  ).toHaveCount(1);
  await expect(SEL.text(page, "/review-change the last commit")).toHaveCount(0);
  await expect
    .poll(async () => (await userMessages(daemon, demo.agentId)).at(-1))
    .toBe(reviewChangeExpanded("the last commit"));

  // A disk edit reaches the next send.
  await commands.write(
    "review-change.md",
    commandMd("Review a change for bugs", "Check $ARGUMENTS twice"),
  );
  await typeCommand(page, composer, "foo");
  await composer.press("Enter");
  await expect
    .poll(async () => (await userMessages(daemon, demo.agentId)).at(-1))
    .toBe("Check foo twice");

  // Positional placeholders: the quoted phrase in $1 confirms Paseo passes typed quotes through.
  await commands.write(
    "review-change.md",
    commandMd("Review a change for bugs", "Check $1 then $2"),
  );
  await typeCommand(page, composer, '"a b" c d');
  await composer.press("Enter");
  await expect
    .poll(async () => (await userMessages(daemon, demo.agentId)).at(-1))
    .toBe("Check a b then c d");
});

test("autocomplete sends command and file pills exactly once with whitespace preserved", async ({
  page,
  daemon,
  commands,
  agent,
  openAgent,
}) => {
  await commands.write("probe.md", PROBE_MD);
  const demo = await agent("Pills");
  const composer = await openAgent(demo);
  const before = await userMessages(daemon, demo.agentId);
  const sent = async () => (await userMessages(daemon, demo.agentId)).slice(before.length);
  const expected = 'Check  @"math.js" next\n\nThen report.';

  await composer.click();
  await composer.pressSequentially("/prob");
  const popover = SEL.autocomplete(page);
  await popover.getByText("/probe", { exact: true }).click();
  await expectComposerText(composer, "/probe ");
  await composer.pressSequentially('@"math.js" next');
  await expect(composer.locator('[data-token-source="/probe"]')).toBeVisible();
  await expect(composer.locator(`[data-token-source='@"math.js"']`)).toBeVisible();
  await expect(popover).toBeHidden();
  await composer.press("Enter");
  await expect.poll(sent).toEqual([expected]);

  // An idle snapshot can precede the turn. Wait for its reply before checking for late duplicates.
  await expect
    .poll(async () => {
      const items = await daemon.agentTimeline(demo.agentId);
      const user = items.findIndex(
        (item) => item.type === "user_message" && item.text === expected,
      );
      return user >= 0 && items.slice(user + 1).some((item) => item.type === "assistant_message");
    })
    .toBe(true);
  await expect.poll(() => daemon.inspectAgent(demo.agentId)).toMatchObject({ status: "idle" });
  expect(await sent()).toEqual([expected]);
});

test.describe("unreadable commands folder", () => {
  test.skip(process.getuid?.() === 0, "root ignores folder permissions");

  test("typed /cmd fails cleanly", async ({ page, daemon, commands, sharedAgent, openAgent }) => {
    await commands.write("review-change.md", REVIEW_CHANGE_MD);
    const composer = await openAgent(sharedAgent);

    // This page's store is ready with the command registered.
    await expect(SEL.commandsButton(page)).toBeVisible();
    await composer.click();
    await composer.pressSequentially("/review-change");
    await expect(SEL.autocomplete(page).getByText("/review-change", { exact: true })).toBeVisible();
    await composer.fill("");
    const before = await userMessages(daemon, sharedAgent.agentId);

    try {
      await commands.chmod(0o000);
      // The store leaves `ready` but keeps the last good names registered. Don't reload: a fresh
      // page would have no last good snapshot and would send the text literally.
      await expect(SEL.commandsButton(page)).toBeHidden();

      await composer.pressSequentially("/review-change x");
      await expect(SEL.autocomplete(page)).toBeHidden();
      await Promise.all([
        page.waitForEvent("console", {
          predicate: (message) =>
            message.type() === "error" &&
            message.text().startsWith("[Composer] Failed to run plugin client slash command"),
        }),
        expect(
          SEL.text(
            page,
            "Slash commands won't run because the commands folder couldn't be read. See Settings → Plugins → Installed → Slash Commands.",
          ),
        ).toBeVisible(),
        composer.press("Enter"),
      ]);
      await expectComposerText(composer, "");
      expect(await userMessages(daemon, sharedAgent.agentId)).toEqual(before);
    } finally {
      await commands.chmod(0o755);
    }
    await expect(SEL.commandsButton(page)).toBeVisible();
  });
});

test("Manage commands opens Settings from an existing agent without returning to it", async ({
  page,
  daemon,
  commands,
  sharedAgent,
  openAgent,
}) => {
  await commands.write("review-change.md", REVIEW_CHANGE_MD);
  const composer = await openAgent(sharedAgent);
  const before = await userMessages(daemon, sharedAgent.agentId);

  await composer.fill("keep this draft");
  await SEL.commandsButton(page).click();
  await expect(SEL.slashCommandRow(page, "review-change")).toBeVisible();
  await SEL.manageCommandsButton(page).click();

  await expect(page).toHaveURL(isCommandsSettings(daemon.state.serverId));
  await expect(page.getByRole("button", { name: "New command", exact: true })).toBeVisible();
  // Focus didn't bounce back to the agent's tab.
  await expect(SEL.composerInput(page)).toBeHidden();
  expect(await userMessages(daemon, sharedAgent.agentId)).toEqual(before);

  // Paseo keeps the agent's draft.
  await expectComposerText(await openAgent(sharedAgent), "keep this draft");
});

// A 1×1 transparent PNG.
const PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

test("Expand sends a typed command's template with an image attachment that blocks the command", async ({
  page,
  daemon,
  commands,
  sharedAgent,
  openAgent,
}) => {
  await commands.write("review-change.md", REVIEW_CHANGE_MD);
  const composer = await openAgent(sharedAgent);
  const before = await userMessages(daemon, sharedAgent.agentId);

  const chooser = page.waitForEvent("filechooser");
  await SEL.attachButton(page).click();
  await SEL.attachImageItem(page).click();
  await (await chooser).setFiles({ name: "pixel.png", mimeType: "image/png", buffer: PIXEL_PNG });
  await expect(SEL.imageAttachments(page)).toHaveCount(1);

  // Paseo refuses to run a command with attachments and keeps the message.
  await composer.fill("/review-change abc");
  await composer.press("Enter");
  await expect(
    SEL.text(page, "Remove attachments to run /review-change.").filter({ visible: true }),
  ).toBeVisible();
  await expectComposerText(composer, "/review-change abc");
  expect(await userMessages(daemon, sharedAgent.agentId)).toEqual(before);

  // Expand fills in the template and leaves the attachment, so both send as a prompt.
  await page.getByRole("button", { name: "Expand /review-change", exact: true }).click();
  await expectComposerText(composer, reviewChangeExpanded("abc"));
  await expect(SEL.imageAttachments(page)).toHaveCount(1);
  await composer.press("Enter");
  await expect
    .poll(async () => {
      const sent = (await daemon.agentTimeline(sharedAgent.agentId)).filter(
        (item) => item.type === "user_message",
      );
      const last = sent.at(-1);
      return {
        count: sent.length - before.length,
        text: last?.text,
        images: Array.isArray(last?.images) ? last.images.length : 0,
      };
    })
    .toEqual({ count: 1, text: reviewChangeExpanded("abc"), images: 1 });
  await expect(SEL.imageAttachments(page)).toHaveCount(0);
});

test.describe("keyboard picker in existing agents", () => {
  test("the shortcut, Command Center, Commands button, and preset warnings insert without sending; a typed command expands", async ({
    page,
    daemon,
    commands,
    sharedAgent,
    openAgent,
  }) => {
    await commands.write("review-change.md", REVIEW_CHANGE_MD);
    await commands.write("summarize.md", commandMd("Summarize a change", "Summarize $ARGUMENTS"));
    const composer = await openAgent(sharedAgent);
    const before = await userMessages(daemon, sharedAgent.agentId);
    const search = SEL.slashCommandSearch(page);
    const review = SEL.slashCommandRow(page, "review-change");
    const summarize = SEL.slashCommandRow(page, "summarize");
    await expect(SEL.commandsButton(page)).toBeVisible();

    await test.step("Expand typed command", async () => {
      // A typed command in an agent offers Expand too, so it can be sent with attachments (see
      // "Expand sends a typed command's template with an image attachment that blocks the command").
      await composer.fill("/review-change abc");
      await composer.press("ControlOrMeta+Alt+Slash");
      await expect(search).toHaveAccessibleDescription(
        "Picking a command uses your message as its arguments.",
      );
      await page.keyboard.press("Escape");
      await expect(search).toBeHidden();
      await expectComposerText(composer, "/review-change abc");
      await expect(SEL.commandsButton(page)).toBeVisible();
      await page.getByRole("button", { name: "Expand /review-change", exact: true }).click();
      await expectComposerText(composer, reviewChangeExpanded("abc"));
    });

    await test.step("Escape and shortcut insertion", async () => {
      // Escape dismisses without touching the prompt; observe where focus lands.
      await composer.fill("kept as typed");
      await composer.press("ControlOrMeta+Alt+Slash");
      await expect(search).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(search).toBeHidden();
      await expectComposerText(composer, "kept as typed");
      await expect(composer).toBeFocused();

      await composer.fill("from the shortcut");
      await composer.press("ControlOrMeta+Alt+Slash");
      await expect(search).toBeFocused();
      await review.click();
      await expect(search).toBeHidden();
      await expectComposerText(composer, reviewChangeExpanded("from the shortcut"));
      await expect(composer).toBeFocused();
    });

    await test.step("Command Center insertion and dismissal", async () => {
      // The Command Center restores focus to the composer as it closes; keystrokes must still reach the search.
      await composer.fill("from Command Center");
      await composer.press("ControlOrMeta+K");
      await SEL.commandCenterInput(page).fill("Insert slash");
      await SEL.commandCenterSlashCommand(page).click();
      await expect(search).toBeFocused();
      await page.keyboard.type("review");
      await expect(search).toHaveValue("review");
      await expect(summarize).toBeHidden();
      await expectComposerText(composer, "from Command Center");
      await expect(search).toBeFocused();
      await expect(SEL.slashCommandStatus(page)).toHaveText(
        "/review-change, Review a change for bugs, 1 of 1",
      );
      await page.keyboard.press("Enter");
      await expect(search).toBeHidden();
      await expectComposerText(composer, reviewChangeExpanded("from Command Center"));
      await expect(composer).toBeFocused();

      // Dismissing a picker opened from the Command Center returns focus to the composer too.
      await composer.fill("dismissed");
      await composer.press("ControlOrMeta+K");
      await SEL.commandCenterInput(page).fill("Insert slash");
      await SEL.commandCenterSlashCommand(page).click();
      await expect(search).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(search).toBeHidden();
      await expectComposerText(composer, "dismissed");
      await expect(composer).toBeFocused();
    });

    await test.step("Commands button and explicit arguments", async () => {
      // The Commands button opens the same picker; a clicked row expands the message.
      await composer.fill("abc");
      await SEL.commandsButton(page).click();
      await review.click();
      await expect(search).toBeHidden();
      await expectComposerText(composer, reviewChangeExpanded("abc"));

      // Arguments replace the message.
      await composer.fill("replaced");
      await SEL.commandsButton(page).click();
      await expect(search).toBeFocused();
      await search.fill("/review-change from the button");
      await page.keyboard.press("Enter");
      await expect(search).toBeHidden();
      await expectComposerText(composer, reviewChangeExpanded("from the button"));
    });

    await test.step("Failed pick restores focus", async () => {
      await commands.write("shell-block.md", "Run !`ls`\n");
      await composer.fill("refused");
      await composer.press("ControlOrMeta+K");
      await SEL.commandCenterInput(page).fill("Insert slash");
      await SEL.commandCenterSlashCommand(page).click();
      await expect(search).toBeFocused();
      await SEL.slashCommandRow(page, "shell-block").click();
      await expect(search).toBeHidden();
      await expect(page.getByText("/shell-block has a shell block")).toBeVisible();
      await expectComposerText(composer, "refused");
      await expect(composer).toBeFocused();
    });

    await test.step("Presets hidden and warned in existing agents", async () => {
      await commands.write("preset-cmd.md", presetMd("paseo-mode: approval-test"));
      await composer.fill("");
      await SEL.commandsButton(page).click();
      await expect(search).toHaveAccessibleDescription(
        "Press Tab to add arguments. Presets skipped in existing agents.",
      );
      await search.fill("preset-cmd");
      await expect(SEL.slashCommandStatus(page)).toHaveText(
        "/preset-cmd, Review a change for bugs, 1 of 1",
      );
      const presetRow = SEL.slashCommandRow(page, "preset-cmd");
      await expect(presetRow).toHaveAccessibleName("/preset-cmd, Review a change for bugs");
      await expect(presetRow.getByText("approval-test")).toHaveCount(0);
      await presetRow.click();
      await expectComposerText(composer, "Review");
      await expect(
        SEL.text(
          page,
          "Inserted /preset-cmd without its preset. This agent keeps its own settings; start a new agent to use the preset.",
        ),
      ).toBeVisible();
    });

    expect(await userMessages(daemon, sharedAgent.agentId)).toEqual(before);
  });
});

test("typed /cmd steers a running turn", async ({ page, daemon, commands, agent, openAgent }) => {
  await commands.write("review-change.md", REVIEW_CHANGE_MD);
  const hold = "hold a running shell tool call for 300000ms";
  // Holds longer than the test timeout; stopped in `finally`.
  const busy = await agent("Busy", { prompt: hold, wait: false });
  try {
    await expect
      .poll(async () =>
        (await daemon.agentTimeline(busy.agentId)).some(
          (item) => item.type === "tool_call" && item.status === "running",
        ),
      )
      .toBe(true);
    const composer = await openAgent(busy);

    await typeCommand(page, composer, "busy");
    await composer.press("Enter");

    await expect(
      SEL.text(page, reviewChangeExpanded("busy")).filter({ visible: true }),
    ).toHaveCount(1);
    await expect(SEL.text(page, "/review-change busy")).toHaveCount(0);
    await expect
      .poll(async () => {
        const items = await daemon.agentTimeline(busy.agentId);
        const holdAt = items.findIndex(
          (item) => item.type === "user_message" && item.text === hold,
        );
        const toolAt = items.findIndex(
          (item) => item.type === "tool_call" && item.status === "running",
        );
        const steerAt = items.findIndex(
          (item) => item.type === "user_message" && item.text === reviewChangeExpanded("busy"),
        );
        return holdAt >= 0 && holdAt < toolAt && toolAt < steerAt;
      })
      .toBe(true);
    // Steered, not replaced: the original turn is still running.
    expect(await daemon.inspectAgent(busy.agentId)).toMatchObject({ status: "running" });
  } finally {
    await daemon.paseo(["stop", busy.agentId]).catch(() => {});
  }
});

interface ScrollNode {
  scrollHeight: number;
  clientHeight: number;
  querySelectorAll(selector: string): Iterable<ScrollNode>;
}

/** Runs in the page: whether `root` or any descendant has vertical overflow scrolling. */
function hasVerticalScroll(root: unknown): boolean {
  const node = root as ScrollNode;
  const styleOf = (
    globalThis as unknown as { getComputedStyle(el: ScrollNode): { overflowY: string } }
  ).getComputedStyle;
  for (const el of [node, ...node.querySelectorAll("*")]) {
    const overflowY = styleOf(el).overflowY;
    if ((overflowY === "auto" || overflowY === "scroll") && el.scrollHeight > el.clientHeight) {
      return true;
    }
  }
  return false;
}

/** `/review-change` with a mock preset that sets `fields`. */
const presetMd = (fields: string) => `---
description: Review a change for bugs
paseo-provider: mock
${fields}
---
Review $ARGUMENTS
`;

test("typed /cmd with a preset warns before and after sending, applies the preset, and scrolls in a compact sheet", async ({
  page,
  daemon,
  commands,
  agent,
  openAgent,
}) => {
  await commands.write("review-change.md", presetMd("paseo-mode: approval-test"));
  const demo = await agent("Preset");
  const composer = await openAgent(demo);
  const pill = page.getByRole("button", {
    name: "/review-change will use this agent's settings. Its preset differs: mode approval-test (agent: load-test).",
    exact: true,
  });

  await test.step("Warn before/after send, inspect popover, and apply preset", async () => {
    // Sending anyway runs it with the agent's settings.
    await typeCommand(page, composer, "x");
    await expect(pill).toBeVisible();
    await composer.press("Enter");
    await expect
      .poll(async () => (await userMessages(daemon, demo.agentId)).at(-1))
      .toBe("Review x");
    await expect(pill).toBeHidden();
    await expect(
      SEL.text(
        page,
        "/review-change ran with this agent's settings. Its preset differs: mode approval-test (agent: load-test).",
      ),
    ).toBeVisible();
    expect(await daemon.inspectAgent(demo.agentId)).toMatchObject({ mode: "load-test" });

    await typeCommand(page, composer, "y");
    await pill.click();
    const heading = page.getByText("/review-change · Preset differs", { exact: true });
    await expect(heading).toBeVisible();
    // The 420px popover leaves about 396px after horizontal padding.
    const width = await heading.evaluate(
      (el: unknown) => (el as { clientWidth: number }).clientWidth,
    );
    expect(width).toBeGreaterThanOrEqual(390);
    await expect(
      page.getByText("Sending uses current settings. Apply the preset to update this agent.", {
        exact: true,
      }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Apply preset", exact: true }).click();
    await expect(pill).toBeHidden();
    await expect
      .poll(() => daemon.inspectAgent(demo.agentId))
      .toMatchObject({ mode: "approval-test" });
    // The prompt is untouched and focused, ready to send.
    await expectComposerText(composer, "/review-change y");
    await expect(composer).toBeFocused();
    await composer.press("Enter");
    await expect
      .poll(async () => (await userMessages(daemon, demo.agentId)).at(-1))
      .toBe("Review y");
  });

  await test.step("Long preset details scroll in a short compact sheet", async () => {
    const longId = (prefix: string) =>
      `${prefix}-${Array.from({ length: 12 }, (_, i) => `segment-${i}`).join("-")}`;
    await commands.write(
      "long-preset.md",
      `---
description: Long preset ids
paseo-provider: mock
paseo-model: ${longId("model")}
paseo-mode: ${longId("mode")}
paseo-thinking: ${longId("thinking")}
---
Review $ARGUMENTS
`,
    );
    await page.setViewportSize({ width: 390, height: 340 });
    await expect(SEL.compactShell(page)).toBeAttached();

    const prompt = "/long-preset keep this prompt";
    await composer.fill(prompt);
    const longPill = page.getByRole("button", {
      name: /^\/long-preset will use this agent's settings\./,
    });
    await expect(longPill).toBeVisible();
    await longPill.click();

    const sheet = SEL.bottomSheet(page).filter({
      has: page.getByText("/long-preset · Preset differs", { exact: true }),
    });
    await expect(sheet).toBeVisible();
    await expect.poll(() => sheet.evaluate(hasVerticalScroll)).toBe(true);

    const applyButton = sheet.getByRole("button", { name: "Apply preset", exact: true });
    const dismissButton = sheet.getByRole("button", { name: "Keep current", exact: true });
    await dismissButton.scrollIntoViewIfNeeded();
    await expect(applyButton).toBeInViewport();
    await expect(dismissButton).toBeInViewport();
    await dismissButton.click();

    await expect(sheet).toBeHidden();
    await expect(longPill).toBeHidden();
    await expectComposerText(composer, prompt);
    await expect(composer).toBeFocused();
  });
});

test("preset details keep labels whole and values readable at a large Interface size", async ({
  page,
  commands,
  sharedAgent,
  openAgent,
}) => {
  // Paseo's Interface size, as its Settings saves it. Applied on the next navigation.
  await page.addInitScript((size: number) => {
    const storage = (
      globalThis as unknown as {
        localStorage: {
          getItem(key: string): string | null;
          setItem(key: string, value: string): void;
        };
      }
    ).localStorage;
    const key = "@paseo:app-settings";
    const settings = JSON.parse(storage.getItem(key) ?? "{}") as Record<string, unknown>;
    storage.setItem(key, JSON.stringify({ ...settings, uiBaseFontSize: size }));
  }, 21);
  await commands.write(
    "review-change.md",
    `---
description: Review a change for bugs
paseo-provider: mock
paseo-model: ten-second-stream
paseo-mode: approval-test
paseo-thinking: high
---
Review $ARGUMENTS
`,
  );
  const composer = await openAgent(sharedAgent);
  await typeCommand(page, composer, "x");
  await page
    .getByRole("button", { name: /^\/review-change will use this agent's settings\./ })
    .click();
  const heading = page.getByText(/^\/review-change · Preset (differs|unverified)$/);
  await expect(heading).toBeVisible();

  interface BoxNode {
    getBoundingClientRect(): { width: number };
  }
  const width = (locator: Locator) =>
    locator.evaluate((el: unknown) => (el as BoxNode).getBoundingClientRect().width);
  // Line boxes of an element's text: a label stretches to its row's height, so count lines instead.
  const lines = (locator: Locator) =>
    locator.evaluate((el: unknown) => {
      const doc = (
        globalThis as unknown as {
          document: {
            createRange(): {
              selectNodeContents(node: unknown): void;
              getClientRects(): { length: number };
            };
          };
        }
      ).document;
      const range = doc.createRange();
      range.selectNodeContents(el);
      return range.getClientRects().length;
    });
  // The larger size took effect: Paseo's default secondary text is 13px.
  const fontSize = await page
    .getByText("Current", { exact: true })
    .first()
    .evaluate((el: unknown) =>
      parseFloat(
        (
          globalThis as unknown as { getComputedStyle(node: unknown): { fontSize: string } }
        ).getComputedStyle(el).fontSize,
      ),
    );
  expect(fontSize).toBeGreaterThan(16);
  for (const label of ["Model", "Mode", "Thinking", "Current", "Preset"]) {
    const elements = await page.getByText(label, { exact: true }).all();
    expect(elements.length).toBeGreaterThan(0);
    // A label too wide for its column would wrap mid-word onto a second line.
    for (const element of elements) expect(await lines(element)).toBe(1);
  }
  // The value column keeps most of the 420px popover.
  expect(await width(page.getByText("approval-test", { exact: true }))).toBeGreaterThan(150);
});

test("a preset is unverified until Paseo resolves the agent's defaults, then matches or differs", async ({
  page,
  daemon,
  commands,
  agent,
  openAgent,
}) => {
  // The agent starts without a thinking level, so it runs on its model's default, `low`.
  const thinking = (level: string) => `paseo-model: five-minute-stream\npaseo-thinking: ${level}`;
  await commands.write("matches.md", presetMd(thinking("low")));
  await commands.write("differs.md", presetMd(thinking("high")));
  const demo = await agent("Preset defaults");
  const pill = (name: string, problem: string) =>
    page.getByRole("button", {
      name: `/${name} will use this agent's settings. ${problem}.`,
      exact: true,
    });
  const unverified = pill(
    "matches",
    "Couldn't verify the agent's defaults: thinking low (agent: default (unknown))",
  );
  // Paseo resolves defaults from its provider catalog for the agent's directory; hold that back, as
  // a slow provider would. Paseo doesn't load plugins until it has the host's own catalog.
  const frames = await proxyDaemonSockets(page, daemon.state.port);
  frames.hold(
    (reply) => reply.includes("get_providers_snapshot_response") && reply.includes('"cwd"'),
  );
  try {
    const composer = await openAgent(demo);
    await composer.fill("/matches x");
    await expect(unverified).toBeVisible();
    frames.release();
    await expect(unverified).toBeHidden();
    await expectComposerText(composer, "/matches x");
    await composer.fill("/differs x");
    await expect(pill("differs", "Its preset differs: thinking high (agent: low)")).toBeVisible();
    // Only the current command can have a pill, so /matches still has none.
    await composer.fill("/matches x");
    await expect(page.getByRole("button", { name: /will use this agent's settings/ })).toHaveCount(
      0,
    );
  } finally {
    frames.release();
  }
});
