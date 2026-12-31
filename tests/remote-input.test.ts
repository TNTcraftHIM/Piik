import fixture from "./fixtures/input-cipher.json";
import { expect, it, vi } from "vitest";
import { RemoteInputSession } from "../src/client/remote-control/input-session";
import { picturePoint, rotatePicturePoint, rotatePictureDelta, type VideoRotation } from "../src/client/media/video-geometry";
import { INPUT_FRAME_BYTES, REMOTE_INPUT_COMMAND_BYTES } from "../src/shared/core-limits";
import { remoteTextAvailable, remoteGamepadAvailable, inputFrameFits, matchesRemoteShortcut, remoteInputStateSchema, remoteTextFits } from "../src/client/remote-control/protocol";
import { RemoteGamepad } from "../src/client/remote-control/gamepad";
import { EncryptedInput } from "../src/client/remote-control/input-route";

it("recognizes only the selected local release chord outside IME composition", () => {
  const chord = { code: "F9", ctrlKey: true, altKey: true, metaKey: false, shiftKey: false, isComposing: false,
    keyCode: 0, getModifierState: () => false };
  expect(matchesRemoteShortcut(chord, 9)).toBe(true);
  expect(matchesRemoteShortcut(chord, 10)).toBe(false);
  for (const changed of [{ ctrlKey: false }, { altKey: false }, { shiftKey: true }, { metaKey: true },
    { isComposing: true }, { keyCode: 229 }, { getModifierState: () => true }]) {
    expect(matchesRemoteShortcut({ ...chord, ...changed }, 9)).toBe(false);
  }
});

it("measures the complete input frame in UTF-8 bytes", () => {
  const frame = JSON.stringify({ data: "😀" });
  const atLimit = frame + " ".repeat(INPUT_FRAME_BYTES - new TextEncoder().encode(frame).byteLength);
  expect(inputFrameFits(atLimit)).toBe(true);
  expect(inputFrameFits(atLimit + " ")).toBe(false);
});

it("admits text by both UTF-8 content and escaped command size", () => {
  expect(remoteTextFits("😀".repeat(512))).toBe(true);
  expect(remoteTextFits("😀".repeat(512) + "a")).toBe(false);
  expect(remoteTextFits('"'.repeat(1998))).toBe(true);
  expect(remoteTextFits('"'.repeat(1998) + "a")).toBe(false);
});

it("keeps its inbound budget when a peer's packet carries something that is not text", () => {
  const input = new EncryptedInput({ endpointId: "a".repeat(32), secret: "00".repeat(32) }, { sent: 0n }, () => {});
  // Counted as text, an object's missing length made the budget NaN, and no later packet could exceed it.
  input.receive({});
  expect(input.readyState).toBe("open");
  input.receive("A".repeat(8193));
  expect(input.readyState).toBe("closed");
});

class Channel extends EventTarget {
  readyState = "open";
  bufferedAmount = 0;
  sent: Record<string, unknown>[] = [];
  send(value: string) { this.sent.push(JSON.parse(value)); }
  close() { this.readyState = "closed"; this.dispatchEvent(new Event("close")); }
  receive(value: object) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) })); }
}

function approvedRoute() {
  vi.useFakeTimers();
  const previous = Object.assign(new Channel(), { routeChanging: true });
  const changed = vi.fn(), interrupted = vi.fn();
  const session = new RemoteInputSession(previous as unknown as RTCDataChannel, changed, interrupted);
  const ready = { state: "ready", mode: "password", platform: "windows" };
  previous.receive(ready);
  session.request("fixture");
  const intent = previous.sent.at(-1)!.intent;
  const active = { ...ready, state: "active", intent, grant: "a".repeat(64) };
  previous.receive(active);
  const next = Object.assign(new Channel(), { routeChanging: false });
  const attach = () => session.attachRoute(next as unknown as RTCDataChannel);
  return { session, previous, changed, interrupted, next, attach, ready, active, intent,
    offer: { ...ready, capabilities: ["route-resume"] } };
}

it.each(["picture", "sync"])("resumes approved control once, after both the new picture and App agree (%s first)", first => {
  const { session, previous, next, changed, interrupted, attach, offer, active, intent } = approvedRoute();
  try {
    session.input({ type: "key", code: "KeyS", down: true });
    session.input({ type: "move", x: 0.2, y: 0.4 });
    session.input({ type: "move", x: 0.3, y: 0.5 });
    previous.close();
    expect(session.waitingForRoute).toBe(true);
    expect(changed).toHaveBeenLastCalledWith({ state: "suspended", reason: "route", mode: "password", platform: "windows", intent });
    expect(attach()).toBe(true);
    previous.receive(active);
    expect(session.state?.grant).toBeUndefined();
    expect(session.request()).toBe(false);
    if (first === "picture") session.setRouteReady(true);
    else next.receive(offer);
    vi.advanceTimersByTime(10);
    expect(next.sent).toEqual([{ type: "sync" }]);
    if (first === "picture") next.receive(offer);
    else session.setRouteReady(true);
    session.setRouteReady(true);
    expect(next.sent).toEqual([{ type: "sync" }, { type: "resume", intent }]);
    const grant = "b".repeat(64);
    next.receive({ ...active, grant });
    expect(session.waitingForRoute).toBe(false);
    expect(session.state?.grant).toBe(grant);
    session.input({ type: "key", code: "KeyS", down: true, repeat: true });
    session.input({ type: "key", code: "KeyS", down: false });
    expect(next.sent).toHaveLength(2);
    session.input({ type: "key", code: "KeyS", down: true });
    expect(next.sent.at(-1)).toEqual({ type: "key", code: "KeyS", down: true, grant });
    expect(interrupted).not.toHaveBeenCalled();
    vi.advanceTimersByTime(30_000);
    expect(session.state?.grant).toBe(grant);
  } finally { session.dispose(); vi.useRealTimers(); }
});

