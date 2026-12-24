import type { Locator, Page, WebSocketRoute } from "@playwright/test";
import {
  REVIEW_CHANGE_MD,
  SEL,
  agentCount,
  commandMd,
  expect,
  isCommandsSettings,
  isDaemonSocket,
  reviewChangeExpanded,
  test,
} from "./fixtures.ts";
import { openWorkspaceDraft } from "../scripts/lib/paseo-ui.ts";
import type { CommandFiles } from "../scripts/lib/sandbox-files.ts";

test("Commands button in a new workspace expands without sending", async ({
  page,
  daemon,
  commands,
  openNewWorkspace,
}) => {
  await commands.write("review-change.md", REVIEW_CHANGE_MD);
  const agentsBefore = await agentCount(daemon);
  const composer = await openNewWorkspace();

  await composer.fill("the last commit");
  await SEL.commandsButton(page).click();
  await SEL.slashCommandRow(page, "review-change").click();
  await expect(composer).toHaveValue(reviewChangeExpanded("the last commit"));
  await expect(composer).toBeFocused();

  // $& and $$ in arguments stay literal.
  await composer.fill("/review-change HEAD~1 $& $$");
  await page.getByRole("button", { name: "Expand /review-change", exact: true }).click();
  await expect(composer).toHaveValue(reviewChangeExpanded("HEAD~1 $& $$"));

  // Nothing was sent by either path.
  expect(new URL(page.url()).pathname).toBe("/new");
  expect(await agentCount(daemon)).toBe(agentsBefore);
});

/** Writes cmd-10 … cmd-39: more commands than the picker shows at once. */
async function seedLongCatalog(commands: CommandFiles): Promise<void> {
  await Promise.all(
    Array.from({ length: 30 }, (_, k) =>
      commands.write(`cmd-${k + 10}.md`, commandMd(`Command ${k + 10}`, `Run ${k + 10}`)),
    ),
  );
}

/**
 * Switches to the phone-width layout. Do this before filling the composer: Paseo mounts a new one
 * for the layout, which can come back without text filled just before the switch.
 */
async function switchToCompactLayout(page: Page, height = 844): Promise<void> {
  await page.setViewportSize({ width: 390, height });
  await expect(SEL.compactShell(page)).toBeAttached();
}

async function openCompactSheet(page: Page, height = 844): Promise<Locator> {
  await switchToCompactLayout(page, height);
  await SEL.compactComposerSettings(page).click();
  await SEL.compactCommandsButton(page).click();
  return SEL.slashCommandSheet(page);
}

type Surface = "new workspace" | "workspace draft";

/** Opens the composer on `surface` and returns it. */
async function openSurface(
  page: Page,
  surface: Surface,
  baseUrl: string,
  openNewWorkspace: () => Promise<Locator>,
): Promise<Locator> {
  if (surface === "new workspace") {
    const composer = await openNewWorkspace();
    expect(new URL(page.url()).pathname).toBe("/new");
    return composer;
  }
  const composer = await openWorkspaceDraft(page, { baseUrl, workspace: "main" });
  expect(new URL(page.url()).pathname).not.toBe("/new");
  return composer;
}

test("keyboard picker expands in new workspace without sending", async ({
  page,
  daemon,
  commands,
  openNewWorkspace,
}) => {
  await commands.write("review-change.md", REVIEW_CHANGE_MD);
  await commands.write("scan-change.md", commandMd("Scan a change for bugs", "Scan $ARGUMENTS"));
  await commands.write("summarize.md", commandMd("Summarize a change", "Summarize $ARGUMENTS"));
  const agentsBefore = await agentCount(daemon);
  const composer = await openSurface(page, "new workspace", daemon.state.baseUrl, openNewWorkspace);

  const search = SEL.slashCommandSearch(page);
  const status = SEL.slashCommandStatus(page);
  await expect(SEL.commandsButton(page)).toBeVisible();
  await composer.fill("the last commit");
  await composer.press("ControlOrMeta+Alt+Slash");
  await expect(search).toBeFocused();
  const dialog = page.getByRole("dialog").filter({ has: search });
  await expect(SEL.slashCommandShortcut(dialog)).toBeVisible();
  await search.fill("nosuchcommand");
  await expect(status).toHaveText("No matching commands.");
  // The empty list, not the status region that repeats it.
  const emptyList = (text: string) =>
    dialog.getByText(text, { exact: true }).and(page.locator(":not([role=status])"));
  await expect(emptyList("No matching commands.")).toBeVisible();
  await search.fill("no such command");
  const hint = "No matching commands. To add arguments, start with /name, like /review src.";
  await expect(status).toHaveText(hint);
  await expect(emptyList(hint)).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(status).toHaveText(hint);
  await expect(search).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(search).toBeHidden();
  await expect(composer).toHaveValue("the last commit");
  await expect(composer).toBeFocused();

  await page.keyboard.press("ControlOrMeta+Alt+Slash");
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("");
  const review = SEL.slashCommandRow(page, "review-change");
  const scan = SEL.slashCommandRow(page, "scan-change");
  const summarize = SEL.slashCommandRow(page, "summarize");
  await expect(summarize).toBeVisible();
  await expect(status).toHaveText("/review-change, Review a change for bugs, 1 of 3");
  await search.fill("BUGS");
  await expect(summarize).toBeHidden();
  await expect(review).toBeVisible();
  await expect(scan).toBeVisible();
  await expect(status).toHaveText("/review-change, Review a change for bugs, 1 of 2");
  await page.keyboard.press("ArrowUp");
  await expect(status).toHaveText("/scan-change, Scan a change for bugs, 2 of 2");
  await page.keyboard.press("ArrowDown");
  await expect(status).toHaveText("/review-change, Review a change for bugs, 1 of 2");
  await page.keyboard.press("ArrowDown");
  await expect(status).toHaveText("/scan-change, Scan a change for bugs, 2 of 2");
  await expect(search).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(search).toBeHidden();
  await expect(composer).toHaveValue("Scan the last commit");
  await expect(composer).toBeFocused();
  expect(await agentCount(daemon)).toBe(agentsBefore);
});

