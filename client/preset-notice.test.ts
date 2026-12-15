import { describe, expect, it, vi } from "vitest";
import type { Command } from "../shared/commands";
import type { PresetDifference, ProviderCatalog } from "./preset";
import {
  catalogNeeded,
  createPresetSends,
  describeDifferences,
  presetWarning,
  sentSummary,
  warningKey,
  warningLabel,
  warningSummary,
  type PresetWarning,
} from "./preset-notice";
import { cmd } from "../test/fixtures";

const PRESET = { provider: "mock", model: "ten-second-stream", thinking: "low" };
const withPreset = (
  values: Record<string, string> = PRESET,
  errors: { field: "provider" | "model" | "mode" | "thinking"; message: string }[] = [],
): Command => ({ ...cmd("review", "Review $ARGUMENTS"), preset: { values, errors } });
const agent = (
  settings: Partial<Record<"provider" | "model" | "mode" | "thinking", string | null>> = {},
) => ({
  provider: "mock",
  model: "ten-second-stream",
  mode: null,
  thinking: "low",
  options: {},
  metadata: {},
  ...settings,
});
const CATALOG = {
  status: "ready",
  entry: { provider: "mock", defaultModeId: "load-test" },
  modes: [],
  models: [
    { provider: "mock", id: "ten-second-stream", label: "10s", isDefault: true },
    { provider: "mock", id: "five-minute-stream", label: "5m" },
  ],
} as unknown as ProviderCatalog;

describe("presetWarning", () => {
  it("says nothing without a preset, for a matching agent, or before Paseo loads the agent", () => {
    expect(presetWarning(null, agent(), null)).toBeNull();
    expect(presetWarning(cmd("review"), agent(), null)).toBeNull();
    expect(presetWarning(withPreset(), agent(), null)).toBeNull();
    expect(presetWarning(withPreset(), agent({ provider: null }), null)).toBeNull();
    expect(presetWarning(withPreset(), null, null)).toBeNull();
  });

  it("lists the settings that differ", () => {
    const command = withPreset();
    expect(
      presetWarning(command, agent({ model: "five-minute-stream", thinking: "high" }), null),
    ).toEqual({
      kind: "mismatch",
      command,
      preset: PRESET,
      differences: [
        { field: "model", actual: "five-minute-stream" },
        { field: "thinking", actual: "high" },
      ],
    });
    expect(presetWarning(command, agent({ provider: "claude" }), null)).toMatchObject({
      differences: [{ field: "provider", actual: "claude" }],
    });
  });

  it("warns about a preset with errors whatever the agent", () => {
    const command = withPreset({ model: "x" }, [{ field: "provider", message: "required" }]);
    expect(presetWarning(command, null, null)).toEqual({ kind: "errors", command });
  });

  it("resolves defaults from the catalog, holding back unconfirmed ones while it loads", () => {
    const command = withPreset({ provider: "mock", model: "ten-second-stream" });
    const usesDefault = agent({ model: null });
    expect(catalogNeeded(command, usesDefault)).toBe("mock");
    expect(catalogNeeded(command, agent())).toBeNull();
    expect(presetWarning(command, usesDefault, "loading")).toBeNull();
    // The default model is the preset's.
    expect(presetWarning(command, usesDefault, CATALOG)).toBeNull();
    expect(
      presetWarning(
        withPreset({ provider: "mock", model: "five-minute-stream" }),
        usesDefault,
        CATALOG,
      ),
    ).toMatchObject({ differences: [{ field: "model", actual: "ten-second-stream" }] });
    const unverifiable = { status: "unverifiable", message: "offline" } as const;
    expect(presetWarning(command, usesDefault, unverifiable)).toMatchObject({
      differences: [{ field: "model", actual: null }],
    });
  });
});

it("describes each difference, and an unconfirmed default", () => {
  expect(
    describeDifferences(PRESET, [
      { field: "model", actual: "five-minute-stream" },
      { field: "thinking", actual: null },
    ]),
  ).toBe(
    "model ten-second-stream (agent: five-minute-stream), thinking low (agent: default (unknown))",
  );
});

it("summarizes a warning", () => {
  const warning = presetWarning(withPreset(), agent({ thinking: "high" }), null)!;
  expect(warningSummary(warning)).toBe(
    "/review will use this agent's settings. Its preset differs: thinking low (agent: high).",
  );
  expect(warningSummary({ kind: "errors", command: withPreset() })).toBe(
    "/review will use this agent's settings. Its preset has errors.",
  );
});

it("calls a warning unverified only when no difference is confirmed", () => {
  const confirmed: PresetDifference = { field: "model", actual: "five-minute-stream" };
  const unverified: PresetDifference = { field: "thinking", actual: null };
  const cases: [PresetDifference[], string, string][] = [
    [[confirmed], "Preset differs", "Its preset differs"],
    [[unverified], "Preset unverified", "Couldn't verify the agent's defaults"],
    [[confirmed, unverified], "Preset differs", "Its preset differs"],
  ];
  for (const [differences, label, problem] of cases) {
    const warning: PresetWarning = {
      kind: "mismatch",
      command: withPreset(),
      preset: PRESET,
      differences,
    };
    const details = `${problem}: ${describeDifferences(PRESET, differences)}.`;
    expect(warningLabel(warning)).toBe(label);
    expect(warningSummary(warning)).toBe(`/review will use this agent's settings. ${details}`);
    expect(sentSummary(warning)).toBe(`/review ran with this agent's settings. ${details}`);
  }
});

it("keys a warning by the command's revision and the agent's settings", () => {
  const command = withPreset();
  const warning = presetWarning(command, agent({ thinking: "high" }), null)!;
  const key = warningKey(warning, agent({ thinking: "high" }));
  expect(warningKey(warning, agent({ thinking: "high" }))).toBe(key);
  expect(warningKey(warning, agent({ thinking: "medium" }))).not.toBe(key);
  expect(warningKey({ ...warning, command: { ...command, revision: "r2" } }, agent())).not.toBe(
    warningKey(warning, agent()),
  );
});

describe("createPresetSends", () => {
  const send = {
    hostId: "h1",
    agentId: "a1",
    command: withPreset(),
    agent: agent(),
    cwd: "/repo",
  };

  it("stops at the first listener that handles a send", () => {
    const sends = createPresetSends();
    const first = vi.fn(() => true);
    const second = vi.fn(() => true);
    sends.subscribe(first);
    const unsubscribe = sends.subscribe(second);
    sends.emit(send);
    expect(first).toHaveBeenCalledExactlyOnceWith(send);
    expect(second).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("never throws after a send, and a throwing listener doesn't stop the next", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sends = createPresetSends();
    sends.subscribe(() => {
      throw new Error("toast unavailable");
    });
    const next = vi.fn(() => true);
    sends.subscribe(next);
    expect(() => sends.emit(send)).not.toThrow();
    expect(next).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      "[slash-commands] couldn't report /review's preset:",
      expect.any(Error),
    );
    warn.mockRestore();
  });
});
