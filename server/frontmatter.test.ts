import { describe, expect, it } from "vitest";
import { parseCommandFile, writeCommandFile } from "./frontmatter";

const parse = parseCommandFile;
const desc = (text: string) => parse(text).description;

describe("parseCommandFile: header detection", () => {
  it("reads a file with no header as all template", () => {
    expect(parse("Review this.\n")).toEqual({ description: "", body: "Review this.", warnings: [] });
  });

  it("strips a BOM and accepts CRLF", () => {
    const parsed = parse("\uFEFF---\r\ndescription: Hi\r\n---\r\nLine 1\r\nLine 2\r\n");
    expect(parsed).toEqual({ description: "Hi", body: "Line 1\nLine 2", warnings: [] });
  });

  it("accepts empty and comment-only headers", () => {
    expect(parse("---\n---\nBody")).toEqual({ description: "", body: "Body", warnings: [] });
    expect(parse("---\n# just a note\n---\nBody")).toEqual({
      description: "",
      body: "Body",
      warnings: [],
    });
  });

  it("treats an unclosed header as template, with a warning", () => {
    const parsed = parse("---\ndescription: x\nBody");
    expect(parsed.description).toBe("");
    expect(parsed.body).toBe("---\ndescription: x\nBody");
    expect(parsed.warnings).toHaveLength(1);
  });

  it("requires the fence to be exactly ---", () => {
    expect(parse("--- \ndescription: x\n---\nBody").description).toBe("");
    expect(parse("text\n---\ndescription: x\n---\n").description).toBe("");
  });

  it("keeps a horizontal rule at the start of the body", () => {
    expect(parse("---\ndescription: x\n---\n---\nAfter rule").body).toBe("---\nAfter rule");
  });

  it("trims the body", () => {
    expect(parse("---\ndescription: x\n---\n\n\n  Body  \n\n").body).toBe("Body");
  });
});

describe("parseCommandFile: description values", () => {
  it("reads a plain value with colons", () => {
    expect(desc("---\ndescription: Review: the diff, now\n---\nB")).toBe("Review: the diff, now");
  });

  it("ends a plain value at a comment", () => {
    expect(desc("---\ndescription: Review # note\n---\nB")).toBe("Review");
    expect(desc("---\ndescription: # note\n---\nB")).toBe("");
    expect(desc("---\ndescription: C#  is fine\n---\nB")).toBe("C# is fine");
  });

  it("reads double-quoted values with escapes", () => {
    expect(desc('---\ndescription: "Say \\"hi\\" \\\\ there\\nnow"\n---\nB')).toBe(
      'Say "hi" \\ there now',
    );
    expect(desc('---\ndescription: "caf\\u00e9"\n---\nB')).toBe("café");
  });

  it("reads single-quoted values", () => {
    expect(desc("---\ndescription: 'It''s here'\n---\nB")).toBe("It's here");
  });

  it("keeps # inside quotes and drops a comment after them", () => {
    expect(desc('---\ndescription: "a # b" # comment\n---\nB')).toBe("a # b");
    expect(desc("---\ndescription: 'a # b' # comment\n---\nB")).toBe("a # b");
  });

  it("reads > and | blocks with indicators and comments", () => {
    const block = (indicator: string) =>
      desc(`---\nname: x\ndescription: ${indicator}\n  First line\n  second line.\n\n  Third.\nmodel: y\n---\nB`);
    for (const indicator of [">", "|", ">-", "|+", ">2", "|-  # folded"]) {
      expect(block(indicator)).toBe("First line second line. Third.");
    }
  });

  it("collapses whitespace in plain values", () => {
    expect(desc("---\ndescription:    lots   of\tspace   \n---\nB")).toBe("lots of space");
  });

  it("reads plain continuation lines", () => {
    expect(desc("---\ndescription:\n  on the next line\nmodel: x\n---\nB")).toBe("on the next line");
  });

  it("uses the last of duplicate keys, with a warning", () => {
    const parsed = parse("---\ndescription: one\ndescription: two\n---\nB");
    expect(parsed.description).toBe("two");
    expect(parsed.warnings).toHaveLength(1);
  });

  it("ignores indented description keys", () => {
    expect(desc("---\nmeta:\n  description: nested\n---\nB")).toBe("");
  });

  it("ignores other keys", () => {
    expect(desc("---\nagent: build\nmodel: x/y\ndescription: d\nsubtask: true\n---\nB")).toBe("d");
  });
});

describe("writeCommandFile", () => {
  const roundTrip = (description: string) =>
    parse(writeCommandFile(null, description, "Body")).description;

  it("writes a new file with a JSON-quoted description", () => {
    expect(writeCommandFile(null, "Review it", "Body")).toBe('---\ndescription: "Review it"\n---\nBody\n');
  });

  it("round-trips : # quotes and backslashes", () => {
    for (const value of ['a: b', "x # y", 'say "hi"', "it's", "back\\slash", "#start"]) {
      expect(roundTrip(value)).toBe(value);
    }
  });

  it("writes no header for an empty description", () => {
    expect(writeCommandFile(null, "", "Body")).toBe("Body\n");
    expect(writeCommandFile(null, "   ", "Body")).toBe("Body\n");
  });

  it("writes an empty header when the template starts with ---", () => {
    const out = writeCommandFile(null, "", "---\nRule above");
    expect(out).toBe("---\n---\n---\nRule above\n");
    expect(parse(out).body).toBe("---\nRule above");
  });

  it("replaces a block value and keeps other lines", () => {
    const original = "---\nname: x\ndescription: >\n  old\n  text\n# keep me\nmodel: a/b\n---\nOld body\n";
    expect(writeCommandFile(original, "new", "New body")).toBe(
      '---\nname: x\ndescription: "new"\n# keep me\nmodel: a/b\n---\nNew body\n',
    );
  });

  it("removes every duplicate and writes one entry where the first was", () => {
    const original = "---\na: 1\ndescription: one\nb: 2\ndescription: two\n---\nB";
    expect(writeCommandFile(original, "three", "B")).toBe('---\na: 1\ndescription: "three"\nb: 2\n---\nB\n');
  });

  it("removes every entry for an empty description, keeping other lines", () => {
    const original = "---\nagent: x\ndescription: one\n---\nB";
    expect(writeCommandFile(original, "", "B")).toBe("---\nagent: x\n---\nB\n");
  });

  it("drops a header that only held the description", () => {
    expect(writeCommandFile("---\ndescription: one\n---\nB", "", "B")).toBe("B\n");
  });

  it("adds the description to a header that had none, at the top", () => {
    expect(writeCommandFile("---\nmodel: x\n---\nB", "d", "B")).toBe('---\ndescription: "d"\nmodel: x\n---\nB\n');
  });

  it("adds a header to a file without one", () => {
    expect(writeCommandFile("Old\n", "d", "New")).toBe('---\ndescription: "d"\n---\nNew\n');
  });

  it("keeps CRLF line endings and drops a BOM", () => {
    expect(writeCommandFile("\uFEFF---\r\nmodel: x\r\n---\r\nOld\r\n", "d", "Line 1\nLine 2")).toBe(
      '---\r\ndescription: "d"\r\nmodel: x\r\n---\r\nLine 1\r\nLine 2\r\n',
    );
  });

  it("treats an unclosed header as body when rewriting", () => {
    expect(writeCommandFile("---\nmodel: x\nBody", "d", "Body")).toBe('---\ndescription: "d"\n---\nBody\n');
  });
});
