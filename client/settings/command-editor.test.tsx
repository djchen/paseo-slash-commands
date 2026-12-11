import { Children, useRef, useState, type ReactElement, type ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { SnapshotSchema, type Command, type Snapshot } from "../../shared/commands";
import { loadNotice, type CommandStoreState } from "../command-store";
import { CommandEditor, type EditorTarget } from "./command-editor";
import { SlashCommandsSettings } from "./command-list";
import type { Theme } from "./ui";
import { controlIn, deferred, elements as walkElements } from "../../test/fixtures";

const { save, hosts } = vi.hoisted(() => ({
  save: vi.fn(),
  hosts: { value: [] as { serverId: string; label: string; status: string }[] },
}));
const hookStates: unknown[] = [];
let stateIndex = 0;

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useCallback: <T,>(callback: T) => callback,
  useEffect: () => {},
  useMemo: (factory: () => unknown) => factory(),
  useRef: vi.fn((initial: unknown) => ({ current: initial })),
  useState: vi.fn((initial: unknown) => {
    const index = stateIndex++;
    if (index === hookStates.length) hookStates.push(initial);
    return [
      hookStates[index],
      (next: unknown) => {
        hookStates[index] = typeof next === "function" ? next(hookStates[index]) : next;
      },
    ];
  }),
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
}));
vi.mock("@getpaseo/plugin/client", () => ({
  useHosts: () => hosts.value,
  usePaseo: () => ({}),
  useRpc: () => save,
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
  ProviderIcon: "ProviderIcon",
  SettingsCard: "SettingsCard",
  SettingsRow: "SettingsRow",
  SettingsSection: "SettingsSection",
  TextInput: "TextInput",
  useToast: () => ({ show: vi.fn() }),
}));
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  Platform: { OS: "web" },
  Pressable: "Pressable",
  StyleSheet: { create: (styles: unknown) => styles },
  Text: "Text",
  View: "View",
}));

type UiProps = {
  children?: ReactNode;
  accessibilityLabel?: string;
  disabled?: boolean;
  editable?: boolean;
  hint?: string;
  label?: string;
  selectable?: boolean;
  value?: string;
  onPress?: () => Promise<void> | void;
  onChangeText?: (text: string) => void;
};

const elements = (node: ReactNode) => walkElements<UiProps>(node);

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
  save.mockReset();
  hosts.value = [];
});

const original: Command = {
  name: "review",
  fileName: "review.md",
  revision: "r",
  description: "",
  template: "Review this",
  warnings: [],
};
const theme = { colors: {} } as Theme;

/** Renders the editor, resetting the hook mocks' call order as a React render would. */
function renderEditor(
  snapshot: Snapshot | null,
  target: EditorTarget,
  onClose = vi.fn(),
  canWrite = true,
) {
  stateIndex = 0;
  return elements(CommandEditor({ theme, snapshot, canWrite, target, onClose }));
}

/** Renders Settings; seed `hookStates[0]` (its editor state) to open the editor. */
function renderSettingsEditor(storeState: CommandStoreState) {
  stateIndex = 0;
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
  function renderSettingsWith(storeState: CommandStoreState) {
    stateIndex = 0;
    vi.mocked(useState).mockReturnValueOnce([{ draft: original, original }, vi.fn()]);
    return textIn(
      elements(
        SlashCommandsSettings({
          theme,
          host: { id: "host", label: "Host" },
          layout: { compact: false, platform: "web" },
          store: {
            getState: () => storeState,
            listen: () => () => {},
            dispose: () => {},
          },
        }),
      ),
    );
  }

  const failed = renderSettingsWith(state);
  expect(failed).toContain(lines.join("\n"));
  expect(failed).not.toContain("saving will fail");

  const recovered = renderSettingsWith({ status: "ready", snapshot: empty });
  for (const line of lines) expect(recovered).not.toContain(line);
  expect(recovered).toContain(
    "This command's file was deleted, so saving will fail. Copy your template, then create a new command.",
  );
});

