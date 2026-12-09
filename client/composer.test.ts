import {
  useActionHandler,
  useComposer,
  type PluginComposer,
  type PluginComposerItemProps,
} from "@getpaseo/plugin/client";
import { Action, useToast, type ActionProps } from "@getpaseo/plugin/client/ui";
import {
  Children,
  isValidElement,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type DependencyList,
  type FunctionComponent,
  type ReactElement,
  type ReactNode,
} from "react";
import { describe, expect, it, vi } from "vitest";
import type { Command } from "../shared/commands";
import { CommandPickerModal } from "./command-picker-modal";
import { runnableCommands, type CommandStoreState } from "./command-store";
import { createComposerItem } from "./composer-item";
import { expandPrompt, parseInvocation } from "./composer";
import { cmd } from "../test/fixtures";

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useLayoutEffect: vi.fn(),
  useMemo: vi.fn(),
  useRef: vi.fn(),
  useState: vi.fn(),
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
}));
vi.mock("@getpaseo/plugin/client", () => ({
  useActionHandler: vi.fn(),
  useComposer: vi.fn(),
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  Action: () => null,
  Modal: () => null,
  useToast: vi.fn(),
}));
vi.mock("./command-picker-modal", () => ({ CommandPickerModal: () => null }));

describe("runnableCommands", () => {
  it("drops reserved and unusable names", () => {
    const names = runnableCommands({ commands: [cmd("clear"), cmd("Bad_name"), cmd("ok")] }).map(
      (command) => command.name,
    );
    expect(names).toEqual(["ok"]);
  });
});

describe("parseInvocation", () => {
  const commands = [cmd("review"), cmd("fix")];

  it("reads the command and its arguments", () => {
    expect(parseInvocation("  /review the last\ncommit ", commands)).toMatchObject({
      command: { name: "review" },
      args: "the last\ncommit",
    });
  });

  it("accepts a bare command", () => {
    expect(parseInvocation("/fix", commands)).toMatchObject({ command: { name: "fix" }, args: "" });
  });

  it("ignores unknown commands, partial names, and text before the slash", () => {
    expect(parseInvocation("/rev the diff", commands)).toBeNull();
    expect(parseInvocation("please /review", commands)).toBeNull();
    expect(parseInvocation("/review-all", commands)).toBeNull();
  });
});

describe("expandPrompt", () => {
  const review = cmd("review", "Review $ARGUMENTS carefully");

  it("uses the arguments after the command when the prompt invokes it", () => {
    expect(expandPrompt(review, "/review the diff")).toBe("Review the diff carefully");
  });

  it("uses the whole prompt otherwise", () => {
    expect(expandPrompt(review, "  the diff ")).toBe("Review the diff carefully");
    expect(expandPrompt(review, "/fix it")).toBe("Review /fix it carefully");
  });

  it("appends the prompt to a template without $ARGUMENTS", () => {
    expect(expandPrompt(cmd("audit", "Audit this."), "src/")).toBe("Audit this.\n\nsrc/");
    expect(expandPrompt(cmd("audit", "Audit this."), "")).toBe("Audit this.");
  });

  it("refuses shell blocks", () => {
    expect(() => expandPrompt(cmd("sh", "Run !`ls`"), "")).toThrow(/shell blocks/);
  });

  const check = cmd("check", "Check $1. Focus on $2.");

  it("fills positional placeholders from the arguments after the command", () => {
    expect(expandPrompt(check, '/check src/a.ts "error handling"')).toBe(
      "Check src/a.ts. Focus on error handling.",
    );
  });

  it("joins the rest of a multi-line pick onto one line", () => {
    expect(expandPrompt(cmd("fix", "Fix $1: $2"), "src/a.ts\nplease look at\n  the cache")).toBe(
      "Fix src/a.ts: please look at the cache",
    );
  });

  it("leaves positional placeholders empty for a pick on an empty draft", () => {
    expect(expandPrompt(check, "")).toBe("Check . Focus on .");
  });

  it("fills positional placeholders on Quick Expand only when invoked", () => {
    expect(expandPrompt(check, "/check a b c", true)).toBe("Check a. Focus on b c.");
    expect(expandPrompt(check, "a b c", true)).toBeNull();
  });
});

