import {
  useComposer,
  useSettings,
  type PluginComposer,
  type PluginComposerItemProps,
  type SettingsState,
} from "@getpaseo/plugin/client";
import { Action, Select, type ActionProps, type SelectProps } from "@getpaseo/plugin/client/ui";
import {
  Children, isValidElement, useLayoutEffect, useMemo, useRef,
  type DependencyList, type FunctionComponent, type ReactElement, type ReactNode,
} from "react";
import { describe, expect, it, vi } from "vitest";
import type { Command } from "../shared/commands";
import { composerSettings } from "../shared/settings";
import { runnableCommands, type CommandStoreState } from "./command-store";
import { createComposerItem } from "./composer-item";
import { expandPrompt, parseInvocation } from "./composer";

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useLayoutEffect: vi.fn(),
  useMemo: vi.fn(),
  useRef: vi.fn(),
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
}));
vi.mock("@getpaseo/plugin/client", () => ({ useComposer: vi.fn(), useSettings: vi.fn() }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Action: () => null, Select: () => null }));

type ComposerSettingsState = SettingsState<typeof composerSettings.schema>;

function settingsState(
  state:
    | { status: "loading" }
    | { status: "error"; error: string }
    | { status: "invalid"; error: string; revision: string }
    | { status: "ready"; alwaysShowPicker: boolean; revision?: string },
): ComposerSettingsState {
  const actions = {
    saving: false,
    saveError: null,
    save: vi.fn(async () => true),
    reset: vi.fn(async () => true),
    reload: vi.fn(async () => {}),
  };
  if (state.status === "ready") {
    return {
      status: "ready",
      values: { alwaysShowPicker: state.alwaysShowPicker },
      revision: state.revision ?? "r1",
      ...actions,
    };
  }
  return { ...state, ...actions };
}

describe("composerSettings", () => {
  it("defines a host-scoped setting that defaults alwaysShowPicker to false", () => {
    expect(composerSettings.id).toBe("composer");
    expect(composerSettings.scope).toBe("host");
    expect(composerSettings.version).toBe(1);
    expect(composerSettings.schema.parse({})).toEqual({ alwaysShowPicker: false });
  });
});

function cmd(name: string, template = "Do it", description = ""): Command {
  return { name, fileName: `${name}.md`, revision: "r", description, template, warnings: [] };
}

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
});

