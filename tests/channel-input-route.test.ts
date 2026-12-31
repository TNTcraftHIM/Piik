import { expect, it, vi } from "vitest";
import { ChannelInput } from "../src/client/channel/input";
import * as hosting from "../src/client/channel/hosting";
import type { ChannelSnapshot } from "../src/client/channel/protocol";
import type { InputTransport } from "../src/client/remote-control/input-route";

function fixture() {
  const state = {
    channel: { id: "site", rooms: [{ id: "room", available: true, can: ["read"],
      delivery: { bindingId: "binding", hostSessionId: "writer" } }] },
    sessions: [{ id: "me", userId: "viewer", online: true }],
    publications: [{ id: "screen", kind: "screen", paused: false, sessionId: "source", userId: "owner", roomId: "room" }],
    subscriptions: ["screen"],
    pairs: [{ id: "old", incoming: [{ publicationId: "screen", id: "first", selected: true }] }],
  } as unknown as ChannelSnapshot;
  const context = { sessionId: "me", state, connected: true };
  let endpoint: InputTransport | undefined;
  const register = vi.fn(async () => {});
  const input = new ChannelInput({ context: () => context, register, send: () => false,
    changed: channels => { endpoint = channels.get("screen"); } });
  const open = (id: string) => input.setChannel(id, Object.assign(new EventTarget(), { readyState: "open" }) as unknown as RTCDataChannel);
  open("old");
  const first = endpoint!;
  const closed: boolean[] = [];
  first.addEventListener("close", () => closed.push(first.routeChanging === true));
  state.pairs[0].incoming[0].id = "second";
  return { state, input, open, context, first, closed, register, current: () => endpoint };
}

it.each(["snapshot", "carrier"])("marks a committed handoff synchronously when %s retires first", order => {
  const { state, input, open, first, closed, current, register } = fixture();
  state.pairs[0].id = "next";
  if (order === "carrier") input.setChannel("old", null);
  else input.update();
  expect(closed).toEqual([true]);
  expect(current()).toBeUndefined();
  open("next");
  expect(first.readyState).toBe("closed");
  expect(current()?.readyState).toBe("open");
  expect(current()?.routeChanging).toBeFalsy();
  expect(register).toHaveBeenCalledTimes(2);
  input.reset();
});

it("also marks a committed flow change on the same pair", () => {
  const { input, closed } = fixture();
  input.update();
  expect(closed).toEqual([true]);
  input.reset();
});

it.each(["paused", "stopped", "revoked", "rebound", "writer", "source", "controller", "disconnected",
  "trial", "reset", "hidden", "same flow", "carrier before snapshot"])("does not preserve intent on %s", reason => {
  const { input, state, context, closed, open } = fixture();
  try {
    switch (reason) {
      case "paused": state.publications[0].paused = true; break;
      case "stopped": state.subscriptions = []; break;
      case "revoked": state.channel.rooms[0].can = []; break;
      case "rebound": state.channel.rooms[0].delivery!.bindingId = "new"; break;
      case "writer": state.channel.rooms[0].delivery!.hostSessionId = "new"; break;
      case "source": state.publications[0].sessionId = "new"; break;
      case "controller": context.sessionId = "new"; break;
      case "disconnected": context.connected = false; break;
      case "trial": state.pairs[0].incoming[0].selected = false; break;
      case "reset": input.reset(); break;
      case "hidden": vi.stubGlobal("document", { hidden: true }); break;
      case "same flow": state.pairs[0].incoming[0].id = "first"; open("old"); break;
      case "carrier before snapshot":
        state.pairs[0].incoming[0].id = "first";
        input.setChannel("old", null);
        state.pairs[0].incoming[0].id = "second";
        break;
    }
    input.update();
    expect(closed).toEqual([false]);
  } finally { vi.unstubAllGlobals(); input.reset(); }
});

