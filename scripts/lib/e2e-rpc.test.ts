import { describe, expect, it, vi } from "vitest";
import { createE2EDaemon, type PaseoRpcClient } from "./e2e-rpc.ts";
import type { DaemonState } from "./paseo-daemon.ts";

const FAKE_STATE: DaemonState = {
  tmp: "/tmp/paseo-e2e-test",
  home: "/tmp/paseo-e2e-test/home",
  paseoHome: "/tmp/paseo-e2e-test/paseo",
  commandsDir: "/tmp/paseo-e2e-test/home/.config/paseo-commands",
  baseUrl: "http://127.0.0.1:41234",
  port: 41234,
  serverId: "srv-test",
  hostname: "localhost",
  password: "pw",
  paseoBin: "/usr/bin/paseo",
};

function makeFakeRpc() {
  const close = vi.fn(async () => {});
  const list = vi.fn<PaseoRpcClient["agents"]["list"]>(async () => ({ entries: [], pageInfo: {} }));
  const refresh = vi.fn<ReturnType<PaseoRpcClient["agents"]["ref"]>["refresh"]>(async () => null);
  const refetch = vi.fn<ReturnType<PaseoRpcClient["agents"]["ref"]>["timeline"]["refetch"]>(
    async () => ({ entries: [] }),
  );
  const client: PaseoRpcClient = {
    connect: async () => {},
    close,
    config: { patch: async () => ({}) },
    agents: { list, ref: () => ({ refresh, timeline: { refetch } }) },
  };
  return { client, close, list, refresh, refetch };
}

describe.skipIf(process.platform === "win32")("createE2EDaemon", () => {
  it("opens lazily, shares one connection, and closes it on teardown", async () => {
    const rpc = makeFakeRpc();
    rpc.refresh.mockResolvedValueOnce({
      agent: {
        id: "a1",
        status: "idle",
        provider: "mock",
        model: "default",
        runtimeInfo: { model: "ten-second-stream" },
        currentModeId: "approval-test",
        effectiveThinkingOptionId: "high",
      },
    });
    const openClient = vi.fn(async () => rpc.client);
    const { daemon, close } = createE2EDaemon(FAKE_STATE, openClient);
    expect(openClient).not.toHaveBeenCalled();

    const [snapshot] = await Promise.all([daemon.inspectAgent("a1"), daemon.listAgents()]);
    expect(snapshot).toEqual({
      id: "a1",
      status: "idle",
      provider: "mock",
      model: "ten-second-stream",
      mode: "approval-test",
      thinking: "high",
    });
    await expect(daemon.inspectAgent("missing")).rejects.toThrow("Agent not found: missing");

    await close();
    expect(rpc.close).toHaveBeenCalledTimes(1);
    await expect(daemon.listAgents()).rejects.toThrow(/closed/);
    expect(openClient).toHaveBeenCalledTimes(1);
  });

  it("closes a socket that finishes connecting after close() was called", async () => {
    const late = makeFakeRpc();
    let connected!: (client: PaseoRpcClient) => void;
    const { daemon, close } = createE2EDaemon(
      FAKE_STATE,
      () => new Promise((resolve) => (connected = resolve)),
    );
    const pendingCall = daemon.listAgents();
    const closing = close();
    connected(late.client);
    await Promise.all([expect(pendingCall).rejects.toThrow(/closed/), closing]);
    expect(late.list).not.toHaveBeenCalled();
    expect(late.close).toHaveBeenCalledTimes(1);
  });

  it("pages through listAgents, and returns agentTimeline oldest-first", async () => {
    const rpc = makeFakeRpc();
    const agent = (id: string, model: string) => ({
      agent: { id, status: "idle", provider: "mock", model },
    });
    rpc.list
      .mockResolvedValueOnce({
        entries: [agent("a1", "five-minute-stream")],
        pageInfo: { nextCursor: "c2" },
      })
      .mockResolvedValueOnce({ entries: [agent("a2", "default")], pageInfo: {} });
    const message = (text: string) => ({ item: { type: "user_message", text } });
    rpc.refetch.mockResolvedValueOnce({
      entries: [message("first"), message("second"), message("third")],
    });

    const { daemon } = createE2EDaemon(FAKE_STATE, async () => rpc.client);
    expect(await daemon.listAgents()).toMatchObject([
      { id: "a1", model: "five-minute-stream", mode: "default", thinking: "auto" },
      { id: "a2", model: null },
    ]);
    expect(rpc.list.mock.lastCall?.[0]?.page).toEqual({ limit: 200, cursor: "c2" });
    expect((await daemon.agentTimeline("a1")).map((item) => item.text)).toEqual([
      "first",
      "second",
      "third",
    ]);
    expect(rpc.refetch).toHaveBeenCalledTimes(1);
    expect(rpc.refetch).toHaveBeenCalledWith({
      direction: "tail",
      limit: 0,
      projection: "projected",
    });
  });
});
