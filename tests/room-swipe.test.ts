import { expect, it, vi } from "vitest";
import { observeRoomSwipe } from "../src/client/pages/room-workspace/room-swipe";

class Surface {
  constructor(readonly selector = "", readonly parentElement: Surface | null = null) {}
  closest(selectors: string): Surface | null {
    return selectors.split(/,\s*/).includes(this.selector) ? this : this.parentElement?.closest(selectors) ?? null;
  }
}

const finger = (clientX: number, clientY = 200, identifier = 1) => ({ clientX, clientY, identifier });

function fixture() {
  const view = { Element: Surface, innerWidth: 400, innerHeight: 800, getComputedStyle: (node: Surface) => node };
  const shell = Object.assign(new EventTarget(), { ownerDocument: { defaultView: view } });
  const swipe = vi.fn();
  const stop = observeRoomSwipe(shell as unknown as HTMLElement, swipe);
  // Node's EventTarget has no bubbling. Deliver a descendant's touch at the shell.
  function fire(type: string, target: object, time: number, touches: ReturnType<typeof finger>[], changedTouches: typeof touches = []) {
    const event = Object.assign(new Event(type, { cancelable: true }), { touches, changedTouches });
    Object.defineProperties(event, { target: { value: target }, timeStamp: { value: time } });
    expect(shell.dispatchEvent(event)).toBe(true);
  }
  const start = (target: object, ...touches: ReturnType<typeof finger>[]) => fire("touchstart", target, 0, touches);
  const end = (touch = finger(280), time = 200) => fire("touchend", shell, time, [], [touch]);
  return { start, end, cancel: () => fire("touchcancel", shell, 100, []), swipe, stop };
}

it("reports the starting pane and direction, including touches on text", () => {
  const { start, end, swipe, stop } = fixture();
  start(new Surface(), finger(200));
  end();
  start({ parentElement: new Surface("span", new Surface("#c3-room-list")) }, finger(200));
  end(finger(120));
  start(new Surface("#c3-companion"), finger(200));
  end();
  expect(swipe.mock.calls).toEqual([
    [{ from: "room", toward: "right" }], [{ from: "rooms", toward: "left" }], [{ from: "panel", toward: "right" }],
  ]);
  stop();
});

it("abandons cancelled and multi-finger gestures and detaches during a swipe", () => {
  const { start, end, cancel, swipe, stop } = fixture();
  const room = new Surface();
  start(room, finger(200)); cancel(); end();
  start(room, finger(200)); start(room, finger(200), finger(220, 200, 2)); end();
  start(room, finger(200)); end(finger(280, 200, 2));
  start(room, finger(200)); stop(); end();
  start(room, finger(200)); end();
  expect(swipe).not.toHaveBeenCalled();
});

it("leaves system edges, slow drags, short touches and vertical scrolling alone", () => {
  const { start, end, swipe, stop } = fixture();
  const room = new Surface();
  for (const x of [10, 390]) { start(room, finger(x)); end(finger(200)); }
  start(room, finger(200, 790)); end(finger(280, 790));
  start(room, finger(200)); end(finger(280), 800);
  start(room, finger(200)); end(finger(230));
  start(room, finger(200)); end(finger(280, 300));
  expect(swipe).not.toHaveBeenCalled();
  stop();
});

it("leaves controls, remote input and horizontally scrolling ancestors in charge", () => {
  const { start, end, swipe, stop } = fixture();
  for (const selector of ["input", "textarea", "select", "[contenteditable]", "[draggable=true]", "[popover]", "dialog", ".c3-monitor"]) {
    start(new Surface("span", new Surface(selector)), finger(200));
    end();
  }
  const list = Object.assign(new Surface(), { clientWidth: 300, scrollWidth: 500, overflowX: "auto" });
  start(new Surface("span", list), finger(200)); end();
  expect(swipe).not.toHaveBeenCalled();
  list.scrollWidth = list.clientWidth;
  start(new Surface("span", list), finger(200)); end();
  expect(swipe).toHaveBeenCalledOnce();
  stop();
});