describe("composer picker", () => {
  function picker() {
    let state: CommandStoreState = { status: "loading" };
    const setPrompt = vi.fn();
    const focus = vi.fn(async () => {});
    const toast = { show: vi.fn(), error: vi.fn() };
    let opened: unknown = null;
    let lastComposer: PluginComposer | undefined;
    const activeRef = { current: null };
    const memos: { deps: DependencyList; value: unknown }[] = [];
    let effectDeps: DependencyList | undefined;
    let cleanup: (() => void) | void;
    const openSettings = vi.fn();
    const Picker = createComposerItem(
      {
        getState: () => state,
        listen: () => () => {},
        dispose: () => {},
      },
      openSettings,
    ) as FunctionComponent<PluginComposerItemProps>;

    function renderCurrent(
      prompt = "",
      context: PluginComposer["context"] = "draft",
      options: {
        hostId?: string;
        setPrompt?: PluginComposer["setPrompt"];
        focus?: PluginComposer["focus"];
      } = {},
    ) {
      const fields: Pick<PluginComposer, "context" | "prompt" | "setPrompt" | "focus"> = {
        context,
        prompt,
        setPrompt: options.setPrompt ?? setPrompt,
        focus: options.focus ?? focus,
      };
      // Like the host, hand out the exact same snapshot until something in it changes.
      const unchanged =
        lastComposer !== undefined &&
        (Object.keys(fields) as (keyof typeof fields)[]).every((key) =>
          Object.is(lastComposer![key], fields[key]),
        );
      const composer = unchanged ? lastComposer! : (fields as PluginComposer);
      lastComposer = composer;
      vi.mocked(useComposer).mockReturnValue(composer);
      vi.mocked(useToast).mockReturnValue(toast);
      const actionHandler = vi.mocked(useActionHandler);
      actionHandler.mockClear();
      vi.mocked(useRef).mockReturnValue(activeRef);
      vi.mocked(useState).mockImplementation(<S>() => [
        opened as S,
        (next) => {
          opened = typeof next === "function" ? (next as (prev: S) => S)(opened as S) : next;
        },
      ]);
      let memoIndex = 0;
      vi.mocked(useMemo).mockImplementation(<T>(factory: () => T, deps: DependencyList) => {
        const index = memoIndex++;
        const memo = memos[index];
        if (
          memo &&
          deps.length === memo.deps.length &&
          deps.every((dep, i) => Object.is(dep, memo.deps[i]))
        ) {
          return memo.value as T;
        }
        const value = factory();
        memos[index] = { deps, value };
        return value;
      });
      let commit: (() => void) | undefined;
      vi.mocked(useLayoutEffect).mockImplementation((effect, deps) => {
        const unchanged =
          deps !== undefined &&
          effectDeps !== undefined &&
          deps.length === effectDeps.length &&
          deps.every((dep, i) => Object.is(dep, effectDeps![i]));
        if (unchanged) return;
        commit = () => {
          cleanup?.();
          effectDeps = deps;
          cleanup = effect();
        };
      });
      const tree = Picker({
        theme: {} as PluginComposerItemProps["theme"],
        host: { id: options.hostId ?? "host", label: "Host" },
        layout: { compact: false, platform: "web" },
      });
      commit?.();
      const children = isValidElement<{ children: ReactNode }>(tree)
        ? Children.toArray(tree.props.children)
        : [];
      const actions = children.filter(
        (child): child is ReactElement<ActionProps> =>
          isValidElement<ActionProps>(child) && child.type === Action,
      );
      const modal = children.find(
        (child): child is ReactElement<ComponentProps<typeof CommandPickerModal>> =>
          isValidElement<ComponentProps<typeof CommandPickerModal>>(child) &&
          child.type === CommandPickerModal,
      );
      return {
        commandsButton: actions.find((action) => action.props.title === "Commands"),
        expandButton: actions.find((action) => action.props.title.startsWith("Expand /")),
        modal,
        binding: actionHandler.mock.lastCall,
      };
    }

    function render(
      nextCommands: Command[],
      prompt = "",
      context?: PluginComposer["context"],
      options?: Parameters<typeof renderCurrent>[2],
    ) {
      state = { status: "ready", snapshot: { commands: nextCommands, problems: [] } };
      return renderCurrent(prompt, context, options);
    }

    /** Opens the picker from the Commands button, then renders it. */
    function openFromButton(
      prompt = "",
      context?: PluginComposer["context"],
      options?: Parameters<typeof renderCurrent>[2],
    ) {
      const { commandsButton } = renderCurrent(prompt, context, options);
      if (!commandsButton) throw new Error("Missing Commands button");
      void commandsButton.props.onPress({});
      const { modal } = renderCurrent(prompt, context, options);
      if (!modal) throw new Error("Commands button didn't open the picker");
      return modal;
    }

    return {
      render,
      renderCurrent,
      openFromButton,
      setPrompt,
      focus,
      toast,
      openSettings,
      setState: (next: CommandStoreState) => {
        state = next;
      },
      unmount: () => cleanup?.(),
    };
  }

  type Controls = ReturnType<ReturnType<typeof picker>["renderCurrent"]>;

  /** No controls, and the shortcut and Command Center item are disabled. */
  function expectUnavailable(controls: Controls) {
    expect(controls.expandButton).toBeUndefined();
    expect(controls.commandsButton).toBeUndefined();
    expect(controls.binding).toEqual([
      "picker.open",
      expect.any(Function),
      expect.objectContaining({ enabled: false }),
    ]);
  }

  /** Commands shows (without Expand) and the shortcut is enabled, though nothing is runnable. */
  function expectEmptyPicker(controls: Controls) {
    expect(controls.expandButton).toBeUndefined();
    expect(controls.commandsButton?.props.title).toBe("Commands");
    expect(controls.binding?.[2]?.enabled).toBe(true);
  }

  const flush = () => new Promise((resolve) => setImmediate(resolve));
  /** Lets the picker adopt text typed just before it opened (Paseo publishes it after the next paint). */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

  it.each(["draft", "new-workspace"] as const)(
    "renders controls in %s without a live prompt getter",
    (context) => {
      const { render } = picker();
      const commands = [cmd("review", "Review $ARGUMENTS")];

      const idle = render(commands, "the diff", context);
      expect(idle.expandButton).toBeUndefined();
      expect(idle.commandsButton?.props.title).toBe("Commands");
      expect(idle.commandsButton?.props.icon).toBe("SquareSlash");
      expect(idle.binding?.[2]?.enabled).toBe(true);

      const invoked = render(commands, "/review the diff", context);
      expect(invoked.expandButton?.props.title).toBe("Expand /review");
      expect(invoked.commandsButton?.props.title).toBe("Commands");
    },
  );

  it("shows Commands without Expand in an existing agent, and the shortcut expands into it", () => {
    const { render, renderCurrent, setPrompt, focus } = picker();
    const typed = render([cmd("review", "Review $ARGUMENTS")], "/review the diff", "agent");
    expect(typed.expandButton).toBeUndefined();
    expect(typed.commandsButton?.props.title).toBe("Commands");
    expect(typed.binding?.[2]?.enabled).toBe(true);
    expect(typed.modal).toBeUndefined();

    expect(typed.binding![1]({ action: "picker.open" })).toBeUndefined();
    const { modal } = renderCurrent("/review the diff", "agent");
    expect(modal).toBeDefined();
    modal!.props.onPick("review");
    expect(setPrompt).toHaveBeenCalledExactlyOnceWith("Review the diff");
    expect(focus).toHaveBeenCalledExactlyOnceWith({ selection: { start: 15, end: 15 } });
    expect(renderCurrent("/review the diff", "agent").modal).toBeUndefined();
  });

  it("expands prompts in place from the Commands button in an existing agent", () => {
    const { render, renderCurrent, openFromButton, setState, setPrompt, focus } = picker();
    const commands = [cmd("review", "Review $ARGUMENTS"), cmd("audit", "Audit $ARGUMENTS")];

    const typed = render(commands, "/review the diff", "agent");
    expect(typed.expandButton).toBeUndefined();
    expect(typed.commandsButton?.props.title).toBe("Commands");
    expect(typed.binding?.[2]?.enabled).toBe(true);

    openFromButton("/review the diff", "agent").props.onPick("review");
    expect(setPrompt).toHaveBeenCalledExactlyOnceWith("Review the diff");
    expect(focus).toHaveBeenCalledExactlyOnceWith({ selection: { start: 15, end: 15 } });

    setPrompt.mockClear();
    focus.mockClear();
    const plain = render(commands, "the diff", "agent");
    expect(plain.expandButton).toBeUndefined();
    openFromButton("the diff", "agent").props.onPick("audit");
    expect(setPrompt).toHaveBeenCalledExactlyOnceWith("Audit the diff");
    expect(focus).toHaveBeenCalledExactlyOnceWith({ selection: { start: 14, end: 14 } });

    // An empty catalog keeps the button (for Manage commands); a stale one hides it.
    setState({ status: "ready", snapshot: { commands: [], problems: [] } });
    expectEmptyPicker(renderCurrent("", "agent"));
    setState({ status: "unreadable", error: "denied", lastGood: { commands, problems: [] } });
    expectUnavailable(renderCurrent("", "agent"));
  });

  it("invalidates stale draft callbacks after transitioning to an existing agent", async () => {
    const { render, renderCurrent, openFromButton, setPrompt, focus } = picker();
    const { expandButton, commandsButton } = render(
      [cmd("review", "Review $ARGUMENTS")],
      "/review the diff",
      "draft",
    );
    const modal = openFromButton("/review the diff", "draft");

    renderCurrent("agent prompt", "agent");
    expect(renderCurrent("agent prompt", "agent").modal).toBeUndefined();
    await expandButton!.props.onPress({});
    void commandsButton!.props.onPress({});
    modal.props.onPick("review", "x");

    expect(renderCurrent("agent prompt", "agent").modal).toBeUndefined();
    expect(setPrompt).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
  });

  it("hides controls while the store is loading, reconnecting, failing, or unreadable", () => {
    const { renderCurrent, setState } = picker();
    const lastGood = { commands: [cmd("review")], problems: [] };

    expectUnavailable(renderCurrent("", "draft"));
    setState({ status: "reconnecting", lastGood });
    expectUnavailable(renderCurrent("", "agent"));
    setState({ status: "error", error: "offline", lastGood });
    expectUnavailable(renderCurrent("", "draft"));
    setState({ status: "unreadable", error: "denied", lastGood });
    expectUnavailable(renderCurrent("", "new-workspace"));
  });

  it.each([
    { folder: "an empty folder", snapshot: { commands: [], problems: [] }, catalogEmpty: true },
    {
      folder: "only reserved or invalid names",
      snapshot: { commands: [cmd("clear"), cmd("Bad_name")], problems: [] },
      catalogEmpty: false,
    },
    {
      folder: "only problems",
      snapshot: {
        commands: [],
        problems: [{ fileName: "broken.md", revision: "1", name: "broken", error: "Unreadable" }],
      },
      catalogEmpty: false,
    },
  ])("opens an empty picker from $folder", ({ snapshot, catalogEmpty }) => {
    const { renderCurrent, openFromButton, setState } = picker();
    setState({ status: "ready", snapshot });
    expectEmptyPicker(renderCurrent("/clear", "draft"));
    const modal = openFromButton("/clear", "draft");
    expect(modal.props.commands).toEqual([]);
    expect(modal.props.catalogEmpty).toBe(catalogEmpty);
  });

  it("opens the sorted modal from the action and expands into the unchanged composer that opened it", () => {
    const { render, renderCurrent, setPrompt, focus, toast } = picker();
    const review = cmd("review", "Review $ARGUMENTS");
    const audit = cmd("audit");
    const { binding, modal: closed } = render([review, audit, cmd("clear")], "the diff");
    expect(closed).toBeUndefined();
    expect(binding).toEqual([
      "picker.open",
      expect.any(Function),
      expect.objectContaining({ enabled: true }),
    ]);

    expect(binding![1]({ action: "picker.open" })).toBeUndefined();
    const { modal } = renderCurrent("the diff");
    expect(modal).toBeDefined();
    expect(modal?.props.commands).toEqual([audit, review]);
    modal!.props.onPick("review");

    expect(setPrompt).toHaveBeenCalledExactlyOnceWith("Review the diff");
    expect(focus).toHaveBeenCalledExactlyOnceWith({ selection: { start: 15, end: 15 } });
    expect(setPrompt.mock.invocationCallOrder[0]).toBeLessThan(focus.mock.invocationCallOrder[0]!);
    expect(toast.show).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(renderCurrent("the diff").modal).toBeUndefined();
  });

  it("opens the same modal from the Commands button, passing the live message", () => {
    const { render, renderCurrent, openFromButton } = picker();
    const review = cmd("review", "Review $ARGUMENTS");
    render([review], "the diff");
    const modal = openFromButton("the diff");
    expect(modal.props.commands).toEqual([review]);
    expect(modal.props.message).toBe("the diff");
    expect(renderCurrent("the diff, edited").modal?.props.message).toBe("the diff, edited");
  });

  const empty = { commands: [], problems: [] };
  it.each([
    { status: "reconnecting", lastGood: empty },
    { status: "unreadable", error: "unavailable", lastGood: empty },
    { status: "error", error: "unavailable", lastGood: empty },
  ] as const)("ignores a Commands press after the store turns $status", (state) => {
    const { render, renderCurrent, setState } = picker();
    const { commandsButton } = render([cmd("review")], "the diff");
    setState(state);
    expectUnavailable(renderCurrent("the diff"));
    void commandsButton!.props.onPress({});
    expect(renderCurrent("the diff").modal).toBeUndefined();
  });

  it("keeps the picker open when the catalog empties", () => {
    const { render, openFromButton } = picker();
    render([cmd("review")], "the diff");
    openFromButton("the diff");
    const emptied = render([], "the diff");
    expect(emptied.modal?.props.commands).toEqual([]);
    expect(emptied.modal?.props.catalogEmpty).toBe(true);
  });

  describe("Manage commands", () => {
    it.each(["draft", "new-workspace", "agent"] as const)(
      "opens settings from %s and closes the picker without touching the composer",
      (context) => {
        const { render, renderCurrent, openFromButton, openSettings, setPrompt, focus, toast } =
          picker();
        render([cmd("review")], "the diff", context);
        openFromButton("the diff", context).props.onManageCommands();
        expect(openSettings).toHaveBeenCalledOnce();
        expect(renderCurrent("the diff", context).modal).toBeUndefined();
        expect(setPrompt).not.toHaveBeenCalled();
        expect(focus).not.toHaveBeenCalled();
        expect(toast.show).not.toHaveBeenCalled();
        expect(toast.error).not.toHaveBeenCalled();
      },
    );

    it("still opens settings after the composer changed since the picker settled", async () => {
      const { render, renderCurrent, openSettings, setPrompt, toast } = picker();
      const { binding } = render([cmd("review")], "the diff");
      await binding![1]({ action: "picker.open" });
      await settle();

      const latest = renderCurrent("a newer prompt");
      latest.modal!.props.onManageCommands();
      expect(openSettings).toHaveBeenCalledOnce();
      expect(toast.show).not.toHaveBeenCalled();
      expect(setPrompt).not.toHaveBeenCalled();
      expect(renderCurrent("a newer prompt").modal).toBeUndefined();
    });

    it.each(["context", "host", "unmount"] as const)(
      "does nothing after a change to %s",
      (change) => {
        const { render, renderCurrent, openFromButton, unmount, openSettings, toast } = picker();
        render([cmd("review")], "the diff");
        const modal = openFromButton("the diff");

        if (change === "context") renderCurrent("", "new-workspace");
        if (change === "host") renderCurrent("", "draft", { hostId: "other-host" });
        if (change === "unmount") unmount();
        modal.props.onManageCommands();

        expect(openSettings).not.toHaveBeenCalled();
        expect(toast.error).not.toHaveBeenCalled();
      },
    );

    it("reports a failure to open settings and keeps the picker open", () => {
      const { render, renderCurrent, openFromButton, openSettings, toast } = picker();
      openSettings.mockImplementation(() => {
        throw new Error("Plugin settings screen is unavailable: commands");
      });
      render([cmd("review")], "the diff");
      openFromButton("the diff").props.onManageCommands();
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("Plugin settings screen is unavailable: commands"),
      );
      expect(renderCurrent("the diff").modal).toBeDefined();
    });
  });

  it("uses picker arguments as typed instead of the message", () => {
    const { render, openFromButton, setPrompt, focus } = picker();
    const review = cmd("review", "Review $ARGUMENTS");
    for (const [args, expected] of [
      ["the last commit", "Review the last commit"],
      // Empty arguments still override a non-empty message.
      ["", "Review"],
      // Arguments that look like an invocation stay literal.
      ["/review foo", "Review /review foo"],
    ] as const) {
      setPrompt.mockClear();
      render([review], "/review the diff");
      openFromButton("/review the diff").props.onPick("review", args);
      expect(setPrompt).toHaveBeenCalledExactlyOnceWith(expected);
      expect(focus).toHaveBeenLastCalledWith({
        selection: { start: expected.length, end: expected.length },
      });
    }
  });

  it("fills positional placeholders from quoted picker arguments", () => {
    const { render, openFromButton, setPrompt } = picker();
    render([cmd("check", "Check $1 then $2")], "the diff");
    openFromButton("the diff").props.onPick("check", '"a b" c d');
    expect(setPrompt).toHaveBeenCalledExactlyOnceWith("Check a b then c d");
  });

  it.each([
    {
      label: "empty arguments for an $ARGUMENTS-only template",
      command: cmd("only", "$ARGUMENTS"),
      args: "",
      error: "/only has no prompt",
    },
    {
      label: "a shell block",
      command: cmd("sh", "Run !`ls`"),
      args: "x",
      error: "/sh uses shell blocks, which Paseo doesn't run yet.",
    },
  ])("closes the picker and reports $label", async ({ command, args, error }) => {
    const { render, renderCurrent, openFromButton, setPrompt, toast } = picker();
    render([command], "the diff");
    openFromButton("the diff").props.onPick(command.name, args);
    await flush();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(error);
    expect(setPrompt).not.toHaveBeenCalled();
    expect(renderCurrent("the diff").modal).toBeUndefined();
  });

  it.each([
    {
      change: "a newer prompt",
      prompt: "a newer prompt",
      options: {},
      expected: "Review a newer prompt",
    },
    {
      change: "a new snapshot with the same prompt",
      prompt: "the diff",
      options: { setPrompt: vi.fn() },
      expected: "Review the diff",
    },
  ])(
    "keeps the picker open after $change, inserting on the next pick",
    async ({ prompt, options, expected }) => {
      const { render, renderCurrent, setPrompt, focus, toast } = picker();
      const { binding } = render([cmd("review", "Review $ARGUMENTS")], "the diff");
      await binding![1]({ action: "picker.open" });
      const { modal } = renderCurrent("the diff");
      expect(modal).toBeDefined();
      await settle();

      const latest = renderCurrent(prompt, "draft", options);
      expect(latest.modal).toBeDefined();
      latest.modal!.props.onPick("review");

      expect(toast.show).toHaveBeenCalledExactlyOnceWith(
        "Nothing was inserted because the composer changed. Pick again to insert.",
        { variant: "warning" },
      );
      expect(toast.error).not.toHaveBeenCalled();
      expect(setPrompt).not.toHaveBeenCalled();
      expect(focus).not.toHaveBeenCalled();
      if (options.setPrompt) expect(options.setPrompt).not.toHaveBeenCalled();

      const rebased = renderCurrent(prompt, "draft", options);
      expect(rebased.modal).toBeDefined();
      rebased.modal!.props.onPick("review");
      expect(options.setPrompt ?? setPrompt).toHaveBeenCalledExactlyOnceWith(expected);
      expect(toast.show).toHaveBeenCalledOnce();
      expect(renderCurrent(prompt, "draft", options).modal).toBeUndefined();
    },
  );

  it.each([
    { when: "picking before it settles", pickEarly: true },
    { when: "after it settles", pickEarly: false },
  ])("adopts text published right after opening, $when", async ({ pickEarly }) => {
    const { render, renderCurrent, setPrompt, toast } = picker();
    // The shortcut fires before Paseo publishes the text typed just before it.
    const { binding } = render([cmd("review", "Review $ARGUMENTS")], "");
    await binding![1]({ action: "picker.open" });
    expect(renderCurrent("").modal).toBeDefined();
    renderCurrent("the last commit");
    if (!pickEarly) await settle();

    renderCurrent("the last commit").modal!.props.onPick("review");

    expect(toast.show).not.toHaveBeenCalled();
    expect(setPrompt).toHaveBeenCalledExactlyOnceWith("Review the last commit");
    expect(renderCurrent("the last commit").modal).toBeUndefined();
  });

  it("keeps an agent pick when only something other than the prompt changed, and rebases on a prompt edit", async () => {
    for (const edited of [false, true]) {
      const { render, renderCurrent, setPrompt, toast } = picker();
      const { binding } = render([cmd("review", "Review $ARGUMENTS")], "the diff", "agent");
      await binding![1]({ action: "picker.open" });
      expect(renderCurrent("the diff", "agent").modal).toBeDefined();
      await settle();

      // A new snapshot, as when the running agent's metadata or model changes.
      const latestSetPrompt = vi.fn();
      const prompt = edited ? "the diff, edited" : "the diff";
      const latest = renderCurrent(prompt, "agent", { setPrompt: latestSetPrompt });
      latest.modal!.props.onPick("review");

      expect(setPrompt).not.toHaveBeenCalled();
      if (edited) {
        expect(latestSetPrompt).not.toHaveBeenCalled();
        expect(toast.show).toHaveBeenCalledOnce();
        const rebased = renderCurrent(prompt, "agent", { setPrompt: latestSetPrompt });
        expect(rebased.modal).toBeDefined();
        rebased.modal!.props.onPick("review");
        expect(latestSetPrompt).toHaveBeenCalledExactlyOnceWith("Review the diff, edited");
      } else {
        expect(latestSetPrompt).toHaveBeenCalledExactlyOnceWith("Review the diff");
        expect(toast.show).not.toHaveBeenCalled();
      }
    }
  });

  it.each(["host", "unmount"] as const)(
    "declines the action from an obsolete handler after a change to %s",
    (change) => {
      const { render, renderCurrent, unmount } = picker();
      const { binding } = render([cmd("review")], "the diff");
      if (change === "host") renderCurrent("the diff", "draft", { hostId: "other-host" });
      if (change === "unmount") unmount();

      expect(binding![1]({ action: "picker.open" })).toEqual({ handled: false });
      if (change === "host") {
        expect(renderCurrent("the diff", "draft", { hostId: "other-host" }).modal).toBeUndefined();
      }
    },
  );

  it("closes the modal on dismissal, refocusing the composer without touching the prompt, and reopens from the action", async () => {
    const { render, renderCurrent, setPrompt, focus } = picker();
    const { binding } = render([cmd("review")], "the diff");
    await binding![1]({ action: "picker.open" });
    const { modal } = renderCurrent("the diff");
    expect(modal).toBeDefined();

    modal!.props.onOpenChange(true, { restoreFocus: true });
    expect(renderCurrent("the diff").modal).toBeDefined();
    expect(focus).not.toHaveBeenCalled();
    modal!.props.onOpenChange(false, { restoreFocus: true });
    const dismissed = renderCurrent("the diff");
    expect(dismissed.modal).toBeUndefined();
    expect(setPrompt).not.toHaveBeenCalled();
    // Without a selection, so the cursor stays where it was.
    expect(focus).toHaveBeenCalledExactlyOnceWith();

    await dismissed.binding![1]({ action: "picker.open" });
    expect(renderCurrent("the diff").modal).toBeDefined();
  });

  it("closes without refocusing when Paseo hides the picker's panel", async () => {
    const { render, renderCurrent, setPrompt, focus } = picker();
    const { binding } = render([cmd("review")], "the diff");
    await binding![1]({ action: "picker.open" });
    const { modal } = renderCurrent("the diff");

    modal!.props.onOpenChange(false, { restoreFocus: false });
    expect(renderCurrent("the diff").modal).toBeUndefined();
    expect(setPrompt).not.toHaveBeenCalled();
    // Focusing an agent's composer would reopen the tab the user just left.
    expect(focus).not.toHaveBeenCalled();
  });

  it("closes the modal when the scope changes and ignores a pick queued in the old scope", async () => {
    const { render, renderCurrent, setPrompt, focus, toast } = picker();
    const { binding } = render([cmd("review")], "the diff");
    await binding![1]({ action: "picker.open" });
    const { modal } = renderCurrent("the diff");
    expect(modal).toBeDefined();

    const options = { hostId: "other-host" };
    renderCurrent("other prompt", "draft", options);
    expect(renderCurrent("other prompt", "draft", options).modal).toBeUndefined();
    modal!.props.onPick("review");
    modal!.props.onOpenChange(false, { restoreFocus: true });

    expect(setPrompt).not.toHaveBeenCalled();
    // Neither a pick nor a dismissal from the old scope moves focus.
    expect(focus).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.show).not.toHaveBeenCalled();
  });

  it("shows a toast and preserves the prompt when a command is removed before a modal pick", async () => {
    const { render, renderCurrent, setState, setPrompt, focus, toast } = picker();
    const { binding } = render([cmd("review"), cmd("audit")], "Keep my prompt");
    await binding![1]({ action: "picker.open" });
    const { modal } = renderCurrent("Keep my prompt");
    expect(modal).toBeDefined();
    setState({ status: "ready", snapshot: { commands: [cmd("audit")], problems: [] } });

    modal!.props.onPick("review");
    await flush();

    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("/review was removed"),
    );
    expect(setPrompt).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
    expect(renderCurrent("Keep my prompt").modal).toBeUndefined();
  });

  it("reads the latest watched snapshot on a pick", () => {
    const { render, openFromButton, setState, setPrompt, focus } = picker();
    const review = cmd("review", "Old: $ARGUMENTS");
    render([review], "/review the diff");
    const modal = openFromButton("/review the diff");
    setState({
      status: "ready",
      snapshot: { commands: [{ ...review, template: "New: $ARGUMENTS" }], problems: [] },
    });

    modal.props.onPick("review");

    expect(setPrompt).toHaveBeenCalledExactlyOnceWith("New: the diff");
    expect(focus).toHaveBeenCalledExactlyOnceWith({ selection: { start: 13, end: 13 } });
  });

  it("expands a stale quick action against the latest committed composer when still invoked", async () => {
    const { render, renderCurrent } = picker();
    const review = cmd("review", "Review $ARGUMENTS");
    const staleSetPrompt = vi.fn();
    const staleFocus = vi.fn(async () => {});
    const latestSetPrompt = vi.fn();
    const latestFocus = vi.fn(async () => {});
    const { expandButton } = render([review], "/review the diff", "draft", {
      setPrompt: staleSetPrompt,
      focus: staleFocus,
    });
    expect(expandButton!.props.title).toBe("Expand /review");

    renderCurrent("/review the latest diff", "draft", {
      setPrompt: latestSetPrompt,
      focus: latestFocus,
    });
    await expandButton!.props.onPress({});

    expect(staleSetPrompt).not.toHaveBeenCalled();
    expect(staleFocus).not.toHaveBeenCalled();
    expect(latestSetPrompt).toHaveBeenCalledExactlyOnceWith("Review the latest diff");
    expect(latestFocus).toHaveBeenCalledExactlyOnceWith({ selection: { start: 22, end: 22 } });
  });

  it.each(["/fix the diff", "/rev", "the diff", "  "])(
    "leaves %j alone when a stale quick action no longer matches",
    async (nextPrompt) => {
      const { render, renderCurrent } = picker();
      const staleSetPrompt = vi.fn();
      const staleFocus = vi.fn(async () => {});
      const latestSetPrompt = vi.fn();
      const latestFocus = vi.fn(async () => {});
      const { expandButton } = render([cmd("review"), cmd("fix")], "/review the diff", "draft", {
        setPrompt: staleSetPrompt,
        focus: staleFocus,
      });

      renderCurrent(nextPrompt, "draft", { setPrompt: latestSetPrompt, focus: latestFocus });
      await expandButton!.props.onPress({});

      expect(staleSetPrompt).not.toHaveBeenCalled();
      expect(staleFocus).not.toHaveBeenCalled();
      expect(latestSetPrompt).not.toHaveBeenCalled();
      expect(latestFocus).not.toHaveBeenCalled();
    },
  );

  it("refuses commands with shell blocks without touching the prompt", async () => {
    const { render, openFromButton, renderCurrent, setPrompt, focus, toast } = picker();
    const { expandButton } = render([cmd("sh", "Run !`ls`")], "/sh args");

    await expect(expandButton!.props.onPress({})).rejects.toThrow(/shell blocks/);
    openFromButton("/sh args").props.onPick("sh");
    await flush();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/shell blocks/));
    expect(renderCurrent("/sh args").modal).toBeUndefined();
    expect(setPrompt).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
  });

  it("reports without calling focus when setPrompt throws synchronously", async () => {
    const { render, openFromButton, setPrompt, focus, toast } = picker();
    setPrompt.mockImplementation(() => {
      throw new Error("Composer is locked");
    });
    render([cmd("review", "Review $ARGUMENTS")], "the diff");

    openFromButton("the diff").props.onPick("review");
    await flush();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith("Composer is locked");
    expect(focus).not.toHaveBeenCalled();
  });

  it("swallows focus rejection after replacing the prompt", async () => {
    const { render, openFromButton, setPrompt, focus, toast } = picker();
    focus.mockRejectedValue(new Error("Focus unavailable"));
    render([cmd("review", "Review $ARGUMENTS")], "the diff");

    openFromButton("the diff").props.onPick("review");
    await flush();
    expect(setPrompt).toHaveBeenCalledExactlyOnceWith("Review the diff");
    expect(focus).toHaveBeenCalledExactlyOnceWith({ selection: { start: 15, end: 15 } });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each(["context", "host", "unmount"] as const)(
    "ignores obsolete callbacks after a change to %s",
    async (change) => {
      const { render, renderCurrent, openFromButton, unmount, setPrompt, focus, toast } = picker();
      const review = cmd("review", "Review $ARGUMENTS");
      const { expandButton, commandsButton } = render([review], "/review the diff");
      const modal = openFromButton("/review the diff");

      if (change === "context") renderCurrent("", "new-workspace");
      if (change === "host") renderCurrent("", "draft", { hostId: "other-host" });
      if (change === "unmount") unmount();

      await expandButton!.props.onPress({});
      void commandsButton!.props.onPress({});
      modal.props.onPick("review", "x");

      if (change === "context") expect(renderCurrent("", "new-workspace").modal).toBeUndefined();
      if (change === "host")
        expect(renderCurrent("", "draft", { hostId: "other-host" }).modal).toBeUndefined();
      expect(setPrompt).not.toHaveBeenCalled();
      expect(focus).not.toHaveBeenCalled();
      expect(toast.show).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    },
  );

  it.each([
    { context: "draft", status: "unreadable" },
    { context: "new-workspace", status: "error" },
  ] as const)(
    "hides the $context picker when $status and refuses queued clicks until recovery",
    async ({ context, status }) => {
      const prompt = "/review the diff";
      const { render, renderCurrent, openFromButton, setState, setPrompt, focus, toast } = picker();
      const review = cmd("review", "Old: $ARGUMENTS");
      const lastGood = { commands: [review], problems: [] };
      const { expandButton, commandsButton } = render([review], prompt, context);
      const modal = openFromButton(prompt, context);

      setState({ status, error: "unavailable", lastGood });
      const unavailable = renderCurrent(prompt, context);
      expectUnavailable(unavailable);
      expect(unavailable.modal).toBeUndefined();
      void commandsButton!.props.onPress({});
      expect(renderCurrent(prompt, context).modal).toBeUndefined();
      modal.props.onPick("review");
      await flush();
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("Slash commands are unavailable"),
      );
      await expect(expandButton!.props.onPress({})).rejects.toThrow(
        "Slash commands are unavailable",
      );
      expect(setPrompt).not.toHaveBeenCalled();
      expect(focus).not.toHaveBeenCalled();

      setState({
        status: "ready",
        snapshot: { commands: [{ ...review, template: "New: $ARGUMENTS" }], problems: [] },
      });
      await expandButton!.props.onPress({});
      expect(setPrompt).toHaveBeenCalledExactlyOnceWith("New: the diff");
      expect(focus).toHaveBeenCalledExactlyOnceWith({ selection: { start: 13, end: 13 } });
    },
  );
});
