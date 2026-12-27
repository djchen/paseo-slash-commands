import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginComposer } from "@getpaseo/plugin/client";
import {
  applyPreset,
  loadHostCatalog,
  loadProviderCatalog,
  onAbort,
  ownershipLost,
  type ProvidersSnapshot,
} from "./preset";

const getPaseoClient = vi.hoisted(() => vi.fn());
vi.mock("@getpaseo/plugin/client", () => ({ getPaseoClient }));

type Entry = ProvidersSnapshot["entries"][number];

const ready = { provider: "mock", status: "ready", enabled: true } as Entry;
const loading = { ...ready, status: "loading" } as Entry;
const snapshotOf = (entry: Entry) => ({ entries: [entry] }) as ProvidersSnapshot;
const never = () => new Promise<never>(() => {});
const after = <T>(ms: number, value: T) =>
  new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

function mockProviders(snapshot: () => Promise<ProvidersSnapshot>) {
  const unsubscribe = vi.fn();
  return {
    unsubscribe,
    providers: {
      snapshot: vi.fn(snapshot),
      subscribe: vi.fn(() => unsubscribe),
      listModels: vi.fn(async () => ({ models: [] })),
      listModes: vi.fn(async () => ({ modes: [] })),
    } as unknown as Parameters<typeof loadProviderCatalog>[0] & {
      snapshot: ReturnType<typeof vi.fn>;
      listModels: ReturnType<typeof vi.fn>;
      listModes: ReturnType<typeof vi.fn>;
    },
  };
}

