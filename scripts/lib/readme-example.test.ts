import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { REVIEW_PANEL_MD } from "./paseo-daemon.ts";

it("keeps the README's Write your own example in sync with the screenshot seed", () => {
  const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
  expect(readme).toContain("```markdown\n" + REVIEW_PANEL_MD + "```");
});
