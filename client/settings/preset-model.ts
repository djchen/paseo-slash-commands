// The Settings preset editor's pure logic: which pills show, what they say, the picker options,
// and the notes after an edit. React-free, so it's unit-tested without element trees. The runtime's
// checks live in ../preset.ts; pillState and presetProblem share its missingFields verdict and
// differ only in wording.
import { PRESET_FIELDS, type PresetField } from "../../shared/commands";
import { findModel, missingFields, type CheckedField } from "../preset";
import type { ProviderCatalog, ProvidersSnapshot } from "../provider-catalog";
import { joinList } from "./names";

/**
 * The preset as the editor holds it; an omitted field keeps the new agent's value. "Don't change"
 * is `undefined`, never a sentinel string: `default` can be a real ID.
 */
export type PresetDraft = Partial<Record<PresetField, string>>;

type ReadyProvider = Extract<ProviderCatalog, { status: "ready" }>;
type ProviderEntry = ProvidersSnapshot["entries"][number];

/** The settings host's providers, and the selected provider's catalog. */
export type CatalogState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | ReadyCatalog;

export type ReadyCatalog = {
  status: "ready";
  providers: readonly ProviderEntry[];
  /**
   * What the list says about the selected provider; null without one. While `reading`, only a ready
   * provider is kept.
   */
  selected: ProviderCatalog | null;
  /** The whole list is being read again; until then, `providers` and `selected` are the last ones. */
  reading?: boolean;
  /**
   * Why the list couldn't be read again, when it couldn't. `providers` and `selected` are then from
   * the last good read, which can offer choices but can't say an ID is missing.
   */
  reloadError?: string;
};

/** Each field's visible name on its pill and as its picker's title. */
export const PRESET_FIELD_TITLES: Readonly<Record<PresetField, string>> = {
  provider: "Provider",
  model: "Model",
  mode: "Mode",
  thinking: "Thinking",
};

const DONT_CHANGE = "Don't change";
const NO_PRESET = "No preset";
const PROVIDER_REQUIRED = "paseo-provider is required for a preset";
const THINKING_NEEDS_MODEL =
  "Thinking needs a model. Pick a model, or set thinking to Don't change.";
const CHANGES_NOTHING = "so picking this command in a new agent here changes nothing";

export function hasValues(draft: PresetDraft | null): boolean {
  return draft !== null && PRESET_FIELDS.some((field) => draft[field] !== undefined);
}

/** The selected provider's catalog when it's loaded. An ID is known missing only if it isn't stale. */
function known(catalog: ReadyCatalog): ReadyProvider | null {
  return catalog.selected?.status === "ready" ? catalog.selected : null;
}

/** Whether the list may be out of date, so nothing in it is reported missing. */
const isStale = (catalog: ReadyCatalog) =>
  catalog.reading === true || catalog.reloadError !== undefined;

const isLoading = (catalog: ProviderCatalog) =>
  catalog.status === "unverifiable" && catalog.loading === true;

function providerLabel(catalog: ReadyCatalog, id: string): string {
  return catalog.providers.find((entry) => entry.provider === id)?.label || id;
}

type CatalogModel = ReadyProvider["models"][number];

/**
 * A model's label, with its ID when another model shares the label (OpenCode can list
 * `openai/gpt-5.4` and `gateway/gpt-5.4` both as GPT-5.4).
 */
function modelLabel(models: readonly CatalogModel[], model: CatalogModel): string {
  const label = model.label || model.id;
  return sharedLabels(models).has(label) ? `${label} (${model.id})` : label;
}

/** Each catalog's shared labels, worked out once for its pills and Model picker. */
const sharedLabelCache = new WeakMap<readonly CatalogModel[], ReadonlySet<string>>();

/**
 * The labels that more than one selectable model has, in one pass. Models that can't be picked
 * don't count, and a model listed twice under one ID doesn't share its label with itself.
 */
function sharedLabels(models: readonly CatalogModel[]): ReadonlySet<string> {
  const cached = sharedLabelCache.get(models);
  if (cached) return cached;
  const firstId = new Map<string, string>();
  const shared = new Set<string>();
  for (const model of models) {
    if (model.isSelectable === false) continue;
    const label = model.label || model.id;
    const id = firstId.get(label);
    if (id === undefined) firstId.set(label, model.id);
    else if (id !== model.id) shared.add(label);
  }
  sharedLabelCache.set(models, shared);
  return shared;
}

