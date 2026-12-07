import type { SettingsState } from "@getpaseo/plugin/client";
import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { SnapshotSchema, type Command, type ExampleResult } from "../../shared/commands";
import type { composerSettings } from "../../shared/settings";
import type { CommandStoreState } from "../command-store";
import type { EditorTarget } from "./command-editor";
import { SlashCommandsSettings } from "./command-list";
import type { Theme } from "./ui";

type ComposerSettingsState = SettingsState<typeof composerSettings.schema>;

const { usePaseo, useSettings, remove, addExampleCommands, toast, modal } = vi.hoisted(() => ({
  modal: { lastProps: null as { title?: string; open?: boolean; onOpenChange?: (open: boolean) => void; children?: ReactNode } | null },
  usePaseo: vi.fn(),
  useSettings: vi.fn(),
  remove: vi.fn(),
  addExampleCommands: vi.fn(),
  toast: { show: vi.fn(), error: vi.fn() },
}));
const state: unknown[] = [];
const refs: { current: unknown }[] = [];
let stateIndex = 0;
let refIndex = 0;

function makeSettings(
  overrides:
    | ({ status?: "ready"; values?: { alwaysShowPicker: boolean }; revision?: string } & Partial<Pick<ComposerSettingsState, "saving" | "saveError" | "save" | "reset" | "reload">>)
    | ({ status: "loading" } & Partial<Pick<ComposerSettingsState, "saving" | "saveError" | "save" | "reset" | "reload">>)
    | ({ status: "error"; error: string } & Partial<Pick<ComposerSettingsState, "saving" | "saveError" | "save" | "reset" | "reload">>)
    | ({ status: "invalid"; error: string; revision: string } & Partial<Pick<ComposerSettingsState, "saving" | "saveError" | "save" | "reset" | "reload">>) = {},
): ComposerSettingsState {
  const base = {
    saving: overrides.saving ?? false,
    saveError: overrides.saveError ?? null,
    save: overrides.save ?? vi.fn(async () => true),
    reset: overrides.reset ?? vi.fn(async () => true),
    reload: overrides.reload ?? vi.fn(async () => {}),
  };
  if (overrides.status === "loading") return { status: "loading", ...base };
  if (overrides.status === "error") return { status: "error", error: overrides.error, ...base };
  if (overrides.status === "invalid") {
    return { status: "invalid", error: overrides.error, revision: overrides.revision, ...base };
  }
  return {
    status: "ready",
    values: overrides.values ?? { alwaysShowPicker: false },
    revision: overrides.revision ?? "s1",
    ...base,
  };
}

beforeEach(() => {
  state.length = 0;
  refs.length = 0;
  remove.mockReset();
  addExampleCommands.mockReset();
  toast.show.mockReset();
  toast.error.mockReset();
  modal.lastProps = null;
  useSettings.mockReset();
  useSettings.mockReturnValue(makeSettings());
});

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useCallback: <T,>(callback: T) => callback,
  useMemo: (factory: () => unknown) => factory(),
  useRef: (initial: unknown) => {
    const index = refIndex++;
    if (index === refs.length) refs.push({ current: initial });
    return refs[index]!;
  },
  useState: (initial: unknown) => {
    const index = stateIndex++;
    if (index === state.length) state.push(initial);
    return [state[index], (next: unknown) => {
      state[index] = typeof next === "function" ? next(state[index]) : next;
    }];
  },
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
}));
vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo,
  useSettings,
  useRpc: (contract: { name?: string }) => (contract?.name === "commands.delete" ? remove : addExampleCommands),
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
  Loading: "Loading",
  Modal: Object.assign(
    (props: { title?: string; open?: boolean; onOpenChange?: (open: boolean) => void; children?: ReactNode }) => {
      modal.lastProps = props;
      return props.open ? createElement("Modal", props) : null;
    },
    { Content: "ModalContent" },
  ),
  SettingsCard: "SettingsCard",
  SettingsSection: "SettingsSection",
  SettingsSwitch: "SettingsSwitch",
  TextInput: "TextInput",
  useToast: () => toast,
}));
vi.mock("./command-editor", () => ({
  CommandEditor: "CommandEditor",
}));
vi.mock("react-native", () => ({
  Pressable: "Pressable",
  StyleSheet: { create: (styles: unknown) => styles },
  Text: "Text",
  View: "View",
}));

type UiProps = {
  ref?: (node: unknown) => void;
  children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
  title?: string;
  label?: string;
  name?: string;
  color?: string;
  style?: unknown;
  hint?: string;
  error?: string | null;
  value?: boolean | string;
  accessibilityRole?: string;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  accessibilityState?: { disabled?: boolean };
  numberOfLines?: number;
  ellipsizeMode?: string;
  disabled?: boolean;
  open?: boolean;
  target?: EditorTarget;
  onClose?: () => void;
  onOpenChange?: (open: boolean) => void;
  onPress?: () => Promise<void> | void;
  onHoverIn?: () => void;
  onHoverOut?: () => void;
  onValueChange?: (value: boolean) => void;
  onChangeText?: (query: string) => void;
};

