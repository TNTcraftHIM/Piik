// Shared contextual guidance: an optional comic and localized caption.
// Truncated literal text needs only its full value. Hover and keyboard
// focus show guidance; help-only controls also toggle it on click/tap. Hover
// waits for intent; clicking the panel dismisses it without activating below it.
// Action controls keep their click and use a 500ms touch hold for guidance,
// hiding 1.5s after release and suppressing the trailing synthetic click.
// Alignment: the align prop is a desktop-tuned preference; whenever a show
// channel opens, the trigger's live viewport position is measured and
// start/center/end is re-picked so the panel never clips off-screen (rows
// wrap at narrow widths, so a static choice cannot hold). Player controls may
// use a complete left/right placement when the whole bar has empty space;
// otherwise prefer below the player, then above the playback bar.
// The native top layer
// avoids clipping by scrolling lists; the caret points back to the trigger.
// Styling in styles.css under "comic tooltip" / "glyph draw-in". SSR-safe:
// handlers only run in the browser.

import { elementVisible } from "../../ui/element-visible";
import { surfaceViewport } from "../../ui/window-appearance";
import {
  cloneElement,
  isValidElement,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Comic, type ComicKind } from "./Comic";
import { HintComic, isHintKind, type HintKind } from "./hints";
import { isCopyKey, say } from "../../ui/copy";
import { motionDuration, replaySvgAnimations } from "../../ui/animation";
import { useSurfaceDocument } from "../../ui/panel-window";
import { observePopover } from "../../ui/layer-history";
import { useTouchHold } from "./use-touch-hold";
import { comicStyle, getComicPresentation, type ComicTone, type ComicMotion } from "./comic-presentation";

const TOUCH_HIDE_MS = 1500;
export const HOVER_ENTER_MS = 380;
export const HOVER_WARM_ENTER_MS = 40;
export const HOVER_WARM_WINDOW_MS = 320;
// Minimum clearance the re-picked alignment keeps to each viewport edge.
const EDGE_MARGIN = 8;
export const CONTROL_GROUP_SELECTOR = "[data-tooltip-controls]";
export const HOVER_EXIT_GRACE_MS = 140;
// Paper panel before its mounted content is measured.
const FALLBACK_PANEL_HEIGHT = 96;

function playbackNotice(bar?: HTMLElement | null) {
  return bar?.dataset.tooltipControls === "playback" ? bar.querySelector(".lr-notice") : null;
}

type TooltipCoordinator = { active: (() => void) | null; lastClosedAt: number };
const coordinators = new WeakMap<Document, TooltipCoordinator>();

function getCoordinator(doc: Document | null | undefined): TooltipCoordinator | null {
  if (!doc) return null;
  let state = coordinators.get(doc);
  if (!state) {
    state = { active: null, lastClosedAt: 0 };
    coordinators.set(doc, state);
  }
  return state;
}

type Align = "center" | "start" | "end";
type Placement = "above" | "below" | "left" | "right";
// The selector identifies only the visible text, excluding icons and captions.
type OverflowText = { text: string; selector: string; visibleText?: string };
type TooltipContent =
  | { kind: ComicKind | HintKind; text?: string; shortcut?: string; content?: ReactNode; overflow?: OverflowText }
  | { kind?: ComicKind | HintKind; text: string; shortcut?: string; content?: ReactNode; overflow?: OverflowText }
  | { kind?: never; text?: string; shortcut?: string; content: ReactNode; overflow?: OverflowText }
  | { kind?: never; text?: string; shortcut?: string; content?: ReactNode; overflow: OverflowText };

