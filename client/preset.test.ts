import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginComposer } from "@getpaseo/plugin/client";
import { applyPreset, ownershipLost } from "./preset";
import type { Providers } from "./provider-catalog";

vi.mock("@getpaseo/plugin/client", () => ({}));

function mockProviders(status: "loading" | "ready") {
  return {
    snapshot: vi.fn(async () => ({ entries: [{ provider: "mock", status, enabled: true }] })),
    listModes: () => new Promise(() => {}),
  } as unknown as Providers;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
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

  it("stops reading the catalog once the draft or agent is no longer owned", async () => {
    const providers = mockProviders("loading");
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
    const providers = mockProviders("loading");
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
    const providers = mockProviders("ready");
    const owned = vi.fn(() => composer);
    await applyPreset("review", { provider: "mock" }, providers, owned, start).catch(() => {});
    expect(vi.getTimerCount()).toBe(0);
  });
});