function renderChildren(children: UiProps["children"]) {
  return typeof children === "function" ? children({ pressed: false }) : children;
}

function elements(node: ReactNode): ReactElement<UiProps>[] {
  if (!isValidElement<UiProps>(node)) return [];
  if (typeof node.type === "function") return elements((node.type as (props: UiProps) => ReactNode)(node.props));
  return [node, ...Children.toArray(renderChildren(node.props.children)).flatMap(elements)];
}

function command(name: string): Command {
  return { name, fileName: `${name}.md`, revision: "r", description: "", template: "Run it", warnings: [] };
}

function renderSettings(state: CommandStoreState, colors: Partial<Theme["colors"]> = {}) {
  stateIndex = 0;
  refIndex = 0;
  return elements(SlashCommandsSettings({
    theme: { colors } as Theme,
    host: { id: "host", label: "Host" },
    layout: { compact: false, platform: "web" },
    store: {
      getState: () => state,
      listen: () => () => {},
      dispose: () => {},
    },
  }));
}

function textOf(nodes: ReactElement<UiProps>[]) {
  return nodes.filter(({ type }) => type === "Text")
    .map(({ props }) => Children.toArray(renderChildren(props.children)).filter((child) => !isValidElement(child)).join("")).join("\n");
}

function controlIn(nodes: ReactElement<UiProps>[], label: string) {
  return nodes.find(({ props }) => props.accessibilityLabel === label)!.props;
}

it("uses the full runnable catalog with the checked inventory even when filtered or stale", async () => {
  const providers = ["A", "B", "C", "D"].map((label) => ({ provider: label, label }));
  const snapshot = vi.fn()
    .mockRejectedValueOnce(new Error("not ready"))
    .mockResolvedValueOnce({ entries: providers })
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ entries: [providers[0]] })
    .mockRejectedValueOnce(new Error("timeout"));
  const inventories = {
    A: { error: null, commands: [{ name: "/audit" }, { name: "/review" }, { name: "/clear" }] },
    B: { commands: [{ name: "/review", kind: "skill" }] },
    D: { error: "", commands: [{ name: "/deploy" }] },
  };
  usePaseo.mockReturnValue({
    providers: { snapshot },
    agents: {
      list: async () => ({
        entries: Object.keys(inventories).map((provider) => ({
          agent: { id: provider, provider, status: "idle" },
          project: provider === "A" ? { projectName: "Alpha" } : undefined,
        })),
        pageInfo: {},
      }),
      ref: (id: keyof typeof inventories) => ({ commands: async () => inventories[id] }),
    },
  });

  const review = command("review");
  const audit = { ...command("audit"), warnings: ["Keep this note"] };
  const deploy = command("deploy");
  const clear = command("clear");
  let commands = [review, clear, deploy];
  const render = () => renderSettings({ status: "ready", snapshot: { commands, problems: [] } });
  const control = (label: string) => controlIn(render(), label);
  const text = () => textOf(render());
  const check = () => control("Check conflicts").onPress!();

  await check();
  expect(toast.error).toHaveBeenCalledWith("Couldn't check conflicts: not ready");
  expect(text()).not.toContain("Latest check failed");

  await check();
  const initial = text();
  expect(initial).toContain("⚠");
  expect(initial).toContain("1 command conflicts: /review (2 of 4 providers checked)");
  expect(initial).toContain("A: conflicts with /review (checked 3 commands in Alpha)");
  expect(initial).toContain("B: conflicts with /review (checked 1 skill)");
  expect(initial).toContain("C: not checked (no open agent)");
  expect(initial).toContain("D: couldn't check (unknown error)");
  expect(initial).toContain("Hides A's /review command (checked in Alpha)");
  expect(initial).toContain("Hides B's /review skill");
  expect(initial).toContain("/clear is reserved by Paseo");
  expect(initial).not.toContain("Hides A's /clear");
  expect(initial).not.toContain("Hides D's /deploy");

  commands = [review, audit, clear, deploy];
  control("Search commands").onChangeText!("audit");
  const filtered = text();
  expect(filtered).toContain("2 commands conflict: /review, /audit (2 of 4 providers checked)");
  expect(filtered).toContain("A: conflicts with /review, /audit (checked 3 commands in Alpha)");
  expect(filtered).toContain("Hides A's /audit command");
  expect(filtered).toContain("Keep this note");
  expect(filtered).not.toContain("Hides A's /review command");

  commands = [audit, deploy];
  expect(text()).toContain("1 command conflicts: /audit (2 of 4 providers checked)");

  await check();
  expect(toast.error).toHaveBeenCalledWith("Couldn't check conflicts: offline");
  control("Search commands").onChangeText!("");
  commands = [review, clear, deploy];
  const failed = text();
  expect(failed).toContain("Latest check failed: offline.");
  expect(failed).toContain("row warnings use provider inventories from the previous check.");
  expect(failed).toContain("1 command conflicts: /review (2 of 4 providers checked)");
  expect(failed).toContain("A: conflicts with /review (checked 3 commands in Alpha)");
  expect(failed).toContain("Hides A's /review command");
  expect(failed).not.toContain("/audit");
  expect(failed).not.toContain("Previous check:");

  commands = [clear];
  expect(text()).toContain("No commands to check.");
  expect(text()).toContain("A: checked 3 commands in Alpha");
  expect(text()).not.toContain("Hides A's");

  commands = [clear, deploy];
  expect(text()).toContain("No conflicts found (2 of 4 providers checked)");
  expect(text()).toContain("A: no conflicts (checked 3 commands in Alpha)");

  await check();
  expect(text()).not.toContain("Latest check failed");
  expect(text()).toContain("✓");
  expect(text()).toContain("No conflicts found");

  await check();
  expect(text()).toContain("Latest check failed: timeout.");
  expect(text()).toContain("No conflicts found");
  expect(text()).not.toContain("✓");
  expect(snapshot).toHaveBeenCalledTimes(5);
});