export function Tooltip({
  kind,
  text,
  shortcut,
  content,
  tone,
  motion,
  className,
  place = "above",
  align = "center",
  toggleOnClick = false,
  autoOpen = false,
  disabled = false,
  overflow,
  children,
}: TooltipContent & {
  tone?: ComicTone;
  motion?: ComicMotion;
  className?: string;
  /** Preferred side; use below when the working content is above the control. */
  place?: "above" | "below";
  /** Preferred alignment; re-picked at open time if it would clip off-screen. */
  align?: Align;
  /** For help-only buttons; action controls keep click and touch long-press. */
  toggleOnClick?: boolean;
  /** Reveal new guidance once, retaining ordinary dismissal and focus. */
  autoOpen?: boolean;
  /** Suppress guidance while the control's own disclosure is open. */
  disabled?: boolean;
  children: ReactNode;
}) {
  const ownerDocument = useSurfaceDocument();
  const defaults = getComicPresentation(kind);
  const resolvedTone = tone ?? defaults.tone;
  const resolvedMotion = motion ?? defaults.motion;
  const tooltipId = useId();
  const wrapRef = useRef<HTMLSpanElement | null>(null);
  const tipRef = useRef<HTMLSpanElement | null>(null);
  const hold = useTouchHold(ownerDocument?.defaultView);
  const hideTimer = useRef<number | null>(null);
  const hoverTimer = useRef<number | null>(null);
  const panelUnmountTimer = useRef<number | null>(null);
  const longPressed = useRef(false);
  const [hoverOpen, setHoverOpen] = useState(false);
  const [focusOpen, setFocusOpen] = useState(false);
  const [pressOpen, setPressOpen] = useState(false);
  const [panelMounted, setPanelMounted] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  // True while the current gesture is a touch, so contextmenu can tell a
  // long-press from a mouse right-click without reading vendor event fields.
  const touchGesture = useRef(false);
  const hasContent = content !== undefined && content !== null && content !== false;
  const hasHint = kind !== undefined || text !== undefined || hasContent;
  const enabled = !disabled && (hasHint || overflowing);
  const caption = [overflowing ? overflow?.text : undefined, text].filter(Boolean).join("\n") || undefined;
  const interactionOpen = enabled && (hoverOpen || focusOpen || pressOpen);
  const trigger = isValidElement<{
      disabled?: boolean;
      "aria-label"?: string;
      "aria-describedby"?: string;
      "aria-expanded"?: boolean;
      "aria-controls"?: string;
      label?: string | { text: string };
      title?: string | { text: string };
    }>(children) ? children : null;
  const disabledTrigger = trigger?.props.disabled === true;
  const rawTriggerLabel = trigger
    ? trigger.props["aria-label"] ??
      trigger.props.label ??
      trigger.props.title
    : undefined;
  // A control names itself with a copy key or with text it already holds, as its own label does.
  const triggerLabel = typeof rawTriggerLabel === "object" ? rawTriggerLabel.text
    : rawTriggerLabel && isCopyKey(rawTriggerLabel) ? say(rawTriggerLabel) : rawTriggerLabel;
  const disabledTriggerLabel = disabledTrigger ? triggerLabel : undefined;
  const focusableWrap = enabled && (disabledTrigger || (overflowing && !kind && trigger?.type !== "button" && trigger?.type !== "select"));

  // A button with its own hint needs the clipped name only while the panel is mounted.
  // Overflow-only hints and focusable wrappers still need the measurement up front.
  const measureOverflow = panelMounted || trigger?.type !== "button" || disabledTrigger || !hasHint;
  useLayoutEffect(() => {
    const elements = overflow && measureOverflow
      ? Array.from(wrapRef.current?.querySelectorAll<HTMLElement>(overflow.selector) ?? [])
      : [];
    const view = elements[0]?.ownerDocument.defaultView;
    if (elements.length === 0 || !overflow || !view) {
      setOverflowing(false);
      return;
    }
    let disposed = false, frame = 0;
    const measure = () => {
      if (disposed) return;
      if (elements.length === 1) {
        const element = elements[0];
        if (element instanceof view.HTMLSelectElement) {
          // Native selects hide clipped text inside browser chrome. Measure the
          // current option at its intrinsic width with the same native styling.
          const option = element.selectedOptions[0];
          if (!option || !overflow.text) { setOverflowing(false); return; }
          const probe = element.cloneNode(false) as HTMLSelectElement;
          probe.removeAttribute("id");
          probe.style.cssText = "position: absolute; visibility: hidden; width: max-content; max-width: none";
          probe.append(option.cloneNode(true));
          element.after(probe);
          setOverflowing(probe.offsetWidth > element.offsetWidth);
          probe.remove();
          return;
        }
        // SVG topology labels are shortened before rendering; HTML names use CSS.
        const hidden = overflow.visibleText !== undefined && !elementVisible(element);
        setOverflowing(hidden || element.textContent !== (overflow.visibleText ?? overflow.text)
          || element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight);
        return;
      }
      setOverflowing(elements.some(element => element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight));
    };
    measure();
    // A clipped label can change its focus wrapper; measure outside resize delivery.
    const observer = new view.ResizeObserver(() => {
      view.cancelAnimationFrame(frame);
      frame = view.requestAnimationFrame(measure);
    });
    for (const element of elements) observer.observe(element);
    // Font loading can change text overflow without changing the clipped box.
    void elements[0].ownerDocument.fonts?.ready.then(measure);
    return () => { disposed = true; observer.disconnect(); view.cancelAnimationFrame(frame); };
  }, [overflow?.selector, overflow?.text, overflow?.visibleText, trigger?.type, trigger?.key, ownerDocument, measureOverflow]);

  useLayoutEffect(() => {
    // A hover/hold from the old window cannot pin guidance in the new one.
    dismissPanel();
    setPanelMounted(false);
  }, [ownerDocument]);

  useEffect(() => {
    if (enabled) return;
    dismissPanel();
  }, [enabled]);

  const mountPanel = () => {
    if (panelUnmountTimer.current !== null) {
      window.clearTimeout(panelUnmountTimer.current);
      panelUnmountTimer.current = null;
    }
    // A fresh gesture may reuse a panel still exiting or held by another input
    // channel. Its finished animations need the same replay as a fresh mount.
    const comic = panelMounted ? tipRef.current?.querySelector("svg") : null;
    if (comic) replaySvgAnimations(comic);
    setPanelMounted(true);
  };

  // Re-pick alignment from the trigger's live geometry. The configured align
  // wins when it fits and clears neighbouring controls; otherwise prefer
  // viewport fit and the least overlap (panel wider than
  // the viewport is impossible — CSS caps it — but stay total).
  const pickAlign = () => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const view = wrap.ownerDocument.defaultView;
    if (!view) return;
    const viewport = surfaceViewport(wrap.ownerDocument);
    const vw = viewport.width;
    if (!vw) return; // no layout (SSR/test): keep the prop alignment
    const vh = viewport.height;
    const x = viewport.left, y = viewport.top;
    const right = x + vw, bottom = y + vh;
    tipRef.current?.style.setProperty("--tooltip-max-width", `${Math.max(0, vw - EDGE_MARGIN * 2)}px`);
    tipRef.current?.style.setProperty("--tooltip-max-height", `${Math.max(0, vh - EDGE_MARGIN * 2)}px`);
    // Grid/flex layouts may stretch the interaction wrapper beyond its control.
    // Aim at the visible trigger rather than the wrapper's unused space.
    const rect = (wrap.firstElementChild ?? wrap).getBoundingClientRect();
    // Placement insets do not make a visible trigger offscreen: header controls sit in the integrated caption band.
    const shownTop = view.visualViewport?.offsetTop ?? 0;
    if (interactionOpen && (rect.width > 0 || rect.height > 0) && vh > 0
      && (rect.bottom <= shownTop || rect.top >= bottom || rect.right <= x || rect.left >= right)) {
      dismissPanelRef.current();
      return;
    }
    // Popovers and fullscreen present a separate subtree. Their DOM ancestors
    // outside that surface retain page geometry and cannot place its hints.
    const surface = wrap.closest<HTMLElement>("[popover], dialog:modal, :fullscreen");
    const insideSurface = (element: HTMLElement | null) => element && (!surface || surface.contains(element)) ? element : null;
    // A wrapped control row remains one working area, including on narrow screens.
    const controlBar = insideSurface(wrap.closest<HTMLElement>(CONTROL_GROUP_SELECTOR));
    const playback = controlBar?.dataset.tooltipControls === "playback";
    const avoid = controlBar?.getBoundingClientRect() ?? rect;
    // Clear the notice above the playback bar, including when its own close button has focus.
    const above = playbackNotice(controlBar)?.getBoundingClientRect().top ?? avoid.top;
    const player = playback ? insideSurface(wrap.closest<HTMLElement>("[data-tooltip-player]"))?.getBoundingClientRect() : undefined;
    const below = player?.bottom ?? avoid.bottom;
    const measured = panelMounted ? (tipRef.current?.offsetWidth ?? 0) : 0;
    const width = Math.max(0, Math.min(measured || 320, vw - EDGE_MARGIN * 2));
    // Same idea vertically: a control scrolled near the top has no room above,
    // and the panel would be cut off by the viewport edge.
    const panelHeight =
      (panelMounted ? tipRef.current?.offsetHeight : 0) || FALLBACK_PANEL_HEIGHT;
    const fitsAbove = above - panelHeight - EDGE_MARGIN >= y + EDGE_MARGIN;
    const fitsBelow = !vh || below + panelHeight + EDGE_MARGIN <= bottom - EDGE_MARGIN;
    let livePlace: Placement =
      place === "above"
        ? fitsAbove || !fitsBelow
          ? "above"
          : "below"
        : fitsBelow || !fitsAbove
          ? "below"
          : "above";
    const centerY = rect.top + rect.height / 2;
    const sideTop = Math.max(y + EDGE_MARGIN, Math.min(centerY - panelHeight / 2, bottom - panelHeight - EDGE_MARGIN));
    const fitsSideVertically = sideTop >= y + EDGE_MARGIN && sideTop + panelHeight <= (bottom || Infinity) - EDGE_MARGIN;
    // Use empty side space only when the whole panel fits close to its control.
    // Otherwise clear the entire strip that owns this control.
    if (playback) {
      // The screen edge is the side boundary when available, so a side panel
      // never hangs over the picture while clearing the bar.
      const sideAvoid = player ?? avoid;
      const nearLeft = rect.left - sideAvoid.left <= rect.width;
      const nearRight = sideAvoid.right - rect.right <= rect.width;
      const fitsLeft = nearLeft && sideAvoid.left - width - EDGE_MARGIN >= x + EDGE_MARGIN;
      const fitsRight = nearRight && sideAvoid.right + width + EDGE_MARGIN <= right - EDGE_MARGIN;
      livePlace = fitsSideVertically && (fitsLeft || fitsRight) ? fitsLeft ? "left" : "right"
        : fitsBelow ? "below" : "above";
    }
    const center = rect.left + rect.width / 2;
    const boxes: Record<Align, { left: number; right: number }> = {
      center: { left: center - width / 2, right: center + width / 2 },
      start: { left: rect.left, right: rect.left + width },
      end: { left: rect.right - width, right: rect.right },
    };
    const clipped = (box: { left: number; right: number }): number =>
      Math.max(0, x + EDGE_MARGIN - box.left) +
      Math.max(0, box.right - (right - EDGE_MARGIN));
    const order: Align[] = [
      align,
      ...(["center", "start", "end"] as Align[]).filter((a) => a !== align),
    ];
    let top = livePlace === "below" ? below + EDGE_MARGIN : above - panelHeight - EDGE_MARGIN;
    top = Math.max(y + EDGE_MARGIN, Math.min(top, bottom - panelHeight - EDGE_MARGIN));
    // Within the viewport, keep guidance off neighbouring control groups.
    // Reserve auto-hidden controls too: entering the player can reveal them.
    const controls = [...(surface ?? wrap.ownerDocument).querySelectorAll<HTMLElement>(CONTROL_GROUP_SELECTOR)]
      .filter(element => !element.contains(wrap) && element.getClientRects().length)
      .map(element => element.getBoundingClientRect());
    const boundedLeft = (left: number) => Math.max(x + EDGE_MARGIN, Math.min(left, right - width - EDGE_MARGIN));
    const overlap = (left: number, atTop = top) => controls.reduce((area, control) => area
      + Math.max(0, Math.min(left + width, control.right) - Math.max(left, control.left))
      * Math.max(0, Math.min(atTop + panelHeight + EDGE_MARGIN, control.bottom) - Math.max(atTop - EDGE_MARGIN, control.top)), 0);
    const leastClipped = Math.min(...order.map(a => clipped(boxes[a])));
    const candidates = order.filter(a => clipped(boxes[a]) === leastClipped);
    const selected = candidates.reduce((a, b) => overlap(boundedLeft(boxes[a].left)) <= overlap(boundedLeft(boxes[b].left)) ? a : b);
    let left = boundedLeft(boxes[selected].left);
    // If the preferred edge covers neighbouring controls, use the opposite
    // edge when it fits the viewport and leaves more of those controls clear.
    if (livePlace === "above" || livePlace === "below") {
      const opposite = livePlace === "above" ? "below" : "above";
      const oppositeFits = opposite === "above" ? fitsAbove : fitsBelow;
      const oppositeTop = opposite === "above" ? above - panelHeight - EDGE_MARGIN : below + EDGE_MARGIN;
      if (oppositeFits && overlap(left, oppositeTop) < overlap(left)) {
        livePlace = opposite;
        top = oppositeTop;
      }
    }
    // A neighbouring strip can cover both vertical placements. Keep an
    // ungrouped trigger attached by using its own side when that is clearer.
    if (!controlBar && fitsSideVertically && overlap(left) > 0) {
      for (const side of ["right", "left"] as const) {
        const candidate = side === "right" ? rect.right + EDGE_MARGIN : rect.left - width - EDGE_MARGIN;
        if (candidate === boundedLeft(candidate) && overlap(candidate, sideTop) < overlap(left, top)) {
          livePlace = side;
          left = candidate;
          top = sideTop;
        }
      }
    }
    let caret = Math.max(14, Math.min(center - left, width - 14));
    if (livePlace === "left") {
      left = (player ?? avoid).left - width - EDGE_MARGIN;
      top = sideTop;
      caret = Math.max(14, Math.min(centerY - top, panelHeight - 14));
    } else if (livePlace === "right") {
      left = (player ?? avoid).right + EDGE_MARGIN;
      top = sideTop;
      caret = Math.max(14, Math.min(centerY - top, panelHeight - 14));
    }
    const tip = tipRef.current;
    if (!tip) return;
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
    // The caret's absolute position starts inside the panel's border.
    const border = parseFloat(view.getComputedStyle(tip).borderLeftWidth) || 0;
    tip.style.setProperty("--tooltip-caret", `${caret - border}px`);
    tip.setAttribute("data-placement", livePlace);
  };

  // Single owner of panel placement: while the tooltip may be open (hover,
  // focus, or long-press), viewport resize/scroll re-picks the alignment so
  // the panel stays inside the viewport mid-open — no page-level clamps.
  const pickAlignRef = useRef(pickAlign);
  pickAlignRef.current = pickAlign;
  useEffect(() => {
    if (!autoOpen || !enabled) return;
    mountPanel();
    pickAlignRef.current();
    setPressOpen(true);
  }, [autoOpen, enabled, kind, text, ownerDocument]);
  useLayoutEffect(() => {
    const tip = tipRef.current;
    if (panelMounted) {
      // Native top layer escapes couch, table and source-list overflow without
      // a portal or a second set of trigger/interaction owners.
      const view = tip?.ownerDocument.defaultView;
      if (!tip || !view) return;
      const openAndPlace = () => {
        if (!tip.matches(":popover-open")) tip.showPopover();
        pickAlignRef.current();
      };
      try {
        openAndPlace();
      } catch {
        // Restoring focus during native popover dismissal can reject synchronous showPopover.
        const frame = view.requestAnimationFrame(() => {
          try { openAndPlace(); } catch { /* detached */ }
        });
        return () => view.cancelAnimationFrame(frame);
      }
    } else if (tip?.matches(":popover-open")) {
      try { tip.hidePopover(); } catch { /* already closed */ }
    }
  }, [panelMounted, caption, kind]);
  useLayoutEffect(() => {
    if (!ownerDocument || !panelMounted) return;
    const fullscreenChanged = () => {
      const tip = tipRef.current;
      if (!tip?.matches(":popover-open")) return;
      const fullscreen = ownerDocument.fullscreenElement;
      if (fullscreen && wrapRef.current && !fullscreen.contains(wrapRef.current)) { dismissPanel(); return; }
      // An already-open popover otherwise remains below the new fullscreen root.
      tip.hidePopover();
      tip.showPopover();
      pickAlignRef.current();
    };
    ownerDocument.addEventListener("fullscreenchange", fullscreenChanged);
    return () => ownerDocument.removeEventListener("fullscreenchange", fullscreenChanged);
  }, [ownerDocument, panelMounted]);
  useEffect(() => {
    const view = ownerDocument?.defaultView;
    if (!interactionOpen || !panelMounted || !view) return;
    let frame = 0;
    const schedulePick = () => {
      view.cancelAnimationFrame(frame);
      frame = view.requestAnimationFrame(() => pickAlignRef.current());
    };
    // A parent popover places itself after opening, and movable panels update
    // their inset without scrolling the page. Follow that owner's final layout.
    const surface = wrapRef.current?.closest<HTMLElement>("[popover]");
    const observer = new view.ResizeObserver(schedulePick);
    const anchor = wrapRef.current?.firstElementChild ?? wrapRef.current;
    const visibility = new view.IntersectionObserver(entries => {
      if (!entries.at(-1)?.isIntersecting) dismissPanel();
    });
    if (anchor) visibility.observe(anchor);
    const bar = wrapRef.current?.closest<HTMLElement>(CONTROL_GROUP_SELECTOR);
    let notice = playbackNotice(bar);
    for (const element of [wrapRef.current, wrapRef.current?.firstElementChild,
      bar, notice, tipRef.current, surface]) if (element) observer.observe(element);
    const containsControls = (node: Node) => node instanceof view.Element
      && (node.matches(CONTROL_GROUP_SELECTOR) || node.querySelector(CONTROL_GROUP_SELECTOR) !== null);
    const controls = new MutationObserver(records => {
      if (bar?.dataset.tooltipControls === "playback" && records.some(record => bar.contains(record.target))) {
        const next = playbackNotice(bar);
        if (next !== notice) {
          if (notice) observer.unobserve(notice);
          if (next) observer.observe(next);
          notice = next;
          schedulePick();
          return;
        }
      }
      if (records.some(record => Array.from(record.addedNodes).some(containsControls)
        || Array.from(record.removedNodes).some(containsControls))) schedulePick();
    });
    // A remote share can add an actionable offer while a hint is open.
    controls.observe(surface ?? ownerDocument.body, { childList: true, subtree: true });
    // A moving ancestor can carry a focused trigger without resizing it or the whole toolbar.
    const moved = (event: TransitionEvent) => {
      if (event.target instanceof view.Element && event.target.contains(anchor ?? null)) schedulePick();
    };
    const movement = new MutationObserver(schedulePick);
    if (surface) movement.observe(surface, { attributes: true, attributeFilter: ["style"] });
    schedulePick();
    const viewport = view.visualViewport;
    viewport?.addEventListener("resize", schedulePick);
    viewport?.addEventListener("scroll", schedulePick);
    view.addEventListener("resize", schedulePick);
    view.addEventListener("scroll", schedulePick, true);
    view.addEventListener("transitionend", moved, true);
    view.addEventListener("transitioncancel", moved, true);
    return () => {
      view.cancelAnimationFrame(frame);
      observer.disconnect();
      movement.disconnect();
      visibility.disconnect();
      controls.disconnect();
      viewport?.removeEventListener("resize", schedulePick);
      viewport?.removeEventListener("scroll", schedulePick);
      view.removeEventListener("resize", schedulePick);
      view.removeEventListener("scroll", schedulePick, true);
      view.removeEventListener("transitionend", moved, true);
      view.removeEventListener("transitioncancel", moved, true);
    };
  }, [panelMounted, interactionOpen, caption, kind, ownerDocument]);

  useEffect(() => {
    const tip = tipRef.current;
    if (interactionOpen || !panelMounted || !tip) return;
    panelUnmountTimer.current = window.setTimeout(() => {
      panelUnmountTimer.current = null;
      setPanelMounted(false);
    }, motionDuration(tip, "control"));
    return () => {
      if (panelUnmountTimer.current !== null) {
        window.clearTimeout(panelUnmountTimer.current);
        panelUnmountTimer.current = null;
      }
    };
  }, [panelMounted, interactionOpen]);

  useEffect(
    () => () => {
      if (hideTimer.current !== null) window.clearTimeout(hideTimer.current);
      if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current);
      if (panelUnmountTimer.current !== null) {
        window.clearTimeout(panelUnmountTimer.current);
      }
    },
    [],
  );

  // Clicking elsewhere dismisses guidance regardless of how it was opened.
  useEffect(() => {
    if (!interactionOpen) return;
    const dismiss = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) {
        dismissPanel();
      }
    };
    ownerDocument?.addEventListener("pointerdown", dismiss);
    return () => ownerDocument?.removeEventListener("pointerdown", dismiss);
  }, [interactionOpen, ownerDocument]);

  const cancelHover = () => {
    if (hoverTimer.current !== null) {
      window.clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
    }
  };
  const dismissPanel = () => {
    cancelHover();
    hold.cancel();
    if (hideTimer.current !== null) window.clearTimeout(hideTimer.current);
    hideTimer.current = null;
    setHoverOpen(false);
    setPressOpen(false);
    setFocusOpen(false);
  };
  const dismissPanelRef = useRef(dismissPanel);
  dismissPanelRef.current = dismissPanel;
  useLayoutEffect(() => {
    if (!interactionOpen) return;
    const coord = getCoordinator(ownerDocument);
    if (!coord) return;
    const dismiss = () => dismissPanelRef.current();
    coord.active?.();
    coord.active = dismiss;
    return () => {
      if (coord.active !== dismiss) return;
      coord.active = null;
      coord.lastClosedAt = Date.now();
    };
  }, [interactionOpen, ownerDocument]);
  useLayoutEffect(() => {
    const tip = tipRef.current;
    if (!interactionOpen || !tip) return;
    return observePopover(tip, () => {
      const style = ownerDocument?.defaultView?.getComputedStyle(tip);
      return style?.visibility === "visible" && style.opacity !== "0" ? dismissPanel : null;
    }, toggleOnClick && pressOpen);
  }, [interactionOpen, ownerDocument, toggleOnClick, pressOpen]);
  return (
    <span
      ref={wrapRef}
      className={`lr-comic-tip-wrap${className ? ` ${className}` : ""}${toggleOnClick ? " is-help-only" : ""}${disabledTrigger ? " is-disabled-trigger" : ""}${hoverOpen ? " is-hover-open" : ""}${focusOpen ? " is-focus-open" : ""}${pressOpen ? " is-tip-open" : ""}`}
      tabIndex={focusableWrap ? 0 : undefined}
      role={focusableWrap ? "group" : undefined}
      aria-label={disabledTriggerLabel ?? (focusableWrap ? trigger?.props["aria-label"] ?? overflow?.text : undefined)}
      aria-describedby={disabledTrigger && caption && interactionOpen ? tooltipId : undefined}
      onPointerEnter={(event) => {
        if (!enabled || event.pointerType === "touch" || event.buttons !== 0) return;
        cancelHover();
        if (interactionOpen) {
          setHoverOpen(true);
          return;
        }
        const coord = getCoordinator(ownerDocument);
        const warmed = Boolean(coord && (coord.active || Date.now() - coord.lastClosedAt <= HOVER_WARM_WINDOW_MS));
        const delay = warmed ? HOVER_WARM_ENTER_MS : HOVER_ENTER_MS;
        // No mounted panel or invisible hit area while passing over a control.
        hoverTimer.current = window.setTimeout(() => {
          hoverTimer.current = null;
          pickAlignRef.current();
          mountPanel();
          setHoverOpen(true);
        }, delay);
      }}
      onPointerLeave={(event) => {
        if (event.pointerType === "touch") return;
        cancelHover();
        if (!hoverOpen) return;
        // A two-row playback bar lies between some triggers and their hint.
        // A short grace lets the pointer cross it without an invisible hit
        // target covering neighbouring buttons.
        hoverTimer.current = window.setTimeout(() => {
          hoverTimer.current = null;
          setHoverOpen(false);
        }, HOVER_EXIT_GRACE_MS);
      }}
      onFocus={(event) => {
        if (!enabled) return;
        pickAlign();
        if ((event.target as HTMLElement).matches(":focus-visible")) {
          cancelHover();
          mountPanel();
          setFocusOpen(true);
        }
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setFocusOpen(false);
          if (toggleOnClick) setPressOpen(false);
        }
      }}
      onPointerDown={(event) => {
        cancelHover();
        if (event.pointerType !== "touch" && !toggleOnClick && !tipRef.current?.contains(event.target as Node)) {
          dismissPanel();
        }
        // A suppression token belongs only to the click synthesized for the
        // completed long-press. A later touch starts a new, actionable gesture.
        longPressed.current = false;
        hold.cancel();
        if (tipRef.current?.contains(event.target as Node)) {
          // Reading/scrolling the panel is not another trigger long-press.
          if (hideTimer.current !== null) window.clearTimeout(hideTimer.current);
          hideTimer.current = null;
          return;
        }
        touchGesture.current = event.pointerType === "touch";
        if (!enabled || event.pointerType !== "touch") return;
        hold.start(event, () => {
          longPressed.current = true;
          mountPanel();
          pickAlign();
          setPressOpen(true);
        });
      }}
      onPointerUp={() => {
        hold.cancel();
        if (longPressed.current && enabled) {
          if (hideTimer.current !== null) window.clearTimeout(hideTimer.current);
          hideTimer.current = window.setTimeout(() => {
            hideTimer.current = null;
            longPressed.current = false;
            setPressOpen(false);
          }, TOUCH_HIDE_MS);
        }
      }}
      onPointerCancel={(event) => {
        hold.cancel();
        longPressed.current = false;
        if (hideTimer.current !== null) {
          window.clearTimeout(hideTimer.current);
          hideTimer.current = null;
        }
        if (!tipRef.current?.contains(event.target as Node)) setPressOpen(false);
      }}
      onPointerMove={(event) => {
        if (event.pointerType === "touch") hold.move(event);
      }}
      onContextMenu={(event) => {
        // Long-press on a wrapped control means "show the hint", never the
        // native context menu. Only that gesture is suppressed: a mouse
        // right-click (no touch pointerdown) and any menu raised over a text
        // field (its paste/select entries are the only way in) stay native.
        if (!enabled || !touchGesture.current) return;
        if (
          (event.target as HTMLElement).closest(
            "input, textarea, [contenteditable=\"true\"]",
          )
        ) {
          return;
        }
        event.preventDefault();
      }}
      onClickCapture={(event) => {
        // The synthetic click after a long-press must not fire the control.
        if (longPressed.current) {
          longPressed.current = false;
          event.preventDefault();
          event.stopPropagation();
        } else if (tipRef.current?.contains(event.target as Node)) {
          // This click only clears guidance; never pass it to a covered action.
          event.stopPropagation();
          // Dragging to select a caption or full nickname is still reading.
          const selection = ownerDocument?.getSelection();
          if (!selection?.isCollapsed && tipRef.current.contains(selection?.anchorNode ?? null)) return;
          dismissPanel();
        } else if (!toggleOnClick && event.detail !== 0) {
          dismissPanel();
        }
      }}
      onClick={enabled && toggleOnClick && !disabledTrigger ? (event) => {
        if (tipRef.current?.contains(event.target as Node)) return;
        if (pressOpen) {
          dismissPanel();
        } else {
          mountPanel();
          pickAlign();
          setPressOpen(true);
        }
      } : undefined}
    >
      {trigger && (caption || hasContent || toggleOnClick) ? cloneElement(trigger, {
        "aria-describedby": [trigger.props["aria-describedby"], interactionOpen ? tooltipId : undefined].filter(Boolean).join(" ") || undefined,
        "aria-expanded": toggleOnClick ? interactionOpen : trigger.props["aria-expanded"],
        "aria-controls": toggleOnClick ? tooltipId : trigger.props["aria-controls"],
      }) : children}
      <span ref={tipRef} id={tooltipId} popover="manual"
        onToggle={event => { if (event.newState === "closed" && pressOpen) dismissPanel(); }}
        data-tone={resolvedTone}
        style={comicStyle(resolvedTone)}
        className={`lr-comic-tip${kind ? " has-comic" : ""}${hasContent ? " has-structured" : ""}${caption !== undefined ? " is-text" : ""}`}
        role="tooltip" aria-label={caption || hasContent ? undefined : triggerLabel} aria-hidden={!interactionOpen || (!caption && !hasContent && !triggerLabel)}>
        {panelMounted ? <span className="lr-comic-tip-content">
          {kind ? isHintKind(kind)
              ? <HintComic kind={kind} size={172} tone={resolvedTone} motion={resolvedMotion} />
              : <Comic kind={kind} theme="paper" size={172} tone={resolvedTone} motion={resolvedMotion} /> : null}
          {hasContent ? <>
            {overflowing && overflow?.text && <span className="lr-tip-overflow-name">{overflow.text}</span>}
            {content}
          </> : caption !== undefined ? <span className={`lr-comic-tip-caption${shortcut ? " has-shortcut" : ""}`}>
            <span>{caption}</span>
            {shortcut && <kbd className="lr-tip-kbd">{shortcut}</kbd>}
          </span> : null}
        </span> : null}
      </span>
    </span>
  );
}
