import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Command } from "../shared/commands";
import { CommandPickerModal } from "./command-picker-modal";
import type { Theme } from "./settings/ui";

const { platform, announce } = vi.hoisted(() => ({ platform: { OS: "web" }, announce: vi.fn() }));
const state: unknown[] = [];
let stateIndex = 0;
const effects: { deps: readonly unknown[] | undefined; run: () => void | (() => void) }[] = [];

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: (run: () => void | (() => void), deps?: readonly unknown[]) => {
    effects.push({ run, deps });
  },
  useLayoutEffect: () => {},
  useMemo: (factory: () => unknown) => factory(),
  useRef: (initial: unknown) => ({ current: initial }),
  useState: (initial: unknown) => {
    const index = stateIndex++;
    if (index === state.length) state.push(typeof initial === "function" ? initial() : initial);
    return [state[index], (next: unknown) => {
      state[index] = typeof next === "function" ? next(state[index]) : next;
    }];
  },
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  FlatList: "FlatList",
  Modal: Object.assign((props: { children?: ReactNode }) => props.children, { Content: "ModalContent" }),
  TextInput: "TextInput",
}));
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: announce },
  Platform: platform,
  Pressable: "Pressable",
  Text: "Text",
  useWindowDimensions: () => ({ fontScale: 1 }),
}));
vi.mock("./settings/ui", () => ({ useStyles: () => ({}) }));

type Props = Record<string, any>;

function cmd(name: string, description = ""): Command {
  return { name, description, fileName: `${name}.md`, revision: "1", template: "Prompt", warnings: [] };
}

function elements(node: ReactNode): ReactElement<Props>[] {
  return Children.toArray(node).flatMap((child) =>
    isValidElement<Props>(child) ? [child, ...elements(child.props.children)] : [],
  );
}

const onPick = vi.fn();
const onOpenChange = vi.fn();

/** Renders the modal (as Paseo would after any state change) and returns its controls. */
function render(commands: readonly Command[]) {
  stateIndex = 0;
  effects.length = 0;
  const tree = CommandPickerModal({
    open: true,
    onOpenChange,
    commands,
    onPick,
    theme: { colors: {} } as Theme,
  });
  const content = elements((tree as ReactElement<Props>).props.children);
  const input = content.find((element) => element.type === "TextInput")!.props;
  const status = content.find((element) => element.props.role === "status")!.props;
  expect(status["aria-live"]).toBe("polite");
  const list = content.find((element) => element.type === "FlatList")!.props;
  const rows = (list.data as Command[]).map((item, index) => {
    const row = list.renderItem({ item, index }) as ReactElement<Props>;
    return { name: `/${item.name}`, label: row.props.accessibilityLabel as string, props: row.props };
  });
  const highlighted = rows.filter((row) => row.props.style.backgroundColor !== "transparent").map((row) => row.name);
  return {
    rows,
    highlighted,
    status: status.children as string,
    type: (query: string) => input.onChangeText(query),
    key: (key: "ArrowDown" | "ArrowUp") => input.onKeyPress({ nativeEvent: { key }, preventDefault: () => {} }),
    enter: () => input.onSubmitEditing({ nativeEvent: {} }),
    effects: [...effects],
    /** Closes the picker as Paseo does; `mounted` says whether the search field is still mounted. */
    close: (mounted: boolean) => {
      input.ref.current = mounted ? {} : null;
      (tree as ReactElement<Props>).props.onOpenChange(false);
    },
  };
}

/** Opens the picker: first render, then its mount effects and the live region's delay. */
function open(commands: readonly Command[]) {
  for (const effect of render(commands).effects) effect.run();
  vi.runAllTimers();
  return render(commands);
}

