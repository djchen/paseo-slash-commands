import { describe, expect, it } from "vitest";
import { presetProblem, type ProviderCatalog } from "../preset";
import {
  applyPick,
  filterOptions,
  highlightedIndex,
  hostNotes,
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
  ],
} as unknown as ReadyCatalog["providers"][number];
const ready: Ready = { status: "ready", models: MOCK.models!, modes: MOCK.modes! };
const noModes: Ready = { ...ready, modes: [] };

const catalogs = {
  ready: { status: "ready", providers: [MOCK], selected: ready },
  pending: { status: "ready", providers: [MOCK], selected: null, pending: true },
  unverifiable: {
    status: "ready",
    providers: [MOCK],
    selected: {
      status: "unverifiable",
      message: "Couldn't check the mock provider on this host: x",
    },
  },
  unavailable: {
    status: "ready",
    providers: [MOCK],
    selected: { status: "unavailable", message: "The mock provider isn't installed on this host" },
  },
} satisfies Record<string, ReadyCatalog>;

describe("visibleFields", () => {
  it.each([
    // A model the host lacks hides an empty Thinking.
    ["ready", { provider: "mock", model: "gone" }, ["provider", "model", "mode"]],
    // Unknown isn't missing: Thinking shows (as Don't change) while the catalog can't say.
    ["unavailable", { provider: "mock", model: "x" }, ["provider", "model", "mode", "thinking"]],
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
  it("checks thinking only against a model the host has, and needs one once a provider is set", () => {
    const missing = { provider: "mock", model: "ten", thinking: "max" };
    expect(pillState("thinking", missing, catalogs.ready).warning).toBe(
      "10s on this host has no max thinking, so picking this command in a new agent here changes nothing. Pick another thinking level or remove the preset.",
    );
    expect(presetProblem(ready, missing)).toBe("mock on this host has no thinking max");
    const unknownModel = { provider: "mock", model: "gone", thinking: "max" };
    expect(pillState("thinking", unknownModel, catalogs.ready).warning).toBeUndefined();
    expect(presetProblem(ready, unknownModel)).toBe("mock on this host has no model gone");
    expect(presetDraftProblem({ provider: "mock", thinking: "high" })).toBe(
      "Thinking needs a model. Pick a model, or set thinking to Don't change.",
    );
    expect(presetDraftProblem({ thinking: "high" })).toBeNull();
    expect(presetDraftProblem(null)).toBeNull();
  });

  it("warns about an unavailable provider but not its IDs, and only notes an unverifiable one", () => {
    expect(pillState("provider", { provider: "mock" }, catalogs.unavailable).warning).toBe(
      "The mock provider isn't installed on this host, so picking this command in a new agent here changes nothing.",
    );
    const draft = { provider: "mock", model: "gone", mode: "plan" };
    expect(pillState("model", draft, catalogs.unavailable).warning).toBeUndefined();
    expect(pillState("mode", draft, catalogs.unavailable).warning).toBeUndefined();
    expect(hostNotes(draft, catalogs.unverifiable)).toEqual([
      { field: null, text: "Couldn't check the mock provider on this host: x.", tone: "muted" },
    ]);
  });
});

describe("pickerOptions", () => {
  it("marks a saved provider the host lacks while its catalog loads, but not a saved model", () => {
    expect(pickerOptions("provider", { provider: "off" }, catalogs.pending).at(-1)).toEqual({
      value: "off",
      label: "off",
      missing: true,
    });
    expect(pickerOptions("model", { provider: "mock", model: "gone" }, catalogs.pending)).toEqual([
      { value: undefined, label: "Don't change", hint: "Keep the new agent's model" },
      { value: "gone", label: "gone" },
    ]);
  });
});

describe("mode icons, descriptions, and unattended modes", () => {
  const modes = [
    { id: "plan", label: "Plan", description: "  Reads\n  only ", icon: " Shield " },
    { id: "blank", label: "Blank", description: " \n ", icon: " " },
    { id: "bypass", label: "Bypass", icon: "ShieldAlert", isUnattended: true },
    { id: "full", label: "Full", description: "No prompts", isUnattended: true },
    {
      id: "asks",
      label: "Asks",
      icon: "ShieldPlus",
      colorTier: "dangerous",
      isUnattended: false,
    },
    { id: "load-test", label: "Load Test", icon: "ShieldOff", colorTier: "dangerous" },
  ] as unknown as Ready["modes"];
  const selected: Ready = { ...ready, modes };
  const catalog: ReadyCatalog = { ...catalogs.ready, selected };
  const pill = (mode: string, from: ReadyCatalog = catalog) =>
    pillState("mode", { provider: "mock", mode }, from);

  it("lists each mode's collapsed description, icon, and strict unattended flag", () => {
    expect(pickerOptions("mode", { provider: "mock" }, catalog)).toEqual([
      { value: undefined, label: "Don't change", hint: "Keep the new agent's mode" },
      { value: "plan", label: "Plan", hint: "Reads only", icon: "Shield", unattended: false },
      { value: "blank", label: "Blank", unattended: false },
      { value: "bypass", label: "Bypass", icon: "ShieldAlert", unattended: true },
      { value: "full", label: "Full", hint: "No prompts", icon: "ShieldOff", unattended: true },
      { value: "asks", label: "Asks", icon: "ShieldPlus", unattended: false },
      { value: "load-test", label: "Load Test", icon: "ShieldOff", unattended: false },
    ]);
  });

  it("marks the pill and summary without reporting a problem", () => {
    const base = { unset: false, disabled: false, unattended: false };
    expect(pill("plan")).toEqual({ ...base, valueLabel: "Plan", icon: "Shield" });
    expect(pill("blank")).toEqual({ ...base, valueLabel: "Blank" });
    expect(pill("full")).toEqual({
      ...base,
      valueLabel: "Full",
      icon: "ShieldOff",
      unattended: true,
    });
    expect(pill("asks").unattended).toBe(false);
    expect(pill("load-test")).toEqual({
      ...base,
      valueLabel: "Load Test",
      icon: "ShieldOff",
    });
    const draft = { provider: "mock", mode: "bypass" };
    expect(hostNotes(draft, catalog)).toEqual([]);
    expect(summaryParts(draft, catalog)).toEqual([
      { title: "Provider", value: "Mock" },
      { title: "Mode", value: "Bypass", unattended: true },
    ]);
  });

  it("marks nothing for an unset or missing mode", () => {
    const unset = pillState("mode", { provider: "mock" }, catalog);
    const missing = pill("gone");
    for (const state of [unset, missing]) {
      expect(state).not.toHaveProperty("icon");
      expect(state).not.toHaveProperty("unattended");
    }
    expect(missing.warning).toContain("has no gone mode");
    expect(missing.problemLabel).toBe("not on this host");
    expect(pickerOptions("mode", { provider: "mock", mode: "gone" }, catalog).at(-1)).toEqual({
      value: "gone",
      label: "gone",
      missing: true,
    });
  });

  it("marks nothing until the provider's catalog is known", () => {
    // Pending with the previous read still attached: its modes aren't current.
    const pending: ReadyCatalog = { ...catalog, pending: true };
    for (const from of [pending, catalogs.unavailable, catalogs.unverifiable]) {
      expect(pill("bypass", from)).not.toHaveProperty("icon");
      expect(pill("bypass", from)).not.toHaveProperty("unattended");
    }
    const summary = [
      { title: "Provider", value: "mock" },
      { title: "Mode", value: "bypass" },
    ];
    const draft = { provider: "mock", mode: "bypass" };
    expect(summaryParts(draft, { status: "loading" })).toEqual(summary);
    expect(summaryParts(draft, { status: "error", message: "x" })).toEqual(summary);
    expect(summaryParts({ mode: "bypass" }, catalog)).toEqual([summary[1]]);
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

  it("count unlabeled IDs and every selectable sharer, but not a model listed twice", () => {
    const shared: ReadyCatalog = {
      ...catalog,
      selected: {
        ...ready,
        models: [
          { provider: "opencode", id: "a", label: "Same", thinkingOptions: [] },
          { provider: "opencode", id: "b", label: "Same", thinkingOptions: [] },
          { provider: "opencode", id: "c", label: "Same", thinkingOptions: [] },
          // Its ID matches another model's label once there's no label of its own.
          { provider: "opencode", id: "Plain", thinkingOptions: [] },
          { provider: "opencode", id: "plain-2", label: "Plain", thinkingOptions: [] },
          // Listed twice under one ID: one model, so its label isn't ambiguous.
          { provider: "opencode", id: "twice", label: "Twice", thinkingOptions: [] },
          { provider: "opencode", id: "twice", label: "Twice", thinkingOptions: [] },
          // Only one selectable Hidden.
          { provider: "opencode", id: "hidden-1", label: "Hidden", isSelectable: false },
          { provider: "opencode", id: "hidden-2", label: "Hidden", isSelectable: false },
          { provider: "opencode", id: "hidden-3", label: "Hidden", thinkingOptions: [] },
        ] as Ready["models"],
      },
    };
    expect(
      pickerOptions("model", { provider: "mock" }, shared)
        .slice(1)
        .map((option) => option.hint),
    ).toEqual([
      "a, No thinking",
      "b, No thinking",
      "c, No thinking",
      "Plain, No thinking",
      "plain-2, No thinking",
      "No thinking",
      "No thinking",
      "No thinking",
    ]);
    const pill = (model: string) =>
      pillState("model", { provider: "mock", model }, shared).valueLabel;
    expect(pill("c")).toBe("Same (c)");
    expect(pill("Plain")).toBe("Plain (Plain)");
    expect(pill("twice")).toBe("Twice");
    expect(pill("hidden-3")).toBe("Hidden");
  });
});

describe("filterOptions", () => {
  const options = pickerOptions("model", { provider: "mock" }, catalogs.ready);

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

  it("names only the fields a change reset", () => {
    const toFive = applyPick(full, "model", "five", true);
    expect(resetNote(full, toFive.next, toFive.dropped, catalogs.pending)).toBe(
      "Changing the model reset thinking.",
    );
    expect(resetNote(full, full, [], catalogs.ready)).toBeNull();
    const draft = { provider: "other", mode: "plan" };
    const { next, dropped } = applyPick(draft, "provider", "mock", true);
    expect(resetNote(draft, next, dropped, catalogs.ready)).toBe(
      "Changing to Mock reset the mode.",
    );
  });

  it("returns the draft itself when nothing changes", () => {
    expect(applyPick(full, "mode", "load-test", true).next).toBe(full);
    const removed = null;
    expect(applyPick(removed, "provider", undefined, true).next).toBe(removed);
    const blank: PresetDraft = {};
    expect(applyPick(blank, "provider", undefined, false).next).toBe(blank);
  });

  it("removes the file's preset with null, and starts over on a provider pick", () => {
    expect(applyPick(full, "provider", undefined, true).next).toBeNull();
    expect(applyPick(full, "provider", undefined, false).next).toEqual({});
    expect(applyPick(null, "provider", "mock", true).next).toEqual({ provider: "mock" });
  });
});