it("replaces stale conflicts when a recheck returns a provider error", async () => {
  const providers = { entries: [{ provider: "a", label: "A" }] };
  const snapshot = vi.fn()
    .mockResolvedValueOnce(providers)
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(providers);
  const commands = vi.fn()
    .mockResolvedValueOnce({ commands: [{ name: "/review" }] })
    .mockResolvedValueOnce({ commands: [], error: "agent unavailable" });
  usePaseo.mockReturnValue({
    providers: { snapshot },
    agents: {
      list: async () => ({ entries: [{ agent: { id: "agent", provider: "a", status: "idle" } }], pageInfo: {} }),
      ref: () => ({ commands }),
    },
  });
  const catalog = { commands: [command("review")], problems: [] };
  const render = () => renderSettings({ status: "ready", snapshot: catalog });
  const check = () => controlIn(render(), "Check conflicts").onPress!();

  await check();
  await check();
  const stale = textOf(render());
  expect(stale).toContain("Latest check failed: offline.");
  expect(stale).toContain("1 command conflicts: /review");
  expect(stale).toContain("A: conflicts with /review");
  expect(stale).toContain("Hides A's /review command");

  await check();
  const current = textOf(render());
  expect(current).toContain("Couldn't check any provider.");
  expect(current).toContain("A: couldn't check (agent unavailable)");
  expect(current).not.toContain("Latest check failed");
  expect(current).not.toContain("conflicts: /review");
  expect(current).not.toContain("conflicts with /review");
  expect(current).not.toContain("Hides A's /review command");
});

it("keeps problem rows visible and offers Delete only when marked deletable", () => {
  const snapshot = SnapshotSchema.parse({
    commands: [],
    problems: [
      { name: ".notes", fileName: ".notes.md", revision: "r", error: "Name not usable", deletable: false },
      { name: "team", fileName: "team.md", revision: "r", error: "Is a folder", deletable: false },
      { name: "linked", fileName: "linked.md", revision: "r", error: "Is a folder", deletable: true },
      { name: "dangling", fileName: "dangling.md", revision: "r", error: "Target is missing", deletable: true },
      { name: "legacy", fileName: "legacy.md", revision: "r", error: "Template is empty" },
    ],
  });
  const render = () => renderSettings({ status: "ready", snapshot });
  const search = controlIn(render(), "Search commands");
  for (const problem of snapshot.problems) {
    for (const query of [problem.name, problem.fileName]) {
      search.onChangeText!(query);
      const nodes = render();
      expect(textOf(nodes)).toContain(problem.fileName);
      expect(textOf(nodes)).toContain(problem.error);
      expect(nodes.some(({ props }) => props.accessibilityLabel === `Delete ${problem.fileName}`)).toBe(problem.deletable === true);
    }
  }
});

it("matches problem filenames with runs of whitespace", () => {
  const snapshot = SnapshotSchema.parse({
    commands: [],
    problems: [{ name: "team  review", fileName: "team  review.md", revision: "r", error: "Name not usable" }],
  });
  const render = () => renderSettings({ status: "ready", snapshot });
  const search = controlIn(render(), "Search commands");
  for (const query of ["team  review", "team review", " TEAM\treview ", "team review.md"]) {
    search.onChangeText!(query);
    expect(textOf(render())).toContain("team  review.md");
  }
});

