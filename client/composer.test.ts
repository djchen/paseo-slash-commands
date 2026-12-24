import {
  getPaseoClient,
  useActionHandler,
  useComposer,
  usePaseo,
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Command } from "../shared/commands";
import { createAgentCatalogs } from "./agent-catalog";
import { CommandPickerModal } from "./command-picker-modal";
import type { CommandStoreState } from "./command-store";
import { createComposerItem } from "./composer-item";
import { expandPrompt, parseInvocation } from "./composer";
import { cmd, deferred } from "../test/fixtures";

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useLayoutEffect: vi.fn(),
  useMemo: vi.fn(),
  useRef: vi.fn(),
  useState: vi.fn(),
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
}));
vi.mock("@getpaseo/plugin/client", () => ({
  getPaseoClient: vi.fn(),
  useActionHandler: vi.fn(),
  useComposer: vi.fn(),
  usePaseo: vi.fn(),
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  Action: () => null,
  useToast: vi.fn(),
}));
vi.mock("./command-picker-modal", () => ({ CommandPickerModal: () => null }));

/** The mock provider as Paseo 0.20.1's catalog lists it. */
const MOCK_ENTRY = {
  provider: "mock",
  enabled: true,
  status: "ready" as const,
  defaultModeId: "load-test",
  modes: [
    { id: "load-test", label: "Load Test" },
    { id: "approval-test", label: "Approval Test" },
  ],
  models: [
    {
      provider: "mock",
      id: "five-minute-stream",
      label: "5m",
      isDefault: true,
      thinkingOptions: [{ id: "low", label: "Low" }],
      defaultThinkingOptionId: "low",
    },
    {
      provider: "mock",
      id: "ten-second-stream",
      label: "10s",
      thinkingOptions: [
        { id: "low", label: "Low" },
        { id: "high", label: "High" },
      ],
      defaultThinkingOptionId: "low",
    },
    { provider: "mock", id: "hidden", label: "Hidden", isSelectable: false },
  ],
};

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

  const check = cmd("check", "Check $1. Focus on $2.");

  it("fills positional placeholders from the arguments after the command", () => {
    expect(expandPrompt(check, '/check src/a.ts "error handling"')).toBe(
      "Check src/a.ts. Focus on error handling.",
    );
  });

  it("fills positional placeholders on Quick Expand only when invoked", () => {
    expect(expandPrompt(check, "/check a b c", true)).toBe("Check a. Focus on b c.");
    expect(expandPrompt(check, "a b c", true)).toBeNull();
  });
});