test("keyboard picker expands in a workspace draft without sending", async ({
  page,
  daemon,
  commands,
  openNewWorkspace,
}) => {
  await commands.write("review-change.md", REVIEW_CHANGE_MD);
  const agentsBefore = await agentCount(daemon);
  const composer = await openSurface(
    page,
    "workspace draft",
    daemon.state.baseUrl,
    openNewWorkspace,
  );
  const search = SEL.slashCommandSearch(page);
  const status = SEL.slashCommandStatus(page);
  await expect(SEL.commandsButton(page)).toBeVisible();
  await composer.fill("the last commit");
  await composer.press("ControlOrMeta+Alt+Slash");
  await expect(search).toBeFocused();
  // The draft composer handles the empty list, Escape, and refocus on its own path.
  await search.fill("no such command");
  const hint = "No matching commands. To add arguments, start with /name, like /review src.";
  await expect(status).toHaveText(hint);
  await page.keyboard.press("Enter");
  await expect(status).toHaveText(hint);
  await page.keyboard.press("Escape");
  await expect(search).toBeHidden();
  await expect(composer).toHaveValue("the last commit");
  await expect(composer).toBeFocused();

  await page.keyboard.press("ControlOrMeta+Alt+Slash");
  await expect(search).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(search).toBeHidden();
  await expect(composer).toHaveValue(reviewChangeExpanded("the last commit"));
  await expect(composer).toBeFocused();
  expect(await agentCount(daemon)).toBe(agentsBefore);
});

for (const surface of ["new workspace", "workspace draft"] as const) {
  test(`keyboard picker in ${surface} inserts after a resize re-snapshots the composer`, async ({
    page,
    daemon,
    commands,
    openNewWorkspace,
  }) => {
    await commands.write("review-change.md", REVIEW_CHANGE_MD);
    const agentsBefore = await agentCount(daemon);
    const composer = await openSurface(page, surface, daemon.state.baseUrl, openNewWorkspace);
    const search = SEL.slashCommandSearch(page);
    await expect(SEL.commandsButton(page)).toBeVisible();
    await composer.fill("the last commit");
    await composer.press("ControlOrMeta+Alt+Slash");
    await expect(search).toBeFocused();
    await expect(SEL.slashCommandStatus(page)).toHaveText(
      "/review-change, Review a change for bugs, 1 of 1",
    );

    // Crossing the 1200px breakpoint (staying above the compact layout) gives the draft a new
    // composer snapshot with the same prompt; the pick still inserts.
    await page.setViewportSize({ width: 1000, height: 900 });
    await expect(search).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(search).toBeHidden();
    await expect(composer).toHaveValue(reviewChangeExpanded("the last commit"));
    await expect(
      SEL.text(page, "Your message changed, so nothing was inserted. Pick again to insert."),
    ).toBeHidden();
    expect(await agentCount(daemon)).toBe(agentsBefore);
  });
}

