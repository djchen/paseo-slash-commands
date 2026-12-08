import {
  useActionHandler,
  useComposer,
  useSettings,
  type PluginComposer,
  type PluginComposerItemProps,
  type SettingsState,
} from "@getpaseo/plugin/client";
import { Action, Select, useToast, type ActionProps, type SelectProps } from "@getpaseo/plugin/client/ui";
import {
  Children, isValidElement, useLayoutEffect, useMemo, useRef, useState,
  type ComponentProps, type DependencyList, type FunctionComponent, type ReactElement, type ReactNode,
} from "react";
import { describe, expect, it, vi } from "vitest";
import type { Command } from "../shared/commands";
import { composerSettings } from "../shared/settings";
import { CommandPickerModal } from "./command-picker-modal";
import { runnableCommands, type CommandStoreState } from "./command-store";
import { createComposerItem } from "./composer-item";
import { makeSettings, type ComposerSettingsState } from "./composer-settings.fixture";
import { expandPrompt, parseInvocation } from "./composer";

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useLayoutEffect: vi.fn(),
  useMemo: vi.fn(),
  useRef: vi.fn(),
  useState: vi.fn(),
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
}));
vi.mock("@getpaseo/plugin/client", () => ({
  useActionHandler: vi.fn(), useComposer: vi.fn(), useSettings: vi.fn(),
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  Action: () => null, Modal: () => null, Select: () => null, useToast: vi.fn(),
}));
vi.mock("./command-picker-modal", () => ({ CommandPickerModal: () => null }));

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
  function picker(initialSettings = makeSettings()) {
    let state: CommandStoreState = { status: "loading" };
    let settings = initialSettings;
    const setPrompt = vi.fn();
    const focus = vi.fn(async () => {});
    const toast = { show: vi.fn(), error: vi.fn() };
    let opened: unknown = null;
    let lastComposer: PluginComposer | undefined;
    const activeRef = { current: null };
    const memos: { deps: DependencyList; value: unknown }[] = [];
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
      const fields: Pick<PluginComposer, "context" | "prompt" | "setPrompt" | "focus"> = {
        context,
        prompt,
        setPrompt: options.setPrompt ?? setPrompt,
        focus: options.focus ?? focus,
      };
      // Like the host, hand out the exact same snapshot until something in it changes.
      const unchanged =
        lastComposer !== undefined &&
        (Object.keys(fields) as (keyof typeof fields)[]).every((key) => Object.is(lastComposer![key], fields[key]));
      const composer = unchanged ? lastComposer! : (fields as PluginComposer);
      lastComposer = composer;
      vi.mocked(useComposer).mockReturnValue(composer);
      vi.mocked(useSettings).mockReturnValue(settings as SettingsState<any>);
      vi.mocked(useToast).mockReturnValue(toast);
      const actionHandler = vi.mocked(useActionHandler);
      actionHandler.mockClear();
      vi.mocked(useRef).mockReturnValue(activeRef);
      vi.mocked(useState).mockImplementation(<S,>() => [
        opened as S,
        (next) => {
          opened = typeof next === "function" ? (next as (prev: S) => S)(opened as S) : next;
        },
      ]);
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
      const children = isValidElement<{ children: ReactNode }>(tree) ? Children.toArray(tree.props.children) : [];
      const action = children.find((child): child is ReactElement<ActionProps> =>
        isValidElement<ActionProps>(child) && child.type === Action,
      );
      const select = children.find((child): child is ReactElement<SelectProps> =>
        isValidElement<SelectProps>(child) && child.type === Select,
      );
      const modal = children.find((child): child is ReactElement<ComponentProps<typeof CommandPickerModal>> =>
        isValidElement<ComponentProps<typeof CommandPickerModal>>(child) && child.type === CommandPickerModal,
      );
      return { action, select, modal, binding: actionHandler.mock.lastCall };
    }

    function render(
      nextCommands: Command[],
      prompt = "",
      context?: PluginComposer["context"],
      options?: Parameters<typeof renderCurrent>[2],
    ) {
      state = { status: "ready", snapshot: { commands: nextCommands, problems: [] } };
      const controls = renderCurrent(prompt, context, options);
      if (!controls.select) throw new Error("Missing command picker");
      return { ...controls, select: controls.select };
    }

    return {
      render,
      renderCurrent,
      setPrompt,
      focus,
      toast,
      setState: (next: CommandStoreState) => {
        state = next;
      },
      setSettings: (next: ComposerSettingsState) => {
        settings = next;
      },
      unmount: () => cleanup?.(),
    };
  }

  function expectUnavailable(controls: ReturnType<ReturnType<typeof picker>["renderCurrent"]>) {
    expect(controls.action).toBeUndefined();
    expect(controls.select).toBeUndefined();
    expect(controls.binding).toEqual([
      "picker.open", expect.any(Function), expect.objectContaining({ enabled: false }),
    ]);
  }

  it.each(["draft", "new-workspace"] as const)("renders controls in %s without a live prompt getter", (context) => {
    const { render } = picker();
    const commands = [cmd("review", "Review $ARGUMENTS")];

    const idle = render(commands, "the diff", context);
    expect(idle.action).toBeUndefined();
    expect(idle.select.props.value).toBe("");
    expect(idle.binding?.[2]?.enabled).toBe(true);

    const invoked = render(commands, "/review the diff", context);
    expect(invoked.action?.props.title).toBe("Expand /review");
    expect(invoked.select.props.value).toBe("review");
  });

  it.each([
    { label: "disabled", next: makeSettings() },
    { label: "loading", next: makeSettings({ status: "loading" }) },
    { label: "error", next: makeSettings({ status: "error", error: "offline" }) },
    { label: "invalid", next: makeSettings({ status: "invalid", error: "bad", revision: "r0" }) },
  ])("hides controls in an existing agent when settings are $label", ({ next }) => {
    const { renderCurrent, setState } = picker(next);
    setState({ status: "ready", snapshot: { commands: [cmd("review")], problems: [] } });

    expectUnavailable(renderCurrent("/review the diff", "agent"));
  });

  it("shows only a stable Commands picker in an existing agent when enabled and expands prompts in place", async () => {
    const { render, renderCurrent, setState, setPrompt, focus } = picker(
      makeSettings({ values: { alwaysShowPicker: true } }),
    );
    const commands = [cmd("review", "Review $ARGUMENTS"), cmd("audit", "Audit $ARGUMENTS")];

    const typed = render(commands, "/review the diff", "agent");
    expect(typed.action).toBeUndefined();
    expect(typed.select.props.title).toBe("Commands");
    expect(typed.select.props.value).toBe("");
    expect(typed.binding?.[2]?.enabled).toBe(true);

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
    expectUnavailable(renderCurrent("", "agent"));
    setState({ status: "unreadable", error: "denied", lastGood: { commands, problems: [] } });
    expectUnavailable(renderCurrent("", "agent"));
  });

  it.each(["draft", "new-workspace"] as const)(
    "keeps Expand and selected value in %s regardless of the existing-agent setting",
    (context) => {
      const { render } = picker(makeSettings({ values: { alwaysShowPicker: true } }));
      const invoked = render([cmd("review", "Review $ARGUMENTS")], "/review the diff", context);
      expect(invoked.action?.props.title).toBe("Expand /review");
      expect(invoked.select.props.value).toBe("review");
    },
  );

  it("hides the agent picker and ignores delayed callbacks when the setting is turned off or becomes non-ready", async () => {
    const { render, renderCurrent, setSettings, setPrompt, focus } = picker(
      makeSettings({ values: { alwaysShowPicker: true } }),
    );
    const { select } = render([cmd("review", "Review $ARGUMENTS")], "/review the diff", "agent");

    setSettings(makeSettings());
    expectUnavailable(renderCurrent("/review the diff", "agent"));
    await select.props.onValueChange({ value: "review" });
    expect(setPrompt).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();

    setSettings(makeSettings({ values: { alwaysShowPicker: true } }));
    const reenabled = render([cmd("review", "Review $ARGUMENTS")], "/review the diff", "agent");
    setSettings(makeSettings({ status: "loading" }));
    expectUnavailable(renderCurrent("/review the diff", "agent"));
    await reenabled.select.props.onValueChange({ value: "review" });
    expect(setPrompt).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
  });

  it("invalidates stale draft callbacks after transitioning to an existing agent when enabled", async () => {
    const { render, renderCurrent, setPrompt, focus } = picker(
      makeSettings({ values: { alwaysShowPicker: true } }),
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

    expectUnavailable(renderCurrent("", "draft"));

    setState({ status: "ready", snapshot: { commands: [], problems: [] } });
    expectUnavailable(renderCurrent("", "draft"));

    setState({ status: "ready", snapshot: { commands: [cmd("clear"), cmd("Bad_name")], problems: [] } });
    expectUnavailable(renderCurrent("", "new-workspace"));
  });

  it("opens the sorted modal from the action and expands into the unchanged composer that opened it", async () => {
    const { render, renderCurrent, setPrompt, focus, toast } = picker();
    const review = cmd("review", "Review $ARGUMENTS");
    const audit = cmd("audit");
    const { binding, modal: closed } = render([review, audit, cmd("clear")], "the diff");
    expect(closed?.props.open ?? false).toBe(false);
    expect(binding).toEqual(["picker.open", expect.any(Function), expect.objectContaining({ enabled: true })]);

    expect(binding![1]({ action: "picker.open" })).toBeUndefined();
    const { modal } = renderCurrent("the diff");
    expect(modal?.props.open).toBe(true);
    expect(modal?.props.commands).toEqual([audit, review]);
    await modal!.props.onPick("review");

    expect(setPrompt).toHaveBeenCalledExactlyOnceWith("Review the diff");
    expect(focus).toHaveBeenCalledExactlyOnceWith({ selection: { start: 15, end: 15 } });
    expect(setPrompt.mock.invocationCallOrder[0]).toBeLessThan(focus.mock.invocationCallOrder[0]!);
    expect(toast.show).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(renderCurrent("the diff").modal?.props.open ?? false).toBe(false);
  });

  it.each([
    { change: "a newer prompt", prompt: "a newer prompt", options: {} },
    { change: "a new snapshot with the same prompt", prompt: "the diff", options: { setPrompt: vi.fn() } },
  ])("cancels a modal pick after $change, keeps the draft, and asks to reopen", async ({ prompt, options }) => {
    const { render, renderCurrent, setPrompt, focus, toast } = picker();
    const { binding } = render([cmd("review", "Review $ARGUMENTS")], "the diff");
    await binding![1]({ action: "picker.open" });
    const { modal } = renderCurrent("the diff");
    expect(modal?.props.open).toBe(true);

    const latest = renderCurrent(prompt, "draft", options);
    expect(latest.modal?.props.open).toBe(true);
    await latest.modal!.props.onPick("review");

    expect(toast.show).toHaveBeenCalledExactlyOnceWith("The composer changed while the command picker was open. Reopen the picker to insert a command.", {
      variant: "warning",
    });
    expect(toast.error).not.toHaveBeenCalled();
    expect(setPrompt).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
    if (options.setPrompt) expect(options.setPrompt).not.toHaveBeenCalled();
    expect(renderCurrent(prompt, "draft", options).modal?.props.open ?? false).toBe(false);
  });

  it("keeps an agent pick when only something other than the prompt changed, and cancels it on a prompt edit", async () => {
    const enabled = makeSettings({ values: { alwaysShowPicker: true } });
    for (const edited of [false, true]) {
      const { render, renderCurrent, setPrompt, toast } = picker(enabled);
      const { binding } = render([cmd("review", "Review $ARGUMENTS")], "the diff", "agent");
      await binding![1]({ action: "picker.open" });
      expect(renderCurrent("the diff", "agent").modal?.props.open).toBe(true);

      // A new snapshot, as when the running agent's metadata or model changes.
      const latestSetPrompt = vi.fn();
      const prompt = edited ? "the diff, edited" : "the diff";
      const latest = renderCurrent(prompt, "agent", { setPrompt: latestSetPrompt });
      await latest.modal!.props.onPick("review");

      expect(setPrompt).not.toHaveBeenCalled();
      if (edited) {
        expect(latestSetPrompt).not.toHaveBeenCalled();
        expect(toast.show).toHaveBeenCalledOnce();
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
        expect(renderCurrent("the diff", "draft", { hostId: "other-host" }).modal?.props.open ?? false).toBe(false);
      }
    },
  );

  it("closes the modal on dismissal, refocusing the composer without touching the prompt, and reopens from the action", async () => {
    const { render, renderCurrent, setPrompt, focus } = picker();
    const { binding } = render([cmd("review")], "the diff");
    await binding![1]({ action: "picker.open" });
    const { modal } = renderCurrent("the diff");
    expect(modal?.props.open).toBe(true);

    modal!.props.onOpenChange(true, { restoreFocus: true });
    expect(renderCurrent("the diff").modal?.props.open).toBe(true);
    expect(focus).not.toHaveBeenCalled();
    modal!.props.onOpenChange(false, { restoreFocus: true });
    const dismissed = renderCurrent("the diff");
    expect(dismissed.modal?.props.open ?? false).toBe(false);
    expect(setPrompt).not.toHaveBeenCalled();
    // Without a selection, so the cursor stays where it was.
    expect(focus).toHaveBeenCalledExactlyOnceWith();

    await dismissed.binding![1]({ action: "picker.open" });
    expect(renderCurrent("the diff").modal?.props.open).toBe(true);
  });

  it("closes without refocusing when Paseo hides the picker's panel", async () => {
    const { render, renderCurrent, setPrompt, focus } = picker();
    const { binding } = render([cmd("review")], "the diff");
    await binding![1]({ action: "picker.open" });
    const { modal } = renderCurrent("the diff");

    modal!.props.onOpenChange(false, { restoreFocus: false });
    expect(renderCurrent("the diff").modal?.props.open ?? false).toBe(false);
    expect(setPrompt).not.toHaveBeenCalled();
    // Focusing an agent's composer would reopen the tab the user just left.
    expect(focus).not.toHaveBeenCalled();
  });

  it("closes the modal when the scope changes and ignores a pick queued in the old scope", async () => {
    const { render, renderCurrent, setPrompt, focus, toast } = picker();
    const { binding } = render([cmd("review")], "the diff");
    await binding![1]({ action: "picker.open" });
    const { modal } = renderCurrent("the diff");
    expect(modal?.props.open).toBe(true);

    const options = { hostId: "other-host" };
    renderCurrent("other prompt", "draft", options);
    expect(renderCurrent("other prompt", "draft", options).modal?.props.open ?? false).toBe(false);
    await modal!.props.onPick("review");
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
    expect(modal?.props.open).toBe(true);
    setState({ status: "ready", snapshot: { commands: [cmd("audit")], problems: [] } });

    await modal!.props.onPick("review");

    expect(toast.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("/review was removed"));
    expect(setPrompt).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
    expect(renderCurrent("Keep my prompt").modal?.props.open ?? false).toBe(false);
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
    const { select: nextSelect } = renderCurrent("ab");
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
    expectUnavailable(renderCurrent(prompt, context));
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
