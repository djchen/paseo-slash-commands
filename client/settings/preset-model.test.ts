import { describe, expect, it } from "vitest";
import { presetProblem, type ProviderCatalog } from "../preset";
import {
  applyPick,
  filterOptions,
  highlightedIndex,
  hostNotes,
  optionRowMetrics,
  pickerNote,
  pickerOptions,
  pillState,
  presetDraftProblem,
  resetNote,
  stepHighlight,
  summaryParts,
  visibleFields,
  type PresetDraft,
  type ReadyCatalog,
} from "./preset-model";

type Ready = Extract<ProviderCatalog, { status: "ready" }>;

const MOCK = {
  provider: "mock",
  label: "Mock",
  enabled: true,
  status: "ready",
  modes: [
    { id: "default", label: "Default" },
    { id: "load-test", label: "Load Test" },
  ],
  models: [
    { provider: "mock", id: "five", label: "5m", isDefault: true },
    {
      provider: "mock",
      id: "ten",
      label: "10s",
      thinkingOptions: [
        { id: "default", label: "Default" },
        { id: "high", label: "High" },
      ],
    },
    { provider: "mock", id: "hidden", label: "Hidden", isSelectable: false },
  ],
} as unknown as Ready["entry"];
const OFF = { provider: "off", label: "Off", enabled: false, status: "ready" } as Ready["entry"];
const ready: Ready = { status: "ready", entry: MOCK, models: MOCK.models!, modes: MOCK.modes! };
const noModes: Ready = { ...ready, modes: [] };

const catalogs = {
  ready: { status: "ready", providers: [MOCK, OFF], selected: ready },
  pending: { status: "ready", providers: [MOCK, OFF], selected: null, pending: true },
  unverifiable: {
    status: "ready",
    providers: [MOCK, OFF],
    selected: {
      status: "unverifiable",
      message: "Couldn't check the mock provider on this host: x",
    },
  },
  unavailable: {
    status: "ready",
    providers: [MOCK, OFF],
    selected: { status: "unavailable", message: "The mock provider isn't installed on this host" },
  },
  none: { status: "ready", providers: [MOCK, OFF], selected: null },
} satisfies Record<string, ReadyCatalog>;

describe("visibleFields", () => {
  it("shows only set fields beside an unset provider", () => {
    expect(visibleFields({ model: "x" }, catalogs.none)).toEqual(["provider", "model"]);
    expect(visibleFields({ thinking: "high" }, catalogs.none)).toEqual(["provider", "thinking"]);
  });

  it.each([
    ["ready", { provider: "mock", model: "ten" }, ["provider", "model", "mode", "thinking"]],
    // A model without thinking levels hides Thinking; one the host lacks hides an empty one too.
    ["ready", { provider: "mock", model: "five" }, ["provider", "model", "mode"]],
    ["ready", { provider: "mock", model: "gone" }, ["provider", "model", "mode"]],
    ["ready", { provider: "mock" }, ["provider", "model", "mode"]],
    // Unknown isn't missing: Thinking shows (as Don't change) while the catalog can't say.
    ["pending", { provider: "mock", model: "five" }, ["provider", "model", "mode", "thinking"]],
    ["unverifiable", { provider: "mock", model: "x" }, ["provider", "model", "mode", "thinking"]],
    ["unavailable", { provider: "mock", model: "x" }, ["provider", "model", "mode", "thinking"]],
    // A set value always shows, so it can be cleared.
    [
      "ready",
      { provider: "mock", model: "five", thinking: "high" },
      ["provider", "model", "mode", "thinking"],
    ],
  ] as const)("%s %j → %j", (state, draft, fields) => {
    expect(visibleFields(draft, catalogs[state])).toEqual(fields);
  });

  it("hides Mode only when a ready catalog lists none and the draft has none", () => {
    const catalog = { ...catalogs.ready, selected: noModes };
    expect(visibleFields({ provider: "mock" }, catalog)).toEqual(["provider", "model"]);
    expect(visibleFields({ provider: "mock", mode: "plan" }, catalog)).toContain("mode");
    expect(visibleFields({ provider: "mock" }, catalogs.pending)).toContain("mode");
  });
});

