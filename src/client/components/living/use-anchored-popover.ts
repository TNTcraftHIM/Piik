import { elementVisible } from "../../ui/element-visible";
import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import { observePopover } from "../../ui/layer-history";
import { useSurfaceDocument } from "../../ui/panel-window";
import { surfaceViewport } from "../../ui/window-appearance";
import { PHONE_WIDTH } from "../../lib/workspace-metrics";
import { placeSurface, sheetSlot } from "../../ui/sheet-dock";
import { observeSheetSwipe, placePhoneSheet } from "./phone-sheet";

const roomWorkspace = (anchor: HTMLElement) => anchor.closest<HTMLElement>('[data-app-shell][data-layout="living"]');

// Place a native popover beside its anchor or within the viewport. Nested callers can supply a
// return target for when the browser leaves focus behind in the closing layer.
export function useAnchoredPopover(
  trigger: RefObject<HTMLElement | null>, panel: RefObject<HTMLElement | null>,
  { side = "below", align = "end", maxHeight = Infinity, preferredHeight, minVisibleHeight = Infinity, enabled = true,
    phoneSheet = false, sheet: settingsSheet = false, closeWhenAnchorClipped = false, returnFocus, scrollContent }: {
    /** On a phone the panel becomes a bottom sheet as tall as its content; `"full"` is a task that takes the whole surface. */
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
    const place = () => {
      // The anchor may belong to a parent whose ref is attached after this
      // child's layout effect. Read it when opening, not when subscribing.
      const anchor = trigger.current;
      if (!anchor || !menu.matches(":popover-open")) return;
      const rect = anchor.getBoundingClientRect();
      const bounds = surfaceViewport(menu.ownerDocument);
      const workspace = side === "viewport" ? null : roomWorkspace(anchor);
      const room = elementVisible(workspace, { visibilityProperty: true }) ? workspace.getBoundingClientRect() : bounds;
      const left = Math.max(bounds.left, room.left) + 8, top = Math.max(bounds.top, room.top) + 8;
      const right = Math.min(bounds.right, room.right) - 8, bottom = Math.min(bounds.bottom, room.bottom) - 8;
      // Placement insets do not make a visible anchor offscreen.
      const anchorOutside = rect.bottom < (viewport?.offsetTop ?? 0) || rect.top > bounds.bottom
        || rect.right < bounds.left || rect.left > bounds.right;
      // A keyboard can cover the anchor while its popover still owns input.
      // Keep that editing surface placed in view; a removed trigger still closes it.
      const sheet = phoneSheet && view.innerWidth <= PHONE_WIDTH;
      // A sheet stands apart from its anchor, so an anchor scrolled out of view leaves it open.
      const docked = settingsSheet && view.innerWidth > PHONE_WIDTH;
      if (!anchor.getClientRects().length || (!sheet && !docked && anchorOutside && (closeWhenAnchorClipped || !menu.contains(menu.ownerDocument.activeElement)))) {
        menu.hidePopover();
        return;
      }
      if (phoneSheet) {
        menu.classList.toggle("lr-phone-sheet", sheet);
        if (sheet) {
          menu.style.bottom = menu.style.marginBlock = menu.style.insetInlineEnd = "";
          placePhoneSheet(menu, maxHeight, phoneSheet === "full");
          return;
        }
        menu.style.width = "";
        menu.style.height = "";
      }
      if (docked) {
        menu.style.left = menu.style.maxWidth = menu.style.maxHeight = "";
        placeSurface(menu, sheetSlot(menu.ownerDocument));
        return;
      }
      menu.style.maxWidth = `${right - left}px`;
      if (side === "viewport") {
        // Auto margins centre the surface between these edges at whatever height its page has, also while that height animates.
        menu.style.maxHeight = `${Math.min(maxHeight, bottom - top)}px`;
        menu.style.left = `${(left + right - menu.offsetWidth) / 2}px`;
        menu.style.top = `${top}px`;
        menu.style.bottom = `${view.innerHeight - bottom}px`;
        menu.style.marginBlock = "auto";
        return;
      }
      const above = Math.max(0, rect.top - top - 8), below = Math.max(0, bottom - rect.bottom - 8);
      // Expanding the live scrollport to measure content would clamp its scroll offset.
      // The body scrolls independently of its heading, so include its clipped content.
      const scrollport = scrollContent?.current?.parentElement;
      const bodyOverflow = scrollport ? scrollport.scrollHeight - scrollport.clientHeight : 0;
      const height = Math.min(preferredHeight ?? menu.scrollHeight + bodyOverflow, maxHeight);
      // Scrollable palettes can prefer their requested side without requiring
      // every row to fit; compact menus retain the full-content threshold.
      const visibleHeight = Math.min(height, minVisibleHeight);
      const openAbove = side === "above" ? above >= visibleHeight || above > below : below < visibleHeight && above > below;
      const beside = openAbove ? above : below;
      menu.style.maxHeight = `${Math.min(maxHeight, bottom - top, beside >= visibleHeight ? beside : bottom - top)}px`;
      menu.classList.toggle("is-above", openAbove);
      const x = align === "start" ? rect.left : align === "center" ? rect.left + (rect.width - menu.offsetWidth) / 2 : rect.right - menu.offsetWidth;
      menu.style.left = `${Math.max(left, Math.min(x, right - menu.offsetWidth))}px`;
      const y = openAbove ? rect.top - menu.offsetHeight - 8 : rect.bottom + 8;
      menu.style.top = `${Math.max(top, Math.min(y, bottom - menu.offsetHeight))}px`;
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
    const beforeToggle = (event: ToggleEvent) => {
      focusWasInside = !!returnFocus && event.newState === "closed" && menu.contains(menu.ownerDocument.activeElement);
      if (event.newState === "open") schedule();
      else stopTracking();
    };
    const toggled = () => {
      stopTracking();
      if (!menu.matches(":popover-open")) {
        const { activeElement, body } = menu.ownerDocument;
        if (focusWasInside && (activeElement === body || menu.contains(activeElement))) {
          const target = returnFocus?.();
          if (elementVisible(target)) target.focus({ preventScroll: true });
        }
        focusWasInside = false;
        return;
      }
      const observer = new view.ResizeObserver(schedule);
      // The trigger can leave a scrollport while it is still inside the viewport.
      const visibility = closeWhenAnchorClipped ? new view.IntersectionObserver(entries => {
        if (!entries.at(-1)?.isIntersecting && menu.matches(":popover-open")) menu.hidePopover();
      }) : null;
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
