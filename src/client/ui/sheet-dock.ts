import { PHONE_WIDTH } from "../lib/workspace-metrics";
import { surfaceViewport } from "./window-appearance";

/**
 * Where a sheet docks in a workspace: the part of its slot the person sees, inside the frame's borders and scrollbars
 * (a frame that scrolls its content can cut the slot off) and inside the window's bounds. Where the sheet's bottom-end
 * corner is the frame's rounded inner corner, its radius is the frame's less the frame's border, so the two curves
 * share a centre and no square corner shows past the frame; anywhere else that corner is square.
 */
function dock(view: Window, slot: Element, frame: Element, bounds: ReturnType<typeof surfaceViewport>, rtl: boolean) {
  const box = slot.getBoundingClientRect(), outer = frame.getBoundingClientRect(), style = view.getComputedStyle(frame);
  const left = outer.left + frame.clientLeft, top = outer.top + frame.clientTop;
  // In a short, scrolled room the sticky header can stand in front of the slot.
  const header = frame.querySelector(":scope > header");
  const edges = {
    top: Math.max(box.top, top, bounds.top, header?.getBoundingClientRect().bottom ?? top), bottom: Math.min(box.bottom, top + frame.clientHeight, bounds.bottom),
    end: rtl ? Math.max(box.left, left, bounds.left) : Math.min(box.right, left + frame.clientWidth, bounds.right),
  };
  if (edges.bottom <= edges.top) return null;
  const border = parseFloat(style.borderBlockEndWidth), side = parseFloat(style.borderInlineEndWidth);
  // Layout positions are fractional: edges less than half a pixel apart are one line on screen.
  const inCorner = Math.abs(outer.bottom - border - edges.bottom) < .5
    && Math.abs((rtl ? outer.left + side : outer.right - side) - edges.end) < .5;
  return { ...edges, corner: inCorner ? Math.max(0, parseFloat(style.borderEndEndRadius) - border) : 0 };
}

/** The place a workspace declares for a settings sheet: the companion's. The workspace's layout is its only writer. */
export const sheetSlot = (document: Document) => document.querySelector("[data-sheet-slot]");

/**
 * Places a dialog surface within the window's available height. A sheet, given its workspace's slot, docks in the part
 * of the slot the person sees, never the integrated caption; a phone's sheet is the whole screen. The surface's styles
 * read `--dialog-available-height` and `--sheet-corner`.
 */
export function placeSurface(element: HTMLElement, slot: Element | null) {
  const document = element.ownerDocument, view = document.defaultView;
  if (!view) return;
  const frame = slot?.closest("[data-app-shell]");
  const bounds = surfaceViewport(document), rtl = element.matches(":dir(rtl)");
  const docked = slot && frame && view.innerWidth > PHONE_WIDTH ? dock(view, slot, frame, bounds, rtl) : null;
  const top = docked?.top ?? bounds.top, bottom = docked?.bottom ?? bounds.bottom;
  element.style.setProperty("--dialog-available-height", `${bottom - top}px`);
  element.style.insetBlock = `${top}px ${Math.max(0, view.innerHeight - bottom)}px`;
  element.style.insetInlineEnd = !docked ? "" : `${rtl ? docked.end : document.documentElement.clientWidth - docked.end}px`;
  element.style.setProperty("--sheet-corner", docked ? `${docked.corner}px` : "");
}
