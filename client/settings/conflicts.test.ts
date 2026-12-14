import type { PluginPaseoApi } from "@getpaseo/plugin/client";
import { describe, expect, it, vi } from "vitest";
import {
  analyzeChecks,
  checkedCount,
  checkProviders,
  type ProviderCheck as Check,
} from "./conflicts";
import { errorText, inlineReason } from "./names";

const command = (name: string) => ({ name, kind: "command" as const });
const skill = (name: string) => ({ name, kind: "skill" as const });
const checked = (label: string, names: string[], project?: string): Check => ({
  provider: label.toLowerCase(),
  label,
  status: "checked",
  project,
  commands: names.map(command),
});
const skipped = (label: string): Check => ({
  provider: label.toLowerCase(),
  label,
  status: "not-checked",
  commands: [],
});
const errored = (label: string, error?: string, project?: string): Check => ({
  provider: label.toLowerCase(),
  label,
  status: "error",
  project,
  error,
  commands: [],
});

describe("errorText", () => {
  it("strips the transport wrapper", () => {
    expect(
      errorText(
        new Error(
          "Request failed: /x name exists requestType=plugin.rpc.invoke.request code=handler_error",
        ),
      ),
    ).toBe("/x name exists");
    expect(errorText(new Error("plain"))).toBe("plain");
  });
});

describe("inlineReason", () => {
  it("trims whitespace, drops a single trailing period, and keeps ellipses", () => {
    expect(inlineReason()).toBe("unknown error");
    expect(inlineReason("")).toBe("unknown error");
    expect(inlineReason("   ")).toBe("unknown error");
    expect(inlineReason(".")).toBe("unknown error");
    expect(inlineReason(" . ")).toBe("unknown error");
    expect(inlineReason("..")).toBe("..");
    expect(inlineReason("failed.")).toBe("failed");
    expect(inlineReason("  failed.  ")).toBe("failed");
    expect(inlineReason("still loading...")).toBe("still loading...");
  });
});

describe("checkProviders", () => {
  it("checks only the first loaded agent per enabled provider across pages", async () => {
    const first = {
      agent: { id: "claude-open", provider: "claude", status: "idle" },
      project: { projectName: "   " },
    };
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        entries: [
          { agent: { id: "claude-closed", provider: "claude", status: "closed" } },
          { agent: { id: "disabled-open", provider: "disabled", status: "idle" } },
          first,
        ],
        pageInfo: { hasMore: true, nextCursor: "page-2" },
      })
      .mockResolvedValueOnce({
        entries: [
          first,
          { agent: { id: "claude-other", provider: "claude", status: "running" } },
          {
            agent: {
              id: "codex-archived",
              provider: "codex",
              status: "idle",
              archivedAt: "2026-01-01T00:00:00Z",
            },
          },
          {
            agent: { id: "codex-open", provider: "codex", status: "running" },
            project: { projectName: "  second project " },
          },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      });
    const ref = vi.fn(() => ({ commands: async () => ({ commands: [] }) }));
    const snapshot = vi.fn().mockResolvedValue({
      entries: [
        { provider: "claude", enabled: true },
        { provider: "disabled", enabled: false },
        { provider: "codex", enabled: true },
      ],
    });

    const checks = await checkProviders({
      agents: { list, ref },
      providers: { snapshot },
    } as unknown as PluginPaseoApi);

    const filter = {
      includeArchived: false,
      statuses: ["idle", "running", "error", "initializing"],
    };
    expect(list.mock.calls).toEqual([
      [{ filter, page: { limit: 200 } }],
      [{ filter, page: { limit: 200, cursor: "page-2" } }],
    ]);
    expect(ref.mock.calls).toEqual([["claude-open"], ["codex-open"]]);
    expect(checks).toEqual([
      { provider: "claude", label: "claude", status: "checked", commands: [] },
      {
        provider: "codex",
        label: "codex",
        status: "checked",
        project: "second project",
        commands: [],
      },
    ]);
  });

  it("strips RPC transport wrappers from provider errors", async () => {
    const checks = await checkProviders({
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "a", label: "A", enabled: true },
            { provider: "b", label: "B", enabled: true },
          ],
        }),
      },
      agents: {
        list: async () => ({
          entries: [
            { agent: { id: "a-1", provider: "a", status: "idle" } },
            { agent: { id: "b-1", provider: "b", status: "idle" } },
          ],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
        ref: (id: string) => ({
          commands: async () => {
            if (id === "a-1") {
              throw new Error(
                "Request failed: Agent unavailable requestType=agent.commands code=503",
              );
            }
            return {
              commands: [],
              error: "Request failed: Timed out requestType=agent.commands",
            };
          },
        }),
      },
    } as unknown as PluginPaseoApi);

    expect(checks).toEqual([
      { provider: "a", label: "A", status: "error", error: "Agent unavailable", commands: [] },
      { provider: "b", label: "B", status: "error", error: "Timed out", commands: [] },
    ]);
  });

  it("strips a leading slash from names and treats anything but a skill as a command", async () => {
    const checks = await checkProviders({
      providers: {
        snapshot: async () => ({ entries: [{ provider: "a", label: "A", enabled: true }] }),
      },
      agents: {
        list: async () => ({
          entries: [{ agent: { id: "a-1", provider: "a", status: "idle" } }],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
        ref: () => ({
          commands: async () => ({
            commands: [
              { name: "/review" },
              { name: "review" },
              { name: "/audit", kind: "skill" },
              { name: "fix", kind: "prompt" },
            ],
          }),
        }),
      },
    } as unknown as PluginPaseoApi);

    expect(checks[0]!.commands).toEqual([
      { name: "review", kind: "command" },
      { name: "review", kind: "command" },
      { name: "audit", kind: "skill" },
      { name: "fix", kind: "command" },
    ]);
  });
});