describe("pillState", () => {
  it("labels values from the catalog and marks unset fields", () => {
    const draft = { provider: "mock", model: "ten", mode: "load-test", thinking: "high" };
    expect(
      (["provider", "model", "mode", "thinking"] as const).map(
        (field) => pillState(field, draft, catalogs.ready).valueLabel,
      ),
    ).toEqual(["Mock", "10s", "Load Test", "High"]);
    expect(pillState("mode", { provider: "mock" }, catalogs.ready)).toEqual({
      valueLabel: "Don't change",
      unset: true,
      disabled: false,
    });
  });

  it("shows a missing provider as a required error, and disables the rest neutrally", () => {
    expect(pillState("provider", { model: "gone" }, catalogs.ready)).toMatchObject({
      valueLabel: "Not set",
      unset: true,
      error: "paseo-provider is required for a preset",
    });
    expect(pillState("model", { model: "gone" }, catalogs.ready)).toEqual({
      valueLabel: "gone",
      unset: false,
      disabled: true,
    });
  });

  it("disables all but Provider while the provider's settings load", () => {
    const draft = { provider: "mock", model: "ten", mode: "load-test", thinking: "high" };
    expect(
      (["provider", "model", "mode", "thinking"] as const).map(
        (field) => pillState(field, draft, catalogs.pending).disabled,
      ),
    ).toEqual([false, true, true, true]);
    expect(pillState("mode", draft, catalogs.ready).disabled).toBe(false);
  });

  it("warns about IDs a ready catalog lacks, and only then", () => {
    const draft = { provider: "mock", model: "gone", mode: "plan" };
    expect(pillState("model", draft, catalogs.ready).warning).toBe(
      "Mock on this host has no gone model, so picking this command in a new agent here changes nothing. Pick another model or remove the preset.",
    );
    expect(pillState("mode", draft, catalogs.ready).warning).toBe(
      "Mock on this host has no plan mode, so picking this command in a new agent here changes nothing. Pick another mode or remove the preset.",
    );
    for (const state of ["pending", "unverifiable", "unavailable"] as const) {
      expect(pillState("model", draft, catalogs[state]).warning).toBeUndefined();
      expect(pillState("mode", draft, catalogs[state]).warning).toBeUndefined();
    }
  });

  it("checks thinking only against a model the host has, as the runtime does", () => {
    const missing = { provider: "mock", model: "ten", thinking: "max" };
    expect(pillState("thinking", missing, catalogs.ready).warning).toBe(
      "10s on this host has no max thinking, so picking this command in a new agent here changes nothing. Pick another thinking level or remove the preset.",
    );
    expect(presetProblem(ready, missing)).toBe("mock on this host has no thinking max");
    const unknownModel = { provider: "mock", model: "gone", thinking: "max" };
    expect(pillState("thinking", unknownModel, catalogs.ready).warning).toBeUndefined();
    expect(presetProblem(ready, unknownModel)).toBe("mock on this host has no model gone");
  });

  it("matches the runtime's verdict on every field", () => {
    const drafts = [
      { provider: "mock", model: "ten", mode: "default", thinking: "default" },
      { provider: "mock", model: "hidden" },
      { provider: "mock", mode: "plan" },
      { provider: "mock", model: "five", thinking: "high" },
    ];
    for (const draft of drafts) {
      const warned = hostNotes(draft, catalogs.ready).some((note) => note.tone === "warning");
      expect(warned).toBe(presetProblem(ready, draft) !== null);
    }
  });

  it("warns about an unavailable provider", () => {
    expect(pillState("provider", { provider: "mock" }, catalogs.unavailable).warning).toBe(
      "The mock provider isn't installed on this host, so picking this command in a new agent here changes nothing.",
    );
  });

  it("errs on thinking without a model", () => {
    const draft = { provider: "mock", thinking: "high" };
    expect(pillState("thinking", draft, catalogs.ready)).toMatchObject({
      error: "Thinking needs a model. Pick a model, or set thinking to Don't change.",
    });
    expect(presetDraftProblem(draft)).toBe(
      "Thinking needs a model. Pick a model, or set thinking to Don't change.",
    );
    expect(presetDraftProblem(null)).toBeNull();
    expect(presetDraftProblem({ thinking: "high" })).toBeNull();
  });
});

