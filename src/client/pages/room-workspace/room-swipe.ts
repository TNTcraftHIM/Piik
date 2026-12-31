import { SWIPE_DISTANCE_PX } from "../../ui/control-timing";
import { openLayerNames } from "../../ui/layer-history";

/** A recognized swipe: the pane it began in and the way the finger travelled. */
export interface RoomSwipe {
  from: "room" | "rooms" | "panel";
  toward: "left" | "right";
}

/** A swipe is a flick; a slower touch is reading, selecting or a held press. */
const SWIPE_TIME = 600;
/** The screen's edges belong to the system's back and home gestures; a touch that begins there is the system's. */
const SYSTEM_EDGE = 32;
/** What reads a touch's movement itself, such as fields, sliders, the stage and its remote control, or lies over the room. */
const OWN_GESTURES = "input, textarea, select, [contenteditable], [draggable=true], [popover], dialog, .c3-monitor, .c3-site-bar, .c3-personal";

function horizontal(dx: number, dy: number): boolean {
  return Math.abs(dx) > 2 * Math.abs(dy);
}

/** Reports a clear one-finger horizontal swipe in a phone's room. */
export function observeRoomSwipe(shell: HTMLElement, onSwipe: (swipe: RoomSwipe) => void) {
  const view = shell.ownerDocument.defaultView!;
  let start: { touch: Touch; time: number; from: RoomSwipe["from"] } | undefined;
  const begin = (event: TouchEvent) => {
    start = undefined;
    const touch = event.touches[0];
    if (event.touches.length !== 1 || !touch || (view.visualViewport?.scale ?? 1) > 1) return;
    // A touch beside a menu or a dialog belongs to it. Only the room's own drawers take swipes while open.
    if (openLayerNames(shell.ownerDocument).includes("")) return;
    if (touch.clientX < SYSTEM_EDGE || touch.clientX > view.innerWidth - SYSTEM_EDGE || touch.clientY > view.innerHeight - SYSTEM_EDGE) return;
    // A touch on text may name the text itself; its element is what the finger is on.
    const touched = event.target as Node;
    const target = touched instanceof view.Element ? touched : touched.parentElement;
    if (!target || target.closest(OWN_GESTURES)) return;
    // A list that scrolls sideways takes a sideways swipe as its own.
    for (let node: Element | null = target; node && node !== shell; node = node.parentElement) {
      if (node.scrollWidth > node.clientWidth && /auto|scroll/.test(view.getComputedStyle(node).overflowX)) return;
    }
    start = { touch, time: event.timeStamp, from: target.closest("#c3-room-list") ? "rooms" : target.closest("#c3-companion") ? "panel" : "room" };
  };
  // A drawer already consumes one history entry when it closes. Claim a
  // rightward drag here before the browser starts a second Back navigation.
  const move = (event: TouchEvent) => {
    if (start?.from !== "panel" || shell.hasAttribute("data-panel-below")) return;
    const touch = event.touches[0];
    if (!touch || event.touches.length !== 1 || touch.identifier !== start.touch.identifier
      || event.timeStamp - start.time > SWIPE_TIME) {
      start = undefined;
      return;
    }
    const dx = touch.clientX - start.touch.clientX, dy = touch.clientY - start.touch.clientY;
    if (Math.abs(dy) > Math.abs(dx)) start = undefined;
    else if (dx > 0 && horizontal(dx, dy) && event.cancelable) event.preventDefault();
  };
  const end = (event: TouchEvent) => {
    const began = start;
    start = undefined;
    const touch = began && Array.from(event.changedTouches).find(item => item.identifier === began.touch.identifier);
    if (!began || !touch || event.touches.length || event.timeStamp - began.time > SWIPE_TIME) return;
    const dx = touch.clientX - began.touch.clientX, dy = touch.clientY - began.touch.clientY;
    if (Math.abs(dx) >= SWIPE_DISTANCE_PX && horizontal(dx, dy)) onSwipe({ from: began.from, toward: dx > 0 ? "right" : "left" });
  };
  const cancel = () => { start = undefined; };
  const listening = new AbortController();
  const options = { passive: true, signal: listening.signal };
  shell.querySelector<HTMLElement>("#c3-companion")?.addEventListener("touchmove", move, { passive: false, signal: listening.signal });
  shell.addEventListener("touchstart", begin, options);
  shell.addEventListener("touchend", end, options);
  shell.addEventListener("touchcancel", cancel, options);
  return () => listening.abort();
}