describe("analyzeChecks", () => {
  it("deduplicates identical conflict warnings while keeping command and skill warnings distinct", () => {
    // Two providers with the same label, both checked in the same project.
    const a = { ...checked("Shared", ["review", "review"], "Alpha"), provider: "a" };
    const b = { ...checked("Shared", ["review"], "Alpha"), provider: "b" };
    const analysis = analyzeChecks(
      [{ ...a, commands: [...a.commands, skill("review")] }, b],
      ["review"],
    );
    expect(analysis.warningsByName.get("review")).toEqual([
      "Hides Shared's /review command (checked in Alpha)",
      "Hides Shared's /review skill (checked in Alpha)",
    ]);
    expect(analysis.providers.map((provider) => provider.status.count)).toEqual([1, 1]);
  });
});

describe("conflict report", () => {
  it.each([
    {
      name: "no enabled providers",
      checks: [],
      names: ["review"],
      fresh: { tone: "muted", text: "No enabled providers." },
    },
    {
      name: "errors with none checked",
      checks: [errored("A", "boom")],
      names: [],
      fresh: { tone: "warning", text: "Couldn't check any provider." },
    },
    {
      name: "errors and skipped with none checked",
      checks: [errored("A", "boom"), skipped("B")],
      names: ["review"],
      fresh: {
        tone: "warning",
        text: "Couldn't check any provider. Open an agent, then check again.",
      },
      stale: { tone: "warning", text: "Couldn't check any provider." },
    },
    {
      name: "all skipped",
      checks: [skipped("A"), skipped("B")],
      names: ["review"],
      fresh: {
        tone: "warning",
        text: "No open agents to check. Open an agent, then check again.",
      },
      stale: { tone: "warning", text: "No open agents to check." },
    },
    {
      name: "no runnable commands",
      checks: [checked("A", ["review"]), skipped("B")],
      names: [],
      fresh: { tone: "muted", text: "You have no slash commands to compare." },
    },
    {
      name: "one conflict",
      checks: [checked("A", ["review"]), errored("B")],
      names: ["review", "audit"],
      fresh: {
        tone: "warning",
        indicator: "\u26a0\ufe0e",
        text: "1 of your commands hides a provider command or skill: /review (1 of 2 providers checked).",
      },
    },
    {
      name: "one conflict with all providers checked",
      checks: [checked("A", ["review"]), checked("B", [])],
      names: ["review"],
      fresh: {
        tone: "warning",
        indicator: "\u26a0\ufe0e",
        text: "1 of your commands hides a provider command or skill: /review.",
      },
    },
    {
      name: "distinct conflicts across providers",
      checks: [checked("A", ["audit", "review"]), checked("B", ["review"])],
      names: ["review", "deploy", "audit"],
      fresh: {
        tone: "warning",
        indicator: "\u26a0\ufe0e",
        text: "2 of your commands hide provider commands or skills: /review, /audit.",
      },
    },
    {
      name: "clear with one error",
      checks: [checked("A", []), errored("B"), skipped("C")],
      names: ["review"],
      fresh: {
        tone: "warning",
        text: "No conflicts in checked providers; couldn't check 1 provider.",
      },
    },
    {
      name: "clear with two errors",
      checks: [checked("A", []), errored("B"), errored("C")],
      names: ["review"],
      fresh: {
        tone: "warning",
        text: "No conflicts in checked providers; couldn't check 2 providers.",
      },
    },
    {
      name: "clear with skipped only",
      checks: [checked("A", []), skipped("B")],
      names: ["review"],
      fresh: { tone: "muted", text: "No conflicts in checked providers." },
    },
    {
      name: "all clear",
      checks: [checked("A", ["deploy"]), checked("B", [])],
      names: ["review"],
      fresh: { tone: "success", indicator: "✓", text: "No conflicts." },
      stale: { tone: "muted", text: "No conflicts." },
    },
  ] as { name: string; checks: Check[]; names: string[]; fresh: object; stale?: object }[])(
    "headline: $name",
    ({ checks, names, fresh, stale = fresh }) => {
      expect(analyzeChecks(checks, names).headline).toEqual(fresh);
      expect(analyzeChecks(checks, names, { stale: true }).headline).toEqual(stale);
    },
  );

  it("describes each chip state, fresh and stale", () => {
    const checks: Check[] = [
      {
        ...checked("Claude", ["audit", "review", "audit"], "demo-app"),
        commands: [command("audit"), command("review"), skill("init")],
      },
      checked("OpenCode", ["deploy"], "demo-app"),
      skipped("Antigravity"),
      errored("Codex", "agent unavailable", "demo-app"),
      errored("Gemini", "unknown error"),
    ];
    const chips = (stale: boolean) =>
      analyzeChecks(checks, ["review", "audit"], { stale }).providers.map(
        ({ detail, status, skipped: isSkipped }) => ({ detail, status, skipped: isSkipped }),
      );
    expect(chips(false)).toEqual([
      {
        detail:
          "Claude: conflicts with /review, /audit. Checked 3 commands and skills in demo-app.",
        status: { icon: "TriangleAlert", tone: "warning", count: 2 },
        skipped: false,
      },
      {
        detail: "OpenCode: no conflicts. Checked 1 command in demo-app.",
        status: { icon: "Check", tone: "success" },
        skipped: false,
      },
      {
        detail: "Antigravity: not checked (no open agent). Open an agent, then check again.",
        status: { icon: "Minus", tone: "muted" },
        skipped: true,
      },
      {
        detail: "Codex: couldn't check in demo-app (agent unavailable).",
        status: { icon: "CircleAlert", tone: "warning" },
        skipped: false,
      },
      {
        detail: "Gemini: couldn't check (unknown error).",
        status: { icon: "CircleAlert", tone: "warning" },
        skipped: false,
      },
    ]);
    expect(chips(true).map(({ detail, status }) => ({ detail, status }))).toEqual([
      {
        detail:
          "Claude: conflicts with /review, /audit. Checked 3 commands and skills in demo-app. From the previous check.",
        status: { icon: "TriangleAlert", tone: "warning", count: 2 },
      },
      {
        detail: "OpenCode: no conflicts. Checked 1 command in demo-app. From the previous check.",
        status: { icon: "History", tone: "muted" },
      },
      {
        detail: "Antigravity: not checked (no open agent). From the previous check.",
        status: { icon: "Minus", tone: "muted" },
      },
      {
        detail: "Codex: couldn't check in demo-app (agent unavailable). From the previous check.",
        status: { icon: "CircleAlert", tone: "warning" },
      },
      {
        detail: "Gemini: couldn't check (unknown error). From the previous check.",
        status: { icon: "CircleAlert", tone: "warning" },
      },
    ]);
  });

  it.each([
    { error: "Agent not found.", expected: "Codex: couldn't check (Agent not found)." },
    { error: "Still waiting...", expected: "Codex: couldn't check (Still waiting...)." },
    { error: ".", expected: "Codex: couldn't check (unknown error)." },
    { error: "   ", expected: "Codex: couldn't check (unknown error)." },
    { error: undefined, expected: "Codex: couldn't check (unknown error)." },
  ])("formats provider error $error", ({ error, expected }) => {
    expect(analyzeChecks([errored("Codex", error)], ["review"]).providers[0]!.detail).toBe(
      expected,
    );
  });

  it("describes checked providers when there are no plugin commands, including empty inventories", () => {
    const report = analyzeChecks([checked("Claude", ["review"], "demo-app"), checked("B", [])], []);
    expect(report.providers.map(({ detail, status }) => ({ detail, status }))).toEqual([
      {
        detail: "Claude: checked 1 command in demo-app. You have no slash commands to compare.",
        status: { icon: "Info", tone: "muted" },
      },
      {
        detail: "B: found no commands or skills. You have no slash commands to compare.",
        status: { icon: "Info", tone: "muted" },
      },
    ]);
    expect(analyzeChecks([checked("B", [])], ["review"]).providers[0]!.detail).toBe(
      "B: no conflicts. Found no commands or skills.",
    );
    expect(analyzeChecks([checked("B", [], "demo-app")], ["review"]).providers[0]!.detail).toBe(
      "B: no conflicts. Found no commands or skills in demo-app.",
    );
  });

  it.each([
    {
      name: "nothing checked",
      checks: [skipped("A"), errored("B", "boom", "Beta")],
      note: undefined,
    },
    {
      name: "no project names",
      checks: [checked("A", []), skipped("B")],
      note: "Command lists vary by project, so other projects may differ.",
    },
    {
      name: "one",
      checks: [checked("A", [], "Alpha")],
      note: "Checked in Alpha. Command lists vary by project, so other projects may differ.",
    },
    {
      name: "two",
      checks: [checked("A", [], "Alpha"), checked("B", [], "Beta")],
      note: "Checked in Alpha and Beta. Command lists vary by project, so other projects may differ.",
    },
    {
      name: "three",
      checks: [checked("A", [], "Alpha"), checked("B", [], "Beta"), checked("C", [], "Gamma")],
      note: "Checked in Alpha, Beta, and Gamma. Command lists vary by project, so other projects may differ.",
    },
    {
      name: "shared and missing labels",
      checks: [checked("A", [], "Alpha"), checked("B", []), checked("C", [], "Alpha")],
      note: "Checked in Alpha. Command lists vary by project, so other projects may differ.",
    },
    {
      name: "errors and skipped providers ignored",
      checks: [checked("A", [], "Alpha"), errored("B", "boom", "Beta"), skipped("C")],
      note: "Checked in Alpha. Command lists vary by project, so other projects may differ.",
    },
  ])("project note: $name", ({ checks, note }) => {
    expect(analyzeChecks(checks, ["review"]).projectNote).toBe(note);
  });
});

describe("checkedCount", () => {
  const review = command("review");
  const init = skill("init");

  it.each([
    { commands: [], text: "0 commands and skills" },
    { commands: [review], text: "1 command" },
    { commands: [init], text: "1 skill" },
    { commands: [review, review, review], text: "3 commands" },
    { commands: [init, init], text: "2 skills" },
    { commands: [review, init], text: "2 commands and skills" },
  ])("formats $text", ({ commands, text }) => {
    expect(checkedCount(commands)).toBe(text);
  });
});
