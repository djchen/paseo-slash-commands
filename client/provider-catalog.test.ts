import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../test/deferred";
import {
  loadHostCatalog,
  loadProviderCatalog,
  onAbort,
  type ProvidersSnapshot,
} from "./provider-catalog";

const getPaseoClient = vi.hoisted(() => vi.fn());
vi.mock("@getpaseo/plugin/client", () => ({ getPaseoClient }));

type Entry = ProvidersSnapshot["entries"][number];

const ready = { provider: "mock", status: "ready", enabled: true } as Entry;
const loading = { ...ready, status: "loading" } as Entry;
const snapshotOf = (...entries: Entry[]) => ({ entries }) as ProvidersSnapshot;
const never = () => new Promise<never>(() => {});
const after = <T>(ms: number, value: T) =>
  new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

function mockProviders(snapshot: () => Promise<ProvidersSnapshot>, listModes = async () => ({})) {
  return {
    snapshot: vi.fn(snapshot),
    listModes: vi.fn(listModes),
  } as unknown as Parameters<typeof loadProviderCatalog>[0] & {
    snapshot: ReturnType<typeof vi.fn>;
    listModes: ReturnType<typeof vi.fn>;
  };
}

beforeEach(() => {
  getPaseoClient.mockReset();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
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
  it("rechecks a loading provider with the host defaults", async () => {
    const providers = mockProviders(async () => snapshotOf(ready));
    getPaseoClient.mockReturnValue({ providers });
    await expect(
      loadHostCatalog("h", "mock", { snapshot: snapshotOf(loading) }),
    ).resolves.toMatchObject({ status: "ready" });
    expect(providers.listModes).toHaveBeenCalledExactlyOnceWith("mock", {});
    expect(providers.snapshot).toHaveBeenCalledExactlyOnceWith({});
    expect(getPaseoClient).toHaveBeenCalledExactlyOnceWith("h");
  });

  it("answers from a loaded snapshot while the host is offline", async () => {
    getPaseoClient.mockImplementation(() => {
      throw new Error("Paseo host is disconnected: h");
    });
    await expect(
      loadHostCatalog("h", "mock", { snapshot: snapshotOf(ready) }),
    ).resolves.toMatchObject({ status: "ready", models: [], modes: [] });
    // A provider that was loading still needs the host.
    await expect(loadHostCatalog("h", "mock", { snapshot: snapshotOf(loading) })).resolves.toEqual({
      status: "unverifiable",
      message: "Couldn't check the mock provider on this host: the host couldn't be reached",
    });
  });
});

