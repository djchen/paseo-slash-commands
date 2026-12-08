import { openNewWorkspaceComposer } from "../scripts/lib/paseo-ui.ts";
import { REVIEW_CHANGE_MD, SEL, agentCount, commandMd, expect, test } from "./fixtures.ts";

test("T5: new-workspace picker expands without sending", async ({ page, daemon, commands }) => {
  await commands.write("review-change.md", REVIEW_CHANGE_MD);
  const agentsBefore = await agentCount(daemon);
  const composer = await openNewWorkspaceComposer(page, {
    baseUrl: daemon.state.baseUrl,
    project: "demo-app",
  });

  await composer.fill("the last commit");
  await page.getByRole("button", { name: "Commands", exact: true }).click();
  await SEL.slashCommandRow(page, "review-change").click();
  await expect(composer).toHaveValue(
    "Review the last commit for bugs and suggest the smallest fix for each finding.",
  );
  await expect(composer).toBeFocused();

  // $& and $$ in arguments stay literal.
  await composer.fill("/review-change HEAD~1 $& $$");
  await page.getByRole("button", { name: "Expand /review-change", exact: true }).click();
  await expect(composer).toHaveValue(
    "Review HEAD~1 $& $$ for bugs and suggest the smallest fix for each finding.",
  );

  // Nothing was sent by either path.
  expect(new URL(page.url()).pathname).toBe("/new");
  expect(await agentCount(daemon)).toBe(agentsBefore);
});

for (const surface of ["new workspace", "workspace draft"] as const) {
  test(`keyboard picker expands in ${surface} without sending`, async ({
    page,
    daemon,
    commands,
  }) => {
    await commands.write("review-change.md", REVIEW_CHANGE_MD);
    await commands.write("scan-change.md", commandMd("Scan a change for bugs", "Scan $ARGUMENTS"));
    await commands.write("summarize.md", commandMd("Summarize a change", "Summarize $ARGUMENTS"));
    const agentsBefore = await agentCount(daemon);
    const { baseUrl } = daemon.state;
    if (surface === "new workspace") {
      await openNewWorkspaceComposer(page, { baseUrl, project: "demo-app" });
      expect(new URL(page.url()).pathname).toBe("/new");
    } else {
      await page.goto(baseUrl);
      await SEL.sidebarWorkspace(page, "main").click({ timeout: 30_000 });
      await SEL.workspaceNewTab(page).click();
      await SEL.workspaceNewAgent(page).click();
      await expect(SEL.activeDraftTab(page)).toBeVisible();
      expect(new URL(page.url()).pathname).not.toBe("/new");
    }

    const composer = SEL.composerInput(page);
    const search = SEL.slashCommandSearch(page);
    const status = SEL.slashCommandStatus(page);
    await expect(page.getByRole("button", { name: "Commands", exact: true })).toBeVisible();
    await composer.fill("the last commit");
    await composer.press("ControlOrMeta+Alt+Slash");
    await expect(search).toBeFocused();
    const dialog = page.getByRole("dialog").filter({ has: search });
    await search.fill("nosuchcommand");
    await expect(status).toHaveText("No matching commands");
    // The empty list, not the status region that repeats it.
    const emptyList = (text: string) =>
      dialog.getByText(text, { exact: true }).and(page.locator(":not([role=status])"));
    await expect(emptyList("No matching commands")).toBeVisible();
    await search.fill("no such command");
    const hint = "No matching commands. To add arguments, type /name first.";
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
}

test("keyboard picker keeps its highlight across catalog updates and drops it when the command is removed", async ({
  page,
  daemon,
  commands,
}) => {
  await commands.write("review-change.md", REVIEW_CHANGE_MD);
  await commands.write("scan-change.md", commandMd("Scan a change for bugs", "Scan $ARGUMENTS"));
  const composer = await openNewWorkspaceComposer(page, {
    baseUrl: daemon.state.baseUrl,
    project: "demo-app",
  });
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

  // The catalog change gave the composer a new snapshot, so the pick inserts nothing; the picker
  // stays open against the new snapshot, and picking again inserts.
  await page.keyboard.press("Enter");
  await expect(
    SEL.text(page, "Nothing was inserted because the composer changed. Pick again to insert."),
  ).toBeVisible();
  await expect(search).toBeVisible();
  await expect(search).toBeFocused();
  await expect(composer).toHaveValue("the last commit");
  await expect(status).toHaveText("/review-change, Review a change for bugs, 2 of 2");
  await page.keyboard.press("Enter");
  await expect(search).toBeHidden();
  await expect(composer).toHaveValue(
    "Review the last commit for bugs and suggest the smallest fix for each finding.",
  );
});

test.describe("picker arguments", () => {
  const reviewExpanded = (args: string) =>
    `Review ${args} for bugs and suggest the smallest fix for each finding.`;

  test.beforeEach(async ({ commands }) => {
    await commands.write("review-change.md", REVIEW_CHANGE_MD);
    await commands.write("review.md", commandMd("Review", "Look over $ARGUMENTS"));
    await commands.write("summarize.md", commandMd("Summarize a change", "Summarize $ARGUMENTS"));
  });

  test("/name arguments, a unique bare name, Tab, and → insert without sending", async ({
    page,
    daemon,
  }) => {
    const agentsBefore = await agentCount(daemon);
    const composer = await openNewWorkspaceComposer(page, {
      baseUrl: daemon.state.baseUrl,
      project: "demo-app",
    });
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
    await expect(composer).toHaveValue(reviewExpanded("some args"));

    // A bare name works when no other name contains it.
    await composer.fill("");
    await open();
    await search.fill("summarize some args");
    await expect(SEL.slashCommandRow(page, "summarize")).toHaveAccessibleName(
      "/summarize, arguments: some args",
    );
    await page.keyboard.press("Enter");
    await expect(search).toBeHidden();
    await expect(composer).toHaveValue("Summarize some args");

    // `review` is also part of `review-change`, so `review bugs` stays a search.
    await composer.fill("");
    await open();
    await search.fill("review bugs");
    await expect(status).toHaveText("No matching commands. To add arguments, type /name first.");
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

  test("`/name ` with no arguments replaces the message instead of using it", async ({
    page,
    daemon,
  }) => {
    const composer = await openNewWorkspaceComposer(page, {
      baseUrl: daemon.state.baseUrl,
      project: "demo-app",
    });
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

  test("the search field describes how arguments work", async ({ page, daemon }) => {
    const composer = await openNewWorkspaceComposer(page, {
      baseUrl: daemon.state.baseUrl,
      project: "demo-app",
    });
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
  });
});
