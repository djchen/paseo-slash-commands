import {
  Children,
  createElement,
  useDeferredValue,
  useRef,
  type ReactElement,
  type ReactNode,
} from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SnapshotSchema, type Command, type Snapshot } from "../../shared/commands";
import { deriveArgumentHint, usesShellBlocks } from "../../shared/template";
import { loadNotice, type CommandStoreState } from "../command-store";
import { CommandEditor, draftOf, type EditorTarget } from "./command-editor";
import { useTemplateFind } from "./find-bar";
import { findMatches } from "./template-find";
import { PresetEditor } from "./preset-editor";
import { PresetPicker } from "./preset-picker";
import { filterOptions } from "./preset-model";
import { samplePreview } from "./sample-preview";
import { SlashCommandsSettings } from "./command-list";
import { ANNOUNCE_DELAY_MS, type Theme } from "./ui";
import {
  cmd,
  controlIn,
  createMemoElements,
  deferred,
  flatStyle,
  elements as walkElements,
} from "../../test/fixtures";
import { hookStates, memos, sameDeps, startRender } from "../../test/hooks";

const { save, copyText, toast, hosts, paseo, effects, cleanups, ranDeps, windowSize } = vi.hoisted(
  () => ({
    save: vi.fn(),
    copyText: vi.fn(),
    toast: { show: vi.fn(), error: vi.fn() },
    hosts: { value: [] as { serverId: string; label: string; status: string }[] },
    paseo: { client: (_hostId: string): unknown => ({}) },
    effects: [] as (() => void)[],
    /** Each effect's latest cleanup, by hook index, so a test can unmount. */
    cleanups: [] as ((() => void) | undefined)[],
    ranDeps: [] as (readonly unknown[] | undefined)[],
    windowSize: { value: { fontScale: 1, height: 0 } },
  }),
);
let effectIndex = 0;

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  ...(await import("../../test/hooks")).hookMocks,
  // Recorded, not run: preset tests run the latest render's effects with `loaded`. Like React,
  // an effect whose deps match its last run is skipped, and a re-run first runs its last cleanup.
  useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
    const index = effectIndex++;
    if (sameDeps(ranDeps[index], deps)) return;
    effects.push(() => {
      ranDeps[index] = deps;
      cleanups[index]?.();
      cleanups[index] = effect() ?? undefined;
    });
  },
  useDeferredValue: vi.fn(<T,>(value: T) => value),
  useId: () => ":preset:",
  useRef: vi.fn((initial: unknown) => ({ current: initial })),
}));
vi.mock("../../shared/template", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../shared/template")>();
  return {
    ...actual,
    deriveArgumentHint: vi.fn(actual.deriveArgumentHint),
    usesShellBlocks: vi.fn(actual.usesShellBlocks),
  };
});
vi.mock("./sample-preview", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./sample-preview")>();
  return { ...actual, samplePreview: vi.fn(actual.samplePreview) };
});
vi.mock("./template-find", { spy: true });
vi.mock("./preset-model", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./preset-model")>();
  return { ...actual, filterOptions: vi.fn(actual.filterOptions) };
});
vi.mock("@getpaseo/plugin/client", () => ({
  useHosts: () => hosts.value,
  getPaseoClient: (hostId: string) => paseo.client(hostId),
  usePaseo: () => ({}),
  useRpc: () => save,
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  copyText,
  FlatList: "FlatList",
  Icon: "Icon",
  Modal: Object.assign(
    (props: { open?: boolean; onOpenChange?: (open: boolean) => void; children?: ReactNode }) =>
      props.open ? createElement("Modal", props) : null,
    { Content: "ModalContent" },
  ),
  ProviderIcon: "ProviderIcon",
  SettingsCard: "SettingsCard",
  SettingsRow: "SettingsRow",
  SettingsSection: "SettingsSection",
  TextInput: "TextInput",
  useToast: () => toast,
}));
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  Platform: { OS: "web" },
  Pressable: "Pressable",
  StyleSheet: { create: (styles: unknown) => styles },
  Text: "Text",
  View: "View",
  useWindowDimensions: () => windowSize.value,
}));

type UiProps = {
  children?: ReactNode;
  accessibilityLabel?: string;
  autoFocus?: boolean;
  placeholder?: string;
  "aria-expanded"?: boolean;
  disabled?: boolean;
  editable?: boolean;
  hint?: string;
  label?: string;
  multiline?: boolean;
  selectable?: boolean;
  value?: string;
  onPress?: (event?: unknown) => Promise<void> | void;
  onChangeText?: (text: string) => void;
};

const elements = (node: ReactNode) => walkElements<UiProps>(node);

/** Each Text's content, with nested Text flattened in (so `Provider mock` reads as one line). */
function deepTextIn(nodes: ReactElement<UiProps>[]) {
  const flat = (node: ReactNode): string =>
    Children.toArray(node)
      .map((child) =>
        typeof child === "object" && "props" in child
          ? flat((child.props as UiProps).children)
          : String(child),
      )
      .join("");
  return nodes
    .filter(({ type }) => type === "Text")
    .map(({ props }) => flat(props.children))
    .join("\n");
}

/**
 * The heading's "Back to commands" link, read from SettingsSection's `trailing` prop, which the
 * walker doesn't descend into. Its props, not a render: rendering it would add a useState call.
 */
function backIn(nodes: ReactElement<UiProps>[]) {
  const section = nodes.find(({ type }) => type === "SettingsSection")!;
  const link = (section.props as { trailing: ReactElement<UiProps & { title?: string }> }).trailing;
  expect(link.props.accessibilityLabel).toBe("Back to commands");
  // The visible text already says it, so hovering shows no tooltip.
  expect(link.props.title).toBeUndefined();
  return link.props;
}

function textIn(nodes: ReactElement<UiProps>[]) {
  return nodes
    .filter(({ type }) => type === "Text")
    .map(({ props }) => Children.toArray(props.children).join(""))
    .join("\n");
}

/**
 * An editable description is a TextInput; a read-only one is selectable, wrapping Text with no
 * accessibilityLabel (on native it would replace the text), so find it through its row.
 */
function descriptionIn(nodes: ReactElement<UiProps>[]) {
  const row = nodes.find(
    ({ type, props }) => type === "SettingsRow" && props.label === "Description",
  )!;
  const [field] = Children.toArray(row.props.children) as ReactElement<UiProps>[];
  const { type, props } = field!;
  return type === "TextInput"
    ? { editable: props.editable, label: props.accessibilityLabel, value: props.value }
    : {
        editable: false,
        label: props.accessibilityLabel,
        selectable: props.selectable,
        value: Children.toArray(props.children).join(""),
      };
}

beforeEach(() => {
  hookStates.length = 0;
  memos.length = 0;
  effects.length = 0;
  cleanups.length = 0;
  ranDeps.length = 0;
  paseo.client = () => ({});
  save.mockReset();
  copyText.mockReset();
  toast.show.mockReset();
  toast.error.mockReset();
  hosts.value = [];
  windowSize.value = { fontScale: 1, height: 0 };
  vi.mocked(useDeferredValue).mockClear();
  vi.mocked(samplePreview).mockClear();
  vi.mocked(deriveArgumentHint).mockClear();
  vi.mocked(usesShellBlocks).mockClear();
});

afterEach(() => vi.useRealTimers());

const original = cmd("review", "Review this");
const theme = { colors: {} } as Theme;

/** Renders the editor, resetting the hook mocks' call order as a React render would. */
function renderEditor(
  snapshot: Snapshot | null,
  target: EditorTarget,
  onClose = vi.fn(),
  canWrite = true,
  walk: (node: ReactNode) => ReactElement<UiProps>[] = elements,
  editorTheme: Theme = theme,
) {
  if (hookStates.length === 0) memos.length = 0;
  startRender();
  effectIndex = 0;
  effects.length = 0;
  return walk(
    CommandEditor({
      theme: editorTheme,
      hostId: "host",
      hostLabel: "Host",
      snapshot,
      canWrite,
      target,
      onClose,
    }),
  );
}

/** Renders the editor over a list holding only `command`, opened to edit it. */
const renderCommand = (
  command: Command,
  ...rest: Parameters<typeof renderEditor> extends [unknown, unknown, ...infer Rest] ? Rest : never
) =>
  renderEditor(
    { commands: [command], problems: [] },
    { draft: draftOf(command), original: command },
    ...rest,
  );

/** Renders Settings; seed `hookStates[0]` (its editor state) to open the editor. */
function renderSettingsEditor(storeState: CommandStoreState) {
  startRender();
  effectIndex = 0;
  effects.length = 0;
  return elements(
    SlashCommandsSettings({
      theme,
      host: { id: "host", label: "Host" },
      layout: { compact: false, platform: "web" },
      store: { getState: () => storeState, listen: () => () => {}, dispose: () => {} },
    }),
  );
}

const staleList = { commands: [{ ...original, revision: "new" }], problems: [] };
it.each<CommandStoreState>([
  { status: "reconnecting", lastGood: staleList },
  { status: "error", error: "unavailable", lastGood: staleList },
  { status: "unreadable", error: "unavailable", lastGood: staleList },
])("waits for a successful scan before comparing revisions in the editor when $status", (state) => {
  const empty = { commands: [], problems: [] };
  // loadNotice's own suite in client.test.ts pins the wording; this checks Settings renders it.
  const notice = loadNotice(state)!;
  const lines = notice.detail ? [notice.text, notice.detail] : [notice.text];
  hookStates.push({ draft: draftOf(original), original });
  const failed = textIn(renderSettingsEditor(state));
  expect(failed).toContain(lines.join("\n"));
  expect(failed).not.toContain("saving will fail");

  const recovered = textIn(renderSettingsEditor({ status: "ready", snapshot: empty }));
  for (const line of lines) expect(recovered).not.toContain(line);
  expect(recovered).toContain(
    "This command's file was deleted, so saving will fail. Copy your template, then create a new command.",
  );
});

it("locks a pending save, keeps the draft on failure, and closes once on success", async () => {
  const target = { draft: draftOf(original), original };
  const onClose = vi.fn();
  const savePending = { current: false };
  let snapshot: Snapshot = {
    commands: [{ ...original, revision: "new", template: "Version on disk" }],
    problems: [],
  };
  const render = () => {
    vi.mocked(useRef).mockReturnValueOnce(savePending);
    return renderEditor(snapshot, target, onClose);
  };
  const control = (label: string, nodes = render()) => controlIn(nodes, label);
  const draft = { name: "audit", description: "Look for bugs", template: "Audit $ARGUMENTS" };
  const inputs = [
    ["Command name", draft.name],
    ["Command description", draft.description],
    ["Command template", draft.template],
  ] as const;
  for (const [label, value] of inputs) control(label).onChangeText!(value);

  const failedSave = deferred<{ revision: string }>();
  const savedSave = deferred<{ revision: string }>();
  save.mockReturnValueOnce(failedSave.promise).mockReturnValueOnce(savedSave.promise);

  const beforeSave = render();
  const submit = control("Save", beforeSave).onPress!;
  const failed = submit();
  // A save, cancel, reload, or text event can already be queued on the previous render.
  void submit();
  control("Cancel", beforeSave).onPress!();
  backIn(beforeSave).onPress!();
  control("Discard changes and reload", beforeSave).onPress!();
  control("Command template", beforeSave).onChangeText!("Queued change");

  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith({
    ...draft,
    argumentHint: "",
    previousName: original.name,
    revision: original.revision,
  });
  expect(onClose).not.toHaveBeenCalled();
  const pending = render();
  for (const label of ["Saving…", "Cancel", "Discard changes and reload"]) {
    expect(control(label, pending).disabled).toBe(true);
  }
  expect(backIn(pending).disabled).toBe(true);
  for (const [label] of inputs) expect(control(label, pending).editable).toBe(false);

  failedSave.reject(new Error("Command changed on disk"));
  await failed;
  const rejected = render();
  expect(onClose).not.toHaveBeenCalled();
  expect(textIn(rejected)).toContain("Command changed on disk");
  for (const label of ["Save", "Cancel", "Discard changes and reload"]) {
    expect(control(label, rejected).disabled).toBe(false);
  }
  expect(backIn(rejected).disabled).toBe(false);
  for (const [label, value] of inputs) {
    expect(control(label, rejected)).toMatchObject({ editable: true, value });
  }

  snapshot = { ...snapshot, commands: [original] };
  control("Command template").onChangeText!("Retry $ARGUMENTS");
  const succeeded = control("Save").onPress!();
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ template: "Retry $ARGUMENTS" }));
  expect(onClose).not.toHaveBeenCalled();
  savedSave.resolve({ revision: "saved" });
  await succeeded;
  expect(save).toHaveBeenCalledTimes(2);
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("keeps a complex description read-only and saves template edits with the original description", async () => {
  const snapshot = SnapshotSchema.parse({
    commands: [{ ...original, description: "First second", descriptionEditable: false }],
    problems: [],
  });
  const command = snapshot.commands[0]!;
  const target = { draft: draftOf(command), original: command };
  const onClose = vi.fn();
  const render = () => renderEditor(snapshot, target, onClose);
  const control = (label: string, nodes = render()) => controlIn(nodes, label);

  const nodes = render();
  expect(
    nodes.some(
      ({ props }) =>
        props.hint ===
        "This file's header prevents editing the description here. Edit it in the Markdown file.",
    ),
  ).toBe(true);
  expect(descriptionIn(nodes)).toEqual({
    editable: false,
    label: undefined,
    selectable: true,
    value: command.description,
  });
  expect(control("Save", nodes).disabled).toBe(true);

  const template = "A different template";
  control("Command template", nodes).onChangeText!(template);
  expect(control("Save").disabled).toBe(false);
  await control("Save").onPress!();
  expect(save).toHaveBeenCalledWith({
    name: command.name,
    previousName: command.name,
    revision: command.revision,
    description: command.description,
    argumentHint: "",
    template,
  });
  expect(onClose).toHaveBeenCalledOnce();
});

