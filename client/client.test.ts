import type { PluginClientContext } from "@getpaseo/plugin/client";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { displayDescription, getCommand, type Command, type Snapshot } from "../shared/commands";
import { effectiveArgumentHint } from "../shared/template";
import { createCommandStore, loadNotice, runnableCommands } from "./command-store";
import { LOOKUP_TIMEOUT_MS, createRegistrar } from "./register";
import { cmd, deferred } from "../test/fixtures";

vi.mock("../shared/commands", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../shared/commands")>();
  return { ...actual, displayDescription: vi.fn(actual.displayDescription) };
});
vi.mock("../shared/template", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../shared/template")>();
  return { ...actual, effectiveArgumentHint: vi.fn(actual.effectiveArgumentHint) };
});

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

/** A store subscribed through fakeSubscribe. */
function fakeStore() {
  const fake = fakeSubscribe();
  return { ...fake, store: createCommandStore({ subscribe: fake.subscribe }) };
}

function setupRegistrar() {
  const client = fakeClient();
  const { calls, store } = fakeStore();
  const remove = createRegistrar(client, store);
  return {
    client,
    calls,
    remove,
    store,
    publish: (...commands: Command[]) => calls[0]!.onEvent(snap(...commands)),
  };
}

/** Submits `/review` with a lookup that stays pending until `lookup` settles. */
function submitStalled(contribution: Contribution | undefined) {
  const lookup = deferred<{ command: Command }>();
  return { lookup, ...submit(contribution, "", vi.fn().mockReturnValue(lookup.promise)) };
}

/** setupRegistrar with `/review` published. */
function setupReview() {
  const setup = setupRegistrar();
  setup.publish(cmd("review"));
  return setup;
}

