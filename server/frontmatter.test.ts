import { describe, expect, it } from "vitest";
import { PRESET_ID } from "../shared/commands";
import { parseCommandFile, writeCommandFile } from "./frontmatter";

const parse = parseCommandFile;
const desc = (text: string) => parse(text).description;

describe("parseCommandFile: header detection", () => {
  it("reads a file with no header as all template", () => {
    expect(parse("Review this.\n")).toEqual({
      description: "",
      descriptionEditable: true,
      argumentHintEditable: true,
      presetEditable: true,
      body: "Review this.",
      warnings: [],
    });
  });

  it("strips a BOM and accepts CRLF", () => {
    const parsed = parse("\uFEFF---\r\ndescription: Hi\r\n---\r\nLine 1\r\nLine 2\r\n");
    expect(parsed).toEqual({
      description: "Hi",
      descriptionEditable: true,
      argumentHintEditable: true,
      presetEditable: true,
      body: "Line 1\nLine 2",
      warnings: [],
    });
  });

  it("accepts empty and comment-only headers", () => {
    expect(parse("---\n---\nBody")).toEqual({
      description: "",
      descriptionEditable: true,
      argumentHintEditable: true,
      presetEditable: true,
      body: "Body",
      warnings: [],
    });
    expect(parse("---\n# just a note\n---\nBody")).toEqual({
      description: "",
      descriptionEditable: true,
      argumentHintEditable: true,
      presetEditable: true,
      body: "Body",
      warnings: [],
    });
  });

  it("treats an unclosed header as template, with a warning", () => {
    const parsed = parse("---\ndescription: x\nBody");
    expect(parsed.description).toBe("");
    expect(parsed.descriptionEditable).toBe(true);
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
    expect(desc('---\ndescription: "re\\\n  view"\n---\nB')).toBe("review");
  });

  it("reads single-quoted values", () => {
    expect(desc("---\ndescription: 'It''s here'\n---\nB")).toBe("It's here");
  });

  it("keeps # inside quotes and drops a comment after them", () => {
    expect(desc('---\ndescription: "a # b" # comment\n---\nB')).toBe("a # b");
    expect(desc("---\ndescription: 'a # b' # comment\n---\nB")).toBe("a # b");
  });

  it("keeps the first-line fallback for an unclosed quote", () => {
    expect(desc('---\ndescription: "First # note\n  second\nmodel: x\n---\nB')).toBe('"First');
  });

  it("reads > and | blocks with indicators and comments", () => {
    const block = (indicator: string) =>
      desc(
        `---\nname: x\ndescription: ${indicator}\n  First line\n  second line.\n\n  Third.\nmodel: y\n---\nB`,
      );
    for (const indicator of [">", "|", ">-", "|+", ">2", "|-  # folded"]) {
      expect(block(indicator)).toBe("First line second line. Third.");
    }
  });

  it("collapses whitespace in plain values", () => {
    expect(desc("---\ndescription:    lots   of\tspace   \n---\nB")).toBe("lots of space");
  });

  it("reads a next-line value without offering to rewrite it", () => {
    const original = "---\ndescription: # key note\n  # keep me\n\n  Old value\nmodel: x\n---\nB\n";
    expect(parse(original)).toMatchObject({ description: "Old value", descriptionEditable: false });
    expect(writeCommandFile(original, { description: "Old value", template: "B" })).toBe(original);
    expect(() => writeCommandFile(original, { description: "New", template: "B" })).toThrow(
      "Edit the description in the Markdown file",
    );
  });

  it.each([
    ["  on the next line", "on the next line"],
    ['  "a # \\"b\\""', 'a # "b"'],
    ["  # note\n  'it''s # fine'", "it's # fine"],
    ["  >\n    folded text", "folded text"],
    ["  # note\n  |2\n  literal text\n  # part of the value", "literal text # part of the value"],
  ])("reads a next-line scalar (%s) using its style", (scalar, description) => {
    expect(desc(`---\ndescription:\n${scalar}\nmodel: x\n---\nB`)).toBe(description);
  });

  it("excludes comments from plain continuations and refuses to rewrite them", () => {
    const header = "description: Review\n  the diff # inline\n\n  # keep me\nmodel: x";
    const original = `---\n${header}\n---\nB`;
    expect(parse(original)).toMatchObject({
      description: "Review the diff",
      descriptionEditable: false,
    });
    expect(() => writeCommandFile(original, { description: "New", template: "B" })).toThrow(
      "Edit the description in the Markdown file",
    );
  });

  it("uses the last of duplicate keys, with a warning", () => {
    const parsed = parse("---\ndescription: one\ndescription: two\n---\nB");
    expect(parsed.description).toBe("two");
    expect(parsed.descriptionEditable).toBe(false);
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
    parse(writeCommandFile(null, { description: description, template: "Body" })).description;

  it("writes a new file with a JSON-quoted description", () => {
    expect(writeCommandFile(null, { description: "Review it", template: "Body" })).toBe(
      '---\ndescription: "Review it"\n---\nBody\n',
    );
  });

  it("starts the body on its own line after a closing fence with no newline", () => {
    expect(writeCommandFile("---\nmodel: x\n---", { description: "", template: "New" })).toBe(
      "---\nmodel: x\n---\nNew\n",
    );
    expect(writeCommandFile("---\r\nmodel: x\r\n---", { description: "", template: "New" })).toBe(
      "---\r\nmodel: x\r\n---\r\nNew\r\n",
    );
  });

  it("round-trips : # quotes and backslashes", () => {
    for (const value of ["a: b", "x # y", 'say "hi"', "it's", "back\\slash", "#start"]) {
      expect(roundTrip(value)).toBe(value);
    }
  });

  it("writes no header for an empty description", () => {
    expect(writeCommandFile(null, { description: "", template: "Body" })).toBe("Body\n");
    expect(writeCommandFile(null, { description: "   ", template: "Body" })).toBe("Body\n");
  });

  it("writes an empty header when the template starts with ---", () => {
    const out = writeCommandFile(null, { description: "", template: "---\nRule above" });
    expect(out).toBe("---\n---\n---\nRule above\n");
    expect(parse(out).body).toBe("---\nRule above");
  });

  it("refuses to rewrite a block value", () => {
    const original =
      "---\nname: x\ndescription: >\n  old\n  # text\n # keep me\nmodel: a/b\n---\nOld body\n";
    expect(parse(original)).toMatchObject({
      description: "old # text",
      descriptionEditable: false,
    });
    expect(() => writeCommandFile(original, { description: "new", template: "New body" })).toThrow(
      "Edit the description in the Markdown file",
    );
  });

  it.each([
    ["'It''s\n  # part of the\n  value' # inline", "It's # part of the value"],
    ['"Say \\"hi\\"\n  # part of the\n  value" # inline', 'Say "hi" # part of the value'],
  ])(
    "keeps multiline %s on a body edit and refuses a description rewrite",
    (scalar, description) => {
      const suffix = "\n\n  # independent comment\nmodel: x\n---\n";
      const header = `---\ndescription :  ${scalar}${suffix}`;
      const original = header + "Old body\n";
      expect(parse(original)).toMatchObject({ description, descriptionEditable: false });
      expect(writeCommandFile(original, { description: description, template: "New body" })).toBe(
        header + "New body\n",
      );
      expect(() =>
        writeCommandFile(original, { description: "New", template: "New body" }),
      ).toThrow("Edit the description in the Markdown file");
    },
  );

  it("keeps an empty header on a body-only edit", () => {
    expect(writeCommandFile("---\n---\nOld\n", { description: "", template: "New" })).toBe(
      "---\n---\nNew\n",
    );
  });

  it("refuses to rewrite duplicate descriptions", () => {
    const original = "---\na: 1\ndescription: one\nb: 2\ndescription: two\n---\nB";
    expect(() => writeCommandFile(original, { description: "three", template: "B" })).toThrow(
      "Edit the description in the Markdown file",
    );
  });

  it.each([
    "model: |-\n  anthropic/claude-sonnet\ndescription:\n  # Shown in autocomplete\n  Review the diff",
    'model: x\n"description": Old',
    "description: &summary Old\nmodel: *summary",
  ])(
    "keeps ambiguous headers on a body-only save, and refuses description rewrites (%s)",
    (header) => {
      const original = `---\n${header}\n---\nB\n`;
      const { description, descriptionEditable } = parse(original);
      expect(descriptionEditable).toBe(false);
      expect(writeCommandFile(original, { description: description, template: "New body" })).toBe(
        `---\n${header}\n---\nNew body\n`,
      );
      expect(() =>
        writeCommandFile(original, { description: "New description", template: "B" }),
      ).toThrow("Edit the description in the Markdown file");
      if (description)
        expect(() => writeCommandFile(original, { description: "", template: "B" })).toThrow(
          "Edit the description in the Markdown file",
        );
    },
  );

  it("removes an inline entry for an empty description, keeping other lines", () => {
    const original = "---\nagent: x\ndescription: one\n---\nB";
    expect(writeCommandFile(original, { description: "", template: "B" })).toBe(
      "---\nagent: x\n---\nB\n",
    );
  });

  it("drops a header that only held the description", () => {
    expect(
      writeCommandFile("---\ndescription: one\n---\nB", { description: "", template: "B" }),
    ).toBe("B\n");
  });

  it("adds the description to a header that had none, at the top", () => {
    expect(writeCommandFile("---\nmodel: x\n---\nB", { description: "d", template: "B" })).toBe(
      '---\ndescription: "d"\nmodel: x\n---\nB\n',
    );
  });

  it("adds a header to a file without one", () => {
    expect(writeCommandFile("Old\n", { description: "d", template: "New" })).toBe(
      '---\ndescription: "d"\n---\nNew\n',
    );
  });

  it("keeps the BOM and the original header line endings", () => {
    expect(
      writeCommandFile("\uFEFF---\r\nmodel: x\r\n---\r\nOld\r\n", {
        description: "d",
        template: "Line 1\nLine 2",
      }),
    ).toBe('\uFEFF---\r\ndescription: "d"\r\nmodel: x\r\n---\r\nLine 1\r\nLine 2\r\n');
    const header = "\uFEFF---\r\nmodel: x\ndescription: Read it\r\n---\n";
    expect(writeCommandFile(header + "Old", { description: "Read it", template: "New" })).toBe(
      header + "New\r\n",
    );
  });

  it.each([
    ["model: x\ndescription: Old # note\nsubtask: true\n", "# note\n"],
    // Clearing leaves a column-0 `#` that ends the preceding block scalar. Without it, `|-`
    // would read the indented comment as scalar text and `|+` would keep the blank line.
    [
      "model: |-\n  anthropic/claude-sonnet\ndescription: Old\n  # Standalone comment\nsubtask: true\n",
      "#\n",
    ],
    ["model: |+\n  anthropic/claude-sonnet\ndescription: Old\n\nsubtask: true\n", "#\n"],
    ["meta:\n  description: Nested\ndescription: Old\n", ""],
  ])(
    "preserves the header when replacing or clearing an inline description (%s)",
    (header, clearedLine) => {
      const original = `---\n${header}---\nB\n`;
      expect(parse(original).descriptionEditable).toBe(true);
      const edited = header.replace("description: Old", 'description: "New # literal"');
      const cleared = header.replace(/^description: Old.*\n/m, clearedLine);
      expect(
        writeCommandFile(original, { description: "New # literal", template: "New body" }),
      ).toBe(`---\n${edited}---\nNew body\n`);
      expect(writeCommandFile(original, { description: "", template: "New body" })).toBe(
        `---\n${cleared}---\nNew body\n`,
      );
    },
  );

  it("treats an unclosed header as body when rewriting", () => {
    expect(writeCommandFile("---\nmodel: x\nBody", { description: "d", template: "Body" })).toBe(
      '---\ndescription: "d"\n---\nBody\n',
    );
  });
});

describe("parseCommandFile: presets", () => {
  const preset = (header: string) => parse(`---\n${header}\n---\nB`).preset;

  it("has no preset without paseo-* keys, and ignores OpenCode's model, agent, and variant", () => {
    const parsed = parse("---\nmodel: anthropic/x\nagent: build\nvariant: high\n---\nB");
    expect(parsed.preset).toBeUndefined();
    expect(parsed.presetEditable).toBe(true);
  });

  it.each([
    ["paseo-provider: mock", { provider: "mock" }],
    [
      "paseo-provider: mock\npaseo-mode: approval-test",
      { provider: "mock", mode: "approval-test" },
    ],
    [
      "paseo-provider: mock\npaseo-model: ten-second-stream",
      { provider: "mock", model: "ten-second-stream" },
    ],
    [
      "paseo-thinking: high # level\npaseo-mode: approval-test\npaseo-model: ten-second-stream\npaseo-provider: mock",
      { provider: "mock", model: "ten-second-stream", mode: "approval-test", thinking: "high" },
    ],
    [
      `paseo-provider: 'mock'\npaseo-model: "openai/gpt-5.4[1m]"`,
      { provider: "mock", model: "openai/gpt-5.4[1m]" },
    ],
    ["paseo-provider :  mock#x # note", { provider: "mock#x" }],
    [`paseo-provider: "1e3"\npaseo-model: 'mock:'`, { provider: "1e3", model: "mock:" }],
    [
      `paseo-provider: mock\n"paseo-mode": "pl\\u0061n"\n'paseo-model': ten-second-stream`,
      { provider: "mock", mode: "plan", model: "ten-second-stream" },
    ],
  ])("reads %j", (header, values) => {
    expect(preset(header)).toEqual({ values, errors: [] });
  });

  it("keeps values case-sensitive and only matches lowercase keys", () => {
    expect(preset("paseo-provider: Mock\nPaseo-Model: x")).toEqual({
      values: { provider: "Mock" },
      errors: [],
    });
    expect(preset("PASEO-PROVIDER: mock")).toBeUndefined();
  });

  it("ignores indented keys", () => {
    expect(preset("meta:\n  paseo-provider: mock")).toBeUndefined();
  });

  it.each([
    ["paseo-provider: mock\npaseo-provider: other", "paseo-provider appears more than once"],
    ['paseo-provider: mock\n"paseo-provider": other', "paseo-provider appears more than once"],
    ["paseo-provider:", "paseo-provider is empty"],
    ["paseo-provider: # note", "paseo-provider is empty"],
    ["paseo-provider: ''", "paseo-provider is empty"],
    ["paseo-provider: two words", "can't contain spaces"],
    ['paseo-provider: "tab\\there"', "can't contain spaces"],
    ['paseo-provider: "bell\\u0007"', "can't contain spaces"],
    // trim() would drop these; YAML keeps them in the value.
    ["paseo-provider: plan\u00a0", "can't contain spaces"],
    ["paseo-provider: plan\u2028", "can't contain spaces"],
    ["paseo-provider: \u00a0plan", "can't contain spaces"],
    ["paseo-provider: plan\u00a0# note", "can't contain spaces"],
    ["paseo-provider: 'plan'\u00a0", "must be a single ID"],
    ['paseo-provider: "\\mock"', "must use JSON escapes in double quotes"],
    ["paseo-provider: 'mock' extra", "must be a single ID"],
    ["paseo-provider: 'mock", "has no closing quote"],
    ["paseo-provider: [mock]", "must be a plain ID"],
    ["paseo-provider: {a: b}", "must be a plain ID"],
    ["paseo-provider: &anchor mock", "must be a plain ID"],
    ["paseo-provider: !tag mock", "must be a plain ID"],
    ["paseo-provider: |\n  mock", "must be a value on one line"],
    ["paseo-provider: >-\n  mock", "must be a value on one line"],
    ["paseo-provider:\n  mock", "must be a value on one line"],
    ["paseo-provider:\n  id: mock", "must be a value on one line"],
    ["paseo-provider: mock\n  continued", "must be a value on one line"],
    ["paseo-provider: 'mock\n  continued'", "must be a value on one line"],
    ["paseo-provider: - mock", "must be a plain ID"],
    ["paseo-provider: null", 'quote it ("null")'],
    ["paseo-provider: 1e3 # note", 'quote it ("1e3")'],
    ["paseo-provider: .inf", 'quote it (".inf")'],
    ["paseo-provider: mock:", 'quote it ("mock:")'],
    ["paseo-provider:mock", "needs a space after the colon"],
  ])("rejects %j", (header, message) => {
    const result = preset(header)!;
    expect(result.errors).toEqual([
      { field: "provider", message: expect.stringContaining(message) },
    ]);
    expect(result.values.provider).toBeUndefined();
  });

  it("requires a provider and a model for thinking, keeping the values it could read", () => {
    expect(preset("paseo-model: x")).toEqual({
      values: { model: "x" },
      errors: [{ field: "provider", message: "paseo-provider is required for a preset" }],
    });
    expect(preset("paseo-provider: mock\npaseo-thinking: high")).toEqual({
      values: { provider: "mock", thinking: "high" },
      errors: [{ field: "thinking", message: expect.stringContaining("needs paseo-model") }],
    });
    // A present but unreadable model still counts for thinking.
    expect(preset("paseo-provider: mock\npaseo-model: a b\npaseo-thinking: high")!.errors).toEqual([
      { field: "model", message: expect.stringContaining("can't contain spaces") },
    ]);
  });

  it("allows editing simple single-line keys, even with value errors", () => {
    expect(parse("---\npaseo-provider: a b # note\n---\nB").presetEditable).toBe(true);
    expect(parse("---\npaseo-thinking: high\n---\nB").presetEditable).toBe(true);
  });

  it.each([
    "paseo-provider: mock\npaseo-provider: other",
    "paseo-provider: |\n  mock",
    "paseo-provider: 'mock\n  continued'",
    "paseo-provider: [mock]",
    "- item\npaseo-provider: mock",
    'paseo-provider: mock\n"quoted": key',
  ])("makes the whole preset read-only for %j", (header) => {
    expect(parse(`---\n${header}\n---\nB`).presetEditable).toBe(false);
  });

  it("keeps the description rules: last wins with a warning, independent of the preset", () => {
    const parsed = parse("---\ndescription: one\npaseo-provider: mock\ndescription: two\n---\nB");
    expect(parsed).toMatchObject({
      description: "two",
      descriptionEditable: false,
      presetEditable: true,
      preset: { values: { provider: "mock" }, errors: [] },
    });
    expect(parsed.warnings).toEqual([
      "More than one description in the header; the last one is used",
    ]);
  });
});

describe("writeCommandFile: presets", () => {
  const full = {
    provider: "mock",
    model: "ten-second-stream",
    mode: "approval-test",
    thinking: "high",
  };

  it("creates a header with the preset after the description", () => {
    expect(writeCommandFile(null, { description: "d", template: "B", preset: full })).toBe(
      '---\ndescription: "d"\npaseo-provider: mock\npaseo-model: ten-second-stream\npaseo-mode: approval-test\npaseo-thinking: high\n---\nB\n',
    );
    expect(
      writeCommandFile(null, { description: "", template: "B", preset: { provider: "mock" } }),
    ).toBe("---\npaseo-provider: mock\n---\nB\n");
    expect(
      writeCommandFile("Old\n", { description: "", template: "B", preset: { provider: "mock" } }),
    ).toBe("---\npaseo-provider: mock\n---\nB\n");
  });

  it("quotes values that aren't plain IDs and round-trips them", () => {
    const values = { provider: "off", model: "a:b[1m]", mode: "#x", thinking: "1.5" };
    const out = writeCommandFile(null, { description: "", template: "B", preset: values });
    expect(out).toContain('paseo-provider: "off"\npaseo-model: "a:b[1m]"\n');
    expect(parse(out).preset).toEqual({ values, errors: [] });
    expect(
      writeCommandFile(null, {
        description: "",
        template: "B",
        preset: { provider: "openai/gpt-5.4" },
      }),
    ).toContain("paseo-provider: openai/gpt-5.4\n");
  });

  it("leaves every preset byte alone when preset is undefined", () => {
    const header = "---\npaseo-provider:   'mock' # pinned\npaseo-thinking: high\n---\n";
    expect(writeCommandFile(header + "Old", { description: "", template: "New" })).toBe(
      header + "New\n",
    );
  });

  it("leaves an unchanged preset alone, even when it isn't editable", () => {
    const header = "---\npaseo-provider: mock\n- item\n---\n";
    expect(
      writeCommandFile(header + "Old", {
        description: "",
        template: "New",
        preset: { provider: "mock" },
      }),
    ).toBe(header + "New\n");
    expect(
      writeCommandFile("---\nmodel: x\n---\nOld", {
        description: "",
        template: "New",
        preset: null,
      }),
    ).toBe("---\nmodel: x\n---\nNew\n");
  });

  it("replaces lines in place, keeps comments, appends new keys after the description, and removes omitted ones", () => {
    const original =
      "---\nmodel: anthropic/x # opencode\ndescription: d\nagent: build\npaseo-model: old # why\npaseo-provider: mock\npaseo-mode: load-test # keep\n---\nB";
    expect(
      writeCommandFile(original, {
        description: "d",
        template: "B",
        preset: {
          provider: "mock",
          model: "ten-second-stream",
          thinking: "high",
        },
      }),
    ).toBe(
      "---\nmodel: anthropic/x # opencode\ndescription: d\npaseo-thinking: high\nagent: build\npaseo-model: ten-second-stream # why\npaseo-provider: mock\n# keep\n---\nB\n",
    );
  });

  it("inserts a preset where a description cleared in the same save was", () => {
    expect(
      writeCommandFile("---\ndescription: d\n---\nB", {
        description: "",
        template: "B",
        preset: { provider: "mock" },
      }),
    ).toBe("---\npaseo-provider: mock\n---\nB\n");
    expect(
      writeCommandFile("---\ndescription: d\nagent: build\n---\nB", {
        description: "",
        template: "B",
        preset: { provider: "mock" },
      }),
    ).toBe("---\npaseo-provider: mock\nagent: build\n---\nB\n");
  });

  it("appends at the end of a header without a description", () => {
    expect(
      writeCommandFile("---\nagent: build\n---\nB", {
        description: "",
        template: "B",
        preset: { provider: "mock" },
      }),
    ).toBe("---\nagent: build\npaseo-provider: mock\n---\nB\n");
  });

  it.each([
    ["|+", "agent: build\n"],
    [">+", "# Next key\nagent: build\n"],
    ["|2+", ""],
  ])("appends a preset at the header's end after a %s description", (style, remainingHeader) => {
    const header = `---\ndescription: ${style}\n  hi\n\n${remainingHeader}`;
    expect(
      writeCommandFile(`${header}---\nB\n`, {
        description: "hi",
        template: "B",
        preset: { provider: "mock" },
      }),
    ).toBe(`${header}paseo-provider: mock\n---\nB\n`);
  });

  it.each([
    ["an anchor", "&summary |"],
    ["a tag", "!!str |"],
    ["an anchor and a tag", "!!str &summary |-"],
    ["an anchored folded", "&s >"],
  ])("keeps %s block description whole when adding a preset", (_, style) => {
    const header = `---\ndescription: ${style}\n  Review\n  # Notes\n  Last\nagent: build\n`;
    const original = `${header}---\nB\n`;
    expect(parse(original).description).toBe("Review # Notes Last");
    expect(parse(original).descriptionEditable).toBe(false);
    expect(
      writeCommandFile(original, {
        description: "Review # Notes Last",
        template: "B",
        preset: { provider: "mock" },
      }),
    ).toBe(`${header}paseo-provider: mock\n---\nB\n`);
  });

  it.each([
    ["U+2028", "\u2028"],
    ["U+2029", "\u2029"],
  ])("reads a preset key with %s in its comment and keeps one key on save", (_, separator) => {
    const original = `---\npaseo-provider: claude # a${separator}b\n---\nB\n`;
    expect(parse(original).preset).toEqual({ values: { provider: "claude" }, errors: [] });
    expect(
      writeCommandFile(original, { description: "", template: "B", preset: { provider: "mock" } }),
    ).toBe(`---\npaseo-provider: mock # a${separator}b\n---\nB\n`);
  });

  it.each([
    ["U+2028", "\u2028"],
    ["U+2029", "\u2029"],
  ])("rejects a preset value containing %s", (_, separator) => {
    for (const value of [`a${separator}b`, `"a${separator}b"`]) {
      expect(parse(`---\npaseo-provider: ${value}\n---\nB`).preset?.errors).toEqual([
        { field: "provider", message: "paseo-provider can't contain spaces or control characters" },
      ]);
    }
  });

  it("adds a new description at the top with the preset after it", () => {
    expect(
      writeCommandFile("---\nagent: build\n---\nB", {
        description: "d",
        template: "B",
        preset: { provider: "mock" },
      }),
    ).toBe('---\ndescription: "d"\npaseo-provider: mock\nagent: build\n---\nB\n');
  });

  it("removes every key for null, dropping a header that held only the preset", () => {
    expect(
      writeCommandFile("---\npaseo-provider: mock\npaseo-model: x\n---\nB", {
        description: "",
        template: "B",
        preset: null,
      }),
    ).toBe("B\n");
    expect(
      writeCommandFile("---\ndescription: d\npaseo-provider: mock # c\n---\nB", {
        description: "d",
        template: "B",
        preset: null,
      }),
    ).toBe("---\ndescription: d\n# c\n---\nB\n");
  });

  it("keeps a separator when removing a key after a block scalar", () => {
    const original = "---\nmodel: |-\n  x\npaseo-provider: mock\n  # comment\n---\nB";
    expect(writeCommandFile(original, { description: "", template: "B", preset: null })).toBe(
      "---\nmodel: |-\n  x\n#\n  # comment\n---\nB\n",
    );
  });

  it("keeps the BOM and line endings, and edits the description and preset together", () => {
    const original = "\uFEFF---\r\ndescription: old\r\npaseo-provider: a\r\n---\r\nOld\r\n";
    expect(
      writeCommandFile(original, {
        description: "new",
        template: "Line 1\nLine 2",
        preset: { provider: "b", mode: "m" },
      }),
    ).toBe(
      '\uFEFF---\r\ndescription: "new"\r\npaseo-mode: m\r\npaseo-provider: b\r\n---\r\nLine 1\r\nLine 2\r\n',
    );
  });

  it("repairs an editable preset with errors", () => {
    const original = "---\npaseo-provider: a b\npaseo-thinking: high\n---\nB";
    expect(
      writeCommandFile(original, { description: "", template: "B", preset: { provider: "mock" } }),
    ).toBe("---\npaseo-provider: mock\n---\nB\n");
  });

  it.each([
    "paseo-provider: mock\npaseo-provider: other",
    "paseo-provider: |\n  mock",
    "- item\npaseo-provider: mock",
  ])("refuses to change a preset that isn't editable (%j)", (header) => {
    const original = `---\n${header}\n---\nB`;
    expect(() =>
      writeCommandFile(original, { description: "", template: "B", preset: { provider: "x" } }),
    ).toThrow("Edit the preset in the Markdown file");
    expect(() =>
      writeCommandFile(original, { description: "", template: "B", preset: null }),
    ).toThrow("Edit the preset in the Markdown file");
  });
});

describe("PRESET_ID", () => {
  it("accepts nonempty IDs without whitespace or control characters", () => {
    expect("claude").toMatch(PRESET_ID);
    expect("openai/gpt-5.4").toMatch(PRESET_ID);
    expect("café").toMatch(PRESET_ID);
    expect("model-🚀").toMatch(PRESET_ID);
  });

  it("rejects empty values, whitespace, and Unicode Cc control characters", () => {
    expect("").not.toMatch(PRESET_ID);
    expect("a b").not.toMatch(PRESET_ID);
    expect("a\tb").not.toMatch(PRESET_ID);
    expect("a\u00a0b").not.toMatch(PRESET_ID);
    expect("a\u2028b").not.toMatch(PRESET_ID);
    expect("a\u0000b").not.toMatch(PRESET_ID);
    expect("a\u001fb").not.toMatch(PRESET_ID);
    expect("a\u007fb").not.toMatch(PRESET_ID);
    expect("a\u0080b").not.toMatch(PRESET_ID);
    expect("a\u009fb").not.toMatch(PRESET_ID);
  });
});

describe("argument-hint", () => {
  const hint = (header: string) => parse(`---\n${header}\n---\nB\n`);
  const write = (header: string, argumentHint: string | undefined, template = "B") =>
    writeCommandFile(`---\n${header}\n---\nB\n`, { description: "", template, argumentHint });

  it("reads quoted and plain values as literal text", () => {
    expect(hint('argument-hint: "[file] [focus]"')).toMatchObject({
      argumentHint: "[file] [focus]",
      argumentHintEditable: true,
      warnings: [],
    });
    expect(hint("argument-hint: '[file]'").argumentHint).toBe("[file]");
    expect(hint("argument-hint: a  file   name # note").argumentHint).toBe("a file name");
  });

  it("omits an empty hint", () => {
    for (const header of ["argument-hint:", 'argument-hint: ""', "argument-hint: # none"]) {
      const parsed = hint(header);
      expect(parsed).not.toHaveProperty("argumentHint");
      expect(parsed.argumentHintEditable).toBe(true);
    }
  });

  it.each(["[file]", "[file] [focus]", "[a, b]", "[file] [focus] # note"])(
    "keeps unquoted brackets literal, editable, with a warning (%s)",
    (value) => {
      const parsed = hint(`argument-hint: ${value}`);
      expect(parsed.argumentHint).toBe(value.replace(/ # note$/, ""));
      expect(parsed.argumentHintEditable).toBe(true);
      expect(parsed.warnings).toEqual([
        "Quote the argument-hint so other tools (like OpenCode) can read this file",
      ]);
    },
  );

  it.each([
    "[file",
    "[a] ]b[",
    "[a # b]",
    "[&file src]",
    "[a, *file]",
    "{a: b}",
    "&anchor x",
    "!tag x",
    "*alias",
    "|\n  [file]",
    ">\n  [file]",
    "[file,\n  focus]",
    '"[file]\n  [focus]"',
  ])("can't edit an unbalanced, indicator, or multi-line value (%s)", (value) => {
    const header = `argument-hint: ${value}`;
    expect(hint(header).argumentHintEditable).toBe(false);
    expect(() => write(header, "[other]")).toThrow(
      "This argument hint can't be safely changed in Paseo. Edit the argument-hint in the Markdown file.",
    );
  });

  it("shows a block scalar's collapsed text", () => {
    expect(hint("argument-hint: |\n  [file]\n  [focus]").argumentHint).toBe("[file] [focus]");
  });

  it("uses the last of several hints, with a warning", () => {
    const parsed = hint('argument-hint: "[a]"\nargument-hint: "[b]"');
    expect(parsed.argumentHint).toBe("[b]");
    expect(parsed.argumentHintEditable).toBe(false);
    expect(parsed.warnings).toEqual([
      "More than one argument-hint in the header; the last one is used. Other tools may skip this file.",
    ]);
    // An unchanged value doesn't touch the header.
    expect(write('argument-hint: "[a]"\nargument-hint: "[b]"', "[b]", "C")).toBe(
      '---\nargument-hint: "[a]"\nargument-hint: "[b]"\n---\nC\n',
    );
  });

  it("doesn't read aliases or nested keys", () => {
    for (const header of [
      "argument_hint: x",
      "argumentHint: x",
      "meta:\n  argument-hint: x",
      '"argument-hint": x',
    ])
      expect(hint(header)).not.toHaveProperty("argumentHint");
  });

  it("keeps the line as written when the hint is omitted", () => {
    expect(write("argument-hint: [file] # c", undefined, "C")).toBe(
      "---\nargument-hint: [file] # c\n---\nC\n",
    );
    expect(write("argument-hint: |\n  x", undefined, "C")).toBe(
      "---\nargument-hint: |\n  x\n---\nC\n",
    );
  });

  it("writes JSON-quoted, keeping a trailing comment", () => {
    expect(write("model: x\nargument-hint: old # c", "[file]  [focus]")).toBe(
      '---\nmodel: x\nargument-hint: "[file] [focus]" # c\n---\nB\n',
    );
    expect(write("argument-hint: 'old'", 'say "hi"')).toBe(
      '---\nargument-hint: "say \\"hi\\""\n---\nB\n',
    );
  });

  it("requotes an unchanged unquoted bracket hint on save", () => {
    const original = "---\nargument-hint: [file] [focus] # c\n---\nB\n";
    const out = writeCommandFile(original, {
      description: "",
      template: "C",
      argumentHint: "[file] [focus]",
    });
    expect(out).toBe('---\nargument-hint: "[file] [focus]" # c\n---\nC\n');
    expect(parse(out).warnings).toEqual([]);
    // Quoted and plain hints are left as written.
    expect(write("argument-hint: file", "file", "C")).toBe("---\nargument-hint: file\n---\nC\n");
  });

  it("doesn't requote a hint it can't edit", () => {
    const header = "argument-hint: [file\nargument-hint: [file]";
    expect(write(header, "[file]", "C")).toBe(`---\n${header}\n---\nC\n`);
    // Quoting would drop the anchor that `example` still refers to.
    const anchored = "argument-hint: [&file src]\nexample: *file";
    expect(write(anchored, "[&file src]", "C")).toBe(`---\n${anchored}\n---\nC\n`);
  });

  it("removes the line for an empty hint", () => {
    expect(write("model: x\nargument-hint: [file]", "  ")).toBe("---\nmodel: x\n---\nB\n");
    expect(write("argument-hint: [file]", "")).toBe("B\n");
  });

  it("inserts a new hint after the description, or at the header's end", () => {
    expect(
      writeCommandFile("---\ndescription: d\nmodel: x\n---\nB\n", {
        description: "d",
        template: "B",
        argumentHint: "[file]",
      }),
    ).toBe('---\ndescription: d\nargument-hint: "[file]"\nmodel: x\n---\nB\n');
    expect(write("model: x", "[file]")).toBe('---\nmodel: x\nargument-hint: "[file]"\n---\nB\n');
    expect(
      writeCommandFile(null, { description: "d", template: "B", argumentHint: "[file]" }),
    ).toBe('---\ndescription: "d"\nargument-hint: "[file]"\n---\nB\n');
    expect(writeCommandFile(null, { description: "", template: "B", argumentHint: "" })).toBe(
      "B\n",
    );
  });

  it("keeps the BOM and CRLF", () => {
    expect(
      writeCommandFile("\uFEFF---\r\nargument-hint: [a]\r\n---\r\nB\r\n", {
        description: "",
        template: "B",
        argumentHint: "[b]",
      }),
    ).toBe('\uFEFF---\r\nargument-hint: "[b]"\r\n---\r\nB\r\n');
  });

  it("can't edit a hint in a header it can't map", () => {
    const parsed = hint("- item\nargument-hint: x");
    expect(parsed.argumentHintEditable).toBe(false);
  });
});
