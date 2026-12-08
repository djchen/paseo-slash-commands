import { openNewWorkspaceComposer } from "../scripts/lib/paseo-ui.ts";
import { REVIEW_CHANGE_MD, SEL, agentCount, commandMd, expect, test } from "./fixtures.ts";

test("T5: new-workspace picker expands without sending", async ({ page, daemon, commands }) => {
  await commands.write("review-change.md", REVIEW_CHANGE_MD);
  const agentsBefore = await agentCount(daemon);
  const composer = await openNewWorkspaceComposer(page, { baseUrl: daemon.state.baseUrl, project: "demo-app" });

  await composer.fill("the last commit");
  await page.getByRole("button", { name: "Commands", exact: true }).click();
  await SEL.pickerOption(page, "/review-change").click();
  await expect(composer).toHaveValue("Review the last commit for bugs and suggest the smallest fix for each finding.");

  // $& and $$ in arguments stay literal.
  await composer.fill("/review-change HEAD~1 $& $$");
  await page.getByRole("button", { name: "Expand /review-change", exact: true }).click();
  await expect(composer).toHaveValue("Review HEAD~1 $& $$ for bugs and suggest the smallest fix for each finding.");

  // Nothing was sent by either path.
  expect(new URL(page.url()).pathname).toBe("/new");
  expect(await agentCount(daemon)).toBe(agentsBefore);
});

for (const surface of ["new workspace", "workspace draft"] as const) {
  test(`keyboard picker expands in ${surface} without sending`, async ({ page, daemon, commands }) => {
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
    await search.fill("no such command");
    await expect(status).toHaveText("No matching commands");
    await page.keyboard.press("Enter");
    await expect(status).toHaveText("No matching commands");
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
  const composer = await openNewWorkspaceComposer(page, { baseUrl: daemon.state.baseUrl, project: "demo-app" });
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
  await expect(status).toHaveText("/scan-change is no longer available. 2 commands. Use the arrow keys to choose one.");
  await page.keyboard.press("Enter");
  await expect(search).toBeFocused();
  await expect(status).toHaveText("/scan-change is no longer available. 2 commands. Use the arrow keys to choose one.");
  await expect(composer).toHaveValue("the last commit");

  await page.keyboard.press("ArrowUp");
  await expect(status).toHaveText("/review-change, Review a change for bugs, 2 of 2");

  // The catalog change gave the composer a new snapshot, so the pick is cancelled, not applied.
  await page.keyboard.press("Enter");
  await expect(search).toBeHidden();
  await expect(
    SEL.text(page, "The composer changed while the command picker was open. Reopen the picker to insert a command."),
  ).toBeVisible();
  await expect(composer).toHaveValue("the last commit");

  await composer.press("ControlOrMeta+Alt+Slash");
  await expect(status).toHaveText("/audit-change, Audit a change, 1 of 2");
  await page.keyboard.press("ArrowDown");
  await expect(status).toHaveText("/review-change, Review a change for bugs, 2 of 2");
  await page.keyboard.press("Enter");
  await expect(search).toBeHidden();
  await expect(composer).toHaveValue("Review the last commit for bugs and suggest the smallest fix for each finding.");
});
