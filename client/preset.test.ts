import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginComposer } from "@getpaseo/plugin/client";
import {
  applyPreset,
  loadProviderCatalog,
  onAbort,
  openHostClient,
  ownershipLost,
  type ProvidersSnapshot,
} from "./preset";
import { deferred } from "../test/deferred";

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

describe("openHostClient", () => {
  type Paseo = Parameters<typeof openHostClient>[0];
  type Client = Awaited<ReturnType<typeof openHostClient>>;
  function mockHost() {
    const request = deferred<Client>();
    const client = vi.fn(() => request.promise);
    const dispose = vi.fn();
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, "addEventListener");
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    return {
      ...request,
      client,
      dispose,
      controller,
      paseo: { hosts: { client } } as unknown as Paseo,
      api: { dispose } as unknown as Client,
      /** Neither the timer nor the abort listener outlives the wait. */
      expectCleanedUp: () => {
        expect(vi.getTimerCount()).toBe(0);
        expect(add).toHaveBeenCalledTimes(1);
        expect(remove).toHaveBeenCalledExactlyOnceWith("abort", add.mock.calls[0]![1]);
      },
    };
  }

  it("doesn't ask for a client once stopped", async () => {
    const host = mockHost();
    host.controller.abort();
    await expect(openHostClient(host.paseo, "h", host.controller.signal)).rejects.toThrow(
      "the request was stopped",
    );
    expect(host.client).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["connects", "fails", "never answers"])(
    "rejects at once when stopped, and the request then %s",
    async (late) => {
      const host = mockHost();
      const result = openHostClient(host.paseo, "h", host.controller.signal);
      host.controller.abort();
      await expect(result).rejects.toThrow("the request was stopped");
      host.expectCleanedUp();
      if (late === "connects") host.resolve(host.api);
      if (late === "fails") host.reject(new Error("offline"));
      await vi.advanceTimersByTimeAsync(0);
      expect(host.dispose).toHaveBeenCalledTimes(late === "connects" ? 1 : 0);
    },
  );

  it("times out a request that never answers, then disposes a late client", async () => {
    const host = mockHost();
    const result = openHostClient(host.paseo, "h", host.controller.signal);
    const rejected = expect(result).rejects.toThrow("the host didn't respond in time");
    await vi.advanceTimersByTimeAsync(15_000);
    await rejected;
    host.expectCleanedUp();
    host.resolve(host.api);
    await vi.advanceTimersByTimeAsync(0);
    expect(host.dispose).toHaveBeenCalledTimes(1);
  });

  it("hands over a client that connects, and leaves it alone if stopped later", async () => {
    const host = mockHost();
    const result = openHostClient(host.paseo, "h", host.controller.signal);
    host.resolve(host.api);
    await expect(result).resolves.toBe(host.api);
    host.expectCleanedUp();
    host.controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(host.dispose).not.toHaveBeenCalled();
  });

  it("passes on the host's own error", async () => {
    const host = mockHost();
    const result = openHostClient(host.paseo, "h", host.controller.signal);
    host.reject(new Error("offline"));
    await expect(result).rejects.toThrow("offline");
    host.expectCleanedUp();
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

  it("still waits for a loading provider to finish", async () => {
    let calls = 0;
    const { providers, unsubscribe } = mockProviders(async () =>
      snapshotOf(calls++ < 2 ? loading : ready),
    );
    const result = loadProviderCatalog(providers, "mock");
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toMatchObject({ status: "ready", models: [], modes: [] });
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