it("locks a pending save, keeps the draft on failure, and closes once on success", async () => {
  const target = { draft: original, original };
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
  control("Discard changes and reload", beforeSave).onPress!();
  control("Command template", beforeSave).onChangeText!("Queued change");

  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith({
    ...draft,
    previousName: original.name,
    revision: original.revision,
  });
  expect(onClose).not.toHaveBeenCalled();
  const pending = render();
  for (const label of ["Saving…", "Cancel", "Discard changes and reload"]) {
    expect(control(label, pending).disabled).toBe(true);
  }
  for (const [label] of inputs) expect(control(label, pending).editable).toBe(false);

  failedSave.reject(new Error("Command changed on disk"));
  await failed;
  const rejected = render();
  expect(onClose).not.toHaveBeenCalled();
  expect(textIn(rejected)).toContain("Command changed on disk");
  for (const label of ["Save", "Cancel", "Discard changes and reload"]) {
    expect(control(label, rejected).disabled).toBe(false);
  }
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
  const target = { draft: command, original: command };
  const onClose = vi.fn();
  const render = () => renderEditor(snapshot, target, onClose);
  const control = (label: string, nodes = render()) => controlIn(nodes, label);

  const nodes = render();
  expect(
    nodes.some(
      ({ props }) =>
        props.hint ===
        "This description is multiline or uses advanced YAML. Edit it in the Markdown file.",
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
    template,
  });
  expect(onClose).toHaveBeenCalledOnce();
});

it("shows the name for an empty read-only description and saves the description unchanged", async () => {
  const command = { ...original, description: "", descriptionEditable: false };
  const snapshot = { commands: [command], problems: [] };
  const render = () => renderEditor(snapshot, { draft: command, original: command });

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
    const target = { draft: previous, original: previous };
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
  { name: "", description: "", template: "" },
  { name: "review-copy", description: "First second", template: original.template },
])("allows description editing on a new draft ($name)", (draft) => {
  const render = () => controlIn(renderEditor(null, { draft }), "Command description");
  expect(render()).toMatchObject({ editable: true, value: draft.description });
  render().onChangeText!("Changed");
  expect(render().value).toBe("Changed");
});

it("reports an unreadable file on disk instead of deleted, then falls back if removed", () => {
  const target = { draft: original, original };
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
  const blank = { name: "", description: "", template: "" };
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
  expect(requiredErrors({ draft: { name: "", description: "", template: "" } })).toEqual(cleared);
  expect(requiredErrors({ draft: original, original })).toEqual(cleared);
});

it("titles the editor for New, Edit, and Duplicate", () => {
  const titleOf = (target: EditorTarget) => {
    hookStates.length = 0;
    const nodes = renderEditor(null, target);
    return (nodes.find(({ type }) => type === "SettingsSection")!.props as { title?: string })
      .title;
  };
  expect(titleOf({ draft: { name: "", description: "", template: "" } })).toBe("New command");
  expect(titleOf({ draft: original, original })).toBe("Edit /review");
  expect(titleOf({ draft: { ...original, name: "review-copy" }, source: "review" })).toBe(
    "Duplicate /review",
  );
});

it("disables Save while offline or without a ready list, keeping the draft for when it recovers", async () => {
  const snapshot = { commands: [original], problems: [] };
  const ready: CommandStoreState = { status: "ready", snapshot };
  const target = { draft: original, original };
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
  const draft = { name: "fresh", description: "", template: "Review" };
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
    stateIndex = 0;
    const nodes = elements(
      CommandEditor({
        theme: { colors: {}, fontSize } as Theme,
        snapshot: null,
        canWrite: true,
        target: { draft: original },
        onClose: vi.fn(),
      }),
    );
    const template = controlIn(nodes, "Command template") as UiProps & { style?: unknown };
    const flat = (style: unknown): Record<string, unknown> =>
      Array.isArray(style)
        ? Object.assign({}, ...style.map(flat))
        : ((style ?? {}) as Record<string, unknown>);
    expect(flat(template.style)).toMatchObject({
      height,
      fontFamily: "monospace",
      fontSize: fontSize?.base ?? 14,
    });
  },
);