it("shows the scan error in settings", () => {
  const nodes = renderSettings({ status: "unreadable", error: "ENOTDIR: not a directory", lastGood: null });
  expect(textOf(nodes)).toContain("Couldn't read the commands folder: ENOTDIR: not a directory");
  expect(textOf(nodes)).not.toContain("No commands yet.");
});

it.each([
  { status: "error", message: "Couldn't load commands: unavailable. Retrying…" },
  { status: "unreadable", message: "Couldn't read the commands folder: unavailable" },
] as const)("shows the last successful list and disables row actions when $status", ({ status, message }) => {
  const lastGood = {
    commands: [command("review")],
    problems: [{ name: "broken", fileName: "broken.md", revision: "r", error: "Empty template", deletable: true }],
  };
  const stale = renderSettings({ status, error: "unavailable", lastGood });
  expect(textOf(stale)).toContain(message);
  expect(textOf(stale)).toContain("Showing the last successful scan.");
  expect(textOf(stale)).toContain("/review");
  expect(textOf(stale)).toContain("broken.md");
  const labels = ["Edit /review", "Duplicate /review", "Delete /review", "Delete broken.md"];
  const actions = (nodes: typeof stale) => labels.map((label) => {
    const props = controlIn(nodes, label);
    return { disabled: props.disabled, stateDisabled: props.accessibilityState?.disabled };
  });
  expect(actions(stale)).toEqual(labels.map(() => ({ disabled: true, stateDisabled: true })));
  expect(actions(renderSettings({ status: "ready", snapshot: lastGood }))).toEqual(
    labels.map(() => ({ disabled: false, stateDisabled: false })),
  );
});

it("ignores duplicate delete clicks and modal dismissal while a delete is in flight", async () => {
  const snapshot = { commands: [command("review")], problems: [] };
  const render = () => renderSettings({ status: "ready", snapshot });
  let resolveDelete!: () => void;
  remove.mockReturnValueOnce(new Promise<void>((resolve) => { resolveDelete = resolve; }));

  controlIn(render(), "Delete /review").onPress!();
  const openModal = render();
  const modal = openModal.find(({ type }) => type === "Modal")!;
  const confirm = controlIn(openModal, "Delete");

  const first = confirm.onPress!();
  void confirm.onPress!();
  controlIn(openModal, "Cancel").onPress!();
  modal.props.onOpenChange!(false);

  expect(remove).toHaveBeenCalledExactlyOnceWith({ fileName: "review.md", revision: "r" });
  const pending = render();
  expect(pending.some(({ type }) => type === "Modal")).toBe(true);
  expect(controlIn(pending, "Deleting…").disabled).toBe(true);
  expect(controlIn(pending, "Cancel").disabled).toBe(true);

  resolveDelete();
  await first;
  expect(toast.show).toHaveBeenCalledExactlyOnceWith("Deleted /review", { variant: "success" });
  expect(toast.error).not.toHaveBeenCalled();
  expect(render().some(({ type }) => type === "Modal")).toBe(false);

  // A subsequent delete works once the ref resets.
  remove.mockResolvedValueOnce({ ok: true });
  controlIn(render(), "Delete /review").onPress!();
  await controlIn(render(), "Delete").onPress!();
  expect(remove).toHaveBeenCalledTimes(2);
});

it("ignores rapid duplicate clicks on Check conflicts and Add example commands", async () => {
  let resolveProviders!: (value: { entries: { provider: string; label: string }[] }) => void;
  const snapshot = vi.fn(() => new Promise<{ entries: { provider: string; label: string }[] }>((resolve) => {
    resolveProviders = resolve;
  }));
  usePaseo.mockReturnValue({
    providers: { snapshot },
    agents: { list: async () => ({ entries: [], pageInfo: {} }), ref: vi.fn() },
  });
  let resolveExamples!: (value: { results: { name: string; status: "added" }[] }) => void;
  addExampleCommands.mockReturnValueOnce(new Promise((resolve) => { resolveExamples = resolve; }));

  const render = () => renderSettings({ status: "ready", snapshot: { commands: [command("review")], problems: [] } });
  const initial = render();
  const check = controlIn(initial, "Check conflicts").onPress!;
  const add = controlIn(initial, "Add example commands").onPress!;

  const pendingCheck = check();
  void check();
  const pendingAdd = add();
  void add();

  expect(snapshot).toHaveBeenCalledTimes(1);
  expect(addExampleCommands).toHaveBeenCalledTimes(1);
  const busy = render();
  expect(controlIn(busy, "Checking…").disabled).toBe(true);
  expect(controlIn(busy, "Adding…").disabled).toBe(true);

  resolveProviders({ entries: [] });
  resolveExamples({ results: [{ name: "ponytail-review", status: "added" }] });
  await Promise.all([pendingCheck, pendingAdd]);

  const done = render();
  expect(controlIn(done, "Check conflicts").disabled).toBe(false);
  expect(controlIn(done, "Add example commands").disabled).toBe(false);
  expect(toast.show).toHaveBeenCalledExactlyOnceWith("Added /ponytail-review", { variant: "success" });
  expect(textOf(done)).not.toContain("/ponytail-review");
});