it.each(["old App", "refused", "cancelled", "misaligned", "expired", "unavailable", "disposed"])("does not restore input after a route change ends (%s)", end => {
  const { session, previous, next, attach, offer, ready, active } = approvedRoute();
  try {
    previous.close();
    attach();
    session.setRouteReady(true);
    next.receive(end === "old App" ? ready : offer);
    expect(next.sent.map(value => value.type)).toEqual(end === "old App" ? ["sync"] : ["sync", "resume"]);
    if (end === "refused") next.receive(ready);
    if (end === "cancelled") session.release();
    if (end === "misaligned") session.setRouteReady(false);
    if (end === "expired") vi.advanceTimersByTime(30_000);
    if (end === "unavailable") next.receive({ ...ready, state: "unavailable" });
    if (end === "disposed") session.dispose();
    expect(session.waitingForRoute).toBe(false);
    next.receive({ ...active, grant: "b".repeat(64) });
    session.input({ type: "key", code: "KeyS", down: true });
    expect(session.state?.grant).toBeUndefined();
    expect(next.sent.some(m => m.type === "key" || m.type === "request")).toBe(false);
  } finally { session.dispose(); vi.useRealTimers(); }
});

it("does not extend the first route deadline on another reroute, even before the overdue timer runs", () => {
  const { session, previous, next, attach, offer } = approvedRoute();
  try {
    previous.close();
    attach();
    next.receive(offer);
    vi.advanceTimersByTime(29_999);
    next.routeChanging = true;
    next.close();
    expect(session.waitingForRoute).toBe(true);
    const last = new Channel();
    expect(session.attachRoute(last as unknown as RTCDataChannel)).toBe(true);
    last.receive(offer);
    vi.spyOn(performance, "now").mockReturnValue(30_000);
    session.setRouteReady(true);
    expect(session.waitingForRoute).toBe(false);
    expect(last.sent.some(m => m.type === "resume")).toBe(false);
  } finally { session.dispose(); vi.restoreAllMocks(); vi.useRealTimers(); }
});

it("keeps neither an unapproved request nor a disconnected controller for the next route", () => {
  const { session, previous, ready, attach } = approvedRoute();
  try {
    session.release();
    previous.receive(ready);
    session.request();
    expect(session.beginRouteChange()).toBe(false);
    previous.close();
    expect(attach()).toBe(false);
    expect(session.state).toBeNull();
  } finally { session.dispose(); vi.useRealTimers(); }
});

it("a normal channel close retires even approved control", () => {
  const { session, previous, attach, interrupted } = approvedRoute();
  try {
    previous.routeChanging = false;
    previous.close();
    expect(attach()).toBe(false);
    expect(interrupted).toHaveBeenCalledWith("control-ended");
    expect(session.state).toBeNull();
  } finally { session.dispose(); vi.useRealTimers(); }
});