it("a control frame that arrives before the room runtime waits for it, and a failed load leaves the next frame its own", async () => {
  const routed: string[] = [];
  let loaded = false, release!: () => void, load: Promise<void> = Promise.reject(new Error("room_runtime_unavailable"));
  const runtime = vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({
    initializeRuntime: () => load.then(() => { loaded = true; }),
    InputRouting: { from_snapshot: () => {
      // A module that has not been compiled has no exports to call.
      if (!loaded) throw new TypeError("Cannot read properties of undefined");
      return { route: (frame: string) => JSON.stringify({ frame: JSON.parse(frame), route: { nextHop: "source", binding: null } }), free() {} };
    } },
  } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  const state = { pairs: [{ id: "down", peerId: "controller", incoming: [], outgoing: [] }], channel: { rooms: [] },
    publications: [], subscriptions: [], sessions: [] } as unknown as ChannelSnapshot;
  const input = new ChannelInput({ context: () => ({ sessionId: "me", state, connected: true }), register: async () => {},
    send: (peer, frame) => { routed.push(`${peer} ${JSON.parse(frame).routeId}`); return true; }, changed: () => {} });
  const channel = Object.assign(new EventTarget(), { readyState: "open" });
  const receive = (routeId: string) => channel.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({
    publicationId: "screen", controllerSessionId: "controller", routeId, flowId: routeId }) }));
  try {
    input.setChannel("down", channel as unknown as RTCDataChannel);
    receive("lost");
    await new Promise(resolve => setTimeout(resolve, 0));
    load = new Promise(resolve => { release = resolve; });
    receive("held");
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(routed).toEqual([]);
    release();
    await vi.waitFor(() => expect(routed).toEqual(["source held"]));
    expect(runtime).toHaveBeenCalledTimes(2);
  } finally { input.reset(); vi.restoreAllMocks(); }
});

it.each(["reset", "replace", "close"])("a delayed routing load cannot deliver a retired carrier after %s", async reason => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const route = vi.fn((data: string) => JSON.stringify({ frame: JSON.parse(data), route: { nextHop: "source" } }));
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({
    initializeRuntime: () => wait, InputRouting: { from_snapshot: () => ({ route, free() {} }) },
  } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  const state = { pairs: [{ id: "pair", peerId: "peer", incoming: [], outgoing: [] }], channel: { rooms: [] },
    publications: [], sessions: [], subscriptions: [] } as unknown as ChannelSnapshot;
  const sent: string[] = [];
  const input = new ChannelInput({ context: () => ({ sessionId: "me", state, connected: true }),
    register: async () => {}, changed: () => {}, send: (_, frame) => { sent.push(JSON.parse(frame).publicationId); return true; } });
  const open = (publicationId: string) => {
    const carrier = Object.assign(new EventTarget(), { readyState: "open" });
    input.setChannel("pair", carrier as unknown as RTCDataChannel);
    carrier.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ publicationId, routeId: "route",
      controllerSessionId: "viewer", flowId: "flow" }) }));
    return carrier;
  };
  try {
    const old = open("old");
    if (reason === "reset") input.reset();
    if (reason === "close") old.dispatchEvent(new Event("close"));
    open("current");
    release();
    await vi.waitFor(() => expect(sent).toEqual(["current"]));
    expect(route).toHaveBeenCalledTimes(1);
  } finally { input.reset(); vi.restoreAllMocks(); }
});

it("reset retires registration retries while the room runtime is pending", async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const routes = vi.fn();
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({
    initializeRuntime: () => wait, InputRouting: { from_snapshot: routes },
  } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  const { input, register, current } = fixture();
  try {
    register.mockRejectedValueOnce(new Error("timeout"));
    input.update();
    await vi.advanceTimersByTimeAsync(0);
    expect(register).toHaveBeenCalledTimes(2);
    expect(current()).toBeUndefined();
    input.reset();
    release();
    await vi.advanceTimersByTimeAsync(30000);
    expect(register).toHaveBeenCalledTimes(2);
    expect(routes).not.toHaveBeenCalled();
    expect(input.diagnosticState().endpoints).toEqual([]);
  } finally { input.reset(); vi.useRealTimers(); vi.restoreAllMocks(); }
});

it("watching a new share of the same person cannot resume the old control", () => {
  const { state, input, closed, first, register } = fixture();
  try {
    state.publications[0].id = "another";
    state.publications[0].sessionId = "new-page";
    state.subscriptions = ["another"];
    state.pairs[0].incoming[0].publicationId = "another";
    input.update();
    expect(closed).toEqual([false]);
    expect(first.readyState).toBe("closed");
    expect(register).toHaveBeenCalledTimes(2);
  } finally { input.reset(); }
});
