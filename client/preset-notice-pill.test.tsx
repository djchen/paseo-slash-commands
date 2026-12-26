import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import type {
  PluginComposer,
  PluginComposerPillItemProps,
  PluginComposerPillPopoverProps,
  PluginComposerSelector,
} from "@getpaseo/plugin/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Command } from "../shared/commands";
import type { CommandStore } from "./command-store";
import { createPresetSends } from "./preset-notice";
import { createPresetNoticePill } from "./preset-notice-pill";
import { isOwnershipLost, ownershipLost } from "./preset";
import type { Theme } from "./settings/ui";
import { cmd, deferred, elements } from "../test/fixtures";

const mocks = vi.hoisted(() => ({
  composers: [] as unknown[],
  /** Paseo's snapshot of the agent, or null when it has none. */
  agent: null as { cwd: string } | null,
  applyPreset: vi.fn<typeof import("./preset").applyPreset>(async () => {}),
  providers: { snapshot: vi.fn(), listModes: vi.fn() },
  /** Throws while the host is offline. */
  requireOnline: vi.fn(),
  toast: { show: vi.fn(), error: vi.fn() },
}));
type Effect = () => void | (() => void);
type EffectSlot = { deps?: readonly unknown[]; cleanup: ReturnType<Effect> };
function mount() {
  return { state: [] as unknown[], effects: [] as EffectSlot[], cleanups: [] as (() => void)[] };
}
let current: ReturnType<typeof mount>;
let pending: (() => void)[] = [];
let effectIndex = 0;
let stateIndex = 0;

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: (run: Effect, deps?: readonly unknown[]) => {
    const { effects } = current;
    const index = effectIndex++;
    const previous = effects[index]?.deps;
    if (deps && previous?.length === deps.length && deps.every((d, i) => Object.is(d, previous[i])))
      return;
    effects[index]?.cleanup?.();
    pending.push(() => {
      effects[index] = { deps, cleanup: run() };
    });
  },
  // Layout effects and external subscriptions are renewed on each render.
  useLayoutEffect: (run: Effect) => {
    const cleanup = run();
    if (cleanup) current.cleanups.push(cleanup);
  },
  useMemo: (factory: () => unknown) => factory(),
  useRef: (initial: unknown) => (current.state[stateIndex++] ??= { current: initial }),
  useState: (initial: unknown) => {
    const { state } = current;
    const index = stateIndex++;
    if (index === state.length) state.push(initial);
    return [
      state[index],
      (next: unknown) => {
        state[index] = typeof next === "function" ? next(state[index]) : next;
      },
    ];
  },
  useSyncExternalStore: (subscribe: (listener: () => void) => () => void, read: () => unknown) => {
    current.cleanups.push(subscribe(() => {}));
    return read();
  },
}));
vi.mock("@getpaseo/plugin/client", () => ({
  getPaseoClient: () => {
    mocks.requireOnline();
    return { providers: mocks.providers };
  },
  useAgents: ({ where }: { where: (agent: { id: string }) => boolean }) =>
    mocks.agent && where({ id: "a1" }) ? [{ kind: "agent", id: "a1" }] : [],
  useAgent: (ref: { id: string } | string, select: (agent: { cwd: string }) => unknown) =>
    typeof ref !== "string" && ref.id === "a1" && mocks.agent ? select(mocks.agent) : null,
  useComposers: () => mocks.composers,
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  ComposerPill: "ComposerPill",
  Icon: "Icon",
  ScrollView: "ScrollView",
  useToast: () => mocks.toast,
}));
vi.mock("react-native", () => ({ Text: "Text", View: "View" }));
vi.mock("./settings/ui", () => ({
  interfaceScale: (theme: Theme) => (theme.fontSize?.base ?? 14) / 14,
  Button: "Button",
  Row: "Row",
  useStyles: () => ({}),
}));
vi.mock("./composer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./composer")>()),
  typingPublished: async () => {},
}));
vi.mock("./preset", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./preset")>()),
  applyPreset: mocks.applyPreset,
}));

interface Props {
  children: ReactNode;
  label: string;
  title: string;
  disabled: boolean;
  onPress(): void;
}

function text(node: ReactNode): string {
  return Children.toArray(node)
    .map((child) => {
      if (typeof child === "string" || typeof child === "number") return String(child);
      return isValidElement<Props>(child) ? text(child.props.children) : "";
    })
    .join("");
}
const button = (tree: ReactNode, label: string) =>
  elements<Props>(tree).find(
    (element) => element.type === "Button" && element.props.label === label,
  );