function submit(
  contribution: Contribution | undefined,
  args: string,
  rpc = vi
    .fn<
      (contract: typeof getCommand, input: { name: string }) => Promise<{ command: Command | null }>
    >()
    .mockResolvedValue({ command: null }),
  { agentId = "agent-1", send = vi.fn(async () => {}), agent = {} as Record<string, unknown> } = {},
) {
  if (contribution?.context !== "agent") throw new Error("expected a registered agent command");
  const hostId = `srv_${++host.next}`;
  const agentRef = { kind: "agent", key: `${hostId}:${agentId}`, hostId, id: agentId };
  const snapshot = { id: agentId, hostId, ref: agentRef, cwd: "/repo", ...agent };
  const ref = vi.fn(() => ({ send }));
  host.refs.set(hostId, ref);
  const input = { args, agent: snapshot, workspace: { hostId }, rpc };
  const promise = contribution.onSubmit(input as unknown as AgentSubmitInput);
  return { promise, send, ref, rpc, hostId };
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

  it("registers the file's argument hint, else one derived from $2 or $3", () => {
    const { client, publish } = setupRegistrar();
    publish(
      { ...cmd("explicit", "Review $ARGUMENTS"), argumentHint: "[file]  [focus]" },
      cmd("pair", "Compare $1 with $2"),
      cmd("triple", "$1 $2 $3"),
      cmd("many", "$1 $4"),
    );
    expect(client.active.get("explicit")?.argumentHint).toBe("[file] [focus]");
    expect(client.active.get("pair")?.argumentHint).toBe("[arg1] [arg2…]");
    expect(client.active.get("triple")?.argumentHint).toBe("[arg1] [arg2] [arg3…]");
    expect(client.active.get("many")?.argumentHint).toBe("");
  });

  it("re-adds a command when its argument hint changes", () => {
    const { client, publish } = setupRegistrar();
    publish({ ...cmd("a", "One $1"), revision: "r1" });
    publish({ ...cmd("a", "One $1 and more"), revision: "r2" });
    expect(client.log).toEqual(["add a"]);
    publish({ ...cmd("a", "One $1 $2"), revision: "r3" });
    expect(client.log).toEqual(["add a", "remove a", "add a"]);
    expect(client.active.get("a")?.argumentHint).toBe("[arg1] [arg2…]");
    publish({ ...cmd("a", "One $1 $2"), revision: "r4", argumentHint: "[arg1] [arg2…]" });
    expect(client.log).toHaveLength(3);
    publish({ ...cmd("a", "One $1 $2"), revision: "r5", argumentHint: "[file] [focus]" });
    expect(client.log).toHaveLength(5);
    expect(client.active.get("a")?.argumentHint).toBe("[file] [focus]");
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
    publish({ ...cmd("a", "One"), revision: "r1" });
    publish({ ...cmd("a", "Two"), revision: "r2" });
    expect(client.log).toEqual(["add a"]);
    publish({ ...cmd("a", "Two", "New description"), revision: "r3" });
    expect(client.log).toEqual(["add a", "remove a", "add a"]);
  });

  it("skips recomputing descriptions and hints for unchanged revisions", () => {
    const { client, publish } = setupRegistrar();
    const a = { ...cmd("a", "One $1"), revision: "r1" };
    const b = { ...cmd("b", "Two $1 $2", "Desc"), revision: "r1" };
    vi.mocked(displayDescription).mockClear();
    vi.mocked(effectiveArgumentHint).mockClear();

    publish(a, b);
    expect(displayDescription).toHaveBeenCalledTimes(2);
    expect(effectiveArgumentHint).toHaveBeenCalledTimes(2);

    // Changing only /b skips recomputing /a, even with fresh snapshot objects.
    vi.mocked(displayDescription).mockClear();
    vi.mocked(effectiveArgumentHint).mockClear();
    const b2 = { ...cmd("b", "Two $1 $2", "Updated"), revision: "r2" };
    publish({ ...a }, b2);
    expect(displayDescription).toHaveBeenCalledExactlyOnceWith("b", "Updated");
    expect(effectiveArgumentHint).toHaveBeenCalledExactlyOnceWith(b2);

    // A revision bump with the same description and hint updates the stored revision without re-adding.
    vi.mocked(displayDescription).mockClear();
    vi.mocked(effectiveArgumentHint).mockClear();
    const a2 = { ...cmd("a", "Edited $1"), revision: "r2" };
    publish(a2, { ...b2 });
    expect(client.log).toEqual(["add a", "add b", "remove b", "add b"]);
    expect(displayDescription).toHaveBeenCalledExactlyOnceWith("a", "");
    expect(effectiveArgumentHint).toHaveBeenCalledExactlyOnceWith(a2);

    // Subsequent syncs at the new revision skip both /a and /b.
    vi.mocked(displayDescription).mockClear();
    vi.mocked(effectiveArgumentHint).mockClear();
    const c = { ...cmd("c", "Three"), revision: "r1" };
    publish({ ...a2 }, { ...b2 }, c);
    expect(displayDescription).toHaveBeenCalledExactlyOnceWith("c", "");
    expect(effectiveArgumentHint).toHaveBeenCalledExactlyOnceWith(c);
  });

  it("removes deleted commands and refuses a stale submit", async () => {
    const { client, publish } = setupRegistrar();
    publish(cmd("a"));
    const stale = client.active.get("a");
    publish();
    expect(client.active.size).toBe(0);
    const { promise, rpc, send } = submit(stale, "");
    await expect(promise).rejects.toThrow(
      "/a was removed or can't be read. See Settings → Plugins → Installed → Slash Commands.",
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
          : "Slash commands won't run because the commands folder couldn't be read. See Settings → Plugins → Installed → Slash Commands.",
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
    const { client } = setupReview();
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
    const { client } = setupReview();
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
    const { client } = setupReview();
    const rpc =
      stage === "lookup"
        ? vi.fn().mockRejectedValue(error)
        : vi.fn().mockResolvedValue({ command: cmd("review") });
    const send = vi.fn().mockRejectedValue(error);
    const { promise } = submit(client.active.get("review"), "", rpc, { send });
    await expect(promise).rejects.toBe(error);
  });

  it("prefers the catalog error when the lookup fails after a graceful stop", async () => {
    const { client, calls, store } = setupReview();
    const { lookup, promise, send } = submitStalled(client.active.get("review"));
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
      const { client } = setupReview();
      host.online = false;
      const { promise, rpc, send } = submit(client.active.get("review"), "");
      await expect(promise).rejects.toThrow(UNREACHABLE);
      expect(rpc).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    });

    it("doesn't queue a command sent during an outage behind a stalled one", async () => {
      const { client } = setupReview();
      const stalled = submitStalled(client.active.get("review"));
      await Promise.resolve();
      host.online = false;
      const next = submit(client.active.get("review"), "");
      await expect(next.promise).rejects.toThrow(UNREACHABLE);
      expect(next.rpc).not.toHaveBeenCalled();
      // The stalled one finds the host offline when it's time to send.
      stalled.lookup.resolve({ command: cmd("review") });
      await expect(stalled.promise).rejects.toThrow(UNREACHABLE);
      expect(stalled.send).not.toHaveBeenCalled();
    });

    it("checks again when a queued command's turn comes", async () => {
      const { client } = setupReview();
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
      const { client } = setupReview();
      const { lookup, promise, send } = submitStalled(client.active.get("review"));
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
      const { client } = setupReview();
      const { promise, send } = submitStalled(client.active.get("review"));
      const settled = expect(promise).rejects.toThrow(UNREACHABLE);
      await vi.advanceTimersByTimeAsync(0);
      host.online = false;
      await vi.advanceTimersByTimeAsync(LOOKUP_TIMEOUT_MS);
      await settled;
      expect(send).not.toHaveBeenCalled();
    });

    it("clears the lookup deadline once the lookup answers", async () => {
      vi.useFakeTimers();
      const { client } = setupReview();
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
      const { client, remove } = setupReview();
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
      const { client } = setupReview();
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
        "Slash commands won't run because the commands folder couldn't be read. See Settings → Plugins → Installed → Slash Commands.",
    },
    {
      change: "removal",
      message:
        "/review was removed or can't be read. See Settings → Plugins → Installed → Slash Commands.",
    },
    {
      change: "disposal",
      message:
        "/review didn't run because Slash Commands was reloaded or turned off. If Slash Commands is on, try again.",
    },
  ])("rechecks the registrar after $change during the disk lookup", async ({ change, message }) => {
    const { client, calls, publish, remove } = setupReview();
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

  function setup(command: Command) {
    const client = fakeClient();
    const { calls, subscribe } = fakeSubscribe();
    const onPresetSent = vi.fn();
    createRegistrar(client, createCommandStore({ subscribe }), onPresetSent);
    calls[0]!.onEvent(snap(command));
    const rpc = vi.fn().mockResolvedValue({ command });
    return { rpc, onPresetSent, contribution: client.active.get("review") };
  }

  it("reports a sent preset command, but not a failed send or a command without a preset", async () => {
    const sent = setup(withPreset());
    // The file as read for this send, which can be newer than the watched one.
    const latest = { ...withPreset({ provider: "mock", mode: "plan" }), revision: "r2" };
    sent.rpc.mockResolvedValue({ command: latest });
    const run = submit(sent.contribution, "x", sent.rpc, {
      agent: { provider: "mock", model: "m1", currentModeId: "build", thinkingOptionId: null },
    });
    await run.promise;
    expect(sent.onPresetSent).toHaveBeenCalledExactlyOnceWith({
      hostId: run.hostId,
      agentId: "agent-1",
      command: latest,
      agent: { provider: "mock", model: "m1", mode: "build", thinking: null },
    });

    const failed = setup(withPreset());
    const refused = submit(failed.contribution, "x", failed.rpc, {
      send: vi.fn(async () => {
        throw new Error("refused");
      }),
    });
    await expect(refused.promise).rejects.toThrow("refused");
    expect(failed.onPresetSent).not.toHaveBeenCalled();

    const plain = setup(cmd("review", "Review $ARGUMENTS"));
    await submit(plain.contribution, "x", plain.rpc).promise;
    expect(plain.onPresetSent).not.toHaveBeenCalled();
  });

  it.each([
    ["another model and thinking", { provider: "mock", model: "five-minute-stream" }],
    ["another provider", { provider: "claude" }],
  ])("sends with the agent's own settings (%s), reading the file once", async (_case, agent) => {
    const { contribution, rpc } = setup(withPreset());
    const run = submit(contribution, "the diff", rpc, { agent });
    await run.promise;
    expect(rpc).toHaveBeenCalledExactlyOnceWith(getCommand, { name: "review" });
    expect(run.send).toHaveBeenCalledExactlyOnceWith("Review the diff", {
      activeTurnBehavior: "steer",
    });
  });

  it("sends a command whose preset has errors", async () => {
    const { contribution, rpc } = setup(
      withPreset({ model: "x" }, [{ field: "provider", message: "paseo-provider is required" }]),
    );
    const run = submit(contribution, "x", rpc);
    await run.promise;
    expect(run.send).toHaveBeenCalledOnce();
  });
});

describe("command store", () => {
  afterEach(() => vi.useRealTimers());

  it("holds the latest snapshot and notifies listeners", () => {
    const { calls, store } = fakeStore();
    const listener = vi.fn();
    store.listen(listener);
    expect(store.getState()).toEqual({ status: "loading" });
    calls[0]!.onEvent(snap(cmd("a")));
    expect(store.getState()).toEqual({ status: "ready", snapshot: snap(cmd("a")) });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("distinguishes unreadable from empty and keeps the last good list through repeated failures", () => {
    const { calls, store } = fakeStore();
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
    const { calls, subscribe, store } = fakeStore();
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
    const { calls, store } = fakeStore();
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
    const { calls, store } = fakeStore();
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
    const { calls, store } = fakeStore();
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
      const { calls, store } = fakeStore();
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
      const { calls, store } = fakeStore();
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
    const { calls, store } = fakeStore();
    calls[0]!.onClosed({ error: new Error("x") });
    store.dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(1);
  });

  it("ignores events and closes on an active subscription after dispose", () => {
    const { calls, store } = fakeStore();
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
  it("drops reserved names", () => {
    const names = runnableCommands({ commands: [cmd("clear"), cmd("ok")] }).map(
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
