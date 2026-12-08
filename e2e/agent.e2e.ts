// Existing-agent flows against Paseo's dev-only `mock` provider. Each test creates its own agent.

import type { Locator, Page } from "@playwright/test";
import { REVIEW_CHANGE_MD, SEL, commandMd, expect, test, userMessages } from "./fixtures.ts";

const expanded = (args: string) => `Review ${args} for bugs and suggest the smallest fix for each finding.`;
const commandsButton = (page: Page) => page.getByRole("button", { name: "Commands", exact: true });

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

test("T7: typed /cmd sends the expanded template", async ({ page, daemon, commands, agent, openAgent }) => {
  await commands.write("review-change.md", REVIEW_CHANGE_MD);
  const demo = await agent("Typed");
  const composer = await openAgent(demo);

  await typeCommand(page, composer, "the last commit");
  await composer.press("Enter");

  await expect(SEL.text(page, expanded("the last commit")).first()).toBeVisible();
  await expect(SEL.text(page, "/review-change the last commit")).toHaveCount(0);
  await expect.poll(async () => (await userMessages(daemon, demo.agentId)).at(-1)).toBe(expanded("the last commit"));

  // A disk edit reaches the next send.
  await commands.write("review-change.md", commandMd("Review a change for bugs", "Check $ARGUMENTS twice"));
  await typeCommand(page, composer, "foo");
  await composer.press("Enter");
  await expect.poll(async () => (await userMessages(daemon, demo.agentId)).at(-1)).toBe("Check foo twice");
});

test.describe("T8: unreadable commands folder", () => {
  test.skip(process.getuid?.() === 0, "root ignores folder permissions");
  test.use({ hostSettings: { alwaysShowPicker: true } });

  test("typed /cmd fails cleanly", async ({ page, daemon, commands, agent, openAgent }) => {
    await commands.write("review-change.md", REVIEW_CHANGE_MD);
    const demo = await agent("Unreadable");
    const composer = await openAgent(demo);

    // This page's store is ready with the command registered.
    await expect(commandsButton(page)).toBeVisible();
    await composer.click();
    await composer.pressSequentially("/review-change");
    await expect(SEL.autocomplete(page).getByText("/review-change", { exact: true })).toBeVisible();
    await composer.fill("");
    const before = await userMessages(daemon, demo.agentId);

    try {
      await commands.chmod(0o000);
      // The store leaves `ready` but keeps the last good names registered. Don't reload: a fresh
      // page would have no last good snapshot and would send the text literally.
      await expect(commandsButton(page)).toBeHidden();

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
            "Slash commands are unavailable because the commands folder couldn't be read. See Slash Commands in Settings.",
          ),
        ).toBeVisible(),
        composer.press("Enter"),
      ]);
      await expect(composer).toHaveValue("");
      expect(await userMessages(daemon, demo.agentId)).toEqual(before);
    } finally {
      await commands.chmod(0o755);
    }
    await expect(commandsButton(page)).toBeVisible();
  });
});

test("T9: picker in existing agents expands without Expand or sending", async ({
  settingsPage,
  page,
  daemon,
  commands,
  agent,
  openAgent,
}) => {
  const toggle = settingsPage.getByRole("switch", { name: "Show command picker in existing agents" });
  await toggle.click();
  // The switch saves composer.json before it shows as checked, so pages loaded next see it.
  await expect(toggle).toBeChecked();

  await commands.write("review-change.md", REVIEW_CHANGE_MD);
  const demo = await agent("Picker");
  const composer = await openAgent(demo);
  await expect(commandsButton(page)).toBeVisible();
  const before = await userMessages(daemon, demo.agentId);

  // The new-workspace composer would offer Expand for this draft; agents don't.
  await composer.fill("/review-change abc");
  await expect(commandsButton(page)).toBeVisible();
  await expect(page.getByRole("button", { name: "Expand /review-change", exact: true })).toHaveCount(0);

  await composer.fill("abc");
  await commandsButton(page).click();
  await SEL.pickerOption(page, "/review-change").click();
  await expect(composer).toHaveValue(expanded("abc"));
  expect(await userMessages(daemon, demo.agentId)).toEqual(before);
});

