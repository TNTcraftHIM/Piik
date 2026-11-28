import { DRAG_ACTIVATION_DISTANCE_PX } from "../../ui/control-timing";
import { useImperativeHandle, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { useLayerHistory } from "../../ui/layer-history";
import { surfaceViewport } from "../../ui/window-appearance";
import { usePanelWindow, panelWindowAPI, SurfaceDocument, PANEL_SIZE } from "../../ui/panel-window";
import { Btn } from "./primitives";
import "./floating-panel.css";

const COMPACT_SIZE = { width: 304, height: undefined };
type PanelGesture = "move" | "nw" | "se";
type PanelChange = { x: number; y: number } | { rect: DOMRect; corner: "nw" | "se"; dx: number; dy: number };

/** Native visibility owns the shell; content owns its session, draft and reading position. */
export interface PanelWindowControl { open(): Promise<boolean>; close(): void }
export function FloatingPanel({ onDetachedTrigger, onNativeReady, closeOnReturn = false, windowControl, id, trigger, title, compact = false, anchorOnOpen = false, placementArea, detachable = false, directWindow = false, detachedAction = directWindow ? "return" : "focus", className = "", children, onOpenChange }: {
  id: string; trigger: string | RefObject<HTMLElement | null>; title: string; compact?: boolean; className?: string;
  onDetachedTrigger?: () => void;
  onNativeReady?: (owner: Document) => void;
  closeOnReturn?: boolean;
  windowControl?: RefObject<PanelWindowControl | null>;
  anchorOnOpen?: boolean;
  placementArea?: (trigger: HTMLElement) => HTMLElement | undefined;
  detachable?: boolean;
  directWindow?: boolean;
  detachedAction?: "focus" | "return";
  children: ReactNode; onOpenChange?: (open: boolean, ownerDocument: Document) => void;
}) {
  const { t } = useCopy();
  const [open, setOpen] = useState(false);
  const panelRef = useRef<HTMLElement>(null);
  const returnedClosed = useRef(false);
  const opening = useRef<Promise<boolean> | null>(null);
  const panelWindow = usePanelWindow(detachable || directWindow, owner => {
    if ((directWindow || closeOnReturn) && owner === document) {
      returnToPage(owner);
    }
  }, onNativeReady);
  const { container, slot, surfaceDocument, detached } = panelWindow;
  useImperativeHandle(windowControl, () => ({
    open: () => openWindow(PANEL_SIZE),
    close: panelWindow.close,
  }));
  const defaultSize = compact ? COMPACT_SIZE : directWindow ? { width: PANEL_SIZE.width, height: PANEL_SIZE.width } : PANEL_SIZE;
  const position = useRef({ x: 1, y: 1 });
  const preferredSize = useRef(defaultSize);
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

  function openWindow(size: typeof PANEL_SIZE = { width: PANEL_SIZE.width, height: PANEL_SIZE.width }) {
    if (detached) return Promise.resolve(true);
    if (opening.current) return opening.current;
    if (panelWindow.opening) return Promise.resolve(false);
    opening.current = panelWindow.open(size).then(() => {
      const panel = panelRef.current;
      if (panel && panel.ownerDocument !== document) return true;
      // A refused request keeps the in-page panel usable.
      panel?.showPopover();
      return false;
    }).finally(() => { opening.current = null; });
    return opening.current;
  }

  useLayoutEffect(() => {
    const invoker = getTrigger();
    if ((!directWindow && !detached) || !invoker) return;
    const toggleWindow = (event: MouseEvent) => {
      if (detached) {
        event.preventDefault();
        if (onDetachedTrigger) onDetachedTrigger();
        else if (detachedAction === "return") {
          if (!directWindow && !closeOnReturn) returnToPage(document);
          panelWindow.close();
        } else surfaceDocument?.defaultView?.focus();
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
  }, [directWindow, closeOnReturn, onDetachedTrigger, detachedAction, trigger, detached, surfaceDocument, panelWindow.opening, panelWindow.open, panelWindow.close]);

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
      onOpenChange?.(false, owner);
      return true;
    };
    // Adoption removes native popovers from the old document's top layer.
    if (surfaceDocument && (surfaceDocument !== document || !returnedClosed.current) && !hideOutsideFullscreen()) panel.showPopover();
    owner.addEventListener("fullscreenchange", hideOutsideFullscreen);
    return () => owner.removeEventListener("fullscreenchange", hideOutsideFullscreen);
  }, [surfaceDocument]);

  useLayerHistory(panelRef, open && !detached);

  useLayoutEffect(() => {
    if (!surfaceDocument) return;
    if (surfaceDocument !== document) surfaceDocument.title = `${title} · Piik`;
  }, [surfaceDocument, title]);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!open || !panel) return;
    const owner = panel.ownerDocument;
    const hideOnEscape = (event: KeyboardEvent) => {
      // Inner guidance/disclosures consume Escape before the containing window.
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing ||
        owner.querySelector('[popover="auto"]:popover-open, dialog:modal')) return;
      const panels = [...owner.querySelectorAll<HTMLElement>(".lr-floating-panel:popover-open")];
      if (!panels.length) return;
      const topmost = panels.reduce((top, next) => Number(next.dataset.openedAt) >= Number(top.dataset.openedAt) ? next : top);
      if (topmost !== panel) return;
      event.preventDefault();
      if (owner !== document) { owner.defaultView?.close(); return; }
      const restoreFocus = panel.contains(owner.activeElement);
      panel.hidePopover();
      if (restoreFocus) focusTrigger();
    };
    owner.addEventListener("keydown", hideOnEscape);
    return () => owner.removeEventListener("keydown", hideOnEscape);
  }, [open, surfaceDocument]);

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
    let area: HTMLElement | undefined;
    const observer = new ResizeObserver(() => place({ x: panel.offsetLeft, y: panel.offsetTop }));
    const place = (change?: PanelChange) => {
      // Native hiding/adoption can precede React's effect cleanup. Only this
      // document's visible panel can update its remembered in-page position.
      if (panel.ownerDocument !== document || !panel.matches(":popover-open")) return;
      const bounds = surfaceViewport(panel.ownerDocument);
      const invoker = getTrigger();
      const nextArea = invoker ? placementArea?.(invoker) : undefined;
      if (nextArea !== area) {
        if (area) observer.unobserve(area);
        area = nextArea;
        if (area) observer.observe(area);
      }
      const region = area?.getBoundingClientRect();
      const visible = region && region.width > 0 && region.height > 0;
      const left = Math.max(bounds.left, visible ? region.left : bounds.left) + 12;
      const top = Math.max(bounds.top, visible ? region.top : bounds.top) + 12;
      const right = Math.min(bounds.right, visible ? region.right : bounds.right) - 12;
      const bottom = Math.min(bounds.bottom, visible ? region.bottom : bounds.bottom) - 12;
      const maxWidth = Math.max(0, right - left), maxHeight = Math.max(0, bottom - top);
      let point = change && "x" in change ? change : undefined;
      if (change && "corner" in change) {
        const { rect, corner, dx, dy } = change;
        const nw = corner === "nw";
        // Hold the opposite corner steady; viewport changes only constrain the
        // rendered size, while deliberate resizing writes the room UI preference.
        const availableWidth = nw ? rect.right - left : left + maxWidth - rect.left;
        const availableHeight = nw ? rect.bottom - top : top + maxHeight - rect.top;
        const w = Math.min(availableWidth, Math.max(Math.min(compact ? 264 : 320, maxWidth), rect.width + (nw ? -dx : dx)));
        const h = Math.min(availableHeight, Math.max(Math.min(compact ? 240 : 360, maxHeight), rect.height + (nw ? -dy : dy)));
        preferredSize.current = { width: w, height: h };
        point = { x: nw ? rect.right - w : rect.left, y: nw ? rect.bottom - h : rect.top };
      }
      panel.style.width = `${Math.min(preferredSize.current.width, maxWidth)}px`;
      panel.style.maxHeight = `${maxHeight}px`;
      const preferredHeight = preferredSize.current.height;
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
    observer.observe(panel);
    return () => {
      placePanel.current = null;
      gesture.current = null;
      viewport?.removeEventListener("resize", resize);
      viewport?.removeEventListener("scroll", resize);
      window.removeEventListener("resize", resize);
      document.removeEventListener("fullscreenchange", resize);
      observer.disconnect();
    };
  }, [open, trigger, compact, anchorOnOpen, placementArea, detached]);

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
          : { rect: drag.rect, corner: drag.kind, dx, dy });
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
          event.currentTarget.dataset.openedAt = String(performance.now());
          // Opening to read must not summon a phone's keyboard. The queued
          // toggle must also preserve focus already placed inside the panel.
          if (!event.currentTarget.contains(owner.activeElement)) event.currentTarget.focus({ preventScroll: true });
        } else {
          panelWindow.close();
          if (event.currentTarget.contains(document.activeElement)) focusTrigger();
        }
      }}>
      <header className="lr-floating-header" role="group" tabIndex={detached ? undefined : 0} aria-label={detached ? title : t("floating.move")}
          aria-describedby={detached ? undefined : `${id}-move-hint`}
          onPointerDown={detached ? undefined : event => startGesture(event, "move")}
          onKeyDown={event => {
            if (detached || event.target !== event.currentTarget || !event.key.startsWith("Arrow") || !panelRef.current) return;
            event.preventDefault();
            const rect = panelRef.current.getBoundingClientRect();
            placePanel.current?.({ x: rect.left + (event.key === "ArrowLeft" ? -24 : event.key === "ArrowRight" ? 24 : 0),
              y: rect.top + (event.key === "ArrowUp" ? -24 : event.key === "ArrowDown" ? 24 : 0) });
          }}>
        <span className="lr-floating-title">{!detached && <Glyph name="grip" size={17} />}
          <b>{title}</b></span>
        <span id={`${id}-move-hint`} className="visually-hidden">{t("floating.moveHint")}</span>
        {detachable && !directWindow && !detached && panelWindowAPI(typeof window === "undefined" ? null : window) &&
          <Btn icon="pip" size="dense" quiet className="lr-popover-close" title="floating.detach"
            disabled={panelWindow.opening} busy={panelWindow.opening} hint="hint-window-detach" hintPlace="below"
            onClick={() => { void panelWindow.open(); }} />}
        {!detached && <Btn icon="x" size="dense" quiet className="lr-popover-close" title="common.close" onClick={() => {
          panelRef.current?.hidePopover();
          focusTrigger();
        }} />}
      </header>
      <div className="lr-floating-body lr-floating-scroll">
        {panelWindow.failed && <p className="lr-floating-error" role="status">{directWindow
          ? t("floating.openedInPage")
          : t("floating.detachFailed")}</p>}
        {children}
      </div>
      {!detached && (["nw", "se"] as const).map(corner => <span key={corner} className={`lr-floating-resize is-${corner}`}
        role="group" tabIndex={0} aria-label={t("floating.resize")} aria-describedby={`${id}-resize-hint`}
        onPointerDown={event => startGesture(event, corner)} onKeyDown={event => {
          if (!event.key.startsWith("Arrow") || !panelRef.current) return;
          event.preventDefault();
          placePanel.current?.({ rect: panelRef.current.getBoundingClientRect(), corner,
            dx: event.key === "ArrowLeft" ? -24 : event.key === "ArrowRight" ? 24 : 0,
            dy: event.key === "ArrowUp" ? -24 : event.key === "ArrowDown" ? 24 : 0 });
        }}><svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3 12 12 3M8 12l4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg></span>)}
      <span id={`${id}-resize-hint`} className="visually-hidden">{t("floating.resizeHint")}</span>
    </section></SurfaceDocument.Provider>;
  // The stable portal target moves between documents without remounting content.
  return container ? <span ref={slot} style={{ display: "contents" }}>{createPortal(panel, container)}</span> : panel;
}