describe("pickerOptions", () => {
  it("offers installed, enabled providers and preserves an unavailable saved ID", () => {
    const catalog: ReadyCatalog = {
      ...catalogs.none,
      providers: [
        MOCK,
        OFF,
        { provider: "missing", label: "Missing", enabled: true, status: "unavailable" },
      ],
    };
    expect(pickerOptions("provider", {}, catalog)).toEqual([
      { value: undefined, label: "No preset" },
      { value: "mock", label: "Mock" },
    ]);
    expect(pickerOptions("provider", { provider: "missing" }, catalog)).toContainEqual({
      value: "missing",
      label: "missing",
      missing: true,
    });
  });

  it("keeps a catalog Default apart from Don't change", () => {
    const draft = { provider: "mock", model: "ten" };
    expect(pickerOptions("mode", draft, catalogs.ready)).toEqual([
      { value: undefined, label: "Don't change", hint: "Keep the new agent's mode" },
      { value: "default", label: "Default" },
      { value: "load-test", label: "Load Test" },
    ]);
    expect(pickerOptions("thinking", draft, catalogs.ready).map((option) => option.value)).toEqual([
      undefined,
      "default",
      "high",
    ]);
  });

  it("hints at models without thinking and skips unselectable ones", () => {
    expect(pickerOptions("model", { provider: "mock" }, catalogs.ready)).toEqual([
      { value: undefined, label: "Don't change", hint: "Keep the new agent's model" },
      { value: "five", label: "5m", hint: "No thinking" },
      { value: "ten", label: "10s" },
    ]);
  });

  it("keeps a saved ID the host lacks, marked only against a ready catalog", () => {
    const draft = { provider: "mock", model: "gone" };
    expect(pickerOptions("model", draft, catalogs.ready).at(-1)).toEqual({
      value: "gone",
      label: "gone",
      missing: true,
    });
    expect(pickerOptions("model", draft, catalogs.pending)).toEqual([
      { value: undefined, label: "Don't change", hint: "Keep the new agent's model" },
      { value: "gone", label: "gone" },
    ]);
    expect(pickerOptions("provider", { provider: "off" }, catalogs.none).at(-1)).toEqual({
      value: "off",
      label: "off",
      missing: true,
    });
  });

  it("notes why thinking levels can't be listed", () => {
    const draft = { provider: "mock", model: "x" };
    expect(pickerNote("thinking", draft, catalogs.unverifiable)).toBe(
      "Can't list this model's thinking levels on this host",
    );
    expect(pickerNote("thinking", { provider: "mock", model: "ten" }, catalogs.ready)).toBeNull();
    expect(pickerOptions("thinking", draft, catalogs.unverifiable)).toHaveLength(1);
  });
});

describe("models that share a label", () => {
  const models = [
    { provider: "opencode", id: "openai/gpt-5.4", label: "GPT-5.4" },
    { provider: "opencode", id: "gateway/gpt-5.4", label: "GPT-5.4", thinkingOptions: [] },
    { provider: "opencode", id: "other", label: "Other" },
    // Not listed, so it doesn't make Other ambiguous.
    { provider: "opencode", id: "other-hidden", label: "Other", isSelectable: false },
  ] as Ready["models"];
  const catalog: ReadyCatalog = {
    status: "ready",
    providers: [MOCK],
    selected: { ...ready, models },
  };

  it("show their IDs in the picker and on the pill", () => {
    expect(pickerOptions("model", { provider: "mock" }, catalog).slice(1)).toEqual([
      { value: "openai/gpt-5.4", label: "GPT-5.4", hint: "openai/gpt-5.4, No thinking" },
      { value: "gateway/gpt-5.4", label: "GPT-5.4", hint: "gateway/gpt-5.4, No thinking" },
      { value: "other", label: "Other", hint: "No thinking" },
    ]);
    const pill = (model: string) =>
      pillState("model", { provider: "mock", model }, catalog).valueLabel;
    expect(pill("gateway/gpt-5.4")).toBe("GPT-5.4 (gateway/gpt-5.4)");
    expect(pill("other")).toBe("Other");
  });
});

describe("filterOptions", () => {
  const options = pickerOptions("model", { provider: "mock" }, catalogs.ready);

  it("matches labels and IDs case-insensitively, keeping Don't change", () => {
    expect(filterOptions(options, "")).toEqual(options);
    expect(filterOptions(options, "10S").map((option) => option.value)).toEqual([undefined, "ten"]);
    expect(filterOptions(options, "fiv").map((option) => option.value)).toEqual([
      undefined,
      "five",
    ]);
    expect(filterOptions(options, "zzz").map((option) => option.value)).toEqual([undefined]);
  });

  it("steps a value-keyed highlight within bounds", () => {
    expect(stepHighlight(options, null, 1)).toBe("five");
    expect(stepHighlight(options, "ten", 1)).toBe("ten");
    expect(stepHighlight(options, "five", -1)).toBe("");
    // With a query and no arrow key yet, stepping starts from the first match.
    expect(stepHighlight(filterOptions(options, "e"), null, 1, "e")).toBe("ten");
  });

  it("highlights a query's first match from the current options, not the ones it was typed against", () => {
    const draft = { provider: "mock" };
    const loading = filterOptions(pickerOptions("model", draft, catalogs.pending), "fiv");
    expect(highlightedIndex(loading, null, "fiv")).toBe(0);
    const loaded = filterOptions(pickerOptions("model", draft, catalogs.ready), "fiv");
    expect(loaded[highlightedIndex(loaded, null, "fiv")]!.value).toBe("five");
    expect(highlightedIndex(loaded, null, "")).toBe(0);
  });
});

