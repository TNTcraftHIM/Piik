/** A recognized swipe: the pane it began in and the way the finger travelled. */
export interface RoomSwipe {
  from: "room" | "rooms" | "panel";
  toward: "left" | "right";
}

/** The least travel that makes a swipe, as for the phone sheets' downward dismissal. */
const SWIPE_DISTANCE = 60;
/** A swipe is a flick; a slower touch is reading, selecting or a held press. */
const SWIPE_TIME = 600;
/** The screen's edges belong to the system's back and home gestures; a touch that begins there is the system's. */
const SYSTEM_EDGE = 32;
/** What reads a touch's movement itself, such as fields, sliders, the stage and its remote control, or opens over the room. */
const OWN_GESTURES = "input, textarea, select, [contenteditable], [draggable=true], [popover], dialog, .c3-monitor, .c3-site-bar, .c3-personal";

/** Reports a clear one-finger horizontal swipe in a phone's room. It only watches: scrolling, taps and the system's
    gestures go on as before, and the buttons stay the way to every pane. */
export function observeRoomSwipe(shell: HTMLElement, onSwipe: (swipe: RoomSwipe) => void) {
  const view = shell.ownerDocument.defaultView!;
  let start: { touch: Touch; time: number; from: RoomSwipe["from"] } | undefined;
  const begin = (event: TouchEvent) => {
    start = undefined;
    const touch = event.touches[0];
    if (event.touches.length !== 1 || !touch || (view.visualViewport?.scale ?? 1) > 1) return;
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
  const end = (event: TouchEvent) => {
    const began = start;
    start = undefined;
    const touch = began && Array.from(event.changedTouches).find(item => item.identifier === began.touch.identifier);
    if (!began || !touch || event.touches.length || event.timeStamp - began.time > SWIPE_TIME) return;
    const dx = touch.clientX - began.touch.clientX, dy = touch.clientY - began.touch.clientY;
    if (Math.abs(dx) >= SWIPE_DISTANCE && Math.abs(dx) > 2 * Math.abs(dy)) onSwipe({ from: began.from, toward: dx > 0 ? "right" : "left" });
  };
  const cancel = () => { start = undefined; };
  const listening = new AbortController();
  const options = { passive: true, signal: listening.signal };
  shell.addEventListener("touchstart", begin, options);
  shell.addEventListener("touchend", end, options);
  shell.addEventListener("touchcancel", cancel, options);
  return () => listening.abort();
}
