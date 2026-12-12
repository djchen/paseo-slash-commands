import type { PluginClientContext } from "@getpaseo/plugin/client";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { getCommand, type Command, type Snapshot } from "../shared/commands";
import { createCommandStore, loadNotice, runnableCommands } from "./command-store";
import { LOOKUP_TIMEOUT_MS, createRegistrar } from "./register";
import { cmd, deferred } from "../test/fixtures";

// Paseo supplies `getPaseoClient` at runtime: it throws unless the host is online. Each `submit`
// gets its own host ID, so its `ref` and `send` stay its own.
const host = vi.hoisted(() => ({
  online: true,
  error: null as Error | null,
  refs: new Map<string, (agentId: string) => unknown>(),
  next: 0,
  getPaseoClient: null as unknown as Mock<(serverId: string) => unknown>,
}));
host.getPaseoClient = vi.fn((serverId: string) => {
  if (host.error) throw host.error;
  if (!host.online) throw new Error(`Paseo host is disconnected: ${serverId}`);
  return { agents: { ref: host.refs.get(serverId)! } };
});
vi.mock("@getpaseo/plugin/client", () => ({
  getPaseoClient: (serverId: string) => host.getPaseoClient(serverId),
}));

const snap = (...commands: Command[]): Snapshot => ({ commands, problems: [] });
const UNAVAILABLE =
  "Request failed: Plugin is not available: slash-commands requestType=plugin.rpc.subscribe.request code=handler_error";

type Contribution = Parameters<PluginClientContext["addSlashCommand"]>[0];
type AgentSubmitInput = Parameters<Extract<Contribution, { context: "agent" }>["onSubmit"]>[0];

