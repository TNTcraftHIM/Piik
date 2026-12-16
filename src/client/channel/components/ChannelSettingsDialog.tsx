import { createContext, useContext, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type PointerEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Btn } from "../../components/living/primitives";
import { useCopy, type CopyKey } from "../../ui/copy";
import type { UnsupportedVideoFormat } from "../../native/wire";
import type { GlyphName } from "../../ui/icons";
import { useSurfaceDocument } from "../../ui/panel-window";
import { surfaceViewport } from "../../ui/window-appearance";
import { PHONE_WIDTH } from "../../lib/use-element-width";
import type { ChannelView } from "../types";
import { ChannelAction } from "./ChannelAction";
import { channelErrorCopy, channelErrorPresentation, type ChannelErrorInput } from "../../ui/error-presentation";
import { GuideLink } from "../../components/GuideLink";
import { reloadFromRoomLayer, useLayer, useLayerHistory } from "../../ui/layer-history";
import { useSettingsAction } from "../../ui/use-settings-action";
import { motionDuration } from "../../ui/animation";
import { slidePage } from "../../components/living/use-page-transition";
import "./channel-settings-dialog.css";

/** The footer of the dialog a step renders in: `undefined` outside a dialog, `null` until that footer exists. */
const ActionsSlot = createContext<HTMLElement | null | undefined>(undefined);

/**
 * A step's action row. In a dialog it renders in the footer, outside the scrolling area: it stays in reach and
 * covers no content, and the step keeps the state its actions read. Outside a dialog the row stays in place.
 * A submit action names its form with `form`. The way back to an earlier step is the row's `lead`: it keeps the
 * row's start in every step, and the actions that leave or finish the step keep its end and wrap as one group.
 */
export function ChannelSettingsActions({ lead, children }: { lead?: ReactNode; children: ReactNode }) {
  const slot = useContext(ActionsSlot);
  const row = <div className="c3-form-actions">{lead
    ? <><span className="c3-form-actions-lead">{lead}</span><span className="c3-form-actions">{children}</span></> : children}</div>;
  return slot === undefined ? row : slot && createPortal(row, slot);
}

export interface SettingsDialogControl { close(): void }

export interface SettingsDialogSubpage {
  /** Active subpage identifier, or `null` when on the root page. */
  pageKey: string | null;
  /** Title shown in the subpage header (retained while the subpage exits). */
  title?: string;
  onBack(): void;
  /** Renders the subpage body for the currently displayed key, including while sliding out. */
  render(displayedKey: string | null): ReactNode;
}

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

