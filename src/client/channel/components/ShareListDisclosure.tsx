import { elementVisible } from "../../ui/element-visible";
import { useCallback, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Btn } from "../../components/living/primitives";
import { useAnchoredPopover } from "../../components/living/use-anchored-popover";
import { useCopy } from "../../ui/copy";
import { channelErrorPresentation } from "../../ui/error-presentation";
import "./channel-share-control.css";
import { ConfirmInApp, type CaptureConfirmation } from "./ChannelShareControl";

export function ChannelShareListDisclosure({ rowCount, publishedCount, failures = [], compact, showLabel, confirmation, children }: {
  rowCount: number; publishedCount: number;
  showLabel?: boolean;
  confirmation?: CaptureConfirmation;
  /** What went wrong among the rows, so a folded list says it on its button. Without a label a share could not start. */
  failures?: readonly { id: string; code?: string; label?: string }[];
  compact: boolean; children: ReactNode;
}) {
  const { t } = useCopy();
  const id = useId();
  const trigger = useRef<HTMLSpanElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [engaged, setEngaged] = useState(false);
  // The same start button and rows live inline or in the list. Never relocate
  // their parent while a nested picker or a row still has focus.
  const disclosed = open || compact && rowCount > 0 && !engaged;
  const panelRef = useAnchoredPopover(trigger, panel, { side: "above", align: "start", minVisibleHeight: 120, enabled: disclosed });
  useLayoutEffect(() => {
    if (!rowCount && panel.current?.matches(":popover-open")) panel.current.hidePopover();
  }, [rowCount]);
  const failed = failures.length > 0;
  const label = t("host.shareControls");
  const state = failed ? "host.shareStartFailed" : publishedCount ? "screen.shares"
    : rowCount > failures.length ? "screen.preparingShare" : undefined;
  const stateVars = { count: String(publishedCount) };
  const updateEngagement = useCallback(() => {
    const list = panel.current;
    setEngaged(!!list && (list.contains(list.ownerDocument.activeElement) && list.ownerDocument.activeElement?.id !== "c3-start-sharing"
      || !!list.querySelector(":popover-open:not([role=tooltip])")));
  }, []);
  useLayoutEffect(() => {
    const list = panel.current;
    if (!list || disclosed) return;
    list.addEventListener("toggle", updateEngagement, true);
    return () => list.removeEventListener("toggle", updateEngagement, true);
  }, [disclosed, updateEngagement]);
  return <>
    <span className="visually-hidden" aria-live="polite">
      {disclosed && !open && confirmation && t("native.confirmInApp")}
      {disclosed && failures.map(({ id, code, label }) => <span key={id}>
        {label ?? t("host.shareStartFailed")} {code && channelErrorPresentation(code, t).message}
      </span>)}
    </span>
    {disclosed && !open && confirmation && <ConfirmInApp {...confirmation} />}
    {disclosed && <span ref={trigger} className="c3-share-list-trigger">
      <Btn size="compact" className="is-tonal" icon={failed ? "alert" : "cast"} cap={showLabel
        ? { text: publishedCount ? t("screen.shares", { count: String(publishedCount) }) : t("host.shareControls") }
        : publishedCount ? { text: String(publishedCount) } : undefined} textTooltip hintText={state} hintVars={stateVars}
        title={{ text: state ? t("host.shareControlsState", { state: t(state, stateVars) }) : label }}
        hasPopup="dialog" expanded={open} controls={id} popoverTarget={id} />
    </span>}
    <div ref={panelRef} id={id} popover={disclosed ? "auto" : undefined}
      role={disclosed ? "dialog" : undefined} aria-label={disclosed ? label : undefined}
      className={disclosed ? "lr-anchored-card c3-share-list" : "c3-share-list-inline"} data-tooltip-controls={disclosed || undefined}
      onFocus={disclosed ? undefined : updateEngagement} onBlur={event => {
        if (!disclosed && !event.currentTarget.contains(event.relatedTarget)) {
          setEngaged(!!event.currentTarget.querySelector(":popover-open:not([role=tooltip])"));
        }
      }}
      onToggle={event => {
        if (event.target !== event.currentTarget) return;
        setOpen(event.newState === "open");
        if (event.newState === "open" || compact && rowCount > 0) return;
        const list = event.currentTarget;
        const dock = list.closest(".c3-share-dock");
        const doc = list.ownerDocument;
        if (doc.activeElement !== doc.body && !trigger.current?.contains(doc.activeElement) && !list.contains(doc.activeElement)) return;
        doc.defaultView?.requestAnimationFrame(() => {
          if (doc.activeElement !== doc.body) return;
          const button = Array.from(dock?.querySelectorAll<HTMLButtonElement>(".c3-share-actions button") ?? [])
            .find(control => !control.matches(':disabled, [aria-disabled="true"]') && elementVisible(control));
          button?.focus({ preventScroll: true });
        });
      }}>
      {children}
    </div>
  </>;
}
