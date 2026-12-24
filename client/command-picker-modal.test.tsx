import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Command } from "../shared/commands";
import { CommandPickerModal } from "./command-picker-modal";
import { parsePickerQuery } from "./picker";
import type { Theme } from "./settings/ui";
import { flatStyle, pickerCmd } from "../test/fixtures";
import { sameDeps } from "../test/hooks";

const { platform, announce } = vi.hoisted(() => ({ platform: { OS: "web" }, announce: vi.fn() }));
const state: unknown[] = [];
let stateIndex = 0;
const refs: { current: unknown }[] = [];
let refIndex = 0;
const effects: { deps: readonly unknown[] | undefined; run: () => void | (() => void) }[] = [];
const layoutEffects: { deps: readonly unknown[] | undefined; run: () => void }[] = [];
const memos: { deps: readonly unknown[]; value: unknown }[] = [];
let memoIndex = 0;

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: (run: () => void | (() => void), deps?: readonly unknown[]) => {
    effects.push({ run, deps });
  },
  useLayoutEffect: (run: () => void, deps?: readonly unknown[]) => {
    layoutEffects.push({ run, deps });
  },
  useCallback: (callback: unknown) => callback,
  // Reuses the value while the deps are unchanged, like React's.
  useMemo: (factory: () => unknown, deps: readonly unknown[]) => {
    const index = memoIndex++;
    const previous = memos[index];
    if (previous && sameDeps(previous.deps, deps)) return previous.value;
    memos[index] = { deps, value: factory() };
    return memos[index]!.value;
  },
  useId: () => ":helper:",
  // Persistent across renders, like React's, so a press can reach the mounted search field.
  useRef: (initial: unknown) => {
    const index = refIndex++;
    if (index === refs.length) refs.push({ current: initial });
    return refs[index];
  },
  useState: (initial: unknown) => {
    const index = stateIndex++;
    if (index === state.length) state.push(typeof initial === "function" ? initial() : initial);
    return [
      state[index],
      (next: unknown) => {
        state[index] = typeof next === "function" ? next(state[index]) : next;
      },
    ];
  },
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  FlatList: "FlatList",
  Icon: "Icon",
  Modal: Object.assign((props: { children?: ReactNode }) => props.children, {
    Content: "ModalContent",
  }),
  ProviderIcon: "ProviderIcon",
  Shortcut: "Shortcut",
  TextInput: "TextInput",
}));
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: announce },
  Platform: platform,
  Pressable: "Pressable",
  StyleSheet: { hairlineWidth: 0.5 },
  Text: "Text",
  View: "View",
  useWindowDimensions: () => ({ fontScale: 1, width: 800 }),
}));
// Counts parses, so a test can check that a keystroke parses its query once.
vi.mock("./picker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./picker")>();
  return { ...actual, parsePickerQuery: vi.fn(actual.parsePickerQuery) };
});
vi.mock("./settings/ui", () => ({
  ANNOUNCE_DELAY_MS: 100,
  Button: "Button",
  describedByProps: (id: string | undefined) =>
    platform.OS === "web" && id ? { "aria-describedby": id } : {},
  HoverPressable: "HoverPressable",
  IconButton: "IconButton",
  interfaceScale: (theme: Theme) => (theme.fontSize?.base ?? 14) / 14,
  useStyles: (theme: Theme) => ({
    danger: { color: theme.colors.statusDanger },
    muted: { color: theme.colors.foregroundMuted },
  }),
  ROW_INSET: 12,
  StatusRegion: ({ text }: { text: string | null }) =>
    createElement("Text", { role: "status", "aria-live": "polite" }, text ?? ""),
}));

type Layout = { nativeEvent: { layout: { height: number } } };
type Style = { [key: string]: unknown; flex?: number; gap?: number };

/**
 * The host props these tests read, across every element type in the tree. Each test looks them up
 * on the element type that has them, so they are declared as present.
 */
interface Props {
  children: ReactNode;
  style: Style;
  role: string;
  nativeID: string;
  name: string;
  provider: string;
  size: number;
  color: string;
  ellipsizeMode: string;
  label: string;
  title: string;
  "aria-live": string;
  "aria-describedby": string;
  accessibilityRole: string;
  accessibilityLabel: string;
  accessibilityHint: string;
  focusable: boolean;
  minHeight: number;
  tabIndex: number;
  numberOfLines: number;
  scrollable: boolean;
  value: string;
  editable: boolean;
  disabled: boolean;
  accessibilityState: { disabled: boolean };
  data: readonly Command[];
  extraData: unknown;
  windowSize: number;
  ListEmptyComponent: ReactElement<Props> | null;
  /** A ref object on lists and inputs, a callback ref on buttons. */
  ref: { current: unknown } & ((node: unknown) => void);
  renderItem(info: { item: Command; index: number }): ReactNode;
  getItemLayout(data: readonly Command[], index: number): unknown;
  action: string;
  icon: ReactElement<Props>;
  "aria-hidden": boolean;
  onLayout(event: Layout): void;
  onChangeText(text: string): void;
  onKeyPress(event: { nativeEvent: { key: string } & KeyOptions; preventDefault(): void }): void;
  onSubmitEditing(event: { nativeEvent: object }): void;
  onPress(): void;
  onOpenChange(open: boolean): void;
}

function directElements(node: ReactNode): ReactElement<Props>[] {
  return Children.toArray(node).flatMap((child) => {
    if (!isValidElement<Props>(child)) return [];
    if (typeof child.type === "function")
      return directElements((child.type as (props: Props) => ReactNode)(child.props));
    return [child];
  });
}

function elements(node: ReactNode): ReactElement<Props>[] {
  return directElements(node).flatMap((child) => [child, ...elements(child.props.children)]);
}

const onPick = vi.fn();
const onOpenChange = vi.fn();
const onManageCommands = vi.fn();
/** The host theme; a test that changes it restores it. */
let pickerTheme = {
  colors: { foregroundMuted: "#muted", statusDanger: "#danger" },
} as Theme;

/** Renders the modal's tree, resetting the hook mocks' call order as a React render would. */
/** Whether the rendered picker is a draft's (true) or a running agent's (false, the default). */
let appliesPresets = false;
/** The command whose preset the rendered picker shows as being applied. */
let applyingName: string | undefined;

function renderTree(commands: readonly Command[], message: string, catalogEmpty: boolean) {
  stateIndex = 0;
  refIndex = 0;
  memoIndex = 0;
  effects.length = 0;
  layoutEffects.length = 0;
  const tree = CommandPickerModal({
    onOpenChange,
    commands,
    catalogEmpty,
    message,
    appliesPresets,
    applyingName,
    onPick,
    onManageCommands,
    theme: pickerTheme,
  }) as ReactElement<Props>;
  return { tree, content: elements(tree.props.children) };
}

type KeyOptions = {
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
};

/** Modifiers and IME composition, which leave navigation keys to the platform. */
const MODIFIERS: [string, KeyOptions][] = [
  ["Shift", { shiftKey: true }],
  ["Alt", { altKey: true }],
  ["Ctrl", { ctrlKey: true }],
  ["Meta", { metaKey: true }],
  ["composition", { isComposing: true }],
];

