import { afterEach, describe, expect, it, vi } from "vitest";
import type { Command, Snapshot } from "../shared/commands";
import { createCommandStore } from "./command-store";
import { createRegistrar } from "./register";

function cmd(name: string, template = "Do it", description = ""): Command {
  return { name, fileName: `${name}.md`, revision: "r", description, template, warnings: [], usesShell: false };
}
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

function submit(client: ReturnType<typeof fakeClient>, name: string, args: string) {
  const send = vi.fn(async () => {});
  const ref = vi.fn(() => ({ send }));
  const promise = client.active.get(name).onSubmit({
    args,
    agent: { id: "agent-1" },
    paseo: { agents: { ref } },
  });
  return { promise, send, ref };
}

describe("registrar", () => {
  it("registers agent commands with the name as fallback description", () => {
    const client = fakeClient();
    createRegistrar(client).apply(snap(cmd("review"), cmd("fix", "x", "Fix it")));
    expect(client.active.get("review")).toMatchObject({ description: "review", argumentHint: "", context: "agent" });
    expect(client.active.get("fix").description).toBe("Fix it");
  });

  it("skips reserved names", () => {
    const client = fakeClient();
    createRegistrar(client).apply(snap(cmd("clear"), cmd("q"), cmd("ok")));
    expect([...client.active.keys()]).toEqual(["ok"]);
  });

  it("sends the expanded template with steer", async () => {
    const client = fakeClient();
    createRegistrar(client).apply(snap(cmd("review", "Review $ARGUMENTS")));
    const { promise, send, ref } = submit(client, "review", "the diff");
    await promise;
    expect(ref).toHaveBeenCalledWith("agent-1");
    expect(send).toHaveBeenCalledWith("Review the diff", { activeTurnBehavior: "steer" });
  });

  it("updates a template in place and re-adds on a description change", async () => {
    const client = fakeClient();
    const registrar = createRegistrar(client);
    registrar.apply(snap(cmd("a", "One")));
    registrar.apply(snap(cmd("a", "Two")));
    expect(client.log).toEqual(["add a"]);
    const { promise, send } = submit(client, "a", "");
    await promise;
    expect(send).toHaveBeenCalledWith("Two", expect.anything());
    registrar.apply(snap(cmd("a", "Two", "New description")));
    expect(client.log).toEqual(["add a", "remove a", "add a"]);
  });

  it("removes deleted commands and refuses a stale submit", async () => {
    const client = fakeClient();
    const registrar = createRegistrar(client);
    registrar.apply(snap(cmd("a")));
    const stale = client.active.get("a");
    registrar.apply(snap());
    expect(client.active.size).toBe(0);
    await expect(stale.onSubmit({ args: "", agent: { id: "x" }, paseo: {} })).rejects.toThrow("/a was removed");
  });

  it("refuses shell blocks without sending", async () => {
    const client = fakeClient();
    createRegistrar(client).apply(snap(cmd("sh", "!`ls`")));
    const { promise, send } = submit(client, "sh", "");
    await expect(promise).rejects.toThrow("shell blocks");
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps going when one registration throws", () => {
    const client = fakeClient();
    client.active.set("taken", {});
    createRegistrar(client).apply(snap(cmd("taken"), cmd("fine")));
    expect(client.active.has("fine")).toBe(true);
  });

  it("removes everything on dispose and ignores later snapshots", () => {
    const client = fakeClient();
    const registrar = createRegistrar(client);
    registrar.apply(snap(cmd("a")));
    registrar.dispose();
    registrar.apply(snap(cmd("b")));
    expect(client.active.size).toBe(0);
  });
});

describe("command store", () => {
  afterEach(() => vi.useRealTimers());

  function fakeSubscribe() {
    const calls: { onEvent(e: Snapshot): void; onClosed(c: { error?: Error }): void; released: boolean; reject(e: Error): void }[] = [];
    const subscribe = vi.fn((_c: unknown, _i: unknown, onEvent: any, options: any) => {
      let reject!: (e: Error) => void;
      const ready = new Promise<void>((_, r) => (reject = r));
      ready.catch(() => {});
      const call = { onEvent, onClosed: options.onClosed, released: false, reject };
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

  it("holds the latest snapshot and notifies listeners", () => {
    const { calls, subscribe } = fakeSubscribe();
    const store = createCommandStore({ subscribe } as any);
    const listener = vi.fn();
    store.listen(listener);
    expect(store.getState()).toEqual({ status: "loading" });
    calls[0]!.onEvent(snap(cmd("a")));
    expect(store.getState()).toEqual({ status: "ready", snapshot: snap(cmd("a")) });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("retries with backoff after a close, a rejected ready, or a throw", async () => {
    vi.useFakeTimers();
    const { calls, subscribe } = fakeSubscribe();
    const store = createCommandStore({ subscribe } as any);
    calls[0]!.onClosed({ error: new Error("gone") });
    expect(calls[0]!.released).toBe(true);
    expect(store.getState()).toEqual({ status: "error", error: "gone" });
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
    expect(store.getState().status).toBe("ready"); // keeps the last list
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toHaveLength(4);
    store.dispose();
  });

  it("stops retrying and ignores events after dispose", async () => {
    vi.useFakeTimers();
    const { calls, subscribe } = fakeSubscribe();
    const store = createCommandStore({ subscribe } as any);
    calls[0]!.onClosed({ error: new Error("x") });
    store.dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(1);
  });
});

describe("errorText", async () => {
  const { errorText } = await import("./settings/names");
  it("strips the transport wrapper", () => {
    expect(
      errorText(new Error("Request failed: /x name exists requestType=plugin.rpc.invoke.request code=handler_error")),
    ).toBe("/x name exists");
    expect(errorText(new Error("plain"))).toBe("plain");
  });
});