it("cancels before the replacement opens and ignores all messages from the old transport", () => {
  const { session, previous, attach, active } = approvedRoute();
  try {
    expect(session.beginRouteChange()).toBe(true);
    session.release();
    previous.receive(active);
    previous.close();
    expect(session.state).toBeNull();
    expect(attach()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  } finally { session.dispose(); vi.useRealTimers(); }
});

it("rejects an approval delivered after the deadline before the timer runs", () => {
  const { session, previous, attach, active, next, offer, intent } = approvedRoute();
  try {
    previous.close();
    attach();
    session.setRouteReady(true);
    next.receive(offer);
    vi.spyOn(performance, "now").mockReturnValue(30_001);
    next.receive({ ...active, grant: "e".repeat(64) });
    expect(session.waitingForRoute).toBe(false);
    expect(session.state?.grant).toBeUndefined();
    expect(next.sent.at(-1)).toEqual({ type: "release", intent });
  } finally { session.dispose(); vi.restoreAllMocks(); vi.useRealTimers(); }
});

it("waits for the replacement's first sync, but never accepts a grant before resume", () => {
  const { session, previous, attach, active, next, intent } = approvedRoute();
  try {
    previous.close();
    attach();
    vi.advanceTimersByTime(1_000);
    expect(next.sent).toEqual([{ type: "sync" }, { type: "sync" }]);
    next.receive(active);
    expect(session.waitingForRoute).toBe(false);
    expect(session.state?.grant).toBeUndefined();
    expect(next.sent.at(-1)).toEqual({ type: "release", intent });
  } finally { session.dispose(); vi.useRealTimers(); }
});

it("accepts the same route offer from registration and sync while the new grant is in flight", () => {
  const { session, previous, next, attach, offer, active, intent, interrupted } = approvedRoute();
  try {
    previous.close();
    attach();
    session.setRouteReady(true);
    next.receive(offer);
    next.receive(offer);
    expect(session.waitingForRoute).toBe(true);
    expect(session.state?.grant).toBeUndefined();
    const grant = "b".repeat(64);
    next.receive({ ...active, grant });
    expect(session.state?.grant).toBe(grant);
    expect(next.sent).toEqual([{ type: "sync" }, { type: "resume", intent }]);
    expect(interrupted).not.toHaveBeenCalled();
  } finally { session.dispose(); vi.useRealTimers(); }
});

it.each(["correlated", "reason", "unknown reason", "policy", "withdrawn", "released"])("does not mistake a changed ready for a repeated route offer (%s)", change => {
  const { session, previous, next, attach, offer, active, intent } = approvedRoute();
  try {
    previous.close();
    attach();
    session.setRouteReady(true);
    next.receive(offer);
    if (change === "released") session.release();
    next.receive({ ...offer, ...(
      change === "correlated" ? { intent } :
      change === "reason" ? { reason: "busy" } :
      change === "unknown reason" ? { reason: "future" } :
      change === "policy" ? { mode: "ask" } :
      change === "withdrawn" ? { capabilities: [] } : {}) });
    expect(session.waitingForRoute).toBe(false);
    next.receive({ ...active, grant: "b".repeat(64) });
    expect(session.state?.grant).toBeUndefined();
    expect(next.sent.filter(m => m.type === "resume")).toHaveLength(1);
    expect(next.sent.at(-1)).toEqual({ type: "release", intent });
  } finally { session.dispose(); vi.useRealTimers(); }
});

it.each(["outbound", "reply"])("recovers the initial control state after a missing %s without a new viewer", missing => {
  vi.useFakeTimers();
  const channel = new Channel();
  let bound = false;
  let ready = false;
  let mode = "off";
  const send = channel.send.bind(channel);
  channel.send = value => {
    send(value);
    if (!ready && missing === "outbound") return;
    bound = true;
    if (ready) channel.receive({ platform: "windows", mode, state: mode === "off" ? "unavailable" : "ready" });
  };
  const session = new RemoteInputSession(channel as unknown as RTCDataChannel, () => {});
  try {
    expect(channel.sent).toEqual([{ type: "sync" }]);
    channel.receive({ unrelated: true });
    vi.advanceTimersByTime(2_500);
    expect(session.state).toBeNull();
    if (!bound) mode = "ask"; // The host enabled control while there was no return route.
    ready = true;
    vi.advanceTimersByTime(1_000);
    expect(session.state?.mode).toBe(mode);
    const synced = channel.sent.length;
    expect(synced).toBeGreaterThan(1);
    // An explicit off state also finishes the handshake. Later changes are pushed.
    vi.advanceTimersByTime(60_000);
    expect(channel.sent).toEqual(Array.from({ length: synced }, () => ({ type: "sync" })));
    channel.receive({ platform: "windows", mode: "ask", state: "ready" });
    expect(session.state?.mode).toBe("ask");
  } finally { session.dispose(); vi.useRealTimers(); }
});

it.each(["close", "dispose", "silent"])("bounds initial control state retries on %s", end => {
  vi.useFakeTimers();
  const channel = new Channel();
  const session = new RemoteInputSession(channel as unknown as RTCDataChannel, () => {});
  try {
    if (end === "close") channel.close();
    if (end === "dispose") session.dispose();
    vi.advanceTimersByTime(60_000);
    expect(channel.sent).toEqual(Array.from({ length: end === "silent" ? 5 : 1 }, () => ({ type: "sync" })));
    expect(vi.getTimerCount()).toBe(0);
    expect(session.state).toBeNull();
  } finally { session.dispose(); vi.useRealTimers(); }
});

it("keeps a button held until the physical mouse and touch drag have both released it", () => {
  const channel = new Channel();
  const session = new RemoteInputSession(channel as unknown as RTCDataChannel, () => {});
  channel.receive({ platform: "windows", mode: "ask", state: "ready" });
  session.request();
  const intent = channel.sent.at(-1)?.intent, grant = "f".repeat(64);
  channel.receive({ platform: "windows", mode: "ask", state: "active", intent, grant });
  const touch = Symbol("touch");
  const buttonEvent = (down: boolean, source?: symbol) => session.input({ type: "button", button: 0, down, source });
  channel.sent.length = 0;
  buttonEvent(true, touch);
  buttonEvent(true);
  buttonEvent(false);
  expect(channel.sent).toEqual([{ type: "button", button: 0, down: true, grant }]);
  buttonEvent(false, touch);
  expect(channel.sent.at(-1)).toEqual({ type: "button", button: 0, down: false, grant });

  buttonEvent(true);
  buttonEvent(true, touch);
  session.input({ type: "reset" });
  buttonEvent(false, touch);
  buttonEvent(false);
  expect(channel.sent.slice(2)).toEqual([{ type: "button", button: 0, down: true, grant }, { type: "reset", grant }]);
  session.dispose();
});

it("submits a password that fits the request and keeps an oversized draft local", () => {
  const channel = new Channel();
  const session = new RemoteInputSession(channel as unknown as RTCDataChannel, () => {});
  channel.receive({ platform: "windows", mode: "password", state: "ready" });
  const prefix = '編😀"\\'.repeat(200);
  const sample = JSON.stringify({ type: "request", intent: "0".repeat(32), password: prefix });
  const password = prefix + "a".repeat(REMOTE_INPUT_COMMAND_BYTES - new TextEncoder().encode(sample).length);
  expect(session.request(password + "a")).toBe(false);
  expect(channel.sent).toEqual([{ type: "sync" }]);
  expect(session.state).toMatchObject({ state: "ready" });
  expect(session.state?.reason).toBeUndefined();
  expect(session.request(password)).toBe(true);
  expect(session.state?.state).toBe("pending");
  expect(new TextEncoder().encode(JSON.stringify(channel.sent.at(-1))).byteLength).toBe(REMOTE_INPUT_COMMAND_BYTES);
  session.dispose();
});

it("receives capabilities on sync and retains the same grant after a rejected input", () => {
  const channel = new Channel();
  const session = new RemoteInputSession(channel as unknown as RTCDataChannel, () => {});
  const ready = { platform: "windows", mode: "room", state: "ready", capabilities: ["text"], inputFailed: false };
  channel.receive(ready);
  expect(session.state).toEqual(ready);
  expect(channel.sent).toEqual([{ type: "sync" }]);
  session.request();
  const intent = channel.sent.at(-1)?.intent, grant = "f".repeat(64);
  const active = { ...ready, state: "active", intent, grant };
  channel.receive(active);
  session.input({ type: "key", code: "KeyW", down: true });
  const beforeFeedback = channel.sent.length;
  channel.receive({ ...active, inputFailed: true });
  expect(session.state).toMatchObject({ state: "active", grant, intent, inputFailed: true });
  expect(channel.sent).toHaveLength(beforeFeedback);
  session.input({ type: "key", code: "KeyD", down: true });
  expect(channel.sent.at(-1)).toEqual({ type: "key", code: "KeyD", down: true, grant });
  channel.receive(active);
  expect(session.state?.inputFailed).toBe(false);
  expect(session.state?.grant).toBe(grant);
  expect(channel.readyState).toBe("open");
  session.release();
  expect(channel.sent.at(-1)).toEqual({ type: "release", intent });
  session.dispose();
});

it("updates text availability without replacing an active keyboard grant", () => {
  const channel = new Channel();
  const session = new RemoteInputSession(channel as unknown as RTCDataChannel, () => {});
  channel.receive({ platform: "windows", mode: "room", state: "ready", capabilities: ["coPlay"] });
  session.request();
  const intent = channel.sent.at(-1)?.intent, grant = "d".repeat(64);
  const active = { platform: "windows", mode: "room", state: "active", intent, grant };
  for (const enabled of [true, false, true]) {
    channel.receive({ ...active, capabilities: enabled ? ["coPlay", "text"] : ["coPlay"] });
    const before = channel.sent.length;
    session.input({ type: "text", text: "hello" });
    expect(channel.sent.length - before).toBe(enabled ? 1 : 0);
    expect(session.state?.grant).toBe(grant);
  }
  session.dispose();
});

it("keeps keyboard control when optional gamepad support fails for the grant", () => {
  const channel = new Channel(), changed = vi.fn();
  const session = new RemoteInputSession(channel as unknown as RTCDataChannel, changed);
  channel.receive({ platform: "windows", mode: "room", state: "ready", capabilities: ["coPlay", "gamepad"] });
  session.request();
  const intent = channel.sent.at(-1)?.intent, grant = "e".repeat(64);
  const active = { platform: "windows", mode: "room", state: "active", intent, grant };
  const gamepad = { buttons: 0, leftTrigger: 0, rightTrigger: 0, leftX: 0, leftY: 0, rightX: 0, rightY: 0 };
  channel.receive({ ...active, capabilities: ["coPlay", "gamepad", "text"] });
  session.input({ type: "gamepad", gamepad });
  expect(channel.sent.at(-1)).toEqual({ type: "gamepad", gamepad, grant });
  session.input({ type: "key", code: "KeyW", down: true });
  channel.receive({ ...active, capabilities: ["coPlay", "text"], reason: "gamepad" });
  const before = channel.sent.length;
  session.input({ type: "gamepad", gamepad }); session.input({ type: "gamepad-reset" }); session.input({ type: "gamepad-stop" });
  expect(channel.sent).toHaveLength(before);
  session.input({ type: "key", code: "KeyW", down: false });
  session.input({ type: "text", text: "hello" });
  session.input({ type: "reset" });
  expect(channel.sent.slice(before)).toEqual([
    { type: "key", code: "KeyW", down: false, grant }, { type: "text", text: "hello", grant }, { type: "reset", grant },
  ]);
  expect(session.state?.state).toBe("active"); expect(session.state?.grant).toBe(grant);
  session.dispose();
});

it("maps standard gamepads into one negotiated grant and resets on focus loss, unplug and retirement", () => {
  const channel = new Channel();
  const session = new RemoteInputSession(channel as unknown as RTCDataChannel, () => {});
  channel.receive({ platform: "windows", mode: "ask", state: "ready", capabilities: ["coPlay", "gamepad"] });
  session.request();
  const intent = channel.sent.at(-1)?.intent;
  expect(channel.sent.at(-1)).toEqual({ type: "request", intent });
  const grant = "d".repeat(64);
  channel.receive({ platform: "windows", mode: "ask", state: "active", intent, grant, capabilities: ["coPlay", "gamepad"] });
  const beforeInput = channel.sent.length;
  session.input({ type: "key", code: "KeyW", down: true });
  session.input({ type: "button", button: 0, down: true });
  expect(channel.sent.slice(beforeInput)).toEqual([
    { type: "key", code: "KeyW", down: true, grant }, { type: "button", button: 0, down: true, grant },
  ]);

  const axes = [-1, -1, 1, 1];
  const pad = { index: 1, connected: true, mapping: "standard", axes,
    buttons: Array.from({ length: 17 }, (_, index) => ({ pressed: [0, 1, 4, 8, 9, 10, 12].includes(index), value: index === 6 ? .5 : index === 7 ? 1 : 0 })),
  } as unknown as Gamepad;
  let pads: (Gamepad | null)[] = [{ ...pad, index: 0, mapping: "" } as Gamepad, pad];
  let focused = true;
  const page = Object.assign(new EventTarget(), { hidden: false, hasFocus: () => focused });
  const frames = new Map<number, FrameRequestCallback>();
  let sequence = 0;
  const owner = Object.assign(new EventTarget(), { navigator: { getGamepads: () => pads },
    requestAnimationFrame: (frame: FrameRequestCallback) => { frames.set(++sequence, frame); return sequence; },
    cancelAnimationFrame: (id: number) => frames.delete(id),
  });
  const tick = (time: number) => {
    const entry = frames.entries().next().value!;
    frames.delete(entry[0]); entry[1](time);
  };
  const controller = new RemoteGamepad(event => session.input(event), () => {}, owner as unknown as Window, page as unknown as Document);
  try {
    tick(0); tick(17);
    const report = { type: "gamepad", grant, gamepad: { buttons: 0x1713,
      leftTrigger: 128, rightTrigger: 255, leftX: -32768, leftY: -32768, rightX: 32767, rightY: 32767 } };
    expect(channel.sent.slice(-1)).toEqual([report]);
    const afterInitial = channel.sent.length;
    tick(34);
    expect(channel.sent).toHaveLength(afterInitial); // Unchanged steady state waits for 250ms keepalive.
    tick(250);
    expect(channel.sent).toHaveLength(afterInitial + 1);
    expect(channel.sent.at(-1)).toEqual(report);
    // Changing an axis sends immediately on the next 60 Hz tick without waiting for keepalive.
    axes[0] = 0;
    tick(267);
    expect(channel.sent.at(-1)).toMatchObject({ type: "gamepad", grant, gamepad: { leftX: 0 } });
    axes[0] = -1;
    tick(284);
    expect(channel.sent.at(-1)).toEqual(report);
    const beforeSuspend = channel.sent.length;
    channel.receive({ platform: "windows", mode: "ask", state: "suspended", intent, grant, capabilities: ["coPlay", "gamepad"] });
    tick(540);
    expect(channel.sent).toHaveLength(beforeSuspend);
    channel.receive({ platform: "windows", mode: "ask", state: "active", intent, grant, capabilities: ["coPlay", "gamepad"] });
    tick(790);
    expect(channel.sent.at(-1)).toEqual(report);
    focused = false; owner.dispatchEvent(new Event("blur"));
    expect(channel.sent.at(-1)).toEqual({ type: "gamepad-reset", grant });
    expect(frames.size).toBe(0);
    focused = true; owner.dispatchEvent(new Event("focus")); tick(807);
    expect(channel.sent.at(-1)).toEqual(report);
    pads = [];
    owner.dispatchEvent(Object.assign(new Event("gamepaddisconnected"), { gamepad: pad }));
    expect(channel.sent.at(-1)).toEqual({ type: "gamepad-stop", grant });
    tick(824);
    expect(channel.sent.at(-1)).toEqual({ type: "gamepad-stop", grant });
    pads = [pad]; tick(841);
    expect(channel.sent.at(-1)).toEqual(report);
    // Polling also notices a device removed without a Browser event.
    pads = []; tick(858);
    expect(channel.sent.at(-1)).toEqual({ type: "gamepad-stop", grant });
    controller.setTouch(true); controller.setStick(0, 0.25, -0.5); tick(875);
    expect(channel.sent.at(-1)).toMatchObject({ type: "gamepad", gamepad: { leftX: 8192, leftY: -16384, buttons: 0 } });
    controller.setTouch(false);
    expect(channel.sent.at(-1)).toEqual({ type: "gamepad-stop", grant });
    pads = [pad]; tick(892);
    expect(channel.sent.at(-1)).toEqual(report);
    controller.setTouch(true); controller.setStick(0, 0.5, 0);
    const beforeUnplug = channel.sent.length;
    pads = []; tick(909);
    expect(channel.sent.slice(beforeUnplug)).toMatchObject([{ type: "gamepad", gamepad: { leftX: 16384, buttons: 0 } }]);
    page.hidden = true; page.dispatchEvent(new Event("visibilitychange"));
    expect(frames.size).toBe(0);
    channel.receive({ platform: "windows", mode: "ask", state: "suspended", intent, grant, capabilities: ["coPlay", "gamepad"] });
  } finally {
    controller.dispose();
    expect(channel.sent.at(-1)).toEqual({ type: "gamepad-stop", grant });
    session.dispose();
  }
  expect(frames.size).toBe(0);
  expect(channel.sent.at(-1)).toEqual({ type: "release", intent });
  owner.dispatchEvent(new Event("focus"));
  expect(frames.size).toBe(0);
});

it.each(["windows", "darwin", "linux", "future-os"])("keeps the Host platform in local request state (%s)", platform => {
  const channel = new Channel();
  const session = new RemoteInputSession(channel as unknown as RTCDataChannel, () => {});
  session.request();
  expect(channel.sent).toEqual([{ type: "sync" }]);
  expect(remoteInputStateSchema.safeParse({ mode: "ask", state: "ready" }).success).toBe(false);
  channel.receive({ mode: "ask", state: "ready", platform });
  session.request();
  expect(session.state).toMatchObject({ state: "pending", platform });
  session.release();
  expect(session.state).toMatchObject({ state: "ready", platform });
  session.dispose();
});

it("applies extended Host state for the same grant and retires it on unavailable", () => {
  const channel = new Channel(), interrupted = vi.fn();
  const session = new RemoteInputSession(channel as unknown as RTCDataChannel, () => {}, interrupted);
  const ready = { platform: "windows", mode: "ask", state: "ready" };
  channel.receive(ready);
  session.request();
  const intent = channel.sent.at(-1)?.intent, grant = "a".repeat(64);
  const active = { ...ready, state: "active", intent, grant };
  channel.receive(active);
  const key = { type: "key", code: "KeyW", down: true } as const;
  session.input(key);
  const count = channel.sent.length;
  const metadata = { platform: "future-os", reason: "future-detail", extraDetail: true };
  channel.receive({ ...active, ...metadata });
  expect(session.state).toMatchObject({ state: "active", grant, platform: "future-os" });
  session.input(key);
  expect(channel.sent).toHaveLength(count); // The same grant still holds KeyW.

  for (const invalid of [{ state: "future-state" }, { mode: "future-mode" }, { grant: "short" }, { intent: "short" }]) {
    channel.receive({ ...ready, state: "unavailable", ...invalid });
    expect(session.state?.state).toBe("active");
  }
  channel.receive({ ...ready, state: "unavailable", ...metadata });
  expect(session.state?.state).toBe("unavailable");
  expect(session.state?.grant).toBeUndefined();
  expect(interrupted.mock.calls).toEqual([["control-ended"]]);
  session.input({ type: "key", code: "KeyD", down: true });
  expect(channel.sent).toHaveLength(count);
  channel.receive(active);
  expect(channel.sent.at(-1)).toEqual({ type: "release", intent });
  expect(channel.readyState).toBe("open");

  channel.receive(ready);
  session.request();
  const next = channel.sent.at(-1)?.intent;
  expect(next).not.toBe(intent);
  channel.receive({ ...active, intent: next, grant: "b".repeat(64) });
  session.input(key);
  expect(channel.sent.at(-1)).toEqual({ ...key, grant: "b".repeat(64) });
  session.dispose();
});

it("binds input to the current request and retires cancelled or replaced grants", () => {
  const channel = new Channel();
  const session = new RemoteInputSession(channel as unknown as RTCDataChannel, () => {});
  const grant = "a".repeat(64);
  channel.receive({ platform: "windows", mode: "ask", state: "ready" });
  session.request();
  const first = channel.sent.at(-1)?.intent;
  session.release();
  channel.receive({ platform: "windows", mode: "ask", state: "active", intent: first, grant });
  expect(session.state?.state).toBe("ready");
  expect(channel.sent.at(-1)).toEqual({ type: "release", intent: first });
  session.request();
  const second = channel.sent.at(-1)?.intent;
  channel.receive({ platform: "windows", mode: "ask", state: "ready", intent: first });
  expect(session.state?.state).toBe("pending");
  channel.receive({ platform: "windows", mode: "ask", state: "active", intent: second, grant });
  session.input({ type: "key", code: "KeyW", down: true });
  expect(channel.sent.at(-1)).toEqual({ type: "key", code: "KeyW", down: true, grant });
  channel.receive({ platform: "windows", mode: "ask", state: "suspended", intent: second, grant });
  const count = channel.sent.length;
  session.input({ type: "key", code: "KeyD", down: true });
  expect(channel.sent).toHaveLength(count);
  session.input({ type: "reset" });
  expect(channel.sent.at(-1)).toEqual({ type: "reset", grant });
  channel.receive({ platform: "windows", mode: "ask", state: "active", intent: second, grant });
  session.dispose();
  expect(channel.sent.at(-1)).toEqual({ type: "release", intent: second });
  channel.receive({ platform: "windows", mode: "ask", state: "active", intent: second, grant });
  session.input({ type: "key", code: "KeyW", down: true });
  expect(channel.sent.at(-1)).toEqual({ type: "release", intent: second });
  expect(channel.readyState).toBe("open"); // Media owns the channel lifetime.
});

it("maps only visible picture pixels when playback has letterboxing", () => {
  const video = { videoWidth: 1920, videoHeight: 1080,
    style: { objectFit: "contain" }, dataset: {},
    getBoundingClientRect: () => ({ left: 100, top: 50, width: 800, height: 600 }),
  } as HTMLVideoElement;
  expect(picturePoint(video, 500, 350)).toEqual({ x: 0.5, y: 0.5 });
  expect(picturePoint(video, 500, 60)).toBeNull();
  expect(picturePoint(video, 901, 350)).toBeNull();
  video.style.objectFit = "cover";
  expect(picturePoint(video, 500, 350)).toEqual({ x: 0.5, y: 0.5 });
  // Filling this 4:3 player crops the 16:9 picture, it does not stretch input.
  expect(picturePoint(video, 100, 50)?.x).toBeCloseTo(0.125);
  expect(picturePoint(video, 900, 650)?.x).toBeCloseTo(0.875);
  video.style.objectFit = "fill";
  expect(picturePoint(video, 100, 50)).toEqual({ x: 0, y: 0 });
  expect(picturePoint(video, 900, 650)).toEqual({ x: 1, y: 1 });
  expect(picturePoint(video, 300, 500)).toEqual({ x: 0.25, y: 0.75 });
});

it("ends a pending request when its source becomes unavailable, even before the request reaches the Host", () => {
  const channel = new Channel();
  const interrupted = vi.fn();
  const session = new RemoteInputSession(channel as unknown as RTCDataChannel, () => {}, interrupted);
  channel.receive({ platform: "windows", mode: "ask", state: "ready" });
  session.request();
  // Source pause/off can be announced before the Host has seen this intent.
  // It still invalidates the whole endpoint, not just an older request.
  channel.receive({ platform: "windows", mode: "ask", state: "unavailable" });
  expect(session.state?.state).toBe("unavailable");
  channel.receive({ platform: "windows", mode: "ask", state: "ready" });
  session.request();
  channel.receive({ platform: "windows", mode: "off", state: "unavailable", intent: "a".repeat(32) });
  expect(session.state?.mode).toBe("off");
  expect(interrupted.mock.calls).toEqual([["request-ended"], ["request-ended"]]);
  session.dispose();
});

it("distinguishes an unapproved request from a granted control that ends", () => {
  const channel = new Channel();
  const interrupted = vi.fn();
  const session = new RemoteInputSession(channel as unknown as RTCDataChannel, () => {}, interrupted);
  const ready = { platform: "windows", mode: "ask", state: "ready" };
  channel.receive(ready);
  session.request();
  const first = channel.sent.at(-1)?.intent;
  channel.receive({ ...ready, intent: first });
  expect(interrupted.mock.calls).toEqual([["request-not-approved"]]);

  session.request();
  const second = channel.sent.at(-1)?.intent;
  channel.receive({ ...ready, state: "active", intent: second, grant: "a".repeat(64) });
  channel.receive({ ...ready, intent: second });
  expect(interrupted.mock.calls).toEqual([["request-not-approved"], ["control-ended"]]);

  session.request();
  channel.receive({ ...ready, intent: channel.sent.at(-1)?.intent, reason: "future-detail" });
  expect(interrupted.mock.calls.at(-1)).toEqual(["request-ended"]);

  session.request();
  channel.close();
  expect(interrupted.mock.calls).toEqual([["request-not-approved"], ["control-ended"], ["request-ended"], ["request-ended"]]);
  session.dispose();
});

it.each([
  [0, { x: .25, y: .75 }], [90, { x: .25, y: .25 }],
  [180, { x: .75, y: .25 }], [270, { x: .75, y: .75 }],
] as const)("maps rotated picture pixels and relative motion back to source axes (%s掳)", (rotation, shown) => {
  const video = { videoWidth: 1920, videoHeight: 1080,
    style: { objectFit: "fill" }, dataset: { pictureRotation: String(rotation) },
    getBoundingClientRect: () => ({ left: 100, top: 50, width: 800, height: 600 }),
  } as unknown as HTMLVideoElement;
  expect(rotatePicturePoint({ x: .25, y: .75 }, rotation)).toEqual(shown);
  expect(picturePoint(video, 100 + shown.x * 800, 50 + shown.y * 600)).toEqual({ x: .25, y: .75 });
  expect(picturePoint(video, 99, 50)).toBeNull();
  const motion = rotatePictureDelta({ x: .1, y: -.2 }, rotation as VideoRotation);
  expect(rotatePictureDelta(motion, rotation, true)).toEqual({ x: .1, y: -.2 });
  video.style.objectFit = "contain";
  const sideways = rotation === 90 || rotation === 270;
  expect(picturePoint(video, sideways ? 101 : 500, sideways ? 350 : 51)).toBeNull();
  expect(picturePoint(video, 500, 350)).toEqual({ x: .5, y: .5 });
});

it("sends a control password only in the request and follows the App policy after cancellation", () => {
  const channel = new Channel();
  const session = new RemoteInputSession(channel as unknown as RTCDataChannel, () => {});
  channel.receive({ platform: "windows", state: "ready", mode: "password" });
  session.request("temporary-secret");
  const intent = channel.sent.at(-1)?.intent;
  expect(channel.sent.at(-1)).toMatchObject({ type: "request", password: "temporary-secret" });
  channel.receive({ platform: "windows", state: "ready", mode: "password", reason: "password", intent });
  expect(session.state?.reason).toBe("password");
  session.release();
  expect(session.state?.reason).toBeUndefined();
  expect(session.state?.mode).toBe("password");
  session.request("temporary-secret");
  const nextIntent = channel.sent.at(-1)?.intent;
  channel.receive({ platform: "windows", state: "active", mode: "password", intent: nextIntent, grant: "a".repeat(64) });
  session.release();
  expect(session.state?.mode).toBe("password");
  expect(channel.sent.at(-1)).toEqual({ type: "release", intent: nextIntent });
  channel.receive({ platform: "windows", state: "ready", mode: "ask", intent: nextIntent });
  expect(session.state?.mode).toBe("ask");
  session.dispose();
});

it("preserves wheel magnitude and fractions across browser units, only within the current grant", () => {
  const channel = new Channel();
  const session = new RemoteInputSession(channel as unknown as RTCDataChannel, () => {});
  channel.receive({ platform: "windows", mode: "ask", state: "ready" });
  session.request();
  const intent = channel.sent.at(-1)?.intent;
  channel.receive({ platform: "windows", mode: "ask", state: "active", intent, grant: "c".repeat(64) });
  session.scroll(100, 0);
  session.scroll(3, 1);
  session.scroll(1, 2);
  expect(channel.sent.slice(-3).map(event => event.delta)).toEqual([-120, -120, -120]);
  const count = channel.sent.length;
  for (let i = 0; i < 4; i++) session.scroll(0.25, 0);
  expect(channel.sent).toHaveLength(count + 1);
  expect(channel.sent.at(-1)?.delta).toBe(-1);
  session.scroll(-10_000, 0);
  expect(channel.sent.at(-1)?.delta).toBe(1200);
  channel.receive({ platform: "windows", mode: "ask", state: "suspended", intent, grant: "c".repeat(64) });
  const suspendedCount = channel.sent.length;
  session.scroll(100, 0);
  expect(channel.sent).toHaveLength(suspendedCount);
  channel.receive({ platform: "windows", mode: "ask", state: "active", intent, grant: "c".repeat(64) });
  session.scroll(0.75, 0);
  expect(channel.sent).toHaveLength(suspendedCount);
  session.dispose();
});

it("flushes coalesced motion before buttons and discards it when control ends", () => {
  vi.useFakeTimers();
  const channel = new Channel();
  const session = new RemoteInputSession(channel as unknown as RTCDataChannel, () => {});
  const grant = "b".repeat(64);
  try {
    channel.receive({ platform: "windows", mode: "ask", state: "ready" });
    session.request();
    const intent = channel.sent.at(-1)?.intent;
    channel.receive({ platform: "windows", mode: "ask", state: "active", intent, grant });
    session.input({ type: "move", x: 0.2, y: 0.3 });
    session.input({ type: "button", button: 0, down: true });
    session.input({ type: "move", x: 0.7, y: 0.8 });
    session.input({ type: "button", button: 0, down: false });
    expect(channel.sent.slice(-2)).toEqual([
      { type: "move", x: 0.7, y: 0.8, grant },
      { type: "button", button: 0, down: false, grant },
    ]);
    expect(vi.getTimerCount()).toBe(0);
    session.input({ type: "relative", dx: 3, dy: -2 });
    session.input({ type: "relative", dx: 4, dy: 5 });
    vi.advanceTimersByTime(4); // Input does not depend on a rendered frame.
    expect(channel.sent.at(-1)).toEqual({ type: "relative", dx: 7, dy: 3, grant });
    session.input({ type: "move", x: 0.9, y: 0.1 });
    const count = channel.sent.length;
    channel.receive({ platform: "windows", mode: "ask", state: "ready", intent });
    expect(vi.getTimerCount()).toBe(0);
    expect(channel.sent).toHaveLength(count);
  } finally {
    session.dispose();
    vi.useRealTimers();
  }
});

it("sends idle motion immediately and only batches samples inside the send interval", () => {
  vi.useFakeTimers();
  const channel = new Channel();
  const session = new RemoteInputSession(channel as unknown as RTCDataChannel, () => {});
  const grant = "b".repeat(64);
  try {
    channel.receive({ platform: "windows", mode: "ask", state: "ready" });
    session.request();
    const intent = channel.sent.at(-1)?.intent;
    channel.receive({ platform: "windows", mode: "ask", state: "active", intent, grant });
    const before = channel.sent.length;
    session.input({ type: "move", x: .1, y: .2 });
    expect(channel.sent.slice(before)).toEqual([{ type: "move", x: .1, y: .2, grant }]);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1);
    session.input({ type: "move", x: .3, y: .4 });
    vi.advanceTimersByTime(1);
    session.input({ type: "move", x: .5, y: .6 });
    expect(channel.sent).toHaveLength(before + 1);
    vi.advanceTimersByTime(2);
    expect(channel.sent.slice(before)).toEqual([
      { type: "move", x: .1, y: .2, grant }, { type: "move", x: .5, y: .6, grant },
    ]);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(12);
    session.input({ type: "relative", dx: 2, dy: -3 });
    expect(channel.sent.at(-1)).toEqual({ type: "relative", dx: 2, dy: -3, grant });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    session.dispose();
    vi.useRealTimers();
  }
});

