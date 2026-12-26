import { describe, expect, it } from "vitest";
import { PRESET_ID, validPreset } from "../shared/commands";
import { parseCommandFile, setPinnedInFile, writeCommandFile } from "./frontmatter";

const parse = parseCommandFile;
const desc = (text: string) => parse(text).description;
const HINT_WARNING = "Quote the argument-hint so other tools (like OpenCode) can read this file";
const MALFORMED_WARNING =
  "Header isn't valid YAML. Edit the Markdown file to change its metadata or preset.";

describe("parseCommandFile: header detection", () => {
  it("reads a file with no header as all template", () => {
    expect(parse("Review this.\n")).toEqual({
      description: "",
      descriptionEditable: true,
      argumentHintEditable: true,
      presetEditable: true,
      pinned: false,
      pinnedEditable: true,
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
      pinned: false,
      pinnedEditable: true,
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
      pinned: false,
      pinnedEditable: true,
      body: "Body",
      warnings: [],
    });
    expect(parse("---\n# just a note\n---\nBody")).toEqual({
      description: "",
      descriptionEditable: true,
      argumentHintEditable: true,
      presetEditable: true,
      pinned: false,
      pinnedEditable: true,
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
  it("reads nothing from a plain value with colons, which isn't valid YAML", () => {
    expect(expectLockedHeader("description: Review: the diff, now")).toMatchObject({
      description: "",
      warnings: [MALFORMED_WARNING],
    });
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

  it("reads nothing from an unclosed quote", () => {
    expect(expectLockedHeader('description: "First # note\n  second\nmodel: x')).toMatchObject({
      description: "",
      warnings: [MALFORMED_WARNING],
    });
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

  it.each([
    ["\n", "\r\n"],
    ["\r\n", "\n"],
  ])("uses the adjacent header ending after a %j fence", (fence, eol) => {
    const original = `---${fence}description: x${eol}---${eol}B${eol}`;
    const saved = writeCommandFile(original, {
      description: "N",
      template: "B",
      preset: { provider: "mock" },
    });
    expect(saved).toContain(`description: "N"${eol}paseo-provider: mock${eol}---`);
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
    ["paseo-provider: [mock]", "must be a plain ID"],
    ["paseo-provider: {a: b}", "must be a plain ID"],
    ["paseo-provider: &anchor mock", "must be a plain ID"],
    ["paseo-provider: !tag mock", "must be a plain ID"],
    ["paseo-provider: &anchor", "must be a plain ID"],
    ["paseo-provider: !tag", "must be a plain ID"],
    ["paseo-provider: *alias", "must be a plain ID"],
    ["? paseo-provider\n: mock", "paseo-provider and its value must be on the same line"],
    ["paseo-provider: |\n  mock", "must be on the same line"],
    ["paseo-provider: >-\n  mock", "must be on the same line"],
    ["paseo-provider:\n  mock", "must be on the same line"],
    ["paseo-provider:\n  id: mock", "must be on the same line"],
    ["paseo-provider: mock\n  continued", "must be on the same line"],
    ["paseo-provider: 'mock\n  continued'", "must be on the same line"],
    // Physical rows count, even when an escaped line break decodes to one ID.
    ['paseo-provider: "mo\\\n  ck"', "must be on the same line"],
    ["paseo-provider: null", 'quote it ("null")'],
    ["paseo-provider: 1e3 # note", 'quote it ("1e3")'],
    ["paseo-provider: .inf", 'quote it (".inf")'],
    ["paseo-provider: true", 'is a YAML keyword here; quote it ("true")'],
    ["paseo-provider: ~", 'quote it ("~")'],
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
    '"paseo-mode": plan\npaseo-provider: mock',
    "paseo-provider: &a mock",
  ])("makes the whole preset read-only for %j", (header) => {
    expect(parse(`---\n${header}\n---\nB`).presetEditable).toBe(false);
  });

  it("doesn't lock the preset for an unrelated quoted key", () => {
    expect(parse('---\npaseo-provider: mock\n"quoted": key\n---\nB')).toMatchObject({
      preset: { values: { provider: "mock" }, errors: [] },
      presetEditable: true,
      descriptionEditable: true,
    });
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
    const header = '---\n"paseo-provider": mock\n---\n';
    expect(parse(header + "Old")).toMatchObject({
      preset: { values: { provider: "mock" }, errors: [] },
      presetEditable: false,
    });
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

  it.each(["paseo-provider: mock\npaseo-provider: other", "paseo-provider: |\n  mock"])(
    "refuses to change a preset that isn't editable (%j)",
    (header) => {
      const original = `---\n${header}\n---\nB`;
      expect(() =>
        writeCommandFile(original, { description: "", template: "B", preset: { provider: "x" } }),
      ).toThrow("Edit the preset in the Markdown file");
      expect(() =>
        writeCommandFile(original, { description: "", template: "B", preset: null }),
      ).toThrow("Edit the preset in the Markdown file");
    },
  );
});

describe("writeCommandFile: headers the parser would reject", () => {
  it("adds new keys at the top when it rejects them after the last row", () => {
    const original = "---\nagent:\n#note\n  build\n---\nB\n";
    const saved = writeCommandFile(original, {
      description: "",
      template: "B",
      argumentHint: "[file]",
      preset: { provider: "mock" },
    });
    expect(saved).toBe(
      '---\nargument-hint: "[file]"\npaseo-provider: mock\nagent:\n#note\n  build\n---\nB\n',
    );
    expect(parse(saved)).toMatchObject({
      argumentHint: "[file]",
      preset: { values: { provider: "mock" }, errors: [] },
      warnings: [],
    });
  });

  it("keeps an uneditable key when editing and pinning at the top", () => {
    const original = "---\nargument-hint:\n#c\n  cont\n---\nBody\n";
    const saved = writeCommandFile(original, {
      description: "",
      template: "Body",
      preset: { provider: "mock" },
    });
    expect(saved).toBe("---\npaseo-provider: mock\nargument-hint:\n#c\n  cont\n---\nBody\n");
    expect(parse(saved)).toMatchObject({
      argumentHint: "cont",
      preset: { values: { provider: "mock" }, errors: [] },
      warnings: [],
    });
    const pinned = setPinnedInFile(saved, true);
    expect(pinned).toBe(
      "---\npaseo-pinned: true\npaseo-provider: mock\nargument-hint:\n#c\n  cont\n---\nBody\n",
    );
    expect(parse(pinned)).toMatchObject({
      argumentHint: "cont",
      pinned: true,
      preset: { values: { provider: "mock" }, errors: [] },
      warnings: [],
    });
  });

  it("adds new keys at the top when the parser would absorb them into an explicit ? key", () => {
    const original = "---\n? k\n#note\n t\n---\nB\n";
    const saved = writeCommandFile(original, {
      description: "",
      template: "B",
      argumentHint: "[file]",
      preset: { provider: "zz" },
    });
    expect(saved).toBe(
      '---\nargument-hint: "[file]"\npaseo-provider: zz\n? k\n#note\n t\n---\nB\n',
    );
    expect(parse(saved)).toMatchObject({
      argumentHint: "[file]",
      preset: { values: { provider: "zz" }, errors: [] },
      warnings: [],
    });
  });

  it("refuses a preset edit that would leave a header the parser rejects", () => {
    const original = "---\n? k\npaseo-model: q\n \t:\n---\nB\n";
    expect(parse(original).presetEditable).toBe(true);
    expect(() =>
      writeCommandFile(original, { description: "", template: "B", preset: null }),
    ).toThrow(
      "This header can't be safely changed in Paseo. Edit the header in the Markdown file.",
    );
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

  it.each([
    "[file]",
    "[a, b]",
    "[file] # note",
    "[glob *.md]",
    "[a & b]",
    "[a &b]",
    "[x, a * b]",
    "[!tag x]",
  ])("keeps a valid unquoted list literal, editable, with a warning (%s)", (value) => {
    const parsed = hint(`argument-hint: ${value}`);
    expect(parsed.argumentHint).toBe(value.replace(/ # note$/, ""));
    expect(parsed.argumentHintEditable).toBe(true);
    expect(parsed.warnings).toEqual([
      "Quote the argument-hint so other tools (like OpenCode) can read this file",
    ]);
  });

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
      "Argument-Hint: x",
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
    const original = "---\nargument-hint: [file, focus] # c\n---\nB\n";
    const out = writeCommandFile(original, {
      description: "",
      template: "C",
      argumentHint: "[file, focus]",
    });
    expect(out).toBe('---\nargument-hint: "[file, focus]" # c\n---\nC\n');
    expect(parse(out).warnings).toEqual([]);
    // Quoted and plain hints are left as written.
    expect(write("argument-hint: file", "file", "C")).toBe("---\nargument-hint: file\n---\nC\n");
  });

  it("doesn't requote a hint it can't edit", () => {
    const header = "argument-hint: [file\nargument-hint: [file]";
    expect(write(header, "", "C")).toBe(`---\n${header}\n---\nC\n`);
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

const LOCKED = {
  description: "Edit the description in the Markdown file",
  argumentHint: "Edit the argument-hint in the Markdown file",
  preset: "Edit the preset in the Markdown file",
};

/** Asserts that metadata is locked, including inserting missing keys, and that template saves keep every header byte. */
function expectLockedHeader(header: string) {
  const original = `---\n${header}\n---\nB\n`;
  const parsed = parse(original);
  expect(parsed).toMatchObject({
    descriptionEditable: false,
    argumentHintEditable: false,
    presetEditable: false,
  });
  const same = {
    description: parsed.description,
    template: "New body",
    argumentHint: parsed.argumentHint ?? "",
  };
  // Even an older client that supplies the displayed hint keeps the header.
  expect(writeCommandFile(original, same)).toBe(`---\n${header}\n---\nNew body\n`);
  expect(writeCommandFile(original, { description: parsed.description, template: "C" })).toBe(
    `---\n${header}\n---\nC\n`,
  );
  expect(() => writeCommandFile(original, { ...same, description: "Changed" })).toThrow(
    LOCKED.description,
  );
  expect(() => writeCommandFile(original, { ...same, argumentHint: "[changed]" })).toThrow(
    LOCKED.argumentHint,
  );
  expect(() => writeCommandFile(original, { ...same, preset: { provider: "changed" } })).toThrow(
    LOCKED.preset,
  );
  return parsed;
}

describe("YAML headers: argument-hint lists", () => {
  const file = (header: string) => `---\n${header}\n---\nB\n`;
  const save = (header: string, argumentHint: string) =>
    writeCommandFile(file(header), { description: "", template: "C", argumentHint });

  it.each([
    ["[glob *.md]", 'argument-hint: "[glob *.md]"'],
    ["[a & b]", 'argument-hint: "[a & b]"'],
    ["[a &b]", 'argument-hint: "[a &b]"'],
    ["[x, a * b]", 'argument-hint: "[x, a * b]"'],
    ["[!tag x]", 'argument-hint: "[!tag x]"'],
    ["[file] # note", 'argument-hint: "[file]" # note'],
    ["[file]   #  spaced note  ", 'argument-hint: "[file]" #  spaced note  '],
  ])("requotes the editable list %s on save and re-reads it", (value, row) => {
    const header = `argument-hint: ${value}`;
    expect(parse(file(header))).toMatchObject({
      argumentHintEditable: true,
      warnings: [HINT_WARNING],
    });
    const displayed = parse(file(header)).argumentHint!;
    const out = save(header, displayed);
    expect(out).toBe(`---\n${row}\n---\nC\n`);
    expect(parse(out)).toMatchObject({ argumentHint: displayed, warnings: [] });
  });

  it("keeps quoted bracket strings and bracketed comments free of the warning", () => {
    for (const header of [
      'argument-hint: "[file] [focus]"',
      "argument-hint: '[a] [b]'",
      "argument-hint: file # [x]",
    ])
      expect(parse(file(header)).warnings).toEqual([]);
  });

  it.each(["[{&a x: y}]", '[{"k":&a v}]', "[{&a x}]", "[{x: [&a y]}]", '[{"k":*a}]', "[{*a : y}]"])(
    "locks the valid list %s that holds an anchor or alias, still warning",
    (value) => {
      const header = `argument-hint: ${value}`;
      const parsed = parse(file(header));
      expect(parsed).toMatchObject({
        argumentHint: value,
        argumentHintEditable: false,
        descriptionEditable: true,
        presetEditable: true,
        warnings: [HINT_WARNING],
      });
      expect(save(header, value)).toBe(`---\n${header}\n---\nC\n`);
      expect(() => save(header, "[other]")).toThrow(LOCKED.argumentHint);
    },
  );

  it.each(["[{&a x: y}]", "[!!pairs [&a {b: c}]]", "[!!omap [&a {b: c}]]"])(
    "never requotes an anchored hint %s that a later alias uses",
    (argumentHint) => {
      const header = `argument-hint: ${argumentHint}\nexample: *a`;
      expect(save(header, argumentHint)).toBe(`---\n${header}\n---\nC\n`);
      expect(() => save(header, "[other]")).toThrow(LOCKED.argumentHint);
      // Other fields stay editable.
      expect(
        writeCommandFile(file(header), {
          description: "New",
          template: "C",
          argumentHint,
        }),
      ).toBe(`---\ndescription: "New"\n${header}\n---\nC\n`);
    },
  );

  it("keeps an unrelated anchor and alias when editing a valid hint", () => {
    const header = "a: &x 1\nb: *x\nargument-hint: [file]";
    expect(save(header, "[file] [focus]")).toBe(
      '---\na: &x 1\nb: *x\nargument-hint: "[file] [focus]"\n---\nC\n',
    );
  });
});

describe("YAML headers: keys", () => {
  it("decodes quoted and escaped known keys, locking just that field", () => {
    expect(
      parse('---\n"paseo\\x2dmode": plan\npaseo-provider: mock\ndescription: d\n---\nB'),
    ).toMatchObject({
      description: "d",
      descriptionEditable: true,
      preset: { values: { provider: "mock", mode: "plan" }, errors: [] },
      presetEditable: false,
    });
    expect(parse("---\n'description': Quoted\n---\nB")).toMatchObject({
      description: "Quoted",
      descriptionEditable: false,
      presetEditable: true,
    });
    expect(parse('---\n"argument-hint": x\n---\nB')).toMatchObject({
      argumentHint: "x",
      argumentHintEditable: false,
      descriptionEditable: true,
    });
  });

  it("counts a quoted duplicate as a duplicate", () => {
    expect(parse('---\ndescription: one\n"description": two\n---\nB')).toMatchObject({
      description: "two",
      descriptionEditable: false,
      warnings: ["More than one description in the header; the last one is used"],
    });
  });

  it("leaves unrelated quoted keys alone", () => {
    const original = '---\n"other": x\ndescription: d\n---\nB\n';
    expect(parse(original).descriptionEditable).toBe(true);
    expect(writeCommandFile(original, { description: "e", template: "B" })).toBe(
      '---\n"other": x\ndescription: "e"\n---\nB\n',
    );
  });

  it("reads an explicit key without a false bracket warning, and doesn't rewrite it", () => {
    const original = "---\n? argument-hint # a: [x]\n: hi\n---\nB\n";
    expect(parse(original)).toMatchObject({
      argumentHint: "hi",
      argumentHintEditable: false,
      descriptionEditable: true,
      warnings: [],
    });
  });

  it.each(["paseo-provider-extra", '"paseo-provider:mock"'])("ignores the custom key %s", (key) => {
    const parsed = parse(`---\n${key}: x\ndescription: d\n---\nB`);
    expect(parsed).toMatchObject({
      description: "d",
      descriptionEditable: true,
      presetEditable: true,
      warnings: [],
    });
    expect(parsed).not.toHaveProperty("preset");
  });
});

describe("YAML headers: document shapes", () => {
  const file = (header: string) => `---\n${header}\n---\nB\n`;

  it.each([
    ["an indented root map", "  description: d\n  paseo-provider: mock"],
    ["a tagged root", "!!map\ndescription: d\npaseo-provider: mock"],
    ["an anchored root", "&root\ndescription: d\npaseo-provider: mock"],
    ["a document end marker", "description: d\npaseo-provider: mock\n..."],
    [
      "a directive with a start marker",
      "%YAML 1.2\n--- # start\ndescription: d\npaseo-provider: mock",
    ],
    ["a merge key", "<<: *base\ndescription: d\npaseo-provider: mock"],
    ["an explicit merge", "!!merge <<: *base\ndescription: d\npaseo-provider: mock"],
    ["a quoted merge", '!!merge "<<": *base\ndescription: d\npaseo-provider: mock'],
    ["a non-scalar key", "[a]: b\ndescription: d\npaseo-provider: mock"],
    ["an alias key", "*a : b\ndescription: d\npaseo-provider: mock"],
  ])("reads %s but keeps it read-only", (_, header) => {
    const parsed = expectLockedHeader(header);
    expect(parsed).toMatchObject({
      description: "d",
      preset: { values: { provider: "mock" }, errors: [] },
      warnings: [],
    });
  });

  it.each(["\uFEFF", "\uFEFF# note", "# a\n\uFEFF# note"])(
    "locks an otherwise empty header with a row-leading BOM: %j",
    (header) => {
      expect(expectLockedHeader(header).warnings).toEqual([]);
    },
  );

  it("keeps a header BOM from moving into or out of the first position", () => {
    const row = "\uFEFFpaseo-provider: mock";
    expect(expectLockedHeader(row).preset?.values.provider).toBe("mock");
    const header = `description: d\n${row}`;
    expect(expectLockedHeader(header).preset).toBeUndefined();
    expect(() => writeCommandFile(file(header), { description: "", template: "B" })).toThrow(
      LOCKED.description,
    );
  });

  it("edits a column-zero map whose first key has an anchor", () => {
    const header = "&a model: x\ndescription: d";
    expect(parse(file(header)).descriptionEditable).toBe(true);
    expect(writeCommandFile(file(header), { description: "e", template: "B" })).toBe(
      '---\n&a model: x\ndescription: "e"\n---\nB\n',
    );
  });

  it.each([
    "{description: d}",
    "[a, b]",
    "just text",
    '"hello\ndescription:foo"',
    '"hello\npaseo-mode:plan"',
  ])("reads nothing from the non-mapping root %j, and writes nothing", (header) => {
    const parsed = expectLockedHeader(header);
    expect(parsed).toMatchObject({ description: "", warnings: [] });
  });

  it("shows tagged quoted values as text, and objects as written", () => {
    expect(parse(file('description: !!null ""')).description).toBe("");
    expect(parse(file('description: !!bool "true"')).description).toBe("true");
    expect(parse(file('description: !!timestamp "2020-01-01"')).description).toBe('"2020-01-01"');
    expect(parse(file("description: !!timestamp 2020-01-01")).description).toBe("2020-01-01");
    expect(parse(file("description: [a, b]")).description).toBe("[a, b]");
    expect(parse(file("description: 1e3")).description).toBe("1e3");
    expect(parse(file("description: &a x")).description).toBe("x");
    for (const header of ['description: !!null ""', "description: &a x", "description: [a]"])
      expect(parse(file(header)).descriptionEditable).toBe(false);
  });

  it("rewrites an empty value, keeping its comment", () => {
    const header = "description:   # note\nmodel: x";
    expect(parse(file(header))).toMatchObject({ description: "", descriptionEditable: true });
    expect(writeCommandFile(file(header), { description: "New", template: "B" })).toBe(
      '---\ndescription: "New" # note\nmodel: x\n---\nB\n',
    );
  });

  it("inserts missing fields into an editable header", () => {
    expect(
      writeCommandFile(file("model: x # c"), {
        description: "d",
        template: "B",
        argumentHint: "[file]",
        preset: { provider: "mock" },
      }),
    ).toBe(
      '---\ndescription: "d"\nargument-hint: "[file]"\npaseo-provider: mock\nmodel: x # c\n---\nB\n',
    );
  });
});

describe("YAML headers: malformed", () => {
  it.each([
    "argument-hint: [file] [focus]",
    "argument-hint: [file] [focus] # note",
    "argument-hint: [a # b]",
    "argument-hint: [file",
    "argument-hint: [&a file] [focus]\nexample: *a",
    "argument-hint: [file]\nbroken: [unclosed",
    "- item\nargument-hint: x",
    "description: Review: the diff, now",
    "description: a\ndescription: b\nbroken: [unclosed",
    'description: "unclosed\nmodel: x',
    "description:foo",
    "description:Review: the diff",
    "paseo-provider:mock: x",
    "paseo-provider: mock\npaseo-model:fast: x",
    "description:http://x",
    "argument-hint:[a]",
    "paseo-provider:mock",
    "description: d\npaseo-provider:mock",
    "paseo-provider:mock\ndescription: d",
    '"paseo-provider":mock',
    "paseo-provider: 'mock",
    'paseo-provider: "mock',
    'paseo-provider: "\\mock"',
    "paseo-provider: mock:",
    "paseo-provider: a b:",
    "paseo-provider: 'plan'\u00a0",
    'paseo-provider: "a"#note',
    "paseo-provider: 'mock' extra",
    "paseo-provider: - mock",
    "paseo-provider: 'mo\n  ck\nbroken: [",
    "paseo-provider: mock\npaseo-model: a\npaseo-model: 'b\npaseo-mode: plan",
    "paseo-provider: mock\nargument-hint: [file] [focus]",
    "argument-hint: [file] [focus]\npaseo-provider: mock",
    "paseo-provider: mock\n- item",
    "- item\npaseo-provider: mock",
    "%YAML 1.2\ndescription: d",
    "--- description: d",
    '"desc\\x72iption": hi\nbroken: [',
    '"desc\\x72iption": hi\n"paseo\\x2dprovider": mock\nbroken: [',
  ])("reads no fields from %j and keeps it as written", (header) => {
    const parsed = expectLockedHeader(header);
    expect(parsed).toMatchObject({ description: "", warnings: [MALFORMED_WARNING] });
    expect(parsed).not.toHaveProperty("argumentHint");
    expect(parsed).not.toHaveProperty("preset");
    // A save that clears every field changes nothing, since there's nothing to clear.
    const original = `---\n${header}\n---\nB\n`;
    expect(
      writeCommandFile(original, {
        description: "",
        template: "New",
        argumentHint: "",
        preset: null,
      }),
    ).toBe(`---\n${header}\n---\nNew\n`);
  });

  it("never applies a preset from a malformed header", () => {
    expect(validPreset(parse("---\npaseo-provider: mock\n- item\n---\nB"))).toBeNull();
  });

  it.each([
    ["paseo-provider: mock\nargument-hint: [file]", { provider: "mock" }],
    ['"paseo-provider": mock', { provider: "mock" }],
  ])("lets a valid header's preset apply (%j)", (header, values) => {
    expect(validPreset(parse(`---\n${header}\n---\nB`))).toEqual(values);
  });

  it.each([
    [
      "the whole header",
      "x: " + "[".repeat(2000) + "]".repeat(2000) + "\ndescription: d\npaseo-provider: mock",
    ],
    ["one broken row", 'x: "unclosed\ndescription: ' + "[".repeat(3000) + "\npaseo-provider: mock"],
  ])("gives up on %s past the parser's limits, keeping the template", (_, header) => {
    const original = `---\n${header}\n---\nB\n`;
    const parsed = expectLockedHeader(header);
    expect(parsed).toEqual({
      description: "",
      descriptionEditable: false,
      argumentHintEditable: false,
      presetEditable: false,
      pinned: false,
      pinnedEditable: false,
      body: "B",
      warnings: [MALFORMED_WARNING],
    });
    expect(writeCommandFile(original, { description: "", template: "B" })).toBe(original);
  });
});

describe("paseo-pinned: reading", () => {
  const INVALID = "paseo-pinned must be true or false";

  it.each(["true", "True", "TRUE", "true # first"])("pins for %j", (value) => {
    expect(parse(`---\npaseo-pinned: ${value}\n---\nB`)).toMatchObject({
      pinned: true,
      pinnedEditable: true,
      warnings: [],
    });
  });

  it("reads false or a missing key as unpinned, without a warning", () => {
    expect(parse("---\npaseo-pinned: false\n---\nB")).toMatchObject({
      pinned: false,
      warnings: [],
    });
    expect(parse("---\ndescription: d\n---\nB")).toMatchObject({ pinned: false, warnings: [] });
    expect(parse("B")).toMatchObject({ pinned: false, pinnedEditable: true, warnings: [] });
  });

  it.each([
    '"true"',
    "'true'",
    "yes",
    "on",
    "",
    "1",
    "[true]",
    "!!bool true",
    "&a true",
    "|\n  true",
  ])("warns and doesn't pin for %j", (value) => {
    expect(parse(`---\npaseo-pinned: ${value}\n---\nB`)).toMatchObject({
      pinned: false,
      warnings: [INVALID],
    });
  });

  it("warns about a duplicate and doesn't pin, and the pin can't be changed", () => {
    expect(parse("---\npaseo-pinned: true\npaseo-pinned: true\n---\nB")).toMatchObject({
      pinned: false,
      pinnedEditable: false,
      warnings: ["More than one paseo-pinned in the header; the command isn't pinned"],
    });
  });

  it("reads paseo-pinned:true (no space) as a malformed header", () => {
    expect(parse("---\npaseo-pinned:true\n---\nB")).toMatchObject({
      pinned: false,
      pinnedEditable: false,
      warnings: [MALFORMED_WARNING],
    });
  });

  it("still pins from a read-only header, which can't change the pin", () => {
    expect(parse("---\n  paseo-pinned: true\n---\nB")).toMatchObject({
      pinned: true,
      pinnedEditable: false,
    });
    expect(parse('---\n"paseo-pinned": true\n---\nB')).toMatchObject({
      pinned: true,
      pinnedEditable: false,
    });
  });

  it("never affects the preset's editability", () => {
    for (const header of ['"paseo-pinned": true', "paseo-pinned: true\npaseo-pinned: true"]) {
      expect(parse(`---\npaseo-provider: mock\n${header}\n---\nB`)).toMatchObject({
        presetEditable: true,
        preset: { values: { provider: "mock" }, errors: [] },
        pinnedEditable: false,
      });
    }
    expect(parse("---\npaseo-pinned: true\n---\nB")).not.toHaveProperty("preset");
  });

  it("keeps the pin when an editor save rewrites the header, but not on a fresh file", () => {
    const saved = writeCommandFile("---\ndescription: a\npaseo-pinned: true\n---\nOld\n", {
      description: "b",
      template: "New",
      preset: { provider: "mock" },
    });
    expect(saved).toBe(
      '---\ndescription: "b"\npaseo-provider: mock\npaseo-pinned: true\n---\nNew\n',
    );
    expect(parse(saved).pinned).toBe(true);
    expect(parse(writeCommandFile(null, { description: "b", template: "New" })).pinned).toBe(false);
  });
});

describe("paseo-pinned: setPinnedInFile", () => {
  it("adds a header to a file without one, and removes it again", () => {
    const original = "Review\n$ARGUMENTS  \n";
    const pinned = setPinnedInFile(original, true);
    expect(pinned).toBe("---\npaseo-pinned: true\n---\nReview\n$ARGUMENTS  \n");
    expect(parse(pinned)).toMatchObject({ pinned: true, body: "Review\n$ARGUMENTS" });
    expect(setPinnedInFile(pinned, false)).toBe(original);
  });

  it("keeps a BOM and uses CRLF when the file has any", () => {
    const original = "\uFEFFLine 1\r\nLine 2\nLine 3";
    const pinned = setPinnedInFile(original, true);
    expect(pinned).toBe("\uFEFF---\r\npaseo-pinned: true\r\n---\r\nLine 1\r\nLine 2\nLine 3");
    expect(parse(pinned).pinned).toBe(true);
    expect(setPinnedInFile(pinned, false)).toBe(original);
  });

  it("closes an unclosed header before it, so the template keeps its text", () => {
    const original = "---\ndescription: x\nBody\n";
    expect(parse(original).warnings).toHaveLength(1);
    const pinned = setPinnedInFile(original, true);
    expect(pinned).toBe("---\npaseo-pinned: true\n---\n---\ndescription: x\nBody\n");
    expect(parse(pinned)).toMatchObject({
      pinned: true,
      body: "---\ndescription: x\nBody",
      warnings: [],
    });
    // The body opens with ---, so unpinning keeps an empty header.
    const unpinned = setPinnedInFile(pinned, false);
    expect(unpinned).toBe("---\n---\n---\ndescription: x\nBody\n");
    expect(parse(unpinned)).toMatchObject({ pinned: false, body: "---\ndescription: x\nBody" });
  });

  it("keeps an empty header on unpin when the body starts with a BOM", () => {
    const fenced = "---\npaseo-pinned: true\n---\n\uFEFF---\npaseo-provider: claude\n---\nReview\n";
    const before = parse(fenced);
    const unpinnedFenced = setPinnedInFile(fenced, false);
    expect(unpinnedFenced).toBe("---\n---\n\uFEFF---\npaseo-provider: claude\n---\nReview\n");
    expect(parse(unpinnedFenced)).toMatchObject({
      pinned: false,
      body: before.body,
      warnings: [],
    });
    expect(parse(unpinnedFenced)).not.toHaveProperty("preset");

    const plain = "---\npaseo-pinned: true\n---\n\uFEFFReview\n";
    const unpinnedPlain = setPinnedInFile(plain, false);
    expect(unpinnedPlain).toBe("---\n---\n\uFEFFReview\n");
    expect(setPinnedInFile(unpinnedPlain, true)).toBe(plain);
  });

  it("inserts after an editable description, else at the header's end", () => {
    expect(setPinnedInFile("---\ndescription: d\nx: 1\n---\nB\n", true)).toBe(
      "---\ndescription: d\npaseo-pinned: true\nx: 1\n---\nB\n",
    );
    expect(setPinnedInFile("---\nx: 1 # note\n---\nB\n", true)).toBe(
      "---\nx: 1 # note\npaseo-pinned: true\n---\nB\n",
    );
    expect(setPinnedInFile("---\ndescription: >\n  folded\nx: 1\n---\nB\n", true)).toBe(
      "---\ndescription: >\n  folded\nx: 1\npaseo-pinned: true\n---\nB\n",
    );
    expect(setPinnedInFile("---\n---\nB", true)).toBe("---\npaseo-pinned: true\n---\nB");
  });

  it("rewrites another value as true, keeping its comment", () => {
    expect(setPinnedInFile("---\npaseo-pinned: false # off for now\n---\nB\n", true)).toBe(
      "---\npaseo-pinned: true # off for now\n---\nB\n",
    );
    expect(setPinnedInFile('---\npaseo-pinned: "true"\n---\nB\n', true)).toBe(
      "---\npaseo-pinned: true\n---\nB\n",
    );
  });

  it("removes the row on unpin, keeping its comment and other keys", () => {
    expect(setPinnedInFile("---\ndescription: d\npaseo-pinned: true # pin\n---\nB\n", false)).toBe(
      "---\ndescription: d\n# pin\n---\nB\n",
    );
    expect(setPinnedInFile("---\npaseo-pinned: true\nx: 1\n---\nB\n", false)).toBe(
      "---\nx: 1\n---\nB\n",
    );
  });

  it("keeps a separator so removing the row can't extend a block scalar above it", () => {
    const original = "---\nx: |\n  line\npaseo-pinned: true\n\n---\nB\n";
    const unpinned = setPinnedInFile(original, false);
    expect(unpinned).toBe("---\nx: |\n  line\n#\n\n---\nB\n");
    expect(parse(unpinned).warnings).toEqual([]);
  });

  it("pins after a trailing block scalar at the header's end", () => {
    const pinned = setPinnedInFile("---\nx: |\n  line\n---\nB\n", true);
    expect(pinned).toBe("---\nx: |\n  line\npaseo-pinned: true\n---\nB\n");
    expect(parse(pinned).pinned).toBe(true);
  });

  // The parser rejects a key added below these rows, or absorbs it into the scalar above.
  it.each([
    ["a value below an unindented #comment", "agent:\n#note\n  build\n"],
    ["a tab-only row above a comment", "agent:\n\t\n#note\n"],
    ["an explicit ? key with a value below an unindented #comment", "? k\n#note\n t\n"],
  ])("pins at the top when the parser wouldn't keep a key after %s", (_, header) => {
    const original = `---\npaseo-provider: mock\n${header}---\nB\n`;
    const pinned = setPinnedInFile(original, true);
    expect(pinned).toBe(`---\npaseo-pinned: true\npaseo-provider: mock\n${header}---\nB\n`);
    expect(parse(pinned)).toMatchObject({
      pinned: true,
      preset: { values: { provider: "mock" }, errors: [] },
      warnings: [],
    });
    expect(setPinnedInFile(pinned, false)).toBe(original);
  });

  it("refuses an unpin that would leave a header the parser rejects", () => {
    const original = "---\npaseo-pinned: true\n  \t: \n---\nB\n";
    expect(parse(original).pinnedEditable).toBe(true);
    expect(() => setPinnedInFile(original, false)).toThrow(
      "This header can't be safely changed in Paseo. Edit the header in the Markdown file.",
    );
  });

  it("keeps each row's line ending in a mixed-ending header", () => {
    expect(setPinnedInFile("---\r\ndescription: d\r\nx: 1\n---\nB\r\n", true)).toBe(
      "---\r\ndescription: d\r\npaseo-pinned: true\r\nx: 1\n---\nB\r\n",
    );
    expect(setPinnedInFile("---\r\ndescription: d\r\npaseo-pinned: true\n---\nB", false)).toBe(
      "---\r\ndescription: d\r\n---\nB",
    );
  });

  it("keeps the body byte for byte: trailing spaces, mixed endings, a leading ---", () => {
    const body = "\n  Review  \r\n---\n\ttabs\t\n\n\n";
    const original = `---\ndescription: d\n---${"\n"}${body}`;
    const pinned = setPinnedInFile(original, true);
    expect(pinned).toBe(`---\ndescription: d\npaseo-pinned: true\n---\n${body}`);
    expect(setPinnedInFile(pinned, false)).toBe(original);
    expect(setPinnedInFile("---\n---", true)).toBe("---\npaseo-pinned: true\n---");
  });

  it("returns the file unchanged when the pin already matches", () => {
    for (const original of ["---\npaseo-pinned: true\n---\nB", "B", "---\nx: 1\n---\nB"]) {
      expect(setPinnedInFile(original, parse(original).pinned)).toBe(original);
    }
  });

  it.each([
    ["a duplicate key", "---\npaseo-pinned: true\npaseo-pinned: true\n---\nB"],
    ["a malformed header", "---\nx: [\npaseo-pinned: true\n---\nB"],
    ["a read-only header", "---\n  paseo-pinned: true\n---\nB"],
    ["a quoted key", '---\n"paseo-pinned": true\n---\nB'],
    ["a multi-line value", "---\npaseo-pinned: |\n  true\n---\nB"],
    ["a tag", "---\npaseo-pinned: !!bool true\n---\nB"],
  ])("throws for %s", (_, original) => {
    const pinned = parse(original).pinned;
    expect(parse(original).pinnedEditable).toBe(false);
    expect(() => setPinnedInFile(original, !pinned)).toThrow(
      "This pin can't be safely changed in Paseo. Edit paseo-pinned in the Markdown file.",
    );
  });
});
