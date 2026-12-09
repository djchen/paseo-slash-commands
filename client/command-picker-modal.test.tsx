import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Command } from "../shared/commands";
import { CommandPickerModal } from "./command-picker-modal";
import type { Theme } from "./settings/ui";
import { pickerCmd } from "../test/fixtures";

const { platform, announce } = vi.hoisted(() => ({ platform: { OS: "web" }, announce: vi.fn() }));
const state: unknown[] = [];
let stateIndex = 0;
const refs: { current: unknown }[] = [];
let refIndex = 0;
const effects: { deps: readonly unknown[] | undefined; run: () => void | (() => void) }[] = [];
const memos: { deps: readonly unknown[]; value: unknown }[] = [];
let memoIndex = 0;

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: (run: () => void | (() => void), deps?: readonly unknown[]) => {
    effects.push({ run, deps });
  },
  useLayoutEffect: () => {},
  // Reuses the value while the deps are unchanged, like React's.
  useMemo: (factory: () => unknown, deps: readonly unknown[]) => {
    const index = memoIndex++;
    const previous = memos[index];
    if (
      previous &&
      previous.deps.length === deps.length &&
      previous.deps.every((dep, i) => Object.is(dep, deps[i]))
    ) {
      return previous.value;
    }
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
  Modal: Object.assign((props: { children?: ReactNode }) => props.children, {
    Content: "ModalContent",
  }),
  TextInput: "TextInput",
}));
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: announce },
  Platform: platform,
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
  useWindowDimensions: () => ({ fontScale: 1 }),
}));
vi.mock("./settings/ui", () => ({
  IconButton: "IconButton",
  useStyles: () => ({}),
  visuallyHidden: {},
}));

type Props = Record<string, any>;

function elements(node: ReactNode): ReactElement<Props>[] {
  return Children.toArray(node).flatMap((child) =>
    isValidElement<Props>(child) ? [child, ...elements(child.props.children)] : [],
  );
}

const onPick = vi.fn();
const onOpenChange = vi.fn();

type KeyOptions = {
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
};

