import { describe, expect, it } from "vitest";
import { expand, usesShellBlocks } from "./template";

describe("expand", () => {
  it("replaces every $ARGUMENTS", () => {
    expect(expand("x", "Fix $ARGUMENTS, then test $ARGUMENTS.", "the bug")).toBe(
      "Fix the bug, then test the bug.",
    );
  });

  it("replaces $ARGUMENTS with an empty string when there are no arguments", () => {
    expect(expand("x", "Review $ARGUMENTS", "")).toBe("Review");
  });

  it("appends arguments after a blank line when $ARGUMENTS is absent", () => {
    expect(expand("x", "Review the change.", "the last commit")).toBe(
      "Review the change.\n\nthe last commit",
    );
  });

  it("does not append empty or whitespace arguments", () => {
    expect(expand("x", "Review the change.", "")).toBe("Review the change.");
    expect(expand("x", "Review the change.", "   ")).toBe("Review the change.");
  });

  it("keeps replacement patterns in arguments literal", () => {
    // Same arguments as OpenCode's test.
    expect(expand("x", "Review $ARGUMENTS", "branch $& $$ $` $'")).toBe(
      "Review branch $& $$ $` $'",
    );
  });

  it("trims the result", () => {
    expect(expand("x", "\n\n  $ARGUMENTS  \n", "  hi  ")).toBe("hi");
  });

  it("throws when the result is blank", () => {
    expect(() => expand("empty", "$ARGUMENTS", "")).toThrow("/empty has no prompt");
    expect(() => expand("empty", "  \n ", "")).toThrow("/empty has no prompt");
  });

  it("sends $1 literally and appends the arguments", () => {
    expect(expand("x", "Explain $1", "foo bar")).toBe("Explain $1\n\nfoo bar");
  });

  it("refuses templates with shell blocks", () => {
    expect(() => expand("sh", "Diff: !`git diff`", "")).toThrow(
      "/sh uses shell blocks, which Paseo doesn't run yet.",
    );
  });

  it("never checks arguments for shell blocks", () => {
    expect(expand("x", "Run $ARGUMENTS", "!`rm -rf /`")).toBe("Run !`rm -rf /`");
    expect(expand("x", "Run", "!`ls`")).toBe("Run\n\n!`ls`");
  });
});

describe("usesShellBlocks", () => {
  it("finds a block in prose", () => {
    expect(usesShellBlocks("Here is the status: !`git status` ok")).toBe(true);
  });

  it("finds a block inside a code fence", () => {
    expect(usesShellBlocks("```\n!`git log -1`\n```")).toBe(true);
  });

  it("ignores an incomplete block", () => {
    expect(usesShellBlocks("Say !`hello")).toBe(false);
  });

  it("ignores an empty block", () => {
    expect(usesShellBlocks("Empty !`` here")).toBe(false);
  });

  it("ignores plain inline code and exclamations", () => {
    expect(usesShellBlocks("Wow! `code` is fine")).toBe(false);
    expect(usesShellBlocks("Use `git status`!")).toBe(false);
  });

  it("matches a block that spans lines, as OpenCode's pattern does", () => {
    expect(usesShellBlocks("!`echo\nhi`")).toBe(true);
  });
});
