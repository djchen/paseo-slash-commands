import { describe, expect, it } from "vitest";
import type { Command } from "../shared/commands";
import {
  disarmHighlight,
  filterCommands,
  firstHighlight,
  moveHighlight,
  parsedMatches,
  parsePickerQuery,
  pickerAnnouncement,
  presetLabel,
  reconcileHighlight,
  rowMetrics,
  stepHighlight,
  type PickerQuery,
} from "./picker";
import { pickerCmd } from "../test/fixtures";

describe("picker", () => {
  it("searches command names and displayed descriptions without regard to case", () => {
    const review = pickerCmd("review-change", "Look for  bugs");
    const audit = pickerCmd("audit");
    const commands = [review, audit];
    expect(filterCommands(commands, "VIEW")).toEqual([review]);
    // Names are displayed as `/name`, so typed or pasted labels match too.
    expect(filterCommands(commands, "/review-change")).toEqual([review]);
    expect(filterCommands(commands, " /AUD")).toEqual([audit]);
    expect(filterCommands(commands, "/view")).toEqual([]);
    expect(filterCommands(commands, " FOR BUGS ")).toEqual([review]);
    expect(filterCommands(commands, "no match")).toEqual([]);
    expect(filterCommands(commands, " ")).toEqual(commands);
    expect(filterCommands([], "audit")).toEqual([]);
  });

  it("ranks exact names, then name prefixes, other name matches, and description matches", () => {
    const codeCheck = pickerCmd("code-check", "review staged code");
    const ponytail = pickerCmd("ponytail-review");
    const review = pickerCmd("review", "Inspect changes");
    const reviewChange = pickerCmd("review-change");
    const commands = [codeCheck, ponytail, review, reviewChange];
    expect(filterCommands(commands, "review")).toEqual([review, reviewChange, ponytail, codeCheck]);
    expect(filterCommands(commands, " /REVIEW ")).toEqual([review, reviewChange]);
    // Catalog order within a rank.
    expect(filterCommands(commands, "rev")).toEqual([review, reviewChange, ponytail, codeCheck]);
    expect(filterCommands(commands, "/")).toEqual(commands);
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
    return {
      mode: "search",
      matches: filterCommands(commands, query),
      hasWhitespace: /\s/.test(query.trim()),
    };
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
    ).toBe("No matching commands. To add arguments, type the full name first, like /review src.");
    expect(
      pickerAnnouncement(search([review], "nosuch"), { name: null, lost: null }, [review]),
    ).toBe("No matching commands.");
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

  it("parses `/name arguments`, and a bare name only when no other name contains it", () => {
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
      ["ponytail-review x", { mode: "args", command: ponytail, args: "x" }],
      ["/review bugs", { mode: "args", command: review, args: "bugs" }],
      ["review bugs", { mode: "search", matches: [], hasWhitespace: true }],
      ["commit fix typo", { mode: "args", command: commit, args: "fix typo" }],
      ["commit ", { mode: "args", command: commit, args: "" }],
      ["/commit ", { mode: "args", command: commit, args: "" }],
      ["/commit", { mode: "search", matches: [commit], hasWhitespace: false }],
      ["/Commit x", { mode: "search", matches: [], hasWhitespace: true }],
      ["Commit x", { mode: "search", matches: [], hasWhitespace: true }],
      ["/unknown x", { mode: "search", matches: [], hasWhitespace: true }],
      ["  /commit fix", { mode: "args", command: commit, args: "fix" }],
      ["/commit\tfix", { mode: "args", command: commit, args: "fix" }],
      ["/commit\nfix\n", { mode: "args", command: commit, args: "fix" }],
      [
        "summarize   the  Last\nCommit ",
        { mode: "args", command: summarize, args: "the  Last\nCommit" },
      ],
      ["", { mode: "search", matches: all, hasWhitespace: false }],
    ];
    for (const [query, expected] of cases)
      expect(args(query), JSON.stringify(query)).toEqual(expected);
    expect(parsedMatches(args("/review x"))).toEqual([review]);
    expect(parsedMatches(args("revi"))).toEqual([review, ponytail]);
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
});