test("keyboard picker keeps its highlight across catalog updates and drops it when the command is removed", async ({
  page,
  commands,
  openNewWorkspace,
}) => {
  await commands.write("review-change.md", REVIEW_CHANGE_MD);
  await commands.write("scan-change.md", commandMd("Scan a change for bugs", "Scan $ARGUMENTS"));
  const composer = await openNewWorkspace();
  const search = SEL.slashCommandSearch(page);
  const status = SEL.slashCommandStatus(page);
  const added = SEL.slashCommandRow(page, "audit-change");

  await composer.fill("the last commit");
  await composer.press("ControlOrMeta+Alt+Slash");
  await expect(search).toBeFocused();
  // The initial highlight reaches the live region after it mounts, without moving focus.
  await expect(status).toHaveText("/review-change, Review a change for bugs, 1 of 2");
  await expect(search).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(status).toHaveText("/scan-change, Scan a change for bugs, 2 of 2");

  // A command sorted ahead of the highlight shifts its position but not the highlighted command.
  await commands.write("audit-change.md", commandMd("Audit a change", "Audit $ARGUMENTS"));
  await expect(added).toBeVisible();
  await expect(status).toHaveText("/scan-change, Scan a change for bugs, 3 of 3");

  // Removing the highlighted command leaves nothing for Enter until the user navigates again.
  await commands.remove("scan-change.md");
  await expect(status).toHaveText(
    "/scan-change is no longer available. 2 commands. Use the arrow keys to choose one.",
  );
  await page.keyboard.press("Enter");
  await expect(search).toBeFocused();
  await expect(status).toHaveText(
    "/scan-change is no longer available. 2 commands. Use the arrow keys to choose one.",
  );
  await expect(composer).toHaveValue("the last commit");

  await page.keyboard.press("ArrowUp");
  await expect(status).toHaveText("/review-change, Review a change for bugs, 2 of 2");

  // The catalog change gave the composer a new snapshot, but the unchanged prompt keeps the pick.
  await page.keyboard.press("Enter");
  await expect(search).toBeHidden();
  await expect(composer).toHaveValue(reviewChangeExpanded("the last commit"));
  await expect(
    SEL.text(page, "Your message changed, so nothing was inserted. Pick again to insert."),
  ).toBeHidden();
});

