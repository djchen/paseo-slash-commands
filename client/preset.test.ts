import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginComposer } from "@getpaseo/plugin/client";
import { applyPreset, ownershipLost } from "./preset";
import type { Providers } from "./provider-catalog";

vi.mock("@getpaseo/plugin/client", () => ({}));

function mockProviders(listModes: () => Promise<object>) {
  return {
    snapshot: vi.fn(async () => ({
      entries: [{ provider: "mock", status: "ready", enabled: true }],
    })),
    listModes,
  } as unknown as Providers;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
});
afterEach(() => {
  vi.useRealTimers();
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

  it("stops waiting for the catalog once the draft or agent is no longer owned", async () => {
    const wait = Promise.withResolvers<object>();
    const providers = mockProviders(() => wait.promise);
    let gone = false;
    const setProvider = vi.fn();
    const owned = () => {
      if (gone) throw ownershipLost("the agent's tab closed");
      return { ...composer, setProvider } as unknown as PluginComposer;
    };
    const failed = vi.fn();
    void applyPreset("review", { provider: "mock" }, providers, owned, start).catch(failed);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(failed).not.toHaveBeenCalled();
    gone = true;
    await vi.advanceTimersByTimeAsync(100);
    expect(failed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "the agent's tab closed" }),
    );
    // The late answer changes nothing.
    gone = false;
    wait.resolve({});
    await vi.advanceTimersByTimeAsync(0);
    expect(setProvider).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no ownership check running once the catalog loads", async () => {
    const providers = mockProviders(async () => ({}));
    const owned = vi.fn(() => composer);
    const preset = { provider: "mock", mode: "plan" };
    await expect(
      applyPreset("review", preset, providers, owned, start, undefined, "/repo"),
    ).rejects.toThrow("/review wasn't applied: mock on this host has no mode plan.");
    expect(providers.snapshot).toHaveBeenCalledExactlyOnceWith({ cwd: "/repo" });
    expect(vi.getTimerCount()).toBe(0);
  });
});
