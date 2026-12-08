import { openNewWorkspaceComposer } from "../scripts/lib/paseo-ui.ts";
import { SEL, commandMd, expect, test } from "./fixtures.ts";

const editButton = (page: import("@playwright/test").Page, name: string, description?: string) =>
  page.getByRole("button", {
    name:
      description === undefined
        ? new RegExp(`^Edit /${name}(,|$)`)
        : `Edit /${name}, ${description}`,
    exact: description === undefined ? undefined : true,
  });

const button = (page: import("@playwright/test").Page, name: string) =>
  page.getByRole("button", { name, exact: true });

test("T2: disk changes reach the UI", async ({ settingsPage: page, commands }) => {
  await commands.write("e2e-hello.md", commandMd("First", "Hello $ARGUMENTS"));
  await expect(editButton(page, "e2e-hello", "First")).toBeVisible();

  await commands.write("e2e-hello.md", commandMd("Second", "Hello $ARGUMENTS"));
  await expect(editButton(page, "e2e-hello", "Second")).toBeVisible();
  await expect(editButton(page, "e2e-hello", "First")).toHaveCount(0);

  // Unusable names are listed as deletable problems.
  await commands.write("Bad Name.md", commandMd("Bad", "Bad"));
  await expect(page.getByText("Bad Name.md", { exact: true })).toBeVisible();
  await expect(button(page, "Delete Bad Name.md")).toBeVisible();

  await commands.remove("e2e-hello.md");
  await commands.remove("Bad Name.md");
  await expect(page.getByText("No commands yet.", { exact: true })).toBeVisible();
});

test("T3: UI changes reach the disk", async ({ settingsPage: page, commands }) => {
  await button(page, "New command").click();
  const name = page.getByLabel("Command name");
  await name.fill("E2E Greet");
  await expect(name).toHaveValue("e2e-greet");
  await page.getByLabel("Command description").fill("Greets");
  await page.getByLabel("Command template").fill("Say hi to $ARGUMENTS");
  await button(page, "Save").click();
  await expect(page.getByText("Saved /e2e-greet", { exact: true })).toBeVisible();
  await expect.poll(() => commands.exists("e2e-greet.md")).toBe(true);
  const created = await commands.read("e2e-greet.md");
  expect(created).toContain('description: "Greets"');
  expect(created).toContain("Say hi to $ARGUMENTS");

  // Rename and change the template in one save.
  await editButton(page, "e2e-greet").click();
  await name.fill("e2e-greet-2");
  await page.getByLabel("Command template").fill("Wave at $ARGUMENTS");
  await button(page, "Save").click();
  await expect(page.getByText("Saved /e2e-greet-2", { exact: true })).toBeVisible();
  await expect.poll(() => commands.list()).toEqual(["e2e-greet-2.md"]);
  const renamed = await commands.read("e2e-greet-2.md");
  expect(renamed).toContain('description: "Greets"');
  expect(renamed).toContain("Wave at $ARGUMENTS");
  expect(renamed).not.toContain("Say hi");

  // The watcher reaches an open editor; refusing the stale save is covered by server/store.test.ts.
  await editButton(page, "e2e-greet-2").click();
  await expect(name).toHaveValue("e2e-greet-2");
  await commands.write("e2e-greet-2.md", commandMd("Changed elsewhere", "Changed $ARGUMENTS"));
  await expect(
    page.getByText("This command changed on disk since you opened it. Saving will be refused.", {
      exact: true,
    }),
  ).toBeVisible();
  await button(page, "Cancel").click();

  await button(page, "Delete /e2e-greet-2").click();
  await expect(page.getByText("Delete /e2e-greet-2?", { exact: true })).toBeVisible();
  await button(page, "Delete").click();
  await expect(page.getByText("Deleted /e2e-greet-2", { exact: true })).toBeVisible();
  await expect.poll(() => commands.exists("e2e-greet-2.md")).toBe(false);
});

test("T4: reserved names", async ({ settingsPage: page, commands, daemon }) => {
  const clearMd = commandMd("Reserved", "Clear $ARGUMENTS");
  await commands.write("clear.md", clearMd);
  await commands.write("ok-cmd.md", commandMd("Fine", "Okay $ARGUMENTS"));
  await expect(
    page.getByText("/clear is reserved by Paseo, so this command never runs. Rename it.", {
      exact: true,
    }),
  ).toBeVisible();

  await button(page, "New command").click();
  await page.getByLabel("Command template").fill("Something $ARGUMENTS");
  const name = page.getByLabel("Command name");
  const save = button(page, "Save");
  const reserved = page.getByText("Name not allowed: reserved by Paseo", { exact: true });
  await name.fill("ok-two");
  await expect(save).toBeEnabled();
  await expect(reserved).toHaveCount(0);
  for (const reservedName of ["clear", "new"]) {
    await name.fill(reservedName);
    await expect(reserved).toBeVisible();
    await expect(save).toBeDisabled();
  }
  await button(page, "Cancel").click();
  expect(await commands.exists("new.md")).toBe(false);
  expect(await commands.read("clear.md")).toBe(clearMd);

  await openNewWorkspaceComposer(page, { baseUrl: daemon.state.baseUrl, project: "demo-app" });
  await button(page, "Commands").click();
  await expect(SEL.slashCommandRow(page, "ok-cmd")).toBeVisible();
  await expect(SEL.slashCommandRow(page, "clear")).toHaveCount(0);
});

test("T6: example commands", async ({ settingsPage: page, commands }) => {
  await button(page, "Add example commands").click();
  await expect(page.getByText(/Added \/ponytail-review/)).toBeVisible();
  await expect
    .poll(() => commands.list())
    .toEqual(expect.arrayContaining(["ponytail-audit.md", "ponytail-review.md"]));

  await button(page, "Add example commands").click();
  await expect(page.getByText("Examples already present", { exact: true })).toBeVisible();
});