function selectedModel(draft: PresetDraft, catalog: ReadyCatalog) {
  const ready = known(catalog);
  return ready && draft.model !== undefined ? findModel(ready.models, draft.model) : undefined;
}

/** Which pills render, in order. */
export function visibleFields(draft: PresetDraft, catalog: ReadyCatalog): PresetField[] {
  if (draft.provider === undefined)
    return PRESET_FIELDS.filter((field) => field === "provider" || draft[field] !== undefined);
  const ready = known(catalog);
  const fields: PresetField[] = ["provider", "model"];
  if (draft.mode !== undefined || !ready || ready.modes.length > 0) fields.push("mode");
  if (draft.thinking !== undefined) fields.push("thinking");
  else if (draft.model !== undefined) {
    // Pending, unverifiable, or unavailable: shown (as Don't change), so nothing jumps.
    const model = selectedModel(draft, catalog);
    if (!ready || (model?.thinkingOptions?.length ?? 0) > 0) fields.push("thinking");
  }
  return fields;
}

export interface PillState {
  valueLabel: string;
  /** Shown dashed: the field isn't set. */
  unset: boolean;
  disabled: boolean;
  /** A host problem against a ready catalog: the note's text. */
  warning?: string;
  /** A problem that blocks the preset: the note's text. */
  error?: string;
  /** The problem, briefly, for the pill's accessibility label. */
  problemLabel?: string;
}

function providerPill(value: string | undefined, catalog: ReadyCatalog): PillState {
  if (value === undefined)
    return {
      valueLabel: "Not set",
      unset: true,
      disabled: false,
      error: PROVIDER_REQUIRED,
      problemLabel: "required",
    };
  const selected = isStale(catalog) ? null : catalog.selected;
  const state: PillState = {
    valueLabel: providerLabel(catalog, value),
    unset: false,
    disabled: false,
  };
  if (selected?.status === "unavailable") {
    state.warning = `${selected.message}, ${CHANGES_NOTHING}.`;
    state.problemLabel = "not on this host";
  }
  return state;
}

/** What a field's pill shows. Warnings appear only against a ready catalog. */
export function pillState(
  field: PresetField,
  draft: PresetDraft,
  catalog: ReadyCatalog,
): PillState {
  if (field === "provider") return providerPill(draft.provider, catalog);
  const value = draft[field];
  // Enabled while the provider loads, so a saved ID can still be cleared.
  const disabled = draft.provider === undefined;
  if (field === "thinking" && value !== undefined && !disabled && draft.model === undefined)
    return {
      valueLabel: value,
      unset: false,
      disabled,
      error: THINKING_NEEDS_MODEL,
      problemLabel: "needs a model",
    };
  if (value === undefined) return { valueLabel: DONT_CHANGE, unset: true, disabled };
  const ready = draft.provider === undefined ? null : known(catalog);
  if (!ready) return { valueLabel: value, unset: false, disabled };
  const provider = providerLabel(catalog, draft.provider!);
  const missing = (what: string, owner = provider, another = what): PillState => ({
    valueLabel: value,
    unset: false,
    disabled,
    warning: `${owner} on this host has no ${value} ${what}, ${CHANGES_NOTHING}. Pick another ${another} or remove the preset.`,
    problemLabel: "not on this host",
  });
  if (!isStale(catalog) && missingFields(ready, draft).includes(field)) {
    if (field !== "thinking") return missing(field);
    // Thinking is reported missing only against a model the host has, as the runtime does.
    const model = findModel(ready.models, draft.model!)!;
    return missing("thinking", model.label || model.id, "thinking level");
  }
  return { valueLabel: foundLabel(field, value, ready, draft), unset: false, disabled };
}

/** A pill's label for an ID that isn't missing from `ready`; the raw ID when it has none. */
function foundLabel(
  field: CheckedField,
  value: string,
  ready: ReadyProvider,
  draft: PresetDraft,
): string {
  if (field === "mode") return ready.modes.find((mode) => mode.id === value)?.label || value;
  const model = draft.model === undefined ? undefined : findModel(ready.models, draft.model);
  if (field === "model") return model ? modelLabel(ready.models, model) : value;
  return model?.thinkingOptions?.find((option) => option.id === value)?.label || value;
}