beforeEach(() => {
  state.length = 0;
  onPick.mockReset();
  onOpenChange.mockReset();
  announce.mockReset();
  platform.OS = "web";
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("command picker modal", () => {
  it("keeps the implicitly highlighted first result when a catalog update reorders matches", () => {
    const opened = open([cmd("beta", "Second"), cmd("gamma")]);
    expect(opened.highlighted).toEqual(["/beta"]);
    expect(opened.status).toBe("/beta, Second, 1 of 2");

    const updated = render([cmd("alpha"), cmd("beta", "Second"), cmd("gamma")]);
    expect(updated.rows.map((row) => row.name)).toEqual(["/alpha", "/beta", "/gamma"]);
    expect(updated.highlighted).toEqual(["/beta"]);
    expect(updated.status).toBe("/beta, Second, 2 of 3");
    updated.enter();
    expect(onPick).toHaveBeenCalledExactlyOnceWith("beta");
  });

  it("keeps a navigated highlight by name across catalog updates", () => {
    const commands = [cmd("audit"), cmd("review"), cmd("scan")];
    open(commands).key("ArrowDown");
    expect(render(commands).highlighted).toEqual(["/review"]);

    const updated = render([cmd("add"), cmd("audit"), cmd("review", "Review changes"), cmd("scan")]);
    expect(updated.highlighted).toEqual(["/review"]);
    expect(updated.status).toBe("/review, Review changes, 3 of 4");
    updated.key("ArrowDown");
    expect(render([cmd("add"), cmd("audit"), cmd("review"), cmd("scan")]).highlighted).toEqual(["/scan"]);
  });

  it("does not retarget Enter when the highlighted command disappears, until fresh navigation", () => {
    open([cmd("audit"), cmd("review"), cmd("scan")]).key("ArrowDown");
    const remaining = [cmd("audit"), cmd("scan")];

    const removed = render(remaining);
    expect(removed.highlighted).toEqual([]);
    expect(removed.status).toBe("/review is no longer available. 2 commands. Use the arrow keys to choose one.");
    removed.enter();
    expect(onPick).not.toHaveBeenCalled();

    // Still nothing highlighted on later renders, even if the command comes back.
    expect(render([cmd("audit"), cmd("review"), cmd("scan")]).highlighted).toEqual([]);

    render(remaining).key("ArrowUp");
    const navigated = render(remaining);
    expect(navigated.highlighted).toEqual(["/scan"]);
    expect(navigated.status).toBe("/scan, 2 of 2");
    navigated.enter();
    expect(onPick).toHaveBeenCalledExactlyOnceWith("scan");
  });

  it("still picks a clicked row while nothing is highlighted", () => {
    open([cmd("audit"), cmd("review")]).key("ArrowDown");
    const removed = render([cmd("audit")]);
    expect(removed.highlighted).toEqual([]);
    removed.rows[0]!.props.onPress();
    expect(onPick).toHaveBeenCalledExactlyOnceWith("audit");
  });

  it("highlights the first result of a new query and reports empty results", () => {
    const commands = [cmd("audit"), cmd("review", "Find bugs"), cmd("scan", "Scan for bugs")];
    open(commands).key("ArrowUp");
    expect(render(commands).highlighted).toEqual(["/scan"]);

    render(commands).type("bugs");
    const filtered = render(commands);
    expect(filtered.rows.map((row) => row.name)).toEqual(["/review", "/scan"]);
    expect(filtered.highlighted).toEqual(["/review"]);

    filtered.type("nothing");
    const empty = render(commands);
    expect(empty.rows).toEqual([]);
    expect(empty.status).toBe("No matching commands");
    empty.enter();
    expect(onPick).not.toHaveBeenCalled();

    empty.type("");
    const cleared = render(commands);
    expect(cleared.highlighted).toEqual(["/audit"]);
    expect(cleared.status).toBe("/audit, 1 of 3");
  });

  it("names each row with its description unless the description only repeats the name", () => {
    const opened = open([cmd("audit"), cmd("review", "  Find\n  bugs "), cmd("scan", "scan")]);
    expect(opened.rows.map((row) => row.label)).toEqual(["/audit", "/review, Find bugs", "/scan"]);
  });

  it.each([
    ["web", true, true],
    // Paseo hid the picker's panel and removed the content first; refocusing would reopen the tab.
    ["web", false, false],
    ["ios", false, true],
    ["android", false, true],
  ])("on %s with the search field mounted=%s, closes with restoreFocus=%s", (os, mounted, restoreFocus) => {
    platform.OS = os;
    open([cmd("audit")]).close(mounted);
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false, { restoreFocus });
  });

  it("exposes state through a polite status region, not row selection", () => {
    const web = open([cmd("audit"), cmd("review")]);
    expect(web.rows.map((row) => row.props)).toEqual([
      expect.not.objectContaining({ "aria-selected": expect.anything() }),
      expect.not.objectContaining({ "aria-selected": expect.anything() }),
    ]);
    expect(web.rows.map((row) => row.props.accessibilityRole)).toEqual(["button", "button"]);
    expect(web.status).toBe("/audit, 1 of 2");
    expect(announce).not.toHaveBeenCalled();
  });

  it.each(["web", "android"])("mounts the %s status region empty, then announces the initial highlight", (os) => {
    platform.OS = os;
    const commands = [cmd("audit"), cmd("review")];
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
  });

  it("cancels the pending first message when the picker closes first", () => {
    const mounted = render([cmd("audit")]);
    const cleanups = mounted.effects.map((effect) => effect.run());
    for (const cleanup of cleanups) cleanup?.();
    vi.runAllTimers();
    expect(render([cmd("audit")]).status).toBe("");
  });

  it.each(["ios", "android"])("doesn't mention arrow keys on %s, where the search field can't report them", (os) => {
    platform.OS = os;
    // Highlight /review (as a hardware keyboard on web would), then remove its file.
    open([cmd("audit"), cmd("review"), cmd("scan")]).key("ArrowDown");
    expect(render([cmd("audit"), cmd("scan")]).status).toBe(
      "/review is no longer available. 2 commands. Tap one to choose it.",
    );
  });

  it("announces directly on iOS, where live regions aren't read", () => {
    platform.OS = "ios";
    const mounted = render([cmd("audit"), cmd("review")]);
    expect(mounted.status).toBe("/audit, 1 of 2");
    for (const effect of mounted.effects) effect.run();
    expect(announce).toHaveBeenCalledExactlyOnceWith("/audit, 1 of 2");
  });
});