test.describe("picker arguments", () => {
  test.beforeEach(async ({ commands }) => {
    await commands.write("review-change.md", REVIEW_CHANGE_MD);
    await commands.write("review.md", commandMd("Review", "Look over $ARGUMENTS"));
    await commands.write("summarize.md", commandMd("Summarize a change", "Summarize $ARGUMENTS"));
  });

  test("/name arguments, Tab, and → insert without sending", async ({
    page,
    daemon,
    openNewWorkspace,
  }) => {
    const agentsBefore = await agentCount(daemon);
    const composer = await openNewWorkspace();
    const search = SEL.slashCommandSearch(page);
    const status = SEL.slashCommandStatus(page);
    const open = async () => {
      await composer.press("ControlOrMeta+Alt+Slash");
      await expect(search).toBeFocused();
    };

    // `/name arguments` narrows to the command and uses the arguments as typed.
    await composer.fill("");
    await open();
    await search.fill("/review-change some args");
    await expect(SEL.slashCommandRow(page, "review-change")).toHaveAccessibleName(
      "/review-change, arguments: some args",
    );
    await expect(SEL.slashCommandRow(page, "summarize")).toHaveCount(0);
    await expect(status).toHaveText("/review-change selected. Type arguments, then press Enter.");
    await page.keyboard.press("Enter");
    await expect(search).toBeHidden();
    await expect(composer).toHaveValue(reviewChangeExpanded("some args"));

    // Without a slash, `review bugs` is a search too, and it matches nothing.
    await composer.fill("");
    await open();
    await search.fill("review bugs");
    await expect(status).toHaveText(
      "No matching commands. To add arguments, start with /name, like /review src.",
    );
    await page.keyboard.press("Enter");
    await expect(search).toBeFocused();

    // Tab completes the highlighted name; arguments follow.
    await search.fill("summ");
    await expect(status).toHaveText("/summarize, Summarize a change, 1 of 1");
    await page.keyboard.press("Tab");
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("/summarize ");
    await page.keyboard.type("via Tab");
    await page.keyboard.press("Enter");
    await expect(search).toBeHidden();
    await expect(composer).toHaveValue("Summarize via Tab");

    // → does the same from a row that isn't highlighted, focusing the search with the caret at the end.
    await composer.fill("");
    await open();
    await expect(status).toHaveText("/review, Review, 1 of 3");
    const add = SEL.addArgumentsButton(page, "summarize");
    // Tab already does this on web, so the button stays out of the Tab order.
    await expect(add).toHaveAttribute("tabindex", "-1");
    await add.click();
    await expect(search).toBeFocused();
    await page.keyboard.type("via arrow");
    await expect(search).toHaveValue("/summarize via arrow");
    await expect(status).toHaveText("/summarize selected. Type arguments, then press Enter.");
    await page.keyboard.press("Enter");
    await expect(search).toBeHidden();
    await expect(composer).toHaveValue("Summarize via arrow");

    expect(new URL(page.url()).pathname).toBe("/new");
    expect(await agentCount(daemon)).toBe(agentsBefore);
  });

  test("bare text that starts with a command name searches templates instead of adding arguments", async ({
    page,
    daemon,
    commands,
    openNewWorkspace,
  }) => {
    await commands.write(
      "audit.md",
      commandMd("Audit", "First summarize the change, then audit $ARGUMENTS"),
    );
    const agentsBefore = await agentCount(daemon);
    const composer = await openNewWorkspace();
    const search = SEL.slashCommandSearch(page);
    const status = SEL.slashCommandStatus(page);

    // A phrase starting with /summarize's name finds /audit's template and uses the composer
    // message as its arguments.
    await composer.fill("my message");
    await composer.press("ControlOrMeta+Alt+Slash");
    await expect(search).toBeFocused();
    await search.fill("summarize the change");
    await expect(SEL.slashCommandRow(page, "audit")).toHaveAccessibleName(
      "/audit, Audit, matches template",
    );
    await expect(SEL.slashCommandRow(page, "summarize")).toHaveCount(0);
    await expect(status).toHaveText("/audit, Audit, matches template, 1 of 1");
    await page.keyboard.press("Enter");
    await expect(search).toBeHidden();
    await expect(composer).toHaveValue("First summarize the change, then audit my message");

    expect(await agentCount(daemon)).toBe(agentsBefore);
  });

  test("`/name ` with no arguments replaces the message instead of using it", async ({
    page,
    openNewWorkspace,
  }) => {
    const composer = await openNewWorkspace();
    const search = SEL.slashCommandSearch(page);
    await composer.fill("the last commit");
    await composer.press("ControlOrMeta+Alt+Slash");
    await search.fill("/summarize ");
    await expect(SEL.slashCommandRow(page, "summarize")).toHaveAccessibleName(
      "/summarize, no arguments",
    );
    await expect(SEL.slashCommandStatus(page)).toHaveText(
      "/summarize selected. Type arguments, then press Enter. Your message will be replaced.",
    );
    await page.keyboard.press("Enter");
    await expect(search).toBeHidden();
    await expect(composer).toHaveValue("Summarize");
  });

  test("the search field describes how arguments work", async ({
    page,
    commands,
    openNewWorkspace,
  }) => {
    const composer = await openNewWorkspace();
    const search = SEL.slashCommandSearch(page);
    const description = async () => {
      const id = await search.getAttribute("aria-describedby");
      expect(id).toBeTruthy();
      const helper = page.locator(`[id="${id}"]`);
      await expect(helper).toBeVisible();
      return helper;
    };

    await composer.fill("");
    await composer.press("ControlOrMeta+Alt+Slash");
    await expect(search).toHaveAttribute("placeholder", "Search, or /name arguments");
    await expect(await description()).toHaveText("Press Tab to add arguments.");
    await search.fill("/summarize x");
    await expect(await description()).toHaveText("Arguments are optional.");
    await expect(search).toHaveAccessibleDescription("Arguments are optional.");
    await page.keyboard.press("Escape");

    await composer.fill("the last commit");
    await composer.press("ControlOrMeta+Alt+Slash");
    await expect(await description()).toHaveText(
      "Picking a command uses your message as its arguments.",
    );
    await search.fill("/summarize x");
    await expect(await description()).toHaveText(
      "Arguments are optional. Your message will be replaced.",
    );
    await search.fill("summ");
    await expect(await description()).toHaveText(
      "Picking a command uses your message as its arguments.",
    );
    await page.keyboard.press("Escape");

    await commands.write(
      "e2e-hinted.md",
      '---\nargument-hint: "[file] [focus]"\n---\nFix $1 for $2\n',
    );
    await composer.fill("");
    await composer.press("ControlOrMeta+Alt+Slash");
    await search.fill("/e2e-hinted x");
    await expect(await description()).toHaveText("Arguments: [file] [focus].");
    // A template-only match shows an excerpt and says why it's listed.
    await search.fill("for $2");
    await expect(
      page.getByRole("button", { name: "/e2e-hinted, matches template", exact: true }),
    ).toBeVisible();
    await expect(page.getByText("Fix $1 for $2", { exact: true })).toBeVisible();
  });
});

