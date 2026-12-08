import type { PluginPaseoApi } from "@getpaseo/plugin/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getCommand, type Command, type Snapshot } from "../shared/commands";
import { createCommandStore, loadError } from "./command-store";
import { createRegistrar } from "./register";
import { cmd } from "../test/fixtures";

const snap = (...commands: Command[]): Snapshot => ({ commands, problems: [] });

function fakeClient() {
  const active = new Map<string, any>();
  const log: string[] = [];
  return {
    active,
    log,
    addSlashCommand: vi.fn((contribution: any) => {
      if (active.has(contribution.name)) throw new Error("Duplicate");
      active.set(contribution.name, contribution);
      log.push(`add ${contribution.name}`);
      return () => {
        active.delete(contribution.name);
        log.push(`remove ${contribution.name}`);
      };
    }),
  };
}

function fakeSubscribe() {
  const calls: {
    onEvent(e: Snapshot): void;
    onClosed(c: { error?: Error }): void;
    released: boolean;
    acknowledge(): void;
    reject(e: Error): void;
  }[] = [];
  const subscribe = vi.fn((_c: unknown, _i: unknown, onEvent: any, options: any) => {
    let acknowledge!: () => void;
    let reject!: (e: Error) => void;
    const ready = new Promise<void>((resolve, rejectReady) => {
      acknowledge = resolve;
      reject = rejectReady;
    });
    const call = { onEvent, onClosed: options.onClosed, released: false, acknowledge, reject };
    calls.push(call);
    return Object.assign(() => {}, {
      ready,
      release: async () => {
        call.released = true;
      },
    });
  });
  return { calls, subscribe };
}

function setupRegistrar() {
  const client = fakeClient();
  const { calls, subscribe } = fakeSubscribe();
  const store = createCommandStore({ subscribe });
  const remove = createRegistrar(client, store);
  return {
    client,
    calls,
    remove,
    store,
    publish: (...commands: Command[]) => calls[0]!.onEvent(snap(...commands)),
  };
}

function submit(
  contribution: { onSubmit(input: any): Promise<void> },
  args: string,
  rpc = vi
    .fn<
      (contract: typeof getCommand, input: { name: string }) => Promise<{ command: Command | null }>
    >()
    .mockResolvedValue({ command: null }),
  { agentId = "agent-1", send = vi.fn(async () => {}) } = {},
) {
  const ref = vi.fn(() => ({ send }));
  const promise = contribution.onSubmit({
    args,
    agent: { id: agentId },
    paseo: { agents: { ref } },
    rpc,
  });
  return { promise, send, ref, rpc };
}