/** Task contents keep their own state; the native modal owns focus and dismissal. */
export function ChannelSettingsDialog({ control, title, caption, compact = false, sheet = false, material = "surface", connection, error = null, className = "", dismissOnBackdrop = false, closeDisabled = false, alert = false, describedBy, onBack, subpage, onClose, children }: {
  /** Dismisses the dialog the way its close control does, for a task action that also finishes it. */
  control?: RefObject<SettingsDialogControl | null>;
  /** A decision between Cancel and one verb: Cancel and Escape dismiss it, and no close control competes with Cancel. */
  alert?: boolean; describedBy?: string;
  /**
   * A settings page the person works through and returns to is a sheet beside the content rather than over its middle.
   * Above a phone it takes the place the workspace around it declares with `data-sheet-slot`, the companion's: below
   * the header, above any bar, at the frame's end edge. Without a workspace it docks to the window's end edge. The room
   * is dimmed exactly when a click on it does not close the sheet. An undimmed sheet leaves along its edge before it
   * closes.
   */
  sheet?: boolean;
  /**
   * The way from a page back to the list of pages that led to it. Its control leads the title on the title's own line
   * and takes focus when a page is entered; Escape and the platform's Back take the same way before they close the
   * dialog. A page's title names the page alone: the way back already leads to the list.
   */
  onBack?(): void;
  /**
   * A nested subpage inside a side drawer: entering slides an opaque layer over the stationary root page from the
   * drawer's edge at the workspace-pane cadence, and returning slides only that layer out while the close control stays
   * pinned in place.
   */
  subpage?: SettingsDialogSubpage;
  connection?: ChannelView["connection"]; title: string; caption?: string; compact?: boolean; material?: "surface" | "image"; error?: ChannelErrorInput; className?: string; dismissOnBackdrop?: boolean; closeDisabled?: boolean; onClose(): void; children: ReactNode;
}) {
  const ownerDocument = useSurfaceDocument();
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLElement>(null);
  const back = useRef<HTMLSpanElement>(null);
  const subpageLayer = useRef<HTMLDivElement>(null);
  const subpageContent = useRef<HTMLDivElement>(null);
  const hasSubpage = subpage !== undefined;
  const subpageOpen = Boolean(subpage?.pageKey);
  const [subpageView, setSubpageView] = useState<{
    state: "open" | "closing" | "closed";
    key: string | null;
    title: string;
    initial: boolean;
  }>(() => ({
    state: subpageOpen ? "open" : "closed",
    key: subpage?.pageKey ?? null,
    title: subpage?.title ?? "",
    initial: subpageOpen,
  }));
  if (subpage && subpage.pageKey && (subpageView.state !== "open" || subpageView.key !== subpage.pageKey || subpageView.title !== (subpage.title ?? ""))) {
    setSubpageView({
      state: "open",
      key: subpage.pageKey,
      title: subpage.title ?? "",
      initial: subpageView.state === "open" && subpageView.key === subpage.pageKey ? subpageView.initial : false,
    });
  }
  // A page the dialog opens on keeps the dialog's first focus; entering one later moves focus to its way back.
  const paged = useRef(!!onBack);
  const [actions, setActions] = useState<HTMLElement | null>(null);
  // A dismissed dialog leaves Escape, Back and input at once, and closes once its exit has run.
  const [closing, setClosing] = useState(false);
  const dismiss = () => setClosing(true);
  useImperativeHandle(control, () => ({ close: dismiss }), []);
  const backdropPointer = useRef<number | null>(null);
  const titleId = useId();
  const subpageTitleId = useId();
  const { t } = useCopy();
  const integrated = ownerDocument?.defaultView?.piikNativeWindow === "integrated"
    || ownerDocument?.documentElement?.dataset?.piikNativeWindow === "integrated";
  const outside = (event: PointerEvent<HTMLDialogElement>) => {
    if (integrated && event.clientY < surfaceViewport(event.currentTarget.ownerDocument).top) return false;
    const bounds = event.currentTarget.getBoundingClientRect();
    return event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom;
  };
  useLayoutEffect(() => {
    const element = dialog.current;
    const view = element?.ownerDocument.defaultView;
    if (!element || !view) return;
    const viewport = view.visualViewport;
    // The workspace's layout is the only writer of the slot's geometry; the sheet reads it.
    const slot = sheet ? element.ownerDocument.querySelector("[data-sheet-slot]") : null;
    const frame = slot?.closest("[data-app-shell]");
    const place = () => {
      const bounds = surfaceViewport(element.ownerDocument), rtl = element.matches(":dir(rtl)");
      // A phone's sheet is the whole screen. Above one, the part of the slot the person sees holds the sheet: never
      // the integrated caption.
      const docked = slot && frame && view.innerWidth > PHONE_WIDTH ? dock(view, slot, frame, bounds, rtl) : null;
      const top = docked?.top ?? bounds.top, bottom = docked?.bottom ?? bounds.bottom;
      element.style.setProperty("--dialog-available-height", `${bottom - top}px`);
      element.style.insetBlock = `${top}px ${Math.max(0, view.innerHeight - bottom)}px`;
      element.style.insetInlineEnd = !docked ? ""
        : `${rtl ? docked.end : element.ownerDocument.documentElement.clientWidth - docked.end}px`;
      element.style.setProperty("--sheet-corner", docked ? `${docked.corner}px` : "");
    };
    place();
    element.showModal();
    view.addEventListener("resize", place);
    viewport?.addEventListener("resize", place);
    viewport?.addEventListener("scroll", place);
    // The slot moves with its workspace: a header or bar that changes height, a switch of layout, a page that scrolls.
    let follow: ResizeObserver | undefined;
    if (slot) {
      follow = new view.ResizeObserver(place);
      follow.observe(slot);
      frame?.addEventListener("scroll", place);
      view.addEventListener("scroll", place);
    }
    return () => {
      view.removeEventListener("resize", place);
      viewport?.removeEventListener("resize", place);
      viewport?.removeEventListener("scroll", place);
      follow?.disconnect();
      frame?.removeEventListener("scroll", place);
      view.removeEventListener("scroll", place);
      if (element.open) element.close();
    };
  }, [ownerDocument, sheet]);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!closing || !element) return;
    let current = true;
    const close = () => { if (current && element.open) element.close(); };
    const exits = element.getAnimations?.() ?? [];
    if (!exits.length) close();
    else void Promise.allSettled(exits.map(animation => animation.finished)).then(close);
    return () => { current = false; };
  }, [closing]);
  useLayoutEffect(() => {
    if (!hasSubpage || subpageOpen || subpageView.state !== "open") return;
    const layer = subpageLayer.current;
    const view = layer?.ownerDocument.defaultView;
    const reduced = !layer || !view || typeof view.getComputedStyle !== "function"
      || !!layer.closest?.("[data-comic-reduced-motion]")
      || !(motionDuration(layer, "surface") > 0);
    setSubpageView(current => reduced
      ? { state: "closed", key: null, title: "", initial: false }
      : { ...current, state: "closing", initial: false });
  }, [hasSubpage, subpageOpen, subpageView.state]);
  useLayoutEffect(() => {
    const layer = subpageLayer.current;
    if (subpageView.state !== "closing" || !layer) return;
    let current = true;
    const finish = () => { if (current) setSubpageView({ state: "closed", key: null, title: "", initial: false }); };
    const exits = layer.getAnimations?.() ?? [];
    if (!exits.length) finish();
    else void Promise.allSettled(exits.map(animation => animation.finished)).then(finish);
    return () => { current = false; };
  }, [subpageView.state]);
  useLayerHistory(dialog, !!ownerDocument && !closing);
  const activeBack = subpageOpen ? subpage?.onBack : onBack;
  // Registered after the dialog's own layer, so it is the newer one that Escape and Back close first.
  useLayer(!!activeBack && !closing, () => activeBack?.(), true);
  useLayoutEffect(() => {
    if (!hasSubpage) return;
    if (subpageOpen && !subpageView.initial) {
      if (subpageContent.current) subpageContent.current.scrollTop = 0;
      back.current?.querySelector("button")?.focus({ preventScroll: true });
    }
  }, [hasSubpage, subpageOpen, subpage?.pageKey]);
  useLayoutEffect(() => {
    if (hasSubpage || paged.current === !!onBack) return;
    paged.current = !!onBack;
    // The title and its way back change with the page, from the side it lies on; the close control stays.
    for (const part of heading.current?.querySelectorAll<HTMLElement>(":scope > div > :is(.c3-settings-back, h2)") ?? []) slidePage(part, !!onBack);
    if (onBack) back.current?.querySelector("button")?.focus();
  }, [hasSubpage, !!onBack]);
  const closeButton = !alert && <ChannelAction icon="x" iconOnly quiet textTooltip disabled={closeDisabled} label={t("common.close")}
    onClick={dismiss} />;
  const backButton = (goBack: () => void) => <span ref={back} className="c3-settings-back">
    <Btn icon="arrowLeft" size="compact" quiet title="common.back" textTooltip hintPlace="below" hintAlign="start" onClick={goBack} />
  </span>;
  const rootPage = <>
    <header ref={heading} className="c3-settings-dialog-heading">
      {/* Focus the heading so entering a page does not open a tooltip. */}
      <div>{caption && <p>{caption}</p>}
        {!hasSubpage && onBack && backButton(onBack)}
        <h2 id={titleId} tabIndex={-1} ref={element => { if (!subpageOpen) element?.setAttribute("autofocus", ""); }}>{title}</h2></div>
      {!hasSubpage && closeButton}
    </header>
    <ActionsSlot.Provider value={actions}><div className="c3-settings-content">{children}</div></ActionsSlot.Provider>
    <footer ref={setActions} className="c3-settings-footer" />
    {connection && connection !== "connected" && <p className="c3-settings-status" role="status">
      {t(connection === "reconnecting" ? "channel.previewPage.reconnecting" : connection === "closed" ? "channel.previewPage.disconnected" : "channel.siteEntry.connecting")}
    </p>}
    <ChannelSettingsError error={error} />
  </>;
  // The material is what covers the room, for this page and the Native caption alike; a sheet that a click on the room closes covers nothing.
  return ownerDocument && createPortal(<dialog ref={dialog} className={`c3-settings-dialog ${className}`} data-compact={compact || undefined}
    data-sheet={sheet || undefined} data-paged={hasSubpage || undefined} data-modal-material={sheet && dismissOnBackdrop ? undefined : material}
    data-closing={closing || undefined} inert={closing || undefined}
    closedby={closeDisabled ? "none" : dismissOnBackdrop && !integrated ? "any" : "closerequest"}
    // A close request the platform lets the dialog refuse takes the dialog's own way out; any other closes it at once.
    onCancel={event => { event.preventDefault(); if (!closeDisabled) dismiss(); }}
    role={alert ? "alertdialog" : undefined} aria-labelledby={hasSubpage && subpageOpen ? subpageTitleId : titleId} aria-describedby={describedBy}
    onClose={event => { if (!event.currentTarget.open) onClose(); }}
    onPointerDown={event => { backdropPointer.current = dismissOnBackdrop && (integrated || !("closedBy" in event.currentTarget)) && outside(event) ? event.pointerId : null; }}
    onPointerUp={event => {
      if (!closeDisabled && backdropPointer.current === event.pointerId && outside(event)) dismiss();
      backdropPointer.current = null;
    }} onPointerCancel={() => { backdropPointer.current = null; }}>
    {hasSubpage ? <>
      {closeButton && <span className="c3-settings-close">{closeButton}</span>}
      <div className="c3-settings-layer c3-settings-root-layer" inert={subpageOpen || undefined} aria-hidden={subpageOpen || undefined}>
        {rootPage}
      </div>
      <div ref={subpageLayer} className="c3-settings-layer c3-settings-subpage-layer"
        data-subpage-state={subpageView.state}
        data-subpage-initial={subpageView.initial || undefined}
        hidden={subpageView.state === "closed"}
        inert={!subpageOpen || undefined}
        aria-hidden={!subpageOpen || undefined}>
        <header className="c3-settings-dialog-heading">
          <div>
            {backButton(subpage.onBack)}
            <h2 id={subpageTitleId} tabIndex={-1} ref={element => { if (subpageView.initial) element?.setAttribute("autofocus", ""); }}>{subpageView.title}</h2>
          </div>
        </header>
        <div ref={subpageContent} className="c3-settings-content">
          {subpage.render(subpageView.key)}
        </div>
      </div>
    </> : rootPage}
  </dialog>, ownerDocument.body);
}

