import { readBuiltinClientCommands } from "../scripts/lib/paseo-daemon.ts";
import { RESERVED_NAMES } from "../shared/reserved.ts";
import { openPluginSettings } from "../scripts/lib/paseo-ui.ts";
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

test("disk changes reach Settings", async ({ settingsPage: page, commands }) => {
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

test("Settings changes reach the disk", async ({ settingsPage: page, commands }) => {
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
    page.getByText(
      "This command's file changed since you opened it, so saving will fail. Copy any changes you want to keep, then reload.",
      { exact: true },
    ),
  ).toBeVisible();
  // Copy template sits beside the Template title and with the on-disk warning.
  await expect(button(page, "Copy template")).toHaveCount(2);
  await button(page, "Cancel").click();

  // Duplicate and Delete live in the row's More actions bar; the icon must render.
  const more = button(page, "More actions for /e2e-greet-2");
  await expect(more.locator("svg")).toHaveCount(1);
  await expect(more).toHaveAttribute("aria-expanded", "false");
  await more.click();
  await expect(more).toHaveAttribute("aria-expanded", "true");
  await expect(button(page, "Copy template of /e2e-greet-2")).toBeVisible();
  await expect(button(page, "Duplicate /e2e-greet-2")).toBeVisible();
  await button(page, "Delete /e2e-greet-2").click();
  await expect(page.getByText("Delete /e2e-greet-2?", { exact: true })).toBeVisible();
  await button(page, "Delete").click();
  await expect(page.getByText("Deleted /e2e-greet-2", { exact: true })).toBeVisible();
  await expect.poll(() => commands.exists("e2e-greet-2.md")).toBe(false);
});

test("Settings pins a command, which the picker lists first until a search", async ({
  settingsPage: page,
  daemon,
  commands,
  openNewWorkspace,
}) => {
  const zulu = commandMd("Zulu", "Zulu $ARGUMENTS");
  await commands.write("e2e-alpha.md", commandMd("Alpha", "Alpha $ARGUMENTS"));
  await commands.write("e2e-zulu.md", zulu);
  const pin = button(page, "Pin /e2e-zulu");
  // Icon must render: an unknown Lucide name renders nothing.
  await expect(pin.locator("svg")).toHaveCount(1);
  await pin.click();
  await expect
    .poll(() => commands.read("e2e-zulu.md"))
    .toBe("---\ndescription: Zulu\npaseo-pinned: true\n---\nZulu $ARGUMENTS\n");
  await expect(button(page, "Unpin /e2e-zulu")).toBeEnabled();
  await expect(button(page, "Unpin /e2e-zulu").locator("svg")).toHaveCount(1);

  await openNewWorkspace();
  await SEL.commandsButton(page).click();
  const status = SEL.slashCommandStatus(page);
  await expect(status).toHaveText("/e2e-zulu, Zulu, pinned, 1 of 2");
  const rows = page
    .getByRole("dialog")
    .filter({ has: SEL.slashCommandSearch(page) })
    .getByRole("button", { name: /^\/e2e-/ });
  await expect(rows).toHaveText([/\/e2e-zulu/, /\/e2e-alpha/]);
  await SEL.slashCommandSearch(page).fill("e2e");
  await expect(rows).toHaveText([/\/e2e-alpha/, /\/e2e-zulu/]);
  await page.keyboard.press("Escape");

  await openPluginSettings(page, daemon.state);
  await button(page, "Unpin /e2e-zulu").click();
  await expect.poll(() => commands.read("e2e-zulu.md")).toBe(zulu);
  await expect(button(page, "Pin /e2e-zulu")).toBeEnabled();
});

test("Settings edits the argument hint and quotes a bracket hint on save", async ({
  settingsPage: page,
  commands,
}) => {
  await commands.write("e2e-hint.md", "---\nargument-hint: [file] # keep\n---\nFix $1 $2\n");
  await expect(
    page.getByText("Quote the argument-hint so other tools (like OpenCode) can read this file", {
      exact: true,
    }),
  ).toBeVisible();
  await editButton(page, "e2e-hint").click();
  const hint = page.getByLabel("Argument hint");
  await expect(hint).toHaveValue("[file]");
  await page.getByLabel("Command template").fill("Fix $1 then $2");
  await button(page, "Save").click();
  await expect(page.getByText("Saved /e2e-hint", { exact: true })).toBeVisible();
  await expect
    .poll(() => commands.read("e2e-hint.md"))
    .toBe('---\nargument-hint: "[file]" # keep\n---\nFix $1 then $2\n');

  // Clearing it falls back to the derived hint, shown as the placeholder.
  await editButton(page, "e2e-hint").click();
  await hint.fill("");
  await expect(hint).toHaveAttribute("placeholder", "[arg1] [arg2…]");
  await button(page, "Save").click();
  await expect(page.getByText("Saved /e2e-hint", { exact: true })).toBeVisible();
  await expect.poll(() => commands.read("e2e-hint.md")).toBe("---\n# keep\n---\nFix $1 then $2\n");
});

test("Settings edits the template of a malformed header without touching it", async ({
  settingsPage: page,
  commands,
}) => {
  const header = "---\nargument-hint: [a # b]\npaseo-provider: mock\n---\n";
  await commands.write("e2e-broken.md", header + "Fix $1\n");
  await expect(
    page.getByText(
      "Header isn't valid YAML. Edit the Markdown file to change its metadata or preset.",
      { exact: true },
    ),
  ).toBeVisible();
  await editButton(page, "e2e-broken").click();
  await expect(
    page.getByText(
      "This file's header prevents editing the description here. Edit it in the Markdown file.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(
    page.getByText(
      "This file's header prevents editing the argument hint here. Edit it in the Markdown file.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(
    page.getByText(
      "This file's header prevents editing the preset here. Edit it in e2e-broken.md.",
      {
        exact: true,
      },
    ),
  ).toBeVisible();
  // No header values are read: the read-only argument hint (`$1` derives none) and the locked
  // preset both show None, and the preset has no controls.
  await expect(page.getByText("None", { exact: true })).toHaveCount(2);
  await expect(button(page, "Add preset")).toHaveCount(0);
  await expect(button(page, "Remove preset")).toHaveCount(0);
  await expect(page.getByLabel("Command description")).toHaveCount(0);
  await expect(page.getByLabel("Argument hint")).toHaveCount(0);
  await page.getByLabel("Command template").fill("Fix $1 now");
  await button(page, "Save").click();
  await expect(page.getByText("Saved /e2e-broken", { exact: true })).toBeVisible();
  await expect.poll(() => commands.read("e2e-broken.md")).toBe(header + "Fix $1 now\n");
});

test("Cancel asks before discarding unsaved changes", async ({ settingsPage: page, commands }) => {
  const keepMd = commandMd("Keep", "Keep $ARGUMENTS");
  await commands.write("e2e-keep.md", keepMd);
  await editButton(page, "e2e-keep").click();
  const template = page.getByLabel("Command template");
  await expect(template).toHaveValue("Keep $ARGUMENTS");
  await expect(page.getByText("No changes", { exact: true })).toBeVisible();

  await template.fill("Draft $ARGUMENTS");
  await expect(page.getByText("Unsaved changes", { exact: true })).toBeVisible();
  const dialogTitle = page.getByText("Discard changes?", { exact: true });
  await button(page, "Cancel").click();
  await expect(dialogTitle).toBeVisible();
  await expect(
    page.getByText("Your changes to /e2e-keep will be lost.", { exact: true }),
  ).toBeVisible();
  await button(page, "Keep editing").click();
  await expect(dialogTitle).toBeHidden();
  await expect(template).toHaveValue("Draft $ARGUMENTS");

  await button(page, "Cancel").click();
  await button(page, "Discard").click();
  await expect(template).toHaveCount(0);
  await expect(editButton(page, "e2e-keep", "Keep")).toBeVisible();
  expect(await commands.read("e2e-keep.md")).toBe(keepMd);
});

test("Back to commands returns to the list and asks before discarding", async ({
  settingsPage: page,
  commands,
}) => {
  const backMd = commandMd("Back", "Back $ARGUMENTS");
  await commands.write("e2e-back.md", backMd);
  const template = page.getByLabel("Command template");
  const back = button(page, "Back to commands");

  await editButton(page, "e2e-back").click();
  await expect(template).toHaveValue("Back $ARGUMENTS");
  await back.click();
  await expect(template).toHaveCount(0);
  await expect(editButton(page, "e2e-back", "Back")).toBeVisible();

  await editButton(page, "e2e-back").click();
  await template.fill("Draft $ARGUMENTS");
  await back.click();
  await expect(page.getByText("Discard changes?", { exact: true })).toBeVisible();
  await button(page, "Discard").click();
  await expect(template).toHaveCount(0);
  await expect(editButton(page, "e2e-back", "Back")).toBeVisible();
  expect(await commands.read("e2e-back.md")).toBe(backMd);
});

test.describe("reserved names", () => {
  // Drift guard, separate from the UI test so a Paseo update that adds a built-in doesn't skip it.
  test("match Paseo's built-in commands", async ({ daemon }) => {
    // Paseo silently drops plugin commands that collide with its built-ins.
    expect(await readBuiltinClientCommands(daemon.state.baseUrl)).toEqual(
      [...RESERVED_NAMES].sort(),
    );
  });

  test("are flagged in Settings, can't be saved, and stay out of the picker", async ({
    settingsPage: page,
    commands,
    openNewWorkspace,
  }) => {
    const clearMd = commandMd("Reserved", "Clear $ARGUMENTS");
    await commands.write("clear.md", clearMd);
    await commands.write("ok-cmd.md", commandMd("Fine", "Okay $ARGUMENTS"));
    await expect(
      page.getByText("/clear is reserved by Paseo, so this command won't run. Rename it.", {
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
    await button(page, "Discard").click();
    expect(await commands.exists("new.md")).toBe(false);
    expect(await commands.read("clear.md")).toBe(clearMd);

    await openNewWorkspace();
    await button(page, "Commands").click();
    await expect(SEL.slashCommandRow(page, "ok-cmd")).toBeVisible();
    await expect(SEL.slashCommandRow(page, "clear")).toHaveCount(0);
  });
});

test("Add example commands writes the examples once", async ({ settingsPage: page, commands }) => {
  // Commands reset before each test, so the folder starts empty.
  await expect(page.getByText("No commands yet.", { exact: true })).toBeVisible();
  await expect(button(page, "Add example commands")).toBeVisible();
  await button(page, "Add example commands").click();
  await expect(page.getByText(/Added \/ponytail-review/)).toBeVisible();
  await expect
    .poll(() => commands.list())
    .toEqual(expect.arrayContaining(["ponytail-audit.md", "ponytail-review.md"]));

  await button(page, "Add example commands").click();
  await expect(page.getByText("Example commands already added", { exact: true })).toBeVisible();
});

test("Check conflicts reports the mock provider's /mock", async ({
  settingsPage: page,
  commands,
  agent,
}) => {
  await commands.write("mock.md", commandMd("Shadows the mock provider", "Mock $ARGUMENTS"));
  await expect(editButton(page, "mock")).toBeVisible();
  await agent("Conflicts");

  await button(page, "Check conflicts").click();
  const text = "1 of your commands hides a provider command or skill: /mock";
  // The ⚠︎ indicator is part of the visible headline, not the status region's announcement. With
  // other providers enabled, the headline also counts the providers checked.
  const headline = page.getByText(
    /^\u26a0\ufe0e 1 of your commands hides a provider command or skill: \/mock(?: \(1 of \d+ providers checked\))?\.$/,
  );
  await expect(headline).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: text })).toHaveCount(1);
  // Other enabled providers are skipped, and earlier tests' mock agents may be the one queried.
  // The mock provider's inventory may grow, so don't pin its size or kinds.
  const detail = /^mock[^:]*: conflicts with \/mock\. Checked \d+ \w+/i;
  // The chip's accessible name is short; its full detail is the tooltip and expanded text.
  const chip = page.getByRole("button", { name: /^mock[^:]*: 1 conflict$/i });
  await expect(chip).toHaveAttribute("aria-expanded", "false");
  await expect(chip).toHaveAttribute("title", detail);
  const warning = page.getByText(/Hides .+'s \/mock command/);
  await expect(warning).toBeVisible();

  const expandedDetail = page.getByText(detail);
  await chip.click();
  await expect(chip).toHaveAttribute("aria-expanded", "true");
  await expect(expandedDetail).toBeVisible();
  await chip.focus();
  await page.keyboard.press("Enter");
  await expect(chip).toHaveAttribute("aria-expanded", "false");
  await expect(expandedDetail).toHaveCount(0);
  await page.keyboard.press("Space");
  await expect(chip).toHaveAttribute("aria-expanded", "true");

  // Results survive the editor without a recheck.
  await editButton(page, "mock").click();
  await expect(headline).toHaveCount(0);
  await button(page, "Cancel").click();
  await expect(headline).toBeVisible();
  await expect(chip).toHaveAttribute("aria-expanded", "true");
  await expect(expandedDetail).toBeVisible();
  await expect(warning).toBeVisible();
  await expect(button(page, "Check conflicts")).toBeEnabled();

  // Dismissing by keyboard clears the results and keeps focus off <body>.
  await button(page, "Dismiss conflict results").focus();
  await page.keyboard.press("Enter");
  await expect(headline).toHaveCount(0);
  await expect(warning).toHaveCount(0);
  await expect(button(page, "Check conflicts")).toBeFocused();
});

/** A preset pill, named `Preset field: value`. */
const pill = (page: import("@playwright/test").Page, field: string) =>
  page.getByRole("button", { name: new RegExp(`^Preset ${field}: `) });
/** The open preset picker: a Modal whose options are a radio group. */
const picker = (page: import("@playwright/test").Page) =>
  page.getByRole("dialog").filter({ has: page.getByRole("radiogroup") });
/** An option in the open picker; its name may go on with `, hint`. */
const option = (page: import("@playwright/test").Page, label: string) =>
  picker(page).getByRole("radio", {
    name: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(,|$)`),
  });

test("a preset edited through the pills reaches the disk", async ({
  settingsPage: page,
  commands,
}) => {
  await commands.write("preset-review.md", commandMd("Review", "Review $ARGUMENTS"));
  await editButton(page, "preset-review").click();
  const choose = async (field: string, label: string) => {
    await pill(page, field).click();
    await option(page, label).click();
    await expect(picker(page)).toHaveCount(0);
    await expect(pill(page, field)).toHaveAccessibleName(`Preset ${field}: ${label}`);
  };
  await expect(pill(page, "provider")).toHaveCount(0);
  await button(page, "Add preset").click();
  await option(page, "Mock Load Test").click();
  await expect(pill(page, "provider")).toHaveAccessibleName("Preset provider: Mock Load Test");
  // No model yet, so no Thinking pill.
  await expect(pill(page, "thinking")).toHaveCount(0);
  await pill(page, "model").click();
  // Wait for the provider's models before filtering.
  await expect(option(page, "Ten second stream")).toBeVisible();
  await picker(page).getByLabel("Filter models").fill("ten second");
  await page.keyboard.press("Enter");
  await expect(picker(page)).toHaveCount(0);
  await expect(pill(page, "model")).toHaveAccessibleName("Preset model: Ten second stream");
  await choose("mode", "Approval Test");
  await choose("thinking", "High");
  await button(page, "Save").click();
  await expect(page.getByText("Saved /preset-review", { exact: true })).toBeVisible();
  await expect
    .poll(() => commands.read("preset-review.md"))
    .toBe(
      "---\ndescription: Review\npaseo-provider: mock\npaseo-model: ten-second-stream\npaseo-mode: approval-test\npaseo-thinking: high\n---\nReview $ARGUMENTS\n",
    );
  await expect(
    page.getByText("Preset: mock/ten-second-stream, mode approval-test, thinking high"),
  ).toBeVisible();
});

test("Fill from agent profiles saves only the four preset fields", async ({
  settingsPage: page,
  commands,
}) => {
  await commands.write("preset-fill.md", commandMd("Fill", "Fill $ARGUMENTS"));
  await editButton(page, "preset-fill").click();
  const fill = button(page, "Fill from agent profiles");
  await expect(fill).toHaveAttribute("aria-expanded", "false");
  await fill.click();
  const dialog = page.getByRole("dialog").filter({ hasText: "Later changes to the profile" });
  const reviewer = dialog.getByRole("button", { name: /^Mock reviewer,/ });
  await expect(reviewer).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(fill).toBeFocused();
  await fill.click();
  await reviewer.click();
  await button(page, "Save").click();
  await expect
    .poll(() => commands.read("preset-fill.md"))
    .toBe(
      "---\ndescription: Fill\npaseo-provider: mock\npaseo-model: ten-second-stream\npaseo-mode: approval-test\npaseo-thinking: high\n---\nFill $ARGUMENTS\n",
    );
});

test("preset pickers work by keyboard and return focus", async ({
  settingsPage: page,
  commands,
}) => {
  await commands.write("preset-keys.md", commandMd("Keys", "Keys $ARGUMENTS"));
  await editButton(page, "preset-keys").click();
  const add = button(page, "Add preset");
  await add.focus();
  await page.keyboard.press("Enter");
  // Focus starts on the checked option; arrows, Home, and End move it, and Enter picks.
  const radios = picker(page).getByRole("radio");
  await expect(option(page, "No preset")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(radios.nth(1)).toBeFocused();
  await page.keyboard.press("End");
  await expect(radios.last()).toBeFocused();
  await page.keyboard.press("Home");
  await expect(option(page, "No preset")).toBeFocused();
  // The daemon lists other providers too, in no fixed order, so move straight to Mock.
  await option(page, "Mock Load Test").focus();
  await page.keyboard.press("Enter");
  await expect(picker(page)).toHaveCount(0);
  await expect(pill(page, "provider")).toBeFocused();

  // Escape closes the picker and returns focus to its pill.
  await page.keyboard.press("Enter");
  await expect(option(page, "Mock Load Test")).toBeFocused();
  await expect(option(page, "Mock Load Test")).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Escape");
  await expect(picker(page)).toHaveCount(0);
  await expect(pill(page, "provider")).toBeFocused();

  // Remove preset leaves focus on + Add preset; Undo brings the preset back.
  await button(page, "Remove preset").click();
  await expect(add).toBeFocused();
  // The visible note beside Undo, not the status region that announces the same text.
  await expect(
    page.getByText("Preset removed.", { exact: true }).and(page.locator(":not([role=status])")),
  ).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Preset removed." })).toHaveCount(1);
  await button(page, "Undo").click();
  await expect(pill(page, "provider")).toHaveAccessibleName("Preset provider: Mock Load Test");
  await expect(page.getByText("Preset removed.", { exact: true })).toHaveCount(0);
});

test("a picker opened right after another closes keeps focus", async ({
  settingsPage: page,
  commands,
}) => {
  await commands.write("preset-quick.md", commandMd("Quick", "Quick $ARGUMENTS"));
  await editButton(page, "preset-quick").click();
  await button(page, "Add preset").click();
  await option(page, "Mock Load Test").click();
  // Open Model before the provider picker's focus return (DIALOG_EXIT_MS) fires.
  await pill(page, "model").click();
  const filter = picker(page).getByLabel("Filter models");
  await filter.focus();
  await page.waitForTimeout(500);
  await expect(filter).toBeFocused();
  await expect(picker(page)).toHaveCount(1);
});