it.each([
  {
    label: "all added",
    results: [
      { name: "ponytail-review", status: "added" },
      { name: "ponytail-audit", status: "added" },
    ] satisfies ExampleResult[],
    show: ["Added /ponytail-review, /ponytail-audit", { variant: "success" }],
  },
  {
    label: "mixed added, already present, and failed",
    results: [
      { name: "ponytail-review", status: "added" },
      { name: "ponytail-audit", status: "exists" },
      { name: "extra", status: "failed", error: "ENOSPC" },
    ] satisfies ExampleResult[],
    show: ["Added /ponytail-review", { variant: "success" }],
  },
  {
    label: "all already present",
    results: [
      { name: "ponytail-review", status: "exists" },
      { name: "ponytail-audit", status: "exists" },
    ] satisfies ExampleResult[],
    show: ["Examples already present", { variant: "info" }],
  },
  {
    label: "already present and failed",
    results: [
      { name: "ponytail-review", status: "exists" },
      { name: "ponytail-audit", status: "failed", error: "EACCES" },
    ] satisfies ExampleResult[],
  },
  {
    label: "all failed",
    results: [
      { name: "ponytail-review", status: "failed", error: "EACCES" },
      { name: "ponytail-audit", status: "failed" },
    ] satisfies ExampleResult[],
  },
  {
    label: "empty results",
    results: [] satisfies ExampleResult[],
  },
] as { label: string; results: ExampleResult[]; show?: Parameters<typeof toast.show> }[])(
  "notifies Add example commands results when $label",
  async ({ results, show }) => {
    addExampleCommands.mockResolvedValueOnce({ results });
    const render = () => renderSettings({ status: "ready", snapshot: { commands: [], problems: [] } });
    await controlIn(render(), "Add example commands").onPress!();

    if (show) expect(toast.show).toHaveBeenCalledExactlyOnceWith(...show);
    else expect(toast.show).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    const rendered = textOf(render());
    expect(rendered).not.toContain("already present");
    const failures = results
      .filter((result) => result.status === "failed")
      .map((result) => `Couldn't add /${result.name}: ${("error" in result && result.error) || "unknown error"}`);
    for (const failure of failures) expect(rendered).toContain(failure);
    if (failures.length === 0) expect(rendered).not.toContain("Couldn't add");
  },
);

it("keeps example failures inline until a later attempt returns results", async () => {
  const render = () => renderSettings({ status: "ready", snapshot: { commands: [], problems: [] } });
  addExampleCommands.mockResolvedValueOnce({
    results: [
      { name: "ponytail-review", status: "added" },
      { name: "ponytail-audit", status: "failed", error: "ENOSPC" },
    ],
  });
  await controlIn(render(), "Add example commands").onPress!();
  expect(textOf(render())).toContain("Couldn't add /ponytail-audit: ENOSPC");
  expect(textOf(render())).not.toContain("Couldn't add /ponytail-review");

  addExampleCommands.mockResolvedValueOnce({
    results: [
      { name: "ponytail-review", status: "exists" },
      { name: "ponytail-audit", status: "added" },
    ],
  });
  await controlIn(render(), "Add example commands").onPress!();
  expect(textOf(render())).not.toContain("Couldn't add");

  addExampleCommands.mockResolvedValueOnce({
    results: [{ name: "ponytail-audit", status: "failed", error: "EACCES" }],
  });
  await controlIn(render(), "Add example commands").onPress!();
  addExampleCommands.mockRejectedValueOnce(new Error("offline"));
  await controlIn(render(), "Add example commands").onPress!();
  expect(toast.error).toHaveBeenLastCalledWith("offline");
  expect(textOf(render())).toContain("Couldn't add /ponytail-audit: EACCES");
});

it("renders the Composer section above Commands and keeps it visible while the catalog loads", () => {
  const loadingNodes = renderSettings({ status: "loading" });
  expect(loadingNodes.some(({ type }) => type === "Loading")).toBe(true);
  expect(loadingNodes.some(({ type }) => type === "SettingsSwitch")).toBe(true);
  const loadingSections = loadingNodes.filter(({ type }) => type === "SettingsSection").map(({ props }) => props.title);
  expect(loadingSections).toEqual(["Composer"]);

  const readyNodes = renderSettings({ status: "ready", snapshot: { commands: [], problems: [] } });
  const sections = readyNodes.filter(({ type }) => type === "SettingsSection").map(({ props }) => props.title);
  expect(sections).toEqual(["Composer", "Commands"]);
});