beforeEach(() => {
  getPaseoClient.mockReset();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("onAbort", () => {
  it("runs listeners once, at once when already aborted, and not after detaching", () => {
    const controller = new AbortController();
    const kept = vi.fn();
    const removed = vi.fn();
    onAbort(controller.signal, kept);
    onAbort(controller.signal, removed)();
    expect(controller.signal.aborted).toBe(false);
    controller.abort();
    controller.abort();
    expect(controller.signal.aborted).toBe(true);
    expect(kept).toHaveBeenCalledTimes(1);
    expect(removed).not.toHaveBeenCalled();
    const late = vi.fn();
    onAbort(controller.signal, late);
    expect(late).toHaveBeenCalledTimes(1);
  });
});

describe("loadHostCatalog", () => {
  it("reads the borrowed client's providers, for the host defaults", async () => {
    const { providers } = mockProviders(async () => snapshotOf(ready));
    getPaseoClient.mockReturnValue({ providers });
    await expect(loadHostCatalog("h", "mock")).resolves.toMatchObject({ status: "ready" });
    expect(providers.snapshot).toHaveBeenCalledExactlyOnceWith({});
    expect(getPaseoClient).toHaveBeenCalledExactlyOnceWith("h");
  });

  it("answers from a loaded snapshot while the host is offline", async () => {
    getPaseoClient.mockImplementation(() => {
      throw new Error("Paseo host is disconnected: h");
    });
    const listed = { ...ready, models: [], modes: [] } as Entry;
    await expect(
      loadHostCatalog("h", "mock", { snapshot: snapshotOf(listed) }),
    ).resolves.toMatchObject({ status: "ready", models: [], modes: [] });
    // These still need the host: a provider that was loading, and one without its models.
    for (const entry of [loading, ready])
      await expect(
        loadHostCatalog("h", "mock", { snapshot: snapshotOf(entry) }),
      ).resolves.toMatchObject({ status: "unverifiable" });
  });

  it("is unverifiable at once when the host is offline", async () => {
    getPaseoClient.mockImplementation(() => {
      throw new Error("Paseo host is disconnected: h");
    });
    await expect(loadHostCatalog("h", "mock")).resolves.toEqual({
      status: "unverifiable",
      message: "Couldn't check the mock provider on this host: the host couldn't be reached",
    });
  });

  it("leaves out the host's ID when it drops mid-read", async () => {
    const { providers } = mockProviders(async () => {
      throw new Error("Paseo host is disconnected: h");
    });
    getPaseoClient.mockReturnValue({ providers });
    await expect(loadHostCatalog("h", "mock")).resolves.toEqual({
      status: "unverifiable",
      message: "Couldn't check the mock provider on this host: the host couldn't be reached",
    });
  });
});

describe("loadProviderCatalog", () => {
  it("stops polling a loading provider at the timeout and unsubscribes once", async () => {
    // Slow snapshots keep the poll count under its cap, so only the timeout ends the read.
    const { providers, unsubscribe } = mockProviders(() => after(1_000, snapshotOf(loading)));
    const result = loadProviderCatalog(providers, "mock");
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(result).resolves.toEqual({
      status: "unverifiable",
      message: "Couldn't check the mock provider on this host: it didn't respond in time",
    });
    const calls = providers.snapshot.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(providers.snapshot).toHaveBeenCalledTimes(calls);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("doesn't list models or modes once a late snapshot arrives after the timeout", async () => {
    const { providers } = mockProviders(() => after(12_000, snapshotOf(ready)));
    const result = loadProviderCatalog(providers, "mock");
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(result).resolves.toMatchObject({ status: "unverifiable" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(providers.listModels).not.toHaveBeenCalled();
    expect(providers.listModes).not.toHaveBeenCalled();
  });

  it("doesn't list modes when the read stops while models are listed", async () => {
    const { providers } = mockProviders(async () => snapshotOf(ready));
    providers.listModels.mockImplementation(() => after(12_000, { models: [] }));
    const result = loadProviderCatalog(providers, "mock");
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(result).resolves.toMatchObject({ status: "unverifiable" });
    expect(providers.listModels).toHaveBeenCalledTimes(1);
    expect(providers.listModes).not.toHaveBeenCalled();
  });

  it("unsubscribes once stopped even while a snapshot hangs", async () => {
    let calls = 0;
    const { providers, unsubscribe } = mockProviders(() =>
      calls++ === 0 ? Promise.resolve(snapshotOf(loading)) : never(),
    );
    const result = loadProviderCatalog(providers, "mock");
    await vi.advanceTimersByTimeAsync(500);
    expect(providers.snapshot).toHaveBeenCalledTimes(2);
    expect(unsubscribe).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(9_500);
    await expect(result).resolves.toMatchObject({ status: "unverifiable" });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("stops polling at once when the caller stops", async () => {
    const { providers, unsubscribe } = mockProviders(async () => snapshotOf(loading));
    const controller = new AbortController();
    const result = loadProviderCatalog(providers, "mock", { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(750);
    expect(providers.snapshot).toHaveBeenCalledTimes(2);
    controller.abort();
    await expect(result).resolves.toEqual({
      status: "unverifiable",
      message: "Couldn't check the mock provider on this host: the read was stopped",
    });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(providers.snapshot).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("doesn't read at all when the caller already stopped", async () => {
    const { providers } = mockProviders(async () => snapshotOf(ready));
    const controller = new AbortController();
    controller.abort();
    await expect(
      loadProviderCatalog(providers, "mock", { signal: controller.signal }),
    ).resolves.toMatchObject({
      status: "unverifiable",
    });
    expect(providers.snapshot).not.toHaveBeenCalled();
  });

  it("doesn't list models or modes when stopped right after a ready snapshot is passed in", async () => {
    const { providers } = mockProviders(async () => snapshotOf(ready));
    const controller = new AbortController();
    const result = loadProviderCatalog(providers, "mock", {
      snapshot: snapshotOf(ready),
      signal: controller.signal,
    });
    controller.abort();
    await expect(result).resolves.toMatchObject({ status: "unverifiable" });
    await vi.advanceTimersByTimeAsync(0);
    expect(providers.snapshot).not.toHaveBeenCalled();
    expect(providers.listModels).not.toHaveBeenCalled();
    expect(providers.listModes).not.toHaveBeenCalled();
  });

  it("reports a provider that keeps sending updates while loading before the timeout", async () => {
    const { providers, unsubscribe } = mockProviders(async () =>
      snapshotOf({ ...loading, error: "still starting" } as Entry),
    );
    const result = loadProviderCatalog(providers, "mock");
    await vi.advanceTimersByTimeAsync(0);
    const update = (providers.subscribe as ReturnType<typeof vi.fn>).mock
      .calls[0]![0] as () => void;
    setTimeout(function tick() {
      update();
      setTimeout(tick, 100);
    }, 100);
    let settled = false;
    void result.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(9_500);
    expect(settled).toBe(true);
    await expect(result).resolves.toEqual({
      status: "unverifiable",
      message: "Couldn't check the mock provider on this host: still starting",
    });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    vi.clearAllTimers();
  });

  it("checks once more before the timeout even when the first read was slow", async () => {
    let calls = 0;
    let entry = loading;
    // Just after a poll, and no update says so: the next poll would be too late.
    setTimeout(() => (entry = ready), 8_960);
    const { providers } = mockProviders(async () => {
      await after(calls++ === 0 ? 1_750 : 100, undefined);
      return snapshotOf(entry);
    });
    const result = loadProviderCatalog(providers, "mock");
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(result).resolves.toMatchObject({ status: "ready" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("checks again when the deadline passes during a read", async () => {
    let entry = loading;
    // Each reply has the host's state from when it was asked.
    const { providers, unsubscribe } = mockProviders(() => after(530, snapshotOf(entry)));
    const subscribed = providers.subscribe as ReturnType<typeof vi.fn>;
    // Ready during the read that starts before nine seconds and ends after them.
    setTimeout(() => {
      entry = ready;
      (subscribed.mock.calls[0]![0] as () => void)();
    }, 8_850);
    const result = loadProviderCatalog(providers, "mock");
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(result).resolves.toMatchObject({ status: "ready" });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("re-reads a loading provider soon, then less often, until it finishes", async () => {
    let calls = 0;
    const { providers, unsubscribe } = mockProviders(async () =>
      snapshotOf(calls++ < 2 ? loading : ready),
    );
    const result = loadProviderCatalog(providers, "mock");
    await vi.advanceTimersByTimeAsync(500);
    expect(providers.snapshot).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(999);
    expect(providers.snapshot).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toMatchObject({ status: "ready", models: [], modes: [] });
    expect(providers.snapshot).toHaveBeenCalledTimes(3);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("applyPreset", () => {
  const start = {
    provider: "other",
    model: null,
    mode: null,
    thinking: null,
    options: {},
    metadata: {},
  } as PluginComposer["agent"];
  const composer = { agent: start } as unknown as PluginComposer;

  it("stops reading the catalog once the draft or agent is no longer owned", async () => {
    const { providers, unsubscribe } = mockProviders(async () => snapshotOf(loading));
    let gone = false;
    const owned = () => {
      if (gone) throw ownershipLost("the agent's tab closed");
      return composer;
    };
    const result = applyPreset("review", { provider: "mock" }, providers, owned, start);
    void result.catch(() => {});
    await vi.advanceTimersByTimeAsync(750);
    const calls = providers.snapshot.mock.calls.length;
    gone = true;
    await vi.advanceTimersByTimeAsync(500);
    await expect(result).rejects.toThrow("the agent's tab closed");
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(providers.snapshot.mock.calls.length).toBeLessThanOrEqual(calls + 1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { reason: "the owner's reason", gone: true, message: "the picker was closed" },
    { reason: "a fallback while still owned", gone: false, message: "the request was stopped" },
  ])("stops reading the catalog at once when aborted, with $reason", async ({ gone, message }) => {
    const { providers, unsubscribe } = mockProviders(async () => snapshotOf(loading));
    const stop = new AbortController();
    const detach = vi.spyOn(stop.signal, "removeEventListener");
    const owned = () => {
      if (gone && stop.signal.aborted) throw ownershipLost("the picker was closed");
      return composer;
    };
    const result = applyPreset(
      "review",
      { provider: "mock" },
      providers,
      owned,
      start,
      undefined,
      undefined,
      stop.signal,
    );
    const settled = expect(result).rejects.toThrow(message);
    await vi.advanceTimersByTimeAsync(0);
    stop.abort();
    await settled;
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(detach).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no ownership check running once the catalog loads", async () => {
    const { providers } = mockProviders(async () => snapshotOf(ready));
    const owned = vi.fn(() => composer);
    await applyPreset("review", { provider: "mock" }, providers, owned, start).catch(() => {});
    expect(vi.getTimerCount()).toBe(0);
  });
});