export function ChannelConfirmDialog({ title, question, label, icon, danger, disabled, navigates, onClose, onConfirm }: {
  title: string; question: string; label: string; icon: GlyphName; danger?: boolean; disabled?: boolean;
  /** A document navigation retires the dialog. Dismissing it first would also navigate Back. */
  navigates?: boolean;
  onClose(): void; onConfirm(): void | Promise<void>;
}) {
  const { t } = useCopy();
  const { error, run } = useSettingsAction();
  const [busy, setBusy] = useState(false);
  const questionId = useId();
  return <ChannelSettingsDialog title={title} compact alert describedBy={questionId} error={error} closeDisabled={busy} onClose={onClose}>
    <div className="c3-settings-panels c3-confirm-dialog">
      <p id={questionId}>{question}</p>
    </div>
    <ChannelSettingsActions>
      <ChannelAction icon="x" quiet label={t("common.cancel")} disabled={busy} onClick={onClose} />
      <ChannelAction icon={icon} danger={danger} primary={!danger} label={label} disabled={disabled} busy={busy}
        onClick={() => {
          setBusy(true);
          void run(async () => { await onConfirm(); }, navigates ? undefined : onClose).finally(() => setBusy(false));
        }} />
    </ChannelSettingsActions>
  </ChannelSettingsDialog>;
}

/** The action owner supplies its failure; error copy stays shared with the page. */
export function ChannelSettingsError({ error, fallback, unsupportedVideoFormat, showHelp = true }: {
  error: ChannelErrorInput; fallback?: CopyKey; unsupportedVideoFormat?: UnsupportedVideoFormat; showHelp?: boolean;
}) {
  const { t } = useCopy();
  const code = typeof error === "string" ? error : error?.code;
  if (code === "deferred_module_load_failed") {
    return <div className="c3-settings-error">
      <p role="alert">{t("channel.error.deferredModuleLoad")}</p>
      <ChannelAction icon="refresh" quiet label={t("common.refresh")} onClick={() => reloadFromRoomLayer(window.location.href)} />
    </div>;
  }
  const copy = typeof error === "string" ? channelErrorCopy(error, fallback) : error;
  const { message } = channelErrorPresentation(copy, t, fallback, unsupportedVideoFormat);
  if (!message) return null;
  const topic = showHelp ? copy?.diagnosis?.topic : undefined;
  if (!topic) return <p className="c3-settings-error" role="alert">{message}</p>;
  return <div className="c3-settings-error">
    <p role="alert">{message}</p>
    <GuideLink topic={topic} />
  </div>;
}
