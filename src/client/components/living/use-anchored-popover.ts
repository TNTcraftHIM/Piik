import { elementVisible } from "../../ui/element-visible";
import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import { observePopover } from "../../ui/layer-history";
import { useSurfaceDocument } from "../../ui/panel-window";
import { surfaceViewport } from "../../ui/window-appearance";
import { onPhone, PHONE_WIDTH } from "../../lib/workspace-metrics";
import { placeSurface, sheetSlot, standInSlot } from "../../ui/sheet-dock";
import { observeSheetSwipe, placePhoneSheet } from "./phone-sheet";

const roomWorkspace = (anchor: HTMLElement) => anchor.closest<HTMLElement>(".c3-shell");

// Place a native popover beside its anchor or, as a task of its own, at the task dialogs' place. Nested callers can supply a
// return target for when the browser leaves focus behind in the closing layer.
export function useAnchoredPopover(
  trigger: RefObject<HTMLElement | null>, panel: RefObject<HTMLElement | null>,
  { side = "below", align = "end", maxHeight = Infinity, preferredHeight, minVisibleHeight = Infinity, enabled = true,
    phoneSheet = false, sheet: settingsSheet = false, closeWhenAnchorClipped = false, returnFocus, scrollContent }: {
    /** On a phone the panel becomes a bottom sheet as tall as its content; `"full"` is a task that takes the whole surface,
        also with the phone on its side unless it is a settings sheet there. */
    phoneSheet?: boolean | "full";
    /** Above a phone the panel is a settings sheet in the place its workspace declares, as a sheet dialog is. */
    sheet?: boolean;
    side?: "above" | "below" | "viewport"; align?: "start" | "end" | "center";
    maxHeight?: number; preferredHeight?: number; minVisibleHeight?: number; enabled?: boolean; closeWhenAnchorClipped?: boolean;
    returnFocus?: () => HTMLElement | null | undefined;
    /** A content wrapper whose parent is the popover's scrollport. */
    scrollContent?: RefObject<HTMLElement | null>;
  } = {},
) {
  const ownerDocument = useSurfaceDocument();
  const reposition = useRef<(() => void) | null>(null);
  // A React layout change can move the anchor without resizing it.
  useLayoutEffect(() => {
    if (panel.current?.matches(":popover-open")) reposition.current?.();
  });
  useLayoutEffect(() => {
    const menu = panel.current;
    if (!enabled || !menu) return;
    const view = menu.ownerDocument.defaultView;
    if (!view) return;
    const viewport = view.visualViewport;
    // Where the open panel stands above its anchor, and for which place of the anchor.
    let above: { anchor: number; top: number } | undefined;
    const place = () => {
      // The anchor may belong to a parent whose ref is attached after this
      // child's layout effect. Read it when opening, not when subscribing.
      const anchor = trigger.current;
      if (!anchor || !menu.matches(":popover-open")) return;
      const rect = anchor.getBoundingClientRect();
      const bounds = surfaceViewport(menu.ownerDocument);
      const workspace = side === "viewport" ? null : roomWorkspace(anchor);
      const room = elementVisible(workspace, { checkVisibilityCSS: true }) ? workspace.getBoundingClientRect() : bounds;
      const left = Math.max(bounds.left, room.left) + 8, top = Math.max(bounds.top, room.top) + 8;
      const right = Math.min(bounds.right, room.right) - 8, bottom = Math.min(bounds.bottom, room.bottom) - 8;
      // Placement insets do not make a visible anchor offscreen.
      const anchorOutside = rect.bottom < (viewport?.offsetTop ?? 0) || rect.top > bounds.bottom
        || rect.right < bounds.left || rect.left > bounds.right;
      // A keyboard can cover the anchor while its popover still owns input.
      // Keep that editing surface placed in view; a removed trigger still closes it.
      const sheet = phoneSheet && (view.innerWidth <= PHONE_WIDTH || phoneSheet === "full" && !settingsSheet && onPhone(view));
      // A sheet stands apart from its anchor, so an anchor scrolled out of view leaves it open.
      const docked = settingsSheet && view.innerWidth > PHONE_WIDTH;
      if (!anchor.getClientRects().length || (!sheet && !docked && anchorOutside && (closeWhenAnchorClipped || !menu.contains(menu.ownerDocument.activeElement)))) {
        menu.hidePopover();
        return;
      }
      if (phoneSheet) {
        menu.classList.toggle("lr-phone-sheet", sheet);
        if (sheet) {
          menu.style.bottom = menu.style.insetInlineEnd = "";
          placePhoneSheet(menu, maxHeight, phoneSheet === "full");
          return;
        }
        menu.style.width = menu.style.height = menu.style.minHeight = "";
      }
      if (docked || side === "viewport") {
        menu.style.left = menu.style.maxWidth = menu.style.maxHeight = "";
        placeSurface(menu, docked ? sheetSlot(menu.ownerDocument) : null);
        return;
      }
      menu.style.maxWidth = `${right - left}px`;
      const roomAbove = Math.max(0, rect.top - top - 8), below = Math.max(0, bottom - rect.bottom - 8);
      // Expanding the live scrollport to measure content would clamp its scroll offset.
      // The body scrolls independently of its heading, so include its clipped content.
      const scrollport = scrollContent?.current?.parentElement;
      const bodyOverflow = scrollport ? scrollport.scrollHeight - scrollport.clientHeight : 0;
      const height = Math.min(preferredHeight ?? menu.scrollHeight + bodyOverflow, maxHeight);
      // Scrollable palettes can prefer their requested side without requiring
      // every row to fit; compact menus retain the full-content threshold.
      const visibleHeight = Math.min(height, minVisibleHeight);
      const openAbove = side === "above" ? roomAbove >= visibleHeight || roomAbove > below : below < visibleHeight && roomAbove > below;
      const beside = openAbove ? roomAbove : below;
      menu.style.maxHeight = `${Math.min(maxHeight, bottom - top, beside >= visibleHeight ? beside : bottom - top)}px`;
      menu.classList.toggle("is-above", openAbove);
      const x = align === "start" ? rect.left : align === "center" ? rect.left + (rect.width - menu.offsetWidth) / 2 : rect.right - menu.offsetWidth;
      menu.style.left = `${Math.max(left, Math.min(x, right - menu.offsetWidth))}px`;
      const y = Math.max(top, Math.min(openAbove ? rect.top - menu.offsetHeight - 8 : rect.bottom + 8, bottom - menu.offsetHeight));
      // What leaves an open panel must not drop the rows above it under the pointer, so the panel keeps its upper edge.
      above = openAbove ? { anchor: rect.top, top: above?.anchor === rect.top ? Math.min(above.top, y) : y } : undefined;
      menu.style.top = `${above?.top ?? y}px`;
    };
    // The containing panel may reposition itself in the same resize. Measure
    // after its layout owner has finished, including content/translation changes.
    let frame = 0;
    const schedule = () => {
      view.cancelAnimationFrame(frame);
      frame = view.requestAnimationFrame(place);
    };
    reposition.current = schedule;
    let stopObserving: (() => void) | undefined;
    const stopTracking = () => {
      stopObserving?.();
      stopObserving = undefined;
      view.cancelAnimationFrame(frame);
      frame = 0;
    };
    let focusWasInside = false;
    let leaveSlot: (() => void) | undefined;
    const stand = (open: boolean) => {
      leaveSlot?.();
      leaveSlot = open && settingsSheet ? standInSlot(menu) : undefined;
    };
    const beforeToggle = (event: ToggleEvent) => {
      stand(event.newState === "open");
      focusWasInside = !!returnFocus && event.newState === "closed" && menu.contains(menu.ownerDocument.activeElement);
      if (event.newState === "open") {
        above = undefined;
        menu.style.minHeight = "";
        schedule();
      } else stopTracking();
    };
    const toggled = () => {
      const open = menu.matches(":popover-open");
      stopTracking();
      stand(open);
      if (!open) {
        const { activeElement, body } = menu.ownerDocument;
        if (focusWasInside && (activeElement === body || menu.contains(activeElement))) {
          const target = returnFocus?.();
          if (elementVisible(target)) target.focus({ preventScroll: true });
        }
        focusWasInside = false;
        return;
      }
      const observer = new view.ResizeObserver(schedule);
      // The trigger can leave a scrollport while it is still inside the viewport. One that stops exactly at the edge
      // still counts as intersecting, with nothing of it visible.
      const visibility = closeWhenAnchorClipped ? new view.IntersectionObserver(entries => {
        if (!entries.at(-1)?.intersectionRatio && menu.matches(":popover-open")) menu.hidePopover();
      }, { threshold: Number.EPSILON }) : null;
      view.addEventListener("resize", schedule);
      view.addEventListener("scroll", schedule, { capture: true });
      viewport?.addEventListener("resize", schedule);
      viewport?.addEventListener("scroll", schedule);
      stopObserving = () => {
        observer.disconnect();
        visibility?.disconnect();
        view.removeEventListener("resize", schedule);
        view.removeEventListener("scroll", schedule, { capture: true });
        viewport?.removeEventListener("resize", schedule);
        viewport?.removeEventListener("scroll", schedule);
      };
      observer.observe(menu);
      if (scrollContent?.current) observer.observe(scrollContent.current);
      const anchor = trigger.current;
      if (anchor) {
        observer.observe(anchor);
        const workspace = side === "viewport" ? null : roomWorkspace(anchor);
        if (workspace) observer.observe(workspace);
        visibility?.observe(anchor);
      }
      const parentPopover = anchor?.closest("[popover]");
      if (parentPopover) observer.observe(parentPopover);
      // A sheet's place moves with its workspace's layout, as when a sidebar opens.
      const slot = settingsSheet ? sheetSlot(menu.ownerDocument) : null;
      if (slot) observer.observe(slot);
      place();
    };
    // `toggle` is queued by the browser; position before the first painted frame.
    const removeSwipe = phoneSheet ? observeSheetSwipe(menu) : undefined;
    menu.addEventListener("beforetoggle", beforeToggle);
    menu.addEventListener("toggle", toggled);
    toggled();
    return () => {
      removeSwipe?.();
      reposition.current = null;
      stopTracking();
      stand(false);
      menu.removeEventListener("beforetoggle", beforeToggle);
      menu.removeEventListener("toggle", toggled);
    };
  }, [trigger, panel, phoneSheet, settingsSheet, side, align, maxHeight, preferredHeight, minVisibleHeight, enabled, closeWhenAnchorClipped, returnFocus, scrollContent, ownerDocument]);
  return useCallback((element: HTMLElement | null) => {
    panel.current = element;
    if (!element) return;
    const unobserve = observePopover(element);
    return () => { unobserve?.(); panel.current = null; };
  }, [panel, ownerDocument]);
}