describe("applyPick and resetNote", () => {
  const full = { provider: "mock", model: "ten", mode: "load-test", thinking: "high" };

  it("clears the rest on a provider change", () => {
    const { next, dropped } = applyPick(full, "provider", "other", true);
    expect(next).toEqual({ provider: "other" });
    expect(dropped).toEqual(["model", "mode", "thinking"]);
    expect(resetNote(full, next, dropped, catalogs.ready)).toBe(
      "Changing to other reset the model, mode and thinking.",
    );
    const partial = applyPick({ provider: "other", mode: "plan" }, "provider", "mock", true);
    expect(
      resetNote({ provider: "other", mode: "plan" }, partial.next, partial.dropped, catalogs.ready),
    ).toBe("Changing to Mock reset the mode.");
  });

  it("fills in a missing provider without dropping the rest", () => {
    expect(applyPick({ model: "gone" }, "provider", "mock", true)).toEqual({
      next: { provider: "mock", model: "gone" },
      dropped: [],
    });
  });

  it("clears thinking on a model change, saying why", () => {
    const toFive = applyPick(full, "model", "five", true);
    expect(toFive).toEqual({
      next: { provider: "mock", model: "five", mode: "load-test" },
      dropped: ["thinking"],
    });
    expect(resetNote(full, toFive.next, toFive.dropped, catalogs.ready)).toBe(
      "5m has no thinking levels, so thinking was removed.",
    );
    expect(resetNote(full, toFive.next, toFive.dropped, catalogs.pending)).toBe(
      "Changing the model reset thinking.",
    );
    expect(resetNote(full, full, [], catalogs.ready)).toBeNull();
  });

  it("returns the draft itself when nothing changes", () => {
    expect(applyPick(full, "mode", "load-test", true).next).toBe(full);
    const removed = null;
    expect(applyPick(removed, "provider", undefined, true).next).toBe(removed);
    const blank: PresetDraft = {};
    expect(applyPick(blank, "provider", undefined, false).next).toBe(blank);
  });

  it("removes the file's preset with null, even one whose values all failed to parse", () => {
    expect(applyPick(full, "provider", undefined, true).next).toBeNull();
    expect(applyPick({}, "provider", undefined, true).next).toBeNull();
    expect(applyPick(full, "provider", undefined, false).next).toEqual({});
    expect(resetNote(full, null, [], catalogs.ready)).toBe("Preset removed.");
    expect(resetNote({}, null, [], catalogs.ready)).toBe("Preset removed.");
    expect(resetNote(full, {}, [], catalogs.ready)).toBe("Preset removed.");
    // Picking a provider while removal is pending starts over.
    expect(applyPick(null, "provider", "mock", true).next).toEqual({ provider: "mock" });
  });
});

describe("hostNotes", () => {
  it("notes an unverifiable catalog in muted text, without warnings", () => {
    expect(hostNotes({ provider: "mock", model: "gone" }, catalogs.unverifiable)).toEqual([
      { field: null, text: "Couldn't check the mock provider on this host: x.", tone: "muted" },
    ]);
  });
});

it("summarizes with catalog labels when it can", () => {
  const draft = { provider: "mock", model: "ten" };
  expect(summaryParts(draft, catalogs.ready)).toEqual([
    { title: "Provider", value: "Mock" },
    { title: "Model", value: "10s" },
  ]);
  expect(summaryParts(draft, { status: "loading" })).toEqual([
    { title: "Provider", value: "mock" },
    { title: "Model", value: "ten" },
  ]);
});

it("sizes Model rows for a label and a hint, at least 44 px", () => {
  expect(optionRowMetrics(1, 1)).toEqual({ label: 18, hint: 16, row: 48 });
  expect(optionRowMetrics(0.7, 1).row).toBe(44);
  expect(optionRowMetrics(1.5, 1.3).row).toBe(Math.ceil((7 + 27 + 24 + 7) * 1.3));
});