it("shows the name for an empty read-only description and saves the description unchanged", async () => {
  const command = { ...original, description: "", descriptionEditable: false };
  const render = () => renderCommand(command);

  const nodes = render();
  expect(descriptionIn(nodes)).toEqual({
    editable: false,
    label: undefined,
    selectable: true,
    value: command.name,
  });

  // The original name, whatever the name field says.
  for (const name of ["", "renamed"]) {
    controlIn(render(), "Command name").onChangeText!(name);
    expect(descriptionIn(render())).toEqual({
      editable: false,
      label: undefined,
      selectable: true,
      value: command.name,
    });
  }

  controlIn(render(), "Command name").onChangeText!(command.name);
  controlIn(render(), "Command template").onChangeText!("A different template");
  await controlIn(render(), "Save").onPress!();
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ description: "" }));
});

it.each([true, false])(
  "adopts description editability only after loading from disk (editable: %s)",
  (descriptionEditable) => {
    const previous = {
      ...original,
      description: "Original description",
      descriptionEditable: !descriptionEditable,
    };
    const onDisk = {
      ...previous,
      revision: "new",
      description: "Description on disk",
      descriptionEditable,
    };
    const target = { draft: draftOf(previous), original: previous };
    const snapshot = { commands: [onDisk], problems: [] };
    const render = () => renderEditor(snapshot, target);

    const before = render();
    expect(descriptionIn(before)).toMatchObject({
      editable: previous.descriptionEditable,
      value: previous.description,
    });
    controlIn(before, "Discard changes and reload").onPress!();

    const after = render();
    expect(descriptionIn(after)).toMatchObject({
      editable: descriptionEditable,
      value: onDisk.description,
    });
    expect(textIn(after)).not.toContain("changed since you opened it");
  },
);

it.each([
  { name: "", description: "", argumentHint: "", template: "", preset: {} },
  {
    name: "review-copy",
    description: "First second",
    argumentHint: "",
    template: original.template,
    preset: {},
  },
])("allows description editing on a new draft ($name)", (draft) => {
  const render = () => controlIn(renderEditor(null, { draft }), "Command description");
  expect(render()).toMatchObject({ editable: true, value: draft.description });
  render().onChangeText!("Changed");
  expect(render().value).toBe("Changed");
});

it("reports an unreadable file on disk instead of deleted, then falls back if removed", () => {
  const target = { draft: draftOf(original), original };
  const render = (snapshot: Snapshot) => renderEditor(snapshot, target);

  const broken = render({
    commands: [],
    problems: [
      {
        fileName: original.fileName,
        revision: "broken",
        name: original.name,
        error: "empty template",
      },
    ],
  });
  expect(textIn(broken)).toContain(
    "This command's file can't be loaded (empty template), so saving will fail.",
  );
  expect(textIn(broken)).not.toContain("was deleted");
  expect(
    broken.some(({ props }) => props.accessibilityLabel === "Discard changes and reload"),
  ).toBe(false);

  const deleted = render({ commands: [], problems: [] });
  expect(textIn(deleted)).toContain(
    "This command's file was deleted, so saving will fail. Copy your template, then create a new command.",
  );
  expect(textIn(deleted)).not.toContain("can't be loaded");
  expect(
    deleted.some(({ props }) => props.accessibilityLabel === "Discard changes and reload"),
  ).toBe(false);
});

it("hides Template required on a pristine New form, but shows it for a whitespace-only template", () => {
  const blank = { name: "", description: "", argumentHint: "", template: "", preset: {} };
  const templateErrors = (template: string) => {
    hookStates.length = 0;
    const nodes = renderEditor(null, { draft: { ...blank, name: "fresh", template } });
    return {
      required: textIn(nodes).includes("Template required"),
      save: controlIn(nodes, "Save").disabled,
    };
  };
  expect(templateErrors("")).toEqual({ required: false, save: true });
  expect(templateErrors(" \n ")).toEqual({ required: true, save: true });
  expect(templateErrors("Review")).toEqual({ required: false, save: false });
});

it("shows required errors once a field is cleared, on New and Edit", () => {
  const requiredErrors = (target: EditorTarget) => {
    hookStates.length = 0;
    let nodes = renderEditor(null, target);
    controlIn(nodes, "Command name").onChangeText!("");
    controlIn(nodes, "Command template").onChangeText!("");
    nodes = renderEditor(null, target);
    const nameRow = nodes.find(
      ({ type, props }) => type === "SettingsRow" && props.label === "Name",
    );
    return {
      name: (nameRow!.props as { error?: string | null }).error,
      template: textIn(nodes).includes("Template required"),
      save: controlIn(nodes, "Save").disabled,
    };
  };
  const cleared = { name: "Name required", template: true, save: true };
  expect(
    requiredErrors({
      draft: { name: "", description: "", argumentHint: "", template: "", preset: {} },
    }),
  ).toEqual(cleared);
  expect(
    requiredErrors({ draft: { ...original, argumentHint: "", preset: {} }, original }),
  ).toEqual(cleared);
});

it("titles the editor for New, Edit, and Duplicate", () => {
  const titleOf = (target: EditorTarget) => {
    hookStates.length = 0;
    const nodes = renderEditor(null, target);
    return (nodes.find(({ type }) => type === "SettingsSection")!.props as { title?: string })
      .title;
  };
  expect(
    titleOf({ draft: { name: "", description: "", argumentHint: "", template: "", preset: {} } }),
  ).toBe("New command");
  expect(titleOf({ draft: { ...original, argumentHint: "", preset: {} }, original })).toBe(
    "Edit /review",
  );
  expect(
    titleOf({
      draft: { ...original, name: "review-copy", argumentHint: "", preset: {} },
      source: "review",
    }),
  ).toBe("Duplicate /review");
});