it("saves picker toggles, prevents overlapping saves, and shows Reload on save failure", async () => {
  let resolveSave!: (saved: boolean) => void;
  const save = vi.fn(() => new Promise<boolean>((resolve) => { resolveSave = resolve; }));
  const reload = vi.fn(async () => {});
  let current = makeSettings({ values: { alwaysShowPicker: false }, revision: "rev-1", save, reload });
  useSettings.mockImplementation(() => current);

  const render = () => renderSettings({ status: "ready", snapshot: { commands: [], problems: [] } });
  const initialSwitch = render().find(({ type }) => type === "SettingsSwitch")!.props;
  expect(initialSwitch.label).toBe("Show command picker in existing agents");
  expect(initialSwitch.value).toBe(false);
  expect(initialSwitch.disabled).toBe(false);
  expect(initialSwitch.error).toBeNull();

  initialSwitch.onValueChange!(true);
  // Rapid duplicate toggle while save is in flight is ignored.
  initialSwitch.onValueChange!(false);
  expect(save).toHaveBeenCalledExactlyOnceWith({ alwaysShowPicker: true }, "rev-1");

  current = makeSettings({ values: { alwaysShowPicker: false }, revision: "rev-1", saving: true, save, reload });
  expect(render().find(({ type }) => type === "SettingsSwitch")!.props.disabled).toBe(true);

  resolveSave(false);
  await Promise.resolve();
  current = makeSettings({
    values: { alwaysShowPicker: false },
    revision: "rev-1",
    saveError: "Settings changed elsewhere",
    save,
    reload,
  });
  const failed = render();
  const failedSwitch = failed.find(({ type }) => type === "SettingsSwitch")!.props;
  expect(failedSwitch.value).toBe(false);
  expect(failedSwitch.error).toBe("Settings changed elsewhere");
  controlIn(failed, "Reload").onPress!();
  expect(reload).toHaveBeenCalledTimes(1);
});

it("handles loading, error, and invalid composer settings without showing an unconfirmed switch", async () => {
  const reload = vi.fn(async () => {});
  const reset = vi.fn(async () => true);

  useSettings.mockReturnValue(makeSettings({ status: "loading", reload, reset }));
  const loadingNodes = renderSettings({ status: "ready", snapshot: { commands: [], problems: [] } });
  expect(loadingNodes.some(({ type }) => type === "SettingsSwitch")).toBe(false);
  expect(textOf(loadingNodes)).toContain("Loading composer settings…");

  useSettings.mockReturnValue(makeSettings({ status: "error", error: "daemon offline", reload, reset }));
  const errorNodes = renderSettings({ status: "ready", snapshot: { commands: [], problems: [] } });
  expect(errorNodes.some(({ type }) => type === "SettingsSwitch")).toBe(false);
  expect(textOf(errorNodes)).toContain("Couldn't load composer settings: daemon offline");
  controlIn(errorNodes, "Retry").onPress!();
  expect(reload).toHaveBeenCalledTimes(1);
  await Promise.resolve();

  let resolveReset!: (ok: boolean) => void;
  reset.mockReturnValueOnce(new Promise<boolean>((resolve) => { resolveReset = resolve; }));
  useSettings.mockReturnValue(
    makeSettings({ status: "invalid", error: "corrupt json", revision: "bad-1", saveError: "Reset conflict", reload, reset }),
  );
  const invalidNodes = renderSettings({ status: "ready", snapshot: { commands: [], problems: [] } });
  expect(invalidNodes.some(({ type }) => type === "SettingsSwitch")).toBe(false);
  expect(textOf(invalidNodes)).toContain("Composer settings are invalid: corrupt json");
  expect(textOf(invalidNodes)).toContain("Reset conflict");
  controlIn(invalidNodes, "Reset to defaults").onPress!();
  // Overlapping Reload while Reset is in flight is ignored.
  controlIn(invalidNodes, "Reload").onPress!();
  expect(reset).toHaveBeenCalledTimes(1);
  expect(reload).toHaveBeenCalledTimes(1);

  resolveReset(true);
  await Promise.resolve();
  controlIn(renderSettings({ status: "ready", snapshot: { commands: [], problems: [] } }), "Reload").onPress!();
  expect(reload).toHaveBeenCalledTimes(2);
});

