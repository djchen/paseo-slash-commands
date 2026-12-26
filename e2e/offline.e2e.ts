// Host outages that Paseo 0.21 rides out without closing the plugin's subscription: Settings and
// typed commands have to notice through `useHosts()` and connection errors instead.

import type { Page } from "@playwright/test";
import { openPluginSettings } from "../scripts/lib/paseo-ui.ts";
import {
  PRESET_MD,
  REVIEW_CHANGE_MD,
  SEL,
  commandMd,
  expect,
  proxyDaemonSockets,
  reviewChangeExpanded,
  test,
  userMessages,
} from "./fixtures.ts";

const RECONNECTED = "Review a change, after reconnecting";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
// The visible notice, not the hidden live region that announces the same text.
const offlineNotice = (page: Page) =>
  page
    .getByText(
      /^Not connected to .+\. Changes can't be saved and typed slash commands can't run until it reconnects\.$/,
    )
    .and(page.locator(':not([role="status"])'));
// The host's own offline state is shown on its card in the sidebar; our notice is the signal here.
const RECONNECT_MS = 60_000;
// Well under the plugin's 10 s lookup deadline; covers Paseo noticing the closed socket.
const FAIL_FAST_MS = 5_000;

// Paseo backs off between reconnect attempts.
test.describe.configure({ timeout: 3 * RECONNECT_MS });

test("a host outage blocks Settings changes, keeps the editor's draft, and reloads providers on reconnect", async ({
  page,
  daemon,
  commands,
}) => {
  await commands.write(
    "e2e-draft.md",
    PRESET_MD.replace("Review $ARGUMENTS", "Original $ARGUMENTS"),
  );
  await commands.write("e2e-other.md", commandMd("Other before", "Other"));
  const sockets = await proxyDaemonSockets(page, daemon.state.port);
  await openPluginSettings(page, daemon.state);
  const edit = page.getByRole("button", { name: /^Edit \/e2e-draft(,|$)/ });
  await expect(edit).toBeEnabled();

  const template = page.getByLabel("Command template");
  try {
    // The editor only opens online, so drop the host while the provider list is being read.
    sockets.mute();
    await edit.click();
    await expect(page.getByText("Loading this host's providers…", { exact: true })).toBeVisible();
    await template.fill("Edited $ARGUMENTS");
    await expect(button(page, "Save")).toBeEnabled();

    sockets.block();
    await expect(offlineNotice(page)).toBeVisible({ timeout: RECONNECT_MS });
    // The whole message, so the host's internal ID isn't in it.
    await expect(
      page.getByText("Couldn't load this host's providers: the host couldn't be reached.", {
        exact: true,
      }),
    ).toBeVisible({ timeout: RECONNECT_MS });
    await expect(button(page, "Save")).toBeDisabled();
    await expect(template).toHaveValue("Edited $ARGUMENTS");
    await expect(button(page, "Cancel")).toBeEnabled();
    // Changed elsewhere while disconnected; the list catches up after reconnecting.
    await commands.write("e2e-other.md", commandMd("Other after", "Other"));
  } finally {
    sockets.unblock();
  }

  await expect(offlineNotice(page)).toBeHidden({ timeout: RECONNECT_MS });
  // Without pressing Retry.
  await expect(page.getByRole("button", { name: /^Preset provider: / })).toBeVisible({
    timeout: RECONNECT_MS,
  });
  await expect(button(page, "Save")).toBeEnabled({ timeout: RECONNECT_MS });
  await expect(template).toHaveValue("Edited $ARGUMENTS");
  await button(page, "Save").click();
  await expect(page.getByText("Saved /e2e-draft", { exact: true })).toBeVisible();
  await expect.poll(() => commands.read("e2e-draft.md")).toContain("Edited $ARGUMENTS");
  await expect(
    page.getByRole("button", { name: "Edit /e2e-other, Other after", exact: true }),
  ).toBeVisible({ timeout: RECONNECT_MS });
});

