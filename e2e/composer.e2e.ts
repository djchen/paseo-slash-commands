import type { Locator, Page } from "@playwright/test";
import {
  PRESET_MD,
  PROBE_MD,
  REVIEW_CHANGE_MD,
  SEL,
  agentCount,
  commandMd,
  expect,
  expectCaretAtEnd,
  expectComposerText,
  isCommandsSettings,
  proxyDaemonSockets,
  reviewChangeExpanded,
  test,
} from "./fixtures.ts";
import { openWorkspaceDraft } from "../scripts/lib/paseo-ui.ts";
import type { CommandFiles } from "../scripts/lib/sandbox-files.ts";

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

/** Waits two animation frames in the page and returns `window.innerWidth`. */
function nextRenderedWidth(): Promise<number> {
  const win = globalThis as unknown as {
    innerWidth: number;
    requestAnimationFrame(cb: () => void): void;
  };
  return new Promise<number>((resolve) => {
    win.requestAnimationFrame(() => win.requestAnimationFrame(() => resolve(win.innerWidth)));
  });
}

/**
 * Resizes the viewport across Paseo's 1200px breakpoint and waits two animation frames after
 * `window.innerWidth` updates as a settle heuristic for React/Unistyles (Paseo toggles no DOM
 * landmark at 1200px, unlike `compact-shell` at 600px).
 */
async function resizeAcrossBreakpoint(page: Page, width: number, height: number): Promise<void> {
  await page.setViewportSize({ width, height });
  await expect.poll(() => page.evaluate(nextRenderedWidth)).toBe(width);
}

/**
 * Crossing Paseo's 1200px breakpoint (staying above the compact layout) gives the composer a new
 * snapshot with the same prompt; picking with Enter must still insert and return focus.
 */
async function assertResizeKeepsPick(
  page: Page,
  composer: Locator,
  expectedStatus: string,
): Promise<void> {
  const search = SEL.slashCommandSearch(page);
  await composer.fill("the last commit");
  await composer.press("ControlOrMeta+Alt+Slash");
  await expect(search).toBeFocused();
  await expect(SEL.slashCommandStatus(page)).toHaveText(expectedStatus);
  await resizeAcrossBreakpoint(page, 1000, 900);
  await expect(search).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(search).toBeHidden();
  await expectComposerText(composer, reviewChangeExpanded("the last commit"));
  await expect(composer).toBeFocused();
  await expect(
    SEL.text(page, "Your message changed, so nothing was inserted. Pick again to insert."),
  ).toBeHidden();
}

test("new workspace: Commands button, Expand, keyboard picker, and resize re-snapshot insert without sending", async ({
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

  await test.step("Commands button and Expand button", async () => {
    await composer.fill("the last commit");
    await SEL.commandsButton(page).click();
    await SEL.slashCommandRow(page, "review-change").click();
    await expectComposerText(composer, reviewChangeExpanded("the last commit"));
    await expect(composer).toBeFocused();

    // $& and $$ in arguments stay literal when expanding a typed command.
    await composer.fill("/review-change HEAD~1 $& $$");
    await page.getByRole("button", { name: "Expand /review-change", exact: true }).click();
    await expectComposerText(composer, reviewChangeExpanded("HEAD~1 $& $$"));
  });

  await test.step("Keyboard picker search, empty states, and arrow wrapping", async () => {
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
    await expectComposerText(composer, "the last commit");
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
    await expectComposerText(composer, "Scan the last commit");
    await expect(composer).toBeFocused();
  });

  await test.step("Resize re-snapshots the composer without blocking insertion", async () => {
    await assertResizeKeepsPick(page, composer, "/review-change, Review a change for bugs, 1 of 3");
  });

  // Nothing was sent by any path.
  expect(new URL(page.url()).pathname).toBe("/new");
  expect(await agentCount(daemon)).toBe(agentsBefore);
});

test("new workspace: picker keeps a leading slash argument, file source and whitespace", async ({
  page,
  daemon,
  commands,
  openNewWorkspace,
}) => {
  await commands.write("probe.md", PROBE_MD);
  const before = await agentCount(daemon);
  const composer = await openNewWorkspace();
  await SEL.commandsButton(page).click();
  const search = SEL.slashCommandSearch(page);
  await search.fill('/probe /probe @"math.js" next');
  await search.press("Enter");
  await expect(search).toBeHidden();
  await expectComposerText(composer, 'Check  /probe @"math.js" next\n\nThen report.');
  await expect(composer).toBeFocused();
  expect(await agentCount(daemon)).toBe(before);
});

test("workspace draft: keyboard picker and resize re-snapshot expand without sending", async ({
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

  await test.step("Empty match, Escape refocus, and ordinary keyboard insertion", async () => {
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
    await expectComposerText(composer, "the last commit");
    await expect(composer).toBeFocused();

    await page.keyboard.press("ControlOrMeta+Alt+Slash");
    await expect(search).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(search).toBeHidden();
    await expectComposerText(composer, reviewChangeExpanded("the last commit"));
    await expect(composer).toBeFocused();
  });

  await test.step("Resize re-snapshots the draft composer without blocking insertion", async () => {
    await assertResizeKeepsPick(page, composer, "/review-change, Review a change for bugs, 1 of 1");
  });

  expect(await agentCount(daemon)).toBe(agentsBefore);
});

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
  await expectComposerText(composer, "the last commit");

  await page.keyboard.press("ArrowUp");
  await expect(status).toHaveText("/review-change, Review a change for bugs, 2 of 2");

  // The catalog change gave the composer a new snapshot, but the unchanged prompt keeps the pick.
  await page.keyboard.press("Enter");
  await expect(search).toBeHidden();
  await expectComposerText(composer, reviewChangeExpanded("the last commit"));
  await expect(
    SEL.text(page, "Your message changed, so nothing was inserted. Pick again to insert."),
  ).toBeHidden();
});

