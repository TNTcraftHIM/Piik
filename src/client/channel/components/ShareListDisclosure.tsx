import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Btn } from "../../components/living/primitives";
import { useAnchoredPopover } from "../../components/living/use-anchored-popover";
import { useCopy, type CopyKey } from "../../ui/copy";
import { channelErrorPresentation } from "../../ui/error-presentation";
import { openLayers } from "../../ui/layer-history";
import "./channel-share-control.css";
import type { NativeCaptureRequest } from "../app-link";
import { captureConfirmationLabel } from "./ShareWait";

/** The start button until this person shares; then, in its place, one count that opens the start and every share. */
export function ChannelShareListDisclosure({ rowCount, publishedCount, failures = [], waitingForRoom, showLabel, confirmation, children }: {
  rowCount: number; publishedCount: number;
  showLabel?: boolean;
  /** A share that starts once the person has confirmed it in the App. */
  confirmation?: NativeCaptureRequest;
  /** What went wrong among the rows, so a folded list says it on its button. Without a label a share could not start. */
  failures?: readonly { id: string; code?: string; label?: CopyKey }[];
  /** The rows' room is away. */
  waitingForRoom?: boolean;
  children: ReactNode;
}) {
  const { t } = useCopy();
  const id = useId();
  const trigger = useRef<HTMLSpanElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  // The start's own picker stands in the list, so the list folds once the picker has closed.
  const [picking, setPicking] = useState(false);
  const disclosed = rowCount > 0 && (open || !picking);
  const panelRef = useAnchoredPopover(trigger, panel, { side: "above", align: "start", minVisibleHeight: 120, enabled: disclosed });
  const failure = failures.at(-1);
  const label = t("host.shareControls");
  const state = failure ? failure.label ?? "host.shareStartFailed" : confirmation ? captureConfirmationLabel(confirmation) : publishedCount ? "screen.shares"
    : waitingForRoom ? "screen.waitingForRoom" : rowCount ? "screen.preparingShare" : undefined;
  const stateVars = { count: String(publishedCount) };
  useLayoutEffect(() => {
    const list = panel.current;
    if (!list || disclosed) return;
    const update = () => setPicking(!!list.querySelector(":popover-open:not([role=tooltip])"));
    list.addEventListener("toggle", update, true);
    return () => list.removeEventListener("toggle", update, true);
  }, [disclosed]);
  // A start that fails or waits for the App opens the folded list once, so its reason or its button shows. Focus stays,
  // and so does whatever else is open.
  const attention = failures.findLast(({ label }) => !label)?.id ?? confirmation?.publicationId;
  const revealed = useRef<string>(undefined);
  useEffect(() => {
    if (revealed.current === attention || attention && !disclosed) return;
    revealed.current = attention;
    const list = panel.current;
    if (attention && list && !openLayers(list.ownerDocument).next().value) list.showPopover();
  }, [attention, disclosed]);
  // A share started from the open list is on the stage now, under its own controls, so the list goes from over them.
  const published = useRef(publishedCount);
  useEffect(() => {
    if (publishedCount > published.current && open) panel.current?.hidePopover();
    published.current = publishedCount;
  }, [publishedCount, open]);
  return <>
    <span className="visually-hidden" aria-live="polite">
      {disclosed && confirmation && t(captureConfirmationLabel(confirmation))}
      {disclosed && failures.map(({ id, code, label }) => <span key={id}>
        {t(label ?? "host.shareStartFailed")} {code && channelErrorPresentation(code, t).message}
      </span>)}
    </span>
    {disclosed && <span ref={trigger} className="c3-share-list-trigger">
      <Btn size="compact" className="is-tonal" icon={failure ? "alert" : "cast"} cap={showLabel
        // It stands where the start button stood and is no narrower, so what is beside it stays.
        ? { text: state && (failure || confirmation || publishedCount) ? t(state, stateVars) : label, captions: [t("host.start")] }
        : publishedCount ? { text: String(publishedCount) } : undefined} textTooltip hintText={state} hintVars={stateVars}
        title={{ text: state ? t("host.shareControlsState", { state: t(state, stateVars) }) : label }}
        hasPopup="dialog" expanded={open} controls={id} popoverTarget={id} />
    </span>}
    <div ref={panelRef} id={id} popover={disclosed ? "auto" : undefined}
      role={disclosed ? "dialog" : undefined} aria-label={disclosed ? label : undefined}
      className={disclosed ? "lr-anchored-card c3-share-list" : "c3-share-list-inline"} data-tooltip-controls={disclosed || undefined}
      onToggle={event => {
        if (event.target !== event.currentTarget) return;
        setOpen(event.newState === "open");
      }}>
      {children}
    </div>
  </>;
}