test.describe("keyboard picker with the existing-agent picker enabled", () => {
  test.use({ hostSettings: { alwaysShowPicker: true } });

  test("the shortcut and Command Center insert without sending", async ({ page, daemon, commands, agent, openAgent }) => {
    await commands.write("review-change.md", REVIEW_CHANGE_MD);
    await commands.write("summarize.md", commandMd("Summarize a change", "Summarize $ARGUMENTS"));
    const demo = await agent("Keyboard picker");
    const composer = await openAgent(demo);
    const before = await userMessages(daemon, demo.agentId);
    const search = SEL.slashCommandSearch(page);
    const review = SEL.slashCommandRow(page, "review-change");
    const summarize = SEL.slashCommandRow(page, "summarize");
    await expect(commandsButton(page)).toBeVisible();

    // Escape dismisses without touching the prompt; observe where focus lands.
    await composer.fill("kept as typed");
    await composer.press("ControlOrMeta+Alt+Slash");
    await expect(search).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(search).toBeHidden();
    await expect(composer).toHaveValue("kept as typed");
    await expect(composer).toBeFocused();

    await composer.fill("from the shortcut");
    await composer.press("ControlOrMeta+Alt+Slash");
    await expect(search).toBeFocused();
    await review.click();
    await expect(search).toBeHidden();
    await expect(composer).toHaveValue(expanded("from the shortcut"));
    await expect(composer).toBeFocused();

    // The Command Center restores focus to the composer as it closes; keystrokes must still reach the search.
    await composer.fill("from Command Center");
    await composer.press("ControlOrMeta+K");
    await SEL.commandCenterInput(page).fill("Insert slash");
    await SEL.commandCenterSlashCommand(page).click();
    await expect(search).toBeFocused();
    await page.keyboard.type("review");
    await expect(search).toHaveValue("review");
    await expect(summarize).toBeHidden();
    await expect(composer).toHaveValue("from Command Center");
    await expect(search).toBeFocused();
    await expect(SEL.slashCommandStatus(page)).toHaveText("/review-change, Review a change for bugs, 1 of 1");
    await page.keyboard.press("Enter");
    await expect(search).toBeHidden();
    await expect(composer).toHaveValue(expanded("from Command Center"));
    await expect(composer).toBeFocused();

    // Dismissing a picker opened from the Command Center returns focus to the composer too.
    await composer.fill("dismissed");
    await composer.press("ControlOrMeta+K");
    await SEL.commandCenterInput(page).fill("Insert slash");
    await SEL.commandCenterSlashCommand(page).click();
    await expect(search).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(search).toBeHidden();
    await expect(composer).toHaveValue("dismissed");
    await expect(composer).toBeFocused();
    expect(await userMessages(daemon, demo.agentId)).toEqual(before);
  });
});

test("the shortcut and Command Center row are unavailable with the existing-agent picker disabled", async ({
  page,
  commands,
  agent,
  openAgent,
}) => {
  await commands.write("review-change.md", REVIEW_CHANGE_MD);
  const demo = await agent("Picker disabled");
  const composer = await openAgent(demo);
  await typeCommand(page, composer, "abc");
  await composer.fill("abc");
  await expect(commandsButton(page)).toBeHidden();

  await composer.press("ControlOrMeta+Alt+Slash");
  await expect(SEL.slashCommandSearch(page)).toBeHidden();
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue("abc");
  await composer.press("ControlOrMeta+K");
  await SEL.commandCenterInput(page).fill("Insert slash");
  // Wait for the results to reflect the query (a row or the empty state) so the count isn't vacuous.
  const results = SEL.commandCenterResults(page);
  await expect(results.getByRole("button").or(results.getByText("No matches", { exact: true })).first()).toBeVisible();
  await expect(SEL.commandCenterSlashCommand(page)).toHaveCount(0);
});

test("T10: typed /cmd steers a running turn", async ({ page, daemon, commands, agent, openAgent }) => {
  await commands.write("review-change.md", REVIEW_CHANGE_MD);
  const hold = "hold a running shell tool call for 300000ms";
  // Holds longer than the test timeout; stopped in `finally`.
  const busy = await agent("Busy", { prompt: hold, wait: false });
  try {
    await expect
      .poll(async () =>
        (await daemon.agentTimeline(busy.agentId)).some((item) => item.type === "tool_call" && item.status === "running"),
      )
      .toBe(true);
    const composer = await openAgent(busy);

    await typeCommand(page, composer, "busy");
    await composer.press("Enter");

    await expect(SEL.text(page, expanded("busy")).first()).toBeVisible();
    await expect(SEL.text(page, "/review-change busy")).toHaveCount(0);
    await expect
      .poll(async () => {
        const items = await daemon.agentTimeline(busy.agentId);
        const holdAt = items.findIndex((item) => item.type === "user_message" && item.text === hold);
        const toolAt = items.findIndex((item) => item.type === "tool_call" && item.status === "running");
        const steerAt = items.findIndex((item) => item.type === "user_message" && item.text === expanded("busy"));
        return holdAt >= 0 && holdAt < toolAt && toolAt < steerAt;
      })
      .toBe(true);
    // Steered, not replaced: the original turn is still running.
    const agents = await daemon.paseoJson<Array<{ id: string; status: string }>>(["ls"]);
    expect(agents.find((a) => a.id === busy.agentId)?.status).toBe("running");
  } finally {
    await daemon.paseo(["stop", busy.agentId]).catch(() => {});
  }
});