test("an empty picker opens Settings with Manage commands", async ({
  page,
  daemon,
  openNewWorkspace,
}) => {
  const composer = await openNewWorkspace();
  const manage = SEL.manageCommandsButton(page);

  await composer.press("ControlOrMeta+Alt+Slash");
  await expect(
    page.getByText("No commands yet. Create one in Manage commands.", { exact: true }),
  ).toBeVisible();
  await expect(manage).toBeVisible();
  await expect(manage).toBeFocused();
  await expect(manage).toHaveAccessibleDescription(
    "No commands yet. Create one in Manage commands.",
  );
  await expect(SEL.slashCommandSearch(page)).toBeHidden();

  // Dismissing the empty picker returns focus to the composer.
  await page.keyboard.press("Escape");
  await expect(manage).toBeHidden();
  await expect(composer).toBeFocused();

  await composer.press("ControlOrMeta+Alt+Slash");
  await expect(manage).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(isCommandsSettings(daemon.state.serverId));
  await expect(SEL.pluginHeader(page)).toBeVisible();
});

test("a compact-layout empty picker focuses Manage commands in its sheet", async ({
  page,
  openNewWorkspace,
}) => {
  await openNewWorkspace();
  // The sheet mounts its content a frame after opening, so the first focus attempt finds nothing.
  const sheet = await openCompactSheet(page);
  const manage = sheet.getByRole("button", {
    name: "Manage commands",
    exact: true,
  });
  await expect(manage).toBeVisible();
  await expect(manage).toBeFocused();
  await expect(SEL.slashCommandShortcut(sheet)).toBeHidden();
});

test("the picker focuses the empty message when the last command disappears while searching", async ({
  page,
  commands,
  openNewWorkspace,
}) => {
  const composer = await openNewWorkspace();
  const manage = SEL.manageCommandsButton(page);
  const search = SEL.slashCommandSearch(page);
  const message = page.getByText("No commands yet. Create one in Manage commands.", {
    exact: true,
  });

  await composer.fill("the last commit");
  await composer.press("ControlOrMeta+Alt+Slash");
  await expect(manage).toBeFocused();
  await commands.write("review-change.md", REVIEW_CHANGE_MD);
  await expect(search).toBeFocused();
  await search.fill("review");
  await expect(SEL.slashCommandRow(page, "review-change")).toBeVisible();

  await commands.remove("review-change.md");
  await expect(message).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(message).toBeFocused();
  await page.keyboard.press("Space");
  await expect(message).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(manage).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(manage).toBeHidden();
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue("the last commit");
});

test("a compact-layout picker focuses the empty message when the last command disappears", async ({
  page,
  commands,
  openNewWorkspace,
}) => {
  await commands.write("review-change.md", REVIEW_CHANGE_MD);
  await openNewWorkspace();
  const sheet = await openCompactSheet(page);
  await expect(SEL.slashCommandSearch(page)).toBeFocused();

  // The sheet commits its new content after the picker's effects run.
  await commands.remove("review-change.md");
  await expect(
    sheet.getByText("No commands yet. Create one in Manage commands.", { exact: true }),
  ).toBeFocused();
});

test("Manage commands in a populated picker opens Settings without sending", async ({
  page,
  daemon,
  commands,
  openNewWorkspace,
}) => {
  // Written before the page loads, so the first snapshot already has it.
  await commands.write("review-change.md", REVIEW_CHANGE_MD);
  const agentsBefore = await agentCount(daemon);
  const composer = await openNewWorkspace();

  await composer.fill("the last commit");
  await SEL.commandsButton(page).click();
  await expect(SEL.slashCommandRow(page, "review-change")).toBeVisible();
  await SEL.manageCommandsButton(page).click();

  await expect(page).toHaveURL(isCommandsSettings(daemon.state.serverId));
  await expect(SEL.pluginHeader(page)).toBeVisible();
  expect(await agentCount(daemon)).toBe(agentsBefore);

  // Going back finds the composer with the picker closed.
  await page.goBack();
  await expect(SEL.composerInput(page)).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/new");
  await expect(SEL.slashCommandSearch(page)).toBeHidden();
  await expect(SEL.manageCommandsButton(page)).toBeHidden();
});

test("a long picker opens scrolled to its first command", async ({
  page,
  commands,
  openNewWorkspace,
}) => {
  // More commands than fit, so the list scrolls. Written before the page loads.
  await seedLongCatalog(commands);
  await openNewWorkspace();

  await SEL.commandsButton(page).click();
  await expect(SEL.slashCommandSearch(page)).toBeFocused();
  // Fully visible: not half-scrolled under the search field.
  await expect(SEL.slashCommandRow(page, "cmd-10")).toBeInViewport({ ratio: 1 });
  await expect(SEL.slashCommandRow(page, "cmd-39")).not.toBeInViewport();
  // With room to spare, the footer stays pinned below the scrolling list.
  await expect(SEL.manageCommandsButton(page)).toBeInViewport({ ratio: 1 });
});