/** Renders the modal (as Paseo would after any state change) and returns its controls. */
function render(commands: readonly Command[], message = "") {
  const { tree, content } = renderTree(commands, message, false);
  const input = content.find((element) => element.type === "TextInput")!.props;
  const helper = content.find(
    (element) => element.type === "Text" && element.props.nativeID !== undefined,
  )!.props;
  const status = content.find((element) => element.props.role === "status")!.props;
  expect(status["aria-live"]).toBe("polite");
  const list = content.find((element) => element.type === "FlatList")!.props;
  const rows = (list.data as Command[]).map((item, index) => {
    const row = list.renderItem({ item, index }) as ReactElement<Props>;
    const parts = directElements(row.props.children);
    const button = parts.find((element) => element.type === "Pressable")!.props;
    const [first, ...rest] = directElements(button.children);
    // A pinned row's title is a View holding the name and the pin icon.
    const titleRow = first?.type === "View" ? first : undefined;
    const titleParts = titleRow ? directElements(titleRow.props.children) : [];
    const children = titleRow
      ? [...titleParts.filter((part) => part.type === "Text"), ...rest]
      : [first!, ...rest];
    const texts = children.filter((child) => child.type === "Text");
    const presetView = children.find((child) => child.type === "View");
    const pinWrapper = titleParts.find((part) => part.type === "View");
    const pinIcon = pinWrapper ? directElements(pinWrapper.props.children)[0]?.props : undefined;
    const presetParts = presetView ? elements(presetView.props.children) : [];
    const presetTexts = presetParts.filter((element) => element.type === "Text");
    const iconWrapper = presetParts.find((element) => element.type === "View");
    const preset = presetView
      ? {
          providerIcon: presetParts.find((element) => element.type === "ProviderIcon")?.props,
          icon: presetParts.find((element) => element.type === "Icon")?.props,
          iconWrapper: iconWrapper
            ? {
                ariaHidden: iconWrapper.props["aria-hidden"],
                style: flatStyle(iconWrapper.props.style),
              }
            : undefined,
          texts: presetTexts.map((text) => text.props.children as string),
          ellipsizeModes: presetTexts.map((text) => text.props.ellipsizeMode as string | undefined),
          textStyles: presetTexts.map((text) => flatStyle(text.props.style)),
          lines: presetTexts.map((text) => text.props.numberOfLines as number | undefined),
          lineHeights: presetTexts.map((text) => flatStyle(text.props.style).lineHeight as number),
          style: flatStyle(presetView.props.style),
        }
      : undefined;
    return {
      name: `/${item.name}`,
      label: button.accessibilityLabel as string,
      detail: texts[1]?.props.children as string | undefined,
      preset,
      pin: pinIcon
        ? { icon: pinIcon, ariaHidden: pinWrapper!.props["aria-hidden"] as boolean }
        : undefined,
      /** `numberOfLines` of the name and optional detail. */
      lines: texts.map((text) => text.props.numberOfLines as number),
      /** Explicit `lineHeight` of the name and optional detail. */
      lineHeights: texts.map((text) => flatStyle(text.props.style).lineHeight as number),
      props: button,
      style: row.props.style,
      addArguments: parts.find((element) => element.type === "IconButton")?.props,
    };
  });
  const highlighted = rows
    .filter((row) => row.style.backgroundColor !== "transparent")
    .map((row) => row.name);
  const empty = list.ListEmptyComponent as ReactElement<Props> | null;
  const footer = content.find((element) => element.type === "HoverPressable")?.props;
  const listArea = content.find(
    (element) => element.type === "View" && element.props.style?.flex === 1,
  )!.props;
  const footerArea = content.find(
    (element) => element.type === "View" && element.props.style?.gap === 4,
  )?.props;
  return {
    footer,
    listAreaStyle: listArea.style,
    emptyStyle: empty ? flatStyle(empty.props.style) : null,
    dividerStyle: footerArea ? flatStyle(elements(footerArea.children)[0]!.props.style) : null,
    itemLayout: (index: number) => list.getItemLayout(list.data, index),
    /** Reports the height left for the list and footer, as the wrapper's onLayout does. */
    layoutArea: (height: number) => listArea.onLayout({ nativeEvent: { layout: { height } } }),
    /** Reports the footer's own height. */
    layoutFooter: (height: number) => footerArea!.onLayout({ nativeEvent: { layout: { height } } }),
    rows,
    data: list.data as readonly Command[],
    highlighted,
    input,
    helper,
    query: input.value as string,
    extraData: list.extraData,
    windowSize: list.windowSize,
    empty: empty ? (empty.props.children as string) : null,
    status: status.children as string,
    type: (query: string) => input.onChangeText(query),
    key: (key: string, options: KeyOptions = {}) => {
      const preventDefault = vi.fn();
      input.onKeyPress({ nativeEvent: { key, ...options }, preventDefault });
      return preventDefault.mock.calls.length > 0;
    },
    enter: () => input.onSubmitEditing({ nativeEvent: {} }),
    effects: [...effects],
    layoutEffects: [...layoutEffects],
    /** Reports the list's layout, as FlatList's onLayout does. */
    layout: (height: number) => list.onLayout({ nativeEvent: { layout: { height } } }),
    /** Attaches a list whose scrolls are recorded. */
    attachList: () => {
      const scrollToIndex = vi.fn();
      list.ref.current = { scrollToIndex, getScrollableNode: () => undefined };
      return scrollToIndex;
    },
    /** Attaches a web list scrolled to `scrollTop`, and returns its scrollToOffset calls. */
    attachScrolledList: (scrollTop: number) => {
      const scrollToOffset = vi.fn();
      list.ref.current = {
        scrollToIndex: vi.fn(),
        scrollToOffset,
        getScrollableNode: () => ({ scrollTop }),
      };
      return scrollToOffset.mock.calls;
    },
    /** Closes the picker as Paseo does; `mounted` says whether the search field is still mounted. */
    close: (mounted: boolean) => {
      input.ref.current = mounted ? {} : null;
      tree.props.onOpenChange(false);
    },
  };
}

/** Renders the picker with no runnable commands: a message and a Manage commands button. */
function renderEmpty(catalogEmpty = true) {
  const { tree, content } = renderTree([], "", catalogEmpty);
  const message = content.find(
    (element) => element.type === "Text" && element.props.nativeID !== undefined,
  )!.props;
  const button = content.find((element) => element.type === "Button")!.props;
  return {
    content,
    message,
    button,
    effects: [...effects],
    /** Closes the picker as Paseo does; `mounted` says whether the button is still mounted. */
    close: (mounted: boolean) => {
      button.ref(mounted ? {} : null);
      tree.props.onOpenChange(false);
    },
  };
}

const committed: { deps: readonly unknown[] | undefined; cleanup: void | (() => void) }[] = [];

/** Commits a render: runs its effects whose deps changed, after their old cleanups, like React. */
function commitEffects(rendered: { effects: typeof effects }) {
  rendered.effects.forEach((effect, index) => {
    const previous = committed[index];
    if (previous && sameDeps(previous.deps, effect.deps)) return;
    if (typeof previous?.cleanup === "function") previous.cleanup();
    committed[index] = { deps: effect.deps, cleanup: effect.run() };
  });
}

/** Opens the picker: first render, then its mount effects and the live region's delay. */
function open(commands: readonly Command[], message = "") {
  for (const effect of render(commands, message).effects) effect.run();
  vi.runAllTimers();
  return render(commands, message);
}

