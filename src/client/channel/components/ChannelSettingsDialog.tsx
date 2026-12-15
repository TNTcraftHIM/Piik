import { createContext, useContext, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type PointerEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Btn } from "../../components/living/primitives";
import { useCopy, type CopyKey } from "../../ui/copy";
import type { UnsupportedVideoFormat } from "../../native/wire";
import type { GlyphName } from "../../ui/icons";
import { useSurfaceDocument } from "../../ui/panel-window";
import { surfaceViewport } from "../../ui/window-appearance";
import type { ChannelView } from "../types";
import { ChannelAction } from "./ChannelAction";
import { channelErrorCopy, channelErrorPresentation, type ChannelErrorInput } from "../../ui/error-presentation";
import { GuideLink } from "../../components/GuideLink";
import { reloadFromRoomLayer, useLayer, useLayerHistory } from "../../ui/layer-history";
import { useSettingsAction } from "../../ui/use-settings-action";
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

/** Task contents keep their own state; the native modal owns focus and dismissal. */
export function ChannelSettingsDialog({ control, title, caption, compact = false, sheet = false, material = "surface", connection, error = null, className = "", dismissOnBackdrop = false, closeDisabled = false, alert = false, describedBy, onBack, onClose, children }: {
  /** Dismisses the dialog the way its close control does, for a task action that also finishes it. */
  control?: RefObject<SettingsDialogControl | null>;
  /** A decision between Cancel and one verb: Cancel and Escape dismiss it, and no close control competes with Cancel. */
  alert?: boolean; describedBy?: string;
  /**
   * A settings page the person works through and returns to docks to the window's end edge, beside the room rather
   * than over its middle. The room is dimmed exactly when a click on it does not close the sheet. An undimmed sheet
   * leaves along that edge before it closes.
   */
  sheet?: boolean;
  /**
   * The way from a page back to the list of pages that led to it. Its control leads the title on the title's own line
   * and takes focus when a page is entered; Escape and the platform's Back take the same way before they close the
   * dialog. A page's title names the page alone: the way back already leads to the list.
   */
  onBack?(): void;
  connection?: ChannelView["connection"]; title: string; caption?: string; compact?: boolean; material?: "surface" | "image"; error?: ChannelErrorInput; className?: string; dismissOnBackdrop?: boolean; closeDisabled?: boolean; onClose(): void; children: ReactNode;
}) {
  const ownerDocument = useSurfaceDocument();
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLElement>(null);
  const back = useRef<HTMLSpanElement>(null);
  // A page the dialog opens on keeps the dialog's first focus; entering one later moves focus to its way back.
  const paged = useRef(!!onBack);
  const [actions, setActions] = useState<HTMLElement | null>(null);
  // A dismissed dialog leaves Escape, Back and input at once, and closes once its exit has run.
  const [closing, setClosing] = useState(false);
  const dismiss = () => setClosing(true);
  useImperativeHandle(control, () => ({ close: dismiss }), []);
  const backdropPointer = useRef<number | null>(null);
  const titleId = useId();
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
    const place = () => {
      const bounds = surfaceViewport(element.ownerDocument);
      element.style.setProperty("--dialog-available-height", `${bounds.height}px`);
      element.style.insetBlock = `${bounds.top}px ${Math.max(0, view.innerHeight - bounds.bottom)}px`;
    };
    place();
    element.showModal();
    view.addEventListener("resize", place);
    viewport?.addEventListener("resize", place);
    viewport?.addEventListener("scroll", place);
    return () => {
      view.removeEventListener("resize", place);
      viewport?.removeEventListener("resize", place);
      viewport?.removeEventListener("scroll", place);
      if (element.open) element.close();
    };
  }, [ownerDocument]);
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
  useLayerHistory(dialog, !!ownerDocument && !closing);
  // Registered after the dialog's own layer, so it is the newer one that Escape and Back close first.
  useLayer(!!onBack && !closing, () => onBack?.(), true);
  useLayoutEffect(() => {
    if (paged.current === !!onBack) return;
    paged.current = !!onBack;
    // The title and its way back change with the page, from the side it lies on; the close control stays.
    for (const part of heading.current?.querySelectorAll<HTMLElement>(":scope > div > :is(.c3-settings-back, h2)") ?? []) slidePage(part, !!onBack);
    if (onBack) back.current?.querySelector("button")?.focus();
  }, [!!onBack]);
  // The material is what covers the room, for this page and the Native caption alike; a sheet that a click on the room closes covers nothing.
  return ownerDocument && createPortal(<dialog ref={dialog} className={`c3-settings-dialog ${className}`} data-compact={compact || undefined}
    data-sheet={sheet || undefined} data-modal-material={sheet && dismissOnBackdrop ? undefined : material}
    data-closing={closing || undefined} inert={closing || undefined}
    closedby={closeDisabled ? "none" : dismissOnBackdrop && !integrated ? "any" : "closerequest"}
    // A close request the platform lets the dialog refuse takes the dialog's own way out; any other closes it at once.
    onCancel={event => { event.preventDefault(); if (!closeDisabled) dismiss(); }}
    role={alert ? "alertdialog" : undefined} aria-labelledby={titleId} aria-describedby={describedBy}
    onClose={event => { if (!event.currentTarget.open) onClose(); }}
    onPointerDown={event => { backdropPointer.current = dismissOnBackdrop && (integrated || !("closedBy" in event.currentTarget)) && outside(event) ? event.pointerId : null; }}
    onPointerUp={event => {
      if (!closeDisabled && backdropPointer.current === event.pointerId && outside(event)) dismiss();
      backdropPointer.current = null;
    }} onPointerCancel={() => { backdropPointer.current = null; }}>
    <header ref={heading} className="c3-settings-dialog-heading">
      {/* Start at the heading so automatic focus does not open an action's tooltip. */}
      <div>{caption && <p>{caption}</p>}
        {onBack && <span ref={back} className="c3-settings-back"><Btn icon="arrowLeft" size="compact" quiet title="common.back"
          textTooltip hintPlace="below" hintAlign="start" onClick={onBack} /></span>}
        <h2 id={titleId} tabIndex={-1} ref={element => { element?.setAttribute("autofocus", ""); }}>{title}</h2></div>
      {!alert && <ChannelAction icon="x" iconOnly quiet textTooltip disabled={closeDisabled} label={t("common.close")}
        onClick={dismiss} />}
    </header>
    <ActionsSlot.Provider value={actions}><div className="c3-settings-content">{children}</div></ActionsSlot.Provider>
    <footer ref={setActions} className="c3-settings-footer" />
    {connection && connection !== "connected" && <p className="c3-settings-status" role="status">
      {t(connection === "reconnecting" ? "channel.previewPage.reconnecting" : connection === "closed" ? "channel.previewPage.disconnected" : "channel.siteEntry.connecting")}
    </p>}
    <ChannelSettingsError error={error} />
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