test("picker arguments: /name, Tab, →, template search, empty replacement, and helper text", async ({
  page,
  daemon,
  commands,
  openNewWorkspace,
}) => {
  await commands.write("review-change.md", REVIEW_CHANGE_MD);
  await commands.write("review.md", commandMd("Review", "Look over $ARGUMENTS"));
  await commands.write("summarize.md", commandMd("Summarize a change", "Summarize $ARGUMENTS"));
  const agentsBefore = await agentCount(daemon);
  const composer = await openNewWorkspace();
  const search = SEL.slashCommandSearch(page);
  const status = SEL.slashCommandStatus(page);
  const open = async () => {
    await composer.press("ControlOrMeta+Alt+Slash");
    await expect(search).toBeFocused();
  };
  const description = async () => {
    const id = await search.getAttribute("aria-describedby");
    expect(id).toBeTruthy();
    const helper = page.locator(`[id="${id}"]`);
    await expect(helper).toBeVisible();
    return helper;
  };

  await test.step("/name arguments, Tab, and →", async () => {
    // `/name arguments` narrows to the command and uses the arguments as typed.
    await composer.fill("");
    await open();
    await expect(search).toHaveAttribute("placeholder", "Search, or /name arguments");
    await expect(await description()).toHaveText("Press Tab to add arguments.");
    await search.fill("/review-change some args");
    await expect(await description()).toHaveText("Arguments are optional.");
    await expect(search).toHaveAccessibleDescription("Arguments are optional.");
    await expect(SEL.slashCommandRow(page, "review-change")).toHaveAccessibleName(
      "/review-change, arguments: some args",
    );
    await expect(SEL.slashCommandRow(page, "summarize")).toHaveCount(0);
    await expect(status).toHaveText("/review-change selected. Type arguments, then press Enter.");
    await page.keyboard.press("Enter");
    await expect(search).toBeHidden();
    await expectComposerText(composer, reviewChangeExpanded("some args"));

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
    await expectComposerText(composer, "Summarize via Tab");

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
    await expectComposerText(composer, "Summarize via arrow");
  });

  await test.step("`/name ` empty replacement and helper descriptions", async () => {
    await composer.fill("the last commit");
    await open();
    await expect(await description()).toHaveText(
      "Picking a command uses your message as its arguments.",
    );
    await search.fill("/summarize ");
    await expect(await description()).toHaveText(
      "Arguments are optional. Your message will be replaced.",
    );
    await expect(SEL.slashCommandRow(page, "summarize")).toHaveAccessibleName(
      "/summarize, no arguments",
    );
    await expect(status).toHaveText(
      "/summarize selected. Type arguments, then press Enter. Your message will be replaced.",
    );
    await search.fill("summ");
    await expect(await description()).toHaveText(
      "Picking a command uses your message as its arguments.",
    );
    await search.fill("/summarize ");
    await page.keyboard.press("Enter");
    await expect(search).toBeHidden();
    await expectComposerText(composer, "Summarize");
  });

  await test.step("Bare-text template search and argument hints", async () => {
    await commands.write(
      "audit.md",
      commandMd("Audit", "First summarize the change, then audit $ARGUMENTS"),
    );
    await composer.fill("my message");
    await open();
    await search.fill("summarize the change");
    await expect(SEL.slashCommandRow(page, "audit")).toHaveAccessibleName(
      "/audit, Audit, matches template",
    );
    await expect(SEL.slashCommandRow(page, "summarize")).toHaveCount(0);
    await expect(status).toHaveText("/audit, Audit, matches template, 1 of 1");
    await page.keyboard.press("Enter");
    await expect(search).toBeHidden();
    await expectComposerText(composer, "First summarize the change, then audit my message");

    // Explicit argument hints appear in helper text; template-only matches show an excerpt.
    await commands.write(
      "e2e-hinted.md",
      '---\nargument-hint: "[file] [focus]"\n---\nFix $1 for $2\n',
    );
    await composer.fill("");
    await open();
    await search.fill("/e2e-hinted x");
    await expect(await description()).toHaveText("Arguments: [file] [focus].");
    await search.fill("for $2");
    await expect(
      page.getByRole("button", { name: "/e2e-hinted, matches template", exact: true }),
    ).toBeVisible();
    await expect(page.getByText("Fix $1 for $2", { exact: true })).toBeVisible();
  });

  expect(new URL(page.url()).pathname).toBe("/new");
  expect(await agentCount(daemon)).toBe(agentsBefore);
});