describe("loadProviderCatalog", () => {
  const timedOut = {
    status: "unverifiable",
    message: "Couldn't check the mock provider on this host: the check timed out",
  };
  const stopped = {
    status: "unverifiable",
    message: "Couldn't check the mock provider on this host: the read was stopped",
  };

  it("reads a loaded provider's catalog from one snapshot, whatever the others are doing", async () => {
    const models = [{ provider: "mock", id: "m1", label: "M1" }];
    const providers = mockProviders(async () =>
      snapshotOf({ ...loading, provider: "slow" }, { ...ready, models }),
    );
    await expect(loadProviderCatalog(providers, "mock", { cwd: "/repo" })).resolves.toEqual({
      status: "ready",
      models,
      modes: [],
    });
    expect(providers.snapshot).toHaveBeenCalledExactlyOnceWith({ cwd: "/repo" });
    expect(providers.listModes).not.toHaveBeenCalled();
  });

  it.each([
    { result: "is ready", entry: ready, expected: { status: "ready", models: [], modes: [] } },
    {
      result: "fails",
      entry: { ...ready, status: "error", error: "no key" } as Entry,
      expected: {
        status: "unverifiable",
        message: "Couldn't check the mock provider on this host: no key",
      },
    },
    {
      result: "isn't installed",
      entry: { ...ready, status: "unavailable" } as Entry,
      expected: {
        status: "unavailable",
        message: "The mock provider isn't installed on this host",
      },
    },
    {
      result: "is turned off",
      entry: { ...ready, status: "unavailable", enabled: false } as Entry,
      expected: { status: "unavailable", message: "The mock provider is turned off on this host" },
    },
  ])("waits for a loading provider, then reads it again when it $result", async (row) => {
    const load = deferred<object>();
    let loaded = false;
    const providers = mockProviders(
      async () => snapshotOf(loaded ? row.entry : loading),
      () => load.promise,
    );
    const result = loadProviderCatalog(providers, "mock", { cwd: "/repo" });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(providers.snapshot).toHaveBeenCalledOnce();
    expect(providers.listModes).toHaveBeenCalledTimes(2);
    expect(providers.listModes).toHaveBeenLastCalledWith("mock", { cwd: "/repo" });
    loaded = true;
    load.resolve({ error: "ignored" });
    await expect(result).resolves.toEqual(row.expected);
    expect(providers.snapshot).toHaveBeenCalledTimes(2);
    expect(providers.snapshot).toHaveBeenLastCalledWith({ cwd: "/repo" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { readyAt: 1_300, nextAsk: 2_000, calls: 2 },
    { readyAt: 3_800, nextAsk: 4_000, calls: 3 },
    { readyAt: 8_800, nextAsk: 9_000, calls: 6 },
  ])(
    "recovers when a replacement finishes at $readyAt ms and older waits hang",
    async ({ readyAt, nextAsk, calls }) => {
      let entry = loading;
      const providers = mockProviders(
        async () => snapshotOf(entry),
        () => (entry === loading ? never() : Promise.resolve({})),
      );
      const result = loadProviderCatalog(providers, "mock");
      await vi.advanceTimersByTimeAsync(readyAt);
      entry = ready;
      await vi.advanceTimersByTimeAsync(nextAsk - readyAt - 1);
      expect(providers.listModes).toHaveBeenCalledTimes(calls - 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(providers.listModes).toHaveBeenCalledTimes(calls);
      await expect(result).resolves.toMatchObject({ status: "ready" });
      expect(providers.snapshot).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("paces instant answers while the snapshots still show loading", async () => {
    const start = Date.now();
    const times: number[] = [];
    const providers = mockProviders(
      async () => snapshotOf(loading),
      async () => {
        times.push(Date.now() - start);
        return {};
      },
    );
    const result = loadProviderCatalog(providers, "mock");
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(result).resolves.toEqual(timedOut);
    expect(times).toEqual([0, 500, 1_500, 3_500, 5_500, 7_500, 9_000]);
    expect(providers.snapshot).toHaveBeenCalledTimes(8);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([249, 250, 251])(
    "keeps backing off when the wait takes 250 ms and the snapshot takes %i ms",
    async (ms) => {
      const providers = mockProviders(
        () => after(ms, snapshotOf(loading)),
        () => after(250, {}),
      );
      const result = loadProviderCatalog(providers, "mock");
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(result).resolves.toEqual(timedOut);
      expect(providers.snapshot).toHaveBeenCalledTimes(8);
    },
  );

  it.each([-1_000, 0, 1_000])(
    "stops after the nine-second retry still shows loading (clock adjustment: %i ms)",
    async (jump) => {
      const providers = mockProviders(async () => snapshotOf(loading), never);
      const result = loadProviderCatalog(providers, "mock");
      await vi.advanceTimersByTimeAsync(7_000);
      vi.setSystemTime(Date.now() + jump);
      await vi.advanceTimersByTimeAsync(1_999);
      providers.listModes.mockResolvedValueOnce({});
      await vi.advanceTimersByTimeAsync(1_001);
      await expect(result).resolves.toEqual(timedOut);
      expect(providers.listModes).toHaveBeenCalledTimes(6);
      expect(providers.snapshot).toHaveBeenCalledTimes(2);
    },
  );

  it("ignores old replies and rejections after a newer wait wins", async () => {
    const old = deferred<object>();
    const late = deferred<object>();
    const providers = mockProviders(async () => snapshotOf(loading), never);
    providers.listModes
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce({});
    const result = loadProviderCatalog(providers, "mock");
    await vi.advanceTimersByTimeAsync(4_499);
    expect(providers.listModes).toHaveBeenCalledTimes(3);
    old.resolve({});
    late.reject(new Error("abandoned"));
    await vi.advanceTimersByTimeAsync(1);
    expect(providers.listModes).toHaveBeenCalledTimes(4);
    expect(providers.snapshot).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_500);
    await expect(result).resolves.toEqual(timedOut);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits at once for a provider that was loading in a snapshot passed in", async () => {
    const providers = mockProviders(async () => snapshotOf(ready));
    await expect(
      loadProviderCatalog(providers, "mock", { snapshot: snapshotOf(loading) }),
    ).resolves.toMatchObject({ status: "ready" });
    expect(providers.listModes.mock.invocationCallOrder[0]).toBeLessThan(
      providers.snapshot.mock.invocationCallOrder[0]!,
    );
    expect(providers.snapshot).toHaveBeenCalledOnce();
  });

  it("reports a wait failure without re-reading the snapshot", async () => {
    const providers = mockProviders(
      async () => snapshotOf(loading),
      async () => {
        throw new Error("Paseo host is disconnected: h");
      },
    );
    await expect(loadProviderCatalog(providers, "mock")).resolves.toEqual({
      status: "unverifiable",
      message: "Couldn't check the mock provider on this host: the host couldn't be reached",
    });
    expect(providers.snapshot).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("handles a synchronous disconnect from a timed retry", async () => {
    const providers = mockProviders(async () => snapshotOf(loading), never);
    providers.listModes.mockReturnValueOnce(never()).mockImplementationOnce(() => {
      throw new Error("Paseo host is disconnected: h");
    });
    const result = loadProviderCatalog(providers, "mock");
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(result).resolves.toMatchObject({
      message: "Couldn't check the mock provider on this host: the host couldn't be reached",
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops after six unanswered waits without downloading more snapshots", async () => {
    const providers = mockProviders(async () => snapshotOf(loading), never);
    const result = loadProviderCatalog(providers, "mock");
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(result).resolves.toEqual(timedOut);
    expect(providers.snapshot).toHaveBeenCalledOnce();
    expect(providers.listModes).toHaveBeenCalledTimes(6);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([499, 500, 501])(
    "includes both snapshots in the deadline (final read: %i ms)",
    async (ms) => {
      const load = deferred<object>();
      const providers = mockProviders(
        () => after(ms, snapshotOf(ready)),
        () => load.promise,
      );
      providers.snapshot.mockReturnValueOnce(after(1_000, snapshotOf(loading)));
      const result = loadProviderCatalog(providers, "mock");
      await vi.advanceTimersByTimeAsync(9_500);
      load.resolve({});
      await vi.advanceTimersByTimeAsync(501);
      await expect(result).resolves.toMatchObject(ms < 500 ? { status: "ready" } : timedOut);
      expect(providers.snapshot).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["snapshot", "pause"])(
    "cancels during a %s without issuing another request",
    async (stage) => {
      const providers = mockProviders(async () => snapshotOf(loading));
      if (stage === "snapshot")
        providers.snapshot.mockReturnValueOnce(after(1_000, snapshotOf(loading)));
      const controller = new AbortController();
      const result = loadProviderCatalog(providers, "mock", {
        signal: controller.signal,
        snapshot: snapshotOf(loading),
      });
      await vi.advanceTimersByTimeAsync(100);
      controller.abort();
      await expect(result).resolves.toEqual(stopped);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(providers.listModes).toHaveBeenCalledOnce();
      expect(providers.snapshot).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("doesn't wait for a provider once a late snapshot arrives after the timeout", async () => {
    const providers = mockProviders(() => after(12_000, snapshotOf(loading)));
    const result = loadProviderCatalog(providers, "mock");
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(result).resolves.toEqual(timedOut);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(providers.listModes).not.toHaveBeenCalled();
  });

  it("stops at once when the caller stops, and sends nothing more", async () => {
    const providers = mockProviders(
      async () => snapshotOf(loading),
      () => after(1_000, {}),
    );
    const controller = new AbortController();
    const result = loadProviderCatalog(providers, "mock", { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(500);
    controller.abort();
    await expect(result).resolves.toEqual(stopped);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(providers.snapshot).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([undefined, snapshotOf(loading)])(
    "sends nothing when the caller already stopped (snapshot: %o)",
    async (snapshot) => {
      const providers = mockProviders(async () => snapshotOf(ready));
      const controller = new AbortController();
      controller.abort();
      await expect(
        loadProviderCatalog(providers, "mock", { snapshot, signal: controller.signal }),
      ).resolves.toEqual(stopped);
      expect(providers.snapshot).not.toHaveBeenCalled();
      expect(providers.listModes).not.toHaveBeenCalled();
    },
  );
});
