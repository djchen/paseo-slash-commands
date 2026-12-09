import {
  Children,
  isValidElement,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { SnapshotSchema, type Command, type Snapshot } from "../../shared/commands";
import type { CommandStoreState } from "../command-store";
import { CommandEditor } from "./command-editor";
import { SlashCommandsSettings } from "./command-list";
import type { Theme } from "./ui";
import { controlIn } from "../../test/fixtures";

const { save } = vi.hoisted(() => ({ save: vi.fn() }));
const state: unknown[] = [];
let stateIndex = 0;

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useCallback: <T,>(callback: T) => callback,
  useEffect: () => {},
  useMemo: (factory: () => unknown) => factory(),
  useRef: vi.fn((initial: unknown) => ({ current: initial })),
  useState: vi.fn((initial: unknown) => {
    const index = stateIndex++;
    if (index === state.length) state.push(initial);
    return [
      state[index],
      (next: unknown) => {
        state[index] = typeof next === "function" ? next(state[index]) : next;
      },
    ];
  }),
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
}));
vi.mock("@getpaseo/plugin/client", () => ({ usePaseo: () => ({}), useRpc: () => save }));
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

function elements(node: ReactNode): ReactElement<UiProps>[] {
  if (!isValidElement<UiProps>(node)) return [];
  if (typeof node.type === "function")
    return elements((node.type as (props: UiProps) => ReactNode)(node.props));
  return [node, ...Children.toArray(node.props.children).flatMap(elements)];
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
  state.length = 0;
  save.mockReset();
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

const staleList = { commands: [{ ...original, revision: "new" }], problems: [] };
it.each([
  {
    state: { status: "reconnecting", lastGood: staleList },
    message: "Reconnecting… Showing the last list until it's back.",
  },
  {
    state: { status: "error", error: "unavailable", lastGood: staleList },
    message:
      "Reconnecting… Showing the last list; slash commands are unavailable until it's back.\nLast error: unavailable",
  },
  {
    state: { status: "unreadable", error: "unavailable", lastGood: staleList },
    message: "Couldn't read the commands folder: unavailable",
  },
] as const)(
  "waits for a successful scan before comparing revisions in the editor when $state.status",
  ({ state, message }) => {
    const empty = { commands: [], problems: [] };
    function renderEditor(state: CommandStoreState) {
      stateIndex = 0;
      vi.mocked(useState).mockReturnValueOnce([{ draft: original, original }, vi.fn()]);
      return textIn(
        elements(
          SlashCommandsSettings({
            theme,
            host: { id: "host", label: "Host" },
            layout: { compact: false, platform: "web" },
            store: {
              getState: () => state,
              listen: () => () => {},
              dispose: () => {},
            },
          }),
        ),
      );
    }

    const failed = renderEditor(state);
    expect(failed).toContain(message);
    expect(failed).not.toContain("on disk");

    const recovered = renderEditor({ status: "ready", snapshot: empty });
    expect(recovered).not.toContain(message);
    expect(recovered).toContain("This command was deleted on disk.");
  },
);

it("locks a pending save, keeps the draft on failure, and closes once on success", async () => {
  const target = { draft: original, original };
  const onClose = vi.fn();
  const savePending = { current: false };
  let snapshot: Snapshot = {
    commands: [{ ...original, revision: "new", template: "Version on disk" }],
    problems: [],
  };
  const render = () => {
    stateIndex = 0;
    vi.mocked(useRef).mockReturnValueOnce(savePending);
    return elements(CommandEditor({ theme, snapshot, target, onClose }));
  };
  const control = (label: string, nodes = render()) => controlIn(nodes, label);
  const draft = { name: "audit", description: "Look for bugs", template: "Audit $ARGUMENTS" };
  const inputs = [
    ["Command name", draft.name],
    ["Command description", draft.description],
    ["Command template", draft.template],
  ] as const;
  for (const [label, value] of inputs) control(label).onChangeText!(value);

  let rejectSave!: (error: Error) => void;
  let resolveSave!: (result: { revision: string }) => void;
  save
    .mockReturnValueOnce(
      new Promise((_, reject) => {
        rejectSave = reject;
      }),
    )
    .mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSave = resolve;
      }),
    );

  const beforeSave = render();
  const submit = control("Save", beforeSave).onPress!;
  const failed = submit();
  // A save, cancel, reload, or text event can already be queued on the previous render.
  void submit();
  control("Cancel", beforeSave).onPress!();
  control("Load the version on disk", beforeSave).onPress!();
  control("Command template", beforeSave).onChangeText!("Queued change");

  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith({
    ...draft,
    previousName: original.name,
    revision: original.revision,
  });
  expect(onClose).not.toHaveBeenCalled();
  const pending = render();
  for (const label of ["Saving…", "Cancel", "Load the version on disk"]) {
    expect(control(label, pending).disabled).toBe(true);
  }
  for (const [label] of inputs) expect(control(label, pending).editable).toBe(false);

  rejectSave(new Error("Command changed on disk"));
  await failed;
  const rejected = render();
  expect(onClose).not.toHaveBeenCalled();
  expect(textIn(rejected)).toContain("Command changed on disk");
  for (const label of ["Save", "Cancel", "Load the version on disk"]) {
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
  resolveSave({ revision: "saved" });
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
  const render = () => {
    stateIndex = 0;
    return elements(CommandEditor({ theme, snapshot, target, onClose }));
  };
  const control = (label: string, nodes = render()) => controlIn(nodes, label);

  const nodes = render();
  expect(
    nodes.some(({ props }) => props.hint === "Edit the description in the Markdown file."),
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
  const onClose = vi.fn();
  const render = () => {
    stateIndex = 0;
    return elements(
      CommandEditor({
        theme,
        snapshot: { commands: [command], problems: [] },
        target: { draft: command, original: command },
        onClose,
      }),
    );
  };

  const nodes = render();
  expect(descriptionIn(nodes)).toEqual({
    editable: false,
    label: undefined,
    selectable: true,
    value: command.name,
  });

  controlIn(nodes, "Command name").onChangeText!("");
  expect(descriptionIn(render())).toEqual({
    editable: false,
    label: undefined,
    selectable: true,
    value: command.name,
  });

  controlIn(render(), "Command name").onChangeText!("renamed");
  expect(descriptionIn(render())).toEqual({
    editable: false,
    label: undefined,
    selectable: true,
    value: command.name,
  });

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
    const onClose = vi.fn();
    const render = () => {
      stateIndex = 0;
      return elements(CommandEditor({ theme, snapshot, target, onClose }));
    };

    const before = render();
    expect(descriptionIn(before)).toMatchObject({
      editable: previous.descriptionEditable,
      value: previous.description,
    });
    controlIn(before, "Load the version on disk").onPress!();

    const after = render();
    expect(descriptionIn(after)).toMatchObject({
      editable: descriptionEditable,
      value: onDisk.description,
    });
    expect(textIn(after)).not.toContain("changed on disk");
  },
);

