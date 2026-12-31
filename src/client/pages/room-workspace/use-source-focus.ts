import { useEffect } from "react";
import { elementVisible } from "../../ui/element-visible";
import { openDialog } from "../../ui/layer-history";
import { keyboardFocus } from "../../ui/pointer-focus";

const SOURCE = "[data-source-id]", DOCK = ".c3-share-dock", VOICE = ".c3-voice-entry, .c3-voice-dock-rooms", PLACE = `${DOCK}, ${VOICE}, [data-stage-pane]`;
/** Where the room's voice goes on: with its microphone once joined, with Join voice once left. */
const VOICE_START = ".c3-voice-entry button:enabled, [data-current] .c3-voice-mic:enabled";

const reachable = (element: Element) => elementVisible(element, { checkOpacity: true, checkVisibilityCSS: true }) && !element.closest("[inert]");
const firstButton = (place: Element | null) => [...place?.querySelectorAll<HTMLElement>("button:enabled") ?? []].find(reachable);

function takeFocus(target: HTMLElement, reveal: boolean) {
  if (target.tabIndex < 0 && !target.hasAttribute("tabindex")) {
    target.tabIndex = -1;
    target.addEventListener("blur", () => target.removeAttribute("tabindex"), { once: true });
  }
  if (reveal) target.scrollIntoView({ block: "nearest" });
  target.focus({ preventScroll: true });
}

/** Keeps the keyboard's place among the room's voice and sources, whose controls leave with what they do: Watch turns an offer into a
    picture, Stop takes a picture away, a finished wait takes its Cancel, and a working button is disabled. Focus then
    returns to the button, or goes on to the open card it was in, the same source, the source that replaced it, the one now
    in its place, or the dock, where a share starts. Joining or leaving voice goes on with that room's voice. The room's own
    window keeps its place the same way, without taking the person back to the page. */
export function useSourceFocus(shell: HTMLElement | null) {
  useEffect(() => {
    if (!shell) return;
    // A page behind another window draws no frames, so each document keeps its own.
    const page = shell.ownerDocument, view = page.defaultView;
    if (!view) return;
    const listening = new AbortController();
    let last: { control: HTMLElement; card: Element | null; id: string | undefined; index: number; place: Element; byKeyboard: boolean } | undefined;
    let changes: MutationObserver | undefined, frame = 0, closing: Element | undefined;
    const sources = (place: Element) => [...place.querySelectorAll<HTMLElement>(SOURCE)].filter(source => elementVisible(source) && !source.closest("[inert]"));
    const settle = () => {
      if (!last || page.activeElement !== page.body || page.querySelector(openDialog)) return;
      const { control, card, id, index, place, byKeyboard } = last;
      if (closing?.isConnected) return;
      if (control.isConnected && elementVisible(control)) {
        if (!control.matches(":disabled")) takeFocus(control, false);
        return;
      }
      if (place.matches(VOICE)) {
        // Until a joined voice has its microphone, Leave is its only button, and a second press must not end the call.
        const voice = [...shell.querySelectorAll<HTMLElement>(VOICE_START)].find(reachable);
        if (!voice) return;
        last = undefined;
        return takeFocus(voice, byKeyboard);
      }
      last = undefined;
      const inCard = card?.isConnected && card.matches(":popover-open") && firstButton(card);
      if (inCard) return takeFocus(inCard, false);
      const left = id === undefined ? [] : sources(place);
      const next = left.find(source => source.dataset.sourceId === id) ?? left.find(source => source.dataset.sourceFrom === id)
        ?? left[Math.min(index, left.length - 1)];
      const video = next?.querySelector<HTMLElement>('video[data-selected="true"]');
      const target = video && reachable(video) ? video : next ?? firstButton(shell.querySelector(DOCK));
      if (target) takeFocus(target, byKeyboard);
    };
    const schedule = () => { frame ||= view.requestAnimationFrame(() => { frame = 0; settle(); }); };
    const forget = () => { last = undefined; closing = undefined; changes?.disconnect(); };
    page.addEventListener("focusin", ({ target: control }) => {
      // An adopted control can still belong to the opener's realm.
      if (!(control instanceof HTMLElement || control instanceof view.HTMLElement) || control.closest("dialog")) return;
      const source = control.closest<HTMLElement>(SOURCE), place = control.closest(PLACE), card = control.closest("[popover]");
      forget();
      if (!place || !source && !place.matches(`${DOCK}, ${VOICE}`) || !shell.contains(place)) return;
      last = { control, card: source?.contains(card) ? card : null, id: source?.dataset.sourceId, index: source ? sources(place).indexOf(source) : 0, place,
        byKeyboard: control.matches(keyboardFocus) };
      changes ??= new MutationObserver(schedule);
      changes.observe(page.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled"] });
    }, { capture: true, signal: listening.signal });
    // A popover that closes over its control returns focus itself, once its toggle event arrives.
    page.addEventListener("beforetoggle", event => {
      const popover = event.target as Element;
      if (event.newState === "closed" && last && popover.contains(last.control)) closing = popover;
    }, { capture: true, signal: listening.signal });
    page.addEventListener("toggle", event => { if (event.target === closing) { closing = undefined; schedule(); } }, { capture: true, signal: listening.signal });
    // A press elsewhere is the person leaving; one that lands on a control records that control next, unless it has the
    // focus already. A dialog stands over the place it was opened from, so a press in it leaves that place as focus in it does.
    page.addEventListener("pointerdown", ({ target }) => {
      if ((target instanceof Element || target instanceof view.Element) && !target.closest("dialog") && !last?.control.contains(target)) forget();
    }, { capture: true, signal: listening.signal });
    return () => { listening.abort(); changes?.disconnect(); if (frame) view.cancelAnimationFrame(frame); };
  }, [shell]);
}
