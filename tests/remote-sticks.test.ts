import { expect, test } from "vitest";
import { RemoteGamepad } from "../src/client/remote-control/gamepad";
import { PadOutput } from "../src/client/remote-control/pad-output";
import { StickMouse } from "../src/client/remote-control/stick-mouse";
import type { RemoteInputEvent } from "../src/client/remote-control/input-session";

function animationClock() {
  let callback: FrameRequestCallback | undefined;
  return {
    requestAnimationFrame(next: FrameRequestCallback) { callback = next; return 1; },
    cancelAnimationFrame() { callback = undefined; },
    advance(time: number) {
      const current = callback;
      callback = undefined;
      current?.(time);
    },
  };
}

test("releasing one virtual gamepad stick preserves the other stick", () => {
  const clock = animationClock();
  const owner = Object.assign(new EventTarget(), clock, { navigator: {} }) as unknown as Window;
  const page = Object.assign(new EventTarget(), { hidden: false, hasFocus: () => true }) as unknown as Document;
  const events: RemoteInputEvent[] = [];
  const pad = new RemoteGamepad(event => { events.push(event); return true; }, () => {}, owner, page);
  pad.setTouch(true);
  pad.setStick(0, 1, 0);
  pad.setStick(2, 0, -1);
  clock.advance(100);
  expect(events.at(-1)).toMatchObject({ type: "gamepad", gamepad: { leftX: 32767, rightY: -32768 } });
  pad.setStick(2, 0, 0);
  clock.advance(120);
  expect(events.at(-1)).toMatchObject({ type: "gamepad", gamepad: { leftX: 32767, rightY: 0 } });
  pad.dispose();
});

function onScreen() {
  const clock = animationClock();
  const owner = Object.assign(new EventTarget(), clock, { navigator: {} }) as unknown as Window;
  const page = Object.assign(new EventTarget(), { hidden: false, hasFocus: () => true }) as unknown as Document;
  const events: RemoteInputEvent[] = [];
  const input = (event: RemoteInputEvent) => { events.push(event); return true; };
  const gamepad = new RemoteGamepad(input, () => {}, owner, page);
  gamepad.setTouch(true);
  const output = new PadOutput(input, () => gamepad, (dx, dy) => input({ type: "relative", dx, dy }), clock);
  return { clock, events, gamepad, output, owner };
}
const neutral = { buttons: 0, leftTrigger: 0, rightTrigger: 0, leftX: 0, leftY: 0, rightX: 0, rightY: 0 };

test("the on-screen gamepad keeps its buttons and triggers held when the last stick is released", () => {
  const { clock, events, gamepad, output } = onScreen();
  output.direct("left-stick", 1, 0);
  output.press(2, "button:0");
  output.press(3, "button:7");
  clock.advance(100);
  const held = { buttons: 1 | 1 << 7, rightTrigger: 255 };
  expect(events.at(-1)).toMatchObject({ type: "gamepad", gamepad: { ...held, leftX: 32767 } });
  output.direct("left-stick", 0, 0);
  clock.advance(120);
  expect(events.at(-1)).toMatchObject({ type: "gamepad", gamepad: { ...held, leftX: 0 } });
  output.release(3); output.release(2);
  clock.advance(140);
  expect(events.at(-1)).toEqual({ type: "gamepad", gamepad: neutral });
  gamepad.dispose();
});

test("a press that begins and ends between two reports still reaches the game once", () => {
  const { clock, events, gamepad, output } = onScreen();
  clock.advance(100);
  events.length = 0;
  output.press(1, "button:3"); output.release(1);
  clock.advance(120);
  clock.advance(140);
  clock.advance(160);
  expect(events).toEqual([{ type: "gamepad", gamepad: { ...neutral, buttons: 8 } }, { type: "gamepad", gamepad: neutral }]);
  gamepad.dispose();
});

test("a second finger on the same button holds it after the first lifts", () => {
  const { clock, events, gamepad, output } = onScreen();
  output.press(1, "button:1"); output.press(2, "button:1");
  output.release(1);
  clock.advance(100);
  clock.advance(120);
  expect(events.at(-1)).toMatchObject({ gamepad: { buttons: 2 } });
  output.release(2);
  clock.advance(140);
  expect(events.at(-1)).toMatchObject({ gamepad: { buttons: 0 } });
  gamepad.dispose();
});

