import { describe, expect, it } from "vitest";
import type { Command } from "../shared/commands";
import {
  disarmHighlight,
  firstHighlight,
  moveHighlight,
  parsedMatches,
  parsePickerQuery,
  pickerAnnouncement,
  pinnedLabel,
  presetLabel,
  reconcileHighlight,
  rowMetrics,
  startsUnpinned,
  stepHighlight,
  templateExcerpt,
  templateMatchLabel,
  type PickerQuery,
} from "./picker";
import { pickerCmd } from "../test/fixtures";

/** Search results; every query below reads as a search, not `/name arguments`. */
const matchesFor = (commands: readonly Command[], query: string) =>
  parsedMatches(parsePickerQuery(commands, query));

describe("picker", () => {
  it("searches command names and displayed descriptions without regard to case", () => {
    const review = pickerCmd("review-change", "Look for  bugs");
    const audit = pickerCmd("audit");
    const commands = [review, audit];
    expect(matchesFor(commands, "VIEW")).toEqual([review]);
    // Names are displayed as `/name`, so typed or pasted labels match too.
    expect(matchesFor(commands, "/review-change")).toEqual([review]);
    expect(matchesFor(commands, " /AUD")).toEqual([audit]);
    expect(matchesFor(commands, "/view")).toEqual([]);
    expect(matchesFor(commands, " FOR BUGS ")).toEqual([review]);
    expect(matchesFor(commands, "no match")).toEqual([]);
    expect(matchesFor(commands, " ")).toEqual(commands);
    expect(matchesFor([], "audit")).toEqual([]);
  });

  it("ranks exact names, then name prefixes, other name matches, and description matches", () => {
    const codeCheck = pickerCmd("code-check", "review staged code");
    const ponytail = pickerCmd("ponytail-review");
    const review = pickerCmd("review", "Inspect changes");
    const reviewChange = pickerCmd("review-change");
    const commands = [codeCheck, ponytail, review, reviewChange];
    expect(matchesFor(commands, "review")).toEqual([review, reviewChange, ponytail, codeCheck]);
    expect(matchesFor(commands, " /REVIEW ")).toEqual([review, reviewChange]);
    // Catalog order within a rank.
    expect(matchesFor(commands, "rev")).toEqual([review, reviewChange, ponytail, codeCheck]);
    expect(matchesFor(commands, "/")).toEqual(commands);
  });

  describe("template search", () => {
    const withTemplate = (name: string, template: string, description = "") => ({
      ...pickerCmd(name, description),
      template,
    });

    it("ranks template-only matches after description matches", () => {
      const body = withTemplate("alpha", "Check the\n\n  error   handling paths");
      const described = withTemplate("beta", "Do it", "Error handling review");
      const named = withTemplate("error-handling", "Do it");
      const commands = [body, described, named];
      expect(matchesFor(commands, "error handling")).toEqual([described, body]);
      expect(matchesFor(commands, "  ERROR \n HANDLING ")).toEqual([described, body]);
      expect(matchesFor(commands, "error-handling")).toEqual([named]);
      const parsed = parsePickerQuery(commands, "handling paths");
      expect(parsed).toEqual({
        mode: "search",
        matches: [body],
        templateOnly: new Set([body]),
        hasWhitespace: true,
      });
      expect(templateMatchLabel(parsed, body)).toBe(", matches template");
      expect(templateMatchLabel(parsePickerQuery(commands, "error handling"), described)).toBe("");
      expect(templateMatchLabel(parsePickerQuery(commands, "/alpha x"), body)).toBe("");
    });

    it("finds a template phrase that starts with another command's name", () => {
      const review = withTemplate("review", "Review $ARGUMENTS");
      const audit = withTemplate("audit", "First review the diff carefully", "Audit");
      const all = [review, audit];
      expect(parsePickerQuery(all, "review the diff")).toEqual({
        mode: "search",
        matches: [audit],
        templateOnly: new Set([audit]),
        hasWhitespace: true,
      });
      expect(parsePickerQuery(all, "/review the diff")).toEqual({
        mode: "args",
        command: review,
        args: "the diff",
      });
    });

    it("announces why a template-only row is listed", () => {
      const body = withTemplate("alpha", "Look at the logs", "Investigate");
      const all = [body];
      expect(
        pickerAnnouncement(parsePickerQuery(all, "logs"), { name: "alpha", lost: null }, all),
      ).toBe("/alpha, Investigate, matches template, 1 of 1");
      expect(
        pickerAnnouncement(parsePickerQuery(all, "invest"), { name: "alpha", lost: null }, all),
      ).toBe("/alpha, Investigate, 1 of 1");
    });

    it("excerpts a window around the match with ellipses at cut ends", () => {
      expect(templateExcerpt(withTemplate("a", "Fix  the\nbug"), "bug")).toBe("Fix the bug");
      const long = withTemplate("a", `${"x ".repeat(200)}NEEDLE ${"y ".repeat(200)}`);
      const excerpt = templateExcerpt(long, "needle");
      expect(excerpt.startsWith("…")).toBe(true);
      expect(excerpt.endsWith("…")).toBe(true);
      expect(excerpt.indexOf("NEEDLE")).toBeLessThanOrEqual(32);
      expect(excerpt.length).toBeLessThanOrEqual(182);
      const end = templateExcerpt(withTemplate("a", `${"x ".repeat(200)}END`), "end");
      expect(end.startsWith("…")).toBe(true);
      expect(end.endsWith("END")).toBe(true);
      expect(end.indexOf("END")).toBeLessThanOrEqual(32);
      const start = templateExcerpt(withTemplate("a", `START ${"x ".repeat(200)}`), "start");
      expect(start.startsWith("START")).toBe(true);
      expect(start.endsWith("…")).toBe(true);
    });

    it("keeps the lead before a match near the end instead of backfilling the window", () => {
      // A one-line row (with a preset) shows about 50 units, so the match must sit near the start.
      const template = `${"word ".repeat(28)}needle${" z".repeat(2)}`;
      expect(template.length).toBeLessThan(180);
      const one = templateExcerpt(withTemplate("a", template), "needle", 1);
      expect(one.startsWith("…")).toBe(true);
      expect(one.indexOf("needle")).toBeLessThanOrEqual(13);
      expect(one.endsWith("needle z z")).toBe(true);
      const long = `${"word ".repeat(80)}needle tail`;
      const two = templateExcerpt(withTemplate("a", long), "needle");
      expect(two.indexOf("needle")).toBeLessThanOrEqual(31);
    });

    it("keeps the whole match and its context for a long query", () => {
      const before = "word ".repeat(40);
      const match = Array.from({ length: 40 }, (_, i) => `term${i}`).join(" ");
      const excerpt = templateExcerpt(
        withTemplate("a", `${before}${match} tail ${"z ".repeat(100)}`),
        match,
      );
      expect(match.length).toBeGreaterThan(180);
      expect(excerpt).toContain(match);
      expect(excerpt.startsWith("…word ")).toBe(true);
      expect(excerpt.indexOf(match)).toBeGreaterThan(20);
      expect(excerpt.endsWith("…")).toBe(true);
    });

    it("starts the context at a word and keeps less of it in a one-line row", () => {
      const template = `${"alphabet ".repeat(30)}needle ${"y ".repeat(200)}`;
      const two = templateExcerpt(withTemplate("a", template), "needle");
      const one = templateExcerpt(withTemplate("a", template), "needle", 1);
      for (const excerpt of [two, one]) expect(excerpt).toMatch(/^…alphabet /);
      expect(two.indexOf("needle") - 1).toBeLessThanOrEqual(30);
      expect(two.indexOf("needle") - 1).toBeGreaterThan(12);
      expect(one.indexOf("needle") - 1).toBeLessThanOrEqual(12);
      expect(one.indexOf("needle")).toBeGreaterThan(1);
    });

    it("keeps a partial word rather than skipping into the match", () => {
      const template = `${"y ".repeat(50)}${"z".repeat(40)}needle${" w".repeat(100)}`;
      const excerpt = templateExcerpt(withTemplate("a", template), "needle");
      expect(excerpt).toMatch(/^…z+needle /);
      expect(excerpt.indexOf("needle")).toBe(31);
    });

    it("never splits a surrogate pair at either edge", () => {
      const emoji = "😀";
      for (let offset = 0; offset < 4; offset++) {
        const template = "a".repeat(offset) + emoji.repeat(200) + " needle " + emoji.repeat(200);
        const excerpt = templateExcerpt(withTemplate("a", template), "needle");
        const body = excerpt.replace(/^…|…$/g, "");
        for (let i = 0; i < body.length; i++) {
          const code = body.charCodeAt(i);
          if (code >= 0xd800 && code <= 0xdbff) {
            const next = body.charCodeAt(i + 1);
            expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
            i += 1;
          } else {
            expect(code >= 0xdc00 && code <= 0xdfff).toBe(false);
          }
        }
        expect(excerpt).toContain("needle");
      }
    });

    it("excerpts from the start when lowercasing changes the length", () => {
      // "İ" lowercases to two code units, so indices into the lowercase text don't map back.
      const template = `İ ${"x ".repeat(200)}needle`;
      const command = withTemplate("a", template);
      expect(matchesFor([command], "needle")).toEqual([command]);
      const excerpt = templateExcerpt(command, "needle");
      expect(excerpt.startsWith("İ x")).toBe(true);
      expect(excerpt.endsWith("…")).toBe(true);
    });

    it("searches and excerpts a 256 KB template", () => {
      const template = `${"word ".repeat(52_000)}needle${" tail".repeat(400)}`;
      expect(template.length).toBeGreaterThan(256_000);
      const command = withTemplate("big", template);
      expect(matchesFor([command], "needle")).toEqual([command]);
      const excerpt = templateExcerpt(command, "needle");
      expect(excerpt).toContain("needle");
      expect(excerpt.length).toBeLessThanOrEqual(182);
    });
  });

  it("moves the highlight in either direction, wrapping at both ends", () => {
    expect(moveHighlight(0, 1, 3)).toBe(1);
    expect(moveHighlight(2, 1, 3)).toBe(0);
    expect(moveHighlight(0, -1, 3)).toBe(2);
    expect(moveHighlight(2, -1, 3)).toBe(1);
    expect(moveHighlight(0, -1, 0)).toBe(-1);
  });

  it("starts from either end when nothing is highlighted", () => {
    expect(moveHighlight(-1, 1, 3)).toBe(0);
    expect(moveHighlight(-1, -1, 3)).toBe(2);
    expect(moveHighlight(-1, 1, 0)).toBe(-1);
  });

  it("tracks the highlight by name and clears it, remembering the name, when it leaves the matches", () => {
    const [audit, review, scan] = [
      pickerCmd("audit"),
      pickerCmd("review", "Find bugs"),
      pickerCmd("scan"),
    ];
    const first = firstHighlight([review, scan]);
    expect(first).toEqual({ name: "review", lost: null });
    expect(firstHighlight([])).toEqual({ name: null, lost: null });

    expect(reconcileHighlight([audit, review, scan], first)).toBe(first);
    const lost = reconcileHighlight([audit, scan], first);
    expect(lost).toEqual({ name: null, lost: "review" });
    expect(reconcileHighlight([audit, review], lost)).toBe(lost);

    expect(stepHighlight([audit, scan], lost, 1)).toEqual({ name: "audit", lost: null });
    expect(stepHighlight([audit, scan], lost, -1)).toEqual({ name: "scan", lost: null });
    expect(stepHighlight([audit, review, scan], first, 1)).toEqual({ name: "scan", lost: null });
    expect(stepHighlight([], lost, 1)).toBe(lost);
  });

  it("highlights the first result once a query that matched nothing gains matches", () => {
    const deploy = pickerCmd("deploy");
    const none = firstHighlight([]);
    expect(reconcileHighlight([], none)).toBe(none);
    expect(reconcileHighlight([deploy], none)).toEqual({ name: "deploy", lost: null });
    // A lost highlight still waits for fresh navigation.
    const lost = { name: null, lost: "review" };
    expect(reconcileHighlight([deploy], lost)).toBe(lost);
  });

  it("disarms the highlight without letting it come back by itself", () => {
    const [audit, review] = [pickerCmd("audit"), pickerCmd("review")];
    expect(disarmHighlight([review], { name: "review", lost: null })).toEqual({
      name: null,
      lost: "review",
    });
    expect(disarmHighlight([review], { name: null, lost: "scan" })).toEqual({
      name: null,
      lost: "scan",
    });
    // Nothing was highlighted: remember a current command so reconcileHighlight doesn't re-arm Enter.
    const disarmed = disarmHighlight([review, audit], firstHighlight([]));
    expect(disarmed).toEqual({ name: null, lost: "review" });
    expect(reconcileHighlight([review, audit], disarmed)).toBe(disarmed);
    expect(disarmHighlight([], firstHighlight([]))).toEqual({ name: null, lost: null });
  });

  function search(commands: readonly Command[], query: string): PickerQuery {
    const parsed = parsePickerQuery(commands, query);
    if (parsed.mode !== "search") throw new Error(`${query} selects a command`);
    return { ...parsed, templateOnly: new Set() };
  }

  it("announces the highlighted command, its position, or why nothing is highlighted", () => {
    const [audit, review] = [pickerCmd("audit"), pickerCmd("review", "Find  bugs")];
    const all = [audit, review];
    expect(pickerAnnouncement(search(all, ""), { name: "review", lost: null }, all)).toBe(
      "/review, Find bugs, 2 of 2",
    );
    expect(pickerAnnouncement(search(all, ""), { name: "audit", lost: null }, all)).toBe(
      "/audit, 1 of 2",
    );
    expect(pickerAnnouncement(search([audit], ""), { name: null, lost: "review" }, [audit])).toBe(
      "/review is no longer available. 1 command. Use the arrow keys to choose one.",
    );
    expect(pickerAnnouncement(search([], ""), { name: null, lost: "review" }, [])).toBe(
      "/review is no longer available. No matching commands.",
    );
    expect(pickerAnnouncement(search([], ""), { name: null, lost: null }, [])).toBe(
      "No matching commands.",
    );
    // Without arrow keys (iOS and Android), don't tell people to use them.
    expect(
      pickerAnnouncement(search(all, ""), { name: null, lost: "scan" }, all, { arrowKeys: false }),
    ).toBe("/scan is no longer available. 2 commands. Tap one to choose it.");
    expect(
      pickerAnnouncement(search(all, ""), { name: "audit", lost: null }, all, { arrowKeys: false }),
    ).toBe("/audit, 1 of 2");
  });

  it("reports a lost highlight as unavailable only when its command is really gone", () => {
    const [audit, review] = [pickerCmd("audit"), pickerCmd("review")];
    // `/review` still exists but no longer matches (say, a conflicting command was added).
    expect(
      pickerAnnouncement(search([audit], ""), { name: null, lost: "review" }, [audit, review]),
    ).toBe("1 command. Use the arrow keys to choose one.");
  });

  it("suggests /name when a query with a space matches nothing, unless a command was just removed", () => {
    const review = pickerCmd("review");
    expect(
      pickerAnnouncement(search([review], "no such"), { name: null, lost: null }, [review]),
    ).toBe("No matching commands. To add arguments, start with /name, like /review src.");
    expect(
      pickerAnnouncement(search([review], "nosuch"), { name: null, lost: null }, [review]),
    ).toBe("No matching commands.");
    // A typed `/name` that matches no command, e.g. a typo or the wrong case.
    for (const query of ["/revew src", "/Review src"])
      expect(
        pickerAnnouncement(search([review], query), { name: null, lost: null }, [review]),
      ).toBe(
        `No matching commands. No command is named ${query.split(" ")[0]}. Names are case-sensitive.`,
      );
    // Deleting `/review` while typing `/review foo`: the user did type `/name` first.
    expect(pickerAnnouncement(search([], "/review foo"), { name: null, lost: "review" }, [])).toBe(
      "/review is no longer available. No matching commands.",
    );
  });

  it("announces the highlighted command's preset or preset errors, as its row label does", () => {
    const plan: Command = {
      ...pickerCmd("plan", "Plan a change"),
      preset: { values: { provider: "mock", mode: "plan" }, errors: [] },
    };
    const broken: Command = {
      ...pickerCmd("broken"),
      preset: {
        values: { provider: "mock" },
        errors: [{ field: "mode", message: "paseo-mode can't be empty" }],
      },
    };
    const all = [plan, broken];
    expect(pickerAnnouncement(search(all, ""), { name: "plan", lost: null }, all)).toBe(
      "/plan, Plan a change, preset: mock, mode plan, 1 of 2",
    );
    expect(pickerAnnouncement(search(all, ""), { name: "broken", lost: null }, all)).toBe(
      "/broken, Preset has errors, 2 of 2",
    );
    expect(
      pickerAnnouncement(parsePickerQuery(all, "/plan x"), { name: "plan", lost: null }, all),
    ).toBe("/plan selected, preset: mock, mode plan. Type arguments, then press Enter.");
    expect(
      pickerAnnouncement(parsePickerQuery(all, "/broken "), { name: "broken", lost: null }, all, {
        arrowKeys: false,
      }),
    ).toBe("/broken selected, Preset has errors. Type arguments, then tap /broken.");
    // A running agent's picker omits presets and preset errors.
    const agent = { appliesPresets: false };
    expect(presetLabel(plan, false)).toBe("");
    expect(presetLabel(broken, false)).toBe("");
    expect(pickerAnnouncement(search(all, ""), { name: "plan", lost: null }, all, agent)).toBe(
      "/plan, Plan a change, 1 of 2",
    );
    expect(pickerAnnouncement(search(all, ""), { name: "broken", lost: null }, all, agent)).toBe(
      "/broken, 2 of 2",
    );
  });

  it("announces arguments mode without the arguments, so typing doesn't re-announce it", () => {
    const [audit, review] = [pickerCmd("audit"), pickerCmd("review")];
    const all = [audit, review];
    const highlight = { name: "review", lost: null };
    const first = pickerAnnouncement(parsePickerQuery(all, "/review a"), highlight, all);
    expect(first).toBe("/review selected. Type arguments, then press Enter.");
    expect(pickerAnnouncement(parsePickerQuery(all, "/review a longer text"), highlight, all)).toBe(
      first,
    );
    expect(
      pickerAnnouncement(parsePickerQuery(all, "/review "), highlight, all, { arrowKeys: false }),
    ).toBe("/review selected. Type arguments, then tap /review.");
    expect(
      pickerAnnouncement(parsePickerQuery(all, "/review x"), highlight, all, { hasMessage: true }),
    ).toBe("/review selected. Type arguments, then press Enter. Your message will be replaced.");
    expect(
      pickerAnnouncement(parsePickerQuery(all, "/review x"), highlight, all, {
        arrowKeys: false,
        hasMessage: true,
      }),
    ).toBe("/review selected. Type arguments, then tap /review. Your message will be replaced.");
    // Without a highlight, arguments mode falls back to the search messages.
    expect(
      pickerAnnouncement(parsePickerQuery(all, "/review x"), { name: null, lost: "gone" }, all),
    ).toBe("/gone is no longer available. 1 command. Use the arrow keys to choose one.");
  });

  it("parses `/name arguments`, and searches bare text even when it starts with a name", () => {
    const [commit, review, ponytail, summarize] = [
      pickerCmd("commit"),
      pickerCmd("review"),
      pickerCmd("ponytail-review"),
      pickerCmd("summarize"),
    ];
    const all = [commit, review, ponytail, summarize];
    const args = (query: string) => parsePickerQuery(all, query);
    const cases: Array<[string, PickerQuery]> = [
      [
        "/ponytail-review uncommitted changes",
        { mode: "args", command: ponytail, args: "uncommitted changes" },
      ],
      [
        "ponytail-review x",
        { mode: "search", matches: [], templateOnly: new Set(), hasWhitespace: true },
      ],
      ["/review bugs", { mode: "args", command: review, args: "bugs" }],
      [
        "review bugs",
        { mode: "search", matches: [], templateOnly: new Set(), hasWhitespace: true },
      ],
      [
        "commit fix typo",
        { mode: "search", matches: [], templateOnly: new Set(), hasWhitespace: true },
      ],
      [
        "commit ",
        { mode: "search", matches: [commit], templateOnly: new Set(), hasWhitespace: false },
      ],
      ["/commit ", { mode: "args", command: commit, args: "" }],
      [
        "/commit",
        { mode: "search", matches: [commit], templateOnly: new Set(), hasWhitespace: false },
      ],
      [
        "/Commit x",
        {
          mode: "search",
          matches: [],
          templateOnly: new Set(),
          hasWhitespace: true,
          unknownName: "Commit",
        },
      ],
      ["Commit x", { mode: "search", matches: [], templateOnly: new Set(), hasWhitespace: true }],
      [
        "/unknown x",
        {
          mode: "search",
          matches: [],
          templateOnly: new Set(),
          hasWhitespace: true,
          unknownName: "unknown",
        },
      ],
      ["  /commit fix", { mode: "args", command: commit, args: "fix" }],
      ["/commit\tfix", { mode: "args", command: commit, args: "fix" }],
      ["/commit\nfix\n", { mode: "args", command: commit, args: "fix" }],
      [
        "summarize the last commit",
        { mode: "search", matches: [], templateOnly: new Set(), hasWhitespace: true },
      ],
      [
        "/summarize   the  Last\nCommit ",
        { mode: "args", command: summarize, args: "the  Last\nCommit" },
      ],
      ["", { mode: "search", matches: all, templateOnly: new Set(), hasWhitespace: false }],
    ];
    for (const [query, expected] of cases)
      expect(args(query), JSON.stringify(query)).toEqual(expected);
    expect(parsedMatches(args("/review x"))).toEqual([review]);
    expect(parsedMatches(args("revi"))).toEqual([review, ponytail]);
  });
});

