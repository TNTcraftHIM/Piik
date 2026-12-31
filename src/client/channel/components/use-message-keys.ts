import { useRef, type FocusEvent, type KeyboardEvent, type RefObject } from "react";

const MESSAGES = ".c3-message[tabindex]";
/** The button above the messages. Earlier messages load as the log is scrolled up, so it matters once that has failed. */
const EARLIER = ".c3-history-more .lr-btn";
const CONTROLS = "a[href], button:not(:disabled, [tabindex='-1'])";

const stopOf = (target: EventTarget | null) => (target as Element | null)?.closest<HTMLElement>(`${MESSAGES}, ${EARLIER}`) ?? null;

/**
 * Makes the message log one stop of the Tab order, with the keys Slack documents: Up and Down move between messages,
 * and Tab moves through the links and buttons of the message in use, then on to what follows the log.
 * @param reading where the reader has scrolled to; entering the log by keyboard never moves it.
 */
export function useMessageKeys(log: RefObject<HTMLElement | null>, reading: RefObject<{ position: number }>) {
  /** The message in use. Where the page itself moves the focus, this and the place come first. */
  const inUse = useRef<HTMLElement | null>(null);
  /** Whether the keyboard brought the focus here. After a press, the arrow keys scroll as they do anywhere. */
  const byKeyboard = useRef(false);
  /** Stands after the messages: Tab goes on from here. */
  const end = useRef<HTMLDivElement>(null);
  const messages = () => [...log.current!.querySelectorAll<HTMLElement>(MESSAGES)];
  function onFocus(event: FocusEvent<HTMLElement>) {
    const stop = stopOf(event.target);
    if (!stop) return;
    byKeyboard.current = event.target.matches(":focus-visible");
    // Tab enters at the oldest message or at the last button of the newest, wherever the reader is.
    if (byKeyboard.current && !stopOf(event.relatedTarget)) {
      const node = log.current!;
      node.scrollTop = reading.current.position;
      const view = node.getBoundingClientRect();
      const shown = messages().filter(row => {
        const { top, bottom } = row.getBoundingClientRect();
        return bottom > view.top && top < view.bottom;
      });
      const entry = shown.find(row => row === inUse.current) ?? shown.at(-1);
      if (entry && entry !== stop) { entry.focus({ preventScroll: true }); return; }
    }
    inUse.current = stop;
  }
  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    const { key, shiftKey, target } = event, stop = stopOf(target);
    if (!stop || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || (target as Element).closest(":popover-open")) return;
    if (key === "Tab") {
      const last = [...stop.querySelectorAll<HTMLElement>(CONTROLS)].filter(control => control.getClientRects().length).at(-1) ?? stop;
      // The browser goes on from the edge of the log.
      if (target === (shiftKey ? stop : last)) (shiftKey ? log : end).current?.focus({ preventScroll: true });
      return;
    }
    if (key !== "ArrowUp" && key !== "ArrowDown" || shiftKey || !byKeyboard.current) return;
    const up = key === "ArrowUp", node = log.current!, rows = messages();
    const next = rows[rows.indexOf(stop) + (up ? -1 : 1)]
      ?? (up && node.scrollTop < 1 ? node.querySelector<HTMLElement>(`${EARLIER}:not(:disabled, [aria-disabled="true"])`) : null);
    const view = node.getBoundingClientRect(), row = stop.getBoundingClientRect();
    // Without a next one, or while the rest of a long message is out of view, the log scrolls.
    if (!next || (up ? row.top < view.top - 1 : row.bottom > view.bottom + 1)) return;
    event.preventDefault();
    next.focus();
  }
  return { inUse, end, onFocus, onKeyDown };
}