describe("composer picker", () => {
  let frames: ((time: number) => void)[];
  beforeEach(() => {
    frames = [];
    vi.stubGlobal("requestAnimationFrame", (callback: (time: number) => void) => {
      frames.push(callback);
      return frames.length;
    });
    // `flush` relies on a real setImmediate.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** Runs Paseo's next paint. */
  const paint = () => {
    for (const frame of frames.splice(0)) frame(0);
  };

  function picker() {
    let state: CommandStoreState = { status: "loading" };
    const setPrompt = vi.fn();
    const focus = vi.fn(async () => {});
    const toast = { show: vi.fn(), error: vi.fn() };
    const states: unknown[] = [];
    let lastComposer: PluginComposer | undefined;
    const refs: { current: unknown }[] = [];
    let mounted = true;
    const memos: { deps: DependencyList; value: unknown }[] = [];
    let effectDeps: DependencyList | undefined;
    let cleanup: (() => void) | void;
    const openSettings = vi.fn();
    // A draft agent whose setters reset later controls the way Paseo's do, then re-render the item.
    let agent: PluginComposer["agent"] = {
      provider: null,
      model: null,
      mode: null,
      thinking: null,
      options: {},
      metadata: {},
    };
    let lastRender: Parameters<typeof renderCurrent> = [];
    const beforeSet = vi.fn<(field: string, value: string) => void | Promise<void>>();
    const unsubscribe = vi.fn();
    const providers = {
      snapshot: vi.fn(async (_options?: { cwd?: string }): Promise<{ entries: unknown[] }> => ({
        entries: [MOCK_ENTRY],
      })),
      subscribe: vi.fn((_handler: () => void) => unsubscribe),
      listModels: vi.fn(),
      listModes: vi.fn(),
    };
    const dispose = vi.fn();
    const hostsClient = vi.fn(async (_hostId: string) => ({ providers, dispose }));
    const paseo = { hosts: { client: hostsClient } } as unknown as ReturnType<typeof usePaseo>;
    const catalogs = createAgentCatalogs();
    const refresh = vi.fn(async (): Promise<unknown> => ({ agent: { cwd: "/project" } }));
    vi.mocked(getPaseoClient).mockReturnValue({
      agents: { ref: () => ({ refresh }) },
    } as never);
    const setter =
      (field: string, update: (value: string) => Partial<PluginComposer["agent"]>) =>
      async (value: string) => {
        await beforeSet(field, value);
        agent = { ...agent, ...update(value) };
        // An unmounted item gets no more renders.
        if (mounted) renderCurrent(...lastRender);
      };
    const models = MOCK_ENTRY.models;
    const modelDefaults = (id: string) => {
      const model = models.find((candidate) => candidate.id === id) ?? models[0]!;
      return { model: model.id, thinking: model.defaultThinkingOptionId ?? null };
    };
    const setters = {
      setProvider: vi.fn(
        setter("provider", (provider) => ({
          provider,
          ...modelDefaults(models[0]!.id),
          mode: agent.mode ?? "load-test",
        })),
      ),
      setModel: vi.fn(setter("model", (model) => modelDefaults(model))),
      setMode: vi.fn(setter("mode", (mode) => ({ mode }))),
      setThinking: vi.fn(setter("thinking", (thinking) => ({ thinking }))),
    };
    const Picker = createComposerItem(
      {
        getState: () => state,
        listen: () => () => {},
        dispose: () => {},
      },
      catalogs,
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
      lastRender = [prompt, context, options];
      const fields: Pick<
        PluginComposer,
        | "context"
        | "prompt"
        | "setPrompt"
        | "focus"
        | "agent"
        | "setProvider"
        | "setModel"
        | "setMode"
        | "setThinking"
      > = {
        context,
        prompt,
        setPrompt: options.setPrompt ?? setPrompt,
        focus: options.focus ?? focus,
        agent,
        ...setters,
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
      let refIndex = 0;
      vi.mocked(useRef).mockImplementation(
        (initial?: unknown) => (refs[refIndex++] ??= { current: initial }),
      );
      let stateIndex = 0;
      vi.mocked(useState).mockImplementation(<S>(initial?: S | (() => S)) => {
        const index = stateIndex++;
        if (!(index in states))
          states[index] = typeof initial === "function" ? (initial as () => S)() : initial;
        return [
          states[index] as S,
          (next) => {
            states[index] =
              typeof next === "function" ? (next as (prev: S) => S)(states[index] as S) : next;
          },
        ];
      });
      vi.mocked(usePaseo).mockReturnValue(paseo);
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
        const sameDeps =
          deps !== undefined &&
          effectDeps !== undefined &&
          deps.length === effectDeps.length &&
          deps.every((dep, i) => Object.is(dep, effectDeps![i]));
        if (sameDeps) return;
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
        expandButton: actions.find((action) => action.props.title !== "Commands"),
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
      setters,
      beforeSet,
      providers,
      unsubscribe,
      hostsClient,
      dispose,
      catalogs,
      refresh,
      composer: () => lastComposer!,
      agent: () => agent,
      setAgent: (next: Partial<PluginComposer["agent"]>) => {
        agent = { ...agent, ...next };
      },
      setState: (next: CommandStoreState) => {
        state = next;
      },
      unmount: () => {
        mounted = false;
        cleanup?.();
      },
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
  const settle = () => {
    paint();
    vi.runAllTimers();
  };

  it.each(["draft", "new-workspace", "agent"] as const)(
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

  it("expands prompts in place from the Commands button in an existing agent", () => {
    const { render, openFromButton, setPrompt, focus } = picker();
    const commands = [cmd("review", "Review $ARGUMENTS"), cmd("audit", "Audit $ARGUMENTS")];

    render(commands, "/review the diff", "agent");
    openFromButton("/review the diff", "agent").props.onPick("review");
    expect(setPrompt).toHaveBeenCalledExactlyOnceWith("Review the diff");
    expect(focus).toHaveBeenCalledExactlyOnceWith({ selection: { start: 15, end: 15 } });

    setPrompt.mockClear();
    focus.mockClear();
    render(commands, "the diff", "agent");
    openFromButton("the diff", "agent").props.onPick("audit");
    expect(setPrompt).toHaveBeenCalledExactlyOnceWith("Audit the diff");
    expect(focus).toHaveBeenCalledExactlyOnceWith({ selection: { start: 14, end: 14 } });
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

  it.each(
    (["draft", "agent"] as const).flatMap((context) =>
      [
        { folder: "an empty folder", snapshot: { commands: [], problems: [] }, catalogEmpty: true },
        {
          folder: "only reserved names",
          snapshot: { commands: [cmd("clear"), cmd("new")], problems: [] },
          catalogEmpty: false,
        },
        {
          folder: "only problems",
          snapshot: {
            commands: [],
            problems: [
              { fileName: "broken.md", revision: "1", name: "broken", error: "Unreadable" },
            ],
          },
          catalogEmpty: false,
        },
      ].map((row) => ({ ...row, context })),
    ),
  )("opens an empty picker in a $context from $folder", ({ snapshot, catalogEmpty, context }) => {
    const { renderCurrent, openFromButton, setState } = picker();
    setState({ status: "ready", snapshot });
    expectEmptyPicker(renderCurrent("/clear", context));
    const modal = openFromButton("/clear", context);
    expect(modal.props.commands).toEqual([]);
    expect(modal.props.catalogEmpty).toBe(catalogEmpty);
  });

  it.each(["draft", "agent"] as const)(
    "in a %s, opens the sorted modal from the action and expands into the unchanged composer that opened it",
    (context) => {
      const { render, renderCurrent, setPrompt, focus, toast } = picker();
      const review = cmd("review", "Review $ARGUMENTS");
      const audit = cmd("audit");
      const { binding, modal: closed } = render([review, audit, cmd("clear")], "the diff", context);
      expect(closed).toBeUndefined();
      expect(binding).toEqual([
        "picker.open",
        expect.any(Function),
        expect.objectContaining({ enabled: true }),
      ]);

      expect(binding![1]({ action: "picker.open" })).toBeUndefined();
      const { modal } = renderCurrent("the diff", context);
      expect(modal).toBeDefined();
      expect(modal?.props.commands).toEqual([audit, review]);
      modal!.props.onPick("review");

      expect(setPrompt).toHaveBeenCalledExactlyOnceWith("Review the diff");
      expect(focus).toHaveBeenCalledExactlyOnceWith({ selection: { start: 15, end: 15 } });
      expect(setPrompt.mock.invocationCallOrder[0]).toBeLessThan(
        focus.mock.invocationCallOrder[0]!,
      );
      expect(toast.show).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
      expect(renderCurrent("the diff", context).modal).toBeUndefined();
    },
  );

  it("opens the same modal from the Commands button, passing the live message", () => {
    const { render, renderCurrent, openFromButton } = picker();
    const review = cmd("review", "Review $ARGUMENTS");
    render([review], "the diff");
    const modal = openFromButton("the diff");
    expect(modal.props.commands).toEqual([review]);
    expect(modal.props.message).toBe("the diff");
    expect(renderCurrent("the diff, edited").modal?.props.message).toBe("the diff, edited");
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
      settle();

      const latest = renderCurrent("a newer prompt");
      latest.modal!.props.onManageCommands();
      expect(openSettings).toHaveBeenCalledOnce();
      expect(toast.show).not.toHaveBeenCalled();
      expect(setPrompt).not.toHaveBeenCalled();
      expect(renderCurrent("a newer prompt").modal).toBeUndefined();
    });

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

  it.each([
    ["the last commit", "Review the last commit"],
    // Empty arguments still override a non-empty message.
    ["", "Review"],
    // Arguments that look like an invocation stay literal.
    ["/review foo", "Review /review foo"],
    // Inner whitespace reaches the template unchanged; only the finished prompt is trimmed.
    [" a  b\nc ", "Review  a  b\nc"],
  ])("uses picker arguments %j as typed instead of the message", (args, expected) => {
    const { render, openFromButton, setPrompt, focus } = picker();
    render([cmd("review", "Review $ARGUMENTS")], "/review the diff");
    openFromButton("/review the diff").props.onPick("review", args);
    expect(setPrompt).toHaveBeenCalledExactlyOnceWith(expected);
    expect(focus).toHaveBeenCalledExactlyOnceWith({
      selection: { start: expected.length, end: expected.length },
    });
  });

  it("fills positional placeholders from quoted picker arguments", () => {
    const { render, openFromButton, setPrompt } = picker();
    render([cmd("check", "Check $1 then $2")], "the diff");
    openFromButton("the diff").props.onPick("check", '"a b" c d');
    expect(setPrompt).toHaveBeenCalledExactlyOnceWith("Check a b then c d");
  });

  it("closes the picker and reports empty arguments for an $ARGUMENTS-only template", async () => {
    const { render, renderCurrent, openFromButton, setPrompt, toast } = picker();
    render([cmd("only", "$ARGUMENTS")], "the diff");
    openFromButton("the diff").props.onPick("only", "");
    await flush();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      "/only needs arguments: its template is empty without them.",
    );
    expect(setPrompt).not.toHaveBeenCalled();
    expect(renderCurrent("the diff").modal).toBeUndefined();
  });

  /** Opens the picker in `context`, lets it settle, then renders a new snapshot with `prompt`. */
  async function settledThenResnapshot(context: PluginComposer["context"], prompt: string) {
    const controls = picker();
    const { binding } = controls.render([cmd("review", "Review $ARGUMENTS")], "the diff", context);
    await binding![1]({ action: "picker.open" });
    expect(controls.renderCurrent("the diff", context).modal).toBeDefined();
    settle();

    // A new snapshot, as when a draft crosses a width breakpoint or an agent's metadata changes.
    const latestSetPrompt = vi.fn();
    const latest = controls.renderCurrent(prompt, context, { setPrompt: latestSetPrompt });
    expect(latest.modal).toBeDefined();
    latest.modal!.props.onPick("review");
    expect(controls.setPrompt).not.toHaveBeenCalled();
    expect(controls.toast.error).not.toHaveBeenCalled();
    const rerender = () => controls.renderCurrent(prompt, context, { setPrompt: latestSetPrompt });
    return { ...controls, latestSetPrompt, rerender };
  }

  it.each(["draft", "new-workspace", "agent"] as const)(
    "in a %s, inserts after a new snapshot with the same prompt",
    async (context) => {
      const { latestSetPrompt, toast, rerender } = await settledThenResnapshot(context, "the diff");
      expect(latestSetPrompt).toHaveBeenCalledExactlyOnceWith("Review the diff");
      expect(toast.show).not.toHaveBeenCalled();
      expect(rerender().modal).toBeUndefined();
    },
  );

  it.each(["draft", "new-workspace", "agent"] as const)(
    "in a %s, refuses a newer prompt until picked again",
    async (context) => {
      const { latestSetPrompt, focus, toast, rerender } = await settledThenResnapshot(
        context,
        "a newer prompt",
      );
      expect(toast.show).toHaveBeenCalledExactlyOnceWith(
        "Your message changed, so nothing was inserted. Pick again to insert.",
        { variant: "warning" },
      );
      expect(latestSetPrompt).not.toHaveBeenCalled();
      expect(focus).not.toHaveBeenCalled();

      const rebased = rerender();
      expect(rebased.modal).toBeDefined();
      rebased.modal!.props.onPick("review");
      expect(latestSetPrompt).toHaveBeenCalledExactlyOnceWith("Review a newer prompt");
      expect(toast.show).toHaveBeenCalledOnce();
      expect(rerender().modal).toBeUndefined();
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
    // Like the host: paint, then publish the typed text from a timer queued after the frame.
    paint();
    setTimeout(() => renderCurrent("the last commit"), 0);
    vi.runOnlyPendingTimers();
    if (!pickEarly) vi.runAllTimers();

    renderCurrent("the last commit").modal!.props.onPick("review");

    expect(toast.show).not.toHaveBeenCalled();
    expect(setPrompt).toHaveBeenCalledExactlyOnceWith("Review the last commit");
    expect(renderCurrent("the last commit").modal).toBeUndefined();
  });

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
      "/review was removed or can't be read. See Settings → Plugins → Slash Commands.",
    );
    expect(setPrompt).not.toHaveBeenCalled();
    expect(focus).toHaveBeenCalledExactlyOnceWith();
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

    await expect(expandButton!.props.onPress({})).rejects.toThrow(
      "/sh has a shell block (!`cmd`), which Paseo doesn't run.",
    );
    openFromButton("/sh args").props.onPick("sh");
    await flush();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      "/sh has a shell block (!`cmd`), which Paseo doesn't run. Remove it in Settings → Plugins → Slash Commands.",
    );
    expect(renderCurrent("/sh args").modal).toBeUndefined();
    expect(setPrompt).not.toHaveBeenCalled();
    expect(focus).toHaveBeenCalledExactlyOnceWith();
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

  it.each<{
    change: string;
    next: { context: PluginComposer["context"]; hostId?: string } | null;
  }>([
    { change: "a switch to an agent", next: { context: "agent" } },
    { change: "a switch to a new workspace", next: { context: "new-workspace" } },
    { change: "a host change", next: { context: "draft", hostId: "other-host" } },
    { change: "unmount", next: null },
  ])("ignores obsolete callbacks after $change", async ({ next }) => {
    const {
      render,
      renderCurrent,
      openFromButton,
      unmount,
      openSettings,
      setPrompt,
      focus,
      toast,
    } = picker();
    const review = cmd("review", "Review $ARGUMENTS");
    const { expandButton, commandsButton, binding } = render([review], "/review the diff");
    const modal = openFromButton("/review the diff");
    const renderNext = () =>
      next ? renderCurrent("", next.context, { hostId: next.hostId }) : undefined;

    if (next) renderNext();
    else unmount();
    expect(renderNext()?.modal).toBeUndefined();

    await expandButton!.props.onPress({});
    void commandsButton!.props.onPress({});
    modal.props.onPick("review", "x");
    // A queued dismissal from the old scope doesn't refocus.
    modal.props.onOpenChange(false, { restoreFocus: true });
    modal.props.onManageCommands();
    expect(binding![1]({ action: "picker.open" })).toEqual({ handled: false });
    await flush();

    expect(renderNext()?.modal).toBeUndefined();
    expect(openSettings).not.toHaveBeenCalled();
    expect(setPrompt).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
    expect(toast.show).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  const review = cmd("review", "Old: $ARGUMENTS");
  const lastGood = { commands: [review], problems: [] };
  it.each([
    { context: "draft", state: { status: "unreadable", error: "unavailable", lastGood } },
    { context: "new-workspace", state: { status: "error", error: "unavailable", lastGood } },
    { context: "draft", state: { status: "reconnecting", lastGood } },
  ] as const)(
    "hides the $context picker when $state.status and refuses queued clicks until recovery",
    async ({ context, state }) => {
      const prompt = "/review the diff";
      const { render, renderCurrent, openFromButton, setState, setPrompt, focus, toast } = picker();
      const { expandButton, commandsButton } = render([review], prompt, context);
      const modal = openFromButton(prompt, context);

      setState(state);
      const unavailable = renderCurrent(prompt, context);
      expectUnavailable(unavailable);
      expect(unavailable.modal).toBeUndefined();
      void commandsButton!.props.onPress({});
      expect(renderCurrent(prompt, context).modal).toBeUndefined();
      modal.props.onPick("review");
      await flush();
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("Slash commands won't run"),
      );
      await expect(expandButton!.props.onPress({})).rejects.toThrow("Slash commands won't run");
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
  describe("presets", () => {
    // Applying a preset waits for typing to publish around the catalog lookup and before inserting,
    // so paint on the next timer turn and let the fake clock follow real time; tests that need a
    // publication between the press and the paint still call `paint()` themselves first.
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      vi.stubGlobal("requestAnimationFrame", (callback: (time: number) => void) => {
        frames.push(callback);
        setTimeout(paint, 0);
        return frames.length;
      });
    });
    /** Lets an application run through its paints and host reads, including one after each setter. */
    const drain = async () => {
      for (let i = 0; i < 15; i++) await vi.advanceTimersByTimeAsync(1);
    };
    /**
     * Presses Quick Expand, then runs Paseo's next paint and the timers after it, which a preset's
     * Quick Expand waits for so typing just before the press publishes first. `run` settles when
     * the press does.
     */
    async function pressed(button: ReactElement<ActionProps>) {
      const run = Promise.resolve(button.props.onPress({}));
      run.catch(() => {}); // The caller awaits it.
      paint();
      // A timer set during a tick runs a millisecond later.
      await vi.advanceTimersByTimeAsync(1);
      return { run };
    }
    const press = async (button: ReactElement<ActionProps>) => (await pressed(button)).run;
    const FULL = {
      provider: "mock",
      model: "ten-second-stream",
      mode: "approval-test",
      thinking: "high",
    };
    const withPreset = (
      values: Partial<Record<"provider" | "model" | "mode" | "thinking", string>> = FULL,
      errors: { field: "provider" | "model" | "mode" | "thinking"; message: string }[] = [],
      template = "Review $ARGUMENTS",
    ): Command => ({ ...cmd("review", template), preset: { values, errors } });
    const calls = (setters: ReturnType<typeof picker>["setters"]) =>
      Object.entries(setters)
        .flatMap(([name, fn]) =>
          fn.mock.calls.map((args, i) => ({ name, args, order: fn.mock.invocationCallOrder[i]! })),
        )
        .sort((a, b) => a.order - b.order)
        .map(({ name, args }) => `${name}(${args.join()})`);

    it.each(["draft", "new-workspace"] as const)(
      "in %s, Quick Expand names the IDs, sets provider → model → mode → thinking, then expands",
      async (context) => {
        const p = picker();
        const { expandButton } = p.render([withPreset()], "/review the diff", context);
        expect(expandButton?.props.title).toBe(
          "Apply preset and expand /review (mock/ten-second-stream, mode approval-test, thinking high)",
        );
        await press(expandButton!);
        expect(calls(p.setters)).toEqual([
          "setProvider(mock)",
          "setModel(ten-second-stream)",
          "setMode(approval-test)",
          "setThinking(high)",
        ]);
        expect(p.hostsClient).toHaveBeenCalledExactlyOnceWith("host");
        expect(p.agent()).toMatchObject(FULL);
        expect(p.setPrompt).toHaveBeenCalledExactlyOnceWith("Review the diff");
        expect(p.focus).toHaveBeenCalledOnce();
        await drain();
        expect(p.dispose).toHaveBeenCalledOnce();
      },
    );

    it("refuses Quick Expand when text typed just before the press publishes late", async () => {
      const p = picker();
      const { expandButton } = p.render([withPreset()], "/review case0");
      const run = Promise.resolve(expandButton!.props.onPress({}));
      run.catch(() => {});
      // Paseo publishes the typing after the next paint, after the press read the prompt.
      p.renderCurrent("/review case0 NEW WORDS");
      paint();
      await vi.advanceTimersByTimeAsync(1);
      await expect(run).rejects.toThrow("/review wasn't applied because the message changed.");
      expect(p.hostsClient).not.toHaveBeenCalled();
      expect(calls(p.setters)).toEqual([]);
      expect(p.setPrompt).not.toHaveBeenCalled();
    });

    /** Text typed now, which Paseo publishes after its next paint, as it does on web. */
    const typeLate = (p: ReturnType<typeof picker>, prompt: string) =>
      requestAnimationFrame(() => setTimeout(() => p.renderCurrent(prompt), 0));

    it("refuses before any setter when text typed as the catalog arrives publishes late", async () => {
      const p = picker();
      const gate = deferred<{ entries: (typeof MOCK_ENTRY)[] }>();
      p.providers.snapshot.mockImplementationOnce(() => gate.promise);
      const { expandButton } = p.render([withPreset()], "/review x");
      const { run } = await pressed(expandButton!);
      typeLate(p, "/review x NEW WORDS");
      gate.resolve({ entries: [MOCK_ENTRY] });
      await expect(run).rejects.toThrow("/review wasn't applied because the message changed.");
      expect(calls(p.setters)).toEqual([]);
      expect(p.setPrompt).not.toHaveBeenCalled();
    });

    it("stops before the next setter when text typed during a setter publishes late", async () => {
      const p = picker();
      p.beforeSet.mockImplementation((field) => {
        if (field === "provider") typeLate(p, "/review x NEW WORDS");
      });
      const { expandButton } = p.render([withPreset()], "/review x");
      await expect(press(expandButton!)).rejects.toThrow(
        "/review's preset wasn't fully applied: the message changed. Its provider may already have changed.",
      );
      expect(calls(p.setters)).toEqual(["setProvider(mock)"]);
      expect(p.setPrompt).not.toHaveBeenCalled();
    });

    it("doesn't expand over text typed during the last setter that publishes late", async () => {
      const p = picker();
      p.beforeSet.mockImplementation((field) => {
        if (field === "thinking") typeLate(p, "/review x NEW WORDS");
      });
      const { expandButton } = p.render([withPreset()], "/review x");
      await expect(press(expandButton!)).rejects.toThrow(
        "/review's preset was applied, but the prompt wasn't expanded because the message changed.",
      );
      expect(p.agent()).toMatchObject(FULL);
      expect(p.setPrompt).not.toHaveBeenCalled();
    });

    it("keeps a control the user changes while the catalog loads, and sets nothing", async () => {
      const p = picker();
      const gate = deferred<{ entries: (typeof MOCK_ENTRY)[] }>();
      p.providers.snapshot.mockImplementationOnce(() => gate.promise);
      const { expandButton } = p.render([withPreset()], "/review x");
      const { run } = await pressed(expandButton!);
      p.setAgent({ mode: "load-test" });
      p.renderCurrent("/review x");
      gate.resolve({ entries: [MOCK_ENTRY] });
      await expect(run).rejects.toThrow(
        "/review wasn't applied because the mode changed while its preset was being checked. Try again to apply it.",
      );
      expect(calls(p.setters)).toEqual([]);
      expect(p.agent().mode).toBe("load-test");
      expect(p.setPrompt).not.toHaveBeenCalled();
    });

    it("keeps a control outside the preset that the user changes while the catalog loads", async () => {
      const p = picker();
      p.setAgent({ provider: "mock", model: "five-minute-stream", thinking: "high" });
      const gate = deferred<{ entries: (typeof MOCK_ENTRY)[] }>();
      p.providers.snapshot.mockImplementationOnce(() => gate.promise);
      // Setting the model would reset thinking to the model's default.
      const { expandButton } = p.render(
        [withPreset({ provider: "mock", model: "ten-second-stream" })],
        "/review x",
      );
      const { run } = await pressed(expandButton!);
      p.setAgent({ thinking: "medium" });
      p.renderCurrent("/review x");
      gate.resolve({ entries: [MOCK_ENTRY] });
      await expect(run).rejects.toThrow(
        "/review wasn't applied because the thinking changed while its preset was being checked. Try again to apply it.",
      );
      expect(calls(p.setters)).toEqual([]);
      expect(p.agent().thinking).toBe("medium");
      expect(p.setPrompt).not.toHaveBeenCalled();
    });

    it("disposes a host connection that arrives after the deadline and allows another try", async () => {
      const p = picker();
      const late = deferred<{ providers: typeof p.providers; dispose: typeof p.dispose }>();
      p.hostsClient.mockImplementationOnce(() => late.promise);
      const { expandButton } = p.render([withPreset()], "/review x");
      const { run } = await pressed(expandButton!);
      await vi.advanceTimersByTimeAsync(15_000);
      await expect(run).rejects.toThrow(
        "/review wasn't applied because this host's providers couldn't be reached: the host didn't respond in time",
      );
      expect(p.dispose).not.toHaveBeenCalled();
      late.resolve({ providers: p.providers, dispose: p.dispose });
      await drain();
      expect(p.dispose).toHaveBeenCalledOnce();
      expect(calls(p.setters)).toEqual([]);
      expect(p.setPrompt).not.toHaveBeenCalled();

      await press(p.renderCurrent("/review x").expandButton!);
      expect(p.setPrompt).toHaveBeenCalledExactlyOnceWith("Review x");
      await drain();
      expect(p.dispose).toHaveBeenCalledTimes(2);
    });

    it("applies from a picker pick and skips values that already read back", async () => {
      const p = picker();
      p.setAgent({
        provider: "mock",
        model: "ten-second-stream",
        mode: "load-test",
        thinking: "high",
      });
      p.render([
        withPreset({ provider: "mock", model: "ten-second-stream", mode: "approval-test" }),
      ]);
      p.openFromButton("the diff").props.onPick("review");
      await drain();
      expect(calls(p.setters)).toEqual(["setMode(approval-test)"]);
      expect(p.setPrompt).toHaveBeenCalledExactlyOnceWith("Review the diff");
      expect(p.toast.error).not.toHaveBeenCalled();
    });

    it("re-reads after each setter, setting a model the provider change reset", async () => {
      const p = picker();
      p.setAgent({ provider: "other", model: "ten-second-stream" });
      const { expandButton } = p.render(
        [withPreset({ provider: "mock", model: "ten-second-stream" })],
        "/review x",
      );
      await press(expandButton!);
      expect(calls(p.setters)).toEqual(["setProvider(mock)", "setModel(ten-second-stream)"]);
    });

    it("keeps the plain path, label, and synchronous insert for commands without a preset", () => {
      const p = picker();
      const { expandButton } = p.render([cmd("review", "Review $ARGUMENTS")], "/review x");
      expect(expandButton?.props.title).toBe("Expand /review");
      void expandButton!.props.onPress({});
      expect(p.setPrompt).toHaveBeenCalledExactlyOnceWith("Review x");
      expect(p.hostsClient).not.toHaveBeenCalled();
    });

    it.each([
      ["a missing model", { provider: "mock", model: "nope" }, "has no model nope"],
      ["an unselectable model", { provider: "mock", model: "hidden" }, "has no model hidden"],
      ["a missing mode", { provider: "mock", mode: "nope" }, "has no mode nope"],
      [
        "a missing thinking option",
        { provider: "mock", model: "ten-second-stream", thinking: "max" },
        "has no thinking max",
      ],
      ["a missing provider", { provider: "nope" }, "The nope provider isn't on this host"],
    ])("refuses %s before any setter, keeping the prompt", async (_label, values, message) => {
      const p = picker();
      const { expandButton } = p.render([withPreset(values)], "/review x");
      expect(expandButton?.props.title).toMatch(/^Apply preset and expand \/review/);
      await expect(press(expandButton!)).rejects.toThrow(message);
      expect(calls(p.setters)).toEqual([]);
      expect(p.setPrompt).not.toHaveBeenCalled();
    });

    const LOADING = { ...MOCK_ENTRY, status: "loading" as const };

    it("refuses when the catalog fails", async () => {
      const p = picker();
      p.providers.snapshot.mockRejectedValueOnce(new Error("offline"));
      const { expandButton } = p.render([withPreset()], "/review x");
      await expect(press(expandButton!)).rejects.toThrow(
        "Couldn't check the mock provider on this host: offline",
      );
      expect(calls(p.setters)).toEqual([]);
      expect(p.setPrompt).not.toHaveBeenCalled();
    });

    it("refuses when the provider is still loading at the deadline", async () => {
      const p = picker();
      p.providers.snapshot.mockResolvedValue({ entries: [LOADING] } as never);
      const { expandButton } = p.render([withPreset()], "/review x");
      const run = expect(press(expandButton!)).rejects.toThrow(
        "Couldn't check the mock provider on this host: it is loading",
      );
      await vi.advanceTimersByTimeAsync(10_000);
      await run;
      expect(p.unsubscribe).toHaveBeenCalledOnce();
      expect(calls(p.setters)).toEqual([]);
      expect(p.setPrompt).not.toHaveBeenCalled();
    });

    it("applies once the provider finishes loading, re-reading on its update", async () => {
      const p = picker();
      p.providers.snapshot.mockResolvedValueOnce({ entries: [LOADING] } as never);
      const { expandButton } = p.render([withPreset()], "/review x");
      const { run } = await pressed(expandButton!);
      await drain();
      expect(p.setPrompt).not.toHaveBeenCalled();
      // The update wakes the read before the next poll.
      p.providers.subscribe.mock.lastCall![0]();
      await drain();
      await run;
      expect(p.providers.snapshot).toHaveBeenCalledTimes(2);
      expect(p.unsubscribe).toHaveBeenCalledOnce();
      expect(p.setPrompt).toHaveBeenCalledExactlyOnceWith("Review x");
    });

    it("doesn't wait for another provider that is still loading", async () => {
      const p = picker();
      p.providers.snapshot.mockResolvedValueOnce({
        entries: [MOCK_ENTRY, { ...LOADING, provider: "opencode" }],
      } as never);
      const { expandButton } = p.render([withPreset()], "/review x");
      await press(expandButton!);
      expect(p.providers.snapshot).toHaveBeenCalledOnce();
      expect(p.providers.subscribe).not.toHaveBeenCalled();
      expect(p.setPrompt).toHaveBeenCalledExactlyOnceWith("Review x");
    });

    it("lists models and modes when the snapshot lacks them", async () => {
      const p = picker();
      p.providers.snapshot.mockResolvedValueOnce({
        entries: [{ ...MOCK_ENTRY, models: undefined, modes: undefined }],
      } as never);
      p.providers.listModels.mockResolvedValueOnce({ models: MOCK_ENTRY.models });
      p.providers.listModes.mockResolvedValueOnce({ modes: MOCK_ENTRY.modes });
      const { expandButton } = p.render([withPreset()], "/review x");
      await press(expandButton!);
      expect(p.providers.listModels).toHaveBeenCalledWith("mock", {});
      expect(p.setPrompt).toHaveBeenCalledOnce();
    });

    it("stops at a rejected setter and says which controls may have changed", async () => {
      const p = picker();
      p.beforeSet.mockImplementation((field) => {
        if (field === "mode") throw new Error("nope");
      });
      const { expandButton } = p.render([withPreset()], "/review x");
      await expect(press(expandButton!)).rejects.toThrow(
        "/review's preset wasn't fully applied: Paseo refused mode approval-test (nope). Its provider, model and mode may already have changed.",
      );
      expect(p.setters.setThinking).not.toHaveBeenCalled();
      expect(p.setPrompt).not.toHaveBeenCalled();
    });

    it("stops when a value doesn't read back", async () => {
      const p = picker();
      p.setters.setModel.mockImplementationOnce(async () => {});
      const { expandButton } = p.render([withPreset()], "/review x");
      await expect(press(expandButton!)).rejects.toThrow(
        "model reads five-minute-stream, not ten-second-stream",
      );
      expect(p.setters.setMode).not.toHaveBeenCalled();
      expect(p.setPrompt).not.toHaveBeenCalled();
    });

    it("stops before setting thinking if the model changed during the mode change", async () => {
      const p = picker();
      p.setAgent({ ...FULL, mode: "load-test", thinking: "low" });
      p.beforeSet.mockImplementationOnce(() => p.setAgent({ model: "five-minute-stream" }));
      const { expandButton } = p.render([withPreset()], "/review x");
      await expect(press(expandButton!)).rejects.toThrow("model changed while applying");
      expect(calls(p.setters)).toEqual(["setMode(approval-test)"]);
      expect(p.setPrompt).not.toHaveBeenCalled();
    });

    it("stops when the prompt changes mid-way", async () => {
      const p = picker();
      const gate = deferred();
      p.beforeSet.mockImplementationOnce(() => gate.promise);
      const { expandButton } = p.render([withPreset()], "/review x");
      const { run } = await pressed(expandButton!);
      await drain();
      p.renderCurrent("/review y");
      gate.resolve();
      await expect(run).rejects.toThrow(
        "the message changed. Its provider may already have changed.",
      );
      expect(p.setters.setModel).not.toHaveBeenCalled();
      expect(p.setPrompt).not.toHaveBeenCalled();
    });

    it("stops when the command changes mid-way", async () => {
      const p = picker();
      const gate = deferred();
      p.beforeSet.mockImplementationOnce(() => gate.promise);
      const command = withPreset();
      const { expandButton } = p.render([command], "/review x");
      const { run } = await pressed(expandButton!);
      await drain();
      p.setState({
        status: "ready",
        snapshot: { commands: [{ ...command, revision: "r2" }], problems: [] },
      });
      gate.resolve();
      await expect(run).rejects.toThrow("/review changed");
      expect(p.setPrompt).not.toHaveBeenCalled();
    });

    it("says the list is unavailable, not changed, when the store reconnects mid-way", async () => {
      const p = picker();
      const gate = deferred();
      p.beforeSet.mockImplementationOnce(() => gate.promise);
      const command = withPreset();
      const { expandButton } = p.render([command], "/review x");
      const { run } = await pressed(expandButton!);
      await drain();
      p.setState({
        status: "reconnecting",
        lastGood: { commands: [command], problems: [] },
      });
      gate.resolve();
      await expect(run).rejects.toThrow(
        "/review's preset wasn't fully applied: Slash commands won't run until the command list is back. Try again in a moment. Its provider may already have changed.",
      );
      expect(p.setPrompt).not.toHaveBeenCalled();
    });

    it("stops before any setter when the host changes while reading the catalog", async () => {
      const p = picker();
      const gate = deferred<{ entries: (typeof MOCK_ENTRY)[] }>();
      p.providers.snapshot.mockImplementationOnce(() => gate.promise);
      const { expandButton } = p.render([withPreset()], "/review x");
      const { run } = await pressed(expandButton!);
      await drain();
      p.renderCurrent("/review x", "draft", { hostId: "other" });
      gate.resolve({ entries: [MOCK_ENTRY] });
      await expect(run).rejects.toThrow(
        "/review wasn't applied because the composer changed or closed. Try again to apply it.",
      );
      expect(calls(p.setters)).toEqual([]);
    });

    it("ignores a second pick while one is applying, and disables Quick Expand", async () => {
      const p = picker();
      const gate = deferred();
      p.beforeSet.mockImplementationOnce(() => gate.promise);
      const { expandButton } = p.render([withPreset(), cmd("audit", "Audit")], "/review x");
      const { run } = await pressed(expandButton!);
      await drain();
      expect(p.renderCurrent("/review x").expandButton?.props.disabled).toBe(true);
      await press(expandButton!);
      // A plain command from the picker would replace the prompt too; the picker stays open.
      p.openFromButton("/review x").props.onPick("audit");
      expect(p.renderCurrent("/review x").modal).toBeDefined();
      expect(p.toast.show).toHaveBeenCalledTimes(2);
      expect(p.toast.show).toHaveBeenCalledWith(
        "A preset is still being applied. Wait for it to finish.",
        { variant: "warning" },
      );
      // Another mounted item for the same draft (e.g. the composer settings sheet) waits too.
      const other = picker();
      await other.render([withPreset()], "/review x").expandButton!.props.onPress({});
      expect(other.toast.show).toHaveBeenCalledOnce();
      expect(calls(other.setters)).toEqual([]);
      gate.resolve();
      await run;
      expect(p.setters.setProvider).toHaveBeenCalledOnce();
      expect(p.setPrompt).toHaveBeenCalledOnce();
      expect(p.renderCurrent("/review x").expandButton?.props.disabled).toBe(false);
    });

    it("blocks plain Quick Expand in another item while a preset is applying", async () => {
      const p = picker();
      const other = picker();
      const gate = deferred();
      p.beforeSet.mockImplementation((field) => (field === "model" ? gate.promise : undefined));
      const commands = [withPreset(), cmd("plain", "Plain $ARGUMENTS")];
      const prompt = "/plain notes";
      p.render(commands, prompt);
      p.openFromButton(prompt).props.onPick("review");
      await drain();
      expect(p.setters.setModel).toHaveBeenCalledOnce();

      const { expandButton } = other.render(commands, prompt, "draft", {
        setPrompt: (text) => {
          other.setPrompt(text);
          p.renderCurrent(text);
        },
      });
      await press(expandButton!);
      gate.resolve();
      await drain();
      expect(other.setPrompt).not.toHaveBeenCalled();
      expect(other.toast.show).toHaveBeenCalledWith(
        "A preset is still being applied. Wait for it to finish.",
        { variant: "warning" },
      );
      expect(p.setPrompt).toHaveBeenCalledExactlyOnceWith("Review /plain notes");
    });

    it("gives up on a catalog that never answers and re-enables Quick Expand", async () => {
      const p = picker();
      p.providers.snapshot.mockImplementationOnce(() => new Promise(() => {}));
      const { expandButton } = p.render([withPreset()], "/review x");
      const run = expect(press(expandButton!)).rejects.toThrow(
        "/review wasn't applied. Couldn't check the mock provider on this host: it didn't respond in time.",
      );
      await vi.advanceTimersByTimeAsync(10_000);
      await run;
      expect(calls(p.setters)).toEqual([]);
      expect(p.setPrompt).not.toHaveBeenCalled();
      expect(p.renderCurrent("/review x").expandButton?.props.disabled).toBe(false);
    });

    it("calls no setters when expansion fails", async () => {
      const p = picker();
      const { expandButton } = p.render([withPreset(FULL, [], "Run !`ls`")], "/review x");
      await expect(press(expandButton!)).rejects.toThrow();
      expect(p.hostsClient).not.toHaveBeenCalled();
      expect(calls(p.setters)).toEqual([]);
    });

    it("refuses a preset with errors in a draft", async () => {
      const p = picker();
      const invalid = withPreset({ model: "x" }, [
        { field: "provider", message: "paseo-provider is required for a preset" },
      ]);
      const { expandButton } = p.render([invalid], "/review x");
      expect(expandButton?.props.title).toBe("Expand /review (preset has errors)");
      await expect(press(expandButton!)).rejects.toThrow(
        "/review wasn't expanded because its preset has errors (paseo-provider is required for a preset)",
      );
      expect(p.hostsClient).not.toHaveBeenCalled();
      expect(p.setPrompt).not.toHaveBeenCalled();
    });

    it.each([
      [
        "a different",
        { provider: "mock", model: "five-minute-stream" },
        "Inserted /review without its preset. This agent keeps its own settings; start a new agent to use the preset.",
      ],
      [
        "an invalid",
        undefined,
        "Inserted /review without its preset, which has errors. Fix it in Settings or the Markdown file.",
      ],
    ])(
      "in an agent, expands %s preset without setters and warns",
      async (_label, agent, warning) => {
        const p = picker();
        if (agent) p.setAgent(agent);
        const command = agent
          ? withPreset()
          : withPreset({ model: "x" }, [{ field: "provider", message: "missing" }]);
        p.render([command], "", "agent");
        p.openFromButton("the diff", "agent").props.onPick("review");
        await drain();
        expect(p.setPrompt).toHaveBeenCalledExactlyOnceWith("Review the diff");
        expect(calls(p.setters)).toEqual([]);
        expect(p.hostsClient).not.toHaveBeenCalled();
        expect(p.toast.show).toHaveBeenCalledExactlyOnceWith(warning, {
          variant: "warning",
          durationMs: 6000,
        });
      },
    );

    it("in an agent that hasn't loaded yet, expands and warns without a catalog read", async () => {
      const p = picker();
      p.setAgent({ provider: null, model: null, mode: null, thinking: null });
      p.render([withPreset()], "", "agent");
      p.openFromButton("the diff", "agent").props.onPick("review");
      await drain();
      expect(p.setPrompt).toHaveBeenCalledExactlyOnceWith("Review the diff");
      expect(p.hostsClient).not.toHaveBeenCalled();
      expect(p.toast.show).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("This agent keeps its own settings"),
        { variant: "warning", durationMs: 6000 },
      );
    });

    it("in an agent that already matches, expands without a warning", async () => {
      const p = picker();
      p.setAgent(FULL);
      p.render([withPreset()], "", "agent");
      p.openFromButton("the diff", "agent").props.onPick("review");
      await drain();
      expect(p.setPrompt).toHaveBeenCalledOnce();
      expect(p.toast.show).not.toHaveBeenCalled();
    });

    const PROJECT_ENTRY = {
      ...MOCK_ENTRY,
      models: MOCK_ENTRY.models.map((candidate) => ({
        ...candidate,
        isDefault: candidate.id === "ten-second-stream",
      })),
    };

    // `snapshotArg` is the expected host catalog read, or null when none should happen. Tracked
    // handles read the agent's directory once; untracked ones never do.
    it.each([
      {
        label: "untracked, already runs the host defaults, without a warning",
        tracked: false,
        model: "five-minute-stream",
        warns: false,
        snapshotArg: {},
      },
      {
        label: "untracked, runs other host defaults, with a warning",
        tracked: false,
        model: "ten-second-stream",
        warns: true,
        snapshotArg: {},
      },
      {
        label: "tracked, matches project defaults (opposite of host), without a warning",
        tracked: true,
        model: "ten-second-stream",
        warns: false,
        snapshotArg: { cwd: "/project" },
      },
      {
        label: "tracked, differs from project defaults (even if host matches), with a warning",
        tracked: true,
        model: "five-minute-stream",
        warns: true,
        snapshotArg: { cwd: "/project" },
      },
      {
        label: "tracked, fails to read its directory, warns without querying host defaults",
        tracked: true,
        cwdError: true,
        model: "five-minute-stream",
        warns: true,
        snapshotArg: null,
      },
    ])("in an agent that is $label", async ({ tracked, cwdError, model, warns, snapshotArg }) => {
      const p = picker();
      p.providers.snapshot.mockImplementation(async (options?: { cwd?: string }) => ({
        entries: [options?.cwd === "/project" ? PROJECT_ENTRY : MOCK_ENTRY],
      }));
      if (cwdError) p.refresh.mockRejectedValueOnce(new Error("offline"));
      p.setAgent({ provider: "mock", model: null });
      p.render(
        [withPreset({ provider: "mock", model, mode: "load-test", thinking: "low" })],
        "",
        "agent",
      );
      const modal = p.openFromButton("the diff", "agent");
      if (tracked) p.catalogs.trackComposer("host", "a1", p.composer());
      modal.props.onPick("review");
      await drain();
      await drain();
      expect(p.setPrompt).toHaveBeenCalledOnce();
      expect(calls(p.setters)).toEqual([]);
      expect(p.hostsClient).toHaveBeenCalledExactlyOnceWith("host");
      expect(p.refresh).toHaveBeenCalledTimes(tracked ? 1 : 0);
      if (snapshotArg) expect(p.providers.snapshot).toHaveBeenCalledExactlyOnceWith(snapshotArg);
      else expect(p.providers.snapshot).not.toHaveBeenCalled();
      expect(p.toast.show).toHaveBeenCalledTimes(warns ? 1 : 0);
    });

    it("drops the warning when the item unmounts while the catalog loads", async () => {
      const p = picker();
      const ready = deferred<{ entries: (typeof MOCK_ENTRY)[] }>();
      p.providers.snapshot.mockReturnValueOnce(ready.promise);
      p.setAgent({ provider: "mock" });
      p.render([withPreset({ provider: "mock", model: "ten-second-stream" })], "", "agent");
      p.openFromButton("the diff", "agent").props.onPick("review");
      await drain();
      expect(p.setPrompt).toHaveBeenCalledOnce();
      p.unmount();
      ready.resolve({ entries: [MOCK_ENTRY] });
      await drain();
      await drain();
      expect(p.toast.show).not.toHaveBeenCalled();
    });

    it("reports a failed picker pick with a toast", async () => {
      const p = picker();
      p.render([withPreset({ provider: "mock", model: "nope" })]);
      p.openFromButton("the diff").props.onPick("review");
      await drain();
      await drain();
      expect(p.toast.error).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("has no model nope"),
      );
      expect(p.setPrompt).not.toHaveBeenCalled();
    });

    describe("from the picker in a draft", () => {
      const BUSY = "A preset is still being applied. Wait for it to finish.";
      const PICKER_CLOSED = "/review wasn't applied because the picker was closed.";
      const COMPOSER_LOST =
        "/review wasn't applied because the composer changed or closed. Try again to apply it.";
      const PROMPT = "the diff";
      type Picker = ReturnType<typeof picker>;
      type HostApi = Awaited<ReturnType<Picker["hostsClient"]>>;
      type Entries = { entries: (typeof MOCK_ENTRY)[] };

      /** The picker as rendered now. */
      const modalOf = (p: Picker) => p.renderCurrent(PROMPT).modal;
      /** Opens the picker, lets it settle, and picks `/review`; returns the modal that was picked from. */
      async function pick(p: Picker) {
        p.openFromButton(PROMPT);
        await drain();
        const modal = modalOf(p)!;
        modal.props.onPick("review");
        return modal;
      }
      const dismiss = (modal: NonNullable<Controls["modal"]>, restoreFocus = true) =>
        modal.props.onOpenChange(false, { restoreFocus });
      function expectNothingChanged(p: Picker) {
        expect(calls(p.setters)).toEqual([]);
        expect(p.setPrompt).not.toHaveBeenCalled();
      }
      /** Picks again and expects it to apply and insert, whatever happened before. */
      async function expectRetryWorks(p: Picker) {
        p.setPrompt.mockClear();
        p.focus.mockClear();
        const errors = p.toast.error.mock.calls.length;
        await pick(p);
        await drain();
        await drain();
        expect(p.agent()).toMatchObject(FULL);
        expect(p.setPrompt).toHaveBeenCalledExactlyOnceWith("Review the diff");
        expect(p.focus).toHaveBeenCalledExactlyOnceWith({ selection: { start: 15, end: 15 } });
        expect(p.toast.error).toHaveBeenCalledTimes(errors);
        expect(modalOf(p)).toBeUndefined();
      }
      /** Runs `action` in the wait for typing between the applied preset and the insertion. */
      function duringFinalWait(p: Picker, action: () => void) {
        // Nothing to set, so the only waits are the one after the catalog loads and the final one.
        p.setAgent(FULL);
        const request = globalThis.requestAnimationFrame;
        return () => {
          let waits = 0;
          vi.stubGlobal("requestAnimationFrame", (callback: (time: number) => void) => {
            if (++waits === 2) action();
            return request(callback);
          });
        };
      }

      it.each(
        (["draft", "new-workspace"] as const).flatMap((context) => [
          { context, when: "before typing settles", settled: false },
          { context, when: "after typing settles", settled: true },
        ]),
      )("in a $context, shows progress until it inserts, picked $when", async (row) => {
        const { context, settled } = row;
        const p = picker();
        const gate = deferred<HostApi>();
        p.hostsClient.mockImplementationOnce(() => gate.promise);
        p.render([withPreset()], PROMPT, context);
        const opened = p.openFromButton(PROMPT, context);
        if (settled) await drain();
        (settled ? p.renderCurrent(PROMPT, context).modal! : opened).props.onPick("review");
        await drain();

        const busy = p.renderCurrent(PROMPT, context);
        expect(busy.modal?.props.applyingName).toBe("review");
        // Opening it again changes nothing, from the button or the shortcut.
        void busy.commandsButton!.props.onPress({});
        expect(busy.binding![1]({ action: "picker.open" })).toBeUndefined();
        await drain();
        expect(p.renderCurrent(PROMPT, context).modal?.props.applyingName).toBe("review");
        expect(p.setPrompt).not.toHaveBeenCalled();

        gate.resolve({ providers: p.providers, dispose: p.dispose });
        await drain();
        await drain();
        expect(p.agent()).toMatchObject(FULL);
        expect(p.setPrompt).toHaveBeenCalledExactlyOnceWith("Review the diff");
        expect(p.focus).toHaveBeenCalledExactlyOnceWith({ selection: { start: 15, end: 15 } });
        const done = p.renderCurrent(PROMPT, context);
        expect(done.modal).toBeUndefined();
        expect(p.dispose).toHaveBeenCalledOnce();
        // The host can still report the close; it neither cancels nor focuses again.
        dismiss(busy.modal!);
        await drain();
        expect(p.focus).toHaveBeenCalledOnce();
        expect(p.toast.show).not.toHaveBeenCalled();
        expect(p.toast.error).not.toHaveBeenCalled();
      });

      it.each([
        ["", "Review"],
        ["/review foo", "Review /review foo"],
      ])("uses explicit arguments %j as typed", async (args, expected) => {
        const p = picker();
        p.render([withPreset()], PROMPT);
        p.openFromButton(PROMPT).props.onPick("review", args);
        await drain();
        await drain();
        expect(p.setPrompt).toHaveBeenCalledExactlyOnceWith(expected);
      });

      it("shows progress for a fresh pick after refusing one for a changed message", async () => {
        const p = picker();
        const gate = deferred<HostApi>();
        p.hostsClient.mockImplementationOnce(() => gate.promise);
        p.render([withPreset()], PROMPT);
        p.openFromButton(PROMPT);
        await drain();
        p.renderCurrent("newer").modal!.props.onPick("review");
        expect(p.toast.show).toHaveBeenCalledOnce();
        expect(p.hostsClient).not.toHaveBeenCalled();

        p.renderCurrent("newer").modal!.props.onPick("review");
        const busy = p.renderCurrent("newer").modal!;
        expect(busy.props.applyingName).toBe("review");
        dismiss(busy);
        await drain();
        expect(p.toast.error).toHaveBeenCalledExactlyOnceWith(PICKER_CLOSED);
        expect(p.renderCurrent("newer").modal).toBeUndefined();
        expectNothingChanged(p);
      });

      it.each([
        { label: "a plain pick", preset: false, context: "draft" as const },
        { label: "an existing agent's preset pick", preset: true, context: "agent" as const },
      ])("closes and inserts at once for $label", ({ preset, context }) => {
        const p = picker();
        p.setAgent(FULL);
        const command = preset ? withPreset() : cmd("review", "Review $ARGUMENTS");
        p.render([command], PROMPT, context);
        const modal = p.openFromButton(PROMPT, context);
        modal.props.onPick("review");
        expect(p.setPrompt).toHaveBeenCalledExactlyOnceWith("Review the diff");
        expect(p.renderCurrent(PROMPT, context).modal).toBeUndefined();
        // A repeated pick or close from the closed picker does nothing.
        modal.props.onPick("review");
        dismiss(modal);
        expect(p.setPrompt).toHaveBeenCalledOnce();
        expect(p.focus).toHaveBeenCalledOnce();
      });

      it("shows Quick Expand's progress and keeps it going when a picker is dismissed", async () => {
        const p = picker();
        const gate = deferred<Entries>();
        p.providers.snapshot.mockImplementationOnce(() => gate.promise);
        const { expandButton } = p.render([withPreset()], "/review x");
        const idleTitle = expandButton!.props.title;
        const { run } = await pressed(expandButton!);
        await drain();
        expect(p.renderCurrent("/review x").expandButton?.props).toMatchObject({
          title: "Applying /review…",
          disabled: true,
        });
        const modal = p.openFromButton("/review x");
        expect(modal.props.applyingName).toBeUndefined();
        dismiss(modal);
        gate.resolve({ entries: [MOCK_ENTRY] });
        await run;
        expect(p.setPrompt).toHaveBeenCalledExactlyOnceWith("Review x");
        expect(p.toast.error).not.toHaveBeenCalled();
        expect(p.renderCurrent("/review x").expandButton?.props).toMatchObject({
          title: idleTitle,
          disabled: false,
        });
      });

      it.each(
        [
          { from: "before progress renders", early: true, restoreFocus: true },
          { from: "with progress showing", early: false, restoreFocus: true },
          { from: "by Paseo hiding its panel", early: false, restoreFocus: false },
        ].flatMap((row) => [
          { ...row, late: "connects" },
          { ...row, late: "fails" },
        ]),
      )("stops waiting for the host when dismissed $from; the request later $late", async (row) => {
        const p = picker();
        const request = deferred<HostApi>();
        p.hostsClient.mockImplementationOnce(() => request.promise);
        p.render([withPreset()], PROMPT);
        const picked = await pick(p);
        const modal = row.early ? picked : modalOf(p)!;
        dismiss(modal, row.restoreFocus);
        dismiss(modal, row.restoreFocus);
        expect(p.focus).toHaveBeenCalledTimes(row.restoreFocus ? 1 : 0);
        modal.props.onPick("review");
        await drain();
        expect(p.toast.error).toHaveBeenCalledExactlyOnceWith(PICKER_CLOSED);
        expect(p.toast.show).not.toHaveBeenCalled();
        expect(modalOf(p)).toBeUndefined();
        expectNothingChanged(p);

        // The abandoned request is still pending; it doesn't hold up another try.
        await expectRetryWorks(p);
        expect(p.dispose).toHaveBeenCalledOnce();
        const settled = calls(p.setters);
        if (row.late === "connects")
          request.resolve({ providers: p.providers, dispose: p.dispose });
        else request.reject(new Error("offline"));
        await drain();
        expect(p.dispose).toHaveBeenCalledTimes(row.late === "connects" ? 2 : 1);
        expect(calls(p.setters)).toEqual(settled);
        expect(p.setPrompt).toHaveBeenCalledOnce();
        expect(p.toast.error).toHaveBeenCalledOnce();
      });

      it("disposes the client once when it connects as the picker is dismissed", async () => {
        const p = picker();
        const request = deferred<HostApi>();
        p.hostsClient.mockImplementationOnce(() => request.promise);
        p.render([withPreset()], PROMPT);
        const modal = await pick(p);
        request.resolve({ providers: p.providers, dispose: p.dispose });
        dismiss(modal);
        await drain();
        expect(p.dispose).toHaveBeenCalledOnce();
        expect(p.providers.snapshot).not.toHaveBeenCalled();
        expect(p.toast.error).toHaveBeenCalledExactlyOnceWith(PICKER_CLOSED);
        expectNothingChanged(p);
      });

      it("releases a stuck catalog read as soon as it is dismissed", async () => {
        const p = picker();
        p.providers.snapshot.mockImplementationOnce(() => new Promise(() => {}));
        p.render([withPreset()], PROMPT);
        const picked = await pick(p);
        await drain();
        dismiss(picked);
        p.openFromButton(PROMPT);
        // No timers advance, so this doesn't wait for the ownership poll.
        await drain();
        expect(p.toast.error).toHaveBeenCalledExactlyOnceWith(PICKER_CLOSED);
        expect(p.dispose).toHaveBeenCalledOnce();
        expectNothingChanged(p);
        // The dismissed run's end leaves the new picker open and unfocused.
        expect(modalOf(p)).toBeDefined();
        expect(p.focus).toHaveBeenCalledOnce();
        modalOf(p)!.props.onPick("review");
        await drain();
        await drain();
        expect(p.setPrompt).toHaveBeenCalledExactlyOnceWith("Review the diff");
        expect(p.toast.error).toHaveBeenCalledOnce();
        expect(p.toast.show).not.toHaveBeenCalled();
      });

      it.each([
        {
          outcome: "succeeds",
          fails: false,
          message:
            "/review's preset wasn't fully applied: the picker was closed. Its provider may already have changed.",
        },
        {
          outcome: "is refused",
          fails: true,
          message:
            "/review's preset wasn't fully applied: Paseo refused provider mock (nope). Its provider may already have changed.",
        },
      ])("holds the lock through a setter that $outcome after dismissal", async (row) => {
        const p = picker();
        const gate = deferred();
        p.beforeSet.mockImplementationOnce(() => gate.promise);
        p.render([withPreset()], PROMPT);
        const picked = await pick(p);
        await drain();
        expect(calls(p.setters)).toEqual(["setProvider(mock)"]);
        dismiss(picked);
        await drain();
        const reopened = p.openFromButton(PROMPT);
        // The new picker isn't shown as busy, though the lock is still held.
        expect(reopened.props.applyingName).toBeUndefined();
        reopened.props.onPick("review");
        expect(p.toast.show).toHaveBeenCalledExactlyOnceWith(BUSY, { variant: "warning" });
        expect(p.toast.error).not.toHaveBeenCalled();

        if (row.fails) gate.reject(new Error("nope"));
        else gate.resolve();
        await drain();
        expect(p.toast.error).toHaveBeenCalledExactlyOnceWith(row.message);
        expect(calls(p.setters)).toEqual(["setProvider(mock)"]);
        expect(p.setPrompt).not.toHaveBeenCalled();
        expect(modalOf(p)).toBeDefined();
      });

      it("drops Quick Expand's progress, but not its lock, once the picker is dismissed", async () => {
        const p = picker();
        const gate = deferred();
        p.beforeSet.mockImplementationOnce(() => gate.promise);
        const idleTitle = p.render([withPreset()], "/review x").expandButton!.props.title;
        const modal = p.openFromButton("/review x");
        modal.props.onPick("review");
        await drain();
        const expandProps = () => p.renderCurrent("/review x").expandButton!.props;
        expect(expandProps()).toMatchObject({ title: "Applying /review…", disabled: true });
        dismiss(modal);
        expect(expandProps()).toMatchObject({ title: idleTitle, disabled: true });
        gate.resolve();
        await drain();
        expect(expandProps()).toMatchObject({ title: idleTitle, disabled: false });
      });

      it("calls a dismissal during the last setter a partial application", async () => {
        const p = picker();
        const gate = deferred();
        p.beforeSet.mockImplementation((field) =>
          field === "thinking" ? gate.promise : undefined,
        );
        p.render([withPreset()], PROMPT);
        const picked = await pick(p);
        await drain();
        await drain();
        expect(p.setters.setThinking).toHaveBeenCalledOnce();
        dismiss(picked);
        gate.resolve();
        await drain();
        expect(p.toast.error).toHaveBeenCalledExactlyOnceWith(
          "/review's preset wasn't fully applied: the picker was closed. Its provider, model, mode and thinking may already have changed.",
        );
        expect(p.setPrompt).not.toHaveBeenCalled();
      });

      it.each([
        { how: "the picker is dismissed", reason: "the picker was closed" },
        { how: "the composer unmounts", reason: "the composer changed or closed" },
      ])("keeps the prompt when $how after the preset was applied", async ({ how, reason }) => {
        const p = picker();
        let modal: Controls["modal"];
        const watch = duringFinalWait(p, () =>
          how === "the composer unmounts" ? p.unmount() : dismiss(modal!),
        );
        p.render([withPreset()], PROMPT);
        p.openFromButton(PROMPT);
        await drain();
        modal = modalOf(p)!;
        watch();
        modal.props.onPick("review");
        await drain();
        await drain();
        expect(p.toast.error).toHaveBeenCalledExactlyOnceWith(
          `/review's preset was applied, but the prompt wasn't expanded because ${reason}.`,
        );
        expect(p.setPrompt).not.toHaveBeenCalled();
      });

      it("asks for another pick when the composer unmounts before any setter", async () => {
        const p = picker();
        const gate = deferred<Entries>();
        p.providers.snapshot.mockImplementationOnce(() => gate.promise);
        p.render([withPreset()], PROMPT);
        await pick(p);
        await drain();
        p.unmount();
        gate.resolve({ entries: [MOCK_ENTRY] });
        await drain();
        expect(p.toast.error).toHaveBeenCalledExactlyOnceWith(COMPOSER_LOST);
        expect(p.dispose).toHaveBeenCalledOnce();
        expectNothingChanged(p);
      });

      it("reports a partial application when the composer unmounts during a setter", async () => {
        const p = picker();
        const gate = deferred();
        p.beforeSet.mockImplementationOnce(() => gate.promise);
        p.render([withPreset()], PROMPT);
        await pick(p);
        await drain();
        p.unmount();
        gate.resolve();
        await drain();
        expect(p.toast.error).toHaveBeenCalledExactlyOnceWith(
          "/review's preset wasn't fully applied: the composer changed or closed. Its provider may already have changed.",
        );
        expect(calls(p.setters)).toEqual(["setProvider(mock)"]);
        expect(p.setPrompt).not.toHaveBeenCalled();
      });

      it.each([
        {
          change: "is removed",
          commands: [] as Command[],
          message: "/review was removed or can't be read",
        },
        {
          change: "is edited",
          commands: [{ ...withPreset(), revision: "r2" }],
          message: "/review wasn't applied because /review changed.",
        },
      ])("closes and reports once when the command $change", async ({ commands, message }) => {
        const p = picker();
        const gate = deferred<Entries>();
        p.providers.snapshot.mockImplementationOnce(() => gate.promise);
        p.render([withPreset()], PROMPT);
        await pick(p);
        await drain();
        expect(p.render(commands, PROMPT).modal?.props.applyingName).toBe("review");
        await vi.advanceTimersByTimeAsync(500);
        expect(p.toast.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(message));
        expect(modalOf(p)).toBeUndefined();
        expectNothingChanged(p);
        gate.resolve({ entries: [MOCK_ENTRY] });
        await drain();
        expect(p.toast.error).toHaveBeenCalledOnce();
      });

      it.each([
        {
          problem: "an invalid preset",
          command: withPreset({ model: "x" }, [{ field: "provider", message: "missing" }]),
          message: "its preset has errors (missing)",
        },
        {
          problem: "a template that can't expand",
          command: withPreset(FULL, [], "Run !`ls`"),
          message: "/review has a shell block",
        },
        {
          problem: "an unknown model",
          command: withPreset({ provider: "mock", model: "nope" }),
          message: "has no model nope",
        },
      ])("closes and reports once for $problem", async ({ command, message }) => {
        const p = picker();
        p.render([command], PROMPT);
        await pick(p);
        await drain();
        expect(p.toast.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(message));
        expect(modalOf(p)).toBeUndefined();
        expect(p.focus).toHaveBeenCalledExactlyOnceWith();
        expectNothingChanged(p);
      });

      it("leaves a picker reopened after a reconnect alone when the first pick stops", async () => {
        const p = picker();
        const gate = deferred<Entries>();
        p.providers.snapshot.mockImplementationOnce(() => gate.promise);
        const command = withPreset();
        p.render([command], PROMPT);
        await pick(p);
        await drain();
        p.setState({ status: "reconnecting", lastGood: { commands: [command], problems: [] } });
        expectUnavailable(p.renderCurrent(PROMPT));
        expect(p.render([{ ...command, revision: "r2" }], PROMPT).modal).toBeUndefined();
        const reopened = p.openFromButton(PROMPT);
        expect(reopened.props.applyingName).toBeUndefined();
        await vi.advanceTimersByTimeAsync(500);
        expect(p.toast.error).toHaveBeenCalledExactlyOnceWith(
          "/review wasn't applied because /review changed.",
        );
        expect(modalOf(p)).toBeDefined();
        expect(p.focus).not.toHaveBeenCalled();
        expectNothingChanged(p);
      });

      it.each([
        { during: "the host is connecting", gated: "host" },
        { during: "the catalog loads", gated: "catalog" },
      ])("stops when a brief reconnect drops the picker while $during", async ({ gated }) => {
        const p = picker();
        const host = deferred<HostApi>();
        const catalog = deferred<Entries>();
        if (gated === "host") p.hostsClient.mockImplementationOnce(() => host.promise);
        else p.providers.snapshot.mockImplementationOnce(() => catalog.promise);
        const command = withPreset();
        const prompt = "/review x";
        const idleTitle = p.render([command], prompt).expandButton!.props.title;
        p.openFromButton(prompt).props.onPick("review");
        await drain();
        expect(p.renderCurrent(prompt).expandButton!.props.title).toBe("Applying /review…");
        const reads = p.providers.snapshot.mock.calls.length;
        p.setState({ status: "reconnecting", lastGood: { commands: [command], problems: [] } });
        expectUnavailable(p.renderCurrent(prompt));
        // Back with the same revision before the run looks again.
        expect(p.render([command], prompt).expandButton!.props).toMatchObject({
          title: idleTitle,
          disabled: true,
        });
        p.openFromButton(prompt);
        host.resolve({ providers: p.providers, dispose: p.dispose });
        catalog.resolve({ entries: [MOCK_ENTRY] });
        await drain();
        await drain();
        expect(p.toast.error).toHaveBeenCalledExactlyOnceWith(
          "/review wasn't applied because the command list was briefly unavailable.",
        );
        expect(p.providers.snapshot).toHaveBeenCalledTimes(reads);
        expect(p.dispose).toHaveBeenCalledOnce();
        expect(p.focus).not.toHaveBeenCalled();
        const done = p.renderCurrent(prompt);
        expect(done.modal).toBeDefined();
        expect(done.expandButton!.props.disabled).toBe(false);
        expectNothingChanged(p);
      });

      it("keeps applying when a late Manage commands press can't open settings", async () => {
        const p = picker();
        const request = deferred<HostApi>();
        p.hostsClient.mockImplementationOnce(() => request.promise);
        p.openSettings.mockImplementationOnce(() => {
          throw new Error("Plugin settings screen is unavailable");
        });
        p.render([withPreset()], PROMPT);
        const idle = await pick(p);
        idle.props.onManageCommands();
        expect(p.toast.error).toHaveBeenCalledOnce();
        expect(modalOf(p)?.props.applyingName).toBe("review");
        request.resolve({ providers: p.providers, dispose: p.dispose });
        await drain();
        await drain();
        expect(p.setPrompt).toHaveBeenCalledExactlyOnceWith("Review the diff");
        expect(p.toast.error).toHaveBeenCalledOnce();
      });

      it("stops the preset when a late Manage commands press leaves the picker", async () => {
        const p = picker();
        const request = deferred<HostApi>();
        p.hostsClient.mockImplementationOnce(() => request.promise);
        p.render([withPreset()], PROMPT);
        const idle = await pick(p);
        idle.props.onManageCommands();
        expect(p.openSettings).toHaveBeenCalledOnce();
        expect(modalOf(p)).toBeUndefined();
        await drain();
        expect(p.toast.error).toHaveBeenCalledExactlyOnceWith(PICKER_CLOSED);
        expect(p.focus).not.toHaveBeenCalled();
        // Nor does the closed picker's button navigate away from the next one.
        p.openFromButton(PROMPT);
        idle.props.onManageCommands();
        expect(p.openSettings).toHaveBeenCalledOnce();
        expect(modalOf(p)).toBeDefined();
        request.resolve({ providers: p.providers, dispose: p.dispose });
        await drain();
        expect(p.dispose).toHaveBeenCalledOnce();
        expectNothingChanged(p);
      });

      it.each([
        { change: "the picker is dismissed", reason: "the picker was closed" },
        { change: "the message changes", reason: "the message changed" },
      ])("doesn't read the catalog when $change as the host connects", async ({ reason }) => {
        const p = picker();
        const request = deferred<HostApi>();
        p.hostsClient.mockImplementationOnce(() => request.promise);
        p.render([withPreset()], PROMPT);
        const modal = await pick(p);
        request.resolve({ providers: p.providers, dispose: p.dispose });
        // The host wait has settled, but the run hasn't resumed with the client.
        await Promise.resolve();
        if (reason === "the picker was closed") dismiss(modal);
        else p.renderCurrent("newer");
        await drain();
        expect(p.dispose).toHaveBeenCalledOnce();
        expect(p.providers.snapshot).not.toHaveBeenCalled();
        expect(p.toast.error).toHaveBeenCalledExactlyOnceWith(
          `/review wasn't applied because ${reason}.`,
        );
        expectNothingChanged(p);
      });
    });
  });
});
