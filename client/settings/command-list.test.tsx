import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SnapshotSchema, type Command, type ExampleResult } from "../../shared/commands";
import type { CommandStoreState } from "../command-store";
import type { EditorTarget } from "./command-editor";
import { SlashCommandsSettings } from "./command-list";
import { CommandRow } from "./command-row";
import type { Theme } from "./ui";
import {
  cmd,
  controlIn,
  createMemoElements,
  deferred,
  flatStyle as flat,
  elements as walkElements,
} from "../../test/fixtures";
import { hookStates, memos, sameDeps, startRender } from "../../test/hooks";

const {
  usePaseo,
  remove,
  addExampleCommands,
  setPinned,
  copyText,
  toast,
  modal,
  platform,
  announce,
  hosts,
} = vi.hoisted(() => ({
  copyText: vi.fn(),
  hosts: { value: [] as { serverId: string; label: string; status: string }[] },
  platform: { OS: "web" },
  announce: vi.fn(),
  modal: {
    lastProps: null as {
      title?: string;
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
      children?: ReactNode;
    } | null,
  },
  usePaseo: vi.fn(),
  remove: vi.fn(),
  addExampleCommands: vi.fn(),
  setPinned: vi.fn(),
  toast: { show: vi.fn(), error: vi.fn() },
}));
const refs: { current: unknown }[] = [];
// Mounted effects by hook index. Only SlashCommandsSettings uses effects, and it calls its hooks
// before any child renders, so the indexes are stable.
type Effect = () => void | (() => void);
const mountedEffects: { deps?: readonly unknown[]; cleanup: void | (() => void) }[] = [];
const pendingEffects: (() => void)[] = [];
let refIndex = 0;
let effectIndex = 0;

/** Runs every mounted effect's cleanup, as React does on unmount. */
function unmount() {
  for (const effect of mountedEffects) if (typeof effect.cleanup === "function") effect.cleanup();
  mountedEffects.length = 0;
}

beforeEach(() => {
  unmount();
  hookStates.length = 0;
  refs.length = 0;
  memos.length = 0;
  remove.mockReset();
  addExampleCommands.mockReset();
  setPinned.mockReset();
  copyText.mockReset();
  toast.show.mockReset();
  toast.error.mockReset();
  modal.lastProps = null;
  platform.OS = "web";
  announce.mockReset();
  hosts.value = [];
});

afterEach(() => {
  vi.useRealTimers();
});

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  ...(await import("../../test/hooks")).hookMocks,
  // Runs after the render (see renderSettings) when its deps changed, after the old cleanup.
  useEffect: (effect: Effect, deps?: readonly unknown[]) => {
    const index = effectIndex++;
    const mounted = mountedEffects[index];
    if (mounted && sameDeps(mounted.deps, deps)) return;
    pendingEffects.push(() => {
      if (typeof mounted?.cleanup === "function") mounted.cleanup();
      mountedEffects[index] = { deps, cleanup: effect() };
    });
  },
  useLayoutEffect: (effect: Effect) => {
    effect();
  },
  useRef: (initial: unknown) => {
    const index = refIndex++;
    if (index === refs.length) refs.push({ current: initial });
    return refs[index]!;
  },
}));
vi.mock("@getpaseo/plugin/client", () => ({
  useHosts: () => hosts.value,
  usePaseo,
  useRpc: (contract: { name?: string }) => {
    if (contract?.name === "commands.delete") return remove;
    if (contract?.name === "commands.set-pinned") return setPinned;
    return addExampleCommands;
  },
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  copyText,
  Icon: "Icon",
  Loading: "Loading",
  ProviderIcon: "ProviderIcon",
  Modal: Object.assign(
    (props: {
      title?: string;
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
      children?: ReactNode;
    }) => {
      modal.lastProps = props;
      return props.open ? createElement("Modal", props) : null;
    },
    { Content: "ModalContent" },
  ),
  SettingsCard: "SettingsCard",
  SettingsSection: "SettingsSection",
  TextInput: "TextInput",
  useToast: () => toast,
}));
vi.mock("./command-editor", async (importOriginal) => ({
  draftOf: (await importOriginal<typeof import("./command-editor")>()).draftOf,
  CommandEditor: "CommandEditor",
}));
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: announce },
  Platform: platform,
  Pressable: "Pressable",
  StyleSheet: { create: (styles: unknown) => styles },
  Text: "Text",
  View: "View",
}));

type UiProps = {
  ref?: (node: unknown) => void;
  children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
  title?: string;
  name?: string;
  color?: string;
  role?: string;
  "aria-live"?: string;
  "aria-busy"?: boolean;
  "aria-expanded"?: boolean;
  style?: unknown;
  accessibilityRole?: string;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  accessibilityState?: { disabled?: boolean };
  numberOfLines?: number;
  ellipsizeMode?: string;
  disabled?: boolean;
  open?: boolean;
  target?: EditorTarget;
  canWrite?: boolean;
  onClose?: () => void;
  onOpenChange?: (open: boolean) => void;
  onPress?: () => Promise<void> | void;
  onHoverIn?: () => void;
  onHoverOut?: () => void;
  onChangeText?: (query: string) => void;
};

function renderChildren(children: UiProps["children"]) {
  return typeof children === "function" ? children({ pressed: false }) : children;
}

const elements = (node: ReactNode) => walkElements<UiProps>(node, renderChildren);

/** Opens a command row's action bar (Copy template, Duplicate, Delete); render again to see it. */
function openMenu(nodes: ReturnType<typeof elements>, name: string) {
  controlIn(nodes, `More actions for ${name}`).onPress!();
}

function renderSettings(
  state: CommandStoreState,
  colors: Partial<Theme["colors"]> = {},
  compact = false,
  options?: { theme?: Theme; walk?: (node: ReactNode) => ReactElement<UiProps>[] },
) {
  startRender();
  refIndex = 0;
  effectIndex = 0;
  pendingEffects.length = 0;
  const nodes = (options?.walk ?? elements)(
    SlashCommandsSettings({
      theme: options?.theme ?? ({ colors } as Theme),
      host: { id: "host", label: "Host" },
      layout: { compact, platform: "web" },
      store: {
        getState: () => state,
        listen: () => () => {},
        dispose: () => {},
      },
    }),
  );
  for (const run of pendingEffects.splice(0)) run();
  return nodes;
}

/** Settings over a ready catalog of `commands`. */
const readySettings = (commands: Command[], colors?: Partial<Theme["colors"]>) =>
  renderSettings({ status: "ready", snapshot: { commands, problems: [] } }, colors);

type Nodes = ReturnType<typeof renderSettings>;

/** Presses Check conflicts on a fresh render. */
const checkConflicts = (render: () => Nodes) => controlIn(render(), "Check conflicts").onPress!();

const statusText = (render: () => Nodes) => ownText(statusRegion(render())!);

function textOf(nodes: ReactElement<UiProps>[]) {
  return nodes
    .filter(({ type }) => type === "Text")
    .map(ownText)
    .join("\n");
}

type Inventory = { error?: string | null; commands: { name: string; kind?: string }[] };
type ProviderEntry = { provider: string; label: string };

/**
 * Mocks `usePaseo` with providers from `snapshot` and one idle agent per key of `inventories`
 * (read at check time, so tests can change them between checks).
 */
function mockPaseo(
  snapshot: () => Promise<{ entries: ProviderEntry[] }>,
  inventories: Record<string, Inventory | (() => Promise<Inventory>)>,
  projects: Record<string, string> = {},
) {
  usePaseo.mockReturnValue({
    providers: { snapshot },
    agents: {
      list: async () => ({
        entries: Object.keys(inventories).map((provider) => ({
          agent: { id: provider, provider, status: "idle" },
          project: projects[provider] ? { projectName: projects[provider] } : undefined,
        })),
        pageInfo: {},
      }),
      ref: (id: string) => ({
        commands: async () => {
          const inventory = inventories[id]!;
          return typeof inventory === "function" ? inventory() : inventory;
        },
      }),
    },
  });
}

const ownText = (node: ReactElement<UiProps>) =>
  Children.toArray(renderChildren(node.props.children))
    .filter((child) => !isValidElement(child))
    .join("");

/** The web tooltip a HoverPressable sets through its ref. */
function titleOf(node: ReactElement<UiProps>): unknown {
  const setAttribute = vi.fn();
  node.props.ref!({ setAttribute });
  return setAttribute.mock.calls[0]?.[1];
}

const isChip = ({ type, props }: ReactElement<UiProps>) =>
  type === "Pressable" &&
  props["aria-expanded"] !== undefined &&
  !props.accessibilityLabel?.startsWith("More actions for ");

/** The chip button whose tooltip is `detail`, or undefined. */
const chipIn = (nodes: ReactElement<UiProps>[], detail: string) =>
  nodes.find((node) => isChip(node) && titleOf(node) === detail);

function chipParts(chip: ReactElement<UiProps>) {
  const inner = elements(chip);
  const style = (chip.props.style as (state: { pressed: boolean }) => unknown)({ pressed: false });
  const texts = inner.filter(({ type }) => type === "Text");
  return {
    style: flat(style),
    title: titleOf(chip),
    name: chip.props.accessibilityLabel,
    expanded: chip.props["aria-expanded"],
    role: chip.props.accessibilityRole,
    iconWrapper: flat(inner.find(({ type }) => type === "View")!.props.style),
    providerIcon: inner.find(({ type }) => type === "ProviderIcon")!.props,
    status: inner.find(({ type }) => type === "Icon")!.props,
    label: { text: ownText(texts[0]!), style: flat(texts[0]!.props.style) },
    count: texts[1] ? { text: ownText(texts[1]), style: flat(texts[1].props.style) } : undefined,
  };
}

const textNode = (nodes: ReactElement<UiProps>[], text: string) =>
  nodes.find((node) => node.type === "Text" && ownText(node) === text);

const statusRegion = (nodes: ReactElement<UiProps>[]) =>
  nodes.find(({ props }) => props.role === "status");

const busyContainer = (nodes: ReactElement<UiProps>[]) =>
  nodes.find(({ props }) => props["aria-busy"] !== undefined);

const colors = {
  foreground: "fg",
  foregroundMuted: "muted",
  statusWarning: "warn",
  statusSuccess: "ok",
  border: "border",
  surface1: "s1",
  surface2: "s2",
};