it("keeps queued motion and wheel precision across updates to the same active grant", () => {
  vi.useFakeTimers();
  const channel = new Channel();
  const session = new RemoteInputSession(channel as unknown as RTCDataChannel, () => {});
  const grant = "b".repeat(64);
  try {
    channel.receive({ platform: "windows", mode: "room", state: "ready", capabilities: ["coPlay", "text"] });
    session.request();
    const intent = channel.sent.at(-1)?.intent;
    const active = { platform: "windows", mode: "room", state: "active", intent, grant };
    channel.receive({ ...active, capabilities: ["coPlay", "text"] });
    session.input({ type: "move", x: .1, y: .2 });
    session.input({ type: "move", x: .3, y: .4 });
    session.scroll(.5, 0);
    // Another controller joining disables committed text, not this player's motion.
    channel.receive({ ...active, capabilities: ["coPlay"] });
    vi.advanceTimersByTime(4);
    expect(channel.sent.at(-1)).toEqual({ type: "move", x: .3, y: .4, grant });
    session.scroll(.5, 0);
    expect(channel.sent.at(-1)).toEqual({ type: "wheel", delta: -1, grant });
    // Suspension still discards motion and precision belonging to the old activity.
    session.input({ type: "move", x: .9, y: .9 });
    const beforeSuspend = channel.sent.length;
    channel.receive({ ...active, state: "suspended", capabilities: ["coPlay"] });
    vi.advanceTimersByTime(4);
    expect(channel.sent).toHaveLength(beforeSuspend);
    channel.receive({ ...active, capabilities: ["coPlay"] });
    session.scroll(.75, 0);
    expect(channel.sent).toHaveLength(beforeSuspend);
  } finally {
    session.dispose();
    vi.useRealTimers();
  }
});