describe("leaving with unsaved changes", () => {
  const blank = { name: "", description: "", argumentHint: "", template: "", preset: {} };
  const dialogIn = (nodes: ReactElement<UiProps>[]) =>
    nodes.find(({ type }) => type === "Modal")?.props as { title?: string } | undefined;

  it.each<[string, EditorTarget, string]>([
    ["New", { draft: blank }, ""],
    ["Edit", { draft: draftOf(original), original }, "No changes"],
    ["Duplicate", { draft: { ...draftOf(original), name: "review-copy" }, source: "review" }, ""],
  ])("closes an untouched %s form without asking", (_kind, target, status) => {
    const onClose = vi.fn();
    const nodes = renderEditor(null, target, onClose);
    expect(textIn(nodes)).not.toContain("Unsaved changes");
    if (status) expect(textIn(nodes)).toContain(status);
    controlIn(nodes, "Cancel").onPress!();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(dialogIn(renderEditor(null, target, onClose))).toBeUndefined();
    backIn(nodes).onPress!();
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("asks before Back to commands discards an edit", () => {
    const target = { draft: draftOf(original), original };
    const onClose = vi.fn();
    const render = () => renderEditor(null, target, onClose);
    controlIn(render(), "Command template").onChangeText!("Review that");
    backIn(render()).onPress!();
    const asking = render();
    expect(onClose).not.toHaveBeenCalled();
    expect(dialogIn(asking)?.title).toBe("Discard changes?");
    controlIn(asking, "Discard").onPress!();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("asks before Cancel discards an edit, and Keep editing keeps the draft", () => {
    const target = { draft: draftOf(original), original };
    const onClose = vi.fn();
    const render = () => renderEditor(null, target, onClose);
    controlIn(render(), "Command template").onChangeText!("Review that");
    const edited = render();
    expect(textIn(edited)).toContain("Unsaved changes");
    expect(textIn(edited)).not.toContain("No changes");

    controlIn(edited, "Cancel").onPress!();
    const asking = render();
    expect(onClose).not.toHaveBeenCalled();
    expect(dialogIn(asking)?.title).toBe("Discard changes?");
    expect(textIn(asking)).toContain("Your changes to /review will be lost.");

    controlIn(asking, "Keep editing").onPress!();
    const kept = render();
    expect(dialogIn(kept)).toBeUndefined();
    expect(controlIn(kept, "Command template").value).toBe("Review that");
    expect(onClose).not.toHaveBeenCalled();

    controlIn(kept, "Cancel").onPress!();
    controlIn(render(), "Discard").onPress!();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(dialogIn(render())).toBeUndefined();
  });

  it("asks before discarding a typed New command", () => {
    const onClose = vi.fn();
    const render = () => renderEditor(null, { draft: blank }, onClose);
    controlIn(render(), "Command name").onChangeText!("fresh");
    expect(textIn(render())).toContain("Unsaved changes");
    controlIn(render(), "Cancel").onPress!();
    const asking = render();
    expect(textIn(asking)).toContain("This new command won't be saved.");
    controlIn(asking, "Discard").onPress!();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("doesn't ask once an edit is undone or replaced by a reload from disk", () => {
    const target = { draft: draftOf(original), original };
    const onClose = vi.fn();
    const onDisk = { ...original, revision: "new", template: "Version on disk" };
    const snapshot = { commands: [onDisk], problems: [] };
    const render = () => renderEditor(snapshot, target, onClose);

    controlIn(render(), "Command template").onChangeText!("Draft");
    controlIn(render(), "Command template").onChangeText!(original.template);
    expect(textIn(render())).not.toContain("Unsaved changes");

    controlIn(render(), "Command template").onChangeText!("Draft");
    controlIn(render(), "Discard changes and reload").onPress!();
    const reloaded = render();
    expect(controlIn(reloaded, "Command template").value).toBe("Version on disk");
    expect(textIn(reloaded)).toContain("No changes");
    controlIn(reloaded, "Cancel").onPress!();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("preset", () => {
  const MOCK = {
    provider: "mock",
    label: "Mock",
    enabled: true,
    status: "ready",
    modes: [
      { id: "load-test", label: "Load Test" },
      { id: "approval-test", label: "Approval Test" },
    ],
    models: [
      { provider: "mock", id: "five-minute-stream", label: "5m", isDefault: true },
      {
        provider: "mock",
        id: "ten-second-stream",
        label: "10s",
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
        ],
      },
      { provider: "mock", id: "hidden", label: "Hidden", isSelectable: false },
    ],
  };
  const OFF = { provider: "off", enabled: false, status: "ready" };
  type PickerProps = UiProps & {
    accessibilityRole?: string;
    accessibilityState?: { checked?: boolean; disabled?: boolean; expanded?: boolean };
    data?: unknown[];
    renderItem?: (info: { item: unknown; index: number }) => ReactElement;
    onSubmitEditing?: (event: { nativeEvent: object }) => void;
    onKeyPress?: (event: { nativeEvent: { key: string }; preventDefault(): void }) => void;
    onFocus?: () => void;
  };
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  beforeEach(() => {
    // Pending announcement timers would otherwise write into later tests' `hookStates`.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
  });

  function useHost(
    readSnapshot = vi.fn(async () => ({ entries: [MOCK, OFF] })),
    config?: { get?: () => Promise<unknown> },
  ) {
    const client = vi.fn((_hostId: string) => ({
      providers: {
        snapshot: readSnapshot,
      },
      ...(config ? { config } : {}),
    }));
    paseo.client = client;
    return { client, readSnapshot };
  }

  /** Renders, then runs the catalog effects and renders again until they settle. */
  async function loaded(render: () => ReactElement<UiProps>[]) {
    let nodes = render();
    while (effects.length > 0) {
      for (const effect of effects.splice(0)) effect();
      await flush();
      nodes = render();
    }
    return nodes;
  }

  const all = (nodes: ReactElement<UiProps>[]) => nodes as ReactElement<PickerProps>[];
  /** The pills, by field, from their accessible names (`Preset model: 10s`). */
  const pills = (nodes: ReactElement<UiProps>[]) =>
    Object.fromEntries(
      all(nodes)
        .filter(({ props }) => props.accessibilityLabel?.startsWith("Preset "))
        .map(({ props }) => {
          const [label, value] = props.accessibilityLabel!.split(": ");
          return [label!.replace("Preset ", ""), { ...props, value }];
        }),
    ) as Record<string, PickerProps & { value: string }>;
  /** The open picker's radios, including the Model list's rendered rows. */
  const radios = (nodes: ReactElement<UiProps>[]) => {
    const rows = all(nodes).flatMap((node) =>
      node.type === "FlatList"
        ? all(
            (node.props.data ?? []).flatMap((item, index) =>
              elements(node.props.renderItem!({ item, index })),
            ),
          )
        : [node],
    );
    return rows
      .filter(({ props }) => props.accessibilityRole === "radio")
      .map(({ props }) => props);
  };
  const optionLabels = (nodes: ReactElement<UiProps>[]) =>
    radios(nodes).map((props) => props.accessibilityLabel);
  const radio = (nodes: ReactElement<UiProps>[], name: string) =>
    radios(nodes).find(
      ({ accessibilityLabel: label }) => label === name || label?.startsWith(`${name}, `),
    )!;
  /** Opens `field`'s pill and returns the next render (with the picker). */
  function openPill(render: () => ReactElement<UiProps>[], field: string) {
    pills(render())[field]!.onPress!();
    return render();
  }
  function choose(render: () => ReactElement<UiProps>[], field: string, option: string) {
    radio(openPill(render, field), option).onPress!();
  }
  const modal = (nodes: ReactElement<UiProps>[]) =>
    all(nodes).find(({ type }) => type === "Modal")?.props as
      | (PickerProps & { title: string; onOpenChange(open: boolean): void })
      | undefined;

  describe("fill from agent profiles", () => {
    const FILL = "Fill from agent profiles";
    const PROFILES = [
      {
        id: "p1",
        name: "Reviewer",
        provider: "mock",
        model: "ten-second-stream",
        modeId: "approval-test",
        thinkingOptionId: "high",
        systemPrompt: "Be terse",
      },
      { id: "p2", name: "Quick", provider: "mock", thinkingOptionId: "low" },
      { id: "p3", name: "Broken", provider: "has space" },
    ];
    const REVIEWER =
      "Reviewer, mock/ten-second-stream, mode approval-test, thinking high, Its system prompt isn't copied.";
    const configGet = () =>
      vi.fn(async () => ({
        requestId: "1",
        config: { agentProfiles: PROFILES, providers: { mock: { env: { KEY: "secret" } } } },
      }));
    const newTarget = () => ({
      draft: { name: "x", description: "", argumentHint: "", template: "T", preset: {} },
    });
    const has = (nodes: ReactElement<UiProps>[], label: string) =>
      nodes.some(({ props }) => props.accessibilityLabel === label);

    it("reads profiles only on the first press, then keeps them for the editor", async () => {
      const get = configGet();
      useHost(undefined, { get });
      const target = newTarget();
      const render = () => renderEditor(null, target);
      let nodes = await loaded(render);
      expect(get).not.toHaveBeenCalled();
      expect(controlIn(nodes, FILL)["aria-expanded"]).toBe(false);
      controlIn(nodes, FILL).onPress!();
      nodes = render();
      expect(modal(nodes)!.title).toBe(FILL);
      expect(controlIn(nodes, FILL)["aria-expanded"]).toBe(true);
      expect(textIn(nodes)).toContain("Reading agent profiles on Host…");
      expect(textIn(nodes)).toContain("Later changes to the profile don't update it.");
      await flush();
      nodes = render();
      expect(has(nodes, REVIEWER)).toBe(true);
      expect(
        has(
          nodes,
          "Quick, mock, Thinking low isn't copied: a preset needs a model to set thinking.",
        ),
      ).toBe(true);
      expect(textIn(nodes)).not.toContain("Broken");
      expect(JSON.stringify(hookStates)).not.toContain("secret");
      modal(nodes)!.onOpenChange(false);
      expect(modal(render())).toBeUndefined();
      controlIn(render(), FILL).onPress!();
      expect(has(render(), REVIEWER)).toBe(true);
      expect(get).toHaveBeenCalledOnce();
    });

    it("fills the preset with an undoable note", async () => {
      useHost(undefined, { get: configGet() });
      const target = newTarget();
      const render = () => renderEditor(null, target);
      await loaded(render);
      controlIn(render(), FILL).onPress!();
      await flush();
      controlIn(render(), REVIEWER).onPress!();
      let nodes = await loaded(render);
      expect(modal(nodes)).toBeUndefined();
      expect(
        Object.fromEntries(Object.entries(pills(nodes)).map(([k, v]) => [k, v.value])),
      ).toEqual({ provider: "Mock", model: "10s", mode: "Approval Test", thinking: "High" });
      expect(textIn(nodes)).toContain("Filled from Reviewer.");
      controlIn(nodes, "Undo").onPress!();
      nodes = render();
      expect(pills(nodes)).toEqual({});
      expect(textIn(nodes)).not.toContain("Filled from Reviewer.");
    });

    it("flags an ID the host doesn't list, as for any saved preset", async () => {
      useHost(undefined, {
        get: vi.fn(async () => ({
          requestId: "1",
          config: { agentProfiles: [{ id: "a", name: "Gone", provider: "mock", model: "gone" }] },
        })),
      });
      const target = newTarget();
      const render = () => renderEditor(null, target);
      await loaded(render);
      controlIn(render(), FILL).onPress!();
      await flush();
      controlIn(render(), "Gone, mock/gone").onPress!();
      const nodes = await loaded(render);
      expect(pills(nodes).model!.accessibilityLabel).toContain("not on this host");
    });

    it("shows a failed or missing read in the picker with Retry, which reads again", async () => {
      const get = vi.fn(async (): Promise<unknown> => {
        throw new Error("KEY=secret");
      });
      useHost(undefined, { get });
      const target = newTarget();
      const render = () => renderEditor(null, target);
      await loaded(render);
      controlIn(render(), FILL).onPress!();
      await flush();
      let nodes = render();
      expect(textIn(nodes)).toContain("Couldn't read agent profiles on Host.");
      expect(textIn(nodes)).not.toContain("secret");
      get.mockResolvedValueOnce({ requestId: "2", config: { agentProfiles: [] } });
      controlIn(nodes, "Retry").onPress!();
      await flush();
      nodes = render();
      expect(get).toHaveBeenCalledTimes(2);
      expect(textIn(nodes)).toContain("No agent profiles with a provider on Host.");
      // Still a usable editor.
      expect(controlIn(nodes, "Command template")).toBeDefined();
    });

    it("keeps the profiles while a loading provider is checked again, even if a check fails", async () => {
      const get = configGet();
      const { readSnapshot } = useHost(
        vi.fn(async () => ({ entries: [{ ...MOCK, status: "loading" }, OFF] })),
        { get },
      );
      const command: Command = {
        ...original,
        preset: { values: { provider: "mock" }, errors: [] },
        presetEditable: true,
      };
      const render = () => renderCommand(command);
      await loaded(render);
      controlIn(render(), FILL).onPress!();
      await flush();
      const title = modal(render())!.title;
      readSnapshot.mockRejectedValueOnce(new Error("offline"));
      await vi.advanceTimersByTimeAsync(3_000);
      const failed = await loaded(render);
      expect(modal(failed)?.title).toBe(title);
      expect(textIn(failed)).not.toContain("offline");
      readSnapshot.mockResolvedValueOnce({ entries: [MOCK, OFF] } as never);
      await vi.advanceTimersByTimeAsync(3_000);
      const nodes = await loaded(render);
      expect(textIn(nodes)).not.toContain("still loading");
      expect(modal(nodes)?.title).toBe(title);
      expect(get).toHaveBeenCalledOnce();
    });

    it("treats a host without config reads as a failed read", async () => {
      useHost();
      const target = newTarget();
      const render = () => renderEditor(null, target);
      await loaded(render);
      controlIn(render(), FILL).onPress!();
      await flush();
      expect(textIn(render())).toContain("Couldn't read agent profiles on Host.");
    });

    it("replaces a saved preset with errors even when the readable values match", async () => {
      useHost(undefined, {
        get: vi.fn(async () => ({
          requestId: "1",
          config: { agentProfiles: [{ id: "a", name: "Plain", provider: "mock" }] },
        })),
      });
      const command: Command = {
        ...original,
        preset: {
          values: { provider: "mock" },
          errors: [{ field: "mode", message: "paseo-mode can't be null" }],
        },
        presetEditable: true,
      };
      const render = () => renderCommand(command);
      expect(textIn(await loaded(render))).toContain("No changes");
      controlIn(render(), FILL).onPress!();
      await flush();
      controlIn(render(), "Plain, mock").onPress!();
      let nodes = await loaded(render);
      expect(textIn(nodes)).toContain("Unsaved changes");
      expect(textIn(nodes)).toContain(
        "Saving removes the paseo-mode line, since its value couldn't be read.",
      );
      // Undo restores whether the file's preset was being replaced.
      controlIn(nodes, "Undo").onPress!();
      expect(textIn(render())).toContain("No changes");
      controlIn(render(), FILL).onPress!();
      controlIn(render(), "Plain, mock").onPress!();
      nodes = await loaded(render);
      save.mockResolvedValueOnce({ revision: "r2" });
      await controlIn(nodes, "Save").onPress!();
      expect(save.mock.lastCall![0]).toMatchObject({ preset: { provider: "mock" } });
    });

    it("is offered only for an editable preset with a loaded catalog", async () => {
      useHost(undefined, { get: configGet() });
      const locked: Command = { ...original, presetEditable: false };
      const lockedTarget = { draft: draftOf(locked), original: locked };
      const lockedNodes = await loaded(() =>
        renderEditor({ commands: [locked], problems: [] }, lockedTarget),
      );
      expect(has(lockedNodes, FILL)).toBe(false);

      useHost(
        vi.fn(async () => Promise.reject(new Error("down"))),
        { get: configGet() },
      );
      hookStates.length = 0;
      ranDeps.length = 0;
      const target = newTarget();
      const failed = await loaded(() => renderEditor(null, target));
      expect(textIn(failed)).toContain("Couldn't load this host's providers");
      expect(has(failed, FILL)).toBe(false);
    });
  });

  it("+ Add preset opens the Provider picker, which offers No preset and the enabled providers", async () => {
    const { client } = useHost(
      vi.fn(async () => ({
        entries: [MOCK, OFF, { provider: "missing", enabled: true, status: "unavailable" }],
      })),
    );
    const render = () =>
      renderEditor(null, {
        draft: { name: "", description: "", argumentHint: "", template: "", preset: {} },
      });
    const nodes = await loaded(render);
    expect(client).toHaveBeenCalledWith("host");
    expect(pills(nodes)).toEqual({});
    expect(textIn(nodes)).not.toContain("Remove preset");
    controlIn(nodes, "Add preset").onPress!();
    const open = render();
    expect(modal(open)!.title).toBe("Provider");
    expect(optionLabels(open)).toEqual(["No preset", "Mock"]);
    expect(radio(open, "No preset").accessibilityState).toEqual({ checked: true });
    radio(open, "Mock").onPress!();
    const picked = await loaded(render);
    expect(modal(picked)).toBeUndefined();
    expect(Object.keys(pills(picked))).toEqual(["provider", "model", "mode"]);
    expect(pills(picked).model!.value).toBe("Don't change");
    // The existing labels stay.
    expect(controlIn(nodes, "Command description")).toBeDefined();
    expect(controlIn(nodes, "Command template")).toBeDefined();
  });

  it("resets thinking on a model change like the native controls, and saves the preset", async () => {
    useHost();
    const render = () => renderCommand(original);
    await loaded(render);
    controlIn(render(), "Add preset").onPress!();
    radio(render(), "Mock").onPress!();
    await loaded(render);
    const models = openPill(render, "model");
    expect(optionLabels(models)).toEqual([
      "Don't change, Keep the new agent's model",
      "5m, No thinking",
      "10s",
    ]);
    // Long model lists render a few screens of rows, not FlatList's default 21.
    expect(all(models).find((node) => node.type === "FlatList")!.props).toMatchObject({
      windowSize: 5,
    });
    modal(render())!.onOpenChange(false);
    choose(render, "mode", "Approval Test");
    choose(render, "model", "10s");
    expect(optionLabels(openPill(render, "thinking"))).toEqual([
      "Don't change, Keep the new agent's thinking",
      "Low",
      "High",
    ]);
    radio(render(), "High").onPress!();

    // A new model clears thinking, and a model without levels hides it.
    choose(render, "model", "5m");
    let nodes = render();
    expect(pills(nodes).thinking).toBeUndefined();
    expect(textIn(nodes)).toContain("5m has no thinking levels, so thinking was removed.");
    choose(render, "model", "10s");
    nodes = render();
    expect(pills(nodes).thinking!.value).toBe("Don't change");
    // Nothing was reset this time, so the last note clears.
    expect(textIn(nodes)).not.toContain("so thinking was removed");
    choose(render, "thinking", "High");

    save.mockResolvedValueOnce({ revision: "r2" });
    await controlIn(render(), "Save").onPress!();
    expect(save).toHaveBeenCalledWith({
      name: "review",
      description: "",
      argumentHint: "",
      template: "Review this",
      preset: {
        provider: "mock",
        model: "ten-second-stream",
        mode: "approval-test",
        thinking: "high",
      },
      previousName: "review",
      revision: "r",
    });
  });

  it("reuses the model filter for arrows unless a new query is queued", async () => {
    useHost();
    const target = { draft: { ...draftOf(original), preset: { provider: "mock" } }, original };
    const render = () => renderEditor({ commands: [original], problems: [] }, target);
    await loaded(render);
    const input = controlIn(openPill(render, "model"), "Filter models") as PickerProps;
    const down = () =>
      input.onKeyPress!({ nativeEvent: { key: "ArrowDown" }, preventDefault: vi.fn() });
    vi.mocked(filterOptions).mockClear();
    down();
    expect(filterOptions).not.toHaveBeenCalled();
    input.onChangeText!("10");
    down();
    expect(filterOptions).toHaveBeenCalledExactlyOnceWith(expect.any(Array), "10");
    (controlIn(render(), "Filter models") as PickerProps).onSubmitEditing!({ nativeEvent: {} });
    expect(pills(render()).model!.value).toBe("10s");
  });

  it("filters models, picking the highlighted match with Enter", async () => {
    useHost();
    const command: Command = {
      ...original,
      preset: { values: { provider: "mock", model: "five-minute-stream" }, errors: [] },
      presetEditable: true,
    };
    const render = () => renderCommand(command);
    await loaded(render);
    controlIn(openPill(render, "model"), "Filter models").onChangeText!("1");
    let nodes = render();
    expect(optionLabels(nodes)).toEqual(["Don't change, Keep the new agent's model", "10s"]);
    // IDs match too, ignoring case.
    controlIn(nodes, "Filter models").onChangeText!("FIVE-MIN");
    nodes = render();
    expect(optionLabels(nodes)).toEqual([
      "Don't change, Keep the new agent's model",
      "5m, No thinking",
    ]);
    controlIn(nodes, "Filter models").onChangeText!("zzz");
    nodes = render();
    expect(optionLabels(nodes)).toEqual(["Don't change, Keep the new agent's model"]);
    expect(textIn(nodes)).toContain("No models match zzz.");
    (controlIn(nodes, "Filter models") as PickerProps).onSubmitEditing!({ nativeEvent: {} });
    nodes = render();
    expect(modal(nodes)?.title).toBe("Model");
    expect(pills(nodes).model!.value).toBe("5m");
    controlIn(nodes, "Filter models").onChangeText!("10");
    (controlIn(render(), "Filter models") as PickerProps).onSubmitEditing!({ nativeEvent: {} });
    expect(pills(render()).model!.value).toBe("10s");
  });

  it("clears the rest on a provider change, with Undo", async () => {
    useHost(
      vi.fn(async () => ({ entries: [MOCK, { ...MOCK, provider: "other", label: "Other" }] })),
    );
    const values = {
      provider: "mock",
      model: "ten-second-stream",
      mode: "load-test",
      thinking: "low",
    };
    const command: Command = {
      ...original,
      preset: { values, errors: [] },
      presetEditable: true,
    };
    const render = () => renderCommand(command);
    await loaded(render);
    choose(render, "provider", "Other");
    // Mode IDs belong to the provider, so the mode resets even before the new catalog loads.
    let nodes = render();
    expect([pills(nodes).model!.value, pills(nodes).mode!.value]).toEqual([
      "Don't change",
      "Don't change",
    ]);
    expect(textIn(nodes)).toContain("Changing to Other reset the model, mode and thinking.");
    controlIn(nodes, "Undo").onPress!();
    nodes = await loaded(render);
    expect(pills(nodes).model!.value).toBe("10s");
    expect(textIn(nodes)).not.toContain("Changing to Other");
    expect(textIn(nodes)).toContain("No changes");
  });

  it.each([
    { name: "a normal preset", values: { provider: "mock", mode: "load-test" }, errors: [] },
    {
      name: "a preset whose values all failed to parse",
      values: {},
      errors: [{ field: "provider" as const, message: "paseo-provider is empty" }],
    },
  ])("removes $name with Remove preset, and Undo restores it", async ({ values, errors }) => {
    useHost();
    const command: Command = {
      ...original,
      preset: { values, errors },
      presetEditable: true,
    };
    const onClose = vi.fn();
    const render = () => renderCommand(command, onClose);
    await loaded(render);
    controlIn(render(), "Remove preset").onPress!();
    let nodes = render();
    expect(controlIn(nodes, "Add preset")).toBeDefined();
    expect(textIn(nodes)).toContain("Preset removed.");
    // The file's errors go with it.
    expect(textIn(nodes)).not.toContain("paseo-provider is empty");
    expect(textIn(nodes)).toContain("Unsaved changes");
    expect(textIn(nodes)).not.toContain("Remove preset");

    controlIn(nodes, "Undo").onPress!();
    nodes = render();
    expect(textIn(nodes)).toContain("No changes");
    expect(textIn(nodes)).not.toContain("Preset removed.");
    controlIn(nodes, "Cancel").onPress!();
    expect(onClose).toHaveBeenCalledTimes(1);

    controlIn(render(), "Remove preset").onPress!();
    save.mockResolvedValueOnce({ revision: "r2" });
    await controlIn(render(), "Save").onPress!();
    expect(save.mock.lastCall![0]).toMatchObject({ preset: null });
  });

  it("removes the preset with No preset", async () => {
    useHost();
    const command: Command = {
      ...original,
      preset: { values: { provider: "mock" }, errors: [] },
      presetEditable: true,
    };
    const render = () => renderCommand(command);
    await loaded(render);
    choose(render, "provider", "No preset");
    const nodes = render();
    expect(controlIn(nodes, "Add preset")).toBeDefined();
    expect(textIn(nodes)).toContain("Preset removed.");
    save.mockResolvedValueOnce({ revision: "r2" });
    await controlIn(nodes, "Save").onPress!();
    expect(save.mock.lastCall![0]).toMatchObject({ preset: null });
  });

  it("clears the undo note and closes the picker on a reload from disk", async () => {
    useHost();
    const command: Command = {
      ...original,
      preset: {
        values: { provider: "mock", model: "ten-second-stream", thinking: "low" },
        errors: [],
      },
      presetEditable: true,
    };
    const onDisk = { ...command, revision: "new" };
    const target = { draft: draftOf(command), original: command };
    const render = () => renderEditor({ commands: [onDisk], problems: [] }, target);
    await loaded(render);
    choose(render, "model", "5m");
    expect(textIn(render())).toContain("5m has no thinking levels");
    openPill(render, "mode");
    controlIn(render(), "Discard changes and reload").onPress!();
    const nodes = render();
    expect(modal(nodes)).toBeUndefined();
    expect(textIn(nodes)).not.toContain("5m has no thinking levels");
    expect(nodes.some(({ props }) => props.accessibilityLabel === "Undo")).toBe(false);
    expect(pills(nodes).thinking!.value).toBe("Low");
  });

  it("keeps a catalog Default option apart from Don't change", async () => {
    // OpenCode lists `default` as a real thinking ID; Antigravity does the same for modes.
    const withDefaults = {
      ...MOCK,
      modes: [{ id: "default", label: "Default" }, ...MOCK.modes],
      models: MOCK.models.map((model) =>
        model.thinkingOptions
          ? {
              ...model,
              thinkingOptions: [
                { id: "default", label: "Default", isDefault: true },
                ...model.thinkingOptions,
              ],
            }
          : model,
      ),
    };
    useHost(vi.fn(async () => ({ entries: [withDefaults] })));
    const render = () => renderCommand(original);
    await loaded(render);
    controlIn(render(), "Add preset").onPress!();
    radio(render(), "Mock").onPress!();
    await loaded(render);
    choose(render, "model", "10s");
    expect(optionLabels(openPill(render, "mode"))).toEqual([
      "Don't change, Keep the new agent's mode",
      "Default",
      "Load Test",
      "Approval Test",
    ]);
    radio(render(), "Default").onPress!();
    expect(optionLabels(openPill(render, "thinking"))).toEqual([
      "Don't change, Keep the new agent's thinking",
      "Default",
      "Low",
      "High",
    ]);
    radio(render(), "Default").onPress!();

    save.mockResolvedValueOnce({ revision: "r2" });
    await controlIn(render(), "Save").onPress!();
    expect(save.mock.lastCall![0]).toMatchObject({
      preset: {
        provider: "mock",
        model: "ten-second-stream",
        mode: "default",
        thinking: "default",
      },
    });
  });

  it("keeps saved IDs when a missing provider is filled in, marking ones the host lacks", async () => {
    const { readSnapshot } = useHost();
    const command: Command = {
      ...original,
      preset: {
        values: { model: "gone", mode: "plan" },
        errors: [{ field: "provider", message: "paseo-provider is required for a preset" }],
      },
      presetEditable: true,
    };
    const render = () => renderCommand(command);
    let nodes = await loaded(render);
    expect(pills(nodes).provider).toMatchObject({ value: "Not set, required" });
    expect(pills(nodes).model).toMatchObject({
      value: "gone",
      accessibilityState: { disabled: true },
    });
    expect(textIn(nodes).match(/paseo-provider is required/g)).toHaveLength(1);
    expect(textIn(nodes)).toContain("Remove preset");
    choose(render, "provider", "Mock");
    readSnapshot.mockClear();
    nodes = await loaded(render);
    // Changing the provider reuses the host's provider list instead of reloading it.
    expect(readSnapshot).not.toHaveBeenCalled();
    expect(pills(nodes).model!.value).toBe("gone, not on this host");
    // The file's error is repaired in the draft.
    expect(textIn(nodes)).not.toContain("paseo-provider is required");
    expect(textIn(nodes)).toContain(
      "Mock on this host has no gone model, so picking this command in a new agent here changes nothing. Pick another model or remove the preset.",
    );
    expect(pills(nodes).mode!.value).toBe("plan, not on this host");
    expect(textIn(nodes)).toContain(
      "Mock on this host has no plan mode, so picking this command in a new agent here changes nothing. Pick another mode or remove the preset.",
    );
    expect(optionLabels(openPill(render, "model"))).toContain("gone, not on this host");
    modal(render())!.onOpenChange(false);
    save.mockResolvedValueOnce({ revision: "r2" });
    await controlIn(render(), "Save").onPress!();
    expect(save.mock.lastCall![0]).toMatchObject({
      preset: { provider: "mock", model: "gone", mode: "plan" },
    });
  });

  it("doesn't mark saved IDs unavailable while the provider is loading", async () => {
    useHost(vi.fn(async () => ({ entries: [{ ...MOCK, status: "loading" }, OFF] })));
    const command: Command = {
      ...original,
      preset: { values: { provider: "mock", model: "gone", mode: "plan" }, errors: [] },
      presetEditable: true,
    };
    const render = () => renderCommand(command);
    const nodes = await loaded(render);
    expect(pills(nodes).model!.value).toBe("gone");
    expect(pills(nodes).mode!.value).toBe("plan");
    expect(pills(nodes).thinking!.value).toBe("Don't change");
    expect(textIn(nodes)).not.toContain("changes nothing");
    expect(textIn(nodes)).toContain("Paseo is still loading Mock on this host…");
    const models = optionLabels(openPill(render, "model"));
    expect(models).toContain("gone");
    expect(models).not.toContain("gone, not on this host");
    modal(render())!.onOpenChange(false);
    const open = openPill(render, "thinking");
    expect(optionLabels(open)).toEqual(["Don't change, Keep the new agent's thinking"]);
    expect(textIn(open)).toContain("Loading this provider's settings…");
  });

  it("offers Retry for a provider with an error", async () => {
    const { readSnapshot } = useHost(
      vi.fn(async () => ({ entries: [{ ...MOCK, status: "error", error: "no key" }, OFF] })),
    );
    const values = { provider: "mock", model: "ten-second-stream", mode: "load-test" };
    const command: Command = { ...original, preset: { values, errors: [] }, presetEditable: true };
    const render = () => renderCommand(command);
    const failed = await loaded(render);
    expect(textIn(failed)).toContain("Couldn't check the mock provider on this host: no key.");
    expect(vi.getTimerCount()).toBe(0);
    readSnapshot.mockResolvedValue({ entries: [MOCK, OFF] } as never);
    controlIn(failed, "Retry").onPress!();
    const nodes = await loaded(render);
    expect(readSnapshot).toHaveBeenCalledTimes(2);
    expect(textIn(nodes)).not.toContain("Couldn't check");
    expect(all(nodes).some((n) => n.props.accessibilityLabel === "Retry")).toBe(false);
    expect(pills(nodes).model!.value).toBe("10s");
    expect(pills(nodes).mode!.value).toBe("Load Test");
  });

  it("shows a slow provider's options once it loads, without Retry or reopening", async () => {
    const { readSnapshot } = useHost(
      vi.fn(async () => ({ entries: [{ ...MOCK, status: "loading" }, OFF] })),
    );
    const command: Command = {
      ...original,
      preset: { values: { provider: "mock", model: "ten-second-stream" }, errors: [] },
      presetEditable: true,
    };
    const render = () => renderCommand(command);
    const loading = await loaded(render);
    expect(all(loading).some((n) => n.props.accessibilityLabel === "Retry")).toBe(false);
    expect(textIn(loading)).toContain("Paseo is still loading Mock on this host…");
    // However long it takes.
    for (let checks = 0; checks < 5; checks++) {
      await vi.advanceTimersByTimeAsync(3_000);
      await loaded(render);
    }
    expect(readSnapshot).toHaveBeenCalledTimes(6);
    readSnapshot.mockResolvedValue({ entries: [MOCK, OFF] } as never);
    await vi.advanceTimersByTimeAsync(3_000);
    const nodes = await loaded(render);
    expect(textIn(nodes)).not.toContain("still loading");
    expect(pills(nodes).model!.value).toBe("10s");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("checks a loading provider 1 second after the first list, then every 3 seconds", async () => {
    const { readSnapshot } = useHost(
      vi.fn(async () => ({ entries: [{ ...MOCK, status: "loading" }] })),
    );
    const command: Command = {
      ...original,
      preset: { values: { provider: "mock" }, errors: [] },
      presetEditable: true,
    };
    const render = () => renderCommand(command);
    await loaded(render);
    for (const [index, wait] of [1_000, 3_000, 3_000].entries()) {
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(readSnapshot).toHaveBeenCalledTimes(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(readSnapshot).toHaveBeenCalledTimes(index + 2);
      await loaded(render);
    }
  });

  it("checks a provider listed as loading at once when it's picked, then every 3 seconds", async () => {
    const slow = { ...MOCK, provider: "slow", label: "Slow", status: "loading" };
    const { readSnapshot } = useHost(vi.fn(async () => ({ entries: [MOCK, slow] })));
    const command: Command = {
      ...original,
      preset: { values: { provider: "mock" }, errors: [] },
      presetEditable: true,
    };
    const render = () => renderCommand(command);
    await loaded(render);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(readSnapshot).toHaveBeenCalledTimes(1);

    // Still loading, and a failed check stays quiet: both wait for the next one.
    readSnapshot.mockRejectedValueOnce(new Error("offline"));
    choose(render, "provider", "Slow");
    const nodes = await loaded(render);
    expect(readSnapshot).toHaveBeenCalledTimes(2);
    expect(textIn(nodes)).toContain("still loading Slow");
    expect(textIn(nodes)).not.toContain("offline");
    await vi.advanceTimersByTimeAsync(2_999);
    expect(readSnapshot).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await loaded(render);
    expect(readSnapshot).toHaveBeenCalledTimes(3);

    // Picking it again later checks at once again.
    choose(render, "provider", "Mock");
    await loaded(render);
    readSnapshot.mockResolvedValue({ entries: [MOCK, { ...slow, status: "ready" }] });
    choose(render, "provider", "Slow");
    expect(textIn(await loaded(render))).not.toContain("still loading");
    expect(readSnapshot).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("remembers that a provider turned out not to be installed after another is picked", async () => {
    const other = { ...MOCK, provider: "other", label: "Other" };
    const { readSnapshot } = useHost(
      vi.fn(async () => ({ entries: [{ ...MOCK, status: "loading" }, other] })),
    );
    const command: Command = {
      ...original,
      preset: { values: { provider: "mock" }, errors: [] },
      presetEditable: true,
    };
    const render = () => renderCommand(command);
    await loaded(render);
    readSnapshot.mockResolvedValue({ entries: [{ ...MOCK, status: "unavailable" }, other] });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(textIn(await loaded(render))).toContain("isn't installed on this host");
    expect(optionLabels(openPill(render, "provider"))).toEqual([
      "No preset",
      "Other",
      "mock, not on this host",
    ]);
    radio(render(), "Other").onPress!();
    await loaded(render);
    expect(optionLabels(openPill(render, "provider"))).toEqual(["No preset", "Other"]);
  });

  it.each(["the editor unmounts", "another provider is picked"])(
    "stops checking a loading provider when %s",
    async (how) => {
      const other = { ...MOCK, provider: "other", label: "Other" };
      const { readSnapshot } = useHost(
        vi.fn(async () => ({ entries: [{ ...MOCK, status: "loading" }, other] })),
      );
      const command: Command = {
        ...original,
        preset: { values: { provider: "mock" }, errors: [] },
        presetEditable: true,
      };
      const render = () => renderCommand(command);
      await loaded(render);
      const late = deferred<{ entries: unknown[] }>();
      readSnapshot.mockReturnValueOnce(late.promise as never);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(readSnapshot).toHaveBeenCalledTimes(2);
      if (how === "the editor unmounts") for (const cleanup of cleanups.splice(0)) cleanup?.();
      else {
        choose(render, "provider", "Other");
        // Other's catalog comes from the list already read.
        await loaded(render);
        expect(optionLabels(openPill(render, "model"))).toContain("10s");
      }
      const states = [...hookStates];
      late.resolve({ entries: [] });
      await flush();
      // The late list is dropped, and nothing asks for another.
      expect(hookStates).toEqual(states);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(readSnapshot).toHaveBeenCalledTimes(2);
    },
  );

  it("shows the preset as a summary with Retry when the catalog fails, and saves without it", async () => {
    const readSnapshot = vi.fn(async () => {
      throw new Error("offline");
    });
    useHost(readSnapshot as never);
    const command: Command = {
      ...original,
      preset: { values: { provider: "mock", mode: "load-test" }, errors: [] },
      presetEditable: true,
    };
    const render = () => renderCommand(command);
    expect(textIn(render())).toContain("Loading this host's providers…");
    const nodes = await loaded(render);
    expect(pills(nodes)).toEqual({});
    expect(deepTextIn(nodes)).toContain("Provider mock\n");
    expect(deepTextIn(nodes)).toContain("· Mode load-test");
    expect(textIn(nodes)).toContain("Couldn't load this host's providers: offline.");
    expect(textIn(nodes)).toContain("Remove preset");

    controlIn(nodes, "Retry").onPress!();
    readSnapshot.mockResolvedValueOnce({ entries: [MOCK] } as never);
    expect(Object.keys(pills(await loaded(render)))).toEqual(["provider", "model", "mode"]);

    controlIn(render(), "Command template").onChangeText!("Changed");
    save.mockResolvedValueOnce({ revision: "r2" });
    await controlIn(render(), "Save").onPress!();
    expect(save.mock.lastCall![0]).not.toHaveProperty("preset");
  });

  const setHostStatus = (status: string) => {
    hosts.value = [{ serverId: "host", label: "Host", status }];
  };
  const offlineClient = () => {
    throw new Error("Paseo host is disconnected: host-id");
  };

  it("keeps the pills and an open picker when Retry fails, until the host is back", async () => {
    const { readSnapshot } = useHost(
      vi.fn(async () => ({ entries: [{ ...MOCK, status: "error", error: "no key" }, OFF] })),
    );
    setHostStatus("online");
    const command: Command = {
      ...original,
      preset: { values: { provider: "mock" }, errors: [] },
      presetEditable: true,
    };
    const render = () => renderCommand(command);
    const nodes = await loaded(render);
    const pending = deferred<never>();
    readSnapshot.mockReturnValueOnce(pending.promise);
    controlIn(nodes, "Retry").onPress!();
    await loaded(render);
    expect(modal(openPill(render, "provider"))?.title).toBe("Provider");

    setHostStatus("offline");
    pending.reject(new Error("offline"));
    await flush();
    const failed = await loaded(render);
    expect(textIn(failed)).toContain(
      "Couldn't reload this host's providers, so these choices may be out of date: offline.",
    );
    expect(textIn(failed)).not.toContain("no key");
    expect(all(failed).filter((n) => n.props.accessibilityLabel === "Retry")).toHaveLength(1);
    expect(controlIn(failed, "Fill from agent profiles").disabled).toBe(true);
    expect(modal(failed)?.title).toBe("Provider");

    setHostStatus("online");
    render();
    const recovered = await loaded(render);
    expect(textIn(recovered)).not.toContain("out of date");
    expect(textIn(recovered)).toContain("no key");
    expect(modal(recovered)?.title).toBe("Provider");
  });

  const BAD = { ...MOCK, provider: "bad", label: "Bad", status: "error", error: "no key" };
  /** Fails a Retry for the saved, broken provider as the host drops, then picks the ready one. */
  async function pickAfterFailedRetry({ readSnapshot }: ReturnType<typeof useHost>) {
    setHostStatus("online");
    const command: Command = {
      ...original,
      preset: { values: { provider: "bad" }, errors: [] },
      presetEditable: true,
    };
    const render = () => renderCommand(command);
    const nodes = await loaded(render);
    readSnapshot.mockRejectedValueOnce(new Error("offline"));
    setHostStatus("offline");
    controlIn(nodes, "Retry").onPress!();
    await loaded(render);
    choose(render, "provider", "Mock");
    await loaded(render);
    /** Reconnects, leaving the reload waiting for the returned reply. */
    const reconnect = async () => {
      const reply = deferred<{ entries: (typeof MOCK)[] }>();
      readSnapshot.mockReturnValueOnce(reply.promise as never);
      setHostStatus("online");
      render();
      await loaded(render);
      return reply;
    };
    return { render, reconnect };
  }

  it("keeps an open picker's options while the list reloads", async () => {
    const { render, reconnect } = await pickAfterFailedRetry(
      useHost(vi.fn(async () => ({ entries: [BAD, MOCK] }))),
    );
    const modes = optionLabels(openPill(render, "mode"));
    expect(modes).toContain("Load Test");
    const reply = await reconnect();
    expect(textIn(render())).not.toContain("out of date");
    expect(optionLabels(render())).toEqual(modes);
    expect(textIn(render())).not.toContain("Loading this provider's settings…");
    reply.resolve({ entries: [MOCK] });
    await flush();
    await loaded(render);
    expect(optionLabels(render())).toEqual(modes);
  });

  it("picks nothing with Enter while the highlighted model isn't listed", async () => {
    const { render, reconnect } = await pickAfterFailedRetry(
      useHost(vi.fn(async () => ({ entries: [BAD, MOCK] }))),
    );
    choose(render, "model", "10s");
    await loaded(render);
    const filter = () => controlIn(render(), "Filter models") as PickerProps;
    openPill(render, "model");
    // The mocked state outlives the first picker, so clear its highlight before moving to 5m.
    filter().onChangeText!("");
    filter().onKeyPress!({ nativeEvent: { key: "ArrowDown" }, preventDefault: vi.fn() });

    // A restarted host's first list says every provider is loading.
    const reply = await reconnect();
    reply.resolve({ entries: [{ ...MOCK, status: "loading" }] });
    await flush();
    expect(optionLabels(await loaded(render)).join()).not.toContain("5m");
    filter().onSubmitEditing!({ nativeEvent: {} });
    expect(modal(render())?.title).toBe("Model");
    expect(pills(render()).model!.value).toBe("ten-second-stream");

    // The highlight comes back with its option.
    await vi.advanceTimersByTimeAsync(1_000);
    await loaded(render);
    filter().onSubmitEditing!({ nativeEvent: {} });
    expect(modal(render())).toBeUndefined();
    expect(pills(render()).model!.value).toBe("5m");
  });

  it("checks a loading provider after a failed Retry, and clears the failure once a check works", async () => {
    const { readSnapshot } = useHost(
      vi.fn(async () => ({ entries: [BAD, { ...MOCK, status: "loading" }] })),
    );
    const command: Command = {
      ...original,
      preset: { values: { provider: "bad" }, errors: [] },
      presetEditable: true,
    };
    const render = () => renderCommand(command);
    const nodes = await loaded(render);
    readSnapshot.mockRejectedValueOnce(new Error("timed out"));
    controlIn(nodes, "Retry").onPress!();
    await loaded(render);

    readSnapshot.mockRejectedValueOnce(new Error("still down"));
    choose(render, "provider", "Mock");
    const failed = await loaded(render);
    expect(readSnapshot).toHaveBeenCalledTimes(3);
    expect(textIn(failed)).toContain("may be out of date: timed out.");
    expect(controlIn(failed, "Fill from agent profiles").disabled).toBe(true);

    readSnapshot.mockResolvedValue({ entries: [BAD, MOCK] });
    await vi.advanceTimersByTimeAsync(3_000);
    const nodesAfter = await loaded(render);
    expect(textIn(nodesAfter)).not.toContain("out of date");
    expect(controlIn(nodesAfter, "Fill from agent profiles").disabled).toBe(false);
    expect(optionLabels(openPill(render, "model"))).toContain("10s");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("still offers Retry after a failed reload once the preset is removed", async () => {
    const { readSnapshot } = useHost(
      vi.fn(async () => ({ entries: [{ ...MOCK, status: "error", error: "no key" }, OFF] })),
    );
    const command: Command = {
      ...original,
      preset: { values: { provider: "mock" }, errors: [] },
      presetEditable: true,
    };
    const render = () => renderCommand(command);
    readSnapshot.mockResolvedValueOnce({
      entries: [{ ...MOCK, status: "error", error: "no key" }, OFF],
    } as never);
    readSnapshot.mockRejectedValueOnce(new Error("offline"));
    controlIn(await loaded(render), "Retry").onPress!();
    controlIn(await loaded(render), "Remove preset").onPress!();
    const removed = await loaded(render);
    expect(controlIn(removed, "Add preset")).toBeDefined();
    expect(textIn(removed)).toContain("may be out of date: offline.");
    controlIn(removed, "Retry").onPress!();
    expect(textIn(await loaded(render))).not.toContain("out of date");
  });

  it("reads the providers again once an offline host reconnects, but not after a good read", async () => {
    const { client, readSnapshot } = useHost();
    paseo.client = offlineClient;
    setHostStatus("connecting");
    const command: Command = {
      ...original,
      preset: { values: { provider: "mock" }, errors: [] },
      presetEditable: true,
    };
    const render = () => renderCommand(command);
    const failed = textIn(await loaded(render));
    expect(failed).toContain("Couldn't load this host's providers: the host couldn't be reached.");
    expect(failed).not.toContain("host-id");

    paseo.client = client;
    setHostStatus("online");
    render();
    expect(pills(await loaded(render))).toHaveProperty("provider");
    expect(readSnapshot).toHaveBeenCalledTimes(1);

    setHostStatus("offline");
    expect(pills(await loaded(render))).toHaveProperty("provider");
    setHostStatus("online");
    render();
    await loaded(render);
    expect(readSnapshot).toHaveBeenCalledTimes(1);
  });

  it("lists a loaded provider's models offline, and keeps checking one that was loading", async () => {
    const other = { ...MOCK, provider: "other", label: "Other" };
    const { client, readSnapshot } = useHost(
      vi.fn(async () => ({
        entries: [MOCK, other, { ...MOCK, provider: "slow", label: "Slow", status: "loading" }],
      })),
    );
    const command: Command = {
      ...original,
      preset: { values: { provider: "mock" }, errors: [] },
      presetEditable: true,
    };
    const render = () => renderCommand(command);
    await loaded(render);
    paseo.client = offlineClient;
    setHostStatus("offline");
    choose(render, "provider", "Other");
    expect(textIn(await loaded(render))).not.toContain("couldn't be reached");
    expect(optionLabels(openPill(render, "model"))).toContain("10s");
    modal(render())!.onOpenChange(false);

    choose(render, "provider", "Slow");
    await loaded(render);
    await vi.advanceTimersByTimeAsync(3_000);
    const offline = textIn(await loaded(render));
    expect(offline).toContain("Paseo is still loading Slow on this host…");
    expect(offline).not.toContain("host-id");

    paseo.client = client;
    readSnapshot.mockResolvedValue({ entries: [{ ...MOCK, provider: "slow" }] });
    setHostStatus("online");
    render();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(textIn(await loaded(render))).not.toContain("still loading");
    expect(optionLabels(openPill(render, "model"))).toContain("10s");
  });

  it("lets thinking without a model be cleared, and blocks saving it with another preset edit", async () => {
    useHost();
    const command: Command = {
      ...original,
      preset: {
        values: { provider: "mock", thinking: "high" },
        errors: [{ field: "thinking", message: "paseo-thinking needs paseo-model" }],
      },
      presetEditable: true,
    };
    const render = () => renderCommand(command);
    await loaded(render);
    choose(render, "mode", "Load Test");
    let nodes = render();
    // Still unrepaired: the draft's thinking still has no model.
    expect(textIn(nodes)).toContain("paseo-thinking needs paseo-model");
    expect(pills(nodes).thinking).toMatchObject({
      value: "high, needs a model",
      accessibilityState: { disabled: false },
    });
    expect(textIn(nodes)).toContain(
      "Thinking needs a model. Pick a model, or set thinking to Don't change.",
    );
    expect(controlIn(nodes, "Save").disabled).toBe(true);

    choose(render, "thinking", "Don't change");
    nodes = render();
    expect(textIn(nodes)).not.toContain("paseo-thinking needs paseo-model");
    expect(controlIn(nodes, "Save").disabled).toBe(false);
    save.mockResolvedValueOnce({ revision: "r2" });
    await controlIn(nodes, "Save").onPress!();
    expect(save.mock.lastCall![0]).toMatchObject({
      preset: { provider: "mock", mode: "load-test" },
    });
  });

  it("warns that a preset edit removes a key whose value couldn't be read", async () => {
    useHost();
    const command: Command = {
      ...original,
      preset: {
        values: { provider: "mock" },
        errors: [{ field: "model", message: "paseo-model can't contain spaces" }],
      },
      presetEditable: true,
    };
    const render = () => renderCommand(command);
    const warning = "Saving removes the paseo-model line, since its value couldn't be read.";
    const nodes = await loaded(render);
    expect(textIn(nodes)).not.toContain(warning);
    choose(render, "mode", "Load Test");
    expect(textIn(render())).toContain(warning);
  });

  it("hides a model's saved thinking error once a model is picked", async () => {
    useHost();
    const command: Command = {
      ...original,
      preset: {
        values: { provider: "mock", thinking: "high" },
        errors: [{ field: "thinking", message: "paseo-thinking needs paseo-model" }],
      },
      presetEditable: true,
    };
    const render = () => renderCommand(command);
    expect(textIn(await loaded(render))).toContain("paseo-thinking needs paseo-model");
    choose(render, "model", "10s");
    expect(textIn(render())).not.toContain("paseo-thinking needs paseo-model");
  });

  it("saves a preset with an unreadable key after it's removed and added back unchanged", async () => {
    useHost();
    const command: Command = {
      ...original,
      preset: {
        values: { provider: "mock" },
        errors: [{ field: "mode", message: "paseo-mode can't be null" }],
      },
      presetEditable: true,
    };
    const render = () => renderCommand(command);
    const warning = "Saving removes the paseo-mode line, since its value couldn't be read.";
    await loaded(render);
    // Undoing the removal leaves nothing to save.
    controlIn(render(), "Remove preset").onPress!();
    controlIn(render(), "Undo").onPress!();
    let nodes = render();
    expect(textIn(nodes)).toContain("No changes");
    expect(controlIn(nodes, "Save").disabled).toBe(true);

    controlIn(render(), "Remove preset").onPress!();
    controlIn(render(), "Add preset").onPress!();
    radio(render(), "Mock").onPress!();
    nodes = await loaded(render);
    expect(textIn(nodes)).toContain("Unsaved changes");
    expect(textIn(nodes)).toContain(warning);
    expect(controlIn(nodes, "Save").disabled).toBe(false);
    save.mockResolvedValueOnce({ revision: "r2" });
    await controlIn(nodes, "Save").onPress!();
    expect(save.mock.lastCall![0]).toMatchObject({ preset: { provider: "mock" } });
  });

  it("lets a saved model be cleared while its provider is loading", async () => {
    useHost(vi.fn(async () => ({ entries: [{ ...MOCK, status: "loading" }, OFF] })));
    const command: Command = {
      ...original,
      preset: { values: { provider: "mock", model: "gone", mode: "plan" }, errors: [] },
      presetEditable: true,
    };
    const render = () => renderCommand(command);
    await loaded(render);
    choose(render, "model", "Don't change");
    save.mockResolvedValueOnce({ revision: "r2" });
    await controlIn(render(), "Save").onPress!();
    expect(save.mock.lastCall![0]).toMatchObject({ preset: { provider: "mock", mode: "plan" } });
    expect(save.mock.lastCall![0].preset).not.toHaveProperty("model", "gone");
  });

  it("picks the focused option with Space even after the options change", () => {
    // Refs persist across these renders, as they would in React.
    const refs: { current: unknown }[] = [];
    let refIndex = 0;
    vi.mocked(useRef).mockImplementation(((initial: unknown) => {
      const index = refIndex++;
      if (index === refs.length) refs.push({ current: initial });
      return refs[index]!;
    }) as typeof useRef);
    const onPick = vi.fn();
    const option = (value: string | undefined, label: string) => ({ value, label });
    const render = (options: { value: string | undefined; label: string }[]) => {
      refIndex = 0;
      startRender();
      effectIndex = 0;
      return all(
        elements(
          PresetPicker({
            theme,
            field: "mode",
            options,
            value: undefined,
            note: null,
            onPick,
            onClose: vi.fn(),
          }),
        ),
      );
    };
    const dontChange = option(undefined, "Don't change");
    const nodes = render([dontChange, option("load-test", "Load Test")]);
    radio(nodes, "Load Test").onFocus!();
    // The catalog adds a mode ahead of the focused one.
    const next = render([
      dontChange,
      option("approval-test", "Approval Test"),
      option("load-test", "Load Test"),
    ]);
    const group = next.find(({ props }) => props.accessibilityRole === "radiogroup")!;
    (group.props as { onKeyDown(event: object): void }).onKeyDown({
      key: " ",
      preventDefault: vi.fn(),
    });
    expect(onPick).toHaveBeenCalledWith("load-test");
    // A focused option that's gone picks nothing.
    onPick.mockClear();
    const gone = render([dontChange, option("approval-test", "Approval Test")]);
    const goneGroup = gone.find(({ props }) => props.accessibilityRole === "radiogroup")!;
    (goneGroup.props as { onKeyDown(event: object): void }).onKeyDown({
      key: " ",
      preventDefault: vi.fn(),
    });
    expect(onPick).not.toHaveBeenCalled();
    vi.mocked(useRef).mockImplementation(((initial: unknown) => ({
      current: initial,
    })) as typeof useRef);
  });

  it("shows a preset that isn't editable as a summary, with its errors", async () => {
    const { client } = useHost();
    const command: Command = {
      ...original,
      fileName: "review.md",
      preset: {
        values: { model: "x" },
        errors: [{ field: "provider", message: "paseo-provider appears more than once" }],
      },
      presetEditable: false,
    };
    const nodes = await loaded(() => renderCommand(command));
    expect(client).not.toHaveBeenCalled();
    expect(pills(nodes)).toEqual({});
    expect(textIn(nodes)).not.toContain("Remove preset");
    expect(deepTextIn(nodes)).toContain(
      "This file's header prevents editing the preset here. Edit it in review.md.",
    );
    expect(deepTextIn(nodes)).toContain("Model x");
    expect(textIn(nodes)).toContain("paseo-provider appears more than once");
  });

  it("reads nothing from the host for a locked preset-less command", async () => {
    const command: Command = { ...original, presetEditable: false };
    const { client } = useHost();
    const nodes = await loaded(() => renderCommand(command));
    expect(client).not.toHaveBeenCalled();
    expect(deepTextIn(nodes)).toContain("None");
  });

  it("reads the host to resolve names for a locked preset with a provider", async () => {
    const command: Command = {
      ...original,
      preset: {
        values: { provider: "mock", model: "ten-second-stream" },
        errors: [],
      },
      presetEditable: false,
    };
    const { client } = useHost();
    const nodes = await loaded(() => renderCommand(command));
    expect(client).toHaveBeenCalledWith("host");
    expect(deepTextIn(nodes)).toContain("Provider Mock");
    expect(deepTextIn(nodes)).toContain("· Model 10s");
  });

  it("ignores a provider read that fails after reload disables it", async () => {
    const pending = deferred<never>();
    const { readSnapshot } = useHost();
    readSnapshot.mockReturnValueOnce(pending.promise);
    const locked = { ...original, revision: "locked", presetEditable: false };
    const target = { draft: draftOf(original), original };
    const render = () => renderEditor({ commands: [locked], problems: [] }, target);

    const nodes = await loaded(render);
    expect(readSnapshot).toHaveBeenCalledOnce();
    controlIn(nodes, "Discard changes and reload").onPress!();
    await loaded(render);
    const before = deepTextIn(render());
    pending.reject(new Error("offline"));
    await flush();
    expect(deepTextIn(await loaded(render))).toEqual(before);
    expect(readSnapshot).toHaveBeenCalledOnce();
  });

  it("drops cached profiles and catalog state when reload toggles catalog reads", async () => {
    const get = vi.fn(async () => ({ config: { agentProfiles: [] } }));
    const { readSnapshot } = useHost(undefined, { get });
    const editable: Command = {
      ...original,
      revision: "r1",
      preset: { values: { provider: "mock", model: "ten-second-stream" }, errors: [] },
      presetEditable: true,
    };
    const locked: Command = { ...original, revision: "r2", presetEditable: false };
    const editableAgain: Command = { ...original, revision: "r3", presetEditable: true };
    let onDisk: Command = editable;
    const target = { draft: draftOf(editable), original: editable };
    const render = () => renderEditor({ commands: [onDisk], problems: [] }, target);

    let nodes = await loaded(render);
    expect(readSnapshot).toHaveBeenCalledTimes(1);
    expect(pills(nodes).model?.value).toBe("10s");
    controlIn(nodes, "Fill from agent profiles").onPress!();
    await flush();
    modal(render())!.onOpenChange(false);
    expect(get).toHaveBeenCalledTimes(1);
    const cachedProfiles = expect.objectContaining({
      state: expect.objectContaining({ status: "ready" }),
      loaded: expect.any(String),
    });
    const cachedList = expect.objectContaining({
      snapshot: await readSnapshot.mock.results[0]!.value,
    });
    expect(hookStates).toContainEqual(cachedProfiles);
    expect(hookStates).toContainEqual(cachedList);

    // Reloading to a locked preset-less command disables catalog reads.
    onDisk = locked;
    controlIn(render(), "Discard changes and reload").onPress!();
    nodes = await loaded(render);
    expect(hookStates).not.toContainEqual(cachedProfiles);
    expect(hookStates).not.toContainEqual(cachedList);
    expect(readSnapshot).toHaveBeenCalledTimes(1);
    expect(deepTextIn(nodes)).toContain("None");

    // Reloading back to editable reads the providers and profiles again.
    onDisk = editableAgain;
    controlIn(render(), "Discard changes and reload").onPress!();
    expect(textIn(render())).toContain("Loading this host's providers…");
    nodes = await loaded(render);
    expect(readSnapshot).toHaveBeenCalledTimes(2);
    expect(controlIn(nodes, "Add preset")).toBeDefined();
    controlIn(nodes, "Fill from agent profiles").onPress!();
    await flush();
    expect(get).toHaveBeenCalledTimes(2);
  });
});

it("disables Save while offline or without a ready list, keeping the draft for when it recovers", async () => {
  const snapshot = { commands: [original], problems: [] };
  const ready: CommandStoreState = { status: "ready", snapshot };
  const target = { draft: draftOf(original), original };
  // The editor state is the first useState; keep it open across renders.
  hookStates.push(target);
  const render = (state: CommandStoreState = ready) => renderSettingsEditor(state);
  controlIn(render(), "Command template").onChangeText!("Edited offline");
  expect(controlIn(render(), "Save").disabled).toBe(false);

  hosts.value = [{ serverId: "host", label: "Laptop", status: "connecting" }];
  const offline = render();
  expect(textIn(offline)).toContain(
    "Not connected to Laptop. Changes can't be saved and typed slash commands can't run until it reconnects.",
  );
  expect(controlIn(offline, "Save").disabled).toBe(true);
  await controlIn(offline, "Save").onPress!();
  expect(save).not.toHaveBeenCalled();
  expect(controlIn(offline, "Cancel").disabled).toBe(false);
  expect(backIn(offline).disabled).toBe(false);
  controlIn(offline, "Command template").onChangeText!("Edited while offline");
  expect(controlIn(render(), "Command template").value).toBe("Edited while offline");

  hosts.value = [{ serverId: "host", label: "Laptop", status: "online" }];
  const reconnecting = render({ status: "reconnecting", lastGood: snapshot });
  expect(controlIn(reconnecting, "Save").disabled).toBe(true);
  expect(textIn(reconnecting)).not.toContain("Not connected");

  const recovered = render();
  expect(controlIn(recovered, "Command template").value).toBe("Edited while offline");
  expect(controlIn(recovered, "Save").disabled).toBe(false);
  save.mockResolvedValueOnce({ revision: "saved" });
  await controlIn(recovered, "Save").onPress!();
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ template: "Edited while offline" }));
});

it("disables Save in the editor alone when it can't write", () => {
  const draft = {
    name: "fresh",
    description: "",
    argumentHint: "",
    template: "Review",
    preset: {},
  };
  expect(controlIn(renderEditor(null, { draft }), "Save").disabled).toBe(false);
  hookStates.length = 0;
  expect(controlIn(renderEditor(null, { draft }, vi.fn(), false), "Save").disabled).toBe(true);
});

it.each([
  { fontSize: undefined, height: 280 },
  { fontSize: { base: 10, sm: 9 }, height: 200 },
  { fontSize: { base: 21, sm: 18 }, height: 420 },
])(
  "scales the template editor's height with the Interface size ($height)",
  ({ fontSize, height }) => {
    startRender();
    const nodes = elements(
      CommandEditor({
        theme: { colors: {}, fontSize } as Theme,
        hostId: "host",
        hostLabel: "Host",
        snapshot: null,
        canWrite: true,
        target: { draft: draftOf(original) },
        onClose: vi.fn(),
      }),
    );
    const template = controlIn(nodes, "Command template") as UiProps & { style?: unknown };
    expect(flatStyle(template.style)).toMatchObject({
      height,
      fontFamily: "monospace",
      fontSize: fontSize?.base ?? 14,
    });
  },
);

describe("argument hint", () => {
  const hintRow = (nodes: ReactElement<UiProps>[]) =>
    nodes.find(({ type, props }) => type === "SettingsRow" && props.label === "Argument hint")!;
  const hintField = (nodes: ReactElement<UiProps>[]) =>
    (
      Children.toArray(hintRow(nodes).props.children) as ReactElement<
        UiProps & { placeholder?: string }
      >[]
    )[0]!;

  it("edits and saves the hint, with the derived hint as the placeholder", async () => {
    const command: Command = { ...original, template: "Compare $1 with $2" };
    const render = () => renderCommand(command);

    let field = hintField(render());
    expect(field.type).toBe("TextInput");
    expect(field.props).toMatchObject({
      accessibilityLabel: "Argument hint",
      placeholder: "[arg1] [arg2…]",
      value: "",
    });
    expect(controlIn(render(), "Save").disabled).toBe(true);
    controlIn(render(), "Command template").onChangeText!("Compare $1");
    expect(hintField(render()).props.placeholder).toBe("None");

    controlIn(render(), "Argument hint").onChangeText!("[base] [head]");
    field = hintField(render());
    expect(field.props.value).toBe("[base] [head]");
    expect(textIn(render())).toContain("Unsaved changes");
    await controlIn(render(), "Save").onPress!();
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ argumentHint: "[base] [head]", template: "Compare $1" }),
    );
  });

  it("enables Save for a hint-only change", () => {
    const command: Command = { ...original, argumentHint: "[file]" };
    const render = () => renderCommand(command);
    expect(hintField(render()).props.value).toBe("[file]");
    expect(controlIn(render(), "Save").disabled).toBe(true);
    controlIn(render(), "Argument hint").onChangeText!("");
    expect(controlIn(render(), "Save").disabled).toBe(false);
  });

  it("says a save quotes an unquoted bracket hint while it's unchanged", () => {
    const command: Command = {
      ...original,
      argumentHint: "[file]",
      warnings: ["Quote the argument-hint so other tools (like OpenCode) can read this file"],
    };
    const render = () => renderCommand(command);
    expect(hintRow(render()).props.hint).toContain(
      "Saving adds quotes so other tools (like OpenCode) can read the file.",
    );
    controlIn(render(), "Argument hint").onChangeText!("[path]");
    expect(hintRow(render()).props.hint).not.toContain("Saving adds quotes");
  });

  it("saves an untouched form to quote an unquoted bracket hint, and closes without asking", async () => {
    const command: Command = {
      ...original,
      argumentHint: "[file]",
      warnings: ["Quote the argument-hint so other tools (like OpenCode) can read this file"],
    };
    const onClose = vi.fn();
    const render = () => renderCommand(command, onClose);
    const nodes = render();
    expect(controlIn(nodes, "Save").disabled).toBe(false);
    expect(textIn(nodes)).not.toContain("No changes");
    expect(textIn(nodes)).not.toContain("Unsaved changes");

    controlIn(nodes, "Cancel").onPress!();
    expect(onClose).toHaveBeenCalledOnce();
    expect(render().find(({ type }) => type === "Modal")).toBeUndefined();

    await controlIn(render(), "Save").onPress!();
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ argumentHint: "[file]" }));
  });

  it("shows a hint it can't edit as read-only text and doesn't send it", async () => {
    const command: Command = {
      ...original,
      argumentHint: "[file] [focus]",
      argumentHintEditable: false,
    };
    const render = () => renderCommand(command);
    const nodes = render();
    expect(hintRow(nodes).props.hint).toBe(
      "This file's header prevents editing the argument hint here. Edit it in the Markdown file.",
    );
    const field = hintField(nodes);
    expect(field.type).toBe("Text");
    expect(field.props).toMatchObject({ selectable: true });
    expect(field.props.accessibilityLabel).toBeUndefined();
    expect(Children.toArray(field.props.children).join("")).toBe("[file] [focus]");
    expect(nodes.some(({ props }) => props.accessibilityLabel === "Argument hint")).toBe(false);

    controlIn(render(), "Command template").onChangeText!("Changed");
    await controlIn(render(), "Save").onPress!();
    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0]![0]).not.toHaveProperty("argumentHint");
  });

  it("shows the derived hint, or None, for an empty read-only hint", () => {
    const command: Command = { ...original, template: "$1 $2 $3", argumentHintEditable: false };
    const nodes = renderCommand(command);
    expect(Children.toArray(hintField(nodes).props.children).join("")).toBe(
      "[arg1] [arg2] [arg3…]",
    );
  });
});

describe("copy template", () => {
  const copies = (nodes: ReturnType<typeof renderEditor>) =>
    nodes.filter(({ props }) => props.accessibilityLabel === "Copy template");

  it("copies the draft's template beside the Template title, and is off while it's empty", async () => {
    copyText.mockResolvedValue(undefined);
    const render = () => renderCommand(original);
    const [button] = copies(render());
    expect(copies(render())).toHaveLength(1);
    expect(button!.props.disabled).toBe(false);
    controlIn(render(), "Command template").onChangeText!("Unsaved edit");
    await copies(render())[0]!.props.onPress!();
    await vi.waitFor(() =>
      expect(toast.show).toHaveBeenCalledWith("Copied template", { variant: "success" }),
    );
    expect(copyText).toHaveBeenCalledExactlyOnceWith("Unsaved edit");

    controlIn(render(), "Command template").onChangeText!("");
    expect(copies(render())[0]!.props.disabled).toBe(true);
  });

  it("toasts a failure and leaves the draft alone", async () => {
    copyText.mockRejectedValue(new Error("Clipboard unavailable."));
    const render = () => renderCommand(original);
    await copies(render())[0]!.props.onPress!();
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(
        "Couldn't copy template: Clipboard unavailable",
      ),
    );
    expect(toast.show).not.toHaveBeenCalled();
    expect(controlIn(render(), "Command template").value).toBe("Review this");
    expect(textIn(render())).not.toContain("Unsaved changes");
  });

  it.each<[string, Snapshot]>([
    ["changed", { commands: [{ ...original, revision: "new" }], problems: [] }],
    [
      "unreadable",
      {
        commands: [],
        problems: [{ fileName: "review.md", revision: "x", name: "review", error: "empty" }],
      },
    ],
    ["deleted", { commands: [], problems: [] }],
  ])("is also offered with the warning when the file was %s", (_state, snapshot) => {
    const nodes = renderEditor(snapshot, { draft: draftOf(original), original });
    expect(textIn(nodes)).toContain("so saving will fail");
    expect(copies(nodes)).toHaveLength(2);
  });
});

it.each([
  [{ focus: "name" as const }, true],
  [{}, false],
])("focuses the name field for Rename (%o)", (extra, focused) => {
  const nodes = renderEditor(null, { draft: draftOf(original), original, ...extra });
  expect(controlIn(nodes, "Command name").autoFocus).toBe(focused);
});

describe("sample arguments", () => {
  const toggle = "Test with sample arguments";
  const setup = (template: string) => {
    const target = {
      draft: { ...draftOf(original), template },
      original: { ...original, template },
    };
    const render = () => renderEditor({ commands: [target.original], problems: [] }, target);
    controlIn(render(), toggle).onPress!();
    return render;
  };

  it("starts collapsed", () => {
    const nodes = renderEditor(null, { draft: draftOf(original), original });
    expect(controlIn(nodes, toggle)["aria-expanded"]).toBe(false);
    expect(nodes.some(({ props }) => props.accessibilityLabel === "Sample arguments")).toBe(false);
  });

  it("previews the expansion without making the form dirty", () => {
    const render = setup("Review $1 for $2");
    expect(controlIn(render(), toggle)["aria-expanded"]).toBe(true);
    controlIn(render(), "Sample arguments").onChangeText!('a.ts "edge cases"');
    const nodes = render();
    expect(textIn(nodes)).toContain("Review a.ts for edge cases");
    expect(textIn(nodes)).toContain("No changes");
    expect(textIn(nodes)).not.toContain("Unsaved changes");
    // The placeholder is the hint autocomplete shows: here, the derived one.
    expect(controlIn(nodes, "Sample arguments")).toMatchObject({
      placeholder: "[arg1] [arg2…]",
    });
  });

  it("takes multiline arguments, as a typed command does", () => {
    const render = setup("Review $1 for $2. All: $ARGUMENTS");
    expect(controlIn(render(), "Sample arguments").multiline).toBe(true);
    controlIn(render(), "Sample arguments").onChangeText!("a.ts\nedge\ncases");
    expect(textIn(render())).toContain("Review a.ts for edge cases. All: a.ts\nedge\ncases");
  });

  it.each([
    ["   ", "", "Write a template first."],
    ["   ", "stray", "Write a template first."],
    ["Run !`ls` $ARGUMENTS", "x", "This template has a shell block, so it won't run."],
    ["$ARGUMENTS", "", "Needs arguments: the template is empty without them."],
    ["$1", '""', "Expands to an empty prompt."],
  ])("explains %j with %j", (template, args, message) => {
    const render = setup(template);
    controlIn(render(), "Sample arguments").onChangeText!(args);
    const text = textIn(render());
    expect(text).toContain(message);
    if (args.trim() && message === "Write a template first.") expect(text).not.toContain(args);
  });

  it("defers and runs sample previews only while open, and keeps sample args across toggles", () => {
    const target = {
      draft: { ...draftOf(original), template: "Review $1" },
      original: { ...original, template: "Review $1" },
    };
    const snapshot = { commands: [target.original], problems: [] };
    const render = () => renderEditor(snapshot, target);

    const closed = render();
    expect(useDeferredValue).not.toHaveBeenCalled();
    expect(samplePreview).not.toHaveBeenCalled();

    // Typing in the template while collapsed doesn't schedule deferred preview renders.
    controlIn(closed, "Command template").onChangeText!("Check $1");
    render();
    expect(useDeferredValue).not.toHaveBeenCalled();
    expect(samplePreview).not.toHaveBeenCalled();

    // Opening mounts SamplePreview and previews immediately.
    controlIn(render(), toggle).onPress!();
    const opened = render();
    expect(useDeferredValue).toHaveBeenCalled();
    expect(samplePreview).toHaveBeenCalledWith("Check $1", "");
    controlIn(opened, "Sample arguments").onChangeText!("auth.ts");
    expect(textIn(render())).toContain("Check auth.ts");

    // Collapsing stops previewing; reopening restores the previous sample arguments.
    controlIn(render(), toggle).onPress!();
    vi.mocked(useDeferredValue).mockClear();
    vi.mocked(samplePreview).mockClear();
    render();
    expect(useDeferredValue).not.toHaveBeenCalled();
    expect(samplePreview).not.toHaveBeenCalled();

    controlIn(render(), toggle).onPress!();
    const reopened = render();
    expect(controlIn(reopened, "Sample arguments").value).toBe("auth.ts");
    expect(textIn(reopened)).toContain("Check auth.ts");
  });
});

describe("editor render memoization", () => {
  it("skips PresetEditor re-renders and template rescans on unrelated field edits", () => {
    let presetRenders = 0;
    const walkMemo = createMemoElements<UiProps>(undefined, (type) => {
      if (type === PresetEditor) presetRenders += 1;
    });
    // The same list and target objects each render, as while the user types.
    const target = { draft: draftOf(original), original };
    const snapshot = { commands: [original], problems: [] };
    const onClose = vi.fn();
    const render = () => renderEditor(snapshot, target, onClose, true, walkMemo);

    const initial = render();
    expect(presetRenders).toBe(1);
    vi.mocked(deriveArgumentHint).mockClear();
    vi.mocked(usesShellBlocks).mockClear();

    controlIn(initial, "Command name").onChangeText!("audit");
    const afterName = render();
    controlIn(afterName, "Command description").onChangeText!("Audit the diff");
    const afterDescription = render();
    controlIn(afterDescription, "Argument hint").onChangeText!("[file]");
    const afterHint = render();
    expect(presetRenders).toBe(1);
    expect(deriveArgumentHint).not.toHaveBeenCalled();
    expect(usesShellBlocks).not.toHaveBeenCalled();

    // Template edits recompute derived hints and shell warnings, still without re-rendering PresetEditor.
    controlIn(afterHint, "Command template").onChangeText!("Run !`ls` on $1");
    const afterTemplate = render();
    expect(presetRenders).toBe(1);
    expect(deriveArgumentHint).toHaveBeenCalledTimes(1);
    expect(usesShellBlocks).toHaveBeenCalledTimes(1);
    expect(textIn(afterTemplate)).toContain("shell block");

    // Opening and editing sample arguments also leaves PresetEditor untouched.
    controlIn(afterTemplate, "Test with sample arguments").onPress!();
    const sampleOpened = render();
    controlIn(sampleOpened, "Sample arguments").onChangeText!("src/");
    render();
    expect(presetRenders).toBe(1);
  });
});

describe("find in template", () => {
  type FindProps = UiProps & {
    ref?: { current: unknown };
    selectTextOnFocus?: boolean;
    onBlur?: () => void;
    onSubmitEditing?: unknown;
    onKeyPress?: unknown;
  };
  const setup = () => {
    const command = cmd("review", "Review the diff.\nThen REVIEW the tests.\nreview again");
    const walk = createMemoElements<UiProps>();
    return () => renderCommand(command, undefined, true, walk);
  };
  const control = (nodes: ReturnType<typeof renderEditor>, label: string) =>
    controlIn(nodes, label) as FindProps;
  const has = (nodes: ReturnType<typeof renderEditor>, label: string) =>
    nodes.some(({ props }) => props.accessibilityLabel === label);
  const open = (render: () => ReturnType<typeof renderEditor>, query?: string) => {
    control(render(), "Find in template").onPress!();
    if (query !== undefined) control(render(), "Find text").onChangeText!(query);
    return render();
  };
  /** A template input whose focus, blur and selection calls are recorded, as react-native-web's ref is. */
  const fakeInput = (nodes: ReturnType<typeof renderEditor>, label: string) => {
    const calls: string[] = [];
    const input = {
      calls,
      blur: vi.fn(() => calls.push("blur")),
      focus: vi.fn(() => calls.push("focus")),
      setSelectionRange: vi.fn((start: number, end: number) =>
        calls.push(`setSelectionRange:${start}:${end}`),
      ),
    };
    control(nodes, label).ref!.current = input;
    return input;
  };

  it("disables Find in template when the template is empty and the bar is closed", () => {
    const render = setup();
    expect(control(render(), "Find in template").disabled).toBe(false);
    controlIn(render(), "Command template").onChangeText!("");
    expect(control(render(), "Find in template").disabled).toBe(true);

    // Emptying the template while the bar is open keeps Find in template enabled.
    controlIn(render(), "Command template").onChangeText!("Review the diff.");
    open(render, "review");
    controlIn(render(), "Command template").onChangeText!("");
    expect(control(render(), "Find in template").disabled).toBe(false);
  });

  it("shows no result count for an empty query and disables stepping for fewer than two matches", () => {
    const render = setup();
    const empty = open(render);
    expect(control(empty, "Find text").value).toBe("");
    expect(textIn(empty)).not.toContain("No matches");
    expect(control(empty, "Previous match").disabled).toBe(true);
    expect(control(empty, "Next match").disabled).toBe(true);

    // A single match still quotes the match, but Previous/Next stay disabled.
    control(empty, "Find text").onChangeText!("tests");
    const single = render();
    expect(textIn(single)).toContain("1 of 1");
    expect(control(single, "Previous match").disabled).toBe(true);
    expect(control(single, "Next match").disabled).toBe(true);
  });

  it("wraps in both directions with the arrow buttons", () => {
    const render = setup();
    const nodes = open(render, "review");
    control(nodes, "Previous match").onPress!();
    expect(textIn(render())).toContain("3 of 3");
    control(render(), "Next match").onPress!();
    expect(textIn(render())).toContain("1 of 3");
  });

  it("selects the stepped match in the template for clicks and taps, but not keyboard presses", () => {
    const { render, restore } = withRefs(
      cmd("review", "Review the diff.\nThen REVIEW the tests.\nreview again"),
    );
    try {
      const nodes = open(render, "review");
      const input = fakeInput(nodes, "Command template");
      // Matches of "review" start at 0, 22 and 40; a keyboard press reports detail 0.
      control(nodes, "Next match").onPress!({ nativeEvent: { detail: 0 } });
      expect(textIn(render())).toContain("2 of 3");
      expect(input.calls).toEqual([]);

      control(render(), "Next match").onPress!({ nativeEvent: { detail: 1 } });
      expect(textIn(render())).toContain("3 of 3");
      expect(input.calls).toEqual([
        "blur",
        "setSelectionRange:40:40",
        "focus",
        "setSelectionRange:40:46",
      ]);
      expect(has(render(), "Find text")).toBe(true);

      input.calls.length = 0;
      control(render(), "Previous match").onPress!({ nativeEvent: { detail: 1 } });
      expect(textIn(render())).toContain("2 of 3");
      expect(input.calls.at(-1)).toBe("setSelectionRange:22:28");
    } finally {
      restore();
    }
  });

  it("attaches no custom keyboard or submit shortcuts to Find text", () => {
    const field = control(open(setup(), "review"), "Find text");
    expect(field.onSubmitEditing).toBeUndefined();
    expect(field.onKeyPress).toBeUndefined();
  });

  it("steps against the latest query and multiple presses before a re-render", () => {
    const render = setup();
    const nodes = open(render, "missing");
    control(nodes, "Find text").onChangeText!("review");
    control(nodes, "Next match").onPress!();
    control(nodes, "Next match").onPress!();
    expect(textIn(render())).toContain("3 of 3");
  });

  it("selects the remembered query only on reopen, clearing selectTextOnFocus after blur", () => {
    const { render, restore } = withRefs(cmd("review", "Review the diff.\nThen REVIEW."));
    try {
      // First open has no remembered query, so selectTextOnFocus starts off.
      const first = open(render);
      expect(control(first, "Find text").selectTextOnFocus).toBe(false);
      // Typing updates lastQuery immediately even if closed before a re-render.
      control(first, "Find text").onChangeText!("review");
      control(first, "Close find").onPress!();
      expect(has(render(), "Find text")).toBe(false);

      // Reopening remembers the query and enables selectTextOnFocus until the input blurs.
      const reopened = open(render);
      const field = control(reopened, "Find text");
      expect(field.value).toBe("review");
      expect(field.selectTextOnFocus).toBe(true);
      field.onBlur!();
      expect(control(render(), "Find text").selectTextOnFocus).toBe(false);
    } finally {
      restore();
    }
  });

  it("searches only the new template on edit and reuses the matches when stepping", () => {
    const render = setup();
    const nodes = open(render, "review");
    vi.mocked(findMatches).mockClear();
    controlIn(nodes, "Command template").onChangeText!("review once, review twice");
    const edited = render();
    expect(textIn(edited)).toContain("1 of 2");
    control(edited, "Next match").onPress!();
    expect(textIn(render())).toContain("2 of 2");
    expect(vi.mocked(findMatches).mock.calls).toEqual([["review once, review twice", "review"]]);
  });

  /** The line the quote points at, from its label (its text is a render-prop child). */
  const quoteLine = (nodes: ReturnType<typeof renderEditor>) => {
    const label = nodes
      .map(({ props }) => props.accessibilityLabel)
      .find((text) => text?.startsWith("Go to match on line "));
    return label ? Number(label.slice("Go to match on line ".length).split(":")[0]) : null;
  };
  // Matches of "review" start at 0, 22 and 40; stepping puts the current match on 22.
  it("keeps the current match when text before it is deleted", () => {
    const render = setup();
    control(open(render, "review"), "Next match").onPress!();
    controlIn(render(), "Command template").onChangeText!("Then REVIEW the tests.\nreview again");
    const nodes = render();
    expect(textIn(nodes)).toContain("1 of 2");
    expect(quoteLine(nodes)).toBe(1);
  });

  it("keeps the current match when text is inserted before it", () => {
    const render = setup();
    control(open(render, "review"), "Next match").onPress!();
    const template = control(render(), "Command template");
    template.onChangeText!(`Context first, then more context.\n${template.value}`);
    const nodes = render();
    expect(textIn(nodes)).toContain("2 of 3");
    expect(quoteLine(nodes)).toBe(3);
  });

  it("keeps the current match when an earlier occurrence is inserted before stepping", () => {
    const command = cmd("review", "Intro\nOriginal review");
    const walk = createMemoElements<UiProps>();
    const render = () => renderCommand(command, undefined, true, walk);

    // Search from caret 0 without stepping: current match is "Original review" on line 2.
    open(render, "review");
    expect(quoteLine(render())).toBe(2);
    // Editing the query before template edits still searches from caret 0.
    control(render(), "Find text").onChangeText!("intro");
    expect(quoteLine(render())).toBe(1);
    control(render(), "Find text").onChangeText!("review");
    expect(quoteLine(render())).toBe(2);

    // Insert a new occurrence between caret 0 and "Original review".
    control(render(), "Command template").onChangeText!("Intro\nNew review\nOriginal review");
    const nodes = render();
    expect(textIn(nodes)).toContain("2 of 2");
    expect(quoteLine(nodes)).toBe(3);
    const input = fakeInput(nodes, "Command template");
    control(nodes, "Go to match on line 3: Original review").onPress!();
    expect(input.calls).toEqual([
      "blur",
      "setSelectionRange:26:26",
      "focus",
      "setSelectionRange:26:32",
    ]);
  });

  it("reveals and selects the match on web by collapsing before focus, then selecting the range", () => {
    const render = setup();
    const nodes = open(render, "diff");
    const input = fakeInput(nodes, "Command template");
    control(nodes, "Go to match on line 1: Review the diff.").onPress!();
    expect(has(render(), "Find text")).toBe(true);
    expect(input.calls).toEqual([
      "blur",
      "setSelectionRange:11:11",
      "focus",
      "setSelectionRange:11:15",
    ]);
  });

  it("closes the bar and refocuses the template without moving its selection", () => {
    const render = setup();
    const nodes = open(render, "diff");
    const input = fakeInput(nodes, "Command template");
    control(nodes, "Close find").onPress!();
    expect(has(render(), "Find text")).toBe(false);
    expect(input.focus).toHaveBeenCalledOnce();
    expect(input.setSelectionRange).not.toHaveBeenCalled();
  });

  it("goes to the quoted match with the bar left open, using native setSelection without blur", () => {
    const render = setup();
    const nodes = open(render, "tests");
    const calls: string[] = [];
    const input = {
      blur: vi.fn(() => calls.push("blur")),
      focus: vi.fn(() => calls.push("focus")),
      setSelection: vi.fn((start: number, end: number) =>
        calls.push(`setSelection:${start}:${end}`),
      ),
    };
    control(nodes, "Command template").ref!.current = input;
    controlIn(nodes, "Go to match on line 2: Then REVIEW the tests.").onPress!();
    expect(calls).toEqual(["focus", "setSelection:33:38"]);
    expect(has(render(), "Find text")).toBe(true);
  });

  /** Renders `command` with refs that persist across renders, as React's do; call `restore` after. */
  const withRefs = (command: Command) => {
    const refs: { current: unknown }[] = [];
    let refIndex = 0;
    vi.mocked(useRef).mockImplementation(((initial: unknown) => {
      const index = refIndex++;
      if (index === refs.length) refs.push({ current: initial });
      return refs[index]!;
    }) as typeof useRef);
    const walk = createMemoElements<UiProps>();
    let snapshot: Snapshot = { commands: [command], problems: [] };
    const target = { draft: draftOf(command), original: command };
    return {
      render: () => {
        refIndex = 0;
        return renderEditor(snapshot, target, undefined, true, walk);
      },
      setOnDisk: (next: Command) => {
        snapshot = { commands: [next], problems: [] };
      },
      restore: () =>
        vi.mocked(useRef).mockImplementation(((initial: unknown) => ({
          current: initial,
        })) as typeof useRef),
    };
  };
  const select = (nodes: ReturnType<typeof renderEditor>, start: number, end = start) =>
    (
      control(nodes, "Command template") as FindProps & {
        onSelectionChange(event: {
          nativeEvent: { selection: { start: number; end: number } };
        }): void;
      }
    ).onSelectionChange({ nativeEvent: { selection: { start, end } } });

  it("starts a bar opened after a reload from the template's start, not the old caret", () => {
    const command = cmd("review", "review A\nreview B\nreview C");
    const { render, setOnDisk, restore } = withRefs(command);
    try {
      select(render(), 18);
      // The old caret, 18, would start the search on the reloaded file's third match.
      const onDisk = "review W\nreview X\nreview Y\nreview Z";
      setOnDisk({ ...command, revision: `${command.revision}-next`, template: onDisk });
      control(render(), "Discard changes and reload").onPress!();
      expect(control(render(), "Command template").value).toBe(onDisk);
      const nodes = open(render, "review");
      expect(textIn(nodes)).toContain("1 of 4");
      expect(quoteLine(nodes)).toBe(1);
    } finally {
      restore();
    }
  });

  it("announces searches, steps, and refocusing Find, but not template edits", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const render = setup();
    const status = (nodes: ReturnType<typeof renderEditor>) => {
      const region = nodes.find(({ props }) => (props as { role?: string }).role === "status");
      return Children.toArray(region!.props.children).join("");
    };
    open(render, "review");
    // The region mounts empty and takes text once assistive tech has registered it.
    for (const effect of effects.splice(0)) effect();
    vi.advanceTimersByTime(ANNOUNCE_DELAY_MS);
    expect(status(render())).toBe("Match 1 of 3, line 1");
    control(render(), "Next match").onPress!();
    expect(status(render())).toBe("Match 2 of 3, line 2");

    // A line added above the match moves it, and a new occurrence changes the count, silently.
    const template = control(render(), "Command template");
    template.onChangeText!(`review\n${template.value}`);
    const edited = render();
    expect(textIn(edited)).toContain("3 of 4");
    expect(quoteLine(edited)).toBe(3);
    expect(status(edited)).toBe("");
    expect(status(render())).toBe("");

    // Pressing Find while open clears silence and re-announces the current match.
    control(render(), "Find in template").onPress!();
    expect(status(render())).toBe("Match 3 of 4, line 3");

    control(render(), "Next match").onPress!();
    expect(status(render())).toBe("Match 4 of 4, line 4");
    control(render(), "Find text").onChangeText!("missing");
    expect(status(render())).toBe("No matches");
  });

  it("uses shorter leading context in compact mode", () => {
    const useFind = (template: string, compact: boolean) => {
      startRender();
      effectIndex = 0;
      return useTemplateFind(template, compact);
    };
    const template = `${"x".repeat(30)}MATCH`;
    useFind(template, true).openFind();
    useFind(template, true).bar!.setQuery("MATCH");
    expect(useFind(template, true).bar!.context!.before).toBe(`…${"x".repeat(8)}`);
  });

  it("keeps the current match across a template replaced with the bar open, as a reload does", () => {
    // Driven through the hook: a reload re-renders PresetEditor, which the order-based hook mocks
    // can't do while the bar's extra hooks are mounted.
    const useFind = (template: string) => {
      startRender();
      effectIndex = 0;
      return useTemplateFind(template);
    };
    const before = "review A\nreview B\nreview C";
    useFind(before).openFind();
    useFind(before).bar!.setQuery("review");
    useFind(before).bar!.step(1);
    expect(useFind(before).bar!.count).toBe("2 of 3");
    const after = `Intro line\n${before}`;
    const reloaded = useFind(after);
    expect(reloaded.bar!.count).toBe("2 of 3");
    expect(reloaded.bar!.context!.line).toBe(3);
  });

  it("refocuses an open bar selecting its query without blur when Find in template is pressed again", () => {
    const render = setup();
    const nodes = open(render, "diff");
    const field = fakeInput(nodes, "Find text");
    control(nodes, "Find in template").onPress!();
    expect(field.calls).toEqual(["focus", "setSelectionRange:0:4"]);
    expect(has(render(), "Find text")).toBe(true);
  });
});

describe("expand template", () => {
  type ExpandProps = UiProps & { style?: unknown };
  const setup = (editorTheme: Theme = theme) => {
    const command = cmd("review", "Review the diff.");
    return () => renderCommand(command, undefined, true, elements, editorTheme);
  };
  const has = (nodes: ReturnType<typeof renderEditor>, label: string) =>
    nodes.some(({ props }) => props.accessibilityLabel === label);
  const buttonNode = (nodes: ReturnType<typeof renderEditor>, label: string) =>
    nodes.find(({ props }) => props.accessibilityLabel === label)!;
  const templateHeight = (nodes: ReturnType<typeof renderEditor>) =>
    flatStyle((controlIn(nodes, "Command template") as ExpandProps).style).height;

  it("hides Expand when the window height would not grow the template", () => {
    windowSize.value = { fontScale: 1, height: 0 };
    const render = setup();
    expect(has(render(), "Expand template")).toBe(false);

    windowSize.value = { fontScale: 1, height: 420 };
    expect(has(render(), "Expand template")).toBe(false);
    expect(templateHeight(render())).toBe(280);
  });

  it("expands up to 65% of the window height, capped at 600 scaled with Interface size", () => {
    windowSize.value = { fontScale: 1, height: 800 };
    const render = setup();
    let nodes = render();
    expect(templateHeight(nodes)).toBe(280);
    const expand = buttonNode(nodes, "Expand template");
    expect(expand.props["aria-expanded"]).toBeUndefined();
    expect(textIn(elements(expand))).toBe("Expand");
    expand.props.onPress!();

    nodes = render();
    expect(templateHeight(nodes)).toBe(520);
    expect(has(nodes, "Command name")).toBe(true);
    expect(has(nodes, "Test with sample arguments")).toBe(true);
    const collapse = buttonNode(nodes, "Collapse template");
    expect(collapse.props["aria-expanded"]).toBeUndefined();
    expect(textIn(elements(collapse))).toBe("Collapse");

    // Taller windows cap at 600 at default Interface size.
    windowSize.value = { fontScale: 1, height: 1400 };
    expect(templateHeight(render())).toBe(600);

    // Shrinking the window while expanded keeps Collapse visible; collapsing returns focus to the
    // template because the button unmounts.
    windowSize.value = { fontScale: 1, height: 300 };
    nodes = render();
    expect(templateHeight(nodes)).toBe(280);
    expect(has(nodes, "Collapse template")).toBe(true);

    const templateFocus = vi.fn();
    (
      controlIn(nodes, "Command template") as ExpandProps & { ref?: { current: unknown } }
    ).ref!.current = { focus: templateFocus };
    controlIn(nodes, "Collapse template").onPress!();
    nodes = render();
    expect(templateFocus).toHaveBeenCalledOnce();
    expect(templateHeight(nodes)).toBe(280);
    expect(has(nodes, "Expand template")).toBe(false);
  });

  it("scales the expanded cap with the Interface size", () => {
    windowSize.value = { fontScale: 1, height: 1600 };
    const largeTheme = { colors: {}, fontSize: { base: 16, sm: 14 } } as Theme;
    const render = setup(largeTheme);
    controlIn(render(), "Expand template").onPress!();
    expect(templateHeight(render())).toBe(Math.round(600 * (16 / 14)));
  });

  it("uses short Copy/Find labels in the header and full Copy template on the disk warning", () => {
    const command = cmd("review", "Review the diff.");
    const onDisk = { ...command, revision: "rev-2" };
    const nodes = renderEditor(
      { commands: [onDisk], problems: [] },
      { draft: draftOf(command), original: command },
    );
    const copyButtons = nodes.filter(({ props }) => props.accessibilityLabel === "Copy template");
    expect(copyButtons).toHaveLength(2);
    expect(textIn(elements(copyButtons[0]))).toBe("Copy");
    expect(textIn(elements(copyButtons[1]))).toBe("Copy template");
    expect(textIn(elements(buttonNode(nodes, "Find in template")))).toBe("Find");
  });
});