beforeEach(() => {
  state.length = 0;
  refs.length = 0;
  memos.length = 0;
  committed.length = 0;
  onPick.mockReset();
  onOpenChange.mockReset();
  onManageCommands.mockReset();
  announce.mockReset();
  platform.OS = "web";
  appliesPresets = false;
  applyingName = undefined;
  vi.useFakeTimers();
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn(() => 1),
  );
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("command picker modal", () => {
  it.each([false, true])(
    "shows the picker's current shortcut in the title, hidden from assistive tech (empty: %s)",
    (empty) => {
      const { tree } = renderTree(empty ? [] : [pickerCmd("review")], "", empty);
      const icon = tree.props.icon;
      expect(icon.props["aria-hidden"]).toBe(true);
      // The host draws the user's binding for the action; no keys are hard-coded here.
      const [badge] = elements(icon.props.children);
      expect(badge!.type).toBe("Shortcut");
      expect(badge!.props.action).toBe("picker.open");
    },
  );

  it("lists pinned commands first with a muted pin icon and a divider before the rest", () => {
    const commands = [
      pickerCmd("audit"),
      { ...pickerCmd("deploy", "Ship it"), pinned: true as const },
      pickerCmd("review"),
    ];
    const opened = open(commands);
    expect(opened.rows.map((row) => row.name)).toEqual(["/deploy", "/audit", "/review"]);
    expect(opened.highlighted).toEqual(["/deploy"]);
    expect(opened.status).toBe("/deploy, Ship it, pinned, 1 of 3");
    const [deploy, audit, review] = opened.rows;
    expect(deploy!.label).toBe("/deploy, Ship it, pinned");
    expect(deploy!.pin).toEqual({
      icon: expect.objectContaining({ name: "Pin", color: "#muted" }),
      ariaHidden: true,
    });
    expect(deploy!.detail).toBe("Ship it");
    expect(deploy!.lines).toEqual([1, 2]);
    expect(audit!.pin).toBeUndefined();
    expect(audit!.label).toBe("/audit");
    // A hairline inside the fixed row height, so layout math is unchanged.
    expect(audit!.style).toMatchObject({ borderTopWidth: 0.5, height: deploy!.style.height });
    expect(deploy!.style).not.toHaveProperty("borderTopWidth");
    expect(review!.style).not.toHaveProperty("borderTopWidth");

    // Searching keeps match order and the icon, without the divider.
    opened.type("e");
    const searched = render(commands);
    expect(searched.rows.map((row) => row.name)).toEqual(["/deploy", "/review"]);
    expect(searched.rows[0]!.pin).toBeDefined();
    expect(searched.rows.some((row) => "borderTopWidth" in row.style)).toBe(false);
  });

  it("keeps the implicitly highlighted first result when a catalog update reorders matches", () => {
    const opened = open([pickerCmd("beta", "Second"), pickerCmd("gamma")]);
    expect(opened.highlighted).toEqual(["/beta"]);
    expect(opened.status).toBe("/beta, Second, 1 of 2");

    const updated = render([pickerCmd("alpha"), pickerCmd("beta", "Second"), pickerCmd("gamma")]);
    expect(updated.rows.map((row) => row.name)).toEqual(["/alpha", "/beta", "/gamma"]);
    expect(updated.highlighted).toEqual(["/beta"]);
    expect(updated.status).toBe("/beta, Second, 2 of 3");
    updated.enter();
    expect(onPick).toHaveBeenCalledExactlyOnceWith("beta", undefined);
  });

  it("keeps a navigated highlight by name across catalog updates", () => {
    const commands = [pickerCmd("audit"), pickerCmd("review"), pickerCmd("scan")];
    open(commands).key("ArrowDown");
    expect(render(commands).highlighted).toEqual(["/review"]);

    const updated = render([
      pickerCmd("add"),
      pickerCmd("audit"),
      pickerCmd("review", "Review changes"),
      pickerCmd("scan"),
    ]);
    expect(updated.highlighted).toEqual(["/review"]);
    expect(updated.status).toBe("/review, Review changes, 3 of 4");
    updated.key("ArrowDown");
    expect(
      render([pickerCmd("add"), pickerCmd("audit"), pickerCmd("review"), pickerCmd("scan")])
        .highlighted,
    ).toEqual(["/scan"]);
  });

  it("does not retarget Enter when the highlighted command disappears, until fresh navigation", () => {
    open([pickerCmd("audit"), pickerCmd("review"), pickerCmd("scan")]).key("ArrowDown");
    const remaining = [pickerCmd("audit"), pickerCmd("scan")];

    const removed = render(remaining);
    expect(removed.highlighted).toEqual([]);
    expect(removed.status).toBe(
      "/review is no longer available. 2 commands. Use the arrow keys to choose one.",
    );
    removed.enter();
    expect(onPick).not.toHaveBeenCalled();

    // Still nothing highlighted on later renders, even if the command comes back.
    expect(
      render([pickerCmd("audit"), pickerCmd("review"), pickerCmd("scan")]).highlighted,
    ).toEqual([]);

    render(remaining).key("ArrowUp");
    const navigated = render(remaining);
    expect(navigated.highlighted).toEqual(["/scan"]);
    expect(navigated.status).toBe("/scan, 2 of 2");
    navigated.enter();
    expect(onPick).toHaveBeenCalledExactlyOnceWith("scan", undefined);
  });

  it("still picks a clicked row while nothing is highlighted", () => {
    open([pickerCmd("audit"), pickerCmd("review")]).key("ArrowDown");
    const removed = render([pickerCmd("audit")]);
    expect(removed.highlighted).toEqual([]);
    removed.rows[0]!.props.onPress();
    expect(onPick).toHaveBeenCalledExactlyOnceWith("audit", undefined);
  });

  it("highlights the first match when a catalog update fills a search that matched nothing", () => {
    open([pickerCmd("audit")]).type("deploy");
    expect(render([pickerCmd("audit")]).highlighted).toEqual([]);

    const added = render([pickerCmd("audit"), pickerCmd("deploy")]);
    expect(added.highlighted).toEqual(["/deploy"]);
    expect(added.status).toBe("/deploy, 1 of 1");
    added.enter();
    expect(onPick).toHaveBeenCalledExactlyOnceWith("deploy", undefined);
  });

  it.each(MODIFIERS)("leaves ArrowUp and ArrowDown alone with %s", (_, options) => {
    const commands = [pickerCmd("audit"), pickerCmd("review")];
    const opened = open(commands);
    expect(opened.key("ArrowDown", options)).toBe(false);
    expect(opened.key("ArrowUp", options)).toBe(false);
    expect(render(commands).highlighted).toEqual(["/audit"]);
  });

  it("highlights the first result of a new query and reports empty results", () => {
    const commands = [
      pickerCmd("audit"),
      pickerCmd("review", "Find bugs"),
      pickerCmd("scan", "Scan for bugs"),
    ];
    open(commands).key("ArrowUp");
    expect(render(commands).highlighted).toEqual(["/scan"]);

    render(commands).type("bugs");
    const filtered = render(commands);
    expect(filtered.rows.map((row) => row.name)).toEqual(["/review", "/scan"]);
    expect(filtered.highlighted).toEqual(["/review"]);

    filtered.type("nothing");
    const empty = render(commands);
    expect(empty.rows).toEqual([]);
    expect(empty.empty).toBe("No matching commands.");
    expect(empty.status).toBe("No matching commands.");
    empty.enter();
    expect(onPick).not.toHaveBeenCalled();

    // With a space, the query might be meant as `/name arguments`.
    empty.type("no such command");
    const spaced = render(commands);
    expect(spaced.empty).toBe(
      "No matching commands. To add arguments, start with /name, like /review src.",
    );
    expect(spaced.status).toBe(
      "No matching commands. To add arguments, start with /name, like /review src.",
    );

    spaced.type("");
    const cleared = render(commands);
    expect(cleared.highlighted).toEqual(["/audit"]);
    expect(cleared.status).toBe("/audit, 1 of 3");
  });

  it("names each row with its description unless the description only repeats the name", () => {
    const opened = open([
      pickerCmd("audit"),
      pickerCmd("review", "  Find\n  bugs "),
      pickerCmd("scan", "scan"),
    ]);
    expect(opened.rows.map((row) => row.label)).toEqual(["/audit", "/review, Find bugs", "/scan"]);
  });

  it("renders a few screens of rows, not FlatList's default 21", () => {
    expect(render([pickerCmd("audit")]).windowSize).toBe(5);
  });

  it("parses each typed query once, and not again for renders that keep it", () => {
    const commands = [pickerCmd("audit"), pickerCmd("review"), pickerCmd("scan")];
    const opened = open(commands);
    const parses = vi.mocked(parsePickerQuery);
    parses.mockClear();
    opened.type("re");
    expect(render(commands).highlighted).toEqual(["/review"]);
    // A later render that keeps the query (and the catalog) reuses the parse.
    const typed = render(commands);
    expect(typed.highlighted).toEqual(["/review"]);
    expect(parses.mock.calls.map(([, query]) => query)).toEqual(["re"]);
    parses.mockClear();
    typed.type("/scan x");
    expect(render(commands).highlighted).toEqual(["/scan"]);
    expect(parses.mock.calls.map(([, query]) => query)).toEqual(["/scan x"]);
  });

  describe("presets", () => {
    const withPresets: Command[] = [
      pickerCmd("audit", "Audit code"),
      {
        ...pickerCmd("review", "Find bugs"),
        preset: {
          values: { provider: "mock", model: "ten-second-stream", mode: "m", thinking: "high" },
          errors: [],
        },
      },
      {
        ...pickerCmd("provider-only"),
        preset: { values: { provider: "mock" }, errors: [] },
      },
      {
        ...pickerCmd("scan"),
        preset: {
          values: { model: "x" },
          errors: [{ field: "provider", message: "paseo-provider is required for a preset" }],
        },
      },
    ];

    it("in a draft, renders a dedicated preset line with provider icon and bare tokens", () => {
      appliesPresets = true;
      const opened = open(withPresets);
      expect(opened.rows.map((row) => row.label)).toEqual([
        "/audit, Audit code",
        "/review, Find bugs, preset: mock/ten-second-stream, mode m, thinking high",
        "/provider-only, preset: mock",
        "/scan, Preset has errors",
      ]);
      expect(opened.rows[0]!.preset).toBeUndefined();
      expect(opened.rows[0]!.detail).toBe("Audit code");
      expect(opened.rows[0]!.lines).toEqual([1, 2]);

      expect(opened.rows[1]!.detail).toBe("Find bugs");
      expect(opened.rows[1]!.lines).toEqual([1, 1]);
      expect(opened.rows[1]!.preset).toMatchObject({
        providerIcon: { provider: "mock", size: 14, color: "#muted" },
        icon: undefined,
        iconWrapper: { ariaHidden: true, style: { flexShrink: 0 } },
        texts: ["mock/ten-second-stream", "·", "m", "·", "high"],
        ellipsizeModes: ["middle", undefined, undefined, undefined, undefined],
        textStyles: [
          { color: "#muted", flexShrink: 1, minWidth: 0 },
          { color: "#muted", flexShrink: 0 },
          { color: "#muted", flexShrink: 0, maxWidth: "35%" },
          { color: "#muted", flexShrink: 0 },
          { color: "#muted", flexShrink: 0, maxWidth: "35%" },
        ],
        lines: [1, undefined, 1, undefined, 1],
        style: { flexDirection: "row", minWidth: 0 },
      });

      expect(opened.rows[2]!.detail).toBeUndefined();
      expect(opened.rows[2]!.lines).toEqual([1]);
      expect(opened.rows[2]!.preset).toMatchObject({
        providerIcon: { provider: "mock", size: 14, color: "#muted" },
        icon: undefined,
        iconWrapper: { ariaHidden: true, style: { flexShrink: 0 } },
        texts: ["mock"],
        ellipsizeModes: ["middle"],
        textStyles: [{ color: "#muted", flexShrink: 1, minWidth: 0 }],
        lines: [1],
      });

      expect(opened.rows[3]!.detail).toBeUndefined();
      expect(opened.rows[3]!.preset).toMatchObject({
        providerIcon: undefined,
        icon: { name: "TriangleAlert", size: 14, color: "#danger" },
        iconWrapper: { ariaHidden: true, style: { flexShrink: 0 } },
        texts: ["Preset has errors"],
        textStyles: [{ color: "#danger", flexShrink: 1, minWidth: 0 }],
        lines: [1],
        style: { flexDirection: "row", minWidth: 0 },
      });

      expect(opened.helper.children).toBe("Press Tab to add arguments.");
      opened.type("/review x");
      const argsView = render(withPresets);
      expect(argsView.status).toBe(
        "/review selected, preset: mock/ten-second-stream, mode m, thinking high. Type arguments, then press Enter.",
      );
      expect(argsView.rows[0]!.detail).toBe("Arguments: x");
      expect(argsView.rows[0]!.lines).toEqual([1, 1]);
      expect(argsView.rows[0]!.preset?.texts).toEqual([
        "mock/ten-second-stream",
        "·",
        "m",
        "·",
        "high",
      ]);
    });

    it("gives a lone mode or thinking token more room than two sharing the row", () => {
      appliesPresets = true;
      const opened = open([
        {
          ...pickerCmd("yolo"),
          preset: { values: { provider: "claude", mode: "bypassPermissions" }, errors: [] },
        },
      ]);
      expect(opened.rows[0]!.preset).toMatchObject({
        texts: ["claude", "·", "bypassPermissions"],
        textStyles: [
          { flexShrink: 1, minWidth: 0 },
          { flexShrink: 0 },
          { flexShrink: 0, maxWidth: "60%" },
        ],
      });
    });

    it("in a draft, handles partial presets (mode without model, thinking without mode)", () => {
      appliesPresets = true;
      const partial: Command[] = [
        {
          ...pickerCmd("mode-only"),
          preset: { values: { provider: "mock", mode: "plan" }, errors: [] },
        },
        {
          ...pickerCmd("thinking-only"),
          preset: { values: { provider: "mock", model: "m", thinking: "high" }, errors: [] },
        },
      ];
      const opened = open(partial);
      expect(opened.rows[0]!.preset?.texts).toEqual(["mock", "·", "plan"]);
      expect(opened.rows[1]!.preset?.texts).toEqual(["mock/m", "·", "high"]);
    });

    it("in a running agent, explains skipped presets only in the helper", () => {
      const opened = open(withPresets);
      expect(opened.rows.map((row) => [row.label, row.preset])).toEqual([
        ["/audit, Audit code", undefined],
        ["/review, Find bugs", undefined],
        ["/provider-only", undefined],
        ["/scan", undefined],
      ]);
      expect(opened.rows[1]!.lines).toEqual([1, 2]);
      expect(opened.helper.children).toBe(
        "Press Tab to add arguments. Presets skipped in existing agents.",
      );
      opened.type("/review x");
      expect(render(withPresets).status).toBe(
        "/review selected. Type arguments, then press Enter.",
      );
    });

    it("keeps less context before the match in a one-line row", () => {
      appliesPresets = true;
      const template = `${"alphabet ".repeat(30)}needle${" tail".repeat(60)}`;
      const commands = [
        { ...pickerCmd("plain"), template },
        { ...pickerCmd("preset"), template, preset: { values: { provider: "mock" }, errors: [] } },
      ];
      open(commands).type("needle");
      const rows = render(commands).rows;
      expect(rows.map((row) => row.lines)).toEqual([
        [1, 2],
        [1, 1],
      ]);
      expect(rows[0]!.detail).toMatch(/^…(alphabet ){3}needle tail/);
      expect(rows[1]!.detail).toMatch(/^…alphabet needle tail/);
    });

    it.each([
      [false, 2],
      [true, 1],
    ])(
      "shows a template excerpt for template-only matches (draft presets: %s)",
      (draft, detailLines) => {
        appliesPresets = draft;
        const commands = [
          { ...pickerCmd("audit", "Look for bugs"), template: "Check  error\nhandling paths" },
          {
            ...pickerCmd("review", "Error handling review"),
            template: "Do it",
            preset: { values: { provider: "mock" }, errors: [] },
          },
          {
            ...pickerCmd("scan", "Scan"),
            template: "Scan error handling",
            preset: { values: { provider: "mock" }, errors: [] },
          },
        ];
        open(commands).type("error  handling");
        const rows = render(commands).rows;
        expect(rows.map((row) => row.name)).toEqual(["/review", "/audit", "/scan"]);
        expect(rows.map((row) => row.detail)).toEqual([
          "Error handling review",
          "Check error handling paths",
          "Scan error handling",
        ]);
        const preset = draft ? ", preset: mock" : "";
        expect(rows.map((row) => row.label)).toEqual([
          `/review, Error handling review${preset}`,
          "/audit, Look for bugs, matches template",
          `/scan, Scan, matches template${preset}`,
        ]);
        expect(rows[1]!.lines).toEqual([1, 2]);
        expect(rows[2]!.lines).toEqual([1, detailLines]);
        expect(render(commands).status).toBe(`/review, Error handling review${preset}, 1 of 3`);
        render(commands).key("ArrowDown");
        expect(render(commands).status).toBe("/audit, Look for bugs, matches template, 2 of 3");
      },
    );

    it("omits the detail line in search mode when description is blank, but shows arguments mode", () => {
      const commands = [pickerCmd("audit"), pickerCmd("review", "   ")];
      const opened = open(commands);
      expect(opened.rows.map((row) => [row.detail, row.lines])).toEqual([
        [undefined, [1]],
        [undefined, [1]],
      ]);
      opened.type("/audit ");
      expect(render(commands).rows[0]!.detail).toBe("No arguments");
      render(commands).type("/audit check this");
      expect(render(commands).rows[0]!.detail).toBe("Arguments: check this");
    });
  });

  it.each([
    ["web", true, true],
    // Paseo hid the picker's panel and removed the content first; refocusing would reopen the tab.
    ["web", false, false],
    ["ios", false, true],
    ["android", false, true],
  ])(
    "on %s with the search field mounted=%s, closes with restoreFocus=%s",
    (os, mounted, restoreFocus) => {
      platform.OS = os;
      open([pickerCmd("audit")]).close(mounted);
      expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false, { restoreFocus });
    },
  );

  it("exposes state through a polite status region, not row selection", () => {
    const web = open([pickerCmd("audit"), pickerCmd("review")]);
    expect(web.rows.map((row) => row.props)).toEqual([
      expect.not.objectContaining({ "aria-selected": expect.anything() }),
      expect.not.objectContaining({ "aria-selected": expect.anything() }),
    ]);
    expect(web.rows.map((row) => row.props.accessibilityRole)).toEqual(["button", "button"]);
    expect(web.status).toBe("/audit, 1 of 2");
    expect(announce).not.toHaveBeenCalled();
  });

  it.each(["web", "android"])(
    "mounts the %s status region empty, then announces the initial highlight",
    (os) => {
      platform.OS = os;
      const commands = [pickerCmd("audit"), pickerCmd("review")];
      const mounted = render(commands);
      expect(mounted.status).toBe("");
      expect(mounted.highlighted).toEqual(["/audit"]);

      for (const effect of mounted.effects) effect.run();
      expect(render(commands).status).toBe("");
      vi.advanceTimersByTime(100);
      const populated = render(commands);
      expect(populated.status).toBe("/audit, 1 of 2");

      // Later changes update the same region directly.
      populated.key("ArrowDown");
      expect(render(commands).status).toBe("/review, 2 of 2");
      expect(announce).not.toHaveBeenCalled();
    },
  );

  it("cancels the pending first message when the picker closes first", () => {
    const mounted = render([pickerCmd("audit")]);
    const cleanups = mounted.effects.map((effect) => effect.run());
    for (const cleanup of cleanups) cleanup?.();
    vi.runAllTimers();
    expect(render([pickerCmd("audit")]).status).toBe("");
  });

  it.each(["ios", "android"])(
    "doesn't mention arrow keys on %s, where the search field can't report them",
    (os) => {
      platform.OS = os;
      // Highlight /review (as a hardware keyboard on web would), then remove its file.
      open([pickerCmd("audit"), pickerCmd("review"), pickerCmd("scan")]).key("ArrowDown");
      expect(render([pickerCmd("audit"), pickerCmd("scan")]).status).toBe(
        "/review is no longer available. 2 commands. Tap one to choose it.",
      );
    },
  );

  it("announces directly on iOS, where live regions aren't read", () => {
    platform.OS = "ios";
    const mounted = render([pickerCmd("audit"), pickerCmd("review")]);
    expect(mounted.status).toBe("/audit, 1 of 2");
    for (const effect of mounted.effects) effect.run();
    expect(announce).toHaveBeenCalledExactlyOnceWith("/audit, 1 of 2");
  });

  describe("arguments", () => {
    const commands = [pickerCmd("audit"), pickerCmd("review", "Find bugs"), pickerCmd("scan")];

    it("narrows to the named command and passes the typed arguments raw, even when empty", () => {
      open(commands).type("/review  look at\n  this ");
      const typed = render(commands);
      expect(typed.rows.map((row) => row.name)).toEqual(["/review"]);
      expect(typed.highlighted).toEqual(["/review"]);
      expect(typed.rows[0]!.detail).toBe("Arguments: look at this");
      expect(typed.rows[0]!.label).toBe("/review, arguments: look at this");
      expect(typed.rows[0]!.addArguments).toBeUndefined();
      typed.enter();
      expect(onPick).toHaveBeenLastCalledWith("review", "look at\n  this");
      typed.rows[0]!.props.onPress();
      expect(onPick).toHaveBeenLastCalledWith("review", "look at\n  this");

      typed.type("/review ");
      const bare = render(commands);
      expect(bare.rows[0]!.detail).toBe("No arguments");
      expect(bare.rows[0]!.label).toBe("/review, no arguments");
      bare.enter();
      expect(onPick).toHaveBeenLastCalledWith("review", "");
    });

    it("caps long arguments in the row label", () => {
      open(commands).type(`/review ${"x".repeat(100)}`);
      const { label } = render(commands).rows[0]!;
      expect(label).toBe(`/review, arguments: ${"x".repeat(79)}…`);
      expect(label).toMatch(/^\/review(,|$)/);
    });

    it("highlights the command when `/name arguments` is pasted", () => {
      open(commands).key("ArrowDown");
      render(commands).type("/scan from the clipboard");
      const pasted = render(commands);
      expect(pasted.highlighted).toEqual(["/scan"]);
      expect(pasted.status).toBe("/scan selected. Type arguments, then press Enter.");
    });

    it("does nothing on Enter without a highlight, while a row press still works", () => {
      const withReview = [pickerCmd("audit"), pickerCmd("review")];
      open(withReview).type("/review x");
      // A command removed and re-added while in arguments mode stays unhighlighted until navigation.
      const removed = render([pickerCmd("audit")]);
      expect(removed.rows).toEqual([]);
      expect(removed.status).toBe("/review is no longer available. No matching commands.");
      const restored = render(withReview);
      expect(restored.highlighted).toEqual([]);
      expect(restored.status).toBe("1 command. Use the arrow keys to choose one.");
      restored.enter();
      expect(onPick).not.toHaveBeenCalled();
      restored.rows[0]!.props.onPress();
      expect(onPick).toHaveBeenCalledExactlyOnceWith("review", "x");
      restored.key("ArrowDown");
      expect(render(withReview).highlighted).toEqual(["/review"]);
    });

    it("completes the highlighted name with Tab on web", () => {
      const opened = open(commands);
      opened.key("ArrowDown");
      expect(render(commands).key("Tab")).toBe(true);
      const completed = render(commands);
      expect(completed.query).toBe("/review ");
      expect(completed.highlighted).toEqual(["/review"]);
      expect(completed.status).toBe("/review selected. Type arguments, then press Enter.");
      // Already in arguments mode: Tab moves focus as usual.
      expect(completed.key("Tab")).toBe(false);
      expect(render(commands).query).toBe("/review ");
    });

    it.each(MODIFIERS)("leaves Tab alone with %s", (_, options) => {
      expect(open(commands).key("Tab", options)).toBe(false);
      expect(render(commands).query).toBe("");
    });

    it("leaves Tab alone with no highlight", () => {
      open(commands).type("nothing");
      expect(render(commands).key("Tab")).toBe(false);
      expect(render(commands).query).toBe("nothing");
    });

    it.each(["ios", "android"])("leaves Tab alone on %s", (os) => {
      platform.OS = os;
      expect(open(commands).key("Tab")).toBe(false);
      expect(render(commands).query).toBe("");
    });

    it.each([0, 1])(
      "adds arguments with → on row %i, moving the highlight and focusing the search",
      (index) => {
        const opened = open(commands);
        const focus = vi.fn();
        opened.input.ref.current = { focus };
        expect(opened.rows.map((row) => row.addArguments?.label)).toEqual([
          "Add arguments to /audit",
          "Add arguments to /review",
          "Add arguments to /scan",
        ]);
        expect(opened.rows[index]!.addArguments!.name).toBe("ArrowRight");
        opened.rows[index]!.addArguments!.onPress();
        const added = render(commands);
        const name = commands[index]!.name;
        expect(added.query).toBe(`/${name} `);
        expect(added.highlighted).toEqual([`/${name}`]);
        expect(added.status).toBe(`/${name} selected. Type arguments, then press Enter.`);
        expect(focus).toHaveBeenCalledOnce();
      },
    );

    it.each([
      ["/explicit x", "", "Arguments: [file] [focus]."],
      ["/explicit x", "fix it", "Arguments: [file] [focus]. Your message will be replaced."],
      ["/pair ", "", "Arguments: [arg1] [arg2…]."],
      ["/pair a b", "fix it", "Arguments: [arg1] [arg2…]. Your message will be replaced."],
      ["/single ", "", "Arguments are optional."],
      ["/dotted ", "", "Arguments: [file]..."],
      ["/dotted ", "fix it", "Arguments: [file]... Your message will be replaced."],
      ["/asking ", "", "Arguments: which file?"],
      ["/long ", "", `Arguments: ${"[file] ".repeat(11)}[f…`],
      ["/long ", "fix it", `Arguments: ${"[file] ".repeat(11)}[f… Your message will be replaced.`],
    ])("in arguments mode for %j with message %j, shows %j", (query, message, text) => {
      const hinted = [
        { ...pickerCmd("explicit"), template: "Review $1 $2", argumentHint: "[file]  [focus]" },
        { ...pickerCmd("dotted"), template: "Fix $1", argumentHint: "[file]..." },
        { ...pickerCmd("asking"), template: "Fix $1", argumentHint: "which file?" },
        { ...pickerCmd("long"), template: "Fix $1", argumentHint: "[file] ".repeat(20).trim() },
        { ...pickerCmd("pair"), template: "Compare $1 with $2" },
        { ...pickerCmd("single"), template: "Fix $1" },
      ];
      open(hinted, message).type(query);
      expect(render(hinted, message).helper.children).toBe(text);
    });

    it.each([
      ["web", false],
      ["ios", true],
      ["android", true],
    ])("on %s, → is focusable=%s", (os, focusable) => {
      platform.OS = os;
      expect(open(commands).rows.map((row) => row.addArguments?.focusable)).toEqual([
        focusable,
        focusable,
        focusable,
      ]);
    });

    it.each([
      ["web", "", "", "Press Tab to add arguments."],
      ["web", "   ", "", "Press Tab to add arguments."],
      ["ios", "", "", "Tap the arrow next to a command to add arguments."],
      ["android", " ", "", "Tap the arrow next to a command to add arguments."],
      ["web", "fix it", "", "Picking a command uses your message as its arguments."],
      ["ios", "fix it", "", "Picking a command uses your message as its arguments."],
      ["web", "", "/review x", "Arguments are optional."],
      ["web", " \n", "/review x", "Arguments are optional."],
      ["web", "fix it", "/review x", "Arguments are optional. Your message will be replaced."],
      ["android", "fix it", "/review ", "Arguments are optional. Your message will be replaced."],
    ])(
      "on %s with message %j and query %j, describes the search field as %j",
      (os, message, query, text) => {
        platform.OS = os;
        open(commands, message).type(query);
        const rendered = render(commands, message);
        expect(rendered.helper.children).toBe(text);
        expect(rendered.helper.nativeID).toBe(":helper:");
        if (os === "web") {
          expect(rendered.input["aria-describedby"]).toBe(":helper:");
          expect(rendered.input.accessibilityHint).toBeUndefined();
        } else {
          expect(rendered.input["aria-describedby"]).toBeUndefined();
          expect(rendered.input.accessibilityHint).toBe(text);
        }
      },
    );

    it("mentions a message to be replaced in the arguments-mode status", () => {
      open(commands, "fix it").type("/scan x");
      expect(render(commands, "fix it").status).toBe(
        "/scan selected. Type arguments, then press Enter. Your message will be replaced.",
      );
      platform.OS = "android";
      expect(render(commands, "fix it").status).toBe(
        "/scan selected. Type arguments, then tap /scan. Your message will be replaced.",
      );
    });

    it("clears the highlight when a catalog update turns a search into arguments", () => {
      const change = [pickerCmd("review-change")];
      const pair = [pickerCmd("review"), pickerCmd("review-change")];
      open(change, "keep my message").type("/review ");
      expect(render(change, "keep my message").highlighted).toEqual(["/review-change"]);

      // Once /review exists, `/review ` means it with no arguments, which would replace the message.
      const flipped = render(pair, "keep my message");
      expect(flipped.rows.map((row) => row.name)).toEqual(["/review"]);
      expect(flipped.highlighted).toEqual([]);
      expect(flipped.status).toBe("1 command. Use the arrow keys to choose one.");
      flipped.enter();
      expect(render(pair, "keep my message").highlighted).toEqual([]);
      expect(onPick).not.toHaveBeenCalled();

      render(pair, "keep my message").key("ArrowDown");
      const navigated = render(pair, "keep my message");
      expect(navigated.highlighted).toEqual(["/review"]);
      navigated.enter();
      expect(onPick).toHaveBeenCalledExactlyOnceWith("review", "");
    });

    it("clears the highlight when a catalog update turns arguments into a search", () => {
      const pair = [pickerCmd("review"), pickerCmd("review-change")];
      const change = [pickerCmd("review-change")];
      open(pair, "keep my message").type("/review ");
      expect(render(pair, "keep my message").highlighted).toEqual(["/review"]);

      // Without /review, `/review ` searches again, and a pick would use the message as arguments.
      const flipped = render(change, "keep my message");
      expect(flipped.rows.map((row) => row.name)).toEqual(["/review-change"]);
      expect(flipped.highlighted).toEqual([]);
      expect(flipped.status).toBe(
        "/review is no longer available. 1 command. Use the arrow keys to choose one.",
      );
      flipped.enter();
      expect(onPick).not.toHaveBeenCalled();
    });

    it("doesn't highlight a flipped query that had nothing highlighted", () => {
      const audit = [pickerCmd("audit")];
      const both = [pickerCmd("audit"), pickerCmd("review")];
      open(audit).type("/review x");
      expect(render(audit).highlighted).toEqual([]);

      render(both);
      const flipped = render(both);
      expect(flipped.rows.map((row) => row.name)).toEqual(["/review"]);
      expect(flipped.highlighted).toEqual([]);
      flipped.enter();
      expect(onPick).not.toHaveBeenCalled();
    });

    it("keeps the row data while typing arguments, so the list isn't scrolled again", () => {
      open(commands).type("/scan a");
      const before = render(commands);
      before.type("/scan ab");
      const after = render(commands, "unrelated");
      expect(after.data).toBe(before.data);
      // New extra data re-renders the rows with the new arguments.
      expect(after.extraData).not.toBe(before.extraData);
      expect(after.rows[0]!.detail).toBe("Arguments: ab");
    });
  });
  describe("while a preset is applying", () => {
    const commands = [pickerCmd("audit"), pickerCmd("review", "Find bugs"), pickerCmd("scan")];
    const PROGRESS = "Applying /review…";
    /** Opens the picker, types `query`, then renders it with `/review`'s preset being applied. */
    function applying(query = "") {
      open(commands).type(query);
      const idle = render(commands);
      applyingName = "review";
      return { idle, busy: render(commands) };
    }

    it("shows and announces progress, and disables everything but dismissal", () => {
      const { idle, busy } = applying("re");
      expect(busy.helper.children).toBe(PROGRESS);
      expect(busy.status).toBe(PROGRESS);
      expect(busy.query).toBe("re");
      expect(busy.input.editable).toBe(false);
      expect(busy.rows.map((row) => row.name)).toEqual(idle.rows.map((row) => row.name));
      for (const row of busy.rows) {
        expect(row.props.disabled).toBe(true);
        expect(row.props.accessibilityState).toEqual({ disabled: true });
        expect(row.addArguments!.disabled).toBe(true);
      }
      expect(busy.footer!.disabled).toBe(true);
      // FlatList re-renders its rows only when this changes.
      expect(busy.extraData).not.toBe(idle.extraData);

      busy.close(true);
      expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false, { restoreFocus: true });
    });

    it("ignores typing, picks, arrows, and Tab completion, but lets Tab move focus", () => {
      const { idle, busy } = applying("re");
      busy.type("scan");
      busy.enter();
      busy.rows[0]!.props.onPress();
      busy.rows[0]!.addArguments!.onPress();
      expect(["ArrowDown", "ArrowUp", "Tab"].map((key) => busy.key(key))).toEqual([
        false,
        false,
        false,
      ]);
      expect(onPick).not.toHaveBeenCalled();
      const after = render(commands);
      expect(after.query).toBe("re");
      expect(after.highlighted).toEqual(idle.highlighted);
    });

    it("keeps the search and progress when the last command disappears", () => {
      applying("re");
      const emptied = render([]);
      expect(emptied.query).toBe("re");
      expect(emptied.helper.children).toBe(PROGRESS);
      expect(emptied.status).toBe(PROGRESS);
      expect(emptied.rows).toEqual([]);
      expect(emptied.empty).toBeNull();
      // Once it's no longer busy, the usual empty state takes over.
      applyingName = undefined;
      expect(renderEmpty().button.label).toBe("Manage commands");
    });

    it("works as before once it's no longer applying", () => {
      const { idle } = applying("re");
      applyingName = undefined;
      const after = render(commands);
      expect(after.helper.children).toBe(idle.helper.children);
      expect(after.status).toBe(idle.status);
      expect(after.input.editable).toBe(true);
      expect(after.rows[0]!.props.disabled).toBe(false);
      expect(after.rows[0]!.addArguments!.disabled).toBe(false);
      expect(after.footer!.disabled).toBe(false);
      after.enter();
      expect(onPick).toHaveBeenCalledExactlyOnceWith("review", undefined);
    });

    it.each([
      { os: "web", focuses: 1 },
      { os: "ios", focuses: 0 },
    ])("on $os, moves focus from a clicked row to the search field: $focuses", (row) => {
      platform.OS = row.os;
      const { idle, busy } = applying();
      const focus = vi.fn();
      busy.input.ref.current = { focus };
      commitEffects(idle);
      focus.mockClear();
      commitEffects(busy);
      expect(focus).toHaveBeenCalledTimes(row.focuses);
    });

    it("announces directly on iOS and describes the field there", () => {
      platform.OS = "ios";
      const { busy } = applying();
      expect(busy.input.accessibilityHint).toBe(PROGRESS);
      commitEffects(busy);
      expect(announce).toHaveBeenLastCalledWith(PROGRESS);
    });
  });

  describe("manage commands", () => {
    const commands = [pickerCmd("audit"), pickerCmd("review")];
    const geometryCommands: Command[] = [
      pickerCmd("audit", "Audit the repo"),
      {
        ...pickerCmd("review", "Review changes"),
        preset: { values: { provider: "mock", model: "m", mode: "plan" }, errors: [] },
      },
    ];

    it.each([
      ["search", ""],
      ["arguments", "/review the diff"],
      ["no-match search", "zzz"],
    ])("shows the footer in %s mode and opens settings from it", (_mode, query) => {
      render(commands).type(query);
      const shown = render(commands);
      expect(shown.footer?.accessibilityLabel).toBe("Manage commands");
      // The visible text already says it, so hovering shows no tooltip.
      expect(shown.footer?.title).toBeUndefined();
      shown.footer!.onPress();
      expect(onManageCommands).toHaveBeenCalledOnce();
      expect(onPick).not.toHaveBeenCalled();
    });

    it("renders the footer below a shrinkable list instead of the empty-state button", () => {
      const { content } = renderTree(commands, "", false);
      expect(content.some((element) => element.type === "Button")).toBe(false);
      const list = content.find((element) => element.type === "FlatList")!.props;
      expect(list.style).toEqual({ flex: 1, minHeight: 0 });
      const listIndex = content.findIndex((element) => element.type === "FlatList");
      const footerIndex = content.findIndex((element) => element.type === "HoverPressable");
      expect(footerIndex).toBeGreaterThan(listIndex);
    });

    it("wraps details to two lines (or one above a preset) and bleeds rows and the footer to the title's edge", () => {
      // Paseo caps the desktop card at 520px, so one line truncates most descriptions.
      appliesPresets = true;
      const shown = open(geometryCommands);
      expect(shown.listAreaStyle.marginHorizontal).toBe(-12);
      // Everything in the bled area pads its text back to the title's edge; the divider stays
      // as wide as the search field.
      expect(shown.rows[0]!.props.style.paddingHorizontal).toBe(12);
      expect(shown.footer!.style.paddingHorizontal).toBe(12);
      expect(shown.dividerStyle!.marginHorizontal).toBe(12);
      expect(shown.rows.map((row) => row.lines)).toEqual([
        [1, 2],
        [1, 1],
      ]);
      // Explicit line heights keep the text (18 + 2 × 16) inside the fixed row on any font.
      expect(shown.rows.map((row) => row.lineHeights)).toEqual([
        [18, 16],
        [18, 16],
      ]);
      expect(shown.rows[1]!.preset!.providerIcon!.size).toBe(14);
      expect(shown.rows[1]!.preset!.lineHeights).toEqual([16, 16, 16]);
      expect(shown.rows[1]!.preset!.style.height).toBeUndefined();
      expect(shown.rows[0]!.style.height).toBe(64);
      expect(shown.rows[1]!.style.height).toBe(64);
      expect(shown.itemLayout(1)).toEqual({ length: 64, offset: 64, index: 1 });
      shown.type("/audit a long argument");
      expect(render(geometryCommands).rows.map((row) => [row.detail, row.lines])).toEqual([
        ["Arguments: a long argument", [1, 2]],
      ]);
      render(geometryCommands).type("zzz");
      const none = render(geometryCommands);
      expect(none.empty).toBe("No matching commands.");
      expect(none.emptyStyle!.paddingHorizontal).toBe(12);
    });

    it("sizes rows and line heights from the Interface size and re-checks the highlight", () => {
      const defaults = pickerTheme;
      appliesPresets = true;
      try {
        open(geometryCommands);
        const keepVisible = () => layoutEffects.at(-1)!.deps;
        const before = keepVisible();
        pickerTheme = {
          colors: { foregroundMuted: "#muted", statusDanger: "#danger" },
          fontSize: { base: 21, sm: 18 },
        } as Theme;
        const large = render(geometryCommands);
        expect(large.rows.map((row) => row.lineHeights)).toEqual([
          [27, 24],
          [27, 24],
        ]);
        expect(large.rows[1]!.preset!.providerIcon!.size).toBe(21);
        expect(large.rows[1]!.preset!.lineHeights).toEqual([24, 24, 24]);
        expect(large.rows[1]!.preset!.style.height).toBeUndefined();
        expect(large.rows[0]!.style.height).toBe(89);
        expect(large.rows[1]!.style.height).toBe(89);
        expect(large.itemLayout(1)).toEqual({ length: 89, offset: 89, index: 1 });
        // The web keep-visible effect runs again for a live size change.
        expect(keepVisible()).not.toEqual(before);
      } finally {
        pickerTheme = defaults;
      }
    });

    describe("footer room", () => {
      // Rows are 64 tall at fontScale 1, and the list and footer are 16 apart.
      it.each([
        ["web", 121],
        ["ios", 129],
        ["android", 129],
      ])(
        "on %s, keeps the footer down to a list area of %i before the footer measures itself",
        (os, fits) => {
          platform.OS = os;
          const opened = open(commands);
          expect(opened.footer).toBeDefined();
          opened.layoutArea(fits);
          expect(render(commands).footer).toBeDefined();
          opened.layoutArea(fits - 1);
          const tight = render(commands);
          expect(tight.footer).toBeUndefined();
          expect(tight.rows.map((row) => row.name)).toEqual(["/audit", "/review"]);
          tight.layoutArea(fits);
          expect(render(commands).footer).toBeDefined();
        },
      );

      it("uses the footer's measured height once it reports one", () => {
        const opened = open(commands);
        opened.layoutFooter(60);
        opened.layoutArea(139);
        expect(render(commands).footer).toBeUndefined();
        render(commands).layoutArea(140);
        expect(render(commands).footer).toBeDefined();
      });

      it("re-centers the highlight as a short list grows, then keeps the scroll on resize", () => {
        // React reruns a layout effect only when its deps change.
        const scrollsWhenChanged = (
          previous: ReturnType<typeof render>,
          next: ReturnType<typeof render>,
        ) => {
          const scrollToIndex = next.attachList();
          next.layoutEffects.forEach((effect, i) => {
            if (!sameDeps(previous.layoutEffects[i]!.deps, effect.deps)) effect.run();
          });
          return scrollToIndex.mock.calls;
        };
        const opened = open(commands);
        // The footer still shows, leaving the list shorter than a row: centering scrolls into row 0.
        opened.layout(20);
        const short = render(commands);
        expect(scrollsWhenChanged(opened, short)).toHaveLength(1);
        short.layoutArea(50);
        const grown = render(commands);
        expect(grown.footer).toBeUndefined();
        grown.layout(50);
        const recentered = render(commands);
        expect(scrollsWhenChanged(grown, recentered)).toEqual([
          [{ index: 0, viewPosition: 0.5, animated: false }],
        ]);
        // Once the list fits a row, resizing keeps the user's scroll position.
        recentered.layout(300);
        const fits = render(commands);
        expect(scrollsWhenChanged(recentered, fits)).toHaveLength(1);
        fits.layout(200);
        const resized = render(commands);
        expect(scrollsWhenChanged(fits, resized)).toEqual([]);
        resized.layoutArea(300);
        const footerBack = render(commands);
        expect(footerBack.footer).toBeDefined();
        expect(scrollsWhenChanged(resized, footerBack)).toEqual([]);
      });

      it("scrolls just far enough to show the highlight when a resize hides it", () => {
        const many = Array.from({ length: 10 }, (_, i) => pickerCmd(`c${i}`));
        open(many);
        for (let i = 0; i < 6; i++) render(many).key("ArrowDown");
        expect(render(many).highlighted).toEqual(["/c6"]); // Rows 384–448 at 64px each.
        const afterLayout = (height: number, scrollTop: number) => {
          render(many).layout(height);
          const resized = render(many);
          const scrolls = resized.attachScrolledList(scrollTop);
          resized.layoutEffects.at(-1)!.run();
          return scrolls;
        };
        // Still visible: a wheel-set position survives.
        expect(afterLayout(350, 120)).toEqual([]);
        // Below the view, then above it.
        expect(afterLayout(150, 120)).toEqual([[{ offset: 298, animated: false }]]);
        expect(afterLayout(140, 400)).toEqual([[{ offset: 384, animated: false }]]);
        platform.OS = "android";
        expect(afterLayout(130, 120)).toEqual([]);
      });

      it("shows the footer again for a list that refills after the empty state", () => {
        const opened = open(commands);
        opened.layoutArea(50);
        expect(render(commands).footer).toBeUndefined();
        renderEmpty();
        expect(render(commands).footer).toBeDefined();
      });
    });

    it.each([
      [true, "No commands yet. Create one in Manage commands."],
      [false, "None of your commands can run. Open Manage commands to see why."],
    ])("with catalogEmpty=%s, shows only %j and a Manage commands button", (catalogEmpty, text) => {
      const empty = renderEmpty(catalogEmpty);
      const types = empty.content.map((element) => element.type);
      expect(types).not.toContain("TextInput");
      expect(types).not.toContain("FlatList");
      expect(types).not.toContain("HoverPressable");
      expect(empty.content.filter((element) => element.props.role === "status")).toEqual([]);
      expect(empty.content.filter((element) => element.type === "Text")).toHaveLength(1);
      expect(empty.message.children).toBe(text);
      expect(empty.button).toMatchObject({
        label: "Manage commands",
        primary: true,
        describedBy: empty.message.nativeID,
      });
      empty.button.onPress();
      expect(onManageCommands).toHaveBeenCalledOnce();
    });

    it("focuses Manage commands on web when the picker opens empty", () => {
      const empty = renderEmpty();
      const focus = vi.fn();
      empty.button.ref({ focus });
      for (const effect of empty.effects) effect.run();
      const frame = vi.mocked(requestAnimationFrame).mock.calls[0]![0];
      frame(0);
      expect(focus).toHaveBeenCalledOnce();
    });

    it("focuses Manage commands when a sheet mounts it after the focus frame", () => {
      const empty = renderEmpty();
      empty.button.ref(null);
      for (const effect of empty.effects) effect.run();
      vi.mocked(requestAnimationFrame).mock.calls[0]![0](0);
      const focus = vi.fn();
      empty.button.ref({ focus });
      expect(focus).toHaveBeenCalledOnce();
      empty.button.ref(null);
      empty.button.ref({ focus });
      expect(focus).toHaveBeenCalledOnce();
    });

    it("focuses the search as commands arrive, then immediately focuses the message if they disappear", () => {
      commitEffects(renderEmpty());
      const filled = render(commands);
      const inputFocus = vi.fn();
      filled.input.ref.current = { focus: inputFocus };
      commitEffects(filled);
      vi.mocked(requestAnimationFrame).mock.calls.at(-1)![0](0);
      expect(inputFocus).toHaveBeenCalledOnce();

      const empty = renderEmpty();
      const manageFocus = vi.fn();
      const messageFocus = vi.fn();
      filled.input.ref.current = null;
      empty.button.ref({ focus: manageFocus });
      empty.message.ref({ focus: messageFocus });
      expect(empty.message.tabIndex).toBe(-1);
      vi.mocked(requestAnimationFrame).mockClear();
      commitEffects(empty);
      expect(messageFocus).toHaveBeenCalledOnce();
      expect(requestAnimationFrame).not.toHaveBeenCalled();
      expect(manageFocus).not.toHaveBeenCalled();
    });

    it("focuses the message when a sheet commits it after the last command disappears", () => {
      commitEffects(render(commands));
      const empty = renderEmpty();
      empty.message.ref(null);
      commitEffects(empty);
      const focus = vi.fn();
      empty.message.ref({ focus });
      expect(focus).toHaveBeenCalledOnce();
      empty.message.ref(null);
      empty.message.ref({ focus });
      expect(focus).toHaveBeenCalledOnce();

      // A commit that never arrives doesn't leave focus armed for a later mount.
      empty.message.ref(null);
      commitEffects(render(commands));
      const again = renderEmpty();
      commitEffects(again);
      commitEffects(render(commands));
      again.message.ref({ focus });
      expect(focus).toHaveBeenCalledOnce();
    });

    it.each(["web", "android"])(
      "on %s, mounts the status region empty when commands arrive after an empty picker",
      (os) => {
        platform.OS = os;
        for (const effect of renderEmpty().effects) effect.run();
        vi.runAllTimers();

        const filled = render(commands);
        expect(filled.status).toBe("");
        for (const effect of filled.effects) effect.run();
        expect(render(commands).status).toBe("");
        vi.advanceTimersByTime(100);
        expect(render(commands).status).toBe("/audit, 1 of 2");
      },
    );

    it("waits for a refilled list's own layout before scrolling to its highlight", () => {
      const scrolls = (rendered: ReturnType<typeof render>) => {
        const scrollToIndex = rendered.attachList();
        for (const effect of rendered.layoutEffects) effect.run();
        return scrollToIndex.mock.calls;
      };
      const opened = open(commands);
      opened.layout(300);
      expect(scrolls(render(commands))).toEqual([
        [{ index: 0, viewPosition: 0.5, animated: false }],
      ]);
      // No matches leaves nothing highlighted, so a refill with a match highlights it.
      opened.type("zzz");
      expect(render(commands).highlighted).toEqual([]);
      renderEmpty();

      const refilled = [pickerCmd("zzz")];
      const remounted = render(refilled);
      expect(remounted.highlighted).toEqual(["/zzz"]);
      expect(scrolls(remounted)).toEqual([]);
      remounted.layout(300);
      expect(scrolls(render(refilled))).toEqual([
        [{ index: 0, viewPosition: 0.5, animated: false }],
      ]);
    });

    it.each(["web", "android"])(
      "on %s, mounts the status region empty again after the catalog empties and refills",
      (os) => {
        platform.OS = os;
        expect(open(commands).status).toBe("/audit, 1 of 2");
        for (const effect of renderEmpty().effects) effect.run();

        const refilled = render(commands);
        expect(refilled.status).toBe("");
        for (const effect of refilled.effects) effect.run();
        vi.advanceTimersByTime(100);
        // Emptying dropped the highlight, so the refilled list waits for fresh navigation.
        expect(render(commands).status).toMatch(/^2 commands\. /);
      },
    );

    it.each([
      ["ios", true, "No commands yet. Create one in Manage commands."],
      ["android", false, "None of your commands can run. Open Manage commands to see why."],
    ])(
      "on %s, announces the empty state when the last command disappears (catalogEmpty=%s)",
      (os, catalogEmpty, text) => {
        platform.OS = os;
        open(commands);
        announce.mockReset();

        for (const effect of renderEmpty(catalogEmpty).effects) effect.run();
        expect(announce).toHaveBeenCalledExactlyOnceWith(text);
        expect(requestAnimationFrame).not.toHaveBeenCalled();
      },
    );

    it.each(["ios", "android"])(
      "on %s, announces when the empty state's reason changes, but not when it opens empty",
      (os) => {
        platform.OS = os;
        for (const effect of renderEmpty(true).effects) effect.run();
        for (const effect of renderEmpty(true).effects) effect.run();
        expect(announce).not.toHaveBeenCalled();

        for (const effect of renderEmpty(false).effects) effect.run();
        expect(announce).toHaveBeenCalledExactlyOnceWith(
          "None of your commands can run. Open Manage commands to see why.",
        );
        announce.mockReset();
        for (const effect of renderEmpty(true).effects) effect.run();
        expect(announce).toHaveBeenCalledExactlyOnceWith(
          "No commands yet. Create one in Manage commands.",
        );
      },
    );

    it("never announces the empty state on web", () => {
      open(commands);
      for (const effect of renderEmpty(false).effects) effect.run();
      for (const effect of renderEmpty(true).effects) effect.run();
      expect(announce).not.toHaveBeenCalled();
    });

    it("lets the host scroll the empty state, which has no list to bound it", () => {
      const scrollable = (rendered: ReturnType<typeof renderTree>) =>
        rendered.content.find((element) => element.type === "ModalContent")!.props.scrollable;
      expect(scrollable(renderTree([], "", true))).toBe(true);
      expect(scrollable(renderTree(commands, "", false))).toBe(false);
    });

    it.each([
      ["web", undefined],
      ["ios", 44],
      ["android", 44],
    ])("on %s, gives the empty state's button a minimum height of %j", (os, minHeight) => {
      platform.OS = os;
      expect(renderEmpty().button.minHeight).toBe(minHeight);
    });

    it("doesn't announce an empty picker on iOS, then announces commands when they arrive", () => {
      platform.OS = "ios";
      commitEffects(renderEmpty());
      expect(announce).not.toHaveBeenCalled();

      commitEffects(render(commands));
      expect(announce).toHaveBeenCalledExactlyOnceWith("/audit, 1 of 2");
    });

    it.each([
      [true, true],
      [false, false],
    ])(
      "on web with Manage commands mounted=%s, closes with restoreFocus=%s",
      (mounted, restore) => {
        renderEmpty().close(mounted);
        expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false, { restoreFocus: restore });
      },
    );
  });
});