it.each([
  { name: "", description: "", template: "" },
  { name: "review-copy", description: "First second", template: original.template },
])("allows description editing on a new draft ($name)", (draft) => {
  const render = () => {
    stateIndex = 0;
    const nodes = elements(
      CommandEditor({ theme, snapshot: null, target: { draft }, onClose: vi.fn() }),
    );
    return controlIn(nodes, "Command description");
  };
  expect(render()).toMatchObject({ editable: true, value: draft.description });
  render().onChangeText!("Changed");
  expect(render().value).toBe("Changed");
});

it("reports an unreadable file on disk instead of deleted, then falls back if removed", () => {
  const target = { draft: original, original };
  const onClose = vi.fn();
  const render = (snapshot: Snapshot) => {
    stateIndex = 0;
    return elements(CommandEditor({ theme, snapshot, target, onClose }));
  };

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
    "This command can't be loaded from disk (empty template). Saving will be refused.",
  );
  expect(textIn(broken)).not.toContain("deleted on disk");
  expect(broken.some(({ props }) => props.accessibilityLabel === "Load the version on disk")).toBe(
    false,
  );

  const deleted = render({ commands: [], problems: [] });
  expect(textIn(deleted)).toContain("This command was deleted on disk.");
  expect(textIn(deleted)).not.toContain("can't be loaded from disk");
  expect(deleted.some(({ props }) => props.accessibilityLabel === "Load the version on disk")).toBe(
    false,
  );
});