export interface PresetOption {
  /** `undefined` is "Don't change" (or No preset), so no real ID such as `default` collides. */
  value: string | undefined;
  label: string;
  hint?: string;
  /** A saved ID the ready catalog lacks; still selectable so it can be kept. */
  missing?: boolean;
}

/** A field's picker options: the first is Don't change (No preset for Provider). */
export function pickerOptions(
  field: PresetField,
  draft: PresetDraft,
  catalog: ReadyCatalog,
): PresetOption[] {
  const ready = known(catalog);
  const named = (item: { id: string; label?: string }) => ({
    value: item.id,
    label: item.label || item.id,
  });
  let available: PresetOption[];
  let first: PresetOption;
  let checkable = ready !== null;
  if (field === "provider") {
    first = { value: undefined, label: NO_PRESET };
    available = catalog.providers
      .filter((entry) => entry.enabled !== false && entry.status !== "unavailable")
      .map((entry) => named({ id: entry.provider, label: entry.label }));
    checkable = true;
  } else {
    first = { value: undefined, label: DONT_CHANGE, hint: `Keep the new agent's ${field}` };
    if (field === "model") {
      const models = ready?.models ?? [];
      const shared = sharedLabels(models);
      available = models
        .filter((model) => model.isSelectable !== false)
        .map((model) => {
          const option: PresetOption = named(model);
          // A shared label shows the ID, so the choices can be told apart.
          const hints = [shared.has(option.label) ? model.id : undefined];
          if (!model.thinkingOptions?.length) hints.push("No thinking");
          const hint = hints.filter(Boolean).join(", ");
          if (hint) option.hint = hint;
          return option;
        });
    } else if (field === "mode") available = (ready?.modes ?? []).map(named);
    else {
      const model = selectedModel(draft, catalog);
      available = (model?.thinkingOptions ?? []).map(named);
      checkable = model !== undefined;
    }
  }
  const options = [first, ...available];
  const current = draft[field];
  if (current !== undefined && !available.some((option) => option.value === current))
    options.push({
      value: current,
      label: current,
      ...(checkable && !isStale(catalog) ? { missing: true } : {}),
    });
  return options;
}

/** A muted note for a picker whose catalog can't be listed, or null. */
export function pickerNote(
  field: PresetField,
  draft: PresetDraft,
  catalog: ReadyCatalog,
): string | null {
  if (field === "provider") return null;
  if (!catalog.selected || isLoading(catalog.selected)) return "Loading this provider's settings…";
  if (field === "thinking" && draft.model !== undefined && !selectedModel(draft, catalog))
    return "Can't list this model's thinking levels on this host";
  return null;
}

/** Case-insensitive match on label and ID; the first option (Don't change) always stays. */
export function filterOptions(options: readonly PresetOption[], query: string): PresetOption[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...options];
  return options.filter(
    (option, index) =>
      index === 0 ||
      option.label.toLowerCase().includes(needle) ||
      (option.value ?? "").toLowerCase().includes(needle),
  );
}

/** A stable key for an option's value: IDs are never empty, so "" is Don't change. */
export const optionKey = (value: string | undefined): string => value ?? "";

/**
 * The highlighted option's index in the `query`-filtered `options`. A null `key` (no arrow key
 * pressed since the query changed) highlights the first match after Don't change, worked out from
 * the current options, so options that load later still get it. An unlisted key highlights nothing
 * (-1), so Enter can't pick Don't change when a reload drops the highlighted option.
 */
export function highlightedIndex(
  options: readonly PresetOption[],
  key: string | null,
  query = "",
): number {
  if (options.length === 0) return -1;
  if (key === null) return query.trim() && options.length > 1 ? 1 : 0;
  return options.findIndex((option) => optionKey(option.value) === key);
}

/** The key after moving the highlight by `delta`, clamped to the list. */
export function stepHighlight(
  options: readonly PresetOption[],
  key: string | null,
  delta: number,
  query = "",
): string | null {
  if (options.length === 0) return key;
  const index = Math.min(
    Math.max(highlightedIndex(options, key, query) + delta, 0),
    options.length - 1,
  );
  return optionKey(options[index]!.value);
}

/**
 * The draft after setting `field`. Changing the provider clears the rest, since model and mode IDs
 * belong to the provider, and changing the model clears thinking, as the native controls reset
 * them. Filling in a missing provider keeps the file's other IDs. No provider, no preset: `null`
 * (remove the file's preset) when it has one, else `{}`. Returns `draft` itself when nothing
 * changes.
 */