const HOST = { id: "h1", label: "Local" };
const PRESET = { provider: "mock", mode: "plan" };
const withPreset = (
  values: Record<string, string> = PRESET,
  errors: { field: "provider" | "model" | "mode" | "thinking"; message: string }[] = [],
): Command => ({ ...cmd("review", "Review $ARGUMENTS"), preset: { values, errors } });
const composer = (prompt: string, settings: Record<string, string | null> = {}) => ({
  prompt,
  focus: vi.fn(async () => {}),
  agent: {
    provider: "mock",
    model: null,
    mode: "build",
    thinking: null,
    options: {},
    metadata: {},
    ...settings,
  },
});

function setup(...initial: Command[]) {
  let commands = initial;
  const store: CommandStore = {
    getState: () => ({ status: "ready", snapshot: { commands, problems: [] } }),
    listen: () => () => {},
    dispose: () => {},
  };
  const openSettings = vi.fn();
  const sends = createPresetSends();
  const client = {
    composers: (selector: PluginComposerSelector) =>
      "agentId" in selector && selector.agentId === "a1"
        ? (mocks.composers as PluginComposer[])
        : [],
  };
  const Pill = createPresetNoticePill(store, sends, client, openSettings) as (
    props: PluginComposerPillItemProps,
  ) => ReactNode;
  const openPopover = vi.fn();
  const close = vi.fn();
  const mounted = { pill: mount(), details: mount() };
  const unmount = (component: keyof typeof mounted) => {
    for (const cleanup of mounted[component].cleanups) cleanup();
    for (const effect of mounted[component].effects) effect.cleanup?.();
    mounted[component] = mount();
  };
  const render = (component: keyof typeof mounted, run: () => ReactNode) => {
    current = mounted[component];
    for (const cleanup of current.cleanups.splice(0)) cleanup();
    pending = [];
    effectIndex = 0;
    stateIndex = 0;
    const tree = run();
    for (const effect of pending) effect();
    return tree;
  };
  const renderPill = () =>
    render("pill", () =>
      Pill({
        host: HOST,
        theme: { colors: { statusWarning: "amber" } },
        agentId: "a1",
        openPopover,
      } as never),
    ) as ReactElement<{
      icon(props: { size: number; color: string }): ReactElement;
      label: string;
      title: string;
      onPress(): void;
    }> | null;
  const rerenderDetails = (theme: object = {}) => {
    const Details = openPopover.mock.calls.at(-1)![0] as (
      props: PluginComposerPillPopoverProps,
    ) => ReactNode;
    return render("details", () =>
      Details({
        host: HOST,
        theme,
        layout: { compact: false, platform: "web" },
        agentId: "a1",
        close,
      } as never),
    );
  };
  const renderDetails = (theme: object = {}) => {
    renderPill()!.props.onPress();
    return rerenderDetails(theme);
  };
  const setCommands = (...next: Command[]) => {
    commands = next;
  };
  return {
    openSettings,
    renderPill,
    renderDetails,
    rerenderDetails,
    unmount,
    close,
    sends,
    setCommands,
  };
}

/** The ownership check `applyPreset` was given for its latest call. */
const ownedArg = () => mocks.applyPreset.mock.calls.at(-1)![3];

function expectOwnershipLost(fn: () => unknown) {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught, "expected function to throw an OwnershipLost error").toBeInstanceOf(Error);
  expect(isOwnershipLost(caught), `expected OwnershipLost, got ${String(caught)}`).toBe(true);
}

/** An `applyPreset` that waits until `finish` is called. */
function deferApply() {
  const { promise, resolve, reject } = deferred();
  mocks.applyPreset.mockReturnValueOnce(promise);
  return (error?: Error) => (error ? reject(error) : resolve());
}

const sent = (command: Command, agent: Record<string, string | null> = {}) => ({
  hostId: "h1",
  agentId: "a1",
  command,
  agent: { provider: "mock", model: null, mode: "build", thinking: null, ...agent },
});

beforeEach(() => {
  mocks.composers = [composer("/review the diff")];
  mocks.applyPreset.mockReset();
  mocks.agent = { cwd: "/repo" };
  mocks.requireOnline.mockReset();
  mocks.toast.show.mockClear();
  mocks.toast.error.mockClear();
});

