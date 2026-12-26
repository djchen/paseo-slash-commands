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
    const providers = mockProviders(async () => snapshotOf(ready));
    getPaseoClient.mockReturnValue({ providers });
    await expect(loadHostCatalog("h", "mock")).resolves.toMatchObject({ status: "ready" });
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
    await expect(
      loadHostCatalog("h", "mock", { snapshot: snapshotOf(loading) }),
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
    const providers = mockProviders(async () => {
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
  const timedOut = {
    status: "unverifiable",
    message: "Couldn't check the mock provider on this host: it didn't respond in time",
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
    let loaded = false;
    const providers = mockProviders(
      async () => snapshotOf(loaded ? row.entry : loading),
      async () => {
        await after(3_000, null);
        loaded = true;
        return { error: "ignored" };
      },
    );
    const result = loadProviderCatalog(providers, "mock", { cwd: "/repo" });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(providers.snapshot).toHaveBeenCalledOnce();
    expect(providers.listModes).toHaveBeenCalledExactlyOnceWith("mock", { cwd: "/repo" });
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual(row.expected);
    expect(providers.snapshot).toHaveBeenCalledTimes(2);
    expect(providers.snapshot).toHaveBeenLastCalledWith({ cwd: "/repo" });
    expect(providers.listModes).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([2, 3])("waits through %i overlapping provider refreshes", async (refreshes) => {
    let reads = 0;
    const providers = mockProviders(async () => snapshotOf(reads++ < refreshes ? loading : ready));
    await expect(loadProviderCatalog(providers, "mock")).resolves.toMatchObject({
      status: "ready",
    });
    expect(providers.listModes).toHaveBeenCalledTimes(refreshes);
  });

  it("stops after three waits even if a fourth would succeed", async () => {
    let reads = 0;
    const providers = mockProviders(async () => snapshotOf(reads++ < 4 ? loading : ready));
    await expect(loadProviderCatalog(providers, "mock")).resolves.toEqual({
      status: "unverifiable",
      message: "Couldn't check the mock provider on this host: it is loading",
    });
    expect(providers.listModes).toHaveBeenCalledTimes(3);
    expect(providers.snapshot).toHaveBeenCalledTimes(4);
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

  it("shares the timeout across waits and sends nothing once the provider answers late", async () => {
    const providers = mockProviders(
      async () => snapshotOf(loading),
      () => after(6_000, {}),
    );
    const result = loadProviderCatalog(providers, "mock");
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(result).resolves.toEqual(timedOut);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(providers.snapshot).toHaveBeenCalledTimes(2);
    expect(providers.listModes).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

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
    const providers = mockProviders(async () => snapshotOf(loading), never);
    let gone = false;
    const owned = () => {
      if (gone) throw ownershipLost("the agent's tab closed");
      return composer;
    };
    const result = applyPreset("review", { provider: "mock" }, providers, owned, start);
    void result.catch(() => {});
    await vi.advanceTimersByTimeAsync(750);
    gone = true;
    await vi.advanceTimersByTimeAsync(500);
    await expect(result).rejects.toThrow("the agent's tab closed");
    expect(providers.snapshot).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { reason: "the owner's reason", gone: true, message: "the picker was closed" },
    { reason: "a fallback while still owned", gone: false, message: "the request was stopped" },
  ])("stops reading the catalog at once when aborted, with $reason", async ({ gone, message }) => {
    const providers = mockProviders(async () => snapshotOf(loading), never);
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
    expect(detach).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no ownership check running once the catalog loads", async () => {
    const providers = mockProviders(async () => snapshotOf(ready));
    const owned = vi.fn(() => composer);
    await applyPreset("review", { provider: "mock" }, providers, owned, start).catch(() => {});
    expect(vi.getTimerCount()).toBe(0);
  });
});