describe("pinned commands", () => {
  const pinned = (name: string, description = ""): Command => ({
    ...pickerCmd(name, description),
    pinned: true,
  });

  it("lists pinned commands first for an empty query, in catalog order within each group", () => {
    const audit = pickerCmd("audit");
    const deploy = pinned("deploy");
    const review = pickerCmd("review");
    const zap = pinned("zap");
    const commands = [audit, deploy, review, zap];
    for (const query of ["", "  "]) {
      const parsed = parsePickerQuery(commands, query);
      expect(parsedMatches(parsed)).toEqual([deploy, zap, audit, review]);
      expect(firstHighlight(parsedMatches(parsed)).name).toBe("deploy");
      expect([0, 1, 2, 3].map((index) => startsUnpinned(parsed, index))).toEqual([
        false,
        false,
        true,
        false,
      ]);
    }
  });

  it("keeps match-rank order while searching, with no divider", () => {
    const review = pickerCmd("review");
    const reviewer = pinned("reviewer");
    const parsed = parsePickerQuery([reviewer, review], "review");
    expect(parsedMatches(parsed)).toEqual([review, reviewer]);
    expect(startsUnpinned(parsed, 1)).toBe(false);
  });

  it("draws no divider when only one group exists", () => {
    const all = [pinned("a"), pinned("b")];
    const none = [pickerCmd("a"), pickerCmd("b")];
    expect(parsedMatches(parsePickerQuery(none, ""))).toBe(none);
    for (const commands of [all, none]) {
      const parsed = parsePickerQuery(commands, "");
      expect([0, 1, 2].some((index) => startsUnpinned(parsed, index))).toBe(false);
    }
    expect(startsUnpinned(parsePickerQuery(all, "/a x"), 0)).toBe(false);
  });

  it("says a command is pinned in its label and announcement, before the preset", () => {
    const deploy = {
      ...pinned("deploy", "Ship it"),
      preset: { values: { provider: "mock" }, errors: [] },
    };
    expect(pinnedLabel(deploy)).toBe(", pinned");
    expect(pinnedLabel(pickerCmd("audit"))).toBe("");
    const commands = [pickerCmd("audit"), deploy];
    const parsed = parsePickerQuery(commands, "");
    expect(pickerAnnouncement(parsed, firstHighlight(parsedMatches(parsed)), commands)).toBe(
      "/deploy, Ship it, pinned, preset: mock, 1 of 2",
    );
    const searched = parsePickerQuery(commands, "ship");
    expect(pickerAnnouncement(searched, firstHighlight(parsedMatches(searched)), commands)).toBe(
      "/deploy, Ship it, pinned, preset: mock, 1 of 1",
    );
  });
});