it.each([
  { rotation: 0 as const, bounds: { left: 200, top: 150, width: 400, height: 300 },
    gutter: { x: 180, y: 300 }, inside: { x: 240, y: 300 } },
  { rotation: 90 as const, bounds: { left: 200, top: 100 / 3, width: 400, height: 1600 / 3 },
    gutter: { x: 400, y: 20 }, inside: { x: 400, y: 260 / 3 } },
])("rejects cover pixels clipped by a zoomed video box at $rotation degrees", ({ rotation, bounds, gutter, inside }) => {
  // A 1920x1080 source covers an 800x600 cell, then local zoom shrinks it to 0.5x.
  // object-fit clips the fitted source to the video box before the CSS transform.
  const video = { videoWidth: 1920, videoHeight: 1080,
    style: { objectFit: "cover" }, dataset: { pictureRotation: String(rotation) },
    getBoundingClientRect: () => bounds,
  } as unknown as HTMLVideoElement;
  expect(picturePoint(video, gutter.x, gutter.y)).toBeNull();
  const point = picturePoint(video, inside.x, inside.y);
  expect(point?.x).toBeCloseTo(.2); expect(point?.y).toBeCloseTo(.5);
});

it("exchanges sync and ready packets with the Native input cipher", async () => {
  const epoch = "0123456789abcdef0123456789abcdef";
  const secret = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
  const sent = vi.fn();
  const channel = new EncryptedInput({ endpointId: "a".repeat(32), secret }, { sent: 0n }, sent, epoch);
  const nonce = vi.spyOn(crypto, "getRandomValues").mockImplementationOnce(bytes => {
    (bytes as Uint8Array).set(Array.from({ length: 12 }, (_, i) => 32 + i));
    return bytes;
  });
  try {
    channel.send('{"type":"sync"}');
    await vi.waitFor(() => expect(sent).toHaveBeenCalledWith({
      id: "a".repeat(32), epoch, data: fixture.packet,
    }));
  } finally {
    nonce.mockRestore();
  }
  const message = new Promise<string>(resolve => {
    channel.addEventListener("message", event => resolve((event as MessageEvent<string>).data), { once: true });
  });
  // Captured from Native Cipher::seal with the same synthetic key and epoch.
  channel.receive(fixture.reply);
  expect(remoteInputStateSchema.parse(JSON.parse(await message))).toMatchObject(fixture.state);
});

