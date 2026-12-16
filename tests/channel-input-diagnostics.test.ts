import { expect, it, vi } from "vitest";
import { ChannelInput } from "../src/client/channel/input";
import type { ChannelSnapshot } from "../src/client/channel/protocol";
import { RemoteInputSession } from "../src/client/remote-control/input-session";
import type { InputTransport } from "../src/client/remote-control/input-route";
import { debugSample, exportBrowserDebug, registerDebugCollector } from "../src/client/lib/debug";

it("reports the scoped input carrier and registered endpoint without registration secrets", async () => {
  const publicationId = crypto.randomUUID();
  const pairId = crypto.randomUUID();
  const flowId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const state = {
    pairs: [{ id: pairId, incoming: [{ id: flowId, publicationId, selected: true }] }],
    subscriptions: [publicationId],
    publications: [{ id: publicationId, kind: "screen" }],
  } as ChannelSnapshot;
  const register = vi.fn(async () => {});
  let endpoint: InputTransport | undefined;
  const input = new ChannelInput({
    context: () => ({ sessionId, state, connected: true }),
    register, send: () => false, changed: channels => { endpoint = channels.get(publicationId); },
  });
  const channel = Object.assign(new EventTarget(), { readyState: "open" });
  input.setChannel(pairId, channel as unknown as RTCDataChannel);
  await Promise.resolve();
  expect(register).toHaveBeenCalledWith(expect.objectContaining({ publicationId, flowId, secret: expect.any(Array) }));
  expect(input.diagnosticState()).toEqual({
    channels: [{ pairId, state: "open" }],
    endpoints: [{ publicationId, pairId, flowId, state: "open", bufferedBytes: 0 }],
    bindings: [],
  });
  const send = vi.spyOn(endpoint!, "send").mockImplementation(() => {});
  const control = new RemoteInputSession(endpoint!, () => {});
  const unregister = registerDebugCollector("channel", () => debugSample("channel", "media-snapshot", () => ({
    sessionId, input: input.diagnosticState(),
  })));
  const read = async () => JSON.parse(await exportBrowserDebug()) as {
    state: { event: string; details: object }[];
    events: { event: string; details: object }[];
  };
  const grant = "5".repeat(64);
  const host = { platform: "windows", mode: "ask" };
  const emit = (body: object) => (endpoint as unknown as EventTarget).dispatchEvent(
    new MessageEvent("message", { data: JSON.stringify({ ...host, ...body }) }));
  emit({ state: "ready" });
  expect(control.request()).toBe(true);
  const intent = JSON.parse(send.mock.lastCall![0]).intent;
  emit({ state: "active", intent, grant, inputFailed: true });
  const ids = { publicationId, pairId, flowId };
  const active = await read();
  expect(active.state).toContainEqual(expect.objectContaining({ event: "media-snapshot", details: {
    sessionId, input: input.diagnosticState(),
  } }));
  expect(active.state).toContainEqual(expect.objectContaining({ event: "control-snapshot", details: {
    ...ids, control: { state: "active", mode: "ask", requestId: intent, reason: null, inputFailed: true },
  } }));
  emit({ state: "suspended", intent, grant });
  const suspended = await read();
  expect(suspended.state).toContainEqual(expect.objectContaining({ event: "control-snapshot", details: {
    ...ids, control: { state: "suspended", mode: "ask", requestId: intent, reason: null, inputFailed: false },
  } }));
  expect(input.diagnosticState().endpoints[0].state).toBe("open");
  control.dispose();
  const retired = await read();
  expect(retired.state.some(entry => entry.event === "control-snapshot")).toBe(false);
  expect(retired.events).toContainEqual(expect.objectContaining({ event: "control-state", details: expect.objectContaining({
    ...ids, control: expect.objectContaining({ state: "suspended", requestId: intent }),
  }) }));
  expect(JSON.stringify({ active, suspended, retired })).not.toContain(grant);
  unregister();
  input.setChannel(pairId, null);
  expect(input.diagnosticState()).toEqual({ channels: [], endpoints: [], bindings: [] });
});

it("recovers an input endpoint after a transient registration failure without reloading", async () => {
  vi.useFakeTimers();
  const publicationId = crypto.randomUUID();
  const pairId = crypto.randomUUID();
  const flowId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const state = {
    pairs: [{ id: pairId, incoming: [{ id: flowId, publicationId, selected: true }] }],
    subscriptions: [publicationId],
    publications: [{ id: publicationId, kind: "screen" }],
  } as ChannelSnapshot;
  let attempts = 0;
  const register = vi.fn(async () => {
    if (++attempts === 1) throw new Error("transient_timeout");
  });
  let endpoint: InputTransport | undefined;
  const input = new ChannelInput({
    context: () => ({ sessionId, state, connected: true }),
    register, send: () => false, changed: channels => { endpoint = channels.get(publicationId); },
  });
  try {
    const channel = Object.assign(new EventTarget(), { readyState: "open" });
    input.setChannel(pairId, channel as unknown as RTCDataChannel);
    await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(endpoint).toBeUndefined());
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(2));
    expect(endpoint?.readyState).toBe("open");
  } finally {
    input.reset();
    vi.useRealTimers();
  }
});
