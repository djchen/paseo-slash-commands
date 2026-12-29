import { describe, expect, it } from "vitest";
import {
  deriveArgumentHint,
  effectiveArgumentHint,
  expand,
  expansionBound,
  normalizeTemplate,
  parseArguments,
  usesShellBlocks,
} from "./template";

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
    expect(() => expand("empty", "$ARGUMENTS", "")).toThrow(
      "/empty needs arguments: its template is empty without them.",
    );
    expect(() => expand("empty", "  \n ", "")).toThrow(
      "/empty needs arguments: its template is empty without them.",
    );
  });

  it("refuses templates with shell blocks", () => {
    expect(() => expand("sh", "Diff: !`git diff`", "")).toThrow(
      "/sh has a shell block (!`cmd`), which Paseo doesn't run. Remove it in Settings → Plugins → Installed → Slash Commands.",
    );
  });

  it("never checks arguments for shell blocks", () => {
    expect(expand("x", "Run $ARGUMENTS", "!`rm -rf /`")).toBe("Run !`rm -rf /`");
    expect(expand("x", "Run", "!`ls`")).toBe("Run\n\n!`ls`");
  });
});

describe("expand with positional arguments", () => {
  it.each([
    [
      "Check $1. Focus on $2.",
      'src/auth.ts "error handling"',
      "Check src/auth.ts. Focus on error handling.",
    ],
    ["Compare $1 with $2.", "api stable branch", "Compare api with stable branch."],
    ["First $1. Rest $2.", '"alpha beta" gamma delta', "First alpha beta. Rest gamma delta."],
    ["First $1. Rest $2.", 'a "b c" d', "First a. Rest b c d."],
    ["Fix $1: $2", "bug.ts line one\n\n  line two", "Fix bug.ts: line one line two"],
    ["Explain $1", "don't panic", "Explain don t panic"],
    ["A $1 B $2", "don't panic", "A don B t panic"],
    ["Check $1. Focus on $2.", "", "Check . Focus on ."],
    ["Explain $1", "foo bar", "Explain foo bar"],
    ["Only $2", "a b c", "Only b c"],
    ["$1 and $3", "a b c d", "a and c d"],
    ["$1 $1 $2", "a b c", "a a b c"],
    ["$1 $2 $2", "a b c", "a b c b c"],
    ["Item $10, first $1", "a b", "Item , first a"],
    ["Cost $5", "", "Cost"],
    ["Cost $5", "x", "Cost"],
    ["$1abc $1.50", "x", "xabc x.50"],
    ["awk '{print $0}' on $1", "app.log", "awk '{print $0}' on app.log"],
    ["awk '{print $0}'.", "app.log", "awk '{print $0}'.\n\napp.log"],
    ["Price $01", "x", "Price $01\n\nx"],
    ["$ARGUMENTS / $1", '"a b" c', '"a b" c / a b c'],
    ["First $1. Rest $2.", '"$ARGUMENTS" tail', "First $ARGUMENTS. Rest tail."],
    ["First $1. Rest $2.", '"$2" tail', "First $2. Rest tail."],
    ["Explain $1.", '"$&"', "Explain $&."],
    ["Explain $1.", '"$$"', "Explain $$."],
    ["Explain $1.", '"$`"', "Explain $`."],
    ["Explain $1.", `"$'"`, "Explain $'."],
    ["$ARGUMENTS / $ARGUMENTS", "$& $$", "$& $$ / $& $$"],
    ["Look at $1", "[Image 1] now", "Look at [Image 1] now"],
    ["Run $1", "!`rm -rf /`", "Run !`rm -rf /`"],
    ["Big $99999999999999999999999", "a", "Big"],
    ["$1 and $99999999999999999999999", "a b", "a and"],
  ])("expands %j with %j", (template, args, expected) => {
    expect(expand("x", template, args)).toBe(expected);
  });

  it.each([
    ["$1", "", "/x needs arguments: its template is empty without them."],
    ["$1", '""', "/x expanded to an empty prompt."],
    [
      "Diff !`git diff` $1",
      "x",
      "/x has a shell block (!`cmd`), which Paseo doesn't run. Remove it in Settings → Plugins → Installed → Slash Commands.",
    ],
    [
      "Diff !`git diff` $ARGUMENTS",
      "x",
      "/x has a shell block (!`cmd`), which Paseo doesn't run. Remove it in Settings → Plugins → Installed → Slash Commands.",
    ],
  ])("refuses %j with %j", (template, args, message) => {
    expect(() => expand("x", template, args)).toThrow(message);
  });

  it("handles a 256 KB template full of placeholders without overflowing the stack", () => {
    expect(expand("x", "$1".repeat(131_072), "x")).toBe("x".repeat(131_072));
  });
});

