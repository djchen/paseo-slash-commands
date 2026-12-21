import { describe, expect, it } from "vitest";
import { adjustOffset, findMatches, matchContext, matchIndexAt } from "./template-find";

describe("findMatches", () => {
  it("finds every case-insensitive occurrence, in order", () => {
    expect(findMatches("Review the diff. REVIEW it again: review.", "review")).toEqual([
      { start: 0, end: 6 },
      { start: 17, end: 23 },
      { start: 34, end: 40 },
    ]);
  });

  it("doesn't overlap matches", () => {
    expect(findMatches("aaaa", "aa")).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 4 },
    ]);
  });

  it("finds nothing for an empty query or a missing one", () => {
    expect(findMatches("Review", "")).toEqual([]);
    expect(findMatches("Review", "diff")).toEqual([]);
    expect(findMatches("", "diff")).toEqual([]);
  });

  it("keeps offsets in the original when lowercasing changes a character's length", () => {
    // "İ" lowercases to two code units ("i̇"); offsets after it must not drift.
    const text = "İstanbul and Istanbul";
    expect(findMatches(text, "istanbul")).toEqual([{ start: 13, end: 21 }]);
    expect(findMatches(text, "and")).toEqual([{ start: 9, end: 12 }]);
    // Part of a folded character selects all of it.
    expect(findMatches(text, "i̇s")).toEqual([{ start: 0, end: 2 }]);
    // Matches that expand onto adjacent folded characters must never overlap in the original.
    expect(findMatches("İİİ", "\u0307i")).toEqual([{ start: 0, end: 2 }]);
    expect(findMatches("İİİİ", "\u0307i")).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 4 },
    ]);
    // A query with "İ" matches decomposed "i̇" even when the text stays on the fast path.
    expect(findMatches("i\u0307stanbul", "İs")).toEqual([{ start: 0, end: 3 }]);
  });

  it("measures astral characters in UTF-16 code units, as selections do", () => {
    expect(findMatches("😀 Run $1", "run")).toEqual([{ start: 3, end: 6 }]);
  });

  it("treats every form of sigma as the same letter", () => {
    const text = "ΟΔΟΣ οδος οδοσ";
    const all = [
      { start: 0, end: 4 },
      { start: 5, end: 9 },
      { start: 10, end: 14 },
    ];
    for (const query of ["ΟΔΟΣ", "οδος", "οδοσ"]) expect(findMatches(text, query)).toEqual(all);
  });

  it("matches across lines and placeholders literally", () => {
    expect(findMatches("Run\n$ARGUMENTS now", "$arguments")).toEqual([{ start: 4, end: 14 }]);
    expect(findMatches("a\nb", "a\nb")).toEqual([{ start: 0, end: 3 }]);
  });
});

describe("matchIndexAt", () => {
  const matches = [
    { start: 2, end: 4 },
    { start: 10, end: 12 },
  ];

  it("picks the first match starting at or after the position", () => {
    expect(matchIndexAt(matches, 0)).toBe(0);
    expect(matchIndexAt(matches, 2)).toBe(0);
    expect(matchIndexAt(matches, 3)).toBe(1);
    expect(matchIndexAt(matches, 10)).toBe(1);
  });

  it("wraps to the first match past the last one, and is -1 without matches", () => {
    expect(matchIndexAt(matches, 11)).toBe(0);
    expect(matchIndexAt([], 0)).toBe(-1);
  });
});