test("the on-screen gamepad is found by a game before its first press and leaves when it is hidden", () => {
  const { clock, events, gamepad, output } = onScreen();
  clock.advance(100);
  clock.advance(400);
  expect(events).toEqual(Array(2).fill({ type: "gamepad", gamepad: neutral }));
  output.press(1, "button:0");
  gamepad.setTouch(false);
  clock.advance(420);
  expect(events.at(-1)).toEqual({ type: "gamepad-stop" });
  gamepad.setTouch(true);
  clock.advance(440);
  expect(events.at(-1)).toEqual({ type: "gamepad", gamepad: neutral });
  gamepad.dispose();
});

test("leaving the page lets go of the on-screen gamepad, and a finger still down presses nothing on return", () => {
  const { clock, events, gamepad, output, owner } = onScreen();
  output.press(1, "button:0");
  output.direct("dpad", 1, 0);
  clock.advance(100);
  expect(events.at(-1)).toMatchObject({ gamepad: { buttons: 1 | 1 << 15 } });
  owner.dispatchEvent(new Event("blur"));
  expect(events.at(-1)).toEqual({ type: "gamepad-reset" });
  owner.dispatchEvent(new Event("focus"));
  clock.advance(120);
  expect(events.at(-1)).toEqual({ type: "gamepad", gamepad: neutral });
  gamepad.dispose();
});

test("keys, chords and mouse buttons on the pad belong to the finger that holds them", () => {
  const { events, gamepad, output } = onScreen();
  const seen = () => events.splice(0).map(event => event.type === "key" ? `${event.code} ${event.down}` : event.type === "button" ? `mouse ${event.button} ${event.down}` : event.type);
  output.press(1, "ControlLeft+KeyC");
  output.press(2, "mouse:0");
  expect(seen()).toEqual(["ControlLeft true", "KeyC true", "mouse 0 true"]);
  // One finger slides onto the next key.
  output.press(1, "KeyE");
  expect(seen()).toEqual(["KeyC false", "ControlLeft false", "KeyE true"]);
  output.direct("arrows", 0, -1);
  output.reset();
  expect(seen()).toEqual(["ArrowUp true", "mouse 0 false", "KeyE false", "ArrowUp false"]);
  gamepad.dispose();
});

test("native deactivation clears held virtual input while DOM focus stays true", () => {
  const clock = animationClock();
  const owner = Object.assign(new EventTarget(), clock, { navigator: {}, piikNativeActive: true }) as unknown as Window;
  const page = Object.assign(new EventTarget(), { defaultView: owner, hidden: false, hasFocus: () => true }) as unknown as Document;
  const events: RemoteInputEvent[] = [];
  const pad = new RemoteGamepad(event => { events.push(event); return true; }, () => {}, owner, page);
  pad.setTouch(true);
  pad.setStick(0, 1, 0);
  clock.advance(100);
  owner.piikNativeActive = false;
  owner.dispatchEvent(new Event("piik-window-activity"));
  expect(events.map(event => event.type)).toEqual(["gamepad", "gamepad-reset"]);
  pad.setStick(2, 0, 1);
  clock.advance(120);
  expect(events).toHaveLength(2);
  owner.piikNativeActive = true;
  owner.dispatchEvent(new Event("piik-window-activity"));
  clock.advance(140);
  expect(events.at(-1)).toMatchObject({ type: "gamepad", gamepad: { leftX: 0, rightY: 0 } });
  pad.setStick(2, 0, 1);
  clock.advance(160);
  expect(events.at(-1)).toMatchObject({ type: "gamepad", gamepad: { leftX: 0, rightY: 32767 } });
  pad.dispose();
});

test("mouse movement uses elapsed time and stops on neutral", () => {
  function moveForOneSecond(interval: number) {
    const clock = animationClock();
    let distance = 0;
    const stick = new StickMouse(dx => { distance += dx; }, clock);
    stick.set(1, 0);
    for (let time = 0; time <= 1000; time += interval) clock.advance(time);
    const moved = distance;
    stick.set(0, 0);
    clock.advance(1020);
    expect(distance).toBe(moved);
    return moved;
  }

  expect(moveForOneSecond(10)).toBe(900);
  expect(moveForOneSecond(20)).toBe(900);
});