describe("conflict check catalog", () => {
  const providers = ["A", "B", "C", "D"].map((label) => ({ provider: label, label }));
  const review = cmd("review", "Run it");
  const audit = { ...cmd("audit", "Run it"), warnings: ["Keep this note"] };
  const deploy = cmd("deploy", "Run it");
  const clear = cmd("clear", "Run it");

  /** Settings over a mutable catalog; each check reads the next of `results` as the provider list. */
  function setup(...results: (ProviderEntry[] | Error)[]) {
    const snapshot = vi.fn();
    for (const result of results) {
      if (result instanceof Error) snapshot.mockRejectedValueOnce(result);
      else snapshot.mockResolvedValueOnce({ entries: result });
    }
    mockPaseo(
      snapshot,
      {
        A: { error: null, commands: [{ name: "/audit" }, { name: "/review" }, { name: "/clear" }] },
        B: { commands: [{ name: "/review", kind: "skill" }] },
        D: { error: "", commands: [{ name: "/deploy" }] },
      },
      { A: "Alpha" },
    );
    let commands = [review, clear, deploy];
    const render = () => readySettings(commands);
    const control = (label: string) => controlIn(render(), label);
    return {
      snapshot,
      render,
      setCommands: (next: Command[]) => {
        commands = next;
      },
      text: () => textOf(render()),
      chips: () => render().filter(isChip).map(titleOf),
      check: () => checkConflicts(render),
      search: (query: string) => control("Search commands").onChangeText!(query),
    };
  }

  it("shows only a toast when the first check fails", async () => {
    const { check, text, chips } = setup(new Error("not ready"));
    await check();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith("Couldn't check conflicts: not ready");
    expect(text()).not.toContain("Couldn't refresh");
    expect(text()).not.toContain("hides a provider command");
    expect(chips()).toEqual([]);
  });

  it("checks the full catalog even when filtered, excluding reserved names", async () => {
    const { check, text, chips, setCommands, search } = setup(providers);
    await check();
    const initial = text();
    expect(initial).toContain("⚠︎");
    expect(initial).toContain(
      "1 of your commands hides a provider command or skill: /review (2 of 4 providers checked).",
    );
    expect(initial).toContain("Checked in Alpha.");
    expect(chips()[0]).toBe("A: conflicts with /review. Checked 3 commands in Alpha.");
    expect(initial).toContain("Hides A's /review command (checked in Alpha)");
    expect(initial).toContain("Hides B's /review skill");
    expect(initial).toContain("/clear is reserved by Paseo");
    expect(initial).not.toContain("Hides A's /clear");
    expect(initial).not.toContain("Hides D's /deploy");

    setCommands([review, audit, clear, deploy]);
    search("audit");
    const filtered = text();
    expect(filtered).toContain(
      "2 of your commands hide provider commands or skills: /review, /audit",
    );
    expect(filtered).toContain("Hides A's /audit command");
    expect(filtered).toContain("Keep this note");
    expect(filtered).not.toContain("Hides A's /review command");
  });

  it("offers Rename under conflicts and a reserved name, opening the editor on the name", async () => {
    const { check, render } = setup(providers);
    const renames = () =>
      render()
        .filter(({ props }) => props.accessibilityLabel?.startsWith("Rename /"))
        .map(({ props }) => props.accessibilityLabel);
    // Reserved names don't need a check.
    expect(renames()).toEqual(["Rename /clear"]);
    await check();
    expect(renames()).toEqual(["Rename /review", "Rename /clear"]);
    // Under the conflict notes it fixes, after the file's own warnings.
    const nodes = render();
    const at = (pred: (node: (typeof nodes)[number]) => boolean) => nodes.findIndex(pred);
    expect(
      at((node) => node.type === "Text" && ownText(node).startsWith("Hides B's /review")),
    ).toBeLessThan(at(({ props }) => props.accessibilityLabel === "Rename /review"));

    controlIn(render(), "Rename /review").onPress!();
    const editor = render().find(({ type }) => type === "CommandEditor")!;
    expect(editor.props.target).toMatchObject({ original: review, focus: "name" });
  });

  it("recomputes warnings from a new snapshot without rechecking", async () => {
    const { check, text, setCommands, snapshot } = setup(providers);
    await check();

    setCommands([audit, deploy]);
    expect(text()).toContain("1 of your commands hides a provider command or skill: /audit");
    expect(text()).toContain("Hides A's /audit command");
    expect(text()).not.toContain("/review");

    setCommands([clear]);
    expect(text()).toContain("You have no slash commands to compare.");
    expect(text()).not.toContain("Hides A's");

    setCommands([clear, deploy]);
    expect(text()).toContain("No conflicts in checked providers; couldn't check 1 provider.");
    expect(snapshot).toHaveBeenCalledOnce();
  });

  it("keeps the previous inventory when a refresh fails", async () => {
    const { check, text, chips, snapshot } = setup(providers, new Error("offline"));
    await check();
    await check();
    // Toasted as well, since the inline warning isn't always visible.
    expect(toast.error).toHaveBeenLastCalledWith("Couldn't check conflicts: offline");
    const failed = text();
    expect(failed).toContain(
      "Couldn't refresh: offline — showing results from the previous check.",
    );
    expect(failed).toContain("1 of your commands hides a provider command or skill: /review");
    expect(chips()[0]).toBe(
      "A: conflicts with /review. Checked 3 commands in Alpha. From the previous check.",
    );
    expect(failed).toContain("Hides A's /review command");
    expect(snapshot).toHaveBeenCalledTimes(2);
  });

  it("hides the report and row warnings while the catalog is unavailable", async () => {
    const { check } = setup(providers);
    await check();
    const unavailable = textOf(
      renderSettings({
        status: "error",
        error: "offline",
        lastGood: { commands: [review, clear, deploy], problems: [] },
      }),
    );
    expect(unavailable).not.toContain("hides a provider command");
    expect(unavailable).not.toContain("Hides");
  });
});

describe("conflict report", () => {
  it("replaces stale conflicts when a recheck returns a provider error", async () => {
    const providers = { entries: [{ provider: "a", label: "A" }] };
    const snapshot = vi
      .fn()
      .mockResolvedValueOnce(providers)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(providers);
    const commands = vi
      .fn()
      .mockResolvedValueOnce({ commands: [{ name: "/review" }] })
      .mockResolvedValueOnce({ commands: [], error: "agent unavailable" });
    mockPaseo(snapshot, { a: commands });
    const catalog = { commands: [cmd("review", "Run it")], problems: [] };
    const render = () => renderSettings({ status: "ready", snapshot: catalog });

    await checkConflicts(render);
    chipIn(render(), "A: conflicts with /review. Checked 1 command.")!.props.onPress!();
    await checkConflicts(render);
    const staleNodes = render();
    const stale = textOf(staleNodes);
    const staleDetail = "A: conflicts with /review. Checked 1 command. From the previous check.";
    expect(stale).toContain("Couldn't refresh: offline — showing results from the previous check.");
    expect(stale).toContain("1 of your commands hides a provider command or skill: /review.");
    expect(chipIn(staleNodes, staleDetail)!.props["aria-expanded"]).toBe(true);
    expect(stale).toContain(staleDetail);
    expect(stale).toContain("Hides A's /review command");

    await checkConflicts(render);
    const currentNodes = render();
    const current = textOf(currentNodes);
    expect(current).toContain("Couldn't check any provider.");
    expect(chipIn(currentNodes, "A: couldn't check (agent unavailable).")).toBeDefined();
    expect(current).not.toContain("Couldn't refresh");
    expect(current).not.toContain("hides a provider command");
    expect(current).not.toContain("conflicts with /review");
    expect(current).not.toContain("Hides A's /review command");
  });

  it("renders provider chips with status icons, tones, borders, and accessible details", async () => {
    mockPaseo(
      async () => ({
        entries: [
          { provider: "claude", label: "Claude" },
          { provider: "opencode", label: "OpenCode" },
          { provider: "antigravity", label: "Antigravity" },
          { provider: "codex", label: "Codex" },
        ],
      }),
      {
        claude: { commands: [{ name: "/review" }, { name: "/audit" }] },
        opencode: { commands: [{ name: "init", kind: "skill" }] },
        codex: { error: "agent unavailable", commands: [] },
      },
      { claude: "demo-app", opencode: "demo-app", codex: "demo-app" },
    );
    const catalog = { commands: [cmd("review"), cmd("audit")], problems: [] };
    const render = () => renderSettings({ status: "ready", snapshot: catalog }, colors);
    await checkConflicts(render);

    const details = {
      claude: "Claude: conflicts with /review, /audit. Checked 2 commands in demo-app.",
      opencode: "OpenCode: no conflicts. Checked 1 skill in demo-app.",
      antigravity: "Antigravity: not checked (no open agent). Open an agent, then check again.",
      codex: "Codex: couldn't check in demo-app (agent unavailable).",
    };
    const nodes = render();
    const parts = Object.fromEntries(
      Object.entries(details).map(([id, detail]) => [id, chipParts(chipIn(nodes, detail)!)]),
    );
    for (const [id, detail] of Object.entries(details)) {
      expect(parts[id]).toMatchObject({
        title: detail,
        expanded: false,
        role: "button",
        providerIcon: { provider: id, size: 14, color: "fg" },
      });
      expect(parts[id]!.style).toMatchObject({ minHeight: 44 });
    }
    // The short name is the accessible name; the detail is only the tooltip and expanded text.
    expect(Object.values(parts).map(({ name }) => name)).toEqual([
      "Claude: 2 conflicts",
      "OpenCode: no conflicts",
      "Antigravity: not checked",
      "Codex: couldn't check",
    ]);
    expect(Object.values(parts).map(({ label }) => label)).toEqual([
      { text: "Claude", style: expect.objectContaining({ color: "fg" }) },
      { text: "OpenCode", style: expect.objectContaining({ color: "fg" }) },
      { text: "Antigravity", style: expect.objectContaining({ color: "muted" }) },
      { text: "Codex", style: expect.objectContaining({ color: "fg" }) },
    ]);
    expect(Object.values(parts).map(({ status }) => [status.name, status.color])).toEqual([
      ["TriangleAlert", "warn"],
      ["Check", "ok"],
      ["Minus", "muted"],
      ["CircleAlert", "warn"],
    ]);
    expect(Object.values(parts).map(({ style }) => style.borderColor)).toEqual([
      "warn",
      "border",
      "border",
      "warn",
    ]);
    expect(Object.values(parts).map(({ iconWrapper }) => iconWrapper.opacity)).toEqual([
      undefined,
      undefined,
      0.5,
      undefined,
    ]);
    expect(parts.claude!.count).toEqual({
      text: "2",
      style: expect.objectContaining({ color: "warn" }),
    });
    expect(Object.values(parts).filter(({ count }) => count)).toHaveLength(1);
    expect(textOf(nodes)).toContain("Checked in demo-app.");
    // Details stay out of the visible text until a chip is expanded.
    expect(textOf(nodes)).not.toContain(details.opencode);
  });

  it("expands, switches, and collapses chip details, keeping them across rechecks", async () => {
    let entries = [
      { provider: "a", label: "Alpha" },
      { provider: "b", label: "Beta" },
    ];
    const inventories: Record<string, Inventory> = {
      a: { commands: [{ name: "/review" }] },
      b: { commands: [] },
    };
    mockPaseo(async () => ({ entries }), inventories);
    const render = () => readySettings([cmd("review")], colors);
    const alpha = "Alpha: conflicts with /review. Checked 1 command.";
    const beta = "Beta: no conflicts. Found no commands or skills.";
    const expanded = (nodes: ReturnType<typeof render>, title: string) => {
      const chip = chipIn(nodes, title);
      return chip && chipParts(chip).expanded;
    };
    const state = (nodes = render()) => ({
      alpha: expanded(nodes, alpha),
      beta: expanded(nodes, beta),
    });

    await checkConflicts(render);
    expect(state()).toEqual({ alpha: false, beta: false });

    chipIn(render(), alpha)!.props.onPress!();
    let nodes = render();
    expect(state(nodes)).toEqual({ alpha: true, beta: false });
    expect(chipParts(chipIn(nodes, alpha)!).style.backgroundColor).toBe("s2");
    expect(chipParts(chipIn(nodes, beta)!).style.backgroundColor).toBe("transparent");
    expect(flat(textNode(nodes, alpha)!.props.style).color).toBe("warn");

    chipIn(render(), beta)!.props.onPress!();
    nodes = render();
    expect(state(nodes)).toEqual({ alpha: false, beta: true });
    expect(textNode(nodes, alpha)).toBeUndefined();
    expect(flat(textNode(nodes, beta)!.props.style).color).toBe("muted");

    chipIn(render(), beta)!.props.onPress!();
    expect(state()).toEqual({ alpha: false, beta: false });
    expect(textOf(render())).not.toContain(beta);

    // An updated provider stays expanded with its new detail.
    chipIn(render(), alpha)!.props.onPress!();
    inventories.a = { commands: [{ name: "/review" }, { name: "/init", kind: "skill" }] };
    await checkConflicts(render);
    const updated = "Alpha: conflicts with /review. Checked 2 commands and skills.";
    nodes = render();
    expect(chipParts(chipIn(nodes, updated)!).expanded).toBe(true);
    expect(textNode(nodes, updated)).toBeDefined();

    // A removed provider clears the selection, so it returns collapsed.
    entries = [{ provider: "b", label: "Beta" }];
    await checkConflicts(render);
    expect(textOf(render())).not.toContain("Alpha");
    entries = [
      { provider: "a", label: "Alpha" },
      { provider: "b", label: "Beta" },
    ];
    await checkConflicts(render);
    nodes = render();
    expect(chipParts(chipIn(nodes, updated)!).expanded).toBe(false);
    expect(textNode(nodes, updated)).toBeUndefined();
  });

  it("keeps check results and the expanded chip across an editor round-trip", async () => {
    mockPaseo(async () => ({ entries: [{ provider: "a", label: "A" }] }), {
      a: { commands: [{ name: "/review" }] },
    });
    let commands = [cmd("review"), cmd("deploy")];
    const render = () => readySettings(commands);
    await checkConflicts(render);
    chipIn(render(), "A: conflicts with /review. Checked 1 command.")!.props.onPress!();
    expect(textOf(render())).toContain("Hides A's /review command");

    controlIn(render(), "Edit /review").onPress!();
    const editor = render().find(({ type }) => type === "CommandEditor")!;
    expect(textOf(render())).not.toContain("hides a provider command");
    // The editor renames /review.
    commands = [cmd("review-2"), cmd("deploy")];
    editor.props.onClose!();

    const nodes = render();
    const text = textOf(nodes);
    expect(text).toContain("✓");
    expect(text).toContain("No conflicts.");
    expect(text).not.toContain("Hides A's /review command");
    const detail = "A: no conflicts. Checked 1 command.";
    expect(chipParts(chipIn(nodes, detail)!).expanded).toBe(true);
    expect(text).toContain(detail);
  });

  it("dismissing clears the report, row notes, and expanded chip", async () => {
    mockPaseo(
      async () => ({ entries: [{ provider: "a", label: "A" }] }),
      { a: { commands: [{ name: "/review" }] } },
      { a: "Alpha" },
    );
    const render = () => readySettings([cmd("review"), cmd("deploy")]);
    const headline = "1 of your commands hides a provider command or skill: /review.";
    const detail = "A: conflicts with /review. Checked 1 command in Alpha.";

    await checkConflicts(render);
    chipIn(render(), detail)!.props.onPress!();
    let nodes = render();
    expect(textOf(nodes)).toContain("Hides A's /review command");
    // Headline, then the project note, then the chips.
    const textIndex = (text: string) =>
      nodes.findIndex((node) => node.type === "Text" && ownText(node).startsWith(text));
    const order = [
      textIndex(headline),
      textIndex("Checked in Alpha."),
      nodes.indexOf(chipIn(nodes, detail)!),
    ];
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));

    controlIn(render(), "Dismiss conflict results").onPress!();
    nodes = render();
    const text = textOf(nodes);
    expect(text).not.toContain(headline);
    expect(text).not.toContain("Hides A's /review command");
    expect(nodes.some(isChip)).toBe(false);
    expect(busyContainer(nodes)).toBeUndefined();

    await checkConflicts(render);
    nodes = render();
    expect(textOf(nodes)).toContain(headline);
    expect(chipParts(chipIn(nodes, detail)!).expanded).toBe(false);
  });

  it.each([
    { host: "online", status: "online", target: "Check conflicts" },
    { host: "offline", status: "connecting", target: "Search commands" },
  ])("moves web focus to $target after dismissing while $host", async ({ status, target }) => {
    mockPaseo(async () => ({ entries: [{ provider: "a", label: "A" }] }), { a: { commands: [] } });
    const render = () => readySettings([cmd("review")]);
    await checkConflicts(render);
    hosts.value = [{ serverId: "host", label: "Laptop", status }];
    const nodes = render();
    const focus = Object.fromEntries(
      ["Check conflicts", "Search commands"].map((label) => {
        const spy = vi.fn();
        (controlIn(nodes, label).ref as unknown as { current: unknown }).current = { focus: spy };
        return [label, spy];
      }),
    );
    // A natively disabled web button can't take focus.
    expect(controlIn(nodes, "Check conflicts").disabled).toBe(status !== "online");
    controlIn(nodes, "Dismiss conflict results").onPress!();
    expect(textOf(render())).not.toContain("No conflicts.");
    expect(focus[target]).toHaveBeenCalledOnce();
    expect(Object.values(focus).flatMap((spy) => spy.mock.calls)).toHaveLength(1);
    expect(announce).not.toHaveBeenCalledWith("Conflict results dismissed");
  });

  it("dims the report and marks it busy while rechecking, keeping chips interactive", async () => {
    const snapshot = vi
      .fn<() => Promise<{ entries: ProviderEntry[] }>>()
      .mockResolvedValue({ entries: [{ provider: "a", label: "A" }] });
    mockPaseo(snapshot, { a: { commands: [] } });
    const render = () => readySettings([cmd("review")], colors);
    await checkConflicts(render);
    const idleNodes = render();
    const idle = busyContainer(idleNodes)!;
    expect(idle.props["aria-busy"]).toBe(false);
    expect(flat(idle.props.style).opacity).toBeUndefined();
    expect(flat(idle.props.style)).toMatchObject({
      backgroundColor: "s1",
      borderWidth: 1,
      padding: 12,
    });
    const staleDismiss = controlIn(idleNodes, "Dismiss conflict results");
    expect(staleDismiss.disabled).toBe(false);

    const pending = deferred<{ entries: ProviderEntry[] }>();
    snapshot.mockReturnValueOnce(pending.promise);
    const rechecking = checkConflicts(render);
    const busy = render();
    expect(busyContainer(busy)!.props["aria-busy"]).toBe(true);
    expect(flat(busyContainer(busy)!.props.style).opacity).toBe(0.6);
    expect(controlIn(busy, "Checking…").disabled).toBe(true);
    expect(controlIn(busy, "Dismiss conflict results").disabled).toBe(true);
    // A handler from before the recheck started can't dismiss the result it would bring back.
    staleDismiss.onPress!();
    expect(textOf(render())).toContain("No conflicts.");

    const detail = "A: no conflicts. Found no commands or skills.";
    chipIn(busy, detail)!.props.onPress!();
    expect(chipParts(chipIn(render(), detail)!).expanded).toBe(true);

    pending.resolve({ entries: [{ provider: "a", label: "A" }] });
    await rechecking;
    expect(busyContainer(render())!.props["aria-busy"]).toBe(false);
    expect(chipParts(chipIn(render(), detail)!).expanded).toBe(true);
  });

  it.each([
    { layout: "compact", compact: true, padding: 8 },
    { layout: "wide", compact: false, padding: 12 },
  ])(
    // A headline taller than the button centers it lower, so 4px is the top inset's minimum.
    "keeps the dismiss button at least 4px inside the report's border on $layout layouts",
    async ({ compact, padding }) => {
      mockPaseo(async () => ({ entries: [{ provider: "a", label: "A" }] }), {
        a: { commands: [] },
      });
      const ready: CommandStoreState = {
        status: "ready",
        snapshot: { commands: [cmd("review")], problems: [] },
      };
      const render = () => renderSettings(ready, colors, compact);
      await checkConflicts(render);
      const panel = busyContainer(render())!;
      expect(flat(panel.props.style)).toMatchObject({ padding });
      // The panel's row that holds the dismiss button carries the negative margins.
      const header = Children.toArray(renderChildren(panel.props.children))
        .filter(isValidElement<UiProps>)
        .find((row) =>
          elements(row).some(
            ({ props }) => props.accessibilityLabel === "Dismiss conflict results",
          ),
        )!;
      const { marginTop, marginRight } = flat(header.props.style);
      expect(padding + Number(marginTop)).toBe(4);
      expect(padding + Number(marginRight)).toBe(4);
    },
  );

  it("renders the zero-provider headline in the stacked heading style", async () => {
    mockPaseo(async () => ({ entries: [] }), {});
    const render = () => readySettings([cmd("review")], colors);
    await checkConflicts(render);
    const headline = textNode(render(), "No enabled providers.")!;
    expect(flat(headline.props.style)).toMatchObject({
      color: "muted",
      fontSize: 14,
      fontWeight: "600",
    });
  });

  it("gives chips their detail as a native hint, and none on web where the tooltip describes them", async () => {
    mockPaseo(async () => ({ entries: [{ provider: "a", label: "A" }] }), {
      a: { commands: [{ name: "/review" }] },
    });
    const render = () => readySettings([cmd("review")]);
    const detail = "A: conflicts with /review. Checked 1 command.";
    await checkConflicts(render);
    expect(chipIn(render(), detail)!.props.accessibilityHint).toBeUndefined();

    platform.OS = "android";
    expect(chipIn(render(), detail)!.props.accessibilityHint).toBe(detail);
  });
});

