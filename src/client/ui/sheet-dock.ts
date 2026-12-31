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

/** The place a workspace declares for a settings sheet: the companion's. The workspace's layout is its only writer, and says
    `column` where the sheet has a column of its own beside the content. */
export const sheetSlot = (document: Document) => document.querySelector<HTMLElement>("[data-sheet-slot]");

/** The workspace makes way while sheets stand in its slot: it carries their number in `data-sheets` until each one leaves. */
export function standInSlot(sheet: HTMLElement) {
  const { ownerDocument } = sheet;
  const slot = ownerDocument.defaultView && sheetSlot(ownerDocument), workspace = slot?.closest<HTMLElement>("[data-app-shell]");
  if (!slot || !workspace) return;
  const count = (change: number) => {
    const sheets = Number(workspace.dataset.sheets ?? 0) + change;
    if (sheets) workspace.dataset.sheets = `${sheets}`;
    else delete workspace.dataset.sheets;
  };
  sheet.toggleAttribute("data-column", slot.dataset.sheetSlot === "column");
  count(1);
  return () => count(-1);
}

/**
 * Places a dialog surface within the window's available height. A sheet, given its workspace's slot, docks in the part
 * of the slot the person sees, never the integrated caption; a phone's sheet is the whole screen. The surface's styles
 * read `--dialog-available-height` and `--sheet-corner`.
 */
export function placeSurface(element: HTMLElement, slot: Element | null) {
  const document = element.ownerDocument, view = document.defaultView;
  if (!view) return;
  const frame = slot?.closest("[data-app-shell]");
  const bounds = surfaceViewport(document);
  // Older Android WebViews throw for the CSS :dir() selector in Element.matches().
  // Use the document direction and the computed style instead of making page startup depend on selector support.
  const direction = document.documentElement.dir || view.getComputedStyle(element).direction;
  const rtl = direction === "rtl";
  const docked = slot && frame && view.innerWidth > PHONE_WIDTH ? dock(view, slot, frame, bounds, rtl) : null;
  const top = docked?.top ?? bounds.top, bottom = docked?.bottom ?? bounds.bottom;
  element.style.setProperty("--dialog-available-height", `${bottom - top}px`);
  element.style.insetBlock = `${top}px ${Math.max(0, view.innerHeight - bottom)}px`;
  element.style.insetInlineEnd = !docked ? "" : `${rtl ? docked.end : document.documentElement.clientWidth - docked.end}px`;
  element.style.setProperty("--sheet-corner", docked ? `${docked.corner}px` : "");
}

/**
 * Opens a sheet beside a room that stays in use, above the room's floating tools as a modal is. A press outside the
 * sheet does what it does without it and also calls `leave`. That waits for the release, because the room then takes
 * the sheet's column back. The keyboard's focus going outside calls it too: the sheet could cover what has the focus.
 * Another dialog is not outside. On a phone's width the sheet covers the room, which is then out of reach.
 */
export function openBeside(sheet: HTMLElement, leave: () => void) {
  const page = sheet.ownerDocument, view = page.defaultView!, opener = page.activeElement, room = page.getElementById("root");
  const listening = new AbortController(), options = { capture: true, signal: listening.signal };
  const outside = (target: EventTarget | null) => !(target as Element).closest("dialog");
  let pressing = false, leaving = false, left = false, held = false;
  // Pressing empty space moves no focus. Record the decision before dismissal
  // so focus restoration and the caller agree even when the exit is immediate.
  const leaveSheet = () => {
    if (held || left) return;
    left = true;
    leave();
  };
  const cover = () => { if (room) room.inert = held || view.innerWidth <= PHONE_WIDTH; };
  sheet.popover = "manual";
  sheet.showPopover();
  cover();
  // Turning a phone or resizing the window changes which of the two the sheet is.
  view.addEventListener("resize", cover, options);
  // Where a press starts decides: a slider's drag or a selection that ends outside belongs to the sheet.
  page.addEventListener("pointerdown", ({ button, target }) => { pressing = true; leaving = !button && outside(target); }, options);
  page.addEventListener("pointerup", () => {
    pressing = false;
    if (leaving) leaveSheet();
    leaving = false;
  }, options);
  page.addEventListener("pointercancel", () => { pressing = leaving = false; }, options);
  page.addEventListener("focusin", ({ target }) => {
    if (!pressing && outside(target)) leaveSheet();
  }, options);
  return {
    /** The person went on with something other than the sheet, which keeps the focus. */
    get left() { return left; },
    /** Keeps the room out of reach beside the sheet too, as it is behind a modal. */
    hold(next: boolean) { held = next; cover(); },
    close() {
      if (listening.signal.aborted) return;
      listening.abort();
      const { activeElement, body } = page;
      if (room) room.inert = false;
      sheet.hidePopover();
      if (!left && (activeElement === body || sheet.contains(activeElement))) (opener as HTMLElement | null)?.focus({ preventScroll: true });
    },
  };
}