test("a shrinking window keeps the picker's highlight in view", async ({
  page,
  commands,
  openNewWorkspace,
}) => {
  await seedLongCatalog(commands);
  await openNewWorkspace();
  await SEL.commandsButton(page).click();
  const search = SEL.slashCommandSearch(page);
  await expect(search).toBeFocused();
  for (let k = 0; k < 6; k++) await search.press("ArrowDown");
  await expect(SEL.slashCommandRow(page, "cmd-16")).toBeInViewport({ ratio: 1 });

  await page.setViewportSize({ width: 1440, height: 500 });
  await expect(SEL.slashCommandRow(page, "cmd-16")).toBeInViewport({ ratio: 1 });
  await expect(search).toBeFocused();
});

test("a short window gives the picker's room to results instead of Manage commands", async ({
  page,
  commands,
  openNewWorkspace,
}) => {
  await commands.write("review-change.md", REVIEW_CHANGE_MD);
  const composer = await openNewWorkspace();
  await page.setViewportSize({ width: 900, height: 330 });

  await SEL.commandsButton(page).click();
  const row = SEL.slashCommandRow(page, "review-change");
  // The list can end a few pixels short of a whole row; with the footer it was 0px tall.
  await expect(row).toBeInViewport({ ratio: 0.9 });
  await expect(SEL.manageCommandsButton(page)).toBeHidden();
  await row.click();
  await expect(composer).toHaveValue(/^Review /);

  // Growing the window brings the footer back, and shrinking it drops it again.
  await SEL.commandsButton(page).click();
  await expect(row).toBeVisible();
  await page.setViewportSize({ width: 900, height: 700 });
  await expect(SEL.manageCommandsButton(page)).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 900, height: 330 });
  await expect(SEL.manageCommandsButton(page)).toBeHidden();
  await expect(row).toBeInViewport({ ratio: 0.9 });
});

const PRESET_MD = `---
description: Review with a preset
paseo-provider: mock
paseo-model: ten-second-stream
paseo-mode: approval-test
paseo-thinking: high
---
Review $ARGUMENTS
`;

for (const surface of ["new workspace", "workspace draft"] as const) {
  test(`${surface}: picking a preset command sets the draft's controls and expands without sending`, async ({
    page,
    daemon,
    commands,
    openNewWorkspace,
  }) => {
    await commands.write("preset-review.md", PRESET_MD);
    const agentsBefore = await agentCount(daemon);
    const composer = await openSurface(page, surface, daemon.state.baseUrl, openNewWorkspace);
    await composer.fill("the last commit");
    await SEL.commandsButton(page).click();
    const row = SEL.slashCommandRow(page, "preset-review");
    await expect(SEL.slashCommandSearch(page)).toHaveAccessibleDescription(
      "Picking a command uses your message as its arguments.",
    );
    await expect(row).toHaveAccessibleName(
      "/preset-review, Review with a preset, preset: mock/ten-second-stream, mode approval-test, thinking high",
    );
    await row.click();
    await expect(composer).toHaveValue("Review the last commit");
    // Paseo's own controls show the mock catalog's labels for the preset's IDs.
    const box = SEL.composerBox(page);
    for (const label of ["Ten second stream", "High", "Approval test"])
      await expect(box).toContainText(label);
    expect(await agentCount(daemon)).toBe(agentsBefore);
    if (surface !== "new workspace") return;

    // The launched agent runs with the preset.
    await composer.press("Enter");
    await expect.poll(() => agentCount(daemon), { timeout: 30_000 }).toBe(agentsBefore + 1);
    const agents = await daemon.paseoJson<{ id: string; createdAt: string }[]>(["ls", "--all"]);
    const newest = agents.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))[0]!;
    expect(await daemon.paseoJson(["inspect", newest.id])).toMatchObject({
      Provider: "mock",
      Model: "ten-second-stream",
      Mode: "approval-test",
      Thinking: "high",
    });
  });
}

/**
 * Proxies the page's daemon sockets so a test can hold back what the daemon sends, as on a slow
 * connection. Install it before the page navigates: sockets opened earlier aren't routed.
 */
async function holdableDaemonFrames(page: Page, port: number) {
  let holding = false;
  const live = new Set<{ client: WebSocketRoute; held: (string | Buffer)[] }>();
  await page.routeWebSocket(isDaemonSocket(port), (client) => {
    const server = client.connectToServer();
    const socket = { client, held: [] as (string | Buffer)[] };
    live.add(socket);
    client.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (holding) socket.held.push(message);
      else client.send(message);
    });
    client.onClose((code, reason) => {
      live.delete(socket);
      void server.close({ code, reason });
    });
    server.onClose((code, reason) => {
      live.delete(socket);
      void client.close({ code, reason });
    });
  });
  return {
    hold: () => {
      holding = true;
    },
    /** Delivers everything held, in order, then lets frames through again. */
    release: () => {
      for (const { client, held } of live)
        for (const message of held.splice(0)) client.send(message);
      holding = false;
    },
    held: () => [...live].reduce((total, { held }) => total + held.length, 0),
  };
}