describe("check announcements", () => {
  it("announces check results on web through a polite status region", async () => {
    vi.useFakeTimers();
    const snapshot = vi
      .fn()
      .mockRejectedValueOnce(new Error("not ready"))
      .mockResolvedValueOnce({ entries: [{ provider: "a", label: "A" }] })
      .mockResolvedValueOnce({ entries: [{ provider: "a", label: "A" }] })
      .mockResolvedValueOnce({ entries: [{ provider: "a", label: "A" }] })
      .mockRejectedValueOnce(new Error("offline"));
    mockPaseo(snapshot, { a: { commands: [{ name: "/review" }] } });
    const render = () => readySettings([cmd("review")]);
    const status = () => {
      const region = statusRegion(render())!;
      return { text: ownText(region), live: region.props["aria-live"], type: region.type };
    };

    expect(status()).toEqual({ text: "", live: "polite", type: "Text" });
    expect(flat(statusRegion(render())!.props.style)).toMatchObject({ position: "absolute" });

    // A first failure is only toasted: Paseo's toast is an alert, so announcing it would repeat it.
    await checkConflicts(render);
    vi.advanceTimersByTime(100);
    expect(status().text).toBe("");
    expect(toast.error).toHaveBeenCalledExactlyOnceWith("Couldn't check conflicts: not ready");

    const headline = "1 of your commands hides a provider command or skill: /review.";
    await checkConflicts(render);
    expect(status().text).toBe("");
    vi.advanceTimersByTime(99);
    expect(status().text).toBe("");
    vi.advanceTimersByTime(1);
    expect(status().text).toBe(headline);

    // An identical result is announced again.
    await checkConflicts(render);
    expect(status().text).toBe("");
    vi.advanceTimersByTime(100);
    expect(status().text).toBe(headline);

    // Dismissing clears the status and drops the announced check ref, and the next check is announced again.
    expect(refs.some((ref) => Array.isArray(ref.current))).toBe(true);
    controlIn(render(), "Dismiss conflict results").onPress!();
    expect(refs.some((ref) => Array.isArray(ref.current))).toBe(false);
    expect(status().text).toBe("");
    await checkConflicts(render);
    expect(status().text).toBe("");
    vi.advanceTimersByTime(100);
    expect(status().text).toBe(headline);

    // A failed refresh clears the status (its toast is the announcement).
    await checkConflicts(render);
    expect(status().text).toBe("");
    vi.advanceTimersByTime(100);
    expect(status().text).toBe("");
    expect(toast.error).toHaveBeenLastCalledWith("Couldn't check conflicts: offline");
    expect(announce).not.toHaveBeenCalled();
  });

  it("announces check results through AccessibilityInfo on native", async () => {
    platform.OS = "ios";
    const snapshot = vi
      .fn()
      .mockRejectedValueOnce(new Error("not ready"))
      .mockResolvedValueOnce({ entries: [{ provider: "a", label: "A" }] })
      .mockRejectedValueOnce(new Error("offline"));
    mockPaseo(snapshot, { a: { commands: [] } });
    const render = () => readySettings([cmd("review")]);
    expect(statusRegion(render())).toBeUndefined();

    await checkConflicts(render);
    await checkConflicts(render);
    render();
    await checkConflicts(render);
    render();
    expect(announce.mock.calls).toEqual([
      ["Couldn't check conflicts: not ready"],
      ["No conflicts."],
      ["Couldn't check conflicts: offline"],
    ]);

    // Dismissing has no focus target on native, so it's confirmed aloud.
    controlIn(render(), "Dismiss conflict results").onPress!();
    expect(textOf(render())).not.toContain("No conflicts.");
    expect(announce).toHaveBeenLastCalledWith("Conflict results dismissed");
    expect(toast.error.mock.calls).toEqual([
      ["Couldn't check conflicts: not ready"],
      ["Couldn't check conflicts: offline"],
    ]);
  });

  it("announces the catalog the report renders when commands change during a check", async () => {
    platform.OS = "ios";
    const pending = deferred<{ entries: ProviderEntry[] }>();
    mockPaseo(() => pending.promise, { a: { commands: [{ name: "/review" }] } });
    let state: CommandStoreState = {
      status: "ready",
      snapshot: { commands: [cmd("deploy")], problems: [] },
    };
    const render = () => renderSettings(state);
    const checking = checkConflicts(render);

    state = { status: "ready", snapshot: { commands: [cmd("review")], problems: [] } };
    pending.resolve({ entries: [{ provider: "a", label: "A" }] });
    await checking;
    const headline = "1 of your commands hides a provider command or skill: /review.";
    expect(textOf(render())).toContain(headline);
    expect(announce.mock.calls).toEqual([[headline]]);
  });

  it("announces a check that settles while the catalog is unavailable once it recovers", async () => {
    platform.OS = "ios";
    const pending = deferred<{ entries: ProviderEntry[] }>();
    mockPaseo(() => pending.promise, { a: { commands: [] } });
    const snapshot = { commands: [cmd("review")], problems: [] };
    let state: CommandStoreState = { status: "ready", snapshot };
    const render = () => renderSettings(state);
    const checking = checkConflicts(render);

    state = { status: "error", error: "offline", lastGood: snapshot };
    pending.resolve({ entries: [{ provider: "a", label: "A" }] });
    await checking;
    render();
    expect(announce).not.toHaveBeenCalled();

    state = { status: "ready", snapshot };
    render();
    render();
    expect(announce.mock.calls).toEqual([["No conflicts."]]);
  });

  it("announces a check that settles while the editor is open once it closes, then not again", async () => {
    vi.useFakeTimers();
    const pending = deferred<{ entries: ProviderEntry[] }>();
    mockPaseo(() => pending.promise, { a: { commands: [{ name: "/review" }] } });
    let commands = [cmd("review"), cmd("deploy")];
    const render = () => readySettings(commands);
    const status = () => statusText(render);
    const checking = checkConflicts(render);
    controlIn(render(), "Edit /review").onPress!();
    const editor = render().find(({ type }) => type === "CommandEditor")!;
    pending.resolve({ entries: [{ provider: "a", label: "A" }] });
    await checking;
    vi.advanceTimersByTime(100);
    expect(status()).toBe("");

    editor.props.onClose!();
    const headline = "1 of your commands hides a provider command or skill: /review.";
    const nodes = render();
    expect(ownText(statusRegion(nodes)!)).toBe("");
    expect(textOf(nodes)).toContain(headline);
    expect(textOf(nodes)).toContain("Hides A's /review command");
    expect(controlIn(nodes, "Check conflicts").disabled).toBe(false);
    vi.advanceTimersByTime(100);
    expect(status()).toBe(headline);

    // Cleared while the editor is open, and stays empty when it closes, so it isn't announced again.
    controlIn(render(), "Edit /deploy").onPress!();
    expect(status()).toBe("");
    render().find(({ type }) => type === "CommandEditor")!.props.onClose!();
    render();
    vi.advanceTimersByTime(100);
    expect(status()).toBe("");
    expect(textOf(render())).toContain(headline);

    // A catalog change that alters the headline clears the status without announcing.
    commands = [cmd("review-2"), cmd("deploy")];
    expect(textOf(render())).toContain("No conflicts.");
    vi.advanceTimersByTime(100);
    expect(status()).toBe("");
  });

  it("announces a check that settles while the Delete dialog is open once its exit has finished", async () => {
    vi.useFakeTimers();
    const pending = deferred<{ entries: ProviderEntry[] }>();
    mockPaseo(() => pending.promise, { a: { commands: [{ name: "/review" }] } });
    const render = () => readySettings([cmd("review")]);
    const status = () => statusText(render);
    const checking = checkConflicts(render);
    openMenu(render(), "/review");
    controlIn(render(), "Delete /review").onPress!();
    pending.resolve({ entries: [{ provider: "a", label: "A" }] });
    await checking;
    vi.advanceTimersByTime(100);
    expect(status()).toBe("");

    // Paseo keeps the closing dialog (aria-modal) mounted for 160 ms, so nothing is published then.
    controlIn(render(), "Cancel").onPress!();
    expect(status()).toBe("");
    vi.advanceTimersByTime(200);
    expect(status()).toBe("");
    vi.advanceTimersByTime(50);
    expect(status()).toBe("");
    vi.advanceTimersByTime(99);
    expect(status()).toBe("");
    vi.advanceTimersByTime(1);
    const headline = "1 of your commands hides a provider command or skill: /review.";
    expect(status()).toBe(headline);

    // Reopening and closing the dialog doesn't announce it again.
    openMenu(render(), "/review");
    controlIn(render(), "Delete /review").onPress!();
    expect(status()).toBe("");
    controlIn(render(), "Cancel").onPress!();
    render();
    vi.advanceTimersByTime(250);
    render();
    vi.advanceTimersByTime(100);
    expect(status()).toBe("");
  });

  it("restarts the exit wait when the Delete dialog reopens before it finishes", async () => {
    vi.useFakeTimers();
    const pending = deferred<{ entries: ProviderEntry[] }>();
    mockPaseo(() => pending.promise, { a: { commands: [] } });
    const render = () => readySettings([cmd("review")]);
    const status = () => statusText(render);
    const checking = checkConflicts(render);
    openMenu(render(), "/review");
    controlIn(render(), "Delete /review").onPress!();
    pending.resolve({ entries: [{ provider: "a", label: "A" }] });
    await checking;

    controlIn(render(), "Cancel").onPress!();
    render();
    vi.advanceTimersByTime(200);
    // Reopen and close again before the first 250 ms wait ends; it must not settle early.
    openMenu(render(), "/review");
    controlIn(render(), "Delete /review").onPress!();
    render();
    vi.advanceTimersByTime(40);
    controlIn(render(), "Cancel").onPress!();
    render();
    vi.advanceTimersByTime(10);
    expect(status()).toBe("");
    vi.advanceTimersByTime(100);
    expect(status()).toBe("");
    vi.advanceTimersByTime(139);
    expect(status()).toBe("");
    vi.advanceTimersByTime(1);
    expect(status()).toBe("");
    vi.advanceTimersByTime(100);
    expect(status()).toBe("No conflicts.");
  });

  it("defers the native announcement until the Delete dialog closes", async () => {
    platform.OS = "ios";
    const pending = deferred<{ entries: ProviderEntry[] }>();
    mockPaseo(() => pending.promise, { a: { commands: [] } });
    const render = () => readySettings([cmd("review")]);
    const checking = checkConflicts(render);
    openMenu(render(), "/review");
    controlIn(render(), "Delete /review").onPress!();
    pending.resolve({ entries: [{ provider: "a", label: "A" }] });
    await checking;
    render();
    expect(announce).not.toHaveBeenCalled();

    controlIn(render(), "Cancel").onPress!();
    render();
    render();
    // The action bar closed with the dialog, so cancelling is confirmed aloud first.
    expect(announce.mock.calls).toEqual([["Delete cancelled"], ["No conflicts."]]);
  });

  it("doesn't announce a check again when the catalog recovers to the same report", async () => {
    vi.useFakeTimers();
    mockPaseo(async () => ({ entries: [{ provider: "a", label: "A" }] }), {
      a: { commands: [{ name: "/review" }] },
    });
    const snapshot = { commands: [cmd("review")], problems: [] };
    let state: CommandStoreState = { status: "ready", snapshot };
    const render = () => renderSettings(state);
    const status = () => statusText(render);
    await checkConflicts(render);
    expect(status()).toBe("");
    vi.advanceTimersByTime(100);
    const headline = "1 of your commands hides a provider command or skill: /review.";
    expect(status()).toBe(headline);

    state = { status: "error", error: "offline", lastGood: snapshot };
    expect(status()).toBe("");
    state = { status: "ready", snapshot };
    expect(status()).toBe("");
    vi.advanceTimersByTime(100);
    expect(status()).toBe("");
  });

  it.each([
    { label: "succeeds", os: "ios", fail: false },
    { label: "fails", os: "ios", fail: true },
    { label: "succeeds on web", os: "web", fail: false },
  ])("stays silent when a check $label after Settings unmounts", async ({ os, fail }) => {
    vi.useFakeTimers();
    platform.OS = os;
    const gate = deferred<void>();
    mockPaseo(async () => {
      await gate.promise;
      if (fail) throw new Error("offline");
      return { entries: [] };
    }, {});
    const render = () => readySettings([cmd("review")]);
    const checking = checkConflicts(render);

    unmount();
    gate.resolve();
    await checking;
    vi.advanceTimersByTime(100);
    expect(announce).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("check failures", () => {
  it("toasts a failed refresh while the editor is open or the catalog is unavailable", async () => {
    const snapshot = vi
      .fn<() => Promise<{ entries: ProviderEntry[] }>>()
      .mockResolvedValueOnce({ entries: [{ provider: "a", label: "A" }] });
    mockPaseo(snapshot, { a: { commands: [{ name: "/review" }] } });
    const catalog = { commands: [cmd("review")], problems: [] };
    let state: CommandStoreState = { status: "ready", snapshot: catalog };
    const render = () => renderSettings(state);
    await checkConflicts(render);

    const editorOpen = deferred<{ entries: ProviderEntry[] }>();
    snapshot.mockReturnValueOnce(editorOpen.promise);
    const checking = checkConflicts(render);
    controlIn(render(), "Edit /review").onPress!();
    editorOpen.reject(new Error("offline"));
    await checking;
    expect(toast.error).toHaveBeenCalledExactlyOnceWith("Couldn't check conflicts: offline");
    render().find(({ type }) => type === "CommandEditor")!.props.onClose!();
    expect(textOf(render())).toContain(
      "Couldn't refresh: offline — showing results from the previous check.",
    );

    const unavailable = deferred<{ entries: ProviderEntry[] }>();
    snapshot.mockReturnValueOnce(unavailable.promise);
    const rechecking = checkConflicts(render);
    state = { status: "error", error: "unreadable", lastGood: catalog };
    unavailable.reject(new Error("timeout"));
    await rechecking;
    expect(textOf(render())).not.toContain("Couldn't refresh");
    expect(toast.error).toHaveBeenLastCalledWith("Couldn't check conflicts: timeout");
  });

  it("drops a trailing period from a failed refresh reason, but not an ellipsis", async () => {
    const snapshot = vi
      .fn<() => Promise<{ entries: ProviderEntry[] }>>()
      .mockResolvedValueOnce({ entries: [{ provider: "a", label: "A" }] })
      .mockRejectedValueOnce(new Error("Connection lost."))
      .mockRejectedValueOnce(new Error("Still waiting..."));
    mockPaseo(snapshot, { a: { commands: [{ name: "/review" }] } });
    const catalog = { commands: [cmd("review")], problems: [] };
    const render = () => renderSettings({ status: "ready", snapshot: catalog });

    await checkConflicts(render);
    await checkConflicts(render);
    expect(toast.error).toHaveBeenLastCalledWith("Couldn't check conflicts: Connection lost");
    expect(textOf(render())).toContain(
      "Couldn't refresh: Connection lost — showing results from the previous check.",
    );

    await checkConflicts(render);
    expect(toast.error).toHaveBeenLastCalledWith("Couldn't check conflicts: Still waiting...");
  });
});

describe("load state and problems", () => {
  it("keeps problem rows visible and offers Delete only when marked deletable", () => {
    const snapshot = SnapshotSchema.parse({
      commands: [],
      problems: [
        {
          name: ".notes",
          fileName: ".notes.md",
          revision: "r",
          error: "Name not usable",
          deletable: false,
        },
        {
          name: "team",
          fileName: "team.md",
          revision: "r",
          error: "Is a folder",
          deletable: false,
        },
        {
          name: "linked",
          fileName: "linked.md",
          revision: "r",
          error: "Is a folder",
          deletable: true,
        },
        {
          name: "dangling",
          fileName: "dangling.md",
          revision: "r",
          error: "Target is missing",
          deletable: true,
        },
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
        expect(
          nodes.some(({ props }) => props.accessibilityLabel === `Delete ${problem.fileName}`),
        ).toBe(problem.deletable === true);
      }
    }
  });

  it("matches problem filenames with runs of whitespace", () => {
    const snapshot = SnapshotSchema.parse({
      commands: [],
      problems: [
        {
          name: "team  review",
          fileName: "team  review.md",
          revision: "r",
          error: "Name not usable",
        },
      ],
    });
    const render = () => renderSettings({ status: "ready", snapshot });
    const search = controlIn(render(), "Search commands");
    for (const query of ["team  review", "team review", " TEAM\treview ", "team review.md"]) {
      search.onChangeText!(query);
      expect(textOf(render())).toContain("team  review.md");
    }
  });

  const staleCatalog = {
    commands: [cmd("review", "Run it")],
    problems: [
      {
        name: "broken",
        fileName: "broken.md",
        revision: "r",
        error: "Empty template",
        deletable: true,
      },
    ],
  };
  it.each([
    {
      case: "reconnecting",
      state: { status: "reconnecting", lastGood: staleCatalog },
      message: "Reconnecting… Showing the last list; slash commands won't run until it's back.",
      color: "muted",
      absent: ["Couldn't load", "Last error:", "until the folder can be read"],
    },
    {
      case: "error",
      state: { status: "error", error: "unavailable", lastGood: staleCatalog },
      message: "Reconnecting… Showing the last list; slash commands won't run until it's back.",
      detail: "Last error: unavailable",
      color: "warn",
      absent: ["Couldn't load", "until the folder can be read"],
    },
    {
      case: "unreadable",
      state: { status: "unreadable", error: "permission denied", lastGood: staleCatalog },
      message:
        "Couldn't read the commands folder: permission denied. Showing the last list; slash commands won't run until the folder can be read.",
      color: "danger",
      absent: ["Last error:"],
    },
    {
      case: "unreadable without a last scan",
      state: {
        status: "unreadable",
        error: "the folder or one of its parents is a file",
        lastGood: null,
      },
      message: "Couldn't read the commands folder: the folder or one of its parents is a file.",
      color: "danger",
      absent: ["Last error:", "No commands yet.", "Showing the last list"],
    },
  ] as const)(
    "shows the load notice and the last successful list, with row actions disabled, when $case",
    ({ state, message, color, absent, ...row }) => {
      const detail = "detail" in row ? row.detail : undefined;
      // More actions stays enabled from the last list, for Copy template.
      if (state.lastGood) openMenu(renderSettings(state), "/review");
      const stale = renderSettings(state, {
        foregroundMuted: "muted",
        statusWarning: "warn",
        statusDanger: "danger",
      });
      const line = (text: string) =>
        stale.find((node) => node.type === "Text" && ownText(node) === text);
      expect(flat(line(message)?.props.style).color).toBe(color);
      if (detail) expect(flat(line(detail)?.props.style).color).toBe("muted");
      for (const text of absent) expect(textOf(stale)).not.toContain(text);

      const shown = state.lastGood ? ["/review", "broken.md"] : [];
      for (const text of shown) expect(textOf(stale)).toContain(text);
      const labels = state.lastGood
        ? ["Edit /review", "Duplicate /review", "Delete /review", "Delete broken.md"]
        : [];
      const actions = (nodes: typeof stale) =>
        labels.map((label) => {
          const props = controlIn(nodes, label);
          return { disabled: props.disabled, stateDisabled: props.accessibilityState?.disabled };
        });
      expect(actions(stale)).toEqual(labels.map(() => ({ disabled: true, stateDisabled: true })));
      if (state.lastGood) {
        expect(controlIn(stale, "More actions for /review").disabled).toBe(false);
        expect(controlIn(stale, "Copy template of /review").disabled).toBeFalsy();
      }
      expect(actions(renderSettings({ status: "ready", snapshot: staleCatalog }))).toEqual(
        labels.map(() => ({ disabled: false, stateDisabled: false })),
      );
    },
  );

  it("renders only the Commands section, after the catalog loads", () => {
    const loadingNodes = renderSettings({ status: "loading" });
    expect(loadingNodes.some(({ type }) => type === "Loading")).toBe(true);
    expect(loadingNodes.some(({ type }) => type === "SettingsSection")).toBe(false);

    const readyNodes = readySettings([]);
    const sections = readyNodes
      .filter(({ type }) => type === "SettingsSection")
      .map(({ props }) => props.title);
    expect(sections).toEqual(["Commands"]);
  });
});

describe("host connection", () => {
  const catalog = {
    commands: [cmd("review", "Run it")],
    problems: [
      { name: "broken", fileName: "broken.md", revision: "r", error: "Empty", deletable: true },
    ],
  };
  const NOTICE =
    "Not connected to Laptop. Changes can't be saved and typed slash commands can't run until it reconnects.";
  const WRITE_CONTROLS = [
    "Edit /review",
    "Duplicate /review",
    "Delete /review",
    "Delete broken.md",
    "Check conflicts",
  ];
  const HOST_CONTROLS = ["New command", "Add example commands"];
  const disabledOf = (nodes: Nodes, labels: string[]) =>
    Object.fromEntries(labels.map((label) => [label, controlIn(nodes, label).disabled ?? false]));
  const offline = { serverId: "host", label: "Laptop", status: "connecting" };

  it("blocks changes while this host is connecting, even with a ready list, and recovers", async () => {
    const providers = vi.fn(async () => ({ entries: [] }));
    mockPaseo(providers, {});
    const render = () => renderSettings({ status: "ready", snapshot: catalog }, colors);
    // Another host being offline doesn't matter.
    hosts.value = [{ ...offline, serverId: "other" }];
    openMenu(render(), "/review");
    controlIn(render(), "Delete /review").onPress!();
    const online = render();
    expect(textOf(online)).not.toContain("Not connected");
    expect(controlIn(online, "Delete").disabled).toBe(false);

    hosts.value = [{ ...offline, serverId: "other", status: "online" }, offline];
    openMenu(render(), "/review");
    const nodes = render();
    expect(controlIn(nodes, "More actions for /review").disabled).toBe(false);
    expect(flat(textNode(nodes, NOTICE)?.props.style).color).toBe("muted");
    expect(disabledOf(nodes, [...WRITE_CONTROLS, ...HOST_CONTROLS])).toEqual(
      Object.fromEntries([...WRITE_CONTROLS, ...HOST_CONTROLS].map((label) => [label, true])),
    );
    // The open dialog covers the notice, so it explains itself; its confirmation is blocked.
    expect(modal.lastProps?.open).toBe(true);
    const dialog = elements(modal.lastProps?.children);
    expect(textOf(dialog)).toContain("Not connected to Laptop. Try again once it reconnects.");
    expect(controlIn(dialog, "Delete").disabled).toBe(true);
    expect(controlIn(dialog, "Cancel").disabled).toBe(false);
    await controlIn(dialog, "Delete").onPress!();
    expect(remove).not.toHaveBeenCalled();
    // Handlers check too, in case an event reaches them before the controls update.
    for (const label of ["Check conflicts", "Add example commands"]) {
      await controlIn(nodes, label).onPress!();
    }
    expect(providers).not.toHaveBeenCalled();
    expect(addExampleCommands).not.toHaveBeenCalled();
    for (const label of ["New command", "Edit /review", "Duplicate /review"]) {
      controlIn(nodes, label).onPress!();
    }
    expect(render().some(({ type }) => type === "CommandEditor")).toBe(false);
    // Rows stay searchable.
    controlIn(nodes, "Search commands").onChangeText!("broken");
    expect(textOf(render())).not.toContain("/review");
    expect(textOf(render())).toContain("broken.md");

    hosts.value = [{ ...offline, status: "online" }];
    const recovered = render();
    expect(textOf(recovered)).not.toContain("Not connected");
    expect(controlIn(elements(modal.lastProps?.children), "Delete").disabled).toBe(false);
    controlIn(recovered, "Search commands").onChangeText!("");
    expect(disabledOf(render(), [...WRITE_CONTROLS, ...HOST_CONTROLS])).toEqual(
      Object.fromEntries([...WRITE_CONTROLS, ...HOST_CONTROLS].map((label) => [label, false])),
    );
  });

  it("keeps New command and Add example commands for an online host whose folder can't be read", () => {
    hosts.value = [{ ...offline, status: "online" }];
    openMenu(
      renderSettings({ status: "unreadable", error: "denied", lastGood: catalog }),
      "/review",
    );
    const nodes = renderSettings({ status: "unreadable", error: "denied", lastGood: catalog });
    expect(disabledOf(nodes, HOST_CONTROLS)).toEqual({
      "New command": false,
      "Add example commands": false,
    });
    expect(disabledOf(nodes, WRITE_CONTROLS)).toEqual(
      Object.fromEntries(WRITE_CONTROLS.map((label) => [label, true])),
    );
    // A new file doesn't need the list (the server rejects collisions), so it can be saved.
    controlIn(nodes, "New command").onPress!();
    const editor = renderSettings({
      status: "unreadable",
      error: "denied",
      lastGood: catalog,
    }).find(({ type }) => type === "CommandEditor")!;
    expect(editor.props).toMatchObject({ snapshot: null, canWrite: true });
  });

  it("blocks saving an edit, but not a duplicate, once the list stops being ready", () => {
    hosts.value = [{ ...offline, status: "online" }];
    const unreadable: CommandStoreState = {
      status: "unreadable",
      error: "denied",
      lastGood: catalog,
    };
    const editorIn = (nodes: Nodes) => nodes.find(({ type }) => type === "CommandEditor")!;
    controlIn(renderSettings({ status: "ready", snapshot: catalog }), "Edit /review").onPress!();
    expect(editorIn(renderSettings(unreadable)).props.canWrite).toBe(false);
    editorIn(renderSettings(unreadable)).props.onClose!();

    openMenu(renderSettings({ status: "ready", snapshot: catalog }), "/review");
    controlIn(renderSettings({ status: "ready", snapshot: catalog }), "Duplicate /review")
      .onPress!();
    expect(editorIn(renderSettings(unreadable)).props.canWrite).toBe(true);
    hosts.value = [offline];
    expect(editorIn(renderSettings(unreadable)).props.canWrite).toBe(false);
  });

  it("treats a host missing from useHosts as online", () => {
    hosts.value = [{ ...offline, serverId: "other" }];
    openMenu(renderSettings({ status: "ready", snapshot: catalog }), "/review");
    const nodes = renderSettings({ status: "ready", snapshot: catalog });
    expect(textOf(nodes)).not.toContain("Not connected");
    expect(disabledOf(nodes, [...WRITE_CONTROLS, ...HOST_CONTROLS])).toEqual(
      Object.fromEntries([...WRITE_CONTROLS, ...HOST_CONTROLS].map((label) => [label, false])),
    );
  });

  it("shows the offline notice instead of the initial spinner", () => {
    hosts.value = [offline];
    const nodes = renderSettings({ status: "loading" });
    expect(nodes.some(({ type }) => type === "Loading")).toBe(false);
    expect(textOf(nodes)).toContain(NOTICE);
  });

  // The page's second status region; the first announces conflict checks.
  const connectionRegion = (nodes: Nodes) =>
    ownText(nodes.filter(({ props }) => props.role === "status")[1]!);
  const dialogRegion = () =>
    ownText(elements(modal.lastProps?.children).find(({ props }) => props.role === "status")!);
  const online = { ...offline, status: "online" };

  it("announces connection changes on web, in the Delete dialog while it's open", () => {
    vi.useFakeTimers();
    const render = () => renderSettings({ status: "ready", snapshot: catalog });
    hosts.value = [online];
    render();
    vi.advanceTimersByTime(100);
    expect(connectionRegion(render())).toBe("");

    hosts.value = [offline];
    render();
    vi.advanceTimersByTime(99);
    expect(connectionRegion(render())).toBe("");
    vi.advanceTimersByTime(1);
    expect(connectionRegion(render())).toBe(NOTICE);

    hosts.value = [online];
    expect(connectionRegion(render())).toBe("");
    vi.advanceTimersByTime(100);
    expect(connectionRegion(render())).toBe("Reconnected to Laptop.");
    expect(announce).not.toHaveBeenCalled();

    // The dialog hides the page from web screen readers, so it announces instead, starting empty.
    openMenu(render(), "/review");
    controlIn(render(), "Delete /review").onPress!();
    render();
    expect(dialogRegion()).toBe("");
    hosts.value = [offline];
    render();
    vi.advanceTimersByTime(100);
    expect(connectionRegion(render())).toBe("");
    expect(dialogRegion()).toBe(NOTICE);
    // Closing it doesn't repeat the message on the page.
    modal.lastProps!.onOpenChange!(false);
    render();
    expect(connectionRegion(render())).toBe("");
  });

  it("announces connection changes on native, but not the first connection", () => {
    platform.OS = "ios";
    const render = () => renderSettings({ status: "ready", snapshot: catalog });
    // Opened while the host is still connecting: coming online isn't a reconnect.
    hosts.value = [offline];
    render();
    hosts.value = [online];
    render();
    expect(announce).not.toHaveBeenCalled();
    hosts.value = [offline];
    render();
    expect(announce).toHaveBeenLastCalledWith(NOTICE);
    hosts.value = [online];
    render();
    expect(announce).toHaveBeenLastCalledWith("Reconnected to Laptop.");
    expect(announce).toHaveBeenCalledTimes(2);
  });

  it.each(["offline", "error"])("announces recovery when opened while the host is %s", (status) => {
    platform.OS = "ios";
    const render = () => renderSettings({ status: "ready", snapshot: catalog });
    hosts.value = [{ ...offline, status }];
    render();
    expect(announce).not.toHaveBeenCalled();
    hosts.value = [online];
    render();
    expect(announce).toHaveBeenCalledExactlyOnceWith("Reconnected to Laptop.");
  });

  it("explains a blocked Delete in its dialog when the list stops being ready", () => {
    hosts.value = [online];
    openMenu(renderSettings({ status: "ready", snapshot: catalog }), "/review");
    controlIn(renderSettings({ status: "ready", snapshot: catalog }), "Delete /review").onPress!();
    expect(textOf(elements(modal.lastProps?.children))).not.toContain("Reconnecting");
    renderSettings({ status: "reconnecting", lastGood: catalog });
    const dialog = elements(modal.lastProps?.children);
    expect(textOf(dialog)).toContain(
      "Reconnecting… Showing the last list; slash commands won't run until it's back.",
    );
    expect(controlIn(dialog, "Delete").disabled).toBe(true);
  });
});

describe("command rows", () => {
  it("hands off the original command on Edit and an unsaved copy on Duplicate", () => {
    const review: Command = {
      ...cmd("review", "Run it"),
      description: "Check recent changes\nfor regressions",
      argumentHint: "[file] [focus]",
      template: "Review $ARGUMENTS carefully",
    };
    const snapshot = { commands: [review, cmd("review-copy", "Run it")], problems: [] };
    const render = () => renderSettings({ status: "ready", snapshot });

    controlIn(render(), "Edit /review, Check recent changes for regressions").onPress!();
    const editView = render();
    const editEditor = editView.find(({ type }) => type === "CommandEditor")!;
    expect(editEditor.props.target).toEqual({
      draft: {
        name: "review",
        description: review.description,
        argumentHint: "[file] [focus]",
        template: review.template,
        preset: {},
      },
      original: review,
    });

    editEditor.props.onClose!();
    expect(render().some(({ type }) => type === "CommandEditor")).toBe(false);
    openMenu(render(), "/review");
    const listView = render();
    controlIn(listView, "Duplicate /review").onPress!();
    const duplicateEditor = render().find(({ type }) => type === "CommandEditor")!;
    expect(duplicateEditor.props.target).toEqual({
      source: "review",
      draft: {
        name: "review-copy-2",
        description: review.description,
        argumentHint: "[file] [focus]",
        template: review.template,
        preset: {},
      },
    });
    expect(duplicateEditor.props.target?.original).toBeUndefined();
  });

  it("shows each preset's summary and errors below the row, keeping the Edit label", () => {
    const review: Command = {
      ...cmd("review", "Run it"),
      description: "Check",
      preset: {
        values: { provider: "mock", model: "ten-second-stream", thinking: "high" },
        errors: [],
      },
      presetEditable: true,
    };
    const broken: Command = {
      ...cmd("scan", "Run it"),
      preset: {
        values: { model: "x" },
        errors: [{ field: "provider", message: "paseo-provider is required for a preset" }],
      },
      presetEditable: true,
    };
    const nodes = renderSettings({
      status: "ready",
      snapshot: { commands: [review, broken], problems: [] },
    });
    const edit = controlIn(nodes, "Edit /review, Check");
    expect(textOf(elements(edit.children as ReactNode))).not.toContain("Preset");
    const texts = nodes
      .filter(({ type }) => type === "Text")
      .map(({ props }) => Children.toArray(renderChildren(props.children)).join(""));
    expect(texts).toContain("Preset: mock/ten-second-stream, thinking high");
    expect(texts).toContain("Preset: model x");
    expect(texts).toContain("Preset: paseo-provider is required for a preset");
  });

  it.each([
    ["valid and editable", true, [], { provider: "mock", mode: "m" }, undefined],
    ["valid but read-only in its file", false, [], { provider: "mock", mode: "m" }, undefined],
    [
      "invalid",
      true,
      [{ field: "provider" as const, message: "missing" }],
      {},
      "/review's preset wasn't copied because it has errors.",
    ],
  ])("duplicates a %s preset accordingly", (_label, presetEditable, errors, preset, notice) => {
    const review: Command = {
      ...cmd("review", "Run it"),
      preset: { values: { provider: "mock", mode: "m" }, errors },
      presetEditable,
    };
    const render = () =>
      renderSettings({ status: "ready", snapshot: { commands: [review], problems: [] } });
    openMenu(render(), "/review");
    controlIn(render(), "Duplicate /review").onPress!();
    const editor = render().find(({ type }) => type === "CommandEditor")!;
    expect(editor.props.target).toEqual({
      source: "review",
      draft: { name: "review-copy", description: "", argumentHint: "", template: "Run it", preset },
      ...(notice ? { notice } : {}),
    });
  });

  it("renders compact row semantics, icons, clamped text, and unclamped diagnostics", () => {
    const documented: Command = {
      ...cmd("review", "Run it"),
      description: "Check diffs\n  for bugs",
      preset: {
        values: { provider: "mock", model: "ten-second-stream", mode: "build", thinking: "high" },
        errors: [],
      },
      warnings: ["Uses deprecated syntax"],
    };
    const plain = cmd("deploy", "Run it");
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

    const editReview = nodes.find(
      ({ props }) => props.accessibilityLabel === "Edit /review, Check diffs for bugs",
    )!;
    expect(editReview.props.accessibilityRole).toBe("button");
    expect(editReview.props.accessibilityHint).toBeUndefined();

    const editDeploy = nodes.find(({ props }) => props.accessibilityLabel === "Edit /deploy")!;
    expect(editDeploy.props.accessibilityRole).toBe("button");
    expect(editDeploy.props.accessibilityHint).toBeUndefined();

    const textNodeFor = (expected: string) =>
      nodes.find(
        ({ type, props }) =>
          type === "Text" && Children.toArray(renderChildren(props.children)).join("") === expected,
      )!;

    expect(textNodeFor("/review").props).toMatchObject({ numberOfLines: 1, ellipsizeMode: "tail" });
    expect(textNodeFor("Check diffs for bugs").props).toMatchObject({
      numberOfLines: 1,
      ellipsizeMode: "tail",
    });
    expect(textNodeFor("/deploy").props).toMatchObject({ numberOfLines: 1, ellipsizeMode: "tail" });
    expect(textNodeFor("deploy").props).toMatchObject({ numberOfLines: 1, ellipsizeMode: "tail" });

    expect(textOf(elements(editReview))).not.toContain("Uses deprecated syntax");
    expect(textOf(elements(editReview))).not.toContain("Preset:");
    const presetLine = textNodeFor("Preset: mock/ten-second-stream, mode build, thinking high");
    expect(presetLine.props.numberOfLines).toBeUndefined();
    expect(presetLine.props.ellipsizeMode).toBeUndefined();
    expect(textNodeFor("Uses deprecated syntax").props.numberOfLines).toBeUndefined();
    expect(textNodeFor(problem.fileName).props.numberOfLines).toBeUndefined();
    expect(textNodeFor(problem.error).props.numberOfLines).toBeUndefined();

    expect(nodes.filter(({ type }) => type === "Icon").map(({ props }) => props.name)).toEqual([
      "Pencil",
      "Pin",
      "Ellipsis",
      "Pencil",
      "Pin",
      "Ellipsis",
      "Trash2",
    ]);

    for (const [label, title = label] of [
      ["Edit /review, Check diffs for bugs", "Edit /review"],
      ["More actions for /review"],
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

  it.each([
    {
      where: "beyond the first line of a multiline description",
      description:
        "Short summary on line one\nDetailed checklist mentioning security-audit on line two",
      query: "security-audit",
    },
    {
      where: "across line breaks and repeated spaces in descriptions",
      description: "Check diffs\n  for   bugs",
      query: "  Diffs FOR bugs ",
    },
  ])("matches search terms $where", ({ description, query }) => {
    const review: Command = { ...cmd("review", "Run it"), description };
    const deploy: Command = { ...cmd("deploy", "Run it"), description: "Ship the latest build" };
    const render = () => readySettings([review, deploy]);

    controlIn(render(), "Search commands").onChangeText!(query);
    const filtered = textOf(render());
    expect(filtered).toContain("/review");
    expect(filtered).not.toContain("/deploy");
  });

  it("caps the description in the Edit label like the one-line preview", () => {
    const long = `${"word ".repeat(30)}end`;
    const nodes = renderSettings({
      status: "ready",
      snapshot: { commands: [{ ...cmd("review", "Run it"), description: long }], problems: [] },
    });
    const label = nodes.find(({ props }) => props.accessibilityLabel?.startsWith("Edit /review, "))!
      .props.accessibilityLabel!;
    const spoken = label.slice("Edit /review, ".length);
    expect(Array.from(spoken)).toHaveLength(80);
    expect(spoken).toMatch(/^word word .*…$/);
    expect(spoken).not.toContain("end");
    expect(long.startsWith(spoken.slice(0, -1))).toBe(true);
  });

  it("highlights row controls and icons on hover when enabled", () => {
    const hoverColors = {
      surface2: "#222",
      foreground: "#fff",
      foregroundMuted: "#888",
      statusDanger: "#f44",
    };
    const snapshot = { commands: [cmd("review", "Run it")], problems: [] };
    const render = (ready = true) =>
      renderSettings(
        ready
          ? { status: "ready", snapshot }
          : { status: "error", error: "offline", lastGood: snapshot },
        hoverColors,
      );
    const visualOf = (nodes: ReturnType<typeof render>, label: string) => {
      const node = nodes.find(({ props }) => props.accessibilityLabel === label)!;
      const style =
        typeof node.props.style === "function"
          ? (node.props.style as (state: { pressed: boolean }) => unknown[])({ pressed: false })
          : [];
      const icon = elements(node).find(({ type }) => type === "Icon")!;
      return {
        bg: (style.at(-1) as { backgroundColor?: string }).backgroundColor,
        color: icon.props.color,
      };
    };

    const more = "More actions for /review";
    const rest = render();
    expect(controlIn(rest, "Edit /review")["aria-expanded"]).toBeUndefined();
    expect(controlIn(rest, more)["aria-expanded"]).toBe(false);
    expect(visualOf(rest, "Edit /review")).toEqual({ bg: "transparent", color: "#888" });
    expect(visualOf(rest, more)).toEqual({ bg: "transparent", color: "#888" });

    controlIn(rest, "Edit /review").onHoverIn!();
    const editHovered = render();
    expect(visualOf(editHovered, "Edit /review")).toEqual({ bg: "#222", color: "#fff" });
    expect(visualOf(editHovered, more)).toEqual({ bg: "transparent", color: "#888" });

    // Moving to another button keeps the new hover active even if the previous hover-out fires late.
    controlIn(editHovered, more).onHoverIn!();
    controlIn(editHovered, "Edit /review").onHoverOut!();
    const moreHovered = render();
    expect(visualOf(moreHovered, more)).toEqual({ bg: "#222", color: "#fff" });
    expect(visualOf(moreHovered, "Edit /review")).toEqual({ bg: "transparent", color: "#888" });
    controlIn(moreHovered, more).onHoverOut!();

    // An open action bar keeps the fill, without hover.
    controlIn(render(), more).onPress!();
    const open = render();
    expect(controlIn(open, more)["aria-expanded"]).toBe(true);
    expect(visualOf(open, more)).toEqual({ bg: "#222", color: "#888" });
    controlIn(open, more).onPress!();
    expect(controlIn(render(), more)["aria-expanded"]).toBe(false);

    // Disabling clears hover even without a hover-out event.
    controlIn(render(), "Edit /review").onHoverIn!();
    expect(visualOf(render(false), "Edit /review")).toEqual({ bg: "transparent", color: "#888" });
    expect(visualOf(render(), "Edit /review")).toEqual({ bg: "transparent", color: "#888" });
  });
});

describe("row actions", () => {
  const review = { ...cmd("review", "Run it"), template: "Review $ARGUMENTS" };
  const audit = cmd("audit", "Run it");
  const snapshot = { commands: [audit, review], problems: [] };
  const offlineState: CommandStoreState = { status: "reconnecting", lastGood: snapshot };
  const has = (nodes: Nodes, label: string) =>
    nodes.some(({ props }) => props.accessibilityLabel === label);

  it("opens one action bar at a time and closes it when Delete opens its dialog", () => {
    const render = () => renderSettings({ status: "ready", snapshot });
    expect(has(render(), "Copy template of /review")).toBe(false);
    openMenu(render(), "/review");
    expect(has(render(), "Copy template of /review")).toBe(true);
    openMenu(render(), "/audit");
    const nodes = render();
    expect(has(nodes, "Copy template of /review")).toBe(false);
    expect(controlIn(nodes, "More actions for /review")["aria-expanded"]).toBe(false);
    expect(controlIn(nodes, "More actions for /audit")["aria-expanded"]).toBe(true);
    // Visible labels are short; the accessible ones name the command.
    expect(
      nodes
        .filter(
          ({ type, props }) =>
            type === "Pressable" && props.accessibilityLabel?.endsWith(" /audit"),
        )
        .map(({ props }) => props.accessibilityLabel),
    ).toEqual([
      "Edit /audit",
      "Pin /audit",
      "More actions for /audit",
      "Copy template of /audit",
      "Duplicate /audit",
      "Delete /audit",
    ]);
    controlIn(nodes, "Delete /audit").onPress!();
    expect(has(render(), "Copy template of /audit")).toBe(false);
    expect(modal.lastProps?.title).toBe("Delete /audit?");
  });

  it("doesn't show a bar whose command left the list", () => {
    openMenu(renderSettings({ status: "ready", snapshot }), "/review");
    const nodes = renderSettings({
      status: "ready",
      snapshot: { commands: [audit], problems: [] },
    });
    expect(has(nodes, "Copy template of /review")).toBe(false);
    expect(has(nodes, "Copy template of /audit")).toBe(false);
  });

  it("copies the template from the last list while offline", async () => {
    copyText.mockResolvedValue(undefined);
    openMenu(renderSettings(offlineState), "/review");
    const nodes = renderSettings(offlineState);
    expect(controlIn(nodes, "Duplicate /review").disabled).toBe(true);
    expect(controlIn(nodes, "Delete /review").disabled).toBe(true);
    await controlIn(nodes, "Copy template of /review").onPress!();
    await vi.waitFor(() =>
      expect(toast.show).toHaveBeenCalledExactlyOnceWith("Copied template", { variant: "success" }),
    );
    expect(copyText).toHaveBeenCalledExactlyOnceWith("Review $ARGUMENTS");
    // The bar stays open, so keyboard focus stays on Copy template.
    expect(has(renderSettings(offlineState), "Copy template of /review")).toBe(true);
  });

  it("keeps a closed bar for a command that's recreated, and an open one hidden by search", () => {
    const render = (commands = snapshot.commands) =>
      renderSettings({ status: "ready", snapshot: { commands, problems: [] } });
    openMenu(render(), "/review");
    render([audit]);
    expect(has(render(), "Copy template of /review")).toBe(false);

    openMenu(render(), "/review");
    controlIn(render(), "Search commands").onChangeText!("audit");
    expect(has(render(), "Copy template of /review")).toBe(false);
    controlIn(render(), "Search commands").onChangeText!("");
    expect(has(render(), "Copy template of /review")).toBe(true);
  });

  it("styles the bar's Delete as destructive without filling it", () => {
    openMenu(renderSettings({ status: "ready", snapshot }, { statusDanger: "#f00" }), "/review");
    const nodes = renderSettings({ status: "ready", snapshot }, { statusDanger: "#f00" });
    const button = controlIn(nodes, "Delete /review");
    const label = elements(renderChildren(button.children)).find(({ type }) => type === "Text")!;
    expect(flat(label.props.style).color).toBe("#f00");
    expect(flat(button.style).backgroundColor).toBe("transparent");
  });

  describe("web focus after the Delete dialog", () => {
    const focusSpies = (nodes: Nodes) => {
      const more = vi.fn();
      const search = vi.fn();
      controlIn(nodes, "More actions for /review").ref!({ focus: more });
      (controlIn(nodes, "Search commands").ref as unknown as { current: unknown }).current = {
        focus: search,
      };
      return { more, search };
    };

    it.each(["Cancel", "Escape"])("returns to More actions as the dialog closes on %s", (how) => {
      vi.useFakeTimers();
      const render = () => renderSettings({ status: "ready", snapshot });
      openMenu(render(), "/review");
      controlIn(render(), "Delete /review").onPress!();
      const nodes = render();
      const { more, search } = focusSpies(nodes);
      if (how === "Cancel") controlIn(nodes, "Cancel").onPress!();
      else modal.lastProps!.onOpenChange!(false);
      expect(more).not.toHaveBeenCalled();
      render();
      expect(more).toHaveBeenCalledOnce();
      // Never again on a timer, which would take focus from wherever the user went next.
      vi.runAllTimers();
      render();
      expect(more).toHaveBeenCalledOnce();
      expect(search).not.toHaveBeenCalled();
      expect(announce).not.toHaveBeenCalled();
    });

    it("moves to Search once the command is deleted", async () => {
      remove.mockResolvedValue({});
      const render = () => renderSettings({ status: "ready", snapshot });
      openMenu(render(), "/review");
      controlIn(render(), "Delete /review").onPress!();
      const nodes = render();
      const { more, search } = focusSpies(nodes);
      await controlIn(nodes, "Delete").onPress!();
      render();
      expect(search).toHaveBeenCalledOnce();
      expect(more).not.toHaveBeenCalled();
    });

    it("moves to Search on Cancel if the command disappears while Delete is open", () => {
      let current = snapshot;
      const render = () => renderSettings({ status: "ready", snapshot: current });
      openMenu(render(), "/review");
      controlIn(render(), "Delete /review").onPress!();
      const nodes = render();
      const moreRef = controlIn(nodes, "More actions for /review").ref!;
      const { more, search } = focusSpies(nodes);
      // External deletion removes the row and detaches its More actions ref while the dialog stays open.
      current = { commands: [audit], problems: [] };
      const afterRemoval = render();
      moreRef(null);
      controlIn(afterRemoval, "Cancel").onPress!();
      render();
      expect(more).not.toHaveBeenCalled();
      expect(search).toHaveBeenCalledOnce();
    });

    it("moves to Search on Cancel when a command breaks into a problem row", () => {
      const valid = { commands: [review, cmd("broken", "Run it")], problems: [] };
      const brokenSnapshot = {
        commands: [review],
        problems: [
          { name: "broken", fileName: "broken.md", revision: "r", error: "Empty", deletable: true },
        ],
      };
      const show = (current: typeof brokenSnapshot) =>
        renderSettings({ status: "ready", snapshot: current });
      openMenu(show(valid), "/broken");
      controlIn(show(valid), "Delete /broken").onPress!();
      const open = show(valid);
      const { search } = focusSpies(open);
      const more = vi.fn();
      const moreRef = controlIn(open, "More actions for /broken").ref!;
      moreRef({ focus: more });
      const broken = show(brokenSnapshot);
      moreRef(null);
      const problemDelete = vi.fn();
      controlIn(broken, "Delete broken.md").ref!({ focus: problemDelete });
      controlIn(broken, "Cancel").onPress!();
      show(brokenSnapshot);
      expect(search).toHaveBeenCalledOnce();
      expect(more).not.toHaveBeenCalled();
      expect(problemDelete).not.toHaveBeenCalled();
    });

    describe("opened from a problem row", () => {
      const problem = {
        name: "broken",
        fileName: "broken.md",
        revision: "r",
        error: "Empty",
        deletable: true,
      };
      const listed = { commands: [review], problems: [problem] };
      const gone = { commands: [review], problems: [] };
      const directory = { commands: [review], problems: [{ ...problem, deletable: false }] };
      const valid = { commands: [review, cmd("broken", "Run it")], problems: [] };
      const show = (current: typeof listed) =>
        renderSettings({ status: "ready", snapshot: current });
      // Attach after opening so `ProblemRow` has received the targeted `deleteRef`.
      const openProblemDelete = (current = listed) => {
        controlIn(show(current), "Delete broken.md").onPress!();
        const nodes = show(current);
        const { search } = focusSpies(nodes);
        const removeBtn = vi.fn();
        const removeRef = controlIn(nodes, "Delete broken.md").ref!;
        removeRef({ focus: removeBtn });
        return { nodes, removeRef, removeBtn, search };
      };

      it.each(["Cancel", "Escape"])(
        "returns to Delete once on %s while the row stays, even with a new revision",
        (how) => {
          const { removeRef, removeBtn, search } = openProblemDelete();
          const edited = { ...listed, problems: [{ ...problem, revision: "r2" }] };
          const open = show(edited);
          if (how === "Cancel") controlIn(open, "Cancel").onPress!();
          else modal.lastProps!.onOpenChange!(false);
          expect(removeBtn).not.toHaveBeenCalled();
          const closed = show(edited);
          // Keep the ref identity across the closing commit so React doesn't detach it before focus.
          expect(controlIn(closed, "Delete broken.md").ref).toBe(removeRef);
          expect(removeBtn).toHaveBeenCalledOnce();
          // Consumed on close; later renders don't refocus it.
          show(edited);
          expect(removeBtn).toHaveBeenCalledOnce();
          expect(search).not.toHaveBeenCalled();
        },
      );

      it("targets only the active problem row's Delete button when multiple problems are listed", () => {
        const second = { ...problem, name: "other", fileName: "other.md" };
        const both = { commands: [review], problems: [problem, second] };
        const { nodes, removeBtn, search } = openProblemDelete(both);
        const secondBtn = vi.fn();
        controlIn(nodes, "Delete other.md").ref!({ focus: secondBtn });
        controlIn(nodes, "Cancel").onPress!();
        show(both);
        expect(removeBtn).toHaveBeenCalledOnce();
        expect(secondBtn).not.toHaveBeenCalled();
        expect(search).not.toHaveBeenCalled();
      });

      it("moves to Search once the problem is deleted, even before the row leaves the list", async () => {
        remove.mockResolvedValue({});
        const { nodes, removeBtn, search } = openProblemDelete();
        await controlIn(nodes, "Delete").onPress!();
        show(listed);
        expect(search).toHaveBeenCalledOnce();
        expect(removeBtn).not.toHaveBeenCalled();
      });

      it.each([
        ["disappears", gone],
        ["becomes a directory", directory],
      ])("moves to Search on Cancel if the file %s while Delete is open", (_change, next) => {
        const { removeRef, removeBtn, search } = openProblemDelete();
        const after = show(next);
        expect(has(after, "Delete broken.md")).toBe(false);
        removeRef(null);
        // Not while the dialog is open: that would escape its focus trap.
        expect(search).not.toHaveBeenCalled();
        controlIn(after, "Cancel").onPress!();
        show(next);
        expect(removeBtn).not.toHaveBeenCalled();
        expect(search).toHaveBeenCalledOnce();
      });

      it("moves to Search if writes become unavailable in the closing render", () => {
        const { nodes, removeBtn, search } = openProblemDelete();
        // Keep `removeRef` populated so this exercises the `canWrite` guard, not a detached ref.
        controlIn(nodes, "Cancel").onPress!();
        hosts.value = [{ serverId: "host", label: "Laptop", status: "offline" }];
        show(listed);
        expect(removeBtn).not.toHaveBeenCalled();
        expect(search).toHaveBeenCalledOnce();
      });

      it("moves to Search if the problem disappears in the closing render", () => {
        const { nodes, removeRef, removeBtn, search } = openProblemDelete();
        controlIn(nodes, "Cancel").onPress!();
        removeRef(null);
        const closed = show(gone);
        expect(has(closed, "Delete broken.md")).toBe(false);
        expect(removeBtn).not.toHaveBeenCalled();
        expect(search).toHaveBeenCalledOnce();
      });

      it.each([
        ["removed, then recreated", gone],
        ["briefly a valid command", valid],
      ])("returns to the recreated Delete button on Cancel if the file is %s", (_change, mid) => {
        const { removeRef, removeBtn, search } = openProblemDelete();
        const midNodes = show(mid);
        removeRef(null);
        const midMoreRef =
          mid === valid ? controlIn(midNodes, "More actions for /broken").ref! : null;
        if (midMoreRef) midMoreRef({ focus: vi.fn() });
        const recreated = show(listed);
        midMoreRef?.(null);
        const newRemoveBtn = vi.fn();
        controlIn(recreated, "Delete broken.md").ref!({ focus: newRemoveBtn });
        expect(newRemoveBtn).not.toHaveBeenCalled();
        controlIn(recreated, "Cancel").onPress!();
        show(listed);
        expect(newRemoveBtn).toHaveBeenCalledOnce();
        expect(removeBtn).not.toHaveBeenCalled();
        expect(search).not.toHaveBeenCalled();
      });

      it("moves to More actions on Cancel if the file becomes a valid command", () => {
        const { removeRef, removeBtn, search } = openProblemDelete();
        const nodes = show(valid);
        removeRef(null);
        const more = vi.fn();
        controlIn(nodes, "More actions for /broken").ref!({ focus: more });
        controlIn(nodes, "Cancel").onPress!();
        show(valid);
        expect(more).toHaveBeenCalledOnce();
        expect(removeBtn).not.toHaveBeenCalled();
        expect(search).not.toHaveBeenCalled();
      });
    });
  });

  it("toasts a copy failure", async () => {
    copyText.mockRejectedValue(new Error("Denied."));
    openMenu(renderSettings({ status: "ready", snapshot }), "/review");
    await controlIn(renderSettings({ status: "ready", snapshot }), "Copy template of /review")
      .onPress!();
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledExactlyOnceWith("Couldn't copy template: Denied"),
    );
    expect(toast.show).not.toHaveBeenCalled();
  });

  it("disables Rename while changes can't be saved", () => {
    const reserved = { commands: [cmd("clear", "Run it")], problems: [] };
    expect(
      controlIn(renderSettings({ status: "ready", snapshot: reserved }), "Rename /clear").disabled,
    ).toBe(false);
    const stale = renderSettings({ status: "reconnecting", lastGood: reserved });
    expect(controlIn(stale, "Rename /clear").disabled).toBe(true);
    controlIn(stale, "Rename /clear").onPress!();
    expect(
      renderSettings({ status: "reconnecting", lastGood: reserved }).some(
        ({ type }) => type === "CommandEditor",
      ),
    ).toBe(false);
  });

  it("blocks double taps during a pin and releases the button without a list update", async () => {
    const save = deferred<{ revision: string }>();
    setPinned.mockReturnValueOnce(save.promise);
    let current = snapshot;
    const render = () => renderSettings({ status: "ready", snapshot: current });
    const pin = controlIn(render(), "Pin /review");
    expect(pin.disabled).toBe(false);
    const pressed = pin.onPress!();
    // The same stale handler, and a fresh render, both do nothing while it's in flight.
    void pin.onPress!();
    expect(controlIn(render(), "Pin /review").disabled).toBe(true);
    void controlIn(render(), "Pin /review").onPress!();
    expect(setPinned).toHaveBeenCalledExactlyOnceWith({
      name: "review",
      revision: "r",
      pinned: true,
    });
    save.resolve({ revision: "r2" });
    await pressed;
    // The watcher may skip the saved revision if the file is immediately restored.
    expect(controlIn(render(), "Pin /review").disabled).toBe(false);
    expect(toast.show).not.toHaveBeenCalled();
    current = {
      ...snapshot,
      commands: [audit, { ...review, revision: "r2", pinned: true as const }],
    };
    const unpin = controlIn(render(), "Unpin /review");
    expect(unpin.disabled).toBe(false);
    expect(render().some(({ type, props }) => type === "Icon" && props.name === "PinOff")).toBe(
      true,
    );
    setPinned.mockResolvedValueOnce({ revision: "r3" });
    await unpin.onPress!();
    expect(setPinned).toHaveBeenLastCalledWith({ name: "review", revision: "r2", pinned: false });
  });

  it("releases the button when the server makes no change", async () => {
    setPinned.mockResolvedValueOnce({ revision: "r" });
    const render = () => renderSettings({ status: "ready", snapshot });
    await controlIn(render(), "Pin /audit").onPress!();
    expect(controlIn(render(), "Pin /audit").disabled).toBe(false);
  });

  it("toasts a failed pin and lets it be retried", async () => {
    setPinned.mockRejectedValueOnce(
      new Error("Request failed: /review changed since you opened it. Reload and try again."),
    );
    const render = () => renderSettings({ status: "ready", snapshot });
    await controlIn(render(), "Pin /review").onPress!();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      "/review changed since you opened it. Reload and try again.",
    );
    expect(controlIn(render(), "Pin /review").disabled).toBe(false);
  });

  it("disables Pin offline and for a pin the header can't change, explaining why", async () => {
    const offline = renderSettings(offlineState);
    expect(controlIn(offline, "Pin /review").disabled).toBe(true);
    await controlIn(offline, "Pin /review").onPress!();
    const locked = { ...review, pinned: true as const, pinnedEditable: false };
    const nodes = renderSettings({
      status: "ready",
      snapshot: { commands: [audit, locked], problems: [] },
    });
    const unpin = controlIn(nodes, "Unpin /review");
    expect(unpin.disabled).toBe(true);
    const hint =
      "This file's header prevents pinning here. Edit paseo-pinned in the Markdown file.";
    expect(unpin.accessibilityHint).toBe(hint);
    const setAttribute = vi.fn();
    unpin.ref!({ setAttribute });
    expect(setAttribute).toHaveBeenCalledExactlyOnceWith("title", hint);
    expect(controlIn(nodes, "Pin /audit").accessibilityHint).toBeUndefined();
    await unpin.onPress!();
    expect(setPinned).not.toHaveBeenCalled();
  });

  it("names the host in the section description", () => {
    hosts.value = [{ serverId: "host", label: "Laptop", status: "online" }];
    const section = renderSettings({ status: "ready", snapshot }).find(
      ({ type }) => type === "SettingsSection",
    )!;
    const info = elements((section.props as { info?: ReactNode }).info);
    expect(textOf(info)).toContain("Markdown files in ~/.config/paseo-commands/ on Laptop, in an");
  });
});

describe("example commands", () => {
  it("ignores rapid duplicate clicks on Check conflicts and Add example commands", async () => {
    const providers = deferred<{ entries: ProviderEntry[] }>();
    const snapshot = vi.fn(() => providers.promise);
    usePaseo.mockReturnValue({
      providers: { snapshot },
      agents: { list: async () => ({ entries: [], pageInfo: {} }), ref: vi.fn() },
    });
    const examples = deferred<{ results: { name: string; status: "added" }[] }>();
    addExampleCommands.mockReturnValueOnce(examples.promise);

    const render = () => readySettings([cmd("review", "Run it")]);
    const initial = render();
    const pressCheck = controlIn(initial, "Check conflicts").onPress!;
    const add = controlIn(initial, "Add example commands").onPress!;

    const pendingCheck = pressCheck();
    void pressCheck();
    const pendingAdd = add();
    void add();

    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(addExampleCommands).toHaveBeenCalledTimes(1);
    const busy = render();
    expect(controlIn(busy, "Checking…").disabled).toBe(true);
    expect(controlIn(busy, "Adding…").disabled).toBe(true);

    providers.resolve({ entries: [] });
    examples.resolve({ results: [{ name: "ponytail-review", status: "added" }] });
    await Promise.all([pendingCheck, pendingAdd]);

    const done = render();
    expect(controlIn(done, "Check conflicts").disabled).toBe(false);
    expect(controlIn(done, "Add example commands").disabled).toBe(false);
    expect(toast.show).toHaveBeenCalledExactlyOnceWith("Added /ponytail-review", {
      variant: "success",
    });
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
      show: ["Example commands already added", { variant: "info" }],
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
      const render = () => readySettings([]);
      await controlIn(render(), "Add example commands").onPress!();

      if (show) expect(toast.show).toHaveBeenCalledExactlyOnceWith(...show);
      else expect(toast.show).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
      const rendered = textOf(render());
      expect(rendered).not.toContain("already present");
      const failures = results
        .filter((result) => result.status === "failed")
        .map(
          (result) =>
            `Couldn't add /${result.name}: ${("error" in result && result.error) || "unknown error"}`,
        );
      for (const failure of failures) expect(rendered).toContain(failure);
      if (failures.length === 0) expect(rendered).not.toContain("Couldn't add");
    },
  );

  it("shows only the latest attempt's example failures", async () => {
    const render = () => readySettings([]);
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
    expect(textOf(render())).toContain("Couldn't add /ponytail-audit: EACCES");
    addExampleCommands.mockRejectedValueOnce(new Error("offline"));
    await controlIn(render(), "Add example commands").onPress!();
    expect(toast.error).toHaveBeenLastCalledWith("offline");
    expect(textOf(render())).not.toContain("Couldn't add");
  });
});

describe("delete dialog", () => {
  it("ignores duplicate delete clicks and modal dismissal while a delete is in flight", async () => {
    const snapshot = { commands: [cmd("review", "Run it")], problems: [] };
    const render = () => renderSettings({ status: "ready", snapshot });
    const deleting = deferred();
    remove.mockReturnValueOnce(deleting.promise);

    openMenu(render(), "/review");

    controlIn(render(), "Delete /review").onPress!();
    const openModal = render();
    const dialog = openModal.find(({ type }) => type === "Modal")!;
    const confirm = controlIn(openModal, "Delete");

    const first = confirm.onPress!();
    void confirm.onPress!();
    controlIn(openModal, "Cancel").onPress!();
    dialog.props.onOpenChange!(false);

    expect(remove).toHaveBeenCalledExactlyOnceWith({ fileName: "review.md", revision: "r" });
    const pending = render();
    expect(pending.some(({ type }) => type === "Modal")).toBe(true);
    expect(controlIn(pending, "Deleting…").disabled).toBe(true);
    expect(controlIn(pending, "Cancel").disabled).toBe(true);

    deleting.resolve();
    await first;
    expect(toast.show).toHaveBeenCalledExactlyOnceWith("Deleted /review", { variant: "success" });
    expect(toast.error).not.toHaveBeenCalled();
    expect(render().some(({ type }) => type === "Modal")).toBe(false);

    // A subsequent delete works once the ref resets.
    remove.mockResolvedValueOnce({ ok: true });
    openMenu(render(), "/review");
    controlIn(render(), "Delete /review").onPress!();
    await controlIn(render(), "Delete").onPress!();
    expect(remove).toHaveBeenCalledTimes(2);
  });

  it("keeps the delete confirmation title and message populated while the modal closes", async () => {
    const snapshot = {
      commands: [cmd("review", "Run it")],
      problems: [],
    };
    const render = () => renderSettings({ status: "ready", snapshot });

    openMenu(render(), "/review");

    controlIn(render(), "Delete /review").onPress!();
    const openNodes = render();
    expect(modal.lastProps?.open).toBe(true);
    expect(modal.lastProps?.title).toBe("Delete /review?");

    // Deleting a symlink removes only the link.
    const explanation =
      "This deletes review.md from the commands folder. If it's a symlink, only the link is removed, not what it points to.";
    expect(textOf(elements(modal.lastProps?.children))).toContain(explanation);

    controlIn(openNodes, "Cancel").onPress!();
    expect(render().some(({ type }) => type === "Modal")).toBe(false);
    expect(modal.lastProps?.open).toBe(false);
    expect(modal.lastProps?.title).toBe("Delete /review?");
    expect(textOf(elements(modal.lastProps?.children))).toContain(explanation);

    remove.mockResolvedValueOnce({ ok: true });
    openMenu(render(), "/review");
    controlIn(render(), "Delete /review").onPress!();
    await controlIn(render(), "Delete").onPress!();
    expect(render().some(({ type }) => type === "Modal")).toBe(false);
    expect(modal.lastProps?.open).toBe(false);
    expect(modal.lastProps?.title).toBe("Delete /review?");
    expect(textOf(elements(modal.lastProps?.children))).toContain(explanation);
  });

  it("closes the Delete dialog when the editor opens behind it", () => {
    const snapshot = { commands: [cmd("review", "Run it")], problems: [] };
    const render = () => renderSettings({ status: "ready", snapshot });

    openMenu(render(), "/review");
    const listNodes = render();
    controlIn(listNodes, "Delete /review").onPress!();
    render();
    expect(modal.lastProps?.open).toBe(true);

    // An edit control from behind the dialog unmounts the list while the dialog is open.
    controlIn(listNodes, "New command").onPress!();
    render().find(({ type }) => type === "CommandEditor")!.props.onClose!();
    render();
    expect(modal.lastProps?.open).toBe(false);
    expect(modal.lastProps?.title).toBe("Delete /review?");
  });

  it("skips re-rendering sibling rows when toggling a row's menu or pinning a row", async () => {
    const alpha = cmd("alpha", "First");
    const beta = cmd("beta", "Second");
    const snapshot = { commands: [alpha, beta], problems: [] };
    const sharedTheme = { colors: {} } as Theme;
    const rendered: string[] = [];
    const walkMemo = createMemoElements<UiProps>(renderChildren, (type, props) => {
      if (type === CommandRow) rendered.push((props.command as Command).fileName);
    });
    const render = () =>
      renderSettings({ status: "ready", snapshot }, {}, false, {
        theme: sharedTheme,
        walk: walkMemo,
      });

    const first = render();
    expect(rendered).toEqual(["alpha.md", "beta.md"]);
    const betaButton = first.find(({ props }) => props.accessibilityLabel === "Edit /beta")!;

    rendered.length = 0;
    openMenu(first, "/alpha");
    const afterMenu = render();
    expect(rendered).toEqual(["alpha.md"]);
    expect(afterMenu.find(({ props }) => props.accessibilityLabel === "Edit /beta")).toBe(
      betaButton,
    );

    const pendingPin = deferred<{ revision: string }>();
    setPinned.mockReturnValueOnce(pendingPin.promise);
    rendered.length = 0;
    const pinCall = controlIn(afterMenu, "Pin /alpha").onPress!();
    const whilePinning = render();
    expect(rendered).toEqual(["alpha.md"]);
    expect(whilePinning.find(({ props }) => props.accessibilityLabel === "Edit /beta")).toBe(
      betaButton,
    );
    pendingPin.resolve({ revision: "r2" });
    await pinCall;
    rendered.length = 0;
    const afterPin = render();
    expect(rendered).toEqual(["alpha.md"]);
    expect(afterPin.find(({ props }) => props.accessibilityLabel === "Edit /beta")).toBe(
      betaButton,
    );

    // Filtering out /alpha keeps /beta's memoized row without re-rendering it.
    rendered.length = 0;
    controlIn(afterPin, "Search commands").onChangeText!("beta");
    const filtered = render();
    expect(rendered).toEqual([]);
    expect(filtered.find(({ props }) => props.accessibilityLabel === "Edit /beta")).toBe(
      betaButton,
    );

    // Handlers on an un-re-rendered row still read the latest snapshot via the ref.
    openMenu(filtered, "/beta");
    render();
    expect(rendered).toEqual(["beta.md"]);
    rendered.length = 0;
    const expandedSnapshot = { commands: [alpha, beta, cmd("beta-copy", "Copy")], problems: [] };
    const afterAdd = renderSettings({ status: "ready", snapshot: expandedSnapshot }, {}, false, {
      theme: sharedTheme,
      walk: walkMemo,
    });
    expect(rendered).toEqual(["beta-copy.md"]);
    controlIn(afterAdd, "Duplicate /beta").onPress!();
    const editor = renderSettings({ status: "ready", snapshot: expandedSnapshot }, {}, false, {
      theme: sharedTheme,
      walk: walkMemo,
    }).find(({ type }) => type === "CommandEditor")!;
    expect(editor.props.target?.draft.name).toBe("beta-copy-2");
  });
});