it("hands off the original command on Edit and an unsaved copy on Duplicate", () => {
  const review: Command = {
    ...command("review"),
    description: "Check recent changes\nfor regressions",
    template: "Review $ARGUMENTS carefully",
  };
  const snapshot = { commands: [review, command("review-copy")], problems: [] };
  const render = () => renderSettings({ status: "ready", snapshot });

  controlIn(render(), "Edit /review, Check recent changes for regressions").onPress!();
  const editView = render();
  const editEditor = editView.find(({ type }) => type === "CommandEditor")!;
  expect(editEditor.props.target).toEqual({ draft: { ...review }, original: review });

  editEditor.props.onClose!();
  const listView = render();
  expect(listView.some(({ type }) => type === "CommandEditor")).toBe(false);

  controlIn(listView, "Duplicate /review").onPress!();
  const duplicateEditor = render().find(({ type }) => type === "CommandEditor")!;
  expect(duplicateEditor.props.target).toEqual({
    draft: {
      name: "review-copy-2",
      description: review.description,
      template: review.template,
    },
  });
  expect(duplicateEditor.props.target?.original).toBeUndefined();
});

it("renders compact row semantics, icons, clamped text, and unclamped diagnostics", () => {
  const documented: Command = {
    ...command("review"),
    description: "Check diffs\n  for bugs",
    warnings: ["Uses deprecated syntax"],
  };
  const plain = command("deploy");
  const problem = {
    name: "very-long-broken-name",
    fileName: "very-long-broken-name.md",
    revision: "r",
    error: "Template is empty",
    deletable: true,
  };
  const nodes = renderSettings({
    status: "ready",
    snapshot: { commands: [documented, plain], problems: [problem] },
  });

  const editReview = nodes.find(({ props }) => props.accessibilityLabel === "Edit /review, Check diffs for bugs")!;
  expect(editReview.props.accessibilityRole).toBe("button");
  expect(editReview.props.accessibilityHint).toBeUndefined();

  const editDeploy = nodes.find(({ props }) => props.accessibilityLabel === "Edit /deploy")!;
  expect(editDeploy.props.accessibilityRole).toBe("button");
  expect(editDeploy.props.accessibilityHint).toBeUndefined();

  const textNodeFor = (expected: string) =>
    nodes.find(({ type, props }) =>
      type === "Text" && Children.toArray(renderChildren(props.children)).join("") === expected)!;

  expect(textNodeFor("/review").props).toMatchObject({ numberOfLines: 1, ellipsizeMode: "tail" });
  expect(textNodeFor("Check diffs for bugs").props).toMatchObject({ numberOfLines: 1, ellipsizeMode: "tail" });
  expect(textNodeFor("/deploy").props).toMatchObject({ numberOfLines: 1, ellipsizeMode: "tail" });
  expect(textNodeFor("deploy").props).toMatchObject({ numberOfLines: 1, ellipsizeMode: "tail" });

  expect(textOf(elements(editReview))).not.toContain("Uses deprecated syntax");
  expect(textNodeFor("Uses deprecated syntax").props.numberOfLines).toBeUndefined();
  expect(textNodeFor(problem.fileName).props.numberOfLines).toBeUndefined();
  expect(textNodeFor(problem.error).props.numberOfLines).toBeUndefined();

  expect(nodes.filter(({ type }) => type === "Icon").map(({ props }) => props.name)).toEqual([
    "Pencil",
    "Copy",
    "Trash2",
    "Pencil",
    "Copy",
    "Trash2",
    "Trash2",
  ]);

  for (const [label, title = label] of [
    ["Edit /review, Check diffs for bugs", "Edit /review"],
    ["Duplicate /review"],
    ["Delete /review"],
    [`Delete ${problem.fileName}`],
  ]) {
    const setAttribute = vi.fn();
    const ref = controlIn(nodes, label!).ref!;
    ref({ setAttribute });
    expect(setAttribute).toHaveBeenCalledExactlyOnceWith("title", title);
    expect(() => ref(null)).not.toThrow();
    expect(() => ref({})).not.toThrow();
  }
});

it("matches search terms beyond the first line of a multiline description", () => {
  const review: Command = {
    ...command("review"),
    description: "Short summary on line one\nDetailed checklist mentioning security-audit on line two",
  };
  const deploy: Command = {
    ...command("deploy"),
    description: "Ship the latest build",
  };
  const render = () => renderSettings({ status: "ready", snapshot: { commands: [review, deploy], problems: [] } });

  controlIn(render(), "Search commands").onChangeText!("security-audit");
  const filtered = textOf(render());
  expect(filtered).toContain("/review");
  expect(filtered).not.toContain("/deploy");
});

it("matches search terms across line breaks and repeated spaces in descriptions", () => {
  const review: Command = { ...command("review"), description: "Check diffs\n  for   bugs" };
  const deploy: Command = { ...command("deploy"), description: "Ship the latest build" };
  const render = () => renderSettings({ status: "ready", snapshot: { commands: [review, deploy], problems: [] } });

  controlIn(render(), "Search commands").onChangeText!("  Diffs FOR bugs ");
  const filtered = textOf(render());
  expect(filtered).toContain("/review");
  expect(filtered).not.toContain("/deploy");
});