describe("composer picker", () => {
  function picker(initialSettings: ComposerSettingsState = settingsState({ status: "ready", alwaysShowPicker: false })) {
    let state: CommandStoreState = { status: "loading" };
    let settings = initialSettings;
    const setPrompt = vi.fn();
    const focus = vi.fn(async () => {});
    const memos: { deps: DependencyList; value: unknown }[] = [];
    const activeRef = { current: null };
    let effectDeps: DependencyList | undefined;
    let cleanup: (() => void) | void;
    const Picker = createComposerItem({
      getState: () => state,
      listen: () => () => {},
      dispose: () => {},
    }) as FunctionComponent<PluginComposerItemProps>;

    function renderCurrent(
      prompt = "",
      context: PluginComposer["context"] = "draft",
      options: {
        hostId?: string;
        setPrompt?: PluginComposer["setPrompt"];
        focus?: PluginComposer["focus"];
      } = {},
    ) {
      const composer: Pick<PluginComposer, "context" | "prompt" | "setPrompt" | "focus"> = {
        context,
        prompt,
        setPrompt: options.setPrompt ?? setPrompt,
        focus: options.focus ?? focus,
      };
      vi.mocked(useComposer).mockReturnValue(composer as PluginComposer);
      vi.mocked(useSettings).mockReturnValue(settings as SettingsState<any>);
      vi.mocked(useRef).mockReturnValue(activeRef);
      let memoIndex = 0;
      vi.mocked(useMemo).mockImplementation(<T,>(factory: () => T, deps: DependencyList) => {
        const index = memoIndex++;
        const memo = memos[index];
        if (memo && deps.length === memo.deps.length && deps.every((dep, i) => Object.is(dep, memo.deps[i]))) {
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
      return tree;
    }

    function render(
      nextCommands: Command[],
      prompt = "",
      context?: PluginComposer["context"],
      options?: Parameters<typeof renderCurrent>[2],
    ) {
      state = { status: "ready", snapshot: { commands: nextCommands, problems: [] } };
      const tree = renderCurrent(prompt, context, options);
      if (!isValidElement<{ children: ReactNode }>(tree)) throw new Error("Missing composer controls");
      const children = Children.toArray(tree.props.children);
      const action = children.find((child): child is ReactElement<ActionProps> =>
        isValidElement<ActionProps>(child) && child.type === Action,
      );
      const select = children.find((child): child is ReactElement<SelectProps> =>
        isValidElement<SelectProps>(child) && child.type === Select,
      );
      if (!select) throw new Error("Missing command picker");
      return { action, select };
    }

    return {
      render,
      renderCurrent,
      setPrompt,
      focus,
      setState: (next: CommandStoreState) => {
        state = next;
      },
      setSettings: (next: ComposerSettingsState) => {
        settings = next;
      },
      unmount: () => {
        const runCleanup = cleanup;
        cleanup = undefined;
        effectDeps = undefined;
        runCleanup?.();
      },
    };
  }

  it.each(["draft", "new-workspace"] as const)("renders controls in %s without a live prompt getter", (context) => {
    const { render } = picker();
    const commands = [cmd("review", "Review $ARGUMENTS")];

    const idle = render(commands, "the diff", context);
    expect(idle.action).toBeUndefined();
    expect(idle.select.props.value).toBe("");

    const invoked = render(commands, "/review the diff", context);
    expect(invoked.action?.props.title).toBe("Expand /review");
    expect(invoked.select.props.value).toBe("review");
  });

  it.each([
    { label: "disabled", next: settingsState({ status: "ready", alwaysShowPicker: false }) },
    { label: "loading", next: settingsState({ status: "loading" }) },
    { label: "error", next: settingsState({ status: "error", error: "offline" }) },
    { label: "invalid", next: settingsState({ status: "invalid", error: "bad", revision: "r0" }) },
  ])("hides controls in an existing agent when settings are $label", ({ next }) => {
    const { renderCurrent, setState } = picker(next);
    setState({ status: "ready", snapshot: { commands: [cmd("review")], problems: [] } });

    expect(renderCurrent("/review the diff", "agent")).toBeNull();
  });

  it("shows only a stable Commands picker in an existing agent when enabled and expands prompts in place", async () => {
    const { render, renderCurrent, setState, setPrompt, focus } = picker(
      settingsState({ status: "ready", alwaysShowPicker: true }),
    );
    const commands = [cmd("review", "Review $ARGUMENTS"), cmd("audit", "Audit $ARGUMENTS")];

    const typed = render(commands, "/review the diff", "agent");
    expect(typed.action).toBeUndefined();
    expect(typed.select.props.title).toBe("Commands");
    expect(typed.select.props.value).toBe("");

    await typed.select.props.onValueChange({ value: "review" });
    expect(setPrompt).toHaveBeenCalledExactlyOnceWith("Review the diff");
    expect(focus).toHaveBeenCalledExactlyOnceWith({ selection: { start: 15, end: 15 } });

    setPrompt.mockClear();
    focus.mockClear();
    const plain = render(commands, "the diff", "agent");
    expect(plain.action).toBeUndefined();
    expect(plain.select.props.value).toBe("");

    await plain.select.props.onValueChange({ value: "audit" });
    expect(setPrompt).toHaveBeenCalledExactlyOnceWith("Audit the diff");
    expect(focus).toHaveBeenCalledExactlyOnceWith({ selection: { start: 14, end: 14 } });

    // Empty or stale catalogs still hide the agent picker when enabled.
    setState({ status: "ready", snapshot: { commands: [], problems: [] } });
    expect(renderCurrent("", "agent")).toBeNull();
    setState({ status: "unreadable", error: "denied", lastGood: { commands, problems: [] } });
    expect(renderCurrent("", "agent")).toBeNull();
  });

  it.each(["draft", "new-workspace"] as const)(
    "keeps Expand and selected value in %s regardless of the existing-agent setting",
    (context) => {
      const { render } = picker(settingsState({ status: "ready", alwaysShowPicker: true }));
      const invoked = render([cmd("review", "Review $ARGUMENTS")], "/review the diff", context);
      expect(invoked.action?.props.title).toBe("Expand /review");
      expect(invoked.select.props.value).toBe("review");
    },
  );

  it("hides the agent picker and ignores delayed callbacks when the setting is turned off or becomes non-ready", async () => {
    const { render, renderCurrent, setSettings, setPrompt, focus } = picker(
      settingsState({ status: "ready", alwaysShowPicker: true }),
    );
    const { select } = render([cmd("review", "Review $ARGUMENTS")], "/review the diff", "agent");

    setSettings(settingsState({ status: "ready", alwaysShowPicker: false }));
    expect(renderCurrent("/review the diff", "agent")).toBeNull();
    await select.props.onValueChange({ value: "review" });
    expect(setPrompt).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();

    setSettings(settingsState({ status: "ready", alwaysShowPicker: true }));
    const reenabled = render([cmd("review", "Review $ARGUMENTS")], "/review the diff", "agent");
    setSettings(settingsState({ status: "loading" }));
    expect(renderCurrent("/review the diff", "agent")).toBeNull();
    await reenabled.select.props.onValueChange({ value: "review" });
    expect(setPrompt).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
  });

  it("invalidates stale draft callbacks after transitioning to an existing agent when enabled", async () => {
    const { render, renderCurrent, setPrompt, focus } = picker(
      settingsState({ status: "ready", alwaysShowPicker: true }),
    );
    const { action, select } = render([cmd("review", "Review $ARGUMENTS")], "/review the diff", "draft");

    renderCurrent("agent prompt", "agent");
    await action!.props.onPress({});
    await select.props.onValueChange({ value: "review" });

    expect(setPrompt).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
  });

  it("hides controls while loading or when there are no runnable commands", () => {
    const { renderCurrent, setState } = picker();

    expect(renderCurrent("", "draft")).toBeNull();

    setState({ status: "ready", snapshot: { commands: [], problems: [] } });
    expect(renderCurrent("", "draft")).toBeNull();

    setState({ status: "ready", snapshot: { commands: [cmd("clear"), cmd("Bad_name")], problems: [] } });
    expect(renderCurrent("", "new-workspace")).toBeNull();
  });

  it("provides sorted synchronous options and reflects the displayed command in the select value", () => {
    const { render } = picker();
    const commands = [cmd("review", "Review $ARGUMENTS", " Review \n changes "), cmd("audit"), cmd("clear")];
    const { select, action } = render(commands, "the diff");

    expect(action).toBeUndefined();
    expect(select.props.title).toBe("Commands");
    expect(select.props.value).toBe("");
    expect(select.props.options).toEqual([
      { value: "audit", label: "/audit", description: "audit" },
      { value: "review", label: "/review", description: "Review changes" },
    ]);
    expect(render(commands, "/review the diff").select.props.value).toBe("review");
  });

  it("reuses memoized options across prompt updates while the snapshot is unchanged", () => {
    const { render, renderCurrent } = picker();
    const { select } = render([cmd("review", "Review $ARGUMENTS", "Review changes")], "a");
    const nextTree = renderCurrent("ab");
    if (!isValidElement<{ children: ReactNode }>(nextTree)) throw new Error("Missing composer controls");
    const nextSelect = Children.toArray(nextTree.props.children).find((child): child is ReactElement<SelectProps> =>
      isValidElement<SelectProps>(child) && child.type === Select,
    );
    expect(nextSelect?.props.options).toBe(select.props.options);
  });

  it("reads the latest watched snapshot on click, even when re-selecting the displayed command", async () => {
    const { render, setState, setPrompt, focus } = picker();
    const review = cmd("review", "Old: $ARGUMENTS");
    const { select } = render([review], "/review the diff");
    setState({
      status: "ready",
      snapshot: { commands: [{ ...review, template: "New: $ARGUMENTS" }], problems: [] },
    });

    await select.props.onValueChange({ value: select.props.value });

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
    const { action } = render([review], "/review the diff", "draft", {
      setPrompt: staleSetPrompt,
      focus: staleFocus,
    });
    expect(action!.props.title).toBe("Expand /review");

    renderCurrent("/review the latest diff", "draft", {
      setPrompt: latestSetPrompt,
      focus: latestFocus,
    });
    await action!.props.onPress({});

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
      const { action } = render([cmd("review"), cmd("fix")], "/review the diff", "draft", {
        setPrompt: staleSetPrompt,
        focus: staleFocus,
      });

      renderCurrent(nextPrompt, "draft", { setPrompt: latestSetPrompt, focus: latestFocus });
      await action!.props.onPress({});

      expect(staleSetPrompt).not.toHaveBeenCalled();
      expect(staleFocus).not.toHaveBeenCalled();
      expect(latestSetPrompt).not.toHaveBeenCalled();
      expect(latestFocus).not.toHaveBeenCalled();
    },
  );

  it("expands a stale select click against the latest committed prompt and composer methods", async () => {
    const { render, renderCurrent } = picker();
    const staleSetPrompt = vi.fn();
    const staleFocus = vi.fn(async () => {});
    const latestSetPrompt = vi.fn();
    const latestFocus = vi.fn(async () => {});
    const { select } = render([cmd("review", "Review $ARGUMENTS")], "/review the diff", "draft", {
      setPrompt: staleSetPrompt,
      focus: staleFocus,
    });

    renderCurrent("/fix the latest diff", "draft", {
      setPrompt: latestSetPrompt,
      focus: latestFocus,
    });
    await select.props.onValueChange({ value: "review" });

    expect(staleSetPrompt).not.toHaveBeenCalled();
    expect(staleFocus).not.toHaveBeenCalled();
    expect(latestSetPrompt).toHaveBeenCalledExactlyOnceWith("Review /fix the latest diff");
    expect(latestFocus).toHaveBeenCalledExactlyOnceWith({ selection: { start: 27, end: 27 } });
  });

  it("rejects selecting a removed command without touching the prompt", async () => {
    const { render, setState, setPrompt, focus } = picker();
    const { select } = render([cmd("review")], "Keep my prompt");
    setState({ status: "ready", snapshot: { commands: [cmd("audit")], problems: [] } });

    await expect(select.props.onValueChange({ value: "review" })).rejects.toThrow("/review was removed");
    expect(setPrompt).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
  });

  it("rejects commands with shell blocks without touching the prompt", async () => {
    const { render, setPrompt, focus } = picker();
    const { select } = render([cmd("sh", "Run !`ls`")], "args");

    await expect(select.props.onValueChange({ value: "sh" })).rejects.toThrow(/shell blocks/);
    expect(setPrompt).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
  });

  it("rejects without calling focus when setPrompt throws synchronously", async () => {
    const { render, setPrompt, focus } = picker();
    setPrompt.mockImplementation(() => {
      throw new Error("Composer is locked");
    });
    const { select } = render([cmd("review", "Review $ARGUMENTS")], "the diff");

    await expect(select.props.onValueChange({ value: "review" })).rejects.toThrow("Composer is locked");
    expect(focus).not.toHaveBeenCalled();
  });

  it("swallows focus rejection after replacing the prompt", async () => {
    const { render, setPrompt, focus } = picker();
    focus.mockRejectedValue(new Error("Focus unavailable"));
    const { select } = render([cmd("review", "Review $ARGUMENTS")], "the diff");

    await expect(select.props.onValueChange({ value: "review" })).resolves.toBeUndefined();
    expect(setPrompt).toHaveBeenCalledExactlyOnceWith("Review the diff");
    expect(focus).toHaveBeenCalledExactlyOnceWith({ selection: { start: 15, end: 15 } });
  });

  it.each(["context", "host", "unmount"] as const)(
    "ignores obsolete callbacks after a change to %s",
    async (change) => {
      const { render, renderCurrent, unmount, setPrompt, focus } = picker();
      const review = cmd("review", "Review $ARGUMENTS");
      const { action, select } = render([review], "/review the diff");

      if (change === "context") renderCurrent("", "new-workspace");
      if (change === "host") renderCurrent("", "draft", { hostId: "other-host" });
      if (change === "unmount") unmount();

      await action!.props.onPress({});
      await select.props.onValueChange({ value: "review" });

      expect(setPrompt).not.toHaveBeenCalled();
      expect(focus).not.toHaveBeenCalled();
    },
  );

  it.each([
    { context: "draft", status: "unreadable" },
    { context: "new-workspace", status: "error" },
  ] as const)("hides the $context picker when $status and refuses queued clicks until recovery", async ({ context, status }) => {
    const prompt = "/review the diff";
    const { render, renderCurrent, setState, setPrompt, focus } = picker();
    const review = cmd("review", "Old: $ARGUMENTS");
    const lastGood = { commands: [review], problems: [] };
    const { action, select } = render([review], prompt, context);

    setState({ status, error: "unavailable", lastGood });
    expect(renderCurrent(prompt, context)).toBeNull();
    await expect(action!.props.onPress({})).rejects.toThrow("Slash commands are unavailable");
    await expect(select.props.onValueChange({ value: "review" })).rejects.toThrow("Slash commands are unavailable");
    expect(setPrompt).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();

    setState({ status: "ready", snapshot: { commands: [{ ...review, template: "New: $ARGUMENTS" }], problems: [] } });
    await action!.props.onPress({});
    expect(setPrompt).toHaveBeenCalledExactlyOnceWith("New: the diff");
    expect(focus).toHaveBeenCalledExactlyOnceWith({ selection: { start: 13, end: 13 } });
  });
});
