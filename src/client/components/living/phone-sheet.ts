import { surfaceViewport } from "../../ui/window-appearance";

export function placePhoneSheet(panel: HTMLElement, maxHeight = Infinity) {
  const bounds = surfaceViewport(panel.ownerDocument);
  panel.style.maxWidth = panel.style.width = `${bounds.width}px`;
  panel.style.maxHeight = `${Math.min(maxHeight, bounds.height)}px`;
  panel.style.height = "auto";
  panel.style.left = `${bounds.left}px`;
  panel.style.top = `${bounds.bottom - panel.offsetHeight}px`;
}

/** Closes an open phone sheet on a downward swipe through `dismiss`, the panel owner's own dismissal. */
export function observeSheetSwipe(panel: HTMLElement, dismiss = () => panel.hidePopover()) {
  let start: Touch | undefined;
  const begin = (event: TouchEvent) => {
    start = undefined;
    if (!panel.matches(".lr-phone-sheet:popover-open") || event.touches.length !== 1) return;
    const target = event.target as Element;
    if (target.closest("[popover]") !== panel || target.closest("button, a, input, select, textarea")) return;
    for (let node: Element | null = target; node; node = node.parentElement) {
      if (node.scrollTop > 0) return;
      if (node === panel) break;
    }
    start = event.touches[0];
  };
  const end = (event: TouchEvent) => {
    const touch = event.changedTouches[0];
    if (start && touch.identifier === start.identifier && touch.clientY - start.clientY > 60
        && touch.clientY - start.clientY > Math.abs(touch.clientX - start.clientX)) dismiss();
    start = undefined;
  };
  panel.addEventListener("touchstart", begin, { passive: true });
  panel.addEventListener("touchend", end);
  return () => {
    panel.removeEventListener("touchstart", begin);
    panel.removeEventListener("touchend", end);
  };
}