test("empty picker, disappearing last command, and Manage commands in desktop picker", async ({
  page,
  daemon,
  commands,
  openNewWorkspace,
}) => {
  const agentsBefore = await agentCount(daemon);
  const composer = await openNewWorkspace();
  const manage = SEL.manageCommandsButton(page);
  const search = SEL.slashCommandSearch(page);
  const message = page.getByText("No commands yet. Create one in Manage commands.", {
    exact: true,
  });

  // Empty picker focuses Manage commands; Escape returns focus to the composer.
  await composer.press("ControlOrMeta+Alt+Slash");
  await expect(message).toBeVisible();
  await expect(manage).toBeVisible();
  await expect(manage).toBeFocused();
  await expect(manage).toHaveAccessibleDescription(
    "No commands yet. Create one in Manage commands.",
  );
  await expect(search).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(manage).toBeHidden();
  await expect(composer).toBeFocused();

  // Removing the last command while searching focuses the empty message without triggering Manage.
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
  await expectComposerText(composer, "the last commit");

  // Enter on the empty picker's Manage commands opens Settings too.
  await composer.press("ControlOrMeta+Alt+Slash");
  await expect(manage).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(isCommandsSettings(daemon.state.serverId));
  await expect(page.getByRole("button", { name: "New command", exact: true })).toBeVisible();

  await page.goBack();
  await expectComposerText(composer, "the last commit");
  expect(new URL(page.url()).pathname).toBe("/new");

  // Manage commands in a populated picker opens Settings without sending; Back finds it closed.
  await commands.write("review-change.md", REVIEW_CHANGE_MD);
  await SEL.commandsButton(page).click();
  await expect(SEL.slashCommandRow(page, "review-change")).toBeVisible();
  await manage.click();
  await expect(page).toHaveURL(isCommandsSettings(daemon.state.serverId));
  await expect(page.getByRole("button", { name: "New command", exact: true })).toBeVisible();
  expect(await agentCount(daemon)).toBe(agentsBefore);

  await page.goBack();
  await expectComposerText(composer, "the last commit");
  expect(new URL(page.url()).pathname).toBe("/new");
  await expect(search).toBeHidden();
  await expect(manage).toBeHidden();
});

test("compact-layout picker focuses Manage commands when empty and the empty message when the last command disappears", async ({
  page,
  commands,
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

  await commands.write("review-change.md", REVIEW_CHANGE_MD);
  await expect(SEL.slashCommandSearch(page)).toBeFocused();

  // The sheet commits its new content after the picker's effects run.
  await commands.remove("review-change.md");
  await expect(
    sheet.getByText("No commands yet. Create one in Manage commands.", { exact: true }),
  ).toBeFocused();
});

test("long picker scrolling, shrinking height, and short-window footer visibility", async ({
  page,
  commands,
  openNewWorkspace,
}) => {
  // More commands than fit, so the list scrolls. Written before the page loads.
  await seedLongCatalog(commands);
  const composer = await openNewWorkspace();

  await SEL.commandsButton(page).click();
  const search = SEL.slashCommandSearch(page);
  await expect(search).toBeFocused();
  // Fully visible: not half-scrolled under the search field.
  await expect(SEL.slashCommandRow(page, "cmd-10")).toBeInViewport({ ratio: 1 });
  await expect(SEL.slashCommandRow(page, "cmd-39")).not.toBeInViewport();
  // With room to spare, the footer stays pinned below the scrolling list.
  await expect(SEL.manageCommandsButton(page)).toBeInViewport({ ratio: 1 });

  // A shrinking window keeps the highlight in view.
  for (let k = 0; k < 6; k++) await search.press("ArrowDown");
  const highlighted = SEL.slashCommandRow(page, "cmd-16");
  await expect(highlighted).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 1440, height: 500 });
  await expect(highlighted).toBeInViewport({ ratio: 1 });
  await expect(search).toBeFocused();

  // A short window gives its room to results instead of Manage commands, and resizing toggles it.
  await page.keyboard.press("Escape");
  await expect(search).toBeHidden();
  await page.setViewportSize({ width: 900, height: 330 });
  await SEL.commandsButton(page).click();
  const first = SEL.slashCommandRow(page, "cmd-10");
  // The list can end a few pixels short of a whole row; with the footer it was 0px tall.
  await expect(first).toBeInViewport({ ratio: 0.9 });
  await expect(SEL.manageCommandsButton(page)).toBeHidden();
  await first.click();
  await expectComposerText(composer, "Run 10");

  // Filter to a single result so the short-window layout is also exercised without overflow.
  await SEL.commandsButton(page).click();
  await search.fill("cmd-10");
  await expect(first).toBeVisible();
  await page.setViewportSize({ width: 900, height: 700 });
  await expect(SEL.manageCommandsButton(page)).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 900, height: 330 });
  await expect(SEL.manageCommandsButton(page)).toBeHidden();
  await expect(first).toBeInViewport({ ratio: 0.9 });
});