/** Renders the modal (as Paseo would after any state change) and returns its controls. */
function render(commands: readonly Command[], message = "") {
  stateIndex = 0;
  refIndex = 0;
  memoIndex = 0;
  effects.length = 0;
  const tree = CommandPickerModal({
    onOpenChange,
    commands,
    message,
    onPick,
    theme: { colors: {} } as Theme,
  });
  const content = elements((tree as ReactElement<Props>).props.children);
  const input = content.find((element) => element.type === "TextInput")!.props;
  const helper = content.find(
    (element) => element.type === "Text" && element.props.nativeID !== undefined,
  )!.props;
  const status = content.find((element) => element.props.role === "status")!.props;
  expect(status["aria-live"]).toBe("polite");
  const list = content.find((element) => element.type === "FlatList")!.props;
  const rows = (list.data as Command[]).map((item, index) => {
    const row = list.renderItem({ item, index }) as ReactElement<Props>;
    const parts = elements(row.props.children);
    const button = parts.find((element) => element.type === "Pressable")!.props;
    const texts = elements(button.children).filter((element) => element.type === "Text");
    return {
      name: `/${item.name}`,
      label: button.accessibilityLabel as string,
      detail: texts[1]!.props.children as string,
      props: button,
      style: row.props.style,
      addArguments: parts.find((element) => element.type === "IconButton")?.props,
    };
  });
  const highlighted = rows
    .filter((row) => row.style.backgroundColor !== "transparent")
    .map((row) => row.name);
  const empty = list.ListEmptyComponent as ReactElement<Props> | null;
  return {
    rows,
    data: list.data as readonly Command[],
    highlighted,
    input,
    helper,
    query: input.value as string,
    extraData: list.extraData,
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
    /** Closes the picker as Paseo does; `mounted` says whether the search field is still mounted. */
    close: (mounted: boolean) => {
      input.ref.current = mounted ? {} : null;
      (tree as ReactElement<Props>).props.onOpenChange(false);
    },
  };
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
  onPick.mockReset();
  onOpenChange.mockReset();
  announce.mockReset();
  platform.OS = "web";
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

  it.each<[string, KeyOptions]>([
    ["Shift", { shiftKey: true }],
    ["Alt", { altKey: true }],
    ["Ctrl", { ctrlKey: true }],
    ["Meta", { metaKey: true }],
    ["composition", { isComposing: true }],
  ])("leaves ArrowUp and ArrowDown alone with %s", (_, options) => {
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
    expect(empty.status).toBe("No matching commands");
    empty.enter();
    expect(onPick).not.toHaveBeenCalled();

    empty.type("");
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
      expect(removed.status).toBe("/review is no longer available. No matching commands");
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

    it("explains an empty list, suggesting /name when the query has a space", () => {
      open(commands).type("nothing");
      const word = render(commands);
      expect(word.empty).toBe("No matching commands");
      expect(word.status).toBe("No matching commands");
      word.type("no such command");
      const words = render(commands);
      expect(words.empty).toBe("No matching commands. To add arguments, type /name first.");
      expect(words.status).toBe("No matching commands. To add arguments, type /name first.");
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

    it.each<[string, KeyOptions]>([
      ["Shift", { shiftKey: true }],
      ["Alt", { altKey: true }],
      ["Ctrl", { ctrlKey: true }],
      ["Meta", { metaKey: true }],
      ["composition", { isComposing: true }],
    ])("leaves Tab alone with %s", (_, options) => {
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
      ["ios", "", "", "Tap → to add arguments."],
      ["android", " ", "", "Tap → to add arguments."],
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
      const pair = [pickerCmd("review"), pickerCmd("review-change")];
      open(pair, "keep my message").type("review ");
      expect(render(pair, "keep my message").highlighted).toEqual(["/review"]);

      // Without /review-change, `review ` means /review with no arguments, which would replace the message.
      const flipped = render([pickerCmd("review")], "keep my message");
      expect(flipped.highlighted).toEqual([]);
      expect(flipped.status).toBe("1 command. Use the arrow keys to choose one.");
      flipped.enter();
      expect(render([pickerCmd("review")], "keep my message").highlighted).toEqual([]);
      expect(onPick).not.toHaveBeenCalled();

      render([pickerCmd("review")], "keep my message").key("ArrowDown");
      const navigated = render([pickerCmd("review")], "keep my message");
      expect(navigated.highlighted).toEqual(["/review"]);
      navigated.enter();
      expect(onPick).toHaveBeenCalledExactlyOnceWith("review", "");
    });

    it("clears the highlight when a catalog update turns arguments into a search", () => {
      open([pickerCmd("review")], "keep my message").type("review ");
      expect(render([pickerCmd("review")], "keep my message").highlighted).toEqual(["/review"]);

      // With /review-change, `review ` is a search again, and a pick would use the message as arguments.
      const pair = [pickerCmd("review"), pickerCmd("review-change")];
      const flipped = render(pair, "keep my message");
      expect(flipped.highlighted).toEqual([]);
      expect(flipped.status).toBe("2 commands. Use the arrow keys to choose one.");
      flipped.enter();
      expect(onPick).not.toHaveBeenCalled();
    });

    it("doesn't highlight a flipped query that had nothing highlighted", () => {
      const pair = [pickerCmd("review"), pickerCmd("review-change")];
      open(pair).type("review x");
      expect(render(pair).highlighted).toEqual([]);

      render([pickerCmd("review")]);
      const flipped = render([pickerCmd("review")]);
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
      expect(after.rows[0]!.detail).toBe("Arguments: ab");
    });

    it("re-renders rows as the arguments change", () => {
      open(commands).type("/scan a");
      const before = render(commands);
      before.type("/scan ab");
      const after = render(commands);
      expect(after.extraData).not.toBe(before.extraData);
      expect(after.extraData).toEqual({
        highlighted: 0,
        parsed: { mode: "args", command: commands[2], args: "ab" },
      });
    });
  });
});