describe("registrar", () => {
  afterEach(() => vi.useRealTimers());

  it("registers agent commands with the name as fallback description", () => {
    const { client, publish } = setupRegistrar();
    publish(cmd("review"), cmd("fix", "x", "Fix it"));
    expect(client.active.get("review")).toMatchObject({
      description: "review",
      argumentHint: "",
      context: "agent",
    });
    expect(client.active.get("fix").description).toBe("Fix it");
  });

  it("skips reserved names", () => {
    const { client, publish } = setupRegistrar();
    publish(cmd("clear"), cmd("q"), cmd("ok"));
    expect([...client.active.keys()]).toEqual(["ok"]);
  });

  it("sends the expanded template with steer", async () => {
    const { client, publish } = setupRegistrar();
    publish(cmd("review", "Outdated $ARGUMENTS"));
    const rpc = vi.fn().mockResolvedValue({ command: cmd("review", "Review $ARGUMENTS") });
    const { promise, send, ref } = submit(client.active.get("review"), "the diff", rpc);
    await promise;
    expect(rpc).toHaveBeenCalledExactlyOnceWith(getCommand, { name: "review" });
    expect(ref).toHaveBeenCalledWith("agent-1");
    expect(send).toHaveBeenCalledWith("Review the diff", { activeTurnBehavior: "steer" });
  });

  it("fills positional placeholders from quoted arguments", async () => {
    const { client, publish } = setupRegistrar();
    publish(cmd("p", "One $1 two $2"));
    const rpc = vi.fn().mockResolvedValue({ command: cmd("p", "One $1 two $2") });
    const { promise, send } = submit(client.active.get("p"), '"a b" c d', rpc);
    await promise;
    expect(send).toHaveBeenCalledWith("One a b two c d", { activeTurnBehavior: "steer" });
  });

  it("updates a template in place and re-adds on a description change", async () => {
    const { client, publish } = setupRegistrar();
    publish(cmd("a", "One"));
    const contribution = client.active.get("a");
    publish(cmd("a", "Two"));
    expect(client.log).toEqual(["add a"]);
    const { promise, send } = submit(
      contribution,
      "",
      vi.fn().mockResolvedValue({ command: cmd("a", "Two") }),
    );
    await promise;
    expect(send).toHaveBeenCalledWith("Two", expect.anything());
    publish(cmd("a", "Two", "New description"));
    expect(client.log).toEqual(["add a", "remove a", "add a"]);
  });

  it("removes deleted commands and refuses a stale submit", async () => {
    const { client, publish } = setupRegistrar();
    publish(cmd("a"));
    const stale = client.active.get("a");
    publish();
    expect(client.active.size).toBe(0);
    await expect(stale.onSubmit({ args: "", agent: { id: "x" }, paseo: {} })).rejects.toThrow(
      "/a was removed",
    );
  });

  it.each(["close", "scan error"] as const)(
    "blocks queued submits after a %s and uses the recovered template",
    async (failure) => {
      vi.useFakeTimers();
      const { client, calls, publish, store } = setupRegistrar();
      publish(cmd("a", "Old: $ARGUMENTS"));
      const contribution = client.active.get("a");
      if (failure === "close") {
        calls[0]!.onClosed({ error: new Error("offline") });
        await vi.advanceTimersByTimeAsync(1000);
        calls[1]!.acknowledge();
      } else {
        calls[0]!.onEvent({ ...snap(), error: "denied" });
      }

      expect(client.active.get("a")).toBe(contribution);
      const blocked = submit(contribution, "the diff");
      await expect(blocked.promise).rejects.toThrow("Slash commands are unavailable");
      expect(blocked.rpc).not.toHaveBeenCalled();
      expect(blocked.ref).not.toHaveBeenCalled();
      expect(blocked.send).not.toHaveBeenCalled();

      calls.at(-1)!.onEvent(snap(cmd("a", "New: $ARGUMENTS")));
      expect(client.log).toEqual(["add a"]);
      const recovered = submit(
        contribution,
        "the diff",
        vi.fn().mockResolvedValue({ command: cmd("a", "New: $ARGUMENTS") }),
      );
      await recovered.promise;
      expect(recovered.send).toHaveBeenCalledWith("New: the diff", { activeTurnBehavior: "steer" });
      store.dispose();
    },
  );

  it("refuses shell blocks without sending", async () => {
    const { client, publish } = setupRegistrar();
    publish(cmd("sh"));
    const rpc = vi.fn().mockResolvedValue({ command: cmd("sh", "!`ls`") });
    const { promise, send } = submit(client.active.get("sh"), "", rpc);
    await expect(promise).rejects.toThrow("shell blocks");
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses a failed disk lookup without falling back to the cached template", async () => {
    const { client, publish } = setupRegistrar();
    publish(cmd("review"));
    const rpc = vi.fn().mockRejectedValue(new Error("Daemon is offline"));
    const { promise, send } = submit(client.active.get("review"), "", rpc);
    await expect(promise).rejects.toThrow("Daemon is offline");
    expect(send).not.toHaveBeenCalled();
  });

  it("queues lookups and sends across command names on the same agent and continues after failure", async () => {
    const { client, publish } = setupRegistrar();
    publish(cmd("review"), cmd("fix"));
    let finishLookup!: (value: { command: Command }) => void;
    let failSend!: (error: Error) => void;
    const firstRpc = vi.fn(
      () =>
        new Promise<{ command: Command }>((resolve) => {
          finishLookup = resolve;
        }),
    );
    const send = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          failSend = reject;
        }),
    );
    const first = submit(client.active.get("review"), "", firstRpc, { send });
    const nextRpc = vi.fn().mockResolvedValue({ command: cmd("fix") });
    const next = submit(client.active.get("fix"), "", nextRpc);
    const other = submit(
      client.active.get("fix"),
      "",
      vi.fn().mockResolvedValue({ command: cmd("fix") }),
      {
        agentId: "agent-2",
      },
    );

    await other.promise;
    expect(other.send).toHaveBeenCalledTimes(1);
    expect(firstRpc).toHaveBeenCalledTimes(1);
    expect(nextRpc).not.toHaveBeenCalled();
    expect(next.send).not.toHaveBeenCalled();

    finishLookup({ command: cmd("review") });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(nextRpc).not.toHaveBeenCalled();
    expect(next.send).not.toHaveBeenCalled();

    const failure = new Error("Send failed");
    failSend(failure);
    await expect(first.promise).rejects.toBe(failure);
    await next.promise;
    expect(nextRpc).toHaveBeenCalledExactlyOnceWith(getCommand, { name: "fix" });
    expect(next.send).toHaveBeenCalledTimes(1);
  });

  it.each([
    { change: "scan error", message: "Slash commands are unavailable" },
    { change: "removal", message: "/review was removed" },
    { change: "disposal", message: "/review was removed" },
  ])("rechecks the registrar after $change during the disk lookup", async ({ change, message }) => {
    const { client, calls, publish, remove } = setupRegistrar();
    publish(cmd("review"));
    let finish!: (value: { command: Command }) => void;
    const pending = new Promise<{ command: Command }>((resolve) => {
      finish = resolve;
    });
    const rpc = vi.fn().mockReturnValue(pending);
    const contribution = client.active.get("review");
    const { promise, send } = submit(contribution, "", rpc);
    const queued = change === "disposal" ? submit(contribution, "") : undefined;
    await Promise.resolve();
    expect(rpc).toHaveBeenCalledTimes(1);
    if (change === "scan error") calls[0]!.onEvent({ ...snap(), error: "denied" });
    else if (change === "removal") publish();
    else remove();
    finish({ command: cmd("review", "Fresh") });
    await expect(promise).rejects.toThrow(message);
    expect(send).not.toHaveBeenCalled();
    if (queued) {
      await expect(queued.promise).rejects.toThrow(message);
      expect(queued.rpc).not.toHaveBeenCalled();
      expect(queued.send).not.toHaveBeenCalled();
    }
  });

  it("keeps going when one registration throws", () => {
    const { client, publish } = setupRegistrar();
    client.active.set("taken", {});
    publish(cmd("taken"), cmd("fine"));
    expect(client.active.has("fine")).toBe(true);
  });

  it("removes everything on dispose and ignores later snapshots", () => {
    const { client, publish, remove } = setupRegistrar();
    publish(cmd("a"));
    remove();
    publish(cmd("b"));
    expect(client.active.size).toBe(0);
  });
});

