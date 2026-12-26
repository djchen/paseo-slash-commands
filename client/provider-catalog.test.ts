import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkProvider, type Providers, type ProvidersSnapshot } from "./provider-catalog";

type Entry = ProvidersSnapshot["entries"][number];

const ready = { provider: "mock", label: "Mock", status: "ready", enabled: true } as Entry;
const never = () => new Promise<never>(() => {});
const unverifiable = (detail: string) => ({
  status: "unverifiable",
  message: `Couldn't check the mock provider on this host: ${detail}`,
});
const loading = {
  status: "unverifiable",
  message: "Paseo is still loading Mock on this host",
  loading: true,
};

function mockProviders(entry: Partial<Entry>) {
  const mocks = {
    snapshot: vi.fn(async (_options?: object) => ({ entries: [{ ...ready, ...entry }] })),
    listModes: vi.fn(async (_provider: string, _options?: object): Promise<object> => ({})),
  };
  return { ...mocks, providers: mocks as unknown as Providers };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("checkProvider", () => {
  it("lets the provider load before reading the list, once", async () => {
    const { providers, snapshot, listModes } = mockProviders({});
    const wait = Promise.withResolvers<object>();
    listModes.mockReturnValueOnce(wait.promise);
    const result = checkProvider(providers, "mock", { cwd: "/repo" });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(listModes).toHaveBeenCalledExactlyOnceWith("mock", { cwd: "/repo" });
    expect(snapshot).not.toHaveBeenCalled();
    wait.resolve({ error: "ignored" });
    await expect(result).resolves.toEqual({ status: "ready", models: [], modes: [] });
    expect(snapshot).toHaveBeenCalledExactlyOnceWith({ cwd: "/repo" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("says a provider that needs longer is loading", async () => {
    const { providers, snapshot, listModes } = mockProviders({ status: "loading" });
    listModes.mockImplementation(never);
    const result = checkProvider(providers, "mock");
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(result).resolves.toEqual(loading);
    expect(snapshot).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each<{ state: string; entry: Partial<Entry>; expected: object }>([
    {
      state: "failed",
      entry: { status: "error", error: "no key" },
      expected: unverifiable("no key"),
    },
    {
      state: "isn't installed",
      entry: { status: "unavailable" },
      expected: {
        status: "unavailable",
        message: "The mock provider isn't installed on this host",
      },
    },
    {
      state: "is turned off",
      entry: { status: "unavailable", enabled: false },
      expected: { status: "unavailable", message: "The mock provider is turned off on this host" },
    },
    {
      state: "is removed",
      entry: { provider: "other" },
      expected: { status: "unavailable", message: "The mock provider isn't on this host" },
    },
  ])("says why when the provider $state", async ({ entry, expected }) => {
    await expect(checkProvider(mockProviders(entry).providers, "mock")).resolves.toEqual(expected);
  });

  it("goes by the list when the wait fails", async () => {
    const { providers, listModes } = mockProviders({});
    listModes.mockRejectedValueOnce(new Error("Daemon client closed"));
    await expect(checkProvider(providers, "mock")).resolves.toMatchObject({ status: "ready" });
  });

  it("says the host can't be reached, without its ID, even when the read throws at once", async () => {
    const { providers, snapshot } = mockProviders({});
    snapshot.mockImplementation(() => {
      throw new Error("Paseo host is disconnected: host-id");
    });
    await expect(checkProvider(providers, "mock")).resolves.toEqual(
      unverifiable("the host couldn't be reached"),
    );
  });

  it("gives up on a list that never arrives", async () => {
    const { providers, snapshot } = mockProviders({});
    snapshot.mockImplementation(never);
    const result = checkProvider(providers, "mock");
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(result).resolves.toEqual(
      unverifiable("the host's providers didn't respond in time"),
    );
    expect(vi.getTimerCount()).toBe(0);
  });
});
