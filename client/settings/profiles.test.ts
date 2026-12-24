import { afterEach, describe, expect, it, vi } from "vitest";
import { profilePresets, readAgentProfiles } from "./profiles";

describe("profilePresets", () => {
  it("maps provider, model, mode and thinking IDs, in order", () => {
    expect(
      profilePresets([
        {
          id: "p1",
          name: "  Careful   reviewer ",
          provider: "claude",
          model: "opus",
          modeId: "plan",
          thinkingOptionId: "high",
          icon: "x",
          color: "red",
          notes: "kept out",
        },
        { id: "p2", name: "Plain", provider: "codex" },
      ]),
    ).toEqual([
      {
        key: "0",
        name: "Careful reviewer",
        values: { provider: "claude", model: "opus", mode: "plan", thinking: "high" },
        summary: "claude/opus, mode plan, thinking high",
        notes: [],
      },
      { key: "1", name: "Plain", values: { provider: "codex" }, summary: "codex", notes: [] },
    ]);
  });

  it("skips profiles without a usable provider, and anything that isn't a profile", () => {
    expect(
      profilePresets([
        null,
        "claude",
        { id: "a", name: "No provider" },
        { id: "b", name: "Spaced", provider: "has space" },
        { id: "c", name: "Empty", provider: "" },
        { id: "d", name: "Number", provider: 3 },
      ]),
    ).toEqual([]);
    expect(profilePresets(undefined)).toEqual([]);
    expect(profilePresets({ provider: "claude" })).toEqual([]);
  });

  it("drops invalid IDs with a note, and thinking when there's no valid model", () => {
    const [noModel, badModel, badMode, badThinking, empty] = profilePresets([
      { id: "a", name: "A", provider: "claude", thinkingOptionId: "high" },
      { id: "b", name: "B", provider: "claude", model: "bad model", thinkingOptionId: "high" },
      { id: "c", name: "C", provider: "claude", model: "opus", modeId: "two words" },
      { id: "d", name: "D", provider: "claude", model: "opus", thinkingOptionId: "\u0007" },
      { id: "e", name: "E", provider: "claude", model: "", modeId: null },
    ]);
    expect(noModel).toMatchObject({
      values: { provider: "claude" },
      notes: ["Thinking high isn't copied: a preset needs a model to set thinking."],
    });
    expect(badModel).toMatchObject({
      values: { provider: "claude" },
      notes: [
        "Its model isn't copied: the ID isn't valid.",
        "Thinking high isn't copied, since it depends on the model.",
      ],
    });
    expect(badMode).toMatchObject({
      values: { provider: "claude", model: "opus" },
      notes: ["Its mode isn't copied: the ID isn't valid."],
    });
    expect(badThinking).toMatchObject({
      values: { provider: "claude", model: "opus" },
      notes: ["Its thinking level isn't copied: the ID isn't valid."],
    });
    // Missing or empty fields aren't invalid IDs.
    expect(empty).toMatchObject({ values: { provider: "claude" }, notes: [] });
  });

  it("keeps IDs the host may not list, for the editor to flag", () => {
    expect(profilePresets([{ id: "a", name: "A", provider: "elsewhere", model: "m" }])[0]).toEqual(
      expect.objectContaining({ values: { provider: "elsewhere", model: "m" } }),
    );
  });

  it("notes a system prompt, options and feature values that aren't copied", () => {
    const [all, one, prompt, empty] = profilePresets([
      {
        id: "a",
        name: "A",
        provider: "claude",
        systemPrompt: "Be terse",
        options: { x: 1 },
        featureValues: { y: true },
      },
      { id: "b", name: "B", provider: "claude", options: { x: 1 } },
      { id: "p", name: "P", provider: "claude", systemPrompt: "Be terse" },
      {
        id: "c",
        name: "C",
        provider: "claude",
        systemPrompt: "  ",
        options: {},
        featureValues: {},
      },
    ]);
    expect(all!.notes).toEqual(["Its system prompt, options and feature values aren't copied."]);
    expect(one!.notes).toEqual(["Its options aren't copied."]);
    expect(prompt!.notes).toEqual(["Its system prompt isn't copied."]);
    expect(empty!.notes).toEqual([]);
  });

  it("names a profile by its id, then its provider, when it has no name", () => {
    expect(
      profilePresets([
        { id: "fast", provider: "claude" },
        { name: " ", provider: "codex" },
      ]).map(({ name }) => name),
    ).toEqual(["fast", "codex"]);
  });
});

const getPaseoClient = vi.hoisted(() => vi.fn());
vi.mock("@getpaseo/plugin/client", () => ({ getPaseoClient }));

describe("readAgentProfiles", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const read = (config: unknown) => {
    getPaseoClient.mockReturnValue({ config });
    return readAgentProfiles("host");
  };

  it("reads only agentProfiles from the config", async () => {
    const get = vi.fn(async () => ({
      requestId: "1",
      config: {
        agentProfiles: [{ id: "a", name: "A", provider: "claude" }],
        providers: { claude: { env: { API_KEY: "secret" } } },
      },
    }));
    const result = await read({ get });
    expect(get).toHaveBeenCalledOnce();
    expect(result).toEqual({
      status: "ready",
      profiles: [
        { key: "0", name: "A", values: { provider: "claude" }, summary: "claude", notes: [] },
      ],
    });
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it("reads a config without profiles as none", async () => {
    const get = vi.fn(async () => ({ requestId: "1", config: {} }));
    expect(await read({ get })).toEqual({ status: "ready", profiles: [] });
  });

  it("reports a missing method, a rejection or a throw as an error without detail", async () => {
    expect(await read(undefined)).toEqual({ status: "error" });
    expect(await read({})).toEqual({ status: "error" });
    const rejected = vi.fn(async () => {
      throw new Error("API_KEY=secret");
    });
    expect(await read({ get: rejected })).toEqual({ status: "error" });
    const thrown = vi.fn(() => {
      throw new Error("sync");
    });
    expect(await read({ get: thrown })).toEqual({ status: "error" });
  });

  it("reports an offline host as an error without detail", async () => {
    getPaseoClient.mockImplementationOnce(() => {
      throw new Error("Paseo host is disconnected: host");
    });
    expect(await readAgentProfiles("host")).toEqual({ status: "error" });
  });

  it("gives up after 10 seconds", async () => {
    vi.useFakeTimers();
    const pending = read({ get: () => new Promise(() => {}) });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await pending).toEqual({ status: "error" });
  });
});