test("screen keyboard suppresses physical reports while the on-screen gamepad remains available", () => {
  const clock = animationClock();
  const physical = {
    index: 0, connected: true, mapping: "standard",
    buttons: [{ pressed: true, value: 1 }], axes: [-1, 0, 0, 0],
  };
  let reads = 0;
  const owner = Object.assign(new EventTarget(), clock, {
    navigator: { getGamepads() { reads++; return [physical]; } },
  }) as unknown as Window;
  const page = Object.assign(new EventTarget(), { hidden: false, hasFocus: () => true }) as unknown as Document;
  const events: RemoteInputEvent[] = [];
  const connections: boolean[] = [];
  const input = (event: RemoteInputEvent) => { events.push(event); return true; };
  const changed = (connected: boolean) => connections.push(connected);
  const disconnect = () => owner.dispatchEvent(Object.assign(new Event("gamepaddisconnected"), { gamepad: physical }));

  const before = new RemoteGamepad(input, changed, owner, page);
  clock.advance(100);
  expect(events.at(-1)).toMatchObject({ type: "gamepad", gamepad: { buttons: 1, leftX: -32768 } });
  before.dispose();
  expect(events.slice(-2)).toEqual([{ type: "gamepad-reset" }, { type: "gamepad-stop" }]);
  expect(connections).toEqual([true, false]);

  events.length = 0;
  const keyboard = new RemoteGamepad(input, changed, owner, page, false);
  clock.advance(120);
  expect(events).toEqual([]);
  keyboard.setTouch(true);
  keyboard.setStick(0, 1, 0);
  physical.connected = false;
  disconnect();
  clock.advance(140);
  physical.connected = true;
  clock.advance(160);
  expect(reads).toBe(1);
  expect(connections).toEqual([true, false]);
  expect(events).toHaveLength(1);
  clock.advance(400);
  expect(reads).toBe(1);
  expect(events).toEqual(Array(2).fill({
    type: "gamepad",
    gamepad: { buttons: 0, leftTrigger: 0, rightTrigger: 0, leftX: 32767, leftY: 0, rightX: 0, rightY: 0 },
  }));
  keyboard.dispose();
  expect(events.slice(-2)).toEqual([{ type: "gamepad-reset" }, { type: "gamepad-stop" }]);

  events.length = 0;
  const after = new RemoteGamepad(input, changed, owner, page);
  after.setTouch(true);
  after.setStick(2, 0, 1);
  clock.advance(180);
  // Both controllers of one player act as one.
  expect(events.at(-1)).toMatchObject({ type: "gamepad", gamepad: { buttons: 1, leftX: -32768, rightY: 32767 } });
  events.length = 0;
  physical.connected = false;
  disconnect();
  clock.advance(200);
  expect(events).toEqual([{ type: "gamepad", gamepad: { ...neutral, rightY: 32767 } }]);
  expect(connections).toEqual([true, false, true, false]);

  physical.connected = true;
  clock.advance(220);
  expect(events.at(-1)).toMatchObject({ type: "gamepad", gamepad: { buttons: 1, rightY: 32767 } });
  events.length = 0;
  after.clearTouch();
  after.setCapture(true, false);
  clock.advance(240);
  expect(events).toEqual([{ type: "gamepad", gamepad: neutral }]);
  after.setTouch(false);
  expect(events.at(-1)).toEqual({ type: "gamepad-stop" });
  after.dispose();
});

test("an input reset clears virtual axes while the collector stays active", () => {
  const clock = animationClock();
  const owner = Object.assign(new EventTarget(), clock, { navigator: {} }) as unknown as Window;
  const page = Object.assign(new EventTarget(), { hidden: false, hasFocus: () => true }) as unknown as Document;
  const events: RemoteInputEvent[] = [];
  const pad = new RemoteGamepad(event => { events.push(event); return true; }, () => {}, owner, page);
  pad.setTouch(true);
  pad.setStick(0, 1, 0);
  clock.advance(100);
  expect(events.at(-1)).toMatchObject({ type: "gamepad", gamepad: { leftX: 32767 } });
  pad.clearTouch();
  clock.advance(120);
  expect(events.at(-1)).toEqual({ type: "gamepad", gamepad: neutral });
  pad.setStick(2, 0, -1);
  clock.advance(140);
  expect(events.at(-1)).toMatchObject({ type: "gamepad", gamepad: { leftX: 0, rightY: -32768 } });
  pad.dispose();
});
