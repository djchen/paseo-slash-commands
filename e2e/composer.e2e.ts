import { openNewWorkspaceComposer } from "../scripts/lib/paseo-ui.ts";
import { REVIEW_CHANGE_MD, SEL, agentCount, expect, test } from "./fixtures.ts";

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
