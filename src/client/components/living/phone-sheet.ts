import { SWIPE_DISTANCE_PX } from "../../ui/control-timing";
import { surfaceViewport } from "../../ui/window-appearance";

/** Short actions leave the workspace header visible. A task takes the whole available surface. */
export function placePhoneSheet(panel: HTMLElement, maxHeight = Infinity, fill = false) {
  const bounds = surfaceViewport(panel.ownerDocument);
  const header = fill ? null : (panel.closest("[data-app-shell]")?.querySelector(":scope > header")
    ?? panel.ownerDocument.querySelector("[data-workspace-header]"))?.getBoundingClientRect();
  const top = header && header.top <= bounds.top && header.bottom < bounds.bottom ? Math.max(header.bottom, bounds.top) : bounds.top;
  panel.toggleAttribute("data-fill", fill);
  panel.style.maxWidth = panel.style.width = `${bounds.width}px`;
  panel.style.maxHeight = `${fill ? bounds.height : Math.min(maxHeight, bounds.bottom - top)}px`;
  panel.style.height = fill ? `${bounds.height}px` : "auto";
  // While it is open a sheet keeps the height it has reached: a shorter page or a folded part leaves its heading and tabs in place.
  panel.style.minHeight = fill ? "" : `${Math.min(panel.offsetHeight, bounds.bottom - top)}px`;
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
    if (start && touch.identifier === start.identifier && touch.clientY - start.clientY > SWIPE_DISTANCE_PX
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