describe("rowMetrics", () => {
  it.each([
    { size: 10, fontScale: 1, expected: { title: 13, detail: 11, row: 49 } },
    { size: 14, fontScale: 1, expected: { title: 18, detail: 16, row: 64 } },
    { size: 21, fontScale: 1, expected: { title: 27, detail: 24, row: 89 } },
    // The OS font scale grows the row, never shrinks it.
    { size: 14, fontScale: 1.3, expected: { title: 18, detail: 16, row: 84 } },
    { size: 21, fontScale: 1.5, expected: { title: 27, detail: 24, row: 134 } },
    { size: 14, fontScale: 0.85, expected: { title: 18, detail: 16, row: 64 } },
  ])("at Interface size $size and OS font scale $fontScale", ({ size, fontScale, expected }) => {
    expect(rowMetrics(size / 14, fontScale)).toEqual(expected);
  });

  it("sizes Settings Model rows for a label and a hint, at least 44 px", () => {
    expect(rowMetrics(1, 1, 1, 44)).toEqual({ title: 18, detail: 16, row: 48 });
    expect(rowMetrics(0.7, 1, 1, 44).row).toBe(44);
    expect(rowMetrics(1.5, 1.3, 1, 44).row).toBe(Math.ceil((7 + 27 + 24 + 7) * 1.3));
  });
});