it("caps the description in the Edit label like the one-line preview", () => {
  const long = `${"word ".repeat(30)}end`;
  const nodes = renderSettings({
    status: "ready",
    snapshot: { commands: [{ ...command("review"), description: long }], problems: [] },
  });
  const label = nodes.find(({ props }) => props.accessibilityLabel?.startsWith("Edit /review, "))!.props.accessibilityLabel!;
  const spoken = label.slice("Edit /review, ".length);
  expect(Array.from(spoken)).toHaveLength(80);
  expect(spoken).toMatch(/^word word .*…$/);
  expect(spoken).not.toContain("end");
  expect(long.startsWith(spoken.slice(0, -1))).toBe(true);
});

it("highlights row controls and icons on hover when enabled", () => {
  const colors = {
    surface2: "#222",
    foreground: "#fff",
    foregroundMuted: "#888",
    statusDanger: "#f44",
  };
  const snapshot = { commands: [command("review")], problems: [] };
  const render = (ready = true) =>
    renderSettings(
      ready ? { status: "ready", snapshot } : { status: "error", error: "offline", lastGood: snapshot },
      colors,
    );
  const visualOf = (nodes: ReturnType<typeof render>, label: string) => {
    const node = nodes.find(({ props }) => props.accessibilityLabel === label)!;
    const style = typeof node.props.style === "function"
      ? (node.props.style as (state: { pressed: boolean }) => unknown[])({ pressed: false })
      : [];
    const icon = elements(node).find(({ type }) => type === "Icon")!;
    return {
      bg: (style.at(-1) as { backgroundColor?: string }).backgroundColor,
      color: icon.props.color,
    };
  };

  const rest = render();
  expect(visualOf(rest, "Edit /review")).toEqual({ bg: "transparent", color: "#888" });
  expect(visualOf(rest, "Duplicate /review")).toEqual({ bg: "transparent", color: "#888" });
  expect(visualOf(rest, "Delete /review")).toEqual({ bg: "transparent", color: "#888" });

  controlIn(rest, "Edit /review").onHoverIn!();
  const editHovered = render();
  expect(visualOf(editHovered, "Edit /review")).toEqual({ bg: "#222", color: "#fff" });
  expect(visualOf(editHovered, "Duplicate /review")).toEqual({ bg: "transparent", color: "#888" });

  // Moving to another button keeps the new hover active even if the previous hover-out fires late.
  controlIn(editHovered, "Delete /review").onHoverIn!();
  controlIn(editHovered, "Edit /review").onHoverOut!();
  const deleteHovered = render();
  expect(visualOf(deleteHovered, "Delete /review")).toEqual({ bg: "#222", color: "#f44" });
  expect(visualOf(deleteHovered, "Edit /review")).toEqual({ bg: "transparent", color: "#888" });

  // Disabling clears hover even without a hover-out event.
  expect(visualOf(render(false), "Delete /review")).toEqual({ bg: "transparent", color: "#888" });
  expect(visualOf(render(), "Delete /review")).toEqual({ bg: "transparent", color: "#888" });
});

it("explains that deleting a symlink removes only the link", () => {
  const render = () => renderSettings({ status: "ready", snapshot: { commands: [command("review")], problems: [] } });
  controlIn(render(), "Delete /review").onPress!();
  const modal = render().find(({ type }) => type === "Modal")!;
  expect(textOf(elements(modal))).toContain(
    "This deletes review.md from the commands folder. If it's a symlink, only the link is removed, not what it points to.",
  );
});

it("keeps the delete confirmation title and message populated while the modal closes", async () => {
  const snapshot = {
    commands: [command("review")],
    problems: [],
  };
  const render = () => renderSettings({ status: "ready", snapshot });

  controlIn(render(), "Delete /review").onPress!();
  const openNodes = render();
  expect(modal.lastProps?.open).toBe(true);
  expect(modal.lastProps?.title).toBe("Delete /review?");

  controlIn(openNodes, "Cancel").onPress!();
  expect(render().some(({ type }) => type === "Modal")).toBe(false);
  expect(modal.lastProps?.open).toBe(false);
  expect(modal.lastProps?.title).toBe("Delete /review?");
  expect(textOf(elements(modal.lastProps?.children))).toContain("This deletes review.md from the commands folder.");

  remove.mockResolvedValueOnce({ ok: true });
  controlIn(render(), "Delete /review").onPress!();
  await controlIn(render(), "Delete").onPress!();
  expect(render().some(({ type }) => type === "Modal")).toBe(false);
  expect(modal.lastProps?.open).toBe(false);
  expect(modal.lastProps?.title).toBe("Delete /review?");
  expect(textOf(elements(modal.lastProps?.children))).toContain("This deletes review.md from the commands folder.");
});