/** How far a text field's selection start and end are from the end of its text. Runs in the page. */
const caretFromEnd = (node: unknown) => {
  const { selectionStart, selectionEnd, value } = node as {
    selectionStart: number;
    selectionEnd: number;
    value: string;
  };
  return [value.length - selectionStart, value.length - selectionEnd];
};

test.describe("a preset picked in the compact layout over a slow connection", () => {
  const CLOSED = "/preset-review wasn't applied because the picker was closed.";
  const PROGRESS = "Applying /preset-review…";

  /** Picks /preset-review with the daemon's replies held back; resolves once the picker is busy. */
  async function pickSlowly(
    page: Page,
    frames: Awaited<ReturnType<typeof holdableDaemonFrames>>,
  ): Promise<Locator> {
    const sheet = await openCompactSheet(page);
    const row = sheet.getByRole("button", { name: /^\/preset-review(,|$)/ });
    await expect(row).toBeVisible();
    await expect(sheet.getByRole("status")).toHaveText(/^\/\S/);
    frames.hold();
    await row.click();
    // The visible helper, then the hidden live region that announces the same text.
    await expect(SEL.slashCommandSearch(page)).toHaveAccessibleDescription(PROGRESS);
    await expect(sheet.getByRole("status")).toHaveText(PROGRESS);
    await expect.poll(() => frames.held()).toBeGreaterThan(0);
    return sheet;
  }

  /** Checks the selected values in the open settings sheet. */
  async function expectControls(page: Page, model: string, mode: string, thinking: string) {
    await expect(SEL.compactModel(page, model)).toBeVisible();
    await expect(SEL.compactMode(page, mode)).toBeChecked();
    await expect(SEL.compactThinking(page, thinking)).toBeVisible();
  }

  test("keeps the picker open with progress until it expands", async ({
    page,
    daemon,
    commands,
    openNewWorkspace,
  }) => {
    await commands.write("preset-review.md", PRESET_MD);
    const agentsBefore = await agentCount(daemon);
    const frames = await holdableDaemonFrames(page, daemon.state.port);
    const composer = await openNewWorkspace();
    await switchToCompactLayout(page);
    await composer.fill("the last commit");
    try {
      const sheet = await pickSlowly(page, frames);
      const search = SEL.slashCommandSearch(page);
      await expect(search).not.toBeEditable();
      for (const name of [
        /^\/preset-review(,|$)/,
        "Add arguments to /preset-review",
        "Manage commands",
      ])
        await expect(sheet.getByRole("button", { name })).toBeDisabled();
      // Focus moves from the disabled row to the search field, with Close reachable from there.
      await expect(search).toBeFocused();
      await page.keyboard.press("Shift+Tab");
      await expect(SEL.sheetClose(sheet)).toBeFocused();
      await expect(composer).toHaveValue("the last commit");
    } finally {
      frames.release();
    }

    await expect(composer).toHaveValue("Review the last commit");
    await expect(SEL.bottomSheet(page)).toHaveCount(0);
    await expect(composer).toBeFocused();
    expect(await composer.evaluate(caretFromEnd)).toEqual([0, 0]);

    await SEL.compactComposerSettings(page).click();
    await expectControls(page, "Ten second stream", "Approval test", "High");
    expect(await agentCount(daemon)).toBe(agentsBefore);
  });

  test("stops when the picker is closed, and applies on a retry", async ({
    page,
    daemon,
    commands,
    openNewWorkspace,
  }) => {
    await commands.write("preset-review.md", PRESET_MD);
    // Earlier tests can leave the preset's values as the defaults, so start from different ones.
    await commands.write(
      "baseline.md",
      PRESET_MD.replace("ten-second-stream", "five-minute-stream")
        .replace("approval-test", "load-test")
        .replace("paseo-thinking: high", "paseo-thinking: medium")
        .replace("Review $ARGUMENTS", "Baseline"),
    );
    const frames = await holdableDaemonFrames(page, daemon.state.port);
    const composer = await openNewWorkspace();
    await SEL.commandsButton(page).click();
    await SEL.slashCommandRow(page, "baseline").click();
    await expect(composer).toHaveValue("Baseline");
    await switchToCompactLayout(page);
    await composer.fill("the last commit");
    try {
      const sheet = await pickSlowly(page, frames);
      await SEL.sheetClose(sheet).click();
      await expect(SEL.slashCommandSearch(page)).toBeHidden();
      // Cancellation must arrive before replies resume or the 10 s catalog timeout expires.
      await expect(SEL.text(page, CLOSED)).toBeVisible({ timeout: 5_000 });
    } finally {
      frames.release();
    }
    await expect(SEL.text(page, CLOSED)).toHaveCount(1);
    await expect(composer).toHaveValue("the last commit");

    // Refocusing the composer closed the settings sheet too; its controls are as they were.
    await expect(SEL.bottomSheet(page)).toHaveCount(0);
    await SEL.compactComposerSettings(page).click();
    await expectControls(page, "Five minute stream", "Load test", "Medium");
    await SEL.compactCommandsButton(page).click();
    await SEL.slashCommandSheet(page)
      .getByRole("button", { name: /^\/preset-review(,|$)/ })
      .click();
    await expect(composer).toHaveValue("Review the last commit");
    await expect(SEL.bottomSheet(page)).toHaveCount(0);
    await SEL.compactComposerSettings(page).click();
    await expectControls(page, "Ten second stream", "Approval test", "High");
  });
});