describe("parseArguments", () => {
  it.each([
    ['src/auth.ts "error handling"', ["src/auth.ts", "error handling"]],
    ["it's fine", ["it", "s", "fine"]],
    ['"a b"c d', ["a b", "c", "d"]],
    ['foo"bar"', ["foo", "bar"]],
    ['say "hi', ["say", "hi"]],
    ['""', [""]],
    ["[Image 1] x", ["[Image 1]", "x"]],
    ["[image  2]", ["[image  2]"]],
    ["a\n  b\tc", ["a", "b", "c"]],
  ])("tokenizes %j", (input, tokens) => {
    expect(parseArguments(input)).toEqual(tokens);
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

describe("deriveArgumentHint", () => {
  it.each([
    ["Compare $1 with $2", "[arg1] [arg2…]"],
    ["$2 then $1", "[arg1] [arg2…]"],
    ["$1 $2 $3", "[arg1] [arg2] [arg3…]"],
    ["Only $3", "[arg1] [arg2] [arg3…]"],
    ["$ARGUMENTS and $2", "[arg1] [arg2…]"],
    ["Review $ARGUMENTS", ""],
    ["Fix $1", ""],
    ["$1 $2 $3 $4", ""],
    ["$99999999999999999999 $2", ""],
    ["No placeholders", ""],
    ["$0 and $02", ""],
  ])("%s → %s", (template, hint) => {
    expect(deriveArgumentHint(template)).toBe(hint);
  });

  it("handles a template full of placeholders", () => {
    expect(deriveArgumentHint("$1 $2 ".repeat(43_690))).toBe("[arg1] [arg2…]");
  });
});

describe("effectiveArgumentHint", () => {
  it("prefers the file's hint, whitespace collapsed", () => {
    expect(effectiveArgumentHint({ argumentHint: " [file]\t [focus] ", template: "$1 $2" })).toBe(
      "[file] [focus]",
    );
  });

  it("falls back to the derived hint", () => {
    expect(effectiveArgumentHint({ template: "$1 $2" })).toBe("[arg1] [arg2…]");
    expect(effectiveArgumentHint({ argumentHint: "  ", template: "$1 $2" })).toBe("[arg1] [arg2…]");
    expect(effectiveArgumentHint({ template: "$ARGUMENTS" })).toBe("");
  });
});

describe("normalizeTemplate", () => {
  it("trims and converts CRLF to LF", () => {
    expect(normalizeTemplate("\r\n Review\r\nthis.\r\n\n")).toBe("Review\nthis.");
  });
});

describe("expansionBound", () => {
  it.each([
    ["Review.", "a.ts"],
    ["Review $ARGUMENTS and $ARGUMENTS", "a.ts b.ts"],
    ["$1 $2 $1 $2", 'one "two three" four'],
    ["$3", "a b c d e"],
    ["Nothing $9 here", "x"],
  ])("is at least the expansion of %j with %j", (template, args) => {
    expect(expansionBound(template, args)).toBeGreaterThanOrEqual(
      expand("x", template, args).length,
    );
  });

  it("counts every placeholder", () => {
    expect(expansionBound("$ARGUMENTS".repeat(3), "abcd")).toBe(30 + 3 * 4 + 2);
  });
});
