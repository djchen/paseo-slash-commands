import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { REVIEW_CHANGE_MD, REVIEW_PANEL_MD, reviewChangeExpanded } from "./paseo-daemon.ts";

it("keeps the README's Write your own example in sync with the screenshot seed", () => {
  // Normalized so a CRLF checkout (core.autocrlf) still matches the LF template literal.
  const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8").replaceAll(
    "\r\n",
    "\n",
  );
  expect(readme).toContain("```markdown\n" + REVIEW_PANEL_MD + "```");
});

it("keeps reviewChangeExpanded in sync with REVIEW_CHANGE_MD", () => {
  // A hand-written copy, not derived, so E2E checks don't expand with the code under test.
  expect(REVIEW_CHANGE_MD).toContain(`\n${reviewChangeExpanded("$ARGUMENTS")}\n`);
});
