import { createContext, useContext, useEffectEvent, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type PointerEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Btn, DisclosureSummary } from "../../components/living/primitives";
import { useCopy, type CopyKey } from "../../ui/copy";
import type { UnsupportedVideoFormat } from "../../native/wire";
import type { GlyphName } from "../../ui/icons";
import { useSurfaceDocument } from "../../ui/panel-window";
import { surfaceViewport } from "../../ui/window-appearance";
import { openBeside, placeSurface, sheetSlot, standInSlot } from "../../ui/sheet-dock";
import type { ChannelView } from "../types";
import { connectionPresentation } from "../presentation";
import { ChannelAction } from "./ChannelAction";
import { channelErrorCopy, channelErrorPresentation, type ChannelErrorInput } from "../../ui/error-presentation";
import { GuideLink } from "../../components/GuideLink";
import { openLayers, reloadFromRoomLayer, useLayer, useLayerHistory } from "../../ui/layer-history";
import { useSettingsAction } from "../../ui/use-settings-action";
import { motionDuration, whenStill } from "../../ui/animation";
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

function autofocusHeading(element: HTMLHeadingElement | null) {
  element?.setAttribute("autofocus", "");
  return () => element?.removeAttribute("autofocus");
}

/** Task contents keep their own state; the native modal, or the sheet beside the room, owns focus and dismissal. */
export function ChannelSettingsDialog({ control, title, caption, compact = false, sheet = false, material = "surface", connection, error = null, className = "", dismissOnBackdrop = false, closeDisabled = false, transient = false, alert = false, describedBy, subpage, onKeyDown, onClose, children }: {
  /** Dismisses the dialog the way its close control does, for a task action that also finishes it. */
  control?: RefObject<SettingsDialogControl | null>;
  /** A pending import must retire at dismissal, before its successor can mount. */
  transient?: boolean;
  /** A decision between Cancel and one verb: Cancel and Escape dismiss it, and no close control competes with Cancel. */
  alert?: boolean; describedBy?: string;
  /**
   * A settings page the person works through and returns to is a sheet beside the content rather than over its middle.
   * On a phone it is the whole screen. Above that it takes the place the workspace around it declares with `data-sheet-slot`, the companion's: below
   * the header, above any bar, at the frame's end edge. Without a workspace it docks to the window's end edge. The room
   * beside it stays in use: a press there closes the sheet and does what it does. While the sheet cannot be left so, the
   * room is dimmed and out of reach. An undimmed sheet leaves along its edge before it closes.
   */
  sheet?: boolean;
  /** A child slides over a stationary settings list. Escape and Back reveal the list before closing the sheet. */
  subpage?: SettingsDialogSubpage;
  onKeyDown?(event: KeyboardEvent<HTMLDialogElement>): void;
  connection?: ChannelView["connection"]; title: string; caption?: string; compact?: boolean; material?: "surface" | "image"; error?: ChannelErrorInput; className?: string; dismissOnBackdrop?: boolean; closeDisabled?: boolean; children: ReactNode;
  /** `left` says that the person went on beside the sheet instead of closing it: nothing takes them back to where it was opened. */
  onClose(left?: boolean): void;
}) {
  const ownerDocument = useSurfaceDocument();
  const dialog = useRef<HTMLDialogElement>(null);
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
  const [actions, setActions] = useState<HTMLElement | null>(null);
  // A dismissed dialog leaves Escape, Back and input at once, and closes once its exit has run.
  const [closing, setClosing] = useState(false);
  // Set for a sheet, which stands beside the room; every other dialog is a native modal.
  const beside = useRef<ReturnType<typeof openBeside>>(null);
  const dismiss = () => transient ? onClose(beside.current?.left) : setClosing(true);
  const leaveBeside = useEffectEvent(dismiss);
  const held = !dismissOnBackdrop || closeDisabled;
  const finish = useEffectEvent(onClose);
  useImperativeHandle(control, () => ({ close: () => setClosing(true) }), []);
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
  // The sheet is placed in the column the room has made way for.
  useLayoutEffect(() => {
    if (sheet && !closing && dialog.current) return standInSlot(dialog.current);
  }, [ownerDocument, sheet, closing]);
  useLayoutEffect(() => {
    const element = dialog.current;
    const view = element?.ownerDocument.defaultView;
    if (!element || !view) return;
    const viewport = view.visualViewport;
    const slot = sheet ? sheetSlot(element.ownerDocument) : null;
    const frame = slot?.closest("[data-app-shell]");
    const place = () => placeSurface(element, slot);
    place();
    const standing = beside.current = sheet ? openBeside(element, leaveBeside) : null;
    if (!standing) element.showModal();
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
      if (standing) standing.close();
      else if (element.open) element.close();
    };
  }, [ownerDocument, sheet]);
  useLayoutEffect(() => { beside.current?.hold(held && !closing); }, [ownerDocument, sheet, held, closing]);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!closing || !element) return;
    return whenStill(element, () => {
      const standing = beside.current;
      if (standing) {
        standing.close();
        finish(standing.left);
      } else if (element.open) element.close();
    });
  }, [closing]);
  useLayoutEffect(() => {
    if (!hasSubpage || subpageOpen || subpageView.state !== "open") return;
    const layer = subpageLayer.current;
    const view = layer?.ownerDocument.defaultView;
    const reduced = !layer || !view || typeof view.getComputedStyle !== "function"
      || !(motionDuration(layer, "surface") > 0);
    setSubpageView(current => reduced
      ? { state: "closed", key: null, title: "", initial: false }
      : { ...current, state: "closing", initial: false });
  }, [hasSubpage, subpageOpen, subpageView.state]);
  useLayoutEffect(() => {
    if (subpageView.state !== "closing") return;
    return whenStill(subpageLayer.current, () => setSubpageView({ state: "closed", key: null, title: "", initial: false }));
  }, [subpageView.state]);
  useLayerHistory(dialog, !!ownerDocument && !closing, () => { if (!closeDisabled) dismiss(); });
  const activeBack = subpageOpen ? subpage?.onBack : undefined;
  // Registered after the dialog's own layer, so it is the newer one that Escape and Back close first.
  useLayer(!!activeBack && !closing, () => activeBack?.(), true);
  useLayoutEffect(() => {
    if (!hasSubpage) return;
    if (subpageOpen && !subpageView.initial) {
      if (subpageContent.current) subpageContent.current.scrollTop = 0;
      back.current?.querySelector("button")?.focus({ preventScroll: true });
    }
  }, [hasSubpage, subpageOpen, subpage?.pageKey]);
  const closeButton = !alert && <ChannelAction icon="x" iconOnly quiet textTooltip disabled={closeDisabled} label={t("common.close")}
    onClick={dismiss} />;
  const backButton = (goBack: () => void) => <span ref={back} className="c3-settings-back">
    <Btn icon="arrowLeft" size="compact" quiet title="common.back" textTooltip hintPlace="below" hintAlign="start" onClick={goBack} />
  </span>;
  const rootPage = <>
    <header className="c3-settings-dialog-heading">
      {/* Focus the heading so entering a page does not open a tooltip. */}
      <div>{caption && <p>{caption}</p>}
        <h2 id={titleId} tabIndex={-1} ref={subpageOpen ? undefined : autofocusHeading}>{title}</h2></div>
      {!hasSubpage && closeButton}
    </header>
    <ActionsSlot.Provider value={actions}><div className="c3-settings-content">{children}</div></ActionsSlot.Provider>
    <footer ref={setActions} className="c3-settings-footer" />
    {connection && connection !== "connected" && <p className="c3-settings-status" role="status">
      {t(connectionPresentation(connection).label)}
    </p>}
    <ChannelSettingsError error={error} />
  </>;
  // The material is what covers the room, for this page and the Native caption alike; a sheet that a click on the room closes covers nothing.
  return ownerDocument && createPortal(<dialog ref={dialog} className={`c3-settings-dialog ${className}`} data-compact={compact || undefined}
    data-sheet={sheet || undefined} data-paged={hasSubpage || undefined} data-modal-material={sheet && dismissOnBackdrop ? undefined : material}
    data-closing={closing || undefined} inert={closing || undefined}
    closedby={closeDisabled ? "none" : dismissOnBackdrop && !integrated ? "any" : "closerequest"}
    // A close request the platform lets the dialog refuse takes the dialog's own way out; any other closes it at once.
    onCancel={event => {
      // React also delivers a child portal's cancel to the dialog that opened it.
      if (event.target !== event.currentTarget) return;
      event.preventDefault();
      if (closeDisabled) return;
      // A system back request can reach the dialog before the page's history.
      const top = openLayers(event.currentTarget.ownerDocument, true).next().value;
      if (typeof top === "function") top();
      else dismiss();
    }}
    role={alert ? "alertdialog" : undefined} aria-labelledby={hasSubpage && subpageOpen ? subpageTitleId : titleId} aria-describedby={describedBy}
    onKeyDown={onKeyDown}
    onClose={event => { if (event.target === event.currentTarget && !event.currentTarget.open) onClose(); }}
    onPointerDown={event => {
      backdropPointer.current = event.button === 0 && event.target === event.currentTarget && dismissOnBackdrop
        && (integrated || !("closedBy" in event.currentTarget)) && outside(event)
        && !event.currentTarget.querySelector(":popover-open:not([role=tooltip])") ? event.pointerId : null;
    }}
    onPointerUp={event => {
      if (event.target === event.currentTarget && dismissOnBackdrop && !closeDisabled && backdropPointer.current === event.pointerId && outside(event)) dismiss();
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
            <h2 id={subpageTitleId} tabIndex={-1} ref={subpageOpen && subpageView.initial ? autofocusHeading : undefined}>{subpageView.title}</h2>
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
  if (!topic && !copy?.detail) return <p className="c3-settings-error" role="alert">{message}</p>;
  return <div className="c3-settings-error">
    <p role="alert">{message}</p>
    {topic && <GuideLink topic={topic} />}
    {copy?.detail && <details>
      <DisclosureSummary>{t("common.technicalDetails")}</DisclosureSummary>
      <p>{copy.detail}</p>
    </details>}
  </div>;
}
