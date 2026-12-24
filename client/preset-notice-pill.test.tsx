import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import type {
  PluginComposer,
  PluginComposerPillItemProps,
  PluginComposerPillPopoverProps,
  PluginComposerSelector,
} from "@getpaseo/plugin/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Command } from "../shared/commands";
import { createAgentCatalogs } from "./agent-catalog";
import type { CommandStore } from "./command-store";
import { createPresetSends } from "./preset-notice";
import { createPresetNoticePill } from "./preset-notice-pill";
import { isOwnershipLost, ownershipLost } from "./preset";
import type { Theme } from "./settings/ui";
import { cmd, deferred, elements } from "../test/fixtures";

const mocks = vi.hoisted(() => {
  const snapshot = vi.fn();
  return {
    composers: [] as unknown[],
    applyPreset: vi.fn(async (..._args: unknown[]) => {}),
    snapshot,
    refresh: vi.fn(async (): Promise<unknown> => ({ agent: { cwd: "/repo" } })),
    /** Throws while the host is offline. */
    requireOnline: vi.fn(),
    toast: { show: vi.fn(), error: vi.fn() },
  };
});
type Effect = () => void | (() => void);
type EffectSlot = { deps?: readonly unknown[]; cleanup: ReturnType<Effect> };
function mount() {
  return { state: [] as unknown[], effects: [] as EffectSlot[], cleanups: [] as (() => void)[] };
}
let current: ReturnType<typeof mount>;
let pending: (() => void)[] = [];
let effectIndex = 0;
let stateIndex = 0;
/** How many times a subscribed external store reported a change since the last reset. */
let storeChanges = 0;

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
    current.cleanups.push(subscribe(() => storeChanges++));
    return read();
  },
}));
vi.mock("@getpaseo/plugin/client", () => ({
  getPaseoClient: () => {
    mocks.requireOnline();
    return {
      agents: { ref: () => ({ refresh: mocks.refresh }) },
      providers: { snapshot: mocks.snapshot },
    };
  },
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
const snapshot = (defaultModeId: string) => ({
  entries: [{ status: "ready", provider: "mock", defaultModeId, models: [], modes: [] }],
});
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
  const catalogs = createAgentCatalogs();
  const client = {
    composers: (selector: PluginComposerSelector) =>
      "agentId" in selector && selector.agentId === "a1"
        ? (mocks.composers as PluginComposer[])
        : [],
  };
  const Pill = createPresetNoticePill(store, sends, catalogs, client, openSettings) as (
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
    catalogs,
    setCommands,
  };
}

/** The ownership check `applyPreset` was given for its latest call. */
const ownedArg = () => mocks.applyPreset.mock.calls.at(-1)![3] as () => unknown;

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

/** Fake timers, and an agent cwd lookup that waits until the returned deferred settles. */
function pendingCwd() {
  vi.useFakeTimers();
  const cwdRead = deferred<{ agent: { cwd: string } }>();
  mocks.refresh.mockReturnValueOnce(cwdRead.promise);
  return cwdRead;
}

/** A host snapshot whose default mode is `build` only for the sent directory `/work`. */
const snapshotByCwd = async (options?: { cwd?: string }) =>
  snapshot(options?.cwd === "/work" ? "build" : "ask");

const sent = (command: Command, agent: Record<string, string | null> = {}) => ({
  hostId: "h1",
  agentId: "a1",
  command,
  agent: { provider: "mock", model: null, mode: "build", thinking: null, ...agent },
  cwd: "/work",
});

beforeEach(() => {
  storeChanges = 0;
  mocks.composers = [composer("/review the diff")];
  mocks.applyPreset.mockReset();
  mocks.snapshot.mockReset().mockResolvedValue(snapshot("build"));
  mocks.refresh.mockClear();
  mocks.requireOnline.mockReset();
  mocks.toast.show.mockClear();
  mocks.toast.error.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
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

  it("resolves a default setting from the agent's catalog before warning", async () => {
    vi.useFakeTimers();
    mocks.composers = [composer("/review", { mode: null })];
    const { renderPill } = setup(withPreset());
    expect(renderPill()).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.snapshot).toHaveBeenCalledExactlyOnceWith({ cwd: "/repo" });
    expect(renderPill()!.props.title).toContain("mode plan (agent: build)");
  });

  it.each(["different", "matching", "offline"])(
    "shows the known defaults in details while re-reading expired ones: %s",
    async (result) => {
      vi.useFakeTimers();
      mocks.composers = [composer("/review", { mode: null })];
      const { renderPill, rerenderDetails, close } = setup(withPreset());
      renderPill();
      await vi.advanceTimersByTimeAsync(0);
      const pill = renderPill()!;
      await vi.advanceTimersByTimeAsync(31_000);
      expect(mocks.snapshot).toHaveBeenCalledOnce();

      const read = deferred<ReturnType<typeof snapshot>>();
      mocks.snapshot.mockReturnValueOnce(read.promise);
      pill.props.onPress();
      const pendingDetails = rerenderDetails();
      await vi.advanceTimersByTimeAsync(0);
      // Opening the details reads the expired defaults again in the background.
      expect(mocks.snapshot).toHaveBeenCalledTimes(2);
      expect(close).not.toHaveBeenCalled();
      expect(text(pendingDetails)).toContain("/review · Preset differs");
      expect(text(pendingDetails)).toContain("build");
      expect(button(pendingDetails, "Apply preset")).toBeDefined();

      if (result === "offline") read.reject(new Error("offline"));
      else read.resolve(snapshot(result === "matching" ? "plan" : "ask"));
      await vi.advanceTimersByTimeAsync(0);
      const details = rerenderDetails();
      if (result === "matching") {
        expect(close).toHaveBeenCalledOnce();
        expect(renderPill()).toBeNull();
        return;
      }
      expect(close).not.toHaveBeenCalled();
      expect(button(details, "Apply preset")).toBeDefined();
      const shown = result === "offline" ? "build" : "ask";
      // The pill and its details agree, and a failed re-read keeps the ready defaults.
      expect(text(details)).not.toContain("couldn't verify");
      expect(text(details)).toContain(shown);
      expect(renderPill()?.props.title).toContain(`mode plan (agent: ${shown})`);
    },
  );

  it("keeps a dismissal made while expired defaults are re-read", async () => {
    vi.useFakeTimers();
    mocks.composers = [composer("/review", { model: "m1", mode: null })];
    const { renderPill, rerenderDetails, unmount } = setup(withPreset({ ...PRESET, model: "m2" }));
    renderPill();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(renderPill()?.props.title).toContain("model m2 (agent: m1), mode plan (agent: build)");

    const read = deferred<ReturnType<typeof snapshot>>();
    mocks.snapshot.mockReturnValueOnce(read.promise);
    renderPill()!.props.onPress();
    button(rerenderDetails(), "Keep current")!.props.onPress();
    unmount("details");
    read.resolve(snapshot("build"));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.snapshot).toHaveBeenCalledTimes(2);
    expect(renderPill()).toBeNull();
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
      { snapshot: mocks.snapshot },
      expect.any(Function),
      composer("").agent,
      expect.any(Function),
      "/repo",
    );
    await vi.waitFor(() =>
      expect((mocks.composers[0] as ReturnType<typeof composer>).focus).toHaveBeenCalled(),
    );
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
    mocks.refresh.mockRejectedValueOnce(new Error("offline"));
    const { renderDetails } = setup(withPreset());
    button(renderDetails(), "Apply preset")!.props.onPress();
    await vi.waitFor(() => expect(mocks.toast.error).toHaveBeenCalled());
    expect(mocks.applyPreset).not.toHaveBeenCalled();
    expect(mocks.toast.error).toHaveBeenCalledWith(expect.stringContaining("working directory"));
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

  it("warns again when the catalog reveals another difference after dismissal", async () => {
    vi.useFakeTimers();
    const command = withPreset({ ...PRESET, model: "m2" });
    const settings = { model: "m1", mode: null };
    mocks.composers = [composer("/review", settings)];
    const { renderDetails, renderPill, sends, unmount } = setup(command);
    button(renderDetails(), "Keep current")!.props.onPress();
    unmount("details");
    expect(renderPill()).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(renderPill()?.props.title).toContain("mode plan (agent: build)");
    sends.emit(sent(command, settings));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.toast.show.mock.calls[0]?.[0]).toContain("mode plan (agent: build)");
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

  it("resolves a default from the sent agent's cwd before toasting", async () => {
    vi.useFakeTimers();
    mocks.composers = [composer("", { mode: null })];
    mocks.snapshot.mockResolvedValueOnce(snapshot("plan"));
    const { renderPill, sends } = setup(withPreset());
    renderPill();
    sends.emit(sent(withPreset()));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.snapshot).toHaveBeenCalledExactlyOnceWith({ cwd: "/work" });
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(mocks.toast.show).not.toHaveBeenCalled();
  });

  it("uses the sent directory even when the pill couldn't read it", async () => {
    vi.useFakeTimers();
    mocks.composers = [composer("/review", { mode: null })];
    mocks.refresh.mockRejectedValueOnce(new Error("offline"));
    const { renderPill, renderDetails, sends } = setup(withPreset());
    renderPill();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.snapshot).not.toHaveBeenCalled();
    expect(renderPill()?.props).toMatchObject({
      label: "Preset unverified",
      title:
        "/review will use this agent's settings. Couldn't verify the agent's defaults: mode plan (agent: default (unknown)).",
    });
    const details = renderDetails();
    expect(text(details)).toContain(
      "/review · Preset unverified" +
        "Sending uses current settings. Paseo couldn't verify this agent's defaults. Apply the preset to set them explicitly.",
    );
    expect(button(details, "Apply preset")).toBeDefined();
    sends.emit(sent(withPreset(), { mode: null }));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.snapshot).toHaveBeenCalledExactlyOnceWith({ cwd: "/work" });
    expect(mocks.toast.show.mock.calls[0]?.[0]).toContain("mode plan (agent: build)");
  });

  it("re-renders when a send settles a catalog the pill couldn't read", async () => {
    vi.useFakeTimers();
    mocks.composers = [composer("/review", { mode: null })];
    mocks.refresh.mockRejectedValueOnce(new Error("offline"));
    const { renderPill, sends } = setup(withPreset());
    renderPill();
    await vi.advanceTimersByTimeAsync(0);
    expect(renderPill()?.props.title).toContain("mode plan (agent: default (unknown))");
    storeChanges = 0;
    sends.emit(sent(withPreset(), { mode: null }));
    // Well before the pill's own 5-second retry.
    await vi.advanceTimersByTimeAsync(0);
    expect(storeChanges).toBeGreaterThan(0);
    expect(mocks.refresh).toHaveBeenCalledOnce();
    expect(renderPill()?.props.title).toContain("mode plan (agent: build)");
  });

  it("shows no toast when the agent matches its preset or the warning was dismissed", async () => {
    const { renderDetails, sends } = setup(withPreset());
    mocks.composers = [composer("", { mode: "plan" })];
    sends.emit(sent(withPreset()));
    mocks.composers = [composer("/review x")];
    button(renderDetails(), "Keep current")!.props.onPress();
    sends.emit(sent(withPreset()));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.toast.show).not.toHaveBeenCalled();
  });

  it("reads a failed catalog again soon, and a loaded one only once", async () => {
    vi.useFakeTimers();
    mocks.composers = [composer("/review", { mode: null })];
    mocks.snapshot.mockRejectedValueOnce(new Error("offline"));
    const { renderPill } = setup(withPreset());
    renderPill();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(mocks.snapshot).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.snapshot).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(mocks.snapshot).toHaveBeenCalledTimes(2);
    expect(renderPill()?.props.title).toContain("mode plan (agent: build)");
  });

  it("refreshes expired defaults on a same-provider command switch but not argument edits", async () => {
    vi.useFakeTimers();
    const { renderPill } = setup(withPreset(), { ...withPreset(), name: "other" });
    for (const [prompt, reads] of [
      ["/review", 1],
      ["/review more", 1],
      ["/other more", 2],
    ] as const) {
      mocks.composers = [composer(prompt, { mode: null })];
      renderPill();
      await vi.advanceTimersByTimeAsync(31_000);
      expect(mocks.snapshot).toHaveBeenCalledTimes(reads);
    }
  });

  it("keeps the retry deadline when arguments change during backoff", async () => {
    vi.useFakeTimers();
    mocks.snapshot.mockRejectedValue(new Error("offline"));
    mocks.composers = [composer("/review", { mode: null })];
    const { renderPill } = setup(withPreset());
    renderPill();
    await vi.advanceTimersByTimeAsync(11_000);
    mocks.composers = [composer("/review more", { mode: null })];
    renderPill();
    await vi.advanceTimersByTimeAsync(3_999);
    expect(mocks.snapshot).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.snapshot).toHaveBeenCalledTimes(3);
  });

  it("backs off repeated failures up to five minutes", async () => {
    vi.useFakeTimers();
    mocks.composers = [composer("/review", { mode: null })];
    mocks.snapshot.mockRejectedValue(new Error("offline"));
    const { renderPill } = setup(withPreset());
    renderPill();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.snapshot).toHaveBeenCalledTimes(1);
    let calls = 1;
    for (const delay of [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(mocks.snapshot).toHaveBeenCalledTimes(calls);
      await vi.advanceTimersByTimeAsync(1);
      expect(mocks.snapshot).toHaveBeenCalledTimes(++calls);
    }
  });

  it("keeps a ready catalog another reader settles during backoff, and stops retrying", async () => {
    vi.useFakeTimers();
    mocks.composers = [composer("/review", { mode: null })];
    mocks.snapshot.mockRejectedValue(new Error("offline"));
    const { renderPill, catalogs } = setup(withPreset());
    renderPill();
    // Failures at 0, 5, 15 and 35 seconds; the next retry is 40 seconds away.
    await vi.advanceTimersByTimeAsync(35_000);
    expect(mocks.snapshot).toHaveBeenCalledTimes(4);
    mocks.snapshot.mockResolvedValue(snapshot("build"));
    await catalogs.load("h1", "a1", "mock", "/repo");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(mocks.snapshot).toHaveBeenCalledTimes(5);
    expect(renderPill()?.props.title).toContain("mode plan (agent: build)");
  });

  it("keeps the newest ready catalog after the shared entry expires", async () => {
    vi.useFakeTimers();
    mocks.composers = [composer("/review", { mode: null })];
    mocks.snapshot.mockImplementation(snapshotByCwd);
    const { renderPill, catalogs } = setup(withPreset());
    renderPill();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.snapshot).toHaveBeenLastCalledWith({ cwd: "/repo" });
    await catalogs.load("h1", "a1", "mock", "/work");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(mocks.snapshot).toHaveBeenCalledTimes(2);
    expect(renderPill()?.props.title).toContain("mode plan (agent: build)");
  });

  it("reads again once when the command is retyped after the cache expires", async () => {
    vi.useFakeTimers();
    mocks.composers = [composer("/review", { mode: null })];
    const { renderPill } = setup(withPreset());
    renderPill();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.snapshot).toHaveBeenCalledOnce();
    mocks.composers = [composer("", { mode: null })];
    expect(renderPill()).toBeNull();
    await vi.advanceTimersByTimeAsync(31_000);
    mocks.composers = [composer("/review", { mode: null })];
    // The expired defaults show at once while they are read again.
    expect(renderPill()?.props.title).toContain("mode plan (agent: build)");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(mocks.snapshot).toHaveBeenCalledTimes(2);
    expect(renderPill()?.props.title).toContain("mode plan (agent: build)");
  });

  it("keeps ready defaults when a later read of the same directory fails, not another's", async () => {
    vi.useFakeTimers();
    mocks.composers = [composer("/review", { mode: null })];
    const { renderPill, sends } = setup(withPreset());
    renderPill();
    await vi.advanceTimersByTimeAsync(31_000);
    mocks.snapshot.mockRejectedValue(new Error("offline"));
    sends.emit({ ...sent(withPreset(), { mode: null }), cwd: "/repo" });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.snapshot).toHaveBeenCalledTimes(2);
    expect(renderPill()?.props.title).toContain("mode plan (agent: build)");

    sends.emit(sent(withPreset(), { mode: null }));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.snapshot).toHaveBeenLastCalledWith({ cwd: "/work" });
    expect(renderPill()?.props.label).toBe("Preset unverified");
  });

  it("leaves retries to the pill while the details are open", async () => {
    vi.useFakeTimers();
    mocks.composers = [composer("/review", { mode: null })];
    mocks.snapshot.mockRejectedValue(new Error("offline"));
    const { renderPill, renderDetails } = setup(withPreset());
    renderPill();
    // Failures at 0, 5, 15 and 35 seconds; the pill's next retry is at 75 seconds.
    await vi.advanceTimersByTimeAsync(36_000);
    expect(mocks.snapshot).toHaveBeenCalledTimes(4);
    expect(text(renderDetails())).toContain("couldn't verify");
    await vi.advanceTimersByTimeAsync(38_999);
    expect(mocks.snapshot).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.snapshot).toHaveBeenCalledTimes(5);
  });

  it("records a superseded read once its replacement has expired", async () => {
    const cwdRead = pendingCwd();
    mocks.snapshot.mockRejectedValueOnce(new Error("offline"));
    mocks.composers = [composer("/review", { mode: null })];
    const { renderPill, sends, catalogs } = setup(withPreset());
    renderPill();
    sends.emit(sent(withPreset(), { mode: null }));
    await vi.advanceTimersByTimeAsync(0);
    expect(renderPill()?.props.label).toBe("Preset unverified");
    // The send's failed read expires before the pill's lookup returns.
    await vi.advanceTimersByTimeAsync(6_000);
    cwdRead.resolve({ agent: { cwd: "/repo" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(catalogs.latest("h1", "a1", "mock")?.status).toBe("ready");
    expect(renderPill()?.props.title).toContain("mode plan (agent: build)");
  });

  it("retries when the agent's cwd couldn't be read", async () => {
    vi.useFakeTimers();
    mocks.composers = [composer("/review", { mode: null })];
    mocks.refresh.mockRejectedValueOnce(new Error("offline"));
    const { renderPill } = setup(withPreset());
    renderPill();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
    expect(mocks.snapshot).toHaveBeenCalledExactlyOnceWith({ cwd: "/repo" });
  });

  it("shares one directory lookup and scoped catalog read across tracked handles and the pill", async () => {
    const cwdRead = pendingCwd();
    const idle = composer("", { mode: null });
    mocks.composers = [idle];
    const { renderPill, catalogs } = setup(withPreset());
    expect(renderPill()).toBeNull();

    const first = catalogs.loadForComposer("h1", idle as never, "mock");
    const invoked = composer("/review", { mode: null });
    mocks.composers = [invoked];
    expect(renderPill()).toBeNull();

    cwdRead.resolve({ agent: { cwd: "/repo" } });
    const loaded = await first;
    await vi.advanceTimersByTimeAsync(0);
    const reused = await catalogs.loadForComposer("h1", invoked as never, "mock");

    expect(loaded.status).toBe("ready");
    expect(reused).toBe(loaded);
    expect(renderPill()?.props.title).toContain("mode plan (agent: build)");
    expect(mocks.refresh).toHaveBeenCalledOnce();
    expect(mocks.snapshot).toHaveBeenCalledExactlyOnceWith({ cwd: "/repo" });
  });

  it.each([
    { label: "a different host", hostId: "h2", useTracked: true },
    { label: "a distinct lookalike handle", hostId: "h1", useTracked: false },
  ])("falls back to host defaults without caching on $label", async ({ hostId, useTracked }) => {
    const tracked = composer("", { mode: null });
    mocks.composers = [tracked];
    const { renderPill, catalogs } = setup(withPreset());
    expect(renderPill()).toBeNull();

    const handle = useTracked ? tracked : composer("", { mode: null });
    const catalog = await catalogs.loadForComposer(hostId, handle as never, "mock");

    expect(catalog.status).toBe("ready");
    expect(mocks.snapshot).toHaveBeenCalledExactlyOnceWith({});
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(catalogs.latest("h1", "a1", "mock")).toBeUndefined();
    expect(catalogs.latest(hostId, "a1", "mock")).toBeUndefined();
  });

  /** Mounts the pill for a sent `/review`, with a picker waiting on the same catalog lookup. */
  function setupWaitingPicker() {
    const active = composer("/review", { mode: null });
    mocks.composers = [active];
    const { renderPill, sends, catalogs } = setup(withPreset());
    renderPill();
    const waiting = catalogs.loadForComposer("h1", active as never, "mock");
    return { active, waiting, renderPill, sends, catalogs };
  }

  it.each(["fails", "returns late"])(
    "uses send.cwd for the waiting picker and pill when the old lookup %s",
    async (outcome) => {
      const cwdRead = pendingCwd();
      mocks.snapshot.mockImplementation(snapshotByCwd);
      const { active, waiting, renderPill, sends, catalogs } = setupWaitingPicker();

      sends.emit(sent(withPreset(), { mode: null }));
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.toast.show.mock.calls[0]?.[0]).toContain("mode plan (agent: build)");

      if (outcome === "fails") cwdRead.reject(new Error("offline"));
      else cwdRead.resolve({ agent: { cwd: "/stale" } });
      await vi.advanceTimersByTimeAsync(0);

      const callsAfterSettle = mocks.snapshot.mock.calls.length;
      const next = await catalogs.loadForComposer("h1", active as never, "mock");
      expect(next).toMatchObject({ status: "ready", entry: { defaultModeId: "build" } });
      expect(await waiting).toBe(next);
      expect(mocks.snapshot).toHaveBeenCalledTimes(callsAfterSettle);
      expect(renderPill()?.props.title).toContain("mode plan (agent: build)");
    },
  );

  it("keeps a ready lookup when a send replacement fails", async () => {
    const cwdRead = pendingCwd();
    mocks.snapshot.mockRejectedValueOnce(new Error("offline")).mockImplementation(snapshotByCwd);
    const { waiting, renderPill, sends, catalogs } = setupWaitingPicker();

    sends.emit(sent(withPreset(), { mode: null }));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.toast.show.mock.calls[0]?.[0]).toContain(
      "Couldn't verify the agent's defaults: mode plan (agent: default (unknown)).",
    );

    cwdRead.resolve({ agent: { cwd: "/work" } });
    await vi.advanceTimersByTimeAsync(0);

    const result = await waiting;
    expect(result).toMatchObject({ status: "ready", entry: { defaultModeId: "build" } });
    expect(catalogs.latest("h1", "a1", "mock")).toBe(result);
    expect(renderPill()?.props.title).toContain("mode plan (agent: build)");
  });

  it("waits on an in-flight send replacement when the earlier lookup fails", async () => {
    const cwdRead = pendingCwd();
    const sendSnapshot = deferred<ReturnType<typeof snapshot>>();
    mocks.snapshot.mockReturnValueOnce(sendSnapshot.promise);
    const { waiting, renderPill, sends, catalogs } = setupWaitingPicker();

    sends.emit(sent(withPreset(), { mode: null }));
    await vi.advanceTimersByTimeAsync(0);
    cwdRead.reject(new Error("offline"));
    await vi.advanceTimersByTimeAsync(0);

    sendSnapshot.resolve(snapshot("build"));
    await vi.advanceTimersByTimeAsync(0);

    const result = await waiting;
    expect(result).toMatchObject({ status: "ready", entry: { defaultModeId: "build" } });
    expect(catalogs.latest("h1", "a1", "mock")).toBe(result);
    expect(renderPill()?.props.title).toContain("mode plan (agent: build)");
  });

  it("replaces a failed catalog on send even if agentCwd resolves after an early host failure", async () => {
    const cwdRead = pendingCwd();
    // The directory lookup starts first; the catalog read is then refused.
    mocks.requireOnline
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw new Error("Paseo host is disconnected: h1");
      });
    const active = composer("/review", { mode: null });
    mocks.composers = [active];
    const { renderPill, sends, catalogs } = setup(withPreset());
    renderPill();
    await vi.advanceTimersByTimeAsync(0);

    cwdRead.resolve({ agent: { cwd: "/work" } });
    await vi.advanceTimersByTimeAsync(0);

    sends.emit(sent(withPreset(), { mode: null }));
    await vi.advanceTimersByTimeAsync(0);

    expect(mocks.snapshot).toHaveBeenCalledExactlyOnceWith({ cwd: "/work" });
    expect(mocks.toast.show.mock.calls[0]?.[0]).toContain("mode plan (agent: build)");
    expect(catalogs.latest("h1", "a1", "mock")).toMatchObject({
      status: "ready",
      entry: { defaultModeId: "build" },
    });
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
