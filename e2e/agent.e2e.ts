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
  await composer.pressSequentially(` ${args}`);
  await expect(popover).toBeHidden();
}

test("T7: typed /cmd sends the expanded template", async ({ page, daemon, commands, agent, openAgent }) => {
  await commands.write("review-change.md", REVIEW_CHANGE_MD);
  const demo = await agent("Typed");
  const composer = await openAgent(demo);

  await composer.click();
  await composer.pressSequentially("/review-change");
  const popover = SEL.autocomplete(page);
  await expect(popover.getByText("/review-change", { exact: true })).toBeVisible();
  await expect(popover.getByText("Review a change for bugs", { exact: true })).toBeVisible();
  await composer.pressSequentially(" the last commit");
  await expect(popover).toBeHidden();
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
