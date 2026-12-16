import { describe, expect, it } from "vitest";
import { MAX_PREVIEW_EXPANSION, PREVIEW_UNITS, samplePreview } from "./sample-preview";

describe("samplePreview", () => {
  it("expands the template with the sample arguments", () => {
    expect(samplePreview("Review $ARGUMENTS", "a.ts")).toEqual({
      kind: "prompt",
      text: "Review a.ts",
    });
  });

  it("trims the sample arguments like a typed or picked command", () => {
    expect(samplePreview("Review $ARGUMENTS carefully", "  a.ts  ")).toEqual({
      kind: "prompt",
      text: "Review a.ts carefully",
    });
    expect(samplePreview("Review.", "  a.ts")).toEqual({
      kind: "prompt",
      text: "Review.\n\na.ts",
    });
  });

  it("previews the template as saved: trimmed, with LF line endings", () => {
    expect(samplePreview("Review.\n", "a.ts")).toEqual({
      kind: "prompt",
      text: "Review.\n\na.ts",
    });
    expect(samplePreview("  Review\r\nthis.\r\n", "")).toEqual({
      kind: "prompt",
      text: "Review\nthis.",
    });
  });

  it("doesn't build an expansion too large to preview", () => {
    const template = "$ARGUMENTS ".repeat(1000);
    const args = "a".repeat(MAX_PREVIEW_EXPANSION / 1000);
    expect(samplePreview(template, args)).toEqual({
      kind: "note",
      tone: "warning",
      text: "Too long to preview with these arguments.",
    });
    // Sample arguments are trimmed before they're measured.
    expect(samplePreview(template, `a${" ".repeat(MAX_PREVIEW_EXPANSION)}`)).toMatchObject({
      kind: "prompt",
    });
  });

  it("keeps line breaks in the arguments, as a typed command does", () => {
    expect(samplePreview("All: $ARGUMENTS", "first\nsecond")).toEqual({
      kind: "prompt",
      text: "All: first\nsecond",
    });
    // Unquoted line breaks separate words, like spaces, even in the rest the highest `$N` takes.
    expect(samplePreview("[$1] [$2]", "a\nb\nc")).toEqual({
      kind: "prompt",
      text: "[a] [b c]",
    });
  });

  it("appends arguments to a template without placeholders", () => {
    expect(samplePreview("Review.", "focus on tests")).toEqual({
      kind: "prompt",
      text: "Review.\n\nfocus on tests",
    });
  });

  it("never echoes the arguments for an empty template", () => {
    expect(samplePreview(" \n", "stray")).toEqual({
      kind: "note",
      tone: "muted",
      text: "Write a template first.",
    });
  });

  it("reports a shell block in its own words, not expand()'s", () => {
    const preview = samplePreview("!`git diff`", "");
    expect(preview).toEqual({
      kind: "note",
      tone: "warning",
      text: "This template has a shell block, so it won't run.",
    });
  });

  it.each([
    ["", "Needs arguments: the template is empty without them."],
    ["  ", "Needs arguments: the template is empty without them."],
    ['""', "Expands to an empty prompt."],
  ])("reports an empty result for arguments %j", (args, text) => {
    expect(samplePreview("$1", args)).toEqual({ kind: "note", tone: "warning", text });
  });

  it("keeps a preview at the limit whole", () => {
    const text = "a".repeat(PREVIEW_UNITS);
    expect(samplePreview(text, "")).toEqual({ kind: "prompt", text });
  });

  it("caps a long preview with a trailing ellipsis", () => {
    const preview = samplePreview("a".repeat(PREVIEW_UNITS + 10), "");
    expect(preview).toEqual({ kind: "prompt", text: `${"a".repeat(PREVIEW_UNITS)}…` });
  });

  it("never splits a surrogate pair at the cut", () => {
    const text = `${"a".repeat(PREVIEW_UNITS - 1)}😀tail`;
    const preview = samplePreview(text, "");
    expect(preview).toEqual({ kind: "prompt", text: `${"a".repeat(PREVIEW_UNITS - 1)}…` });
  });
});