it.each(["physical release", "touch release", "expired tap", "retired grant"] as const)(
  "sends only the current gamepad state after backpressure (%s)", scenario => {
    const channel = new Channel();
    const session = new RemoteInputSession(channel as unknown as RTCDataChannel, () => {});
    const ready = { platform: "windows", mode: "ask", state: "ready", capabilities: ["gamepad"] };
    channel.receive(ready);
    session.request();
    const grant = "e".repeat(64);
    channel.receive({ ...ready, state: "active", intent: channel.sent.at(-1)?.intent, grant });
    const physical = { index: 0, connected: true, mapping: "standard", buttons: [{ pressed: true, value: 1 }], axes: [1, 0, 0, 0] };
    let frame: FrameRequestCallback | undefined;
    const owner = Object.assign(new EventTarget(), {
      navigator: { getGamepads: () => scenario === "physical release" ? [physical] : [] },
      requestAnimationFrame: (next: FrameRequestCallback) => { frame = next; return 1; },
      cancelAnimationFrame: () => { frame = undefined; },
    });
    const page = Object.assign(new EventTarget(), { hidden: false, hasFocus: () => true, defaultView: owner });
    const pad = new RemoteGamepad(event => session.input(event), () => {}, owner as unknown as Window, page as unknown as Document);
    const tick = (time: number) => { const next = frame!; frame = undefined; next(time); };
    try {
      if (scenario !== "physical release") {
        pad.setTouch(true);
        if (scenario !== "expired tap") pad.setButton(0, true);
      }
      channel.bufferedAmount = 2048;
      tick(0);
      expect(channel.sent.at(-1)).toMatchObject({ type: "gamepad", gamepad: { buttons: scenario === "expired tap" ? 0 : 1 } });
      channel.sent.length = 0;
      channel.bufferedAmount = 2049;
      physical.buttons[0].pressed = false;
      physical.axes[0] = 0;
      if (scenario === "expired tap") pad.setButton(0, true);
      pad.setButton(0, false);
      tick(17);
      expect(channel.sent).toEqual([]);
      if (scenario === "retired grant") {
        session.release();
        expect(channel.sent.at(-1)?.type).toBe("release");
        channel.sent.length = 0;
      }
      channel.bufferedAmount = 0;
      tick(34);
      if (scenario === "retired grant") {
        tick(300);
        expect(channel.sent).toEqual([]);
      } else if (scenario === "expired tap") {
        tick(300);
        expect(channel.sent.length).toBeGreaterThan(0);
        for (const report of channel.sent) expect(report).toMatchObject({ type: "gamepad", grant, gamepad: { buttons: 0 } });
      } else {
        // A dropped neutral sample must not wait for the idle keepalive.
        expect(channel.sent).toHaveLength(1);
        expect(channel.sent[0]).toMatchObject({ type: "gamepad", grant, gamepad: { buttons: 0, leftX: 0 } });
      }
    } finally {
      pad.dispose();
      session.dispose();
    }
  },
);