describe("preset notice pill", () => {
  it("warns while the prompt invokes a command whose preset differs, before sending", () => {
    const pill = setup(withPreset()).renderPill()!;
    expect(pill.type).toBe("ComposerPill");
    expect(pill.props.label).toBe("Preset differs");
    // The host's icon color is ignored: the pill stays warning-colored.
    expect(pill.props.icon({ size: 16, color: "host" }).props).toMatchObject({
      name: "TriangleAlert",
      size: 16,
      color: "amber",
    });
    expect(pill.props.title).toBe(
      "/review will use this agent's settings. Its preset differs: mode plan (agent: build).",
    );
  });

  it("stays hidden for other prompts, commands without presets, and a matching agent", () => {
    const { renderPill } = setup(withPreset(), cmd("plain"));
    mocks.composers = [composer("please /review")];
    expect(renderPill()).toBeNull();
    mocks.composers = [composer("/plain x")];
    expect(renderPill()).toBeNull();
    mocks.composers = [composer("/review x", { mode: "plan" })];
    expect(renderPill()).toBeNull();
    mocks.composers = [];
    expect(renderPill()).toBeNull();
  });

  it.each(["model", "mode", "thinking"])("calls a %s Paseo can't resolve unverified", (field) => {
    mocks.composers = [composer("/review", { mode: "plan", [field]: null })];
    const { renderPill, renderDetails } = setup(withPreset({ provider: "mock", [field]: "x" }));
    expect(renderPill()!.props).toMatchObject({
      label: "Preset unverified",
      title: `/review will use this agent's settings. Couldn't verify the agent's defaults: ${field} x (agent: default (unknown)).`,
    });
    const details = renderDetails();
    expect(text(details)).toContain(
      "/review · Preset unverified" +
        "Sending uses current settings. Paseo couldn't verify this agent's defaults. Apply the preset to set them explicitly.",
    );
    expect(button(details, "Apply preset")).toBeDefined();
  });

  it("follows the composer once Paseo fills in the default", () => {
    mocks.composers = [composer("/review", { model: null })];
    const { renderPill, rerenderDetails, close } = setup(
      withPreset({ provider: "mock", model: "m2" }),
    );
    renderPill()!.props.onPress();
    rerenderDetails();
    mocks.composers = [composer("/review", { model: "m1" })];
    expect(renderPill()!.props.title).toContain("Its preset differs: model m2 (agent: m1).");
    expect(text(rerenderDetails())).toContain("/review · Preset differs");
    expect(close).not.toHaveBeenCalled();
    mocks.composers = [composer("/review", { model: "m2" })];
    expect(renderPill()).toBeNull();
    rerenderDetails();
    expect(close).toHaveBeenCalledOnce();
  });

  it("sizes the comparison's label columns to the Interface size without breaking labels", () => {
    const { renderDetails } = setup(withPreset());
    const columns = (theme: object) =>
      elements<{ children?: unknown; style?: unknown }>(renderDetails(theme))
        .filter((element) => element.type === "Text")
        .flatMap((element) => [element.props.style].flat())
        .filter((style) => typeof style === "object" && style !== null && "minWidth" in style);
    expect(columns({})).toEqual([
      { minWidth: 72, flexShrink: 0 },
      { minWidth: 56, flexShrink: 0 },
      { minWidth: 56, flexShrink: 0 },
    ]);
    expect(columns({ colors: {}, fontSize: { base: 21, sm: 18 } })).toEqual([
      { minWidth: 108, flexShrink: 0 },
      { minWidth: 84, flexShrink: 0 },
      { minWidth: 84, flexShrink: 0 },
    ]);
  });

  it("applies the preset to the agent before sending, then refocuses the prompt", async () => {
    const { renderDetails, close } = setup(withPreset());
    const details = renderDetails();
    expect(text(details)).toContain(
      "/review · Preset differs" +
        "Sending uses current settings. Apply the preset to update this agent." +
        "ModeCurrentbuildPresetplan",
    );
    button(details, "Apply preset")!.props.onPress();
    await vi.waitFor(() => expect(close).toHaveBeenCalled());
    expect(mocks.applyPreset).toHaveBeenCalledExactlyOnceWith(
      "review",
      PRESET,
      mocks.providers,
      expect.any(Function),
      composer("").agent,
      expect.any(Function),
      "/repo",
    );
    await vi.waitFor(() =>
      expect((mocks.composers[0] as ReturnType<typeof composer>).focus).toHaveBeenCalled(),
    );
  });

  it("checks a replacement catalog in the agent's directory before changing its mode", async () => {
    const { applyPreset } = await vi.importActual<typeof import("./preset")>("./preset");
    mocks.applyPreset.mockImplementationOnce(applyPreset);
    const { snapshot, listModes } = mocks.providers;
    snapshot
      .mockResolvedValueOnce({ entries: [{ provider: "mock", status: "loading" }] })
      .mockResolvedValueOnce({ entries: [{ provider: "mock", status: "ready", modes: [] }] });
    listModes.mockReturnValueOnce(new Promise(() => {})).mockResolvedValueOnce({});
    const { renderDetails, close } = setup(withPreset());
    vi.useFakeTimers();
    try {
      button(renderDetails(), "Apply preset")!.props.onPress();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(listModes).toHaveBeenNthCalledWith(2, "mock", { cwd: "/repo" });
      expect(snapshot).toHaveBeenNthCalledWith(2, { cwd: "/repo" });
      expect(mocks.toast.error).toHaveBeenCalledExactlyOnceWith(
        "/review wasn't applied: mock on this host has no mode plan.",
      );
      expect(close).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("toasts why applying failed and stays open", async () => {
    mocks.applyPreset.mockRejectedValueOnce(new Error("/review wasn't applied: no mode plan."));
    const { renderDetails, close } = setup(withPreset());
    button(renderDetails(), "Apply preset")!.props.onPress();
    await vi.waitFor(() => expect(mocks.toast.error).toHaveBeenCalled());
    expect(close).not.toHaveBeenCalled();
    expect(mocks.toast.error).toHaveBeenCalledExactlyOnceWith(
      "/review wasn't applied: no mode plan.",
    );
  });

  it("toasts a partial change when the command disappears with the popover still mounted", async () => {
    const finish = deferApply();
    const { renderDetails, setCommands } = setup(withPreset());
    button(renderDetails(), "Apply preset")!.props.onPress();
    await vi.waitFor(() => expect(mocks.applyPreset).toHaveBeenCalled());
    setCommands();
    expectOwnershipLost(ownedArg());
    const message = "/review's preset wasn't fully applied. Its model may already have changed.";
    finish(new Error(message));
    await vi.waitFor(() => expect(mocks.toast.error).toHaveBeenCalledExactlyOnceWith(message));
  });

  it("doesn't apply settings against the host defaults when the agent's directory is unknown", async () => {
    mocks.agent = null;
    const { renderDetails, close } = setup(withPreset());
    button(renderDetails(), "Apply preset")!.props.onPress();
    expect(mocks.requireOnline).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledExactlyOnceWith(
        "/review wasn't applied because the agent's working directory couldn't be read. Try again.",
      ),
    );
    expect(mocks.applyPreset).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    // The lock is released.
    expect(button(renderDetails(), "Apply preset")!.props.disabled).toBe(false);
  });

  it("says to try again when the host is offline", async () => {
    const { renderDetails, close } = setup(withPreset());
    const details = renderDetails();
    mocks.requireOnline.mockImplementation(() => {
      throw new Error("Paseo host is disconnected: h1");
    });
    button(details, "Apply preset")!.props.onPress();
    await vi.waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledExactlyOnceWith(
        "/review wasn't applied because the host couldn't be reached. Try again once it reconnects.",
      ),
    );
    expect(mocks.applyPreset).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });

  it("offers no apply for another provider", () => {
    mocks.composers = [composer("/review", { provider: "claude" })];
    const details = setup(withPreset()).renderDetails();
    expect(button(details, "Apply preset")).toBeUndefined();
    expect(text(details)).toContain(
      "This preset can't switch providers. Sending /review uses the agent's current provider. To use the preset, pick /review in a new agent." +
        "ProviderCurrentclaudePresetmock",
    );
  });

  it("sends a preset with errors to Settings", () => {
    const { renderDetails, renderPill, openSettings, close } = setup(
      withPreset({ mode: "plan" }, [{ field: "provider", message: "required" }]),
    );
    expect(renderPill()!.props.label).toBe("Preset has errors");
    button(renderDetails(), "Manage commands")!.props.onPress();
    expect(close).toHaveBeenCalledOnce();
    expect(openSettings).toHaveBeenCalledOnce();
  });

  it("dismisses until the agent's settings change", () => {
    const { renderDetails, renderPill, close } = setup(withPreset());
    button(renderDetails(), "Keep current")!.props.onPress();
    expect(mocks.applyPreset).not.toHaveBeenCalled();
    expect((mocks.composers[0] as ReturnType<typeof composer>).focus).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalled();
    expect(renderPill()).toBeNull();
    mocks.composers = [composer("/review again")];
    expect(renderPill()).toBeNull();
    mocks.composers = [composer("/review", { mode: "ask" })];
    expect(renderPill()).not.toBeNull();
  });

  it("warns again when Paseo fills in a default that differs after dismissal", () => {
    const command = withPreset({ ...PRESET, model: "m2" });
    mocks.composers = [composer("/review", { model: null, mode: "plan" })];
    const { renderDetails, renderPill, sends, unmount } = setup(command);
    button(renderDetails(), "Keep current")!.props.onPress();
    unmount("details");
    expect(renderPill()).toBeNull();
    sends.emit(sent(command));
    expect(mocks.toast.show).not.toHaveBeenCalled();
    mocks.composers = [composer("/review", { model: "m1", mode: "plan" })];
    expect(renderPill()?.props.title).toContain("model m2 (agent: m1)");
    sends.emit(sent(command));
    expect(mocks.toast.show.mock.calls[0]?.[0]).toContain("model m2 (agent: m1)");
  });

  it("keeps applying after the popover closes, and reports a failure in a toast", async () => {
    const finish = deferApply();
    const { renderDetails, unmount, close } = setup(withPreset());
    button(renderDetails(), "Apply preset")!.props.onPress();
    await vi.waitFor(() => expect(mocks.applyPreset).toHaveBeenCalled());
    // An outside click or Escape unmounts the popover; the pill still publishes the composer.
    unmount("details");
    expect(ownedArg()()).toBe(mocks.composers[0]);
    finish(new Error("/review's preset wasn't fully applied: mode reads build, not plan."));
    await vi.waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledExactlyOnceWith(
        "/review's preset wasn't fully applied: mode reads build, not plan.",
      ),
    );
    expect(close).not.toHaveBeenCalled();
  });

  it("stops applying once the agent's tab closes", async () => {
    const finish = deferApply();
    const { renderDetails, unmount } = setup(withPreset());
    button(renderDetails(), "Apply preset")!.props.onPress();
    await vi.waitFor(() => expect(mocks.applyPreset).toHaveBeenCalled());
    unmount("details");
    unmount("pill");
    expect(ownedArg()).toThrow("the agent's tab closed");
    finish();
  });

  it("applies one preset at a time per agent, even from a reopened popover", async () => {
    const finish = deferApply();
    const { renderDetails, unmount } = setup(withPreset());
    button(renderDetails(), "Apply preset")!.props.onPress();
    await vi.waitFor(() => expect(mocks.applyPreset).toHaveBeenCalled());
    unmount("details");
    const reopened = button(renderDetails(), "Applying…")!;
    expect(reopened.props.disabled).toBe(true);
    reopened.props.onPress();
    expect(mocks.toast.show).toHaveBeenCalledExactlyOnceWith(
      "This agent's preset settings are still being applied. Wait for it to finish.",
      { variant: "warning" },
    );
    expect(mocks.applyPreset).toHaveBeenCalledOnce();
    finish();
    await vi.waitFor(() => expect(button(renderDetails(), "Apply preset")).toBeDefined());
    expect(button(renderDetails(), "Apply preset")!.props.disabled).toBe(false);
  });

  it("stops applying once the prompt no longer invokes the command, the handle disappears, or its file changes", async () => {
    const { renderDetails, setCommands } = setup(withPreset(), cmd("other"));
    button(renderDetails(), "Apply preset")!.props.onPress();
    await vi.waitFor(() => expect(mocks.applyPreset).toHaveBeenCalled());
    const owned = ownedArg();
    // Reads live composer state without needing a re-render. Editing the arguments keeps it going.
    mocks.composers = [composer("/review the diff, briefly")];
    expect(owned()).toBe(mocks.composers[0]);
    // Paseo clears the prompt on send.
    mocks.composers = [composer("")];
    expect(owned).toThrow("the message no longer invokes it");
    mocks.composers = [composer("/other")];
    expect(owned).toThrow("the message no longer invokes it");
    // Losing the live handle stops Apply even while the pill is still mounted.
    mocks.composers = [];
    expect(owned).toThrow("the agent's tab closed");
    mocks.composers = [composer("/review the diff")];
    setCommands({ ...withPreset(), revision: "r2" }, cmd("other"));
    expect(owned).toThrow("/review changed");
    setCommands(cmd("other"));
    expectOwnershipLost(owned);
  });

  it("reports a loss before any setter as not applied", async () => {
    mocks.applyPreset.mockRejectedValueOnce(ownershipLost("the message no longer invokes it"));
    const { renderDetails } = setup(withPreset());
    button(renderDetails(), "Apply preset")!.props.onPress();
    await vi.waitFor(() => expect(mocks.toast.error).toHaveBeenCalled());
    expect(mocks.toast.error).toHaveBeenCalledExactlyOnceWith(
      "/review's preset wasn't applied because the message no longer invokes it.",
    );
  });

  it("toasts after a send without its preset, even if the pill never saw the prompt", async () => {
    // A quick Enter: Paseo cleared the prompt before the typed text reached the pill.
    mocks.composers = [composer("")];
    const { renderPill, sends } = setup(withPreset());
    expect(renderPill()).toBeNull();
    sends.emit({ ...sent(withPreset()), hostId: "h2" });
    sends.emit({ ...sent(withPreset()), agentId: "a2" });
    await Promise.resolve();
    expect(mocks.toast.show).not.toHaveBeenCalled();
    sends.emit(sent(withPreset()));
    await vi.waitFor(() =>
      expect(mocks.toast.show).toHaveBeenCalledExactlyOnceWith(
        "/review ran with this agent's settings. Its preset differs: mode plan (agent: build).",
        { variant: "warning", durationMs: 6000 },
      ),
    );
    // Once per send.
    sends.emit(sent(withPreset()));
    await vi.waitFor(() => expect(mocks.toast.show).toHaveBeenCalledTimes(2));
  });

  it("describes the revision that was sent and the agent's live settings now", async () => {
    const { renderPill, sends } = setup(withPreset());
    renderPill();
    // Live settings changed without a re-render; they beat both the rendered and submitted ones.
    mocks.composers = [composer("", { mode: "yolo" })];
    // The file changed after the prompt was typed; the registrar sent the newer one.
    const newer = { ...withPreset({ provider: "mock", mode: "ask" }), revision: "r2" };
    sends.emit(sent(newer, { mode: "plan" }));
    await vi.waitFor(() =>
      expect(mocks.toast.show).toHaveBeenCalledWith(
        "/review ran with this agent's settings. Its preset differs: mode ask (agent: yolo).",
        expect.anything(),
      ),
    );
  });

  it("uses the submitted settings when no composer is available or its provider isn't loaded", async () => {
    mocks.composers = [];
    const { renderPill, sends } = setup(withPreset());
    renderPill();
    sends.emit(sent(withPreset(), { mode: "plan" }));
    sends.emit(sent(withPreset(), { mode: "ask" }));
    await vi.waitFor(() => expect(mocks.toast.show).toHaveBeenCalledOnce());
    expect(mocks.toast.show.mock.calls[0]![0]).toContain("mode plan (agent: ask)");

    mocks.composers = [composer("", { provider: null, mode: null })];
    sends.emit(sent(withPreset(), { mode: "ask" }));
    await vi.waitFor(() => expect(mocks.toast.show).toHaveBeenCalledTimes(2));
    expect(mocks.toast.show.mock.calls[1]![0]).toContain("mode plan (agent: ask)");
  });

  it("toasts that a default is unverified after a send", () => {
    mocks.composers = [composer("", { mode: null })];
    const { renderPill, sends } = setup(withPreset());
    renderPill();
    sends.emit(sent(withPreset()));
    expect(mocks.toast.show.mock.calls[0]?.[0]).toBe(
      "/review ran with this agent's settings. Couldn't verify the agent's defaults: mode plan (agent: default (unknown)).",
    );
  });

  it("shows no toast when the agent matches its preset or the warning was dismissed", () => {
    const { renderDetails, sends } = setup(withPreset());
    mocks.composers = [composer("", { mode: "plan" })];
    sends.emit(sent(withPreset()));
    mocks.composers = [composer("/review x")];
    button(renderDetails(), "Keep current")!.props.onPress();
    sends.emit(sent(withPreset()));
    expect(mocks.toast.show).not.toHaveBeenCalled();
  });
});

describe("ownershipLost", () => {
  it("creates an Error tagged for isOwnershipLost", () => {
    const error = ownershipLost("the message changed");
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("OwnershipLost");
    expect(error.message).toBe("the message changed");
    expect(isOwnershipLost(error)).toBe(true);
    expect(isOwnershipLost(new Error("the message changed"))).toBe(false);
    expect(isOwnershipLost(null)).toBe(false);
    expect(isOwnershipLost("the message changed")).toBe(false);
  });
});