export function applyPick(
  draft: PresetDraft | null,
  field: PresetField,
  picked: string | undefined,
  hasSaved: boolean,
): { next: PresetDraft | null; dropped: PresetField[] } {
  const current = draft ?? {};
  if (field === "provider" && picked === undefined) {
    const next = hasSaved ? null : {};
    if (draft === next || (next !== null && draft !== null && !hasValues(draft)))
      return { next: draft, dropped: [] };
    return { next, dropped: [] };
  }
  if (draft !== null && picked === current[field]) return { next: draft, dropped: [] };
  const next: PresetDraft =
    field === "provider" && current.provider !== undefined ? {} : { ...current };
  if (field === "model") delete next.thinking;
  if (picked === undefined) delete next[field];
  else next[field] = picked;
  const dropped = PRESET_FIELDS.filter(
    (other) => other !== field && current[other] !== undefined && next[other] === undefined,
  );
  return { next, dropped };
}

export const PRESET_REMOVED = "Preset removed.";

/** What an edit reset, for the note under the pills (with Undo), or null. */
export function resetNote(
  prev: PresetDraft | null,
  next: PresetDraft | null,
  dropped: readonly PresetField[],
  catalog: ReadyCatalog | null,
): string | null {
  if (next === null || (hasValues(prev) && !hasValues(next))) return PRESET_REMOVED;
  if (dropped.length === 0) return null;
  if (prev?.provider !== next.provider) {
    const label = catalog ? providerLabel(catalog, next.provider!) : next.provider!;
    return `Changing to ${label} reset the ${joinList(dropped)}.`;
  }
  if (dropped.includes("thinking") && next.model !== undefined && catalog) {
    const model = selectedModel(next, catalog);
    if (model && !model.thinkingOptions?.length)
      return `${model.label || model.id} has no thinking levels, so thinking was removed.`;
  }
  return "Changing the model reset thinking.";
}

type HostNote = {
  field: PresetField | null;
  text: string;
  tone: "error" | "warning" | "muted";
  /** Reading the host again may resolve it. */
  retry?: boolean;
};

/** Says the shown provider list is old because it couldn't be read again, or null. */
export function reloadNote(catalog: ReadyCatalog): HostNote | null {
  if (!catalog.reloadError) return null;
  const text = `Couldn't reload this host's providers, so these choices may be out of date: ${catalog.reloadError}.`;
  return { field: null, text, tone: "warning", retry: true };
}

/**
 * Notes for the visible pills' problems (`field` names the pill each describes), plus the selected
 * provider's catalog error as a muted note when it couldn't be checked. `reloadNote` replaces that
 * one, so there's a single Retry.
 */
export function hostNotes(draft: PresetDraft, catalog: ReadyCatalog): HostNote[] {
  const notes: HostNote[] = [];
  for (const field of visibleFields(draft, catalog)) {
    const state = pillState(field, draft, catalog);
    if (state.error) notes.push({ field, text: state.error, tone: "error" });
    if (state.warning) notes.push({ field, text: state.warning, tone: "warning" });
  }
  const { selected, reloadError } = catalog;
  if (!reloadError && selected?.status === "unverifiable")
    // The editor keeps checking a loading provider by itself.
    notes.push({
      field: null,
      text: `${selected.message}${isLoading(selected) ? "…" : "."}`,
      tone: "muted",
      retry: !isLoading(selected),
    });
  return notes;
}

/** Why the draft's preset can't be saved, if it can't: thinking left over from a file without a model. */
export function presetDraftProblem(draft: PresetDraft | null): string | null {
  return draft !== null &&
    draft.provider !== undefined &&
    draft.thinking !== undefined &&
    draft.model === undefined
    ? THINKING_NEEDS_MODEL
    : null;
}

/** The read-only summary's parts: each set field's title and value. */
export function summaryParts(
  draft: PresetDraft,
  catalog: CatalogState,
): { title: string; value: string }[] {
  return PRESET_FIELDS.filter((field) => draft[field] !== undefined).map((field) => ({
    title: PRESET_FIELD_TITLES[field],
    value:
      catalog.status === "ready" && (field === "provider" || draft.provider !== undefined)
        ? pillState(field, draft, catalog).valueLabel
        : draft[field]!,
  }));
}
