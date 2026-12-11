import { createContext, useContext, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { Cap } from "../../components/living/primitives";
import { useCopy, type CopyKey } from "../../ui/copy";
import type { UnsupportedVideoFormat } from "../../native/wire";
import { Glyph, type GlyphName } from "../../ui/icons";
import { useSurfaceDocument } from "../../ui/panel-window";
import { surfaceViewport } from "../../ui/window-appearance";
import { navigateTabs } from "../../ui/tab-navigation";
import type { ChannelView } from "../types";
import { ChannelAction } from "./ChannelAction";
import { channelErrorCopy, channelErrorPresentation, type ChannelErrorInput } from "../../ui/error-presentation";
import { diagnosisGuide, diagnosisGuideLabel } from "../../ui/diagnosis";
import { reloadFromRoomLayer, useLayerHistory } from "../../ui/layer-history";
import { useSettingsAction } from "../../ui/use-settings-action";
import "../../components/channel-diagnosis-help.css";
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

/** Task contents keep their own state; the native modal owns focus and dismissal. */
export function ChannelSettingsDialog({ title, caption, compact = false, material = "surface", connection, error = null, className = "", dismissOnBackdrop = false, closeDisabled = false, alert = false, describedBy, onClose, children }: {
  /** A decision between Cancel and one verb: Cancel and Escape dismiss it, and no close control competes with Cancel. */
  alert?: boolean; describedBy?: string;
  connection?: ChannelView["connection"]; title: string; caption?: string; compact?: boolean; material?: "surface" | "image"; error?: ChannelErrorInput; className?: string; dismissOnBackdrop?: boolean; closeDisabled?: boolean; onClose(): void; children: ReactNode;
}) {
  const ownerDocument = useSurfaceDocument();
  const dialog = useRef<HTMLDialogElement>(null);
  const [actions, setActions] = useState<HTMLElement | null>(null);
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
  useLayerHistory(dialog, !!ownerDocument);
  return ownerDocument && createPortal(<dialog ref={dialog} className={`c3-settings-dialog ${className}`} data-compact={compact || undefined} data-modal-material={material}
    closedby={closeDisabled ? "none" : dismissOnBackdrop && !integrated ? "any" : "closerequest"}
    onCancel={event => { if (closeDisabled) event.preventDefault(); }}
    role={alert ? "alertdialog" : undefined} aria-labelledby={titleId} aria-describedby={describedBy}
    onClose={event => { if (!event.currentTarget.open) onClose(); }}
    onPointerDown={event => { backdropPointer.current = dismissOnBackdrop && (integrated || !("closedBy" in event.currentTarget)) && outside(event) ? event.pointerId : null; }}
    onPointerUp={event => {
      if (!closeDisabled && backdropPointer.current === event.pointerId && outside(event)) event.currentTarget.close();
      backdropPointer.current = null;
    }} onPointerCancel={() => { backdropPointer.current = null; }}>
    <header className="c3-settings-dialog-heading">
      {/* Start at the heading so automatic focus does not open an action's tooltip. */}
      <div>{caption && <p>{caption}</p>}<h2 id={titleId} tabIndex={-1}
        ref={element => { element?.setAttribute("autofocus", ""); }}>{title}</h2></div>
      {!alert && <ChannelAction icon="x" iconOnly quiet textTooltip disabled={closeDisabled} label={t("common.close")}
        onClick={() => dialog.current?.close()} />}
    </header>
    <ActionsSlot.Provider value={actions}><div className="c3-settings-content">{children}</div></ActionsSlot.Provider>
    <footer ref={setActions} className="c3-settings-footer" />
    {connection && connection !== "connected" && <p className="c3-settings-status" role="status">
      {t(connection === "reconnecting" ? "channel.previewPage.reconnecting" : connection === "closed" ? "channel.previewPage.disconnected" : "channel.previewPage.connecting")}
    </p>}
    <ChannelSettingsError error={error} />
  </dialog>, ownerDocument.body);
}

export function ChannelConfirmDialog({ title, question, label, icon, danger, disabled, onClose, onConfirm }: {
  title: string; question: string; label: string; icon: GlyphName; danger?: boolean; disabled?: boolean;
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
          void run(async () => { await onConfirm(); }, onClose).finally(() => setBusy(false));
        }} />
    </ChannelSettingsActions>
  </ChannelSettingsDialog>;
}

export function ChannelSettingsTabs<T extends string>({ id, label, tasks, selected, onSelect }: {
  id: string; label: string; tasks: readonly { value: T; label: string; icon: GlyphName }[];
  selected: T; onSelect(value: T): void;
}) {
  return <div className="c3-settings-navigation"><nav className="lr-toggle c3-settings-nav" role="tablist"
    style={{ "--lr-segments": tasks.length } as CSSProperties} aria-label={label} onKeyDown={navigateTabs}>
    {tasks.map(task => <button key={task.value} type="button" role="tab" className={selected === task.value ? "is-selected" : undefined}
      id={`${id}-${task.value}-tab`} aria-label={task.label} aria-selected={selected === task.value}
      aria-controls={`${id}-${task.value}`} tabIndex={selected === task.value ? 0 : -1} onClick={() => onSelect(task.value)}>
      <Glyph name={task.icon} size={18} /><Cap k={{ text: task.label }} />
    </button>)}
  </nav></div>;
}

/** The action owner supplies its failure; error copy stays shared with the page. */
export function ChannelSettingsError({ error, fallback, unsupportedVideoFormat, showHelp = true }: {
  error: ChannelErrorInput; fallback?: CopyKey; unsupportedVideoFormat?: UnsupportedVideoFormat; showHelp?: boolean;
}) {
  const { lang, t } = useCopy();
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
    <a className="c3-inline-guide-link" href={diagnosisGuide(topic, lang)} target="_blank" rel="noopener noreferrer">
      <Glyph name="book" size={14} />{t(diagnosisGuideLabel(topic))}
    </a>
  </div>;
}