describe("command store", () => {
  afterEach(() => vi.useRealTimers());

  it("holds the latest snapshot and notifies listeners", () => {
    const { calls, subscribe } = fakeSubscribe();
    const store = createCommandStore({ subscribe });
    const listener = vi.fn();
    store.listen(listener);
    expect(store.getState()).toEqual({ status: "loading" });
    calls[0]!.onEvent(snap(cmd("a")));
    expect(store.getState()).toEqual({ status: "ready", snapshot: snap(cmd("a")) });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("distinguishes unreadable from empty and keeps the last good list through repeated failures", () => {
    const { calls, subscribe } = fakeSubscribe();
    const store = createCommandStore({ subscribe });
    const subscription = calls[0]!;
    subscription.onEvent({ ...snap(), error: "denied" });
    expect(store.getState()).toEqual({ status: "unreadable", error: "denied", lastGood: null });

    const lastGood = snap(cmd("review"));
    subscription.onEvent(lastGood);
    subscription.onEvent({ ...snap(), error: "denied" });
    subscription.onEvent({ ...snap(), error: "busy" });
    expect(store.getState()).toEqual({ status: "unreadable", error: "busy", lastGood });

    subscription.onEvent(snap());
    expect(store.getState()).toEqual({ status: "ready", snapshot: snap() });
    store.dispose();
  });

  it("retries with backoff after a close, a rejected ready, or a throw", async () => {
    vi.useFakeTimers();
    const { calls, subscribe } = fakeSubscribe();
    const store = createCommandStore({ subscribe });
    calls[0]!.onClosed({ error: new Error("gone") });
    expect(calls[0]!.released).toBe(true);
    expect(store.getState()).toEqual({ status: "error", error: "gone", lastGood: null });
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(2);
    calls[1]!.reject(new Error("refused"));
    await vi.advanceTimersByTimeAsync(1999);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(3);
    // A late event from an old subscription is ignored.
    calls[0]!.onEvent(snap(cmd("old")));
    expect(store.getState().status).toBe("error");
    calls[2]!.onEvent(snap(cmd("new")));
    expect(store.getState()).toEqual({ status: "ready", snapshot: snap(cmd("new")) });

    subscribe.mockImplementationOnce(() => {
      throw new Error("sync throw");
    });
    calls[2]!.onClosed({});
    await vi.advanceTimersByTimeAsync(1000);
    expect(store.getState()).toEqual({
      status: "error",
      error: "sync throw",
      lastGood: snap(cmd("new")),
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toHaveLength(4);
    store.dispose();
  });

  it("keeps the last good list stale after a close, an acknowledgement, and a failed scan", async () => {
    vi.useFakeTimers();
    const { calls, subscribe } = fakeSubscribe();
    const store = createCommandStore({ subscribe });
    const lastGood = snap(cmd("review"));
    calls[0]!.onEvent(lastGood);
    calls[0]!.onClosed({});
    const closed = { status: "error", error: "Command list closed", lastGood };
    expect(store.getState()).toEqual(closed);

    await vi.advanceTimersByTimeAsync(1000);
    calls[0]!.onEvent(snap(cmd("old")));
    calls[1]!.acknowledge();
    await Promise.resolve();
    expect(store.getState()).toEqual(closed);

    calls[1]!.onEvent({ ...snap(), error: "denied" });
    expect(store.getState()).toEqual({ status: "unreadable", error: "denied", lastGood });
    calls[1]!.onClosed({ error: new Error("gone") });
    expect(store.getState()).toEqual({ status: "error", error: "gone", lastGood });

    await vi.advanceTimersByTimeAsync(1000);
    calls[2]!.onEvent(snap());
    expect(store.getState()).toEqual({ status: "ready", snapshot: snap() });
    store.dispose();
  });

  it("releases a subscription that closes before returning its handle", async () => {
    vi.useFakeTimers();
    const { calls, subscribe } = fakeSubscribe();
    const implementation = subscribe.getMockImplementation()!;
    subscribe.mockImplementationOnce((contract, input, onEvent, options) => {
      const handle = implementation(contract, input, onEvent, options);
      options.onClosed({});
      return handle;
    });
    const store = createCommandStore({ subscribe });
    expect(calls[0]!.released).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(2);
    store.dispose();
  });

  it("stops retrying and ignores events after dispose", async () => {
    vi.useFakeTimers();
    const { calls, subscribe } = fakeSubscribe();
    const store = createCommandStore({ subscribe });
    calls[0]!.onClosed({ error: new Error("x") });
    store.dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(1);
  });
});

describe("loadError", () => {
  it("has no error while loading", () => {
    expect(loadError({ status: "loading" })).toBeNull();
  });

  it("reports a subscription failure and retry", () => {
    expect(loadError({ status: "error", error: "offline", lastGood: null })).toBe(
      "Couldn't load commands: offline. Retrying…",
    );
  });

  it("has no error for a clean snapshot", () => {
    expect(loadError({ status: "ready", snapshot: snap() })).toBeNull();
  });

  it("reports a folder error from a snapshot", () => {
    expect(loadError({ status: "unreadable", error: "permission denied", lastGood: null })).toBe(
      "Couldn't read the commands folder: permission denied",
    );
  });

  it("reports a folder error even with an empty message", () => {
    expect(loadError({ status: "unreadable", error: "", lastGood: null })).toBe(
      "Couldn't read the commands folder: ",
    );
  });
});

describe("errorText", async () => {
  const { errorText } = await import("./settings/names");
  it("strips the transport wrapper", () => {
    expect(
      errorText(
        new Error(
          "Request failed: /x name exists requestType=plugin.rpc.invoke.request code=handler_error",
        ),
      ),
    ).toBe("/x name exists");
    expect(errorText(new Error("plain"))).toBe("plain");
  });
});

describe("checkProviders", async () => {
  const { checkProviders } = await import("./settings/conflicts");

  it("checks only the first loaded agent per enabled provider across pages", async () => {
    const first = { agent: { id: "claude-open", provider: "claude", status: "idle" } };
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        entries: [
          { agent: { id: "claude-closed", provider: "claude", status: "closed" } },
          { agent: { id: "disabled-open", provider: "disabled", status: "idle" } },
          first,
        ],
        pageInfo: { hasMore: true, nextCursor: "page-2" },
      })
      .mockResolvedValueOnce({
        entries: [
          first,
          { agent: { id: "claude-other", provider: "claude", status: "running" } },
          {
            agent: {
              id: "codex-archived",
              provider: "codex",
              status: "idle",
              archivedAt: "2026-01-01T00:00:00Z",
            },
          },
          {
            agent: { id: "codex-open", provider: "codex", status: "running" },
            project: { projectName: "second project" },
          },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      });
    const ref = vi.fn(() => ({ commands: async () => ({ commands: [] }) }));
    const snapshot = vi.fn().mockResolvedValue({
      entries: [
        { provider: "claude", enabled: true },
        { provider: "disabled", enabled: false },
        { provider: "codex", enabled: true },
      ],
    });

    const checks = await checkProviders({
      agents: { list, ref },
      providers: { snapshot },
    } as unknown as PluginPaseoApi);

    const filter = {
      includeArchived: false,
      statuses: ["idle", "running", "error", "initializing"],
    };
    expect(list.mock.calls).toEqual([
      [{ filter, page: { limit: 200 } }],
      [{ filter, page: { limit: 200, cursor: "page-2" } }],
    ]);
    expect(ref.mock.calls).toEqual([["claude-open"], ["codex-open"]]);
    expect(checks).toEqual([
      { provider: "claude", label: "claude", status: "checked", commands: [] },
      {
        provider: "codex",
        label: "codex",
        status: "checked",
        project: "second project",
        commands: [],
      },
    ]);
  });
});

describe("provider check headlines without coverage", async () => {
  const { analyzeChecks } = await import("./settings/conflicts");
  const failed = {
    provider: "a",
    label: "A",
    commands: [],
    status: "error" as const,
    error: "boom",
  };
  const missing = { provider: "b", label: "B", commands: [], status: "not-checked" as const };

  it("reports no enabled providers even when the names list is empty", () => {
    expect(analyzeChecks([], []).headline).toEqual({
      tone: "muted",
      text: "No enabled providers.",
    });
  });

  it.each([
    { checks: [failed], text: "Couldn't check any provider." },
    { checks: [missing], text: "Nothing checked. Open an agent, then check again." },
    {
      checks: [failed, missing],
      text: "Couldn't check any provider. Open an agent, then check again.",
    },
  ])("reports when nothing was checked: $text", ({ checks, text }) => {
    expect(analyzeChecks(checks, []).headline).toEqual({ tone: "warning", text });
  });
});

describe("analyzeChecks", async () => {
  const { analyzeChecks, checkProviders } = await import("./settings/conflicts");

  it("deduplicates identical conflict warnings while keeping command and skill warnings distinct", async () => {
    const inventories: Record<string, { commands: { name: string; kind?: string }[] }> = {
      "a-1": {
        commands: [{ name: "/review" }, { name: "review" }, { name: "/review", kind: "skill" }],
      },
      "b-1": { commands: [{ name: "review" }] },
    };
    const checks = await checkProviders({
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "a", label: "Shared", enabled: true },
            { provider: "b", label: "Shared", enabled: true },
          ],
        }),
      },
      agents: {
        list: async () => ({
          entries: [
            {
              agent: { id: "a-1", provider: "a", status: "idle" },
              project: { projectName: "Alpha" },
            },
            {
              agent: { id: "b-1", provider: "b", status: "idle" },
              project: { projectName: "Alpha" },
            },
          ],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
        ref: (id: string) => ({ commands: async () => inventories[id]! }),
      },
    } as unknown as PluginPaseoApi);

    const analysis = analyzeChecks(checks, ["review"]);
    expect(analysis.warningsByName.get("review")).toEqual([
      "Hides Shared's /review command (checked in Alpha)",
      "Hides Shared's /review skill (checked in Alpha)",
    ]);
    expect(analysis.providers.map((provider) => provider.matches)).toEqual([
      ["review"],
      ["review"],
    ]);
  });
});

describe("checkedCount", async () => {
  const { checkedCount } = await import("./settings/conflicts");
  const command = { name: "review", kind: "command" as const };
  const skill = { name: "init", kind: "skill" as const };

  it.each([
    { commands: [], text: "0 commands and skills" },
    { commands: [command], text: "1 command" },
    { commands: [skill], text: "1 skill" },
    { commands: [command, command, command], text: "3 commands" },
    { commands: [skill, skill], text: "2 skills" },
    { commands: [command, skill], text: "2 commands and skills" },
  ])("formats $text", ({ commands, text }) => {
    expect(checkedCount(commands)).toBe(text);
  });
});