interface MeasureNode {
  textContent: string | null;
  clientWidth: number;
  scrollWidth: number;
  childElementCount: number;
  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number };
  querySelectorAll(selector: string): Iterable<MeasureNode>;
}

/**
 * Whether a picker row shows each token whole and the provider/model text at a positive width
 * (that text may be truncated). Runs in the page; measures every rect in one frame so open-sheet
 * transitions can't skew them, and checks scrollWidth so shrunk/ellipsized tokens fail.
 */
const rowFits = (root: unknown, { tokens, summary }: { tokens: string[]; summary: string }) => {
  const node = root as MeasureNode;
  const rowRect = node.getBoundingClientRect();
  const leaves = new Map<string, MeasureNode>();
  for (const el of node.querySelectorAll("*")) {
    if (el.childElementCount === 0 && el.textContent) leaves.set(el.textContent, el);
  }
  const inside = (el: MeasureNode) => {
    const rect = el.getBoundingClientRect();
    return (
      rect.right > rect.left &&
      rect.left >= rowRect.left - 1 &&
      rect.top >= rowRect.top - 1 &&
      rect.right <= rowRect.right + 1 &&
      rect.bottom <= rowRect.bottom + 1
    );
  };
  const summaryEl = leaves.get(summary);
  if (!summaryEl || !inside(summaryEl)) return false;
  return tokens.every((token) => {
    const el = leaves.get(token);
    return el !== undefined && inside(el) && el.scrollWidth <= el.clientWidth + 1;
  });
};

async function assertRowFits(row: Locator, tokens: string[], summary: string): Promise<void> {
  await expect(row).toBeInViewport({ ratio: 1 });
  for (const token of tokens) {
    await expect(row.getByText(token, { exact: true })).toBeInViewport({ ratio: 1 });
  }
  await expect.poll(() => row.evaluate(rowFits, { tokens, summary })).toBe(true);
}

test("long command names and preset models keep mode and thinking visible at desktop and phone widths", async ({
  page,
  commands,
  openNewWorkspace,
}) => {
  await commands.write(
    "branch-commit-push-open-pr.md",
    `---
description: Branch, commit, push, and open a pull request
paseo-provider: mock
paseo-model: neuralwatt/deepseek-v4.1-flash-extended-context-preview
paseo-mode: approval-test
paseo-thinking: high
---
Ship $ARGUMENTS
`,
  );
  await openNewWorkspace();
  const tokens = ["approval-test", "high"];
  const summary = "mock/neuralwatt/deepseek-v4.1-flash-extended-context-preview";

  await SEL.commandsButton(page).click();
  await assertRowFits(SEL.slashCommandRow(page, "branch-commit-push-open-pr"), tokens, summary);
  await page.keyboard.press("Escape");
  await expect(SEL.slashCommandSearch(page)).toBeHidden();

  const sheet = await openCompactSheet(page, 700);
  await assertRowFits(
    sheet.getByRole("button", { name: /^\/branch-commit-push-open-pr(,|$)/ }),
    tokens,
    summary,
  );
});

test("a preset's only mode or thinking value gets more of a phone-width row", async ({
  page,
  commands,
  openNewWorkspace,
}) => {
  await commands.write(
    "yolo.md",
    `---
description: Run without approval prompts
paseo-provider: mock
paseo-mode: bypassPermissions
---
Do $ARGUMENTS
`,
  );
  await openNewWorkspace();
  const sheet = await openCompactSheet(page, 700);
  await assertRowFits(
    sheet.getByRole("button", { name: /^\/yolo(,|$)/ }),
    ["bypassPermissions"],
    "mock",
  );
});