test("a failed Retry keeps the preset pills, an open picker, and keyboard focus", async ({
  page,
  daemon,
  commands,
}) => {
  await commands.write(
    "e2e-broken.md",
    "---\ndescription: Broken\npaseo-provider: broken\n---\nReview $ARGUMENTS\n",
  );
  await daemon.configureProvider("broken", {
    extends: "acp",
    label: "Broken",
    command: ["false"],
    enabled: true,
  });
  const sockets = await proxyDaemonSockets(page, daemon.state.port);
  const provider = page.getByRole("button", { name: /^Preset provider: / });
  const problem = page.getByText(/^Couldn't check the broken provider on this host: /);
  const outdated = page.getByText(/^Couldn't reload this host's providers, so these choices may/);
  const dialog = page.getByRole("dialog").filter({ has: page.getByRole("radiogroup") });
  const focusedOption = dialog.locator('[role="radio"]:focus');
  /** Presses Retry by keyboard, with the reload left waiting for a reply. */
  const retry = async () => {
    await expect(problem).toBeVisible({ timeout: RECONNECT_MS });
    sockets.mute();
    await button(page, "Retry").focus();
    await page.keyboard.press("Enter");
    await expect(provider).toBeFocused();
  };
  try {
    await openPluginSettings(page, daemon.state);
    await page.getByRole("button", { name: /^Edit \/e2e-broken(,|$)/ }).click();

    await test.step("on the Provider pill", async () => {
      await retry();
      sockets.block();
      await expect(outdated).toBeVisible({ timeout: RECONNECT_MS });
      await expect(provider).toBeFocused();
      sockets.unblock();
      await expect(outdated).toBeHidden({ timeout: RECONNECT_MS });
      await expect(provider).toBeFocused();
    });

    await test.step("in the open Provider picker", async () => {
      await retry();
      await page.keyboard.press("Enter");
      await expect(focusedOption).toHaveCount(1);
      sockets.block();
      await expect(outdated).toBeAttached({ timeout: RECONNECT_MS });
      await expect(focusedOption).toHaveCount(1);
      sockets.unblock();
      await expect(outdated).toHaveCount(0, { timeout: RECONNECT_MS });
      await expect(focusedOption).toHaveCount(1);
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(provider).toBeFocused();
    });

    await test.step("on another provider's unsaved mode", async () => {
      await retry();
      sockets.block();
      await expect(outdated).toBeVisible({ timeout: RECONNECT_MS });
      await provider.click();
      await dialog.getByRole("radio", { name: "Mock Load Test", exact: true }).click();
      await page.getByRole("button", { name: /^Preset mode: / }).click();
      await expect(focusedOption).toHaveCount(1);
      await page.keyboard.press("ArrowDown");
      const mode = await focusedOption.getAttribute("aria-label");
      expect(mode).not.toContain("Don't change");
      sockets.unblock();
      await expect(outdated).toHaveCount(0, { timeout: RECONNECT_MS });
      await expect(focusedOption).toHaveAccessibleName(mode!);
      await page.keyboard.press("Space");
      await expect(page.getByRole("button", { name: `Preset mode: ${mode}` })).toBeFocused();
    });
  } finally {
    sockets.unblock();
    await daemon.configureProvider("broken", { enabled: false });
  }
});

test("cancelling Delete returns focus to Search when an outage disables the problem row's button", async ({
  page,
  daemon,
  commands,
}) => {
  await commands.write("broken.md", "");
  const sockets = await proxyDaemonSockets(page, daemon.state.port);
  await openPluginSettings(page, daemon.state);
  await button(page, "Delete broken.md").click();
  const confirm = button(page, "Delete");
  await expect(confirm).toBeEnabled();
  try {
    sockets.block();
    await expect(confirm).toBeDisabled({ timeout: RECONNECT_MS });
    await button(page, "Cancel").click();
    await expect(page.getByLabel("Search commands")).toBeFocused();
  } finally {
    sockets.unblock();
  }
});

test("typed /cmd during a host outage explains it didn't run, and runs once reconnected", async ({
  page,
  daemon,
  commands,
  sharedAgent,
  openAgent,
}) => {
  await commands.write("review-change.md", REVIEW_CHANGE_MD);
  const sockets = await proxyDaemonSockets(page, daemon.state.port);
  const composer = await openAgent(sharedAgent);

  // Registered: autocomplete offers it.
  await expect(SEL.commandsButton(page)).toBeVisible();
  await composer.click();
  await composer.pressSequentially("/review-change");
  await expect(SEL.autocomplete(page).getByText("/review-change", { exact: true })).toBeVisible();
  await composer.fill("");
  const before = await userMessages(daemon, sharedAgent.agentId);

  try {
    // Hanging, so the client waits in `connecting` and would hold the lookup rather than fail it.
    sockets.block({ hang: true });
    await composer.pressSequentially("/review-change x");
    await expect(SEL.autocomplete(page)).toBeHidden();
    // Mid-attempt: between attempts (backoff) Paseo fails requests at once anyway.
    await expect.poll(() => sockets.hanging(), { timeout: RECONNECT_MS }).toBeGreaterThan(0);
    await composer.press("Enter");
    // Refused up front rather than held until Paseo's 60 s request timeout, or the plugin's own
    // lookup deadline (which says the host didn't answer in time).
    await expect(
      SEL.text(
        page,
        "/review-change didn't run because the host couldn't be reached. Try again once it reconnects.",
      ),
    ).toBeVisible({ timeout: FAIL_FAST_MS });
    // Changed while disconnected, so the new description proves a fresh snapshot arrived.
    await commands.write(
      "review-change.md",
      commandMd(RECONNECTED, reviewChangeExpanded("$ARGUMENTS")),
    );
  } finally {
    sockets.unblock();
  }
  expect(await userMessages(daemon, sharedAgent.agentId)).toEqual(before);

  // Wait for the list to be back (the command won't run until it is), then send once (never retry:
  // a retry could duplicate the message). Daemon traffic and the Commands button don't prove it:
  // the button stays visible throughout, and a hello can arrive before a fresh snapshot.
  await composer.fill("");
  await composer.pressSequentially("/review-change");
  await expect(SEL.autocomplete(page).getByText(RECONNECTED, { exact: true })).toBeVisible({
    timeout: RECONNECT_MS,
  });
  await composer.fill("/review-change y");
  // Enter would pick a suggestion instead of sending while the list is still open.
  await expect(SEL.autocomplete(page)).toBeHidden();
  await composer.press("Enter");
  await expect
    .poll(async () => (await userMessages(daemon, sharedAgent.agentId)).slice(before.length))
    .toEqual([reviewChangeExpanded("y")]);
});

for (const row of [
  { when: "while the host is offline", midRead: false },
  { when: "just before the host drops", midRead: true },
])
  test(`a preset picked ${row.when} says so promptly, and applies once reconnected`, async ({
    page,
    daemon,
    commands,
    openNewWorkspace,
  }) => {
    await commands.write("preset-review.md", PRESET_MD);
    const sockets = await proxyDaemonSockets(page, daemon.state.port);
    const composer = await openNewWorkspace();
    await composer.fill("the last commit");
    const pick = async () => {
      await SEL.commandsButton(page).click();
      await SEL.slashCommandRow(page, "preset-review").click();
    };
    const failed = page.getByText(/^\/preset-review wasn't applied/);
    try {
      if (row.midRead) {
        sockets.mute();
        await pick();
        await expect.poll(() => sockets.muted()).toBeGreaterThan(0);
        sockets.block({ hang: true });
      } else {
        sockets.block({ hang: true });
        await expect.poll(() => sockets.hanging(), { timeout: RECONNECT_MS }).toBeGreaterThan(0);
        await pick();
      }
      await expect(failed).toBeVisible({ timeout: FAIL_FAST_MS });
      if (!row.midRead)
        await expect(failed).toHaveText(
          "/preset-review wasn't applied because the host couldn't be reached. Try again once it reconnects.",
        );
      await expect(composer).toHaveValue("the last commit");
    } finally {
      sockets.unblock();
    }

    // Nothing is left holding the lock, and the reconnected client is used without reopening.
    await expect(async () => {
      await expect(failed).toBeHidden({ timeout: 1_000 });
      await pick();
      await expect(composer).toHaveValue("Review the last commit", { timeout: FAIL_FAST_MS });
    }).toPass({ timeout: RECONNECT_MS });
  });