describe("matchContext", () => {
  it("numbers lines from 1 and quotes the match's line around it", () => {
    const text = "First line\nReview $ARGUMENTS for bugs\nLast";
    const [match] = findMatches(text, "$arguments");
    expect(matchContext(text, match!)).toEqual({
      line: 2,
      before: "Review ",
      match: "$ARGUMENTS",
      after: " for bugs",
    });
  });

  it("handles a match at the very start or end", () => {
    expect(matchContext("Run it", { start: 0, end: 3 })).toEqual({
      line: 1,
      before: "",
      match: "Run",
      after: " it",
    });
    expect(matchContext("a\nRun", { start: 2, end: 5 })).toEqual({
      line: 2,
      before: "",
      match: "Run",
      after: "",
    });
  });

  it("trims a long line around the match with ellipses", () => {
    const text = `${"x".repeat(100)}MATCH${"y".repeat(100)}`;
    const context = matchContext(text, { start: 100, end: 105 });
    expect(context.before).toBe(`…${"x".repeat(16)}`);
    expect(context.match).toBe("MATCH");
    expect(context.after).toBe(`${"y".repeat(48)}…`);
    // Compact layouts leave less text before the match so it stays visible on narrow screens.
    expect(matchContext(text, { start: 100, end: 105 }, true).before).toBe(`…${"x".repeat(8)}`);
  });

  it("never cuts a surrogate pair at either end of the excerpt", () => {
    // An emoji straddling each cut: 16 units before the match, and 48 after it.
    const text = `x😀${"y".repeat(15)}MATCH${"z".repeat(47)}😀z`;
    const start = 1 + 2 + 15;
    const context = matchContext(text, { start, end: start + 5 });
    expect(context.before).toBe(`…${"y".repeat(15)}`);
    expect(context.after).toBe(`${"z".repeat(47)}…`);
    // Whole when it fits.
    expect(matchContext(`😀${"y".repeat(14)}MATCH`, { start: 16, end: 21 }).before).toBe(
      `😀${"y".repeat(14)}`,
    );
    // Lone surrogates at uncut line bounds don't trim or add false ellipses.
    expect(matchContext("x\uD83D", { start: 0, end: 2 })).toEqual({
      line: 1,
      before: "",
      match: "x\uD83D",
      after: "",
    });
    expect(matchContext("\uDC00x", { start: 0, end: 2 })).toEqual({
      line: 1,
      before: "",
      match: "\uDC00x",
      after: "",
    });
  });

  it("keeps lineStart at 0 when a match starts on a leading newline", () => {
    expect(matchContext("\nfoo", { start: 0, end: 4 })).toEqual({
      line: 1,
      before: "",
      match: " foo",
      after: "",
    });
    expect(matchContext("\n\uDC00foo", { start: 0, end: 5 })).toEqual({
      line: 1,
      before: "",
      match: " \uDC00foo",
      after: "",
    });
  });

  it("counts a lone CR as a line break, as the textarea shows it", () => {
    expect(matchContext("first\rsecond review", { start: 13, end: 19 })).toEqual({
      line: 2,
      before: "second ",
      match: "review",
      after: "",
    });
    expect(matchContext("a\r\nb\rc review\rd", { start: 7, end: 13 })).toEqual({
      line: 3,
      before: "c ",
      match: "review",
      after: "",
    });
  });

  it("ends a CRLF line before its return", () => {
    expect(matchContext("one\r\ntwo three\r\n", { start: 5, end: 8 })).toEqual({
      line: 2,
      before: "",
      match: "two",
      after: " three",
    });
    // A line that just fits isn't cut short by its return.
    const fits = `foo${"x".repeat(48)}\r\nbar`;
    expect(matchContext(fits, { start: 0, end: 3 }).after).toBe("x".repeat(48));
    // A match ending on the return keeps it, as a space.
    expect(matchContext("one\r\ntwo", { start: 2, end: 4 })).toMatchObject({
      match: "e ",
      after: "",
    });
  });

  it("shows line breaks inside the match as spaces", () => {
    expect(matchContext("a\nb c", { start: 0, end: 3 })).toMatchObject({
      line: 1,
      match: "a b",
      after: " c",
    });
    expect(matchContext("a\r\nb c", { start: 0, end: 4 })).toMatchObject({
      match: "a  b",
      after: " c",
    });
  });
});

describe("adjustOffset", () => {
  it("keeps an offset when the text is unchanged or edited after it", () => {
    expect(adjustOffset("abc", "abc", 2)).toBe(2);
    expect(adjustOffset("aaa review", "aaa reviews", 4)).toBe(4);
    expect(adjustOffset("aaa review", "aaa", 3)).toBe(3);
  });

  it("shifts an offset after the edit by the length change", () => {
    expect(adjustOffset("aaa review\nreview", "review\nreview", 4)).toBe(0);
    expect(adjustOffset("aaa review\nreview", "review\nreview", 11)).toBe(7);
    expect(adjustOffset("review\nreview", "aaaaaaa review\nreview", 7)).toBe(15);
  });

  it("shifts an offset at an insertion point past the inserted text", () => {
    expect(adjustOffset("", "abc", 0)).toBe(3);
    expect(adjustOffset("x review", "x new review", 2)).toBe(6);
  });

  it("uses the selection to distinguish identical edits, falling back when it doesn't fit", () => {
    const before = "Intro\nreview old";
    const after = "Intro\nreview new\nreview old";
    expect(adjustOffset(before, after, 6, { start: 6, end: 6 })).toBe(17);
    expect(adjustOffset(before, after, 6, { start: 13, end: 13 })).toBe(6);
    expect(adjustOffset(before, after, 6, { start: 0, end: 0 })).toBe(6);
    expect(adjustOffset(before, after, 6)).toBe(6);
  });

  it("distinguishes deleting a repeated line from deleting across the two matches", () => {
    const before = "review A\nreview B\nreview C";
    const after = "review B\nreview C";
    expect(adjustOffset(before, after, 9, { start: 0, end: 9 })).toBe(0);
    expect(adjustOffset(before, after, 9, { start: 7, end: 16 })).toBe(7);
  });

  it("moves an offset inside the edit to its start", () => {
    expect(adjustOffset("review aaa review\nreview", "review a view\nreview", 11)).toBe(8);
    expect(adjustOffset("aaa review", "completely different", 4)).toBe(0);
  });
});