it("drops redundant gamepad ticks under backpressure without closing the session", () => {
  const channel = new Channel();
  const session = new RemoteInputSession(channel as unknown as RTCDataChannel, () => {});
  const grant = "e".repeat(64);
  try {
    channel.receive({ platform: "windows", mode: "ask", state: "ready", capabilities: ["coPlay", "gamepad"] });
    session.request();
    const intent = channel.sent.at(-1)?.intent;
    channel.receive({ platform: "windows", mode: "ask", state: "active", intent, grant, capabilities: ["coPlay", "gamepad"] });
    const gamepad = { buttons: 1, leftTrigger: 0, rightTrigger: 0, leftX: 1000, leftY: 0, rightX: 0, rightY: 0 };
    channel.bufferedAmount = 3000;
    const before = channel.sent.length;
    session.input({ type: "gamepad", gamepad });
    expect(channel.sent).toHaveLength(before);
    expect(channel.readyState).toBe("open");
    expect(session.state?.state).toBe("active");
    // Reset/stop control edges still send and the next gamepad snapshot resumes once drained.
    session.input({ type: "gamepad-reset" });
    expect(channel.sent.at(-1)).toEqual({ type: "gamepad-reset", grant });
    channel.bufferedAmount = 0;
    session.input({ type: "gamepad", gamepad });
    expect(channel.sent.at(-1)).toEqual({ type: "gamepad", gamepad, grant });
  } finally {
    session.dispose();
  }
});

it("unknown capabilities do not hide known controls or admit invalid state", () => {
  const state = {state: "ready", mode: "ask", platform: "windows"};
  const capabilities = [...Array.from({length: 17}, (_, i) => "future-" + i), "a".repeat(40), "text"];
  expect(inputFrameFits(JSON.stringify({...state, capabilities}))).toBe(true);
  const parsed = remoteInputStateSchema.parse({...state, capabilities});
  expect(remoteTextAvailable(parsed)).toBe(true);
  expect(remoteGamepadAvailable(parsed)).toBe(false);
  for (const wrong of [false, [""], [1]]) expect(remoteInputStateSchema.safeParse({...state, capabilities: wrong}).success).toBe(false);
});
