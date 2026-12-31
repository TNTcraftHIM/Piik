import { observeSheetSwipe, placePhoneSheet } from "./phone-sheet";
import { PHONE_WIDTH } from "../../lib/workspace-metrics";
import { DRAG_ACTIVATION_DISTANCE_PX } from "../../ui/control-timing";
import { useEffectEvent, useImperativeHandle, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { observePopover } from "../../ui/layer-history";
import { surfaceViewport } from "../../ui/window-appearance";
import { usePanelWindow, panelWindowAPI, SurfaceDocument } from "../../ui/panel-window";
import { Btn } from "./primitives";
import "./floating-panel.css";

// A tool panel opens at its content's height, bounded by the viewport, and fits over the chat column; the room tool opens a square window.
const TOOL_SIZE = { width: 304, height: undefined }, TOOL_MIN = { width: 264, height: 240 };
const WINDOW_SIZE = { width: 420, height: 420 }, WINDOW_MIN = { width: 320, height: 360 };

/** A panel leaves the room's header in reach. */
function panelTop(owner: Document, top: number): number {
  const header = owner.fullscreenElement ? null : owner.querySelector("[data-workspace-header]")?.getBoundingClientRect();
  return Math.max(top + 12, (header?.bottom ?? 0) + 8);
}

type PanelGesture = "move" | "resize";
type PanelChange = { x: number; y: number } | { rect: DOMRect; dx: number; dy: number };

/** Native visibility owns the shell; content owns its session, draft and reading position. */
export interface PanelWindowControl { close(): void; focus?(): void }
export function FloatingPanel({ onDetachedTrigger, onNativeReady, windowControl, id, trigger, title, anchorOnOpen = false, detachable = false, directWindow = false, autoOpen = false, className = "", children, onOpenChange }: {
  id: string; trigger: string | RefObject<HTMLElement | null>; title: string; className?: string;
  onDetachedTrigger?: () => void;
  onNativeReady?: (owner: Document) => void;
  windowControl?: RefObject<PanelWindowControl | null>;
  anchorOnOpen?: boolean;
  detachable?: boolean;
  directWindow?: boolean;
  autoOpen?: boolean;
  children: ReactNode; onOpenChange?: (open: boolean, ownerDocument: Document) => void;
}) {
  const { t } = useCopy();
  const [open, setOpen] = useState(false);
  const panelRef = useRef<HTMLElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [sheet, setSheet] = useState(false);
  const returnedClosed = useRef(false);
  const opening = useRef(false);
  const panelWindow = usePanelWindow(detachable || directWindow, owner => {
    if (directWindow && owner === document) {
      returnToPage(owner);
    }
  }, onNativeReady);
  const { container, slot, surfaceDocument, detached } = panelWindow;
  const movable = !sheet && !detached;
  useImperativeHandle(windowControl, () => ({
    close: panelWindow.close,
    focus: () => {
      if (bodyRef.current) bodyRef.current.scrollTop = 0;
      if (detached) surfaceDocument?.defaultView?.focus();
      else if (panelRef.current && !panelRef.current.matches(":popover-open")) panelRef.current.showPopover();
    },
  }));
  const [defaultSize, minSize] = directWindow ? [WINDOW_SIZE, WINDOW_MIN] : [TOOL_SIZE, TOOL_MIN];
  // A panel that no control anchors opens at the top right, under the header, and stays where it is put.
  const position = useRef({ x: 1, y: 0 });
  const preferredSize = useRef<{ width: number; height: number } | null>(null);
  const placePanel = useRef<((change?: PanelChange) => void) | null>(null);
  const gesture = useRef<{ pointerId: number; x: number; y: number; rect: DOMRect; kind: PanelGesture } | null>(null);
  const suppressDragClick = useRef(false);
  const getTrigger = () => typeof trigger === "string" ? document.getElementById(trigger) : trigger.current;
  const focusTrigger = () => {
    const element = getTrigger();
    if (element?.isConnected) element.focus({ preventScroll: true });
  };

  function returnToPage(owner: Document) {
    returnedClosed.current = true;
    panelRef.current?.hidePopover();
    setOpen(false);
    onOpenChange?.(false, owner);
    focusTrigger();
  }

  async function openWindow() {
    if (opening.current || panelWindow.opening) return;
    opening.current = true;
    try {
      await panelWindow.open(WINDOW_SIZE);
      const panel = panelRef.current;
      // A refused request keeps the in-page panel usable.
      if (panel?.ownerDocument === document) panel.showPopover();
    } finally { opening.current = false; }
  }

  const notifyOpenChange = useEffectEvent((nextOpen: boolean, owner: Document) => {
    onOpenChange?.(nextOpen, owner);
  });
  const handleDetachedTrigger = useEffectEvent(() => {
    if (onDetachedTrigger) {
      onDetachedTrigger();
      return true;
    }
    return false;
  });

  useLayoutEffect(() => {
    const invoker = getTrigger();
    // Auto-open panels already forward every trigger to their window control.
    if (autoOpen || (!directWindow && !detached) || !invoker) return;
    const toggleWindow = (event: MouseEvent) => {
      if (detached) {
        event.preventDefault();
        if (handleDetachedTrigger()) return;
        if (directWindow) panelWindow.close();
        else surfaceDocument?.defaultView?.focus();
        return;
      }
      if (panelRef.current?.matches(":popover-open")) {
        event.preventDefault();
        panelRef.current.hidePopover();
        return;
      }
      if (!panelWindowAPI(window)) return;
      event.preventDefault();
      void openWindow();
    };
    invoker.addEventListener("click", toggleWindow);
    return () => invoker.removeEventListener("click", toggleWindow);
  }, [autoOpen, directWindow, trigger, detached, surfaceDocument, panelWindow.opening, panelWindow.open, panelWindow.close]);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const owner = panel.ownerDocument;
    const hideOutsideFullscreen = () => {
      if (!owner.fullscreenElement || owner.fullscreenElement.contains(panel)) return false;
      // A room tool outside the fullscreen subtree must not cover the picture.
      // Adoption already hides its popover, so report the closed state even
      // when the browser has no further toggle event to deliver on return.
      panel.hidePopover();
      setOpen(false);
      notifyOpenChange(false, owner);
      return true;
    };
    // Adoption removes native popovers from the old document's top layer.
    if (surfaceDocument && (surfaceDocument !== document || !returnedClosed.current) && !hideOutsideFullscreen()) panel.showPopover();
    owner.addEventListener("fullscreenchange", hideOutsideFullscreen);
    return () => owner.removeEventListener("fullscreenchange", hideOutsideFullscreen);
  }, [surfaceDocument]);

  useLayoutEffect(() => {
    if (!autoOpen) return;
    const panel = panelRef.current;
    if (!panel || panel.ownerDocument !== document) return;
    if (!panel.matches(":popover-open") && !returnedClosed.current) panel.showPopover();
  }, [autoOpen]);

  const dismiss = useEffectEvent(() => {
    const panel = panelRef.current!;
    const owner = panel.ownerDocument;
    if (owner !== document) { owner.defaultView?.close(); return; }
    const restoreFocus = panel.contains(owner.activeElement);
    panel.hidePopover();
    if (restoreFocus) focusTrigger();
  });
  useLayoutEffect(() => observePopover(panelRef.current, () => dismiss, !detached), [surfaceDocument, detached]);

  useLayoutEffect(() => {
    if (!surfaceDocument) return;
    // A window opened from the main one carries only its own name.
    if (surfaceDocument !== document) surfaceDocument.title = title;
  }, [surfaceDocument, title]);

  function startGesture(event: PointerEvent<HTMLElement>, kind: PanelGesture) {
    if (!event.isPrimary || event.button !== 0 || !panelRef.current) return;
    if (kind === "move" && (event.target as Element).closest("button, .lr-comic-tip-wrap")) return;
    panelRef.current.getAnimations().forEach(animation => animation.finish());
    gesture.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY,
      rect: panelRef.current.getBoundingClientRect(), kind };
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!open || !panel || detached) return;
    // The visual viewport keeps the composer above a phone's keyboard without
    // resizing the living room or taking ownership of scrolling/focus.
    const viewport = window.visualViewport;
    const observer = new ResizeObserver(() => place({ x: panel.offsetLeft, y: panel.offsetTop }));
    const place = (change?: PanelChange) => {
      // Native hiding/adoption can precede React's effect cleanup. Only this
      // document's visible panel can update its remembered in-page position.
      if (panel.ownerDocument !== document || !panel.matches(":popover-open")) return;
      const phone = window.innerWidth <= PHONE_WIDTH;
      setSheet(phone);
      panel.classList.toggle("lr-phone-sheet", phone);
      if (phone) {
        panel.style.inset = "auto";
        placePhoneSheet(panel);
        return;
      }
      panel.style.maxWidth = panel.style.minHeight = "";
      const bounds = surfaceViewport(panel.ownerDocument);
      const left = bounds.left + 12, top = panelTop(panel.ownerDocument, bounds.top);
      const right = bounds.right - 12, bottom = bounds.bottom - 12;
      const maxWidth = Math.max(0, right - left), maxHeight = Math.max(0, bottom - top);
      let point = change && "x" in change ? change : undefined;
      if (change && "rect" in change) {
        const { rect, dx, dy } = change;
        // The bottom-right corner resizes and the top-left holds; viewport changes only constrain the
        // rendered size, while deliberate resizing writes the room UI preference. A panel shorter or
        // narrower than the minimum keeps its size on that side rather than jumping to it.
        const w = Math.min(left + maxWidth - rect.left, Math.max(Math.min(minSize.width, maxWidth, rect.width), rect.width + dx));
        const h = Math.min(top + maxHeight - rect.top, Math.max(Math.min(minSize.height, maxHeight, rect.height), rect.height + dy));
        preferredSize.current = { width: w, height: h };
        point = { x: rect.left, y: rect.top };
      }
      panel.style.width = `${Math.min(preferredSize.current?.width ?? defaultSize.width, maxWidth)}px`;
      panel.style.maxHeight = `${maxHeight}px`;
      const preferredHeight = preferredSize.current?.height ?? defaultSize.height;
      panel.style.height = preferredHeight === undefined ? "auto" : `${Math.min(preferredHeight, maxHeight)}px`;
      const freeX = Math.max(0, maxWidth - panel.offsetWidth), freeY = Math.max(0, maxHeight - panel.offsetHeight);
      // Coordinates preserve the chosen corner after movement or content changes;
      // a viewport-only resize retains the stored relative position.
      if (point) {
        if (freeX) position.current.x = Math.max(0, Math.min(1, (point.x - left) / freeX));
        if (freeY) position.current.y = Math.max(0, Math.min(1, (point.y - top) / freeY));
      }
      panel.style.inset = `${top + freeY * position.current.y}px auto auto ${left + freeX * position.current.x}px`;
    };
    const resize = () => place();
    placePanel.current = place;
    panel.style.minHeight = "";
    place();
    // Contextual palettes start beside their invoker, then use the same free
    // movement owner. Retargeting an open palette must not undo a user's drag.
    const anchor = anchorOnOpen && getTrigger()?.getBoundingClientRect();
    if (anchor) {
      const bottom = surfaceViewport(panel.ownerDocument).bottom - 12;
      const below = anchor.bottom + 8;
      place({ x: anchor.x + anchor.width / 2 - panel.offsetWidth / 2,
        y: below + panel.offsetHeight <= bottom ? below : anchor.top - panel.offsetHeight - 8 });
    }
    viewport?.addEventListener("resize", resize);
    viewport?.addEventListener("scroll", resize);
    window.addEventListener("resize", resize);
    document.addEventListener("fullscreenchange", resize);
    // Content changes keep the chosen top-left corner; viewport changes above
    // retain relative placement. Both still constrain the panel to the viewport.
    const removeSwipe = observeSheetSwipe(panel, () => dismiss());
    observer.observe(panel);
    return () => {
      placePanel.current = null;
      gesture.current = null;
      viewport?.removeEventListener("resize", resize);
      viewport?.removeEventListener("scroll", resize);
      window.removeEventListener("resize", resize);
      document.removeEventListener("fullscreenchange", resize);
      removeSwipe();
      observer.disconnect();
    };
  }, [open, trigger, anchorOnOpen, detached, defaultSize, minSize]);

  const panel = <SurfaceDocument.Provider value={surfaceDocument}>
    <section id={id} ref={panelRef} popover="manual" role="dialog" tabIndex={-1} className={`lr-floating-surface lr-floating-panel ${className}`}
      style={defaultSize}
      aria-label={title}
      onPointerDownCapture={() => { suppressDragClick.current = false; }}
      onPointerMove={event => {
        const drag = gesture.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
        if (!suppressDragClick.current && Math.hypot(dx, dy) < DRAG_ACTIVATION_DISTANCE_PX) return;
        suppressDragClick.current = true;
        placePanel.current?.(drag.kind === "move" ? { x: drag.rect.left + dx, y: drag.rect.top + dy }
          : { rect: drag.rect, dx, dy });
      }}
      onLostPointerCapture={() => { gesture.current = null; }}
      onPointerCancel={() => { suppressDragClick.current = false; }}
      onClickCapture={event => {
        if (suppressDragClick.current && event.detail > 0) { event.preventDefault(); event.stopPropagation(); }
        suppressDragClick.current = false;
      }}
      onToggle={event => {
        // React delivers nested details/popover toggles to this handler too.
        // Only this panel's native visibility owns its positioning lifetime.
        if (event.target !== event.currentTarget) return;
        const owner = event.currentTarget.ownerDocument;
        // The adopted panel remains open; an old-document close is not a user action.
        const open = event.currentTarget.matches(":popover-open") || owner !== document;
        if (!open && returnedClosed.current) return;
        returnedClosed.current = false;
        setOpen(open);
        onOpenChange?.(open, owner);
        if (open) {
          // Opening to read must not summon a phone's keyboard. The queued
          // toggle must also preserve focus already placed inside the panel.
          if (!event.currentTarget.contains(owner.activeElement)) event.currentTarget.focus({ preventScroll: true });
        } else {
          panelWindow.close();
          if (event.currentTarget.contains(document.activeElement)) focusTrigger();
        }
      }}>
      <header className="lr-floating-header" role="group" tabIndex={movable ? 0 : undefined} aria-label={movable ? t("floating.move") : title}
          aria-describedby={movable ? `${id}-move-hint` : undefined}
          onPointerDown={movable ? event => startGesture(event, "move") : undefined}
          onKeyDown={event => {
            if (!movable || event.target !== event.currentTarget || !event.key.startsWith("Arrow") || !panelRef.current) return;
            event.preventDefault();
            const rect = panelRef.current.getBoundingClientRect();
            placePanel.current?.({ x: rect.left + (event.key === "ArrowLeft" ? -24 : event.key === "ArrowRight" ? 24 : 0),
              y: rect.top + (event.key === "ArrowUp" ? -24 : event.key === "ArrowDown" ? 24 : 0) });
          }}>
        <span className="lr-floating-title">{movable && <Glyph name="grip" size={17} />}
          <b>{title}</b></span>
        <span id={`${id}-move-hint`} className="visually-hidden">{t("floating.moveHint")}</span>
        {detachable && !directWindow && !detached && panelWindowAPI(typeof window === "undefined" ? null : window) &&
          <Btn icon="pip" size="compact" quiet className="lr-popover-close" title="floating.detach"
            disabled={panelWindow.opening} busy={panelWindow.opening} textTooltip hintPlace="below"
            onClick={() => { void panelWindow.open(); }} />}
        {!detached && <Btn icon="x" size="compact" quiet className="lr-popover-close" title="common.close" textTooltip hintPlace="below" onClick={() => {
          panelRef.current?.hidePopover();
          focusTrigger();
        }} />}
      </header>
      <div ref={bodyRef} className="lr-floating-body lr-floating-scroll">
        {panelWindow.failed && <p className={directWindow ? "lr-floating-note" : "lr-floating-note c3-settings-error"} role={directWindow ? "status" : "alert"}>{directWindow
          ? t("floating.openedInPage")
          : t("floating.detachFailed")}</p>}
        {children}
      </div>
      {movable && <span className="lr-floating-resize"
        role="group" tabIndex={0} aria-label={t("floating.resize")} aria-describedby={`${id}-resize-hint`}
        onPointerDown={event => startGesture(event, "resize")} onKeyDown={event => {
          if (!event.key.startsWith("Arrow") || !panelRef.current) return;
          event.preventDefault();
          placePanel.current?.({ rect: panelRef.current.getBoundingClientRect(),
            dx: event.key === "ArrowLeft" ? -24 : event.key === "ArrowRight" ? 24 : 0,
            dy: event.key === "ArrowUp" ? -24 : event.key === "ArrowDown" ? 24 : 0 });
        }}><svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3 12 12 3M8 12l4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg></span>}
      <span id={`${id}-resize-hint`} className="visually-hidden">{t("floating.resizeHint")}</span>
    </section></SurfaceDocument.Provider>;
  // The stable portal target moves between documents without remounting content.
  return container ? <span ref={slot} style={{ display: "contents" }}>{createPortal(panel, container)}</span> : panel;
}