function fakeClient() {
  const active = new Map<string, Contribution>();
  const log: string[] = [];
  return {
    active,
    log,
    addSlashCommand: vi.fn((contribution: Contribution) => {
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
  const subscribe = vi.fn<PluginClientContext["subscribe"]>((_c, _i, onEvent, options) => {
    const onClosed = options?.onClosed;
    if (!onClosed) throw new Error("the store must handle closed subscriptions");
    let acknowledge!: () => void;
    let reject!: (e: Error) => void;
    const ready = new Promise<void>((resolve, rejectReady) => {
      acknowledge = resolve;
      reject = rejectReady;
    });
    const call = {
      onEvent: onEvent as (e: Snapshot) => void,
      onClosed,
      released: false,
      acknowledge,
      reject,
    };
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
  contribution: Contribution | undefined,
  args: string,
  rpc = vi
    .fn<
      (contract: typeof getCommand, input: { name: string }) => Promise<{ command: Command | null }>
    >()
    .mockResolvedValue({ command: null }),
  {
    agentId = "agent-1",
    send = vi.fn(async () => {}),
    agent = {} as Record<string, unknown>,
    hosts = { client: vi.fn(async (_id: string): Promise<unknown> => ({})) },
    /** The agent's settings when the submit re-reads them; defaults to `agent`. */
    current = undefined as Record<string, unknown> | undefined,
  } = {},
) {
  if (contribution?.context !== "agent") throw new Error("expected a registered agent command");
  const hostId = `srv_${++host.next}`;
  const agentRef = { kind: "agent", key: `${hostId}:${agentId}`, hostId, id: agentId };
  const snapshot = { id: agentId, hostId, ref: agentRef, cwd: "/repo", ...agent };
  const refresh = vi.fn(async () => ({ agent: current ?? snapshot }));
  const ref = vi.fn(() => ({ send, refresh }));
  host.refs.set(hostId, ref);
  // Like the plugin API: an AgentRef reaches its host; a bare id reaches the default host, which
  // doesn't have this agent.
  const pluginRef = vi.fn((target: unknown) =>
    (target as { hostId?: string }).hostId === hostId ? ref() : { send, refresh: async () => null },
  );
  const input = {
    args,
    agent: snapshot,
    workspace: { hostId },
    paseo: { agents: { ref: pluginRef }, hosts },
    rpc,
  };
  const promise = contribution.onSubmit(input as unknown as AgentSubmitInput);
  return { promise, send, ref, refresh, rpc, hosts, hostId };
}

describe("registrar", () => {
  afterEach(() => {
    vi.useRealTimers();
    host.online = true;
    host.error = null;
    host.getPaseoClient.mockClear();
    host.refs.clear();
  });

  it("registers agent commands with the name as fallback description", () => {
    const { client, publish } = setupRegistrar();
    publish(cmd("review"), cmd("fix", "x", "Fix it"));
    expect(client.active.get("review")).toMatchObject({
      description: "review",
      argumentHint: "",
      context: "agent",
    });
    expect(client.active.get("fix")?.description).toBe("Fix it");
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

  it("groups quoted arguments and joins the rest into the last placeholder", async () => {
    const { client, publish } = setupRegistrar();
    publish(cmd("p", "One $1 two $2"));
    const rpc = vi.fn().mockResolvedValue({ command: cmd("p", "One $1 two $2") });
    // Quotes group and keep their inner spacing; the last placeholder takes the remaining tokens.
    const { promise, send } = submit(client.active.get("p"), '"a  b" c  d', rpc);
    await promise;
    expect(send).toHaveBeenCalledWith("One a  b two c d", { activeTurnBehavior: "steer" });
  });

  it("updates a template in place and re-adds on a description change", () => {
    const { client, publish } = setupRegistrar();
    publish(cmd("a", "One"));
    publish(cmd("a", "Two"));
    expect(client.log).toEqual(["add a"]);
    publish(cmd("a", "Two", "New description"));
    expect(client.log).toEqual(["add a", "remove a", "add a"]);
  });

  it("removes deleted commands and refuses a stale submit", async () => {
    const { client, publish } = setupRegistrar();
    publish(cmd("a"));
    const stale = client.active.get("a");
    publish();
    expect(client.active.size).toBe(0);
    const { promise, rpc, send } = submit(stale, "");
    await expect(promise).rejects.toThrow(
      "/a was removed or can't be read. See Settings → Plugins → Slash Commands.",
    );
    expect(rpc).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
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
        expect(store.getState().status).toBe("reconnecting");
        await vi.advanceTimersByTimeAsync(1000);
        calls[1]!.acknowledge();
      } else {
        calls[0]!.onEvent({ ...snap(), error: "denied" });
      }

      expect(client.active.get("a")).toBe(contribution);
      const blocked = submit(contribution, "the diff");
      await expect(blocked.promise).rejects.toThrow(
        failure === "close"
          ? "Slash commands won't run until the command list is back. Try again in a moment."
          : "Slash commands won't run because the commands folder couldn't be read. See Settings → Plugins → Slash Commands.",
      );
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
    await expect(promise).rejects.toThrow(
      "/sh has a shell block (!`cmd`), which Paseo doesn't run.",
    );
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

  const connectionError = (message: string, code: string, extra: object = {}) =>
    Object.assign(new Error(message), { name: "DaemonConnectionError", code, ...extra });
  const UNREACHABLE =
    "/review didn't run because the host couldn't be reached. Try again once it reconnects.";
  const UNCONFIRMED =
    "Couldn't confirm whether /review ran. Check the agent conversation before trying again.";
  // `unsent`: Paseo raises it before writing anything, so a send that fails with it didn't run.
  const CONNECTION_ERRORS = [
    {
      kind: "lost connection",
      error: connectionError("Transport not connected", "DAEMON_CONNECTION_LOST"),
      unsent: true,
    },
    {
      kind: "disconnected host",
      error: new Error("Paseo host is disconnected: srv_1"),
      unsent: true,
    },
    {
      kind: "timeout",
      error: connectionError("Request timed out", "DAEMON_REQUEST_TIMEOUT"),
      unsent: false,
    },
    {
      kind: "loss after submitting",
      error: connectionError("Transport not connected", "DAEMON_CONNECTION_LOST", {
        outcome: "unknown",
      }),
      unsent: false,
    },
    {
      kind: "loss while draining",
      error: connectionError("WebSocket closed while draining", "DAEMON_CONNECTION_LOST"),
      unsent: false,
    },
    {
      // A host connection switch closes the client with the request in flight.
      kind: "closed client",
      error: new Error("Daemon client closed"),
      unsent: false,
    },
  ];

  it.each(
    CONNECTION_ERRORS.flatMap(({ kind, error, unsent }) => [
      { stage: "lookup", kind, error, message: UNREACHABLE },
      { stage: "send", kind, error, message: unsent ? UNREACHABLE : UNCONFIRMED },
    ]),
  )("explains a $kind during the $stage", async ({ stage, error, message }) => {
    const { client, publish } = setupRegistrar();
    publish(cmd("review"));
    const rpc =
      stage === "lookup"
        ? vi.fn().mockRejectedValue(error)
        : vi.fn().mockResolvedValue({ command: cmd("review") });
    const send = stage === "send" ? vi.fn().mockRejectedValue(error) : vi.fn(async () => {});
    const { promise } = submit(client.active.get("review"), "", rpc, { send });
    await expect(promise).rejects.toThrow(message);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(stage === "send" ? 1 : 0);
  });

  it.each([
    { stage: "lookup", error: new Error("Transport not connected") },
    { stage: "send", error: new Error("Daemon client closed: reconnecting") },
    { stage: "lookup", error: connectionError("Bad request", "OTHER") },
    {
      stage: "send",
      error: Object.assign(new Error("Agent is archived"), { code: "DAEMON_CONNECTION_LOST" }),
    },
  ])("passes an unrelated $stage error through: $error.message", async ({ stage, error }) => {
    const { client, publish } = setupRegistrar();
    publish(cmd("review"));
    const rpc =
      stage === "lookup"
        ? vi.fn().mockRejectedValue(error)
        : vi.fn().mockResolvedValue({ command: cmd("review") });
    const send = vi.fn().mockRejectedValue(error);
    const { promise } = submit(client.active.get("review"), "", rpc, { send });
    await expect(promise).rejects.toBe(error);
  });

  it("prefers the catalog error when the lookup fails after a graceful stop", async () => {
    const { client, calls, publish, store } = setupRegistrar();
    publish(cmd("review"));
    const lookup = deferred<{ command: Command }>();
    const { promise, send } = submit(
      client.active.get("review"),
      "",
      vi.fn().mockReturnValue(lookup.promise),
    );
    await Promise.resolve();
    calls[0]!.onClosed({ error: new Error("Plugin stopped") });
    lookup.reject(connectionError("Transport not connected", "DAEMON_CONNECTION_LOST"));
    await expect(promise).rejects.toThrow(
      "Slash commands won't run until the command list is back. Try again in a moment.",
    );
    expect(send).not.toHaveBeenCalled();
    store.dispose();
  });

  describe("host outage", () => {
    const TIMED_OUT =
      "/review didn't run because the host didn't answer in time. Try again in a moment.";

    it("refuses at once while the host is offline", async () => {
      const { client, publish } = setupRegistrar();
      publish(cmd("review"));
      host.online = false;
      const { promise, rpc, send } = submit(client.active.get("review"), "");
      await expect(promise).rejects.toThrow(UNREACHABLE);
      expect(rpc).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    });

    it("doesn't queue a command sent during an outage behind a stalled one", async () => {
      const { client, publish } = setupRegistrar();
      publish(cmd("review"));
      const lookup = deferred<{ command: Command }>();
      const stalled = submit(
        client.active.get("review"),
        "",
        vi.fn().mockReturnValue(lookup.promise),
      );
      await Promise.resolve();
      host.online = false;
      const next = submit(client.active.get("review"), "");
      await expect(next.promise).rejects.toThrow(UNREACHABLE);
      expect(next.rpc).not.toHaveBeenCalled();
      // The stalled one finds the host offline when it's time to send.
      lookup.resolve({ command: cmd("review") });
      await expect(stalled.promise).rejects.toThrow(UNREACHABLE);
      expect(stalled.send).not.toHaveBeenCalled();
    });

    it("checks again when a queued command's turn comes", async () => {
      const { client, publish } = setupRegistrar();
      publish(cmd("review"));
      const sending = deferred();
      const first = submit(
        client.active.get("review"),
        "",
        vi.fn().mockResolvedValue({ command: cmd("review") }),
        { send: vi.fn(() => sending.promise) },
      );
      const queued = submit(client.active.get("review"), "");
      await vi.waitFor(() => expect(first.send).toHaveBeenCalledTimes(1));
      host.online = false;
      sending.resolve();
      await first.promise;
      await expect(queued.promise).rejects.toThrow(UNREACHABLE);
      expect(queued.rpc).not.toHaveBeenCalled();
      expect(queued.send).not.toHaveBeenCalled();
    });

    it("gives up on a stalled lookup, and a late answer doesn't send", async () => {
      vi.useFakeTimers();
      const { client, publish } = setupRegistrar();
      publish(cmd("review"));
      const lookup = deferred<{ command: Command }>();
      const { promise, send } = submit(
        client.active.get("review"),
        "",
        vi.fn().mockReturnValue(lookup.promise),
      );
      const settled = expect(promise).rejects.toThrow(TIMED_OUT);
      await vi.advanceTimersByTimeAsync(LOOKUP_TIMEOUT_MS - 1);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await settled;
      lookup.resolve({ command: cmd("review") });
      await vi.advanceTimersByTimeAsync(0);
      expect(send).not.toHaveBeenCalled();
    });

    it("explains an outage that starts during a stalled lookup", async () => {
      vi.useFakeTimers();
      const { client, publish } = setupRegistrar();
      publish(cmd("review"));
      const lookup = deferred<{ command: Command }>();
      const { promise, send } = submit(
        client.active.get("review"),
        "",
        vi.fn().mockReturnValue(lookup.promise),
      );
      const settled = expect(promise).rejects.toThrow(UNREACHABLE);
      await vi.advanceTimersByTimeAsync(0);
      host.online = false;
      await vi.advanceTimersByTimeAsync(LOOKUP_TIMEOUT_MS);
      await settled;
      expect(send).not.toHaveBeenCalled();
    });

    it("clears the lookup deadline once the lookup answers", async () => {
      vi.useFakeTimers();
      const { client, publish } = setupRegistrar();
      publish(cmd("review"));
      const { promise, send } = submit(
        client.active.get("review"),
        "",
        vi.fn().mockResolvedValue({ command: cmd("review") }),
      );
      await promise;
      expect(send).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("prefers the disposal error when the host drops during the send", async () => {
      const { client, publish, remove } = setupRegistrar();
      publish(cmd("review"));
      const sending = deferred();
      const { promise, send } = submit(
        client.active.get("review"),
        "",
        vi.fn().mockResolvedValue({ command: cmd("review") }),
        { send: vi.fn(() => sending.promise) },
      );
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      remove();
      sending.reject(new Error("Paseo host is disconnected: srv_1"));
      await expect(promise).rejects.toThrow(
        "/review didn't run because Slash Commands was reloaded or turned off. If Slash Commands is on, try again.",
      );
    });

    it("passes through a refusal that isn't an outage", async () => {
      const { client, publish } = setupRegistrar();
      publish(cmd("review"));
      const error = new Error("Unknown Paseo host: srv_x");
      host.error = error;
      const { promise, rpc } = submit(client.active.get("review"), "");
      await expect(promise).rejects.toBe(error);
      expect(rpc).not.toHaveBeenCalled();
    });
  });

  it("queues lookups and sends across command names on the same agent and continues after failure", async () => {
    const { client, publish } = setupRegistrar();
    publish(cmd("review"), cmd("fix"));
    const lookup = deferred<{ command: Command }>();
    const sending = deferred();
    const firstRpc = vi.fn(() => lookup.promise);
    const send = vi.fn(() => sending.promise);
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

    lookup.resolve({ command: cmd("review") });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(nextRpc).not.toHaveBeenCalled();
    expect(next.send).not.toHaveBeenCalled();

    const failure = new Error("Send failed");
    sending.reject(failure);
    await expect(first.promise).rejects.toBe(failure);
    await next.promise;
    expect(nextRpc).toHaveBeenCalledExactlyOnceWith(getCommand, { name: "fix" });
    expect(next.send).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      change: "scan error",
      message:
        "Slash commands won't run because the commands folder couldn't be read. See Settings → Plugins → Slash Commands.",
    },
    {
      change: "removal",
      message: "/review was removed or can't be read. See Settings → Plugins → Slash Commands.",
    },
    {
      change: "disposal",
      message:
        "/review didn't run because Slash Commands was reloaded or turned off. If Slash Commands is on, try again.",
    },
  ])("rechecks the registrar after $change during the disk lookup", async ({ change, message }) => {
    const { client, calls, publish, remove } = setupRegistrar();
    publish(cmd("review"));
    const lookup = deferred<{ command: Command }>();
    const rpc = vi.fn().mockReturnValue(lookup.promise);
    const contribution = client.active.get("review");
    const { promise, send } = submit(contribution, "", rpc);
    const queued = change === "disposal" ? submit(contribution, "") : undefined;
    await Promise.resolve();
    expect(rpc).toHaveBeenCalledTimes(1);
    if (change === "scan error") calls[0]!.onEvent({ ...snap(), error: "denied" });
    else if (change === "removal") publish();
    else remove();
    lookup.resolve({ command: cmd("review", "Fresh") });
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
    client.active.set("taken", {} as Contribution);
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

describe("typed commands with presets", () => {
  const PRESET = { provider: "mock", model: "ten-second-stream", thinking: "high" };
  const withPreset = (
    values: Record<string, string> = PRESET,
    errors: { field: "provider" | "model" | "mode" | "thinking"; message: string }[] = [],
  ): Command => ({ ...cmd("review", "Review $ARGUMENTS"), preset: { values, errors } });
  const MATCHING = {
    provider: "mock",
    model: "ten-second-stream",
    currentModeId: "load-test",
    thinkingOptionId: "high",
  };
  const catalog = (read: () => Promise<unknown>) => {
    const readSnapshot = vi.fn(read);
    return {
      client: vi.fn(async () => ({
        providers: {
          snapshot: readSnapshot,
          subscribe: vi.fn(() => () => {}),
          listModels: vi.fn(),
          listModes: vi.fn(),
        },
      })),
      readSnapshot,
    };
  };
  const MOCK_CATALOG = async () => ({
    entries: [
      {
        provider: "mock",
        enabled: true,
        status: "ready",
        defaultModeId: "load-test",
        modes: [{ id: "load-test", label: "Load" }],
        models: [
          { provider: "mock", id: "five-minute-stream", label: "5m", isDefault: true },
          {
            provider: "mock",
            id: "ten-second-stream",
            label: "10s",
            defaultThinkingOptionId: "high",
          },
        ],
      },
    ],
  });

  function setup(command: Command) {
    const registrar = setupRegistrar();
    registrar.publish(command);
    const rpc = vi.fn().mockResolvedValue({ command });
    return { ...registrar, rpc, contribution: registrar.client.active.get("review") };
  }

  it("steers when the agent already matches, reading the latest file, without the catalog", async () => {
    const { contribution, rpc } = setup(withPreset());
    const run = submit(contribution, "the diff", rpc, { agent: MATCHING });
    await run.promise;
    // Read again after the preset check, in case the file changed meanwhile.
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(rpc).toHaveBeenCalledWith(getCommand, { name: "review" });
    expect(run.hosts.client).not.toHaveBeenCalled();
    expect(run.send).toHaveBeenCalledExactlyOnceWith("Review the diff", {
      activeTurnBehavior: "steer",
    });
  });

  it("refuses a mismatch with an actionable message and sends nothing", async () => {
    const { contribution, rpc } = setup(withPreset());
    const run = submit(contribution, "x", rpc, {
      agent: { ...MATCHING, model: "five-minute-stream", thinkingOptionId: "low" },
    });
    await expect(run.promise).rejects.toThrow(
      "/review needs model ten-second-stream (this agent uses five-minute-stream), thinking high (this agent uses low). Start a new agent and pick /review, or change the agent's settings.",
    );
    expect(run.send).not.toHaveBeenCalled();
  });

  it("refuses another provider without checking the rest", async () => {
    const { contribution, rpc } = setup(withPreset());
    const run = submit(contribution, "x", rpc, { agent: { ...MATCHING, provider: "claude" } });
    await expect(run.promise).rejects.toThrow(
      "/review needs provider mock (this agent uses claude).",
    );
    expect(run.hosts.client).not.toHaveBeenCalled();
  });

  it("refuses a preset with errors", async () => {
    const { contribution, rpc } = setup(
      withPreset({ model: "x" }, [{ field: "provider", message: "paseo-provider is required" }]),
    );
    const run = submit(contribution, "x", rpc, { agent: MATCHING });
    await expect(run.promise).rejects.toThrow(
      "/review has preset errors (paseo-provider is required)",
    );
    expect(run.send).not.toHaveBeenCalled();
  });

  it("resolves null defaults from the agent's host catalog for its cwd", async () => {
    const { contribution, rpc } = setup(withPreset());
    const hosts = catalog(MOCK_CATALOG);
    const run = submit(contribution, "x", rpc, {
      agent: { ...MATCHING, model: null, thinkingOptionId: null },
      hosts,
    });
    // The default model is five-minute-stream, not the preset's.
    await expect(run.promise).rejects.toThrow(
      "model ten-second-stream (this agent uses five-minute-stream)",
    );
    expect(hosts.client).toHaveBeenCalledExactlyOnceWith(run.hostId);
    expect(hosts.readSnapshot).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cwd: "/repo" }),
    );

    const thinkingOnly = submit(contribution, "x", rpc, {
      agent: { ...MATCHING, thinkingOptionId: null },
      hosts: catalog(MOCK_CATALOG),
    });
    await thinkingOnly.promise;
    expect(thinkingOnly.send).toHaveBeenCalledOnce();
  });

  it("refuses when a default can't be resolved", async () => {
    const { contribution, rpc } = setup(withPreset());
    const run = submit(contribution, "x", rpc, {
      agent: { ...MATCHING, thinkingOptionId: null },
      hosts: catalog(() => Promise.reject(new Error("offline"))),
    });
    await expect(run.promise).rejects.toThrow(
      "/review couldn't confirm that this agent's default thinking matches its preset, so nothing was sent. Couldn't check the mock provider on this host: offline.",
    );
    expect(run.send).not.toHaveBeenCalled();
  });

  it("resolves default thinking from isDefault, and says why when no default is reported", async () => {
    const { contribution, rpc } = setup(withPreset());
    const withThinking = (high: { isDefault?: boolean }) => async () => ({
      entries: [
        {
          provider: "mock",
          enabled: true,
          status: "ready",
          modes: [],
          models: [
            {
              provider: "mock",
              id: "ten-second-stream",
              label: "10s",
              thinkingOptions: [
                { id: "low", label: "Low" },
                { id: "high", label: "High", ...high },
              ],
            },
          ],
        },
      ],
    });
    const agent = { ...MATCHING, thinkingOptionId: null };
    const marked = submit(contribution, "x", rpc, {
      agent,
      hosts: catalog(withThinking({ isDefault: true })),
    });
    await marked.promise;
    expect(marked.send).toHaveBeenCalledOnce();

    const unmarked = submit(contribution, "x", rpc, { agent, hosts: catalog(withThinking({})) });
    await expect(unmarked.promise).rejects.toThrow(
      "/review couldn't confirm that this agent's default thinking matches its preset, so nothing was sent. The provider catalog couldn't confirm the default. Set the agent's thinking to match, or start a new agent and pick /review.",
    );
    expect(unmarked.send).not.toHaveBeenCalled();
  });

  it("refuses when the file changes while the catalog loads, before the store sees it", async () => {
    const { contribution, rpc } = setup(withPreset());
    rpc.mockResolvedValueOnce({ command: withPreset() });
    rpc.mockResolvedValueOnce({ command: { ...withPreset(), revision: "r2" } });
    const run = submit(contribution, "x", rpc, {
      agent: { ...MATCHING, thinkingOptionId: null },
      hosts: catalog(MOCK_CATALOG),
    });
    await expect(run.promise).rejects.toThrow(
      "/review changed while its preset was checked, so nothing was sent.",
    );
    expect(run.send).not.toHaveBeenCalled();
  });

  it("reports a command deleted during the preset check as missing", async () => {
    const command = withPreset();
    const { contribution, rpc } = setup(command);
    rpc.mockResolvedValueOnce({ command }).mockResolvedValueOnce({ command: null });
    const run = submit(contribution, "x", rpc, { agent: MATCHING });
    await expect(run.promise).rejects.toThrow("/review was removed or can't be read.");
    expect(run.send).not.toHaveBeenCalled();
  });

  it("refuses when the agent changes mode during the final file read", async () => {
    const command = withPreset({ ...PRESET, mode: "load-test" });
    const { contribution, rpc } = setup(command);
    const finalRead = deferred<{ command: Command }>();
    rpc.mockResolvedValueOnce({ command }).mockImplementationOnce(() => finalRead.promise);
    const run = submit(contribution, "x", rpc, { agent: MATCHING });
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(2));
    run.refresh.mockResolvedValueOnce({ agent: { ...MATCHING, currentModeId: "approval-test" } });
    finalRead.resolve({ command });
    await expect(run.promise).rejects.toThrow(
      "needs mode load-test (this agent uses approval-test)",
    );
    expect(run.send).not.toHaveBeenCalled();
  });

  it("asks for a retry when the agent switches to a matching default during the file read", async () => {
    const model = "five-minute-stream";
    const command = withPreset({ provider: "mock", model });
    const { contribution, rpc } = setup(command);
    const finalRead = deferred<{ command: Command }>();
    rpc.mockResolvedValueOnce({ command }).mockImplementationOnce(() => finalRead.promise);
    const hosts = catalog(MOCK_CATALOG);
    const run = submit(contribution, "x", rpc, { agent: { ...MATCHING, model }, hosts });
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(2));
    const agent = { ...MATCHING, model: null };
    run.refresh.mockResolvedValueOnce({ agent });
    finalRead.resolve({ command });
    await expect(run.promise).rejects.toThrow(
      "/review didn't run because this agent's settings changed during the preset check. Try again.",
    );
    expect(run.send).not.toHaveBeenCalled();
    expect(hosts.client).not.toHaveBeenCalled();

    const retry = submit(contribution, "x", rpc, { agent, hosts });
    await retry.promise;
    expect(retry.send).toHaveBeenCalledOnce();
  });

  it("refuses when the watch sees a file edit during the final agent refresh", async () => {
    const command = withPreset();
    const { contribution, rpc, publish } = setup(command);
    const settings = deferred<{ agent: typeof MATCHING }>();
    const run = submit(contribution, "x", rpc, { agent: MATCHING });
    run.refresh
      .mockResolvedValueOnce({ agent: MATCHING })
      .mockImplementationOnce(() => settings.promise);
    await vi.waitFor(() => expect(run.refresh).toHaveBeenCalledTimes(2));
    publish({ ...command, revision: "r2" });
    settings.resolve({ agent: MATCHING });
    await expect(run.promise).rejects.toThrow("/review changed while its preset was checked");
    expect(run.send).not.toHaveBeenCalled();
  });

  it("sends when the store catches up to the checked file while the catalog loads", async () => {
    const { contribution, publish } = setup(withPreset());
    const saved = { ...withPreset(), template: "Saved $ARGUMENTS", revision: "r2" };
    const rpc = vi.fn().mockResolvedValue({ command: saved });
    const ready = deferred<unknown>();
    const run = submit(contribution, "x", rpc, {
      agent: { ...MATCHING, thinkingOptionId: null },
      hosts: catalog(() => ready.promise),
    });
    await vi.waitFor(() => expect(run.hosts.client).toHaveBeenCalled());
    publish(saved);
    ready.resolve(await MOCK_CATALOG());
    await run.promise;
    expect(run.send).toHaveBeenCalledExactlyOnceWith("Saved x", { activeTurnBehavior: "steer" });
  });

  it("checks a queued submit against the agent's settings when it runs", async () => {
    const { contribution, rpc } = setup(withPreset());
    const sending = deferred();
    const first = submit(contribution, "x", rpc, {
      agent: MATCHING,
      send: vi.fn(() => sending.promise),
    });
    // Captured while matching, but the agent's model changed before its turn.
    const queued = submit(contribution, "y", rpc, {
      agent: MATCHING,
      current: { ...MATCHING, model: "five-minute-stream" },
    });
    await vi.waitFor(() => expect(first.send).toHaveBeenCalled());
    expect(queued.refresh).not.toHaveBeenCalled();
    sending.resolve();
    await first.promise;
    await expect(queued.promise).rejects.toThrow("needs model ten-second-stream");
    expect(queued.send).not.toHaveBeenCalled();
  });

  it("keeps the per-agent queue going after a stuck agent read and a refusal", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { contribution, rpc } = setup(withPreset());
      const send = vi.fn(async () => {});
      const stuck = submit(contribution, "w", rpc, { agent: MATCHING, send });
      stuck.refresh.mockImplementationOnce(() => new Promise(() => {}));
      const refused = submit(contribution, "x", rpc, {
        agent: { ...MATCHING, provider: "claude" },
        send,
      });
      const next = submit(contribution, "y", rpc, { agent: MATCHING, send });
      const timedOut = expect(stuck.promise).rejects.toThrow("Paseo didn't return them in time");
      const refusal = expect(refused.promise).rejects.toThrow("needs provider mock");
      await vi.advanceTimersByTimeAsync(10_000);
      await timedOut;
      await refusal;
      await next.promise;
      expect(send).toHaveBeenCalledExactlyOnceWith("Review y", { activeTurnBehavior: "steer" });
    } finally {
      vi.useRealTimers();
    }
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

  it("reports a cold-start failure at once and retries with backoff after a close, a rejected ready, or a throw", async () => {
    vi.useFakeTimers();
    const { calls, subscribe } = fakeSubscribe();
    const store = createCommandStore({ subscribe });
    calls[0]!.onClosed({ error: new Error("gone") });
    expect(calls[0]!.released).toBe(true);
    expect(store.getState()).toEqual({ status: "error", error: "gone", lastGood: null });
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(2);
    calls[1]!.reject(new Error("refused"));
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState()).toEqual({ status: "error", error: "refused", lastGood: null });
    subscribe.mockImplementationOnce(() => {
      throw new Error("sync throw");
    });
    await vi.advanceTimersByTimeAsync(1999);
    expect(store.getState()).toEqual({ status: "error", error: "refused", lastGood: null });
    await vi.advanceTimersByTimeAsync(1);
    expect(store.getState()).toEqual({ status: "error", error: "sync throw", lastGood: null });
    await vi.advanceTimersByTimeAsync(3999);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(3);
    // A late event from an old subscription is ignored.
    calls[0]!.onEvent(snap(cmd("old")));
    expect(store.getState().status).toBe("error");
    calls[2]!.onEvent(snap(cmd("new")));
    expect(store.getState()).toEqual({ status: "ready", snapshot: snap(cmd("new")) });
    store.dispose();
  });

  it("keeps the last good list stale after a close, an acknowledgement, and a failed scan", async () => {
    vi.useFakeTimers();
    const { calls, subscribe } = fakeSubscribe();
    const store = createCommandStore({ subscribe });
    const lastGood = snap(cmd("review"));
    calls[0]!.onEvent(lastGood);
    calls[0]!.onClosed({});
    const reconnecting = { status: "reconnecting", lastGood };
    expect(store.getState()).toEqual(reconnecting);

    await vi.advanceTimersByTimeAsync(1000);
    calls[0]!.onEvent(snap(cmd("old")));
    calls[1]!.acknowledge();
    await Promise.resolve();
    expect(store.getState()).toEqual(reconnecting);

    calls[1]!.onEvent({ ...snap(), error: "denied" });
    expect(store.getState()).toEqual({ status: "unreadable", error: "denied", lastGood });
    const listener = vi.fn();
    store.listen(listener);
    calls[1]!.onClosed({ error: new Error("gone") });
    expect(store.getState()).toEqual({ status: "error", error: "gone", lastGood });
    expect(listener).toHaveBeenCalledTimes(1);

    // The unreadable scan ended the grace: no late report.
    await vi.advanceTimersByTimeAsync(6000);
    expect(listener).toHaveBeenCalledTimes(1);
    calls[2]!.onEvent(snap());
    expect(store.getState()).toEqual({ status: "ready", snapshot: snap() });
    store.dispose();
  });

  it("rides out a plugin reload quietly", async () => {
    vi.useFakeTimers();
    const { calls, subscribe } = fakeSubscribe();
    const store = createCommandStore({ subscribe });
    const lastGood = snap(cmd("review"));
    calls[0]!.onEvent(lastGood);
    const listener = vi.fn();
    store.listen(listener);

    calls[0]!.onClosed({ error: new Error("Plugin stopped: slash-commands") });
    expect(store.getState()).toEqual({ status: "reconnecting", lastGood });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(calls[0]!.released).toBe(true);

    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(2);
    calls[1]!.reject(new Error(UNAVAILABLE));
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState()).toEqual({ status: "reconnecting", lastGood });
    expect(listener).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toHaveLength(3);
    calls[2]!.onEvent(snap(cmd("new")));
    expect(store.getState()).toEqual({ status: "ready", snapshot: snap(cmd("new")) });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(store.getState().status).toBe("ready");
    expect(vi.getTimerCount()).toBe(0);
    store.dispose();
  });

  it("reports an outage that outlasts the grace with the latest failure", async () => {
    vi.useFakeTimers();
    const { calls, subscribe } = fakeSubscribe();
    const store = createCommandStore({ subscribe });
    const lastGood = snap(cmd("review"));
    calls[0]!.onEvent(lastGood);

    async function outage(first: number) {
      calls[first]!.onClosed({});
      expect(store.getState()).toEqual({ status: "reconnecting", lastGood });
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls).toHaveLength(first + 2);
      calls[first + 1]!.reject(new Error("refused"));
      await vi.advanceTimersByTimeAsync(2000);
      expect(calls).toHaveLength(first + 3);
      calls[first + 2]!.reject(new Error(UNAVAILABLE));
      await vi.advanceTimersByTimeAsync(1999);
      expect(store.getState().status).toBe("reconnecting");
      await vi.advanceTimersByTimeAsync(1);
    }

    await outage(0);
    expect(store.getState()).toEqual({
      status: "error",
      error: "Plugin is not available: slash-commands",
      lastGood,
    });
    await vi.advanceTimersByTimeAsync(1999);
    expect(calls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(4);
    calls[3]!.reject(new Error("still down"));
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState()).toEqual({ status: "error", error: "still down", lastGood });

    await vi.advanceTimersByTimeAsync(8000);
    expect(calls).toHaveLength(5);
    calls[4]!.onEvent(lastGood);
    expect(store.getState()).toEqual({ status: "ready", snapshot: lastGood });

    // A second outage gets a fresh grace.
    await outage(4);
    expect(store.getState()).toEqual({
      status: "error",
      error: "Plugin is not available: slash-commands",
      lastGood,
    });
    store.dispose();
  });

  it.each(["snapshot", "rejection"] as const)(
    "escalates at the grace while a retry hangs, then settles on its %s",
    async (outcome) => {
      vi.useFakeTimers();
      const { calls, subscribe } = fakeSubscribe();
      const store = createCommandStore({ subscribe });
      const lastGood = snap(cmd("review"));
      calls[0]!.onEvent(lastGood);
      const states: string[] = [];
      store.listen(() => states.push(store.getState().status));

      calls[0]!.onClosed({ error: new Error("Plugin stopped: slash-commands") });
      await vi.advanceTimersByTimeAsync(4999);
      expect(calls).toHaveLength(2);
      expect(store.getState()).toEqual({ status: "reconnecting", lastGood });
      await vi.advanceTimersByTimeAsync(1);
      const escalated = { status: "error", error: "Plugin stopped: slash-commands", lastGood };
      expect(store.getState()).toEqual(escalated);
      // The hung attempt starts no new retry and reports nothing more.
      await vi.advanceTimersByTimeAsync(600_000);
      expect(calls).toHaveLength(2);
      expect(store.getState()).toEqual(escalated);

      if (outcome === "snapshot") {
        calls[1]!.onEvent(lastGood);
        expect(store.getState()).toEqual({ status: "ready", snapshot: lastGood });
        expect(states).toEqual(["reconnecting", "error", "ready"]);
      } else {
        calls[1]!.reject(new Error(UNAVAILABLE));
        await vi.advanceTimersByTimeAsync(0);
        expect(store.getState()).toEqual({
          status: "error",
          error: "Plugin is not available: slash-commands",
          lastGood,
        });
        expect(states).toEqual(["reconnecting", "error", "error"]);
      }
      store.dispose();
    },
  );

  it.each(["reconnecting", "error"] as const)(
    "lets a listener dispose on %s without leaking timers",
    async (status) => {
      vi.useFakeTimers();
      const { calls, subscribe } = fakeSubscribe();
      const store = createCommandStore({ subscribe });
      calls[0]!.onEvent(snap(cmd("review")));
      store.listen(() => {
        if (store.getState().status === status) store.dispose();
      });
      calls[0]!.onClosed({});
      if (status === "error") {
        await vi.advanceTimersByTimeAsync(1000);
        calls[1]!.reject(new Error("refused"));
        await vi.advanceTimersByTimeAsync(2000);
        calls[2]!.reject(new Error("refused"));
        await vi.advanceTimersByTimeAsync(2000);
        expect(store.getState().status).toBe("error");
      }
      const attempts = calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toHaveLength(attempts);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("releases a subscription that closes before returning its handle", async () => {
    vi.useFakeTimers();
    const { calls, subscribe } = fakeSubscribe();
    const implementation = subscribe.getMockImplementation()!;
    subscribe.mockImplementationOnce((contract, input, onEvent, options) => {
      const handle = implementation(contract, input, onEvent, options);
      options?.onClosed?.({}); // implementation() already required onClosed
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

  it("ignores events and closes on an active subscription after dispose", () => {
    const { calls, subscribe } = fakeSubscribe();
    const store = createCommandStore({ subscribe });
    const listener = vi.fn();
    store.listen(listener);
    calls[0]!.onEvent(snap(cmd("a")));
    const state = store.getState();
    expect(listener).toHaveBeenCalledTimes(1);

    store.dispose();
    calls[0]!.onEvent(snap(cmd("b")));
    calls[0]!.onClosed({ error: new Error("x") });
    expect(store.getState()).toBe(state);
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("runnableCommands", () => {
  it("drops reserved and unusable names", () => {
    const names = runnableCommands({ commands: [cmd("clear"), cmd("Bad_name"), cmd("ok")] }).map(
      (command) => command.name,
    );
    expect(names).toEqual(["ok"]);
  });
});

describe("loadNotice", () => {
  it.each([{ status: "loading" } as const, { status: "ready", snapshot: snap() } as const])(
    "has no notice when $status",
    (state) => {
      expect(loadNotice(state)).toBeNull();
    },
  );

  it("is muted while reconnecting", () => {
    expect(loadNotice({ status: "reconnecting", lastGood: snap() })).toEqual({
      tone: "muted",
      text: "Reconnecting… Showing the last list; slash commands won't run until it's back.",
    });
  });

  it("warns with the last error after the grace", () => {
    expect(loadNotice({ status: "error", error: "offline", lastGood: snap() })).toEqual({
      tone: "warning",
      text: "Reconnecting… Showing the last list; slash commands won't run until it's back.",
      detail: "Last error: offline",
    });
  });

  it("warns with the last error on a cold-start failure", () => {
    expect(loadNotice({ status: "error", error: "offline", lastGood: null })).toEqual({
      tone: "warning",
      text: "Couldn't load commands. Retrying…",
      detail: "Last error: offline",
    });
  });

  it("omits an empty error detail", () => {
    expect(loadNotice({ status: "error", error: "", lastGood: null })).toEqual({
      tone: "warning",
      text: "Couldn't load commands. Retrying…",
    });
  });

  it("reports a folder error from a snapshot", () => {
    expect(
      loadNotice({ status: "unreadable", error: "permission denied", lastGood: null }),
    ).toEqual({
      tone: "danger",
      text: "Couldn't read the commands folder: permission denied.",
    });
    expect(
      loadNotice({ status: "unreadable", error: "permission denied", lastGood: snap() }),
    ).toEqual({
      tone: "danger",
      text: "Couldn't read the commands folder: permission denied. Showing the last list; slash commands won't run until the folder can be read.",
    });
  });

  it("reports a folder error even with an empty message", () => {
    expect(loadNotice({ status: "unreadable", error: "", lastGood: null })).toEqual({
      tone: "danger",
      text: "Couldn't read the commands folder: unknown error.",
    });
  });
});
