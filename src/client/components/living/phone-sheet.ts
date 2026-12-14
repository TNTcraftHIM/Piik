import { surfaceViewport } from "../../ui/window-appearance";

/** A short action's sheet is as tall as its content, up to `maxHeight`; a task's sheet fills the surface. */
export function placePhoneSheet(panel: HTMLElement, maxHeight = Infinity, fill = false) {
  const bounds = surfaceViewport(panel.ownerDocument);
  panel.style.maxWidth = panel.style.width = `${bounds.width}px`;
  panel.style.maxHeight = `${fill ? bounds.height : Math.min(maxHeight, bounds.height)}px`;
  panel.style.height = fill ? `${bounds.height}px` : "auto";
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
    if (target.closest("[popover]") !== panel || target.closest("input, select, textarea")) return;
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