for (const surface of ["new workspace", "workspace draft"] as const) {
  test(`${surface}: picking a preset command sets the draft's controls and expands without sending`, async ({
    page,
    daemon,
    commands,
    openNewWorkspace,
  }) => {
    await commands.write("preset-review.md", PRESET_MD);
    const beforeIds = new Set((await daemon.listAgents()).map((a) => a.id));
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
    await expectComposerText(composer, "Review the last commit");
    // Paseo's own controls show the mock catalog's labels for the preset's IDs.
    const box = SEL.composerBox(page);
    for (const label of ["Ten second stream", "High", "Approval test"])
      await expect(box).toContainText(label);
    expect(await agentCount(daemon)).toBe(beforeIds.size);
    if (surface !== "new workspace") return;

    // The launched agent runs with the preset.
    await composer.press("Enter");
    await expect
      .poll(async () => (await daemon.listAgents()).filter((a) => !beforeIds.has(a.id)), {
        timeout: 30_000,
      })
      .toMatchObject([
        {
          provider: "mock",
          model: "ten-second-stream",
          mode: "approval-test",
          thinking: "high",
        },
      ]);
    expect(await agentCount(daemon)).toBe(beforeIds.size + 1);
  });
}

test.describe("a preset picked in the compact layout over a slow connection", () => {
  const CLOSED = "/preset-review wasn't applied because the picker was closed.";
  const PROGRESS = "Applying /preset-review…";

  /** Picks /preset-review with the daemon's replies held back; resolves once the picker is busy. */
  async function pickSlowly(
    page: Page,
    frames: Awaited<ReturnType<typeof proxyDaemonSockets>>,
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
    await expect.poll(frames.hasReplies).toBe(true);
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
    const frames = await proxyDaemonSockets(page, daemon.state.port);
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
      await expectComposerText(composer, "the last commit");
    } finally {
      frames.release();
    }

    await expectComposerText(composer, "Review the last commit");
    await expect(SEL.bottomSheet(page)).toHaveCount(0);
    await expect(composer).toBeFocused();
    await expectCaretAtEnd(composer);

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
    const frames = await proxyDaemonSockets(page, daemon.state.port);
    const composer = await openNewWorkspace();
    await SEL.commandsButton(page).click();
    await SEL.slashCommandRow(page, "baseline").click();
    await expectComposerText(composer, "Baseline");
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
    await expectComposerText(composer, "the last commit");

    // Refocusing the composer closed the settings sheet too; its controls are as they were.
    await expect(SEL.bottomSheet(page)).toHaveCount(0);
    await SEL.compactComposerSettings(page).click();
    await expectControls(page, "Five minute stream", "Load test", "Medium");
    await SEL.compactCommandsButton(page).click();
    await SEL.slashCommandSheet(page)
      .getByRole("button", { name: /^\/preset-review(,|$)/ })
      .click();
    await expectComposerText(composer, "Review the last commit");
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

test("long command names, preset models, and single-badge presets fit at desktop and phone widths", async ({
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
  const tokens = ["approval-test", "high"];
  const summary = "mock/neuralwatt/deepseek-v4.1-flash-extended-context-preview";

  await SEL.commandsButton(page).click();
  await assertRowFits(SEL.slashCommandRow(page, "branch-commit-push-open-pr"), tokens, summary);
  await page.keyboard.press("Escape");
  await expect(SEL.slashCommandSearch(page)).toBeHidden();

  const sheet = await openCompactSheet(page, 700);
  await expect(SEL.slashCommandSearch(page)).toBeFocused();
  await assertRowFits(
    sheet.getByRole("button", { name: /^\/branch-commit-push-open-pr(,|$)/ }),
    tokens,
    summary,
  );
  // A preset's only mode or thinking value gets more of a phone-width row.
  await assertRowFits(
    sheet.getByRole("button", { name: /^\/yolo(,|$)/ }),
    ["bypassPermissions"],
    "mock",
  );
});
