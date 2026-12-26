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

test("Add example commands writes once, and disk changes reach Settings", async ({
  settingsPage: page,
  commands,
}) => {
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

  // Disk changes reach Settings live.
  await commands.reset();
  await expect(page.getByText("No commands yet.", { exact: true })).toBeVisible();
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

test("Settings preserves frontmatter when editing argument hints and malformed headers", async ({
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

  // Malformed YAML locks header edits and keeps the header verbatim while allowing template saves.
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

test("Cancel and Back to commands ask before discarding unsaved changes", async ({
  settingsPage: page,
  commands,
}) => {
  const keepMd = commandMd("Keep", "Keep $ARGUMENTS");
  await commands.write("e2e-keep.md", keepMd);
  const template = page.getByLabel("Command template");
  const back = button(page, "Back to commands");

  // Clean Back to commands returns to the list without prompting.
  await editButton(page, "e2e-keep").click();
  await expect(template).toHaveValue("Keep $ARGUMENTS");
  await expect(page.getByText("No changes", { exact: true })).toBeVisible();
  await back.click();
  await expect(template).toHaveCount(0);
  await expect(editButton(page, "e2e-keep", "Keep")).toBeVisible();

  // Cancel prompts on unsaved changes; Keep editing preserves the draft, Discard drops it.
  await editButton(page, "e2e-keep").click();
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

  // Back to commands uses the same discard guard.
  await editButton(page, "e2e-keep").click();
  await template.fill("Draft $ARGUMENTS");
  await back.click();
  await expect(dialogTitle).toBeVisible();
  await button(page, "Discard").click();
  await expect(template).toHaveCount(0);
  await expect(editButton(page, "e2e-keep", "Keep")).toBeVisible();
  expect(await commands.read("e2e-keep.md")).toBe(keepMd);
});

test("Find in template scrolls matches into view down, up, and on wrapped words", async ({
  settingsPage: page,
  commands,
}) => {
  const lines = Array.from({ length: 200 }, (_, i) => `- Step ${i}: check the diff.`);
  await commands.write("e2e-find-long.md", commandMd("Long", lines.join("\n")));
  await editButton(page, "e2e-find-long").click();
  const template = page.getByLabel("Command template");
  const find = page.getByLabel("Find text");
  type MeasuredArea = {
    value: string;
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
    selectionStart: number;
    selectionEnd: number;
    ownerDocument: {
      defaultView: {
        getComputedStyle(node: unknown): { paddingTop: string; paddingBottom: string };
      };
    };
  };
  const readMetrics = () =>
    template.evaluate((node) => {
      const area = node as unknown as MeasuredArea;
      const style = area.ownerDocument.defaultView.getComputedStyle(area);
      return {
        scrollTop: area.scrollTop,
        scrollHeight: area.scrollHeight,
        clientHeight: area.clientHeight,
        paddingTop: Number.parseFloat(style.paddingTop) || 0,
        paddingBottom: Number.parseFloat(style.paddingBottom) || 0,
        selected: area.value.slice(area.selectionStart, area.selectionEnd),
      };
    });
  const base = await readMetrics();
  const lineHeight = (base.scrollHeight - base.paddingTop - base.paddingBottom) / lines.length;
  const lineVisible = async (index: number, rowHeight = lineHeight) => {
    const metrics = await readMetrics();
    const top = metrics.paddingTop + index * rowHeight;
    return top >= metrics.scrollTop && top + rowHeight <= metrics.scrollTop + metrics.clientHeight;
  };

  // 1. Clicking the match preview scrolls down to a match below the fold.
  await button(page, "Find in template").click();
  await find.fill("Step 185:");
  await expect(page.getByText("1 of 1", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: /^Go to match on line 186\b/ }).click();
  await expect(template).toBeFocused();
  expect((await readMetrics()).selected).toBe("Step 185:");
  await expect.poll(() => lineVisible(185)).toBe(true);

  // 2. Clicking the match preview scrolls back up to an earlier match above the viewport.
  expect(await lineVisible(15)).toBe(false);
  await find.fill("Step 15:");
  await page.getByRole("button", { name: /^Go to match on line 16\b/ }).click();
  await expect(template).toBeFocused();
  expect((await readMetrics()).selected).toBe("Step 15:");
  await expect.poll(() => lineVisible(15)).toBe(true);

  // 3. Narrow viewport where a long line wraps onto a new visual line below the fold: verify that
  // wrapped visual line itself lands inside the visible viewport.
  await page.setViewportSize({ width: 320, height: 700 });
  // Enough short non-wrapping lines to overflow the textarea so scrollHeight reflects line height.
  const sampleLines = Array.from({ length: 40 }, (_, i) => `L${i}`);
  await template.fill(sampleLines.join("\n"));
  const narrowBase = await readMetrics();
  const narrowLineHeight =
    (narrowBase.scrollHeight - narrowBase.paddingTop - narrowBase.paddingBottom) /
    sampleLines.length;
  const wrapped = [
    ...Array.from({ length: 18 }, (_, i) => `Line ${i}`),
    "one two three four five six seven eight nine ten eleven twelve target",
    ...Array.from({ length: 18 }, (_, i) => `After ${i}`),
  ].join("\n");
  await template.fill(wrapped);
  await template.evaluate((node) => {
    (node as unknown as { scrollTop: number }).scrollTop = 0;
  });
  const beforeWrapped = await readMetrics();
  const totalVisualLines = Math.round(
    (beforeWrapped.scrollHeight - beforeWrapped.paddingTop - beforeWrapped.paddingBottom) /
      narrowLineHeight,
  );
  // 18 lines before + at least 2 wrapped visual lines + 18 lines after; short final word stays on
  // the last visual line of the wrapped paragraph.
  expect(totalVisualLines).toBeGreaterThan(37);
  const wrappedLine = 18 + (totalVisualLines - 37);
  expect(await lineVisible(wrappedLine, narrowLineHeight)).toBe(false);

  await find.fill("target");
  await page.getByRole("button", { name: /^Go to match on line 19\b/ }).click();
  await expect(template).toBeFocused();
  expect((await readMetrics()).selected).toBe("target");
  await expect.poll(() => lineVisible(wrappedLine, narrowLineHeight)).toBe(true);
});

test("Expand grows the template in place, keeping fields, edits, and undo history", async ({
  settingsPage: page,
  commands,
}) => {
  const body = Array.from({ length: 80 }, (_, i) => `- Step ${i}: check the diff.`).join("\n");
  await commands.write("e2e-expand.md", commandMd("Expand", body));
  await editButton(page, "e2e-expand").click();
  const template = page.getByLabel("Command template");
  const name = page.getByLabel("Command name");
  const inline = (await template.boundingBox())!.height;

  await button(page, "Expand template").click();
  await expect(name).toHaveValue("e2e-expand");
  await expect(button(page, "Test with sample arguments")).toBeVisible();
  await expect.poll(async () => (await template.boundingBox())!.height).toBeGreaterThan(inline);
  await template.focus();
  await template.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
  await template.pressSequentially(" More.");
  await expect(page.getByText("Unsaved changes", { exact: true })).toBeVisible();

  await button(page, "Collapse template").click();
  await expect(template).toHaveValue(`${body} More.`);
  expect((await template.boundingBox())!.height).toBe(inline);
  // Chromium undoes typing in steps of a few characters; lost history would undo nothing.
  await template.focus();
  for (let step = 0; step < 10 && (await template.inputValue()) !== body; step++) {
    await template.press("ControlOrMeta+z");
  }
  await expect(template).toHaveValue(body);
});

const selection = (template: import("@playwright/test").Locator) =>
  template.evaluate((node) => {
    const area = node as unknown as {
      value: string;
      selectionStart: number;
      selectionEnd: number;
    };
    return {
      start: area.selectionStart,
      text: area.value.slice(area.selectionStart, area.selectionEnd),
    };
  });

test("Find in template steps through matches, selects them, and tracks edits across line endings", async ({
  settingsPage: page,
  commands,
}) => {
  const findMd = commandMd("Find", "Review the diff.\nThen REVIEW the tests.\nreview again");
  await commands.write("e2e-find.md", findMd);
  await editButton(page, "e2e-find").click();
  const template = page.getByLabel("Command template");
  const find = page.getByLabel("Find text");

  // The bar searches from the template's caret: here just before the second match. React reports
  // a selection only after a real key or pointer event, so arrow away and back.
  await template.click();
  await template.evaluate((node) =>
    (node as unknown as { setSelectionRange(start: number, end: number): void }).setSelectionRange(
      20,
      20,
    ),
  );
  await template.press("ArrowRight");
  await template.press("ArrowLeft");
  await button(page, "Find in template").click();
  await expect(find).toBeFocused();
  await find.fill("review");
  await expect(page.getByText("2 of 3", { exact: true })).toBeVisible();
  await expect(page.getByText("Line 2: Then REVIEW the tests.", { exact: true })).toBeVisible();
  // Enter and Shift+Enter don't step; only the match buttons do.
  await find.press("Enter");
  await expect(page.getByText("2 of 3", { exact: true })).toBeVisible();
  await find.press("Shift+Enter");
  await expect(page.getByText("2 of 3", { exact: true })).toBeVisible();
  // Clicking Previous/Next also selects the match in the template, with the bar left open.
  await button(page, "Next match").click();
  await expect(page.getByText("3 of 3", { exact: true })).toBeVisible();
  await expect(template).toBeFocused();
  expect(await selection(template)).toEqual({ start: 40, text: "review" });
  await button(page, "Previous match").click();
  await expect(page.getByText("2 of 3", { exact: true })).toBeVisible();
  expect(await selection(template)).toEqual({ start: 22, text: "REVIEW" });
  await button(page, "Previous match").click();
  await expect(page.getByText("1 of 3", { exact: true })).toBeVisible();
  expect(await selection(template)).toEqual({ start: 0, text: "Review" });
  await expect(find).toBeVisible();
  // A keyboard press steps but keeps focus on the button, so a second Enter can't replace the match.
  await button(page, "Previous match").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("3 of 3", { exact: true })).toBeVisible();
  await expect(button(page, "Previous match")).toBeFocused();
  expect(await selection(template)).toEqual({ start: 0, text: "Review" });

  // Clicking the quoted match jumps to and selects it with the bar open; Close find dismisses the
  // bar without moving the selection.
  await button(page, "Go to match on line 3: review again").click();
  await expect(template).toBeFocused();
  expect(await selection(template)).toEqual({ start: 40, text: "review" });
  await expect(find).toBeVisible();
  await button(page, "Close find").click();
  await expect(find).toHaveCount(0);
  await expect(template).toBeFocused();
  expect(await selection(template)).toEqual({ start: 40, text: "review" });

  // The button reopens it with the last query on the selected match; single match disables stepping.
  await button(page, "Find in template").click();
  await expect(find).toBeFocused();
  await expect(find).toHaveValue("review");
  await expect(page.getByText("3 of 3", { exact: true })).toBeVisible();
  await find.fill("tests");
  await expect(page.getByText("1 of 1", { exact: true })).toBeVisible();
  await expect(button(page, "Previous match")).toBeDisabled();
  await expect(button(page, "Next match")).toBeDisabled();
  await button(page, "Go to match on line 2: Then REVIEW the tests.").click();
  await expect(template).toBeFocused();
  expect(await selection(template)).toEqual({ start: 33, text: "tests" });
  await expect(find).toBeVisible();
  await find.fill("missing");
  // The count, and the same words in the bar's (visually hidden) live region.
  await expect(page.getByText("No matches", { exact: true })).toHaveCount(2);
  await expect(page.getByRole("status").filter({ hasText: "No matches" })).toHaveCount(1);
  await expect(button(page, "Next match")).toBeDisabled();

  // Finding never edits the draft.
  await expect(page.getByText("No changes", { exact: true })).toBeVisible();
  expect(await commands.read("e2e-find.md")).toBe(findMd);

  // Close find closes only the bar without hijacking edits or asking to discard.
  await button(page, "Close find").click();
  await template.press("End");
  await template.pressSequentially("!");
  const afterEdit = await selection(template);
  await expect(page.getByText("Unsaved changes", { exact: true })).toBeVisible();
  await button(page, "Find in template").click();
  await expect(find).toBeFocused();
  await find.fill("review");
  await button(page, "Close find").click();
  await expect(find).toHaveCount(0);
  await expect(page.getByText("Discard changes?", { exact: true })).toHaveCount(0);
  await expect(template).toBeFocused();
  expect(await selection(template)).toEqual(afterEdit);
  await expect(page.getByText("Unsaved changes", { exact: true })).toBeVisible();

  // Discard and check tracking the same repeated line through web line endings and edits.
  await test.step("Track repeated line across CRLF line endings and edits", async () => {
    await button(page, "Cancel").click();
    await button(page, "Discard").click();
    await expect(template).toHaveCount(0);

    // The parser removes one CR; the textarea folds the remaining CRLF into one character.
    const file = "review A\r\r\nreview B\nreview C\n";
    await commands.write("e2e-find-lines.md", file);
    await editButton(page, "e2e-find-lines").click();
    await button(page, "Find in template").click();
    await find.fill("review");
    await button(page, "Next match").click();
    await button(page, "Go to match on line 2: review B").click();
    expect(await selection(template)).toEqual({ start: 9, text: "review" });
    await expect(page.getByText("No changes", { exact: true })).toBeVisible();
    expect(await commands.read("e2e-find-lines.md")).toBe(file);

    await template.press(process.platform === "darwin" ? "Meta+ArrowUp" : "Control+Home");
    await template.press("Shift+ArrowDown");
    await template.press("Backspace");
    await expect(template).toHaveValue("review B\nreview C");
    await expect(button(page, "Go to match on line 1: review B")).toBeVisible();
    await page.keyboard.insertText("review new\n");
    await expect(button(page, "Go to match on line 2: review B")).toBeVisible();
  });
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

test("Check conflicts reports the mock provider's /mock", async ({
  settingsPage: page,
  commands,
  sharedAgent,
}) => {
  void sharedAgent; // Conflict check needs a running mock agent on the daemon.
  await commands.write("mock.md", commandMd("Shadows the mock provider", "Mock $ARGUMENTS"));
  await expect(editButton(page, "mock")).toBeVisible();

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

test("the Delete dialog returns focus as it closes, not after", async ({
  settingsPage: page,
  commands,
}) => {
  await commands.write("keep.md", commandMd("Keep", "Keep"));
  await commands.write("remove.md", commandMd("Remove", "Remove"));
  const more = button(page, "More actions for /remove");
  const search = page.getByLabel("Search commands");
  const dialog = page.getByRole("dialog");
  const openDialog = async () => {
    await more.click();
    await button(page, "Delete /remove").click();
    await expect(button(page, "Cancel")).toBeVisible();
  };

  await openDialog();
  await page.keyboard.press("Escape");
  await expect(more).toBeFocused();
  await expect(dialog).toHaveCount(0);

  // Moving on during the dialog's fade keeps focus, and what's typed, in Search. Not a click, which
  // would wait for the fading backdrop.
  await openDialog();
  await page.keyboard.press("Escape");
  await search.focus();
  await search.pressSequentially("remove a command", { delay: 30 });
  await expect(search).toHaveValue("remove a command");
  await expect(search).toBeFocused();
  await search.fill("");

  await openDialog();
  await button(page, "Delete").click();
  await expect(button(page, "Edit /remove, Remove")).toHaveCount(0);
  await expect(search).toBeFocused();
});

test("cancelling Delete never loses focus when the file changes behind the dialog", async ({
  settingsPage: page,
  commands,
}) => {
  const remove = button(page, "Delete broken.md");
  const more = button(page, "More actions for /broken");
  const search = page.getByLabel("Search commands");
  const dialog = page.getByRole("dialog");
  const valid = commandMd("Valid", "Valid");
  // The dialog hides the page from the accessibility tree, so look rows up by their label.
  const removeBehind = page.locator('[aria-label="Delete broken.md"]');
  const moreBehind = page.locator('[aria-label="More actions for /broken"]');
  const cancel = async (key: "Cancel" | "Escape") => {
    if (key === "Cancel") await button(page, "Cancel").click();
    else await page.keyboard.press("Escape");
    // Focus lost to a removed opener only reaches <body> once the dialog unmounts.
    await expect(dialog).toHaveCount(0);
  };

  await test.step("Cancel: unchanged", async () => {
    await commands.write("broken.md", "");
    await remove.click();
    await cancel("Cancel");
    await expect(remove).toBeFocused();
  });

  await test.step("Escape: removed, then recreated", async () => {
    await remove.click();
    await expect(dialog).toBeVisible();
    await commands.remove("broken.md");
    await expect(removeBehind).toHaveCount(0);
    await commands.write("broken.md", "");
    await expect(removeBehind).toHaveCount(1);
    await cancel("Escape");
    await expect(remove).toBeFocused();
  });

  await test.step("Cancel: valid", async () => {
    await remove.click();
    await expect(dialog).toBeVisible();
    await commands.write("broken.md", valid);
    await expect(moreBehind).toHaveCount(1);
    await cancel("Cancel");
    await expect(more).toBeFocused();
  });

  // Not to the problem row's Delete, which the user never pressed.
  await test.step("Escape: a command that breaks", async () => {
    await more.click();
    await button(page, "Delete /broken").click();
    await expect(dialog).toBeVisible();
    await commands.write("broken.md", "");
    await expect(removeBehind).toHaveCount(1);
    await cancel("Escape");
    await expect(search).toBeFocused();
  });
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

test("Settings edits presets through pills, rapid picker reopen, and agent profiles", async ({
  settingsPage: page,
  commands,
}) => {
  await commands.write("preset-review.md", commandMd("Review", "Review $ARGUMENTS"));
  await commands.write("preset-fill.md", commandMd("Fill", "Fill $ARGUMENTS"));

  await test.step("Edit preset pills and keep focus across rapid picker reopen", async () => {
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
    // Open Model at once: the provider picker's focus return mustn't reach into it.
    await pill(page, "model").click();
    const filter = picker(page).getByLabel("Filter models");
    await filter.focus();
    await page.waitForTimeout(500);
    await expect(filter).toBeFocused();
    await expect(picker(page)).toHaveCount(1);
    // Wait for the provider's models before filtering.
    await expect(option(page, "Ten second stream")).toBeVisible();
    await filter.fill("ten second");
    await page.keyboard.press("Enter");
    await expect(picker(page)).toHaveCount(0);
    await expect(pill(page, "provider")).toHaveAccessibleName("Preset provider: Mock Load Test");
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

  await test.step("Fill from agent profiles saves only the four preset fields", async () => {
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
    await expect(pill(page, "provider")).toBeFocused();
    await button(page, "Save").click();
    await expect
      .poll(() => commands.read("preset-fill.md"))
      .toBe(
        "---\ndescription: Fill\npaseo-provider: mock\npaseo-model: ten-second-stream\npaseo-mode: approval-test\npaseo-thinking: high\n---\nFill $ARGUMENTS\n",
      );
  });
});

test("Retry on a provider's error moves focus to the Provider pill", async ({
  settingsPage: page,
  daemon,
  commands,
}) => {
  await commands.write(
    "preset-broken.md",
    "---\ndescription: Broken\npaseo-provider: broken\n---\nReview $ARGUMENTS\n",
  );
  await daemon.configureProvider("broken", {
    extends: "acp",
    label: "Broken",
    command: ["false"],
    enabled: true,
  });
  try {
    await editButton(page, "preset-broken").click();
    const problem = page.getByText(/^Couldn't check the broken provider on this host: ACP agent/);
    await expect(problem).toBeVisible({ timeout: 20_000 });
    await button(page, "Retry").focus();
    await page.keyboard.press("Enter");
    await expect(pill(page, "provider")).toBeFocused();
    // Still broken, so the note and Retry return without taking focus back.
    await expect(problem).toBeVisible();
    await expect(button(page, "Retry")).toBeVisible();
    await expect(pill(page, "provider")).toBeFocused();
  } finally {
    await daemon.configureProvider("broken", { enabled: false });
  }
});

test("a provider that is still loading can be edited, and is refused when picked", async ({
  settingsPage: page,
  daemon,
  commands,
  openNewWorkspace,
}) => {
  await commands.write(
    "preset-slow.md",
    "---\ndescription: Slow\npaseo-provider: slow\npaseo-model: old\n---\nReview $ARGUMENTS\n",
  );
  // Never answers, so Paseo keeps loading it.
  await daemon.configureProvider("slow", {
    extends: "acp",
    label: "Slow",
    command: ["sleep", "60"],
    enabled: true,
  });
  try {
    await editButton(page, "preset-slow").click();
    await expect(page.getByText("Paseo is still loading Slow on this host…")).toBeVisible();
    await expect(button(page, "Retry")).toHaveCount(0);
    await pill(page, "model").click();
    await option(page, "Don't change").click();
    await expect(pill(page, "model")).toHaveAccessibleName("Preset model: Don't change");
    await button(page, "Save").click();
    await expect.poll(() => commands.read("preset-slow.md")).not.toContain("paseo-model");

    const composer = await openNewWorkspace();
    await composer.fill("the last commit");
    await SEL.commandsButton(page).click();
    await SEL.slashCommandRow(page, "preset-slow").click();
    await expect(
      page.getByText(
        "/preset-slow wasn't applied. Paseo is still loading Slow on this host. Try again in a moment.",
      ),
    ).toBeVisible();
    await expect(composer).toHaveValue("the last commit");
  } finally {
    await daemon.configureProvider("slow", { enabled: false });
  }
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
  // No model selected yet, so no Thinking pill exists.
  await expect(pill(page, "thinking")).toHaveCount(0);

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
  await expect(pill(page, "provider")).toBeFocused();
  await expect(pill(page, "provider")).toHaveAccessibleName("Preset provider: Mock Load Test");
  await expect(page.getByText("Preset removed.", { exact: true })).toHaveCount(0);
});

test("typing right after a preset pick stays in the template", async ({
  settingsPage: page,
  commands,
}) => {
  await commands.write("preset-type.md", commandMd("Type", "Type"));
  await editButton(page, "preset-type").click();
  await button(page, "Add preset").click();
  await option(page, "Mock Load Test").click();
  await expect(pill(page, "provider")).toBeFocused();
  await pill(page, "mode").click();
  await option(page, "Approval Test").click();
  // Slow enough to outlast any delayed focus return to the pill.
  const template = page.getByLabel("Command template");
  await template.fill("");
  await template.pressSequentially("Review the last commit", { delay: 30 });
  await expect(template).toHaveValue("Review the last commit");
  await expect(template).toBeFocused();
});
