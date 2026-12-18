import { elementVisible } from "../../ui/element-visible";
import { createPortal } from "react-dom";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Btn } from "../../components/living/primitives";
import { joinCompleteSentences, useCopy } from "../../ui/copy";
import { activateNativePicker } from "../../native/activation";
import type { NativeCaptureRequest } from "../app-link";
import { sourceActionKey, type ChannelController, type SourceTarget } from "../types";
import type { ShareDisplayTitle } from "../presentation";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import { ShareSourcePicker } from "./ShareSourcePicker";
import { ShareSettingsCard } from "./ShareSettingsCard";
import { shareEncoding, sharePending, type ScreenShare, type ShareState } from "./ShareSettings";
import { useNativeSources } from "./use-native-sources";
import "./channel-share-control.css";
import "./channel-interface-control.css";
import { BrandLoader } from "../../components/living/BrandMark";
import { Tooltip } from "../../components/living/Tooltip";

export type PublicationActions = (resultHost?: HTMLElement | null) => ReactNode;

export type ShareStartAction = {
  error?: string;
  run(target: SourceTarget, operation: () => Promise<void>, onSuccess?: () => void, title?: string): void;
  clearError(target: SourceTarget): void;
};

export type CaptureConfirmation = { request: NativeCaptureRequest; compact: boolean };

export function ConfirmInApp({ request, compact, split }: CaptureConfirmation & { split?: boolean }) {
  return <Btn icon="window" title="native.confirmInApp" cap={compact ? undefined : "native.confirmInApp"}
    className={split ? "is-split-main" : undefined} size="compact" tone="primary" textTooltip={compact}
    onClick={() => activateNativePicker(request.activationURL)} />;
}

/** A row and its tile use the same source controls, bound to that share's identity. */
export function ChannelShareControl({ channel, roomId, target, title, displayTitle, row = false, failed = false,
  compact = false, dock = false, secondaryStart = false, stopAction, publicationActions, compactCaption, disabled, openRequested,
  pickerSource, onPickerRequestHandled, onWatch, startAction, screenTitleFor }: {
  channel: ChannelController; roomId: string; target?: SourceTarget; title?: string; displayTitle?: ShareDisplayTitle;
  row?: boolean; failed?: boolean;
  compact?: boolean;
  /** The voice dock's Start sharing: one button that opens the source picker, where the next share's settings are. */
  dock?: boolean; publicationActions?: PublicationActions; compactCaption?: boolean; disabled: boolean;
  secondaryStart?: boolean;
  stopAction?: { run(): Promise<void>; busy: boolean };
  openRequested?: boolean; pickerSource?: React.RefObject<HTMLButtonElement | null>; onPickerRequestHandled?(): void;
  onWatch(target: SourceTarget, onOtherSources?: () => void, restoreFocus?: () => void): void;
  screenTitleFor?(id: string): string | undefined;
  startAction: ShareStartAction;
}) {
  const { t, lang } = useCopy();
  const settingsLabel = t("screen.shareSettings");
  const id = useId();
  const trigger = useRef<HTMLSpanElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const settingsTrigger = useRef<HTMLSpanElement>(null);
  const settingsPanel = useRef<HTMLDivElement>(null);
  const [chooser, setChooser] = useState<SourceTarget | null>(null);
  const [open, setOpen] = useState(false);
  const [otherSourcesRequested, setOtherSourcesRequested] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const actionTarget = target ?? chooser;
  const captureRequest = actionTarget ? channel.nativeCaptureRequest(roomId, actionTarget) : undefined;
  const selectedNative = actionTarget ? channel.nativeCaptureSelection(roomId, actionTarget) : undefined;
  // Before its share starts, OBS's input belongs to the source picker's OBS page alone; once started it is the share's.
  const obsInput = actionTarget ? channel.externalInput(roomId, actionTarget) : undefined;
  const externalInput = obsInput?.started ? obsInput : undefined;
  const sharing = target?.kind === "screen" ? channel.state?.publications.find((publication): publication is ScreenShare => publication.kind === "screen" &&
    publication.id === target.id && publication.roomId === roomId && channel.ownedScreens.has(publication.id)) : undefined;
  const watching = target?.kind === "watch" ? channel.state?.watchActivities.find(activity =>
    activity.id === target.id && activity.roomId === roomId && activity.sessionId === channel.sessionId) : undefined;
  const directWatch = !!watching;
  const pageWatch = watching && !!channel.watchPlayers.get(watching.id)?.media.page;
  const room = channel.state?.channel.rooms.find(room => room.id === roomId);
  const disabledReason = !disabled ? undefined : channel.connection === "connected" && !room?.available
    ? "screen.actionWhenRoomOnline" : "screen.actionAfterReconnect";
  const roomName = room?.name;
  const settingsTitle = title ? t("screen.namedShareSettings", { title }) : sharing && roomName
    ? t("screen.shareSettingsInRoom", { room: roomName })
    : settingsLabel;
  const pending = sharePending(channel, roomId, actionTarget, sharing);
  const settingsNeedSources = !open && settingsOpen && !watching && !externalInput
    && (!sharing || selectedNative?.current === true);
  const { sources, refresh } = useNativeSources(channel, open, settingsNeedSources);
  const share: ShareState = {
    channel, roomId, target: actionTarget, sharing, watching, obsInput, externalInput, selectedNative, captureRequest,
    pending, disabled, sources, refreshSources: refresh, encoding: shareEncoding(channel, sharing, sources),
    soundCarrier: (source, options) => {
      const carrierId = actionTarget && channel.soundCarrier(roomId, actionTarget, source, options);
      return carrierId ? screenTitleFor?.(carrierId) ?? t("screen.preparingShare") : undefined;
    },
  };
  const { source: sourcePending, busy, quality: qualityPending, microphone: microphonePending } = pending;
  const canOpenSourcePicker = !captureRequest && !disabled && !busy && !qualityPending && !microphonePending;
  const committing = !!actionTarget && channel.sourceSelectionCommitting(roomId, actionTarget);
  const preparation = actionTarget ? channel.browserCapturePreparation(roomId, actionTarget) : undefined;
  const cancellable = !!captureRequest || !committing && (sourcePending || !!preparation || target?.kind === "add" && !externalInput);
  const switchSource = !!(sharing || watching);
  const label = t(switchSource ? "host.switchSource" : "host.start");
  const sourceTitle = switchSource && title ? t("screen.switchNamedSource", { title }) : sharing && roomName
    ? t("screen.switchRoomSource", { room: roomName })
    : label;
  // The inner grid scrolls independently, so its clipped outer scrollHeight cannot size placement.
  const sourceButton = useCallback(() => trigger.current?.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]'), []);
  const openedFrom = useRef<HTMLButtonElement | null>(null);
  const returnPickerFocus = useCallback(() => elementVisible(openedFrom.current) ? openedFrom.current : sourceButton(), [sourceButton]);
  const dockStart = dock && !row && !target;
  // A confirmation waiting in the App pairs with its Cancel.
  const split = dockStart && !!captureRequest;
  const closePicker = useCallback(() => panel.current?.hidePopover(), []);
  const close = useCallback(() => { closePicker(); settingsPanel.current?.hidePopover(); }, [closePicker]);
  // A new share has its identity while its source picker is open. A start, or the webpage dialog the picker hands it to,
  // keeps its own copy.
  const pickerOpenChange = useCallback((value: boolean) => {
    setOpen(value);
    setChooser(value && !target ? { kind: "add", id: crypto.randomUUID() } : null);
  }, [target]);
  useLayoutEffect(close, [roomId, target?.kind, target?.id, close]);
  useEffect(() => {
    if ((!openRequested && !otherSourcesRequested) || !panel.current) return;
    const stage = pickerSource?.current;
    openedFrom.current = openRequested && stage?.isConnected ? stage : null;
    const source = returnPickerFocus();
    if (canOpenSourcePicker && source) {
      source.scrollIntoView({ block: "nearest" });
      panel.current.showPopover({ source });
    }
    if (openRequested) onPickerRequestHandled?.();
    if (otherSourcesRequested) setOtherSourcesRequested(false);
  }, [openRequested, otherSourcesRequested, canOpenSourcePicker, onPickerRequestHandled, pickerSource, returnPickerFocus, target]);
  const openWatchSource = () => {
    if (!actionTarget) return;
    close();
    const button = sourceButton();
    button?.focus({ preventScroll: true });
    onWatch(actionTarget, directWatch ? () => setOtherSourcesRequested(true) : undefined,
      directWatch && button ? focusAfterShareAction(button, sourceButton, sourceActionKey(roomId, actionTarget)) : undefined);
  };
  const start = (operation: () => Promise<void>, onSuccess?: () => void, candidateTitle?: string) => {
    if (!actionTarget) return;
    close();
    startAction.run(actionTarget, operation, onSuccess, candidateTitle);
  };
  const startExternal = () => {
    if (!actionTarget) return;
    startAction.run(actionTarget, () => channel.startExternalScreen(roomId, actionTarget), undefined, "OBS");
    close();
  };
  const inlineActions = useRef<HTMLSpanElement>(null), panelActions = useRef<HTMLDivElement>(null);
  const [actionsHost, setActionsHost] = useState<HTMLSpanElement | null>(null);
  const hasPublicationActions = !!publicationActions;
  useLayoutEffect(() => {
    if (!hasPublicationActions || !inlineActions.current) return;
    const host = inlineActions.current.ownerDocument.createElement("span");
    host.className = "c3-share-live-actions";
    inlineActions.current.append(host);
    setActionsHost(host);
    return () => host.remove();
  }, [hasPublicationActions, sharing?.id]);
  useLayoutEffect(() => {
    const target = compactCaption && !captureRequest && !cancellable ? panelActions.current : inlineActions.current;
    if (!actionsHost || !target || actionsHost.parentElement === target) return;
    // Finish the open settings or picker at its original anchor. The portal keeps
    // the controls and any remote-input draft mounted when their home changes.
    if (settingsOpen || open) return;
    const place = () => {
      if (actionsHost.parentElement === target || actionsHost.querySelector(":popover-open:not([role=tooltip])")) return;
      if ("moveBefore" in target) target.moveBefore(actionsHost, null);
      else {
        const focused = actionsHost.ownerDocument.activeElement;
        (target as HTMLElement).append(actionsHost);
        if (focused instanceof HTMLElement && actionsHost.contains(focused)) {
          (elementVisible(focused) ? focused : settingsTrigger.current?.querySelector("button"))?.focus({ preventScroll: true });
        }
      }
    };
    place();
    actionsHost.addEventListener("toggle", place, true);
    return () => actionsHost.removeEventListener("toggle", place, true);
  }, [actionsHost, compactCaption, captureRequest, cancellable, settingsOpen, open]);
  if (failed && target) return <div className="c3-share-instance" role="group" aria-label={title}>
    <ShareRowTitle title={title} /><ShareFailure error={startAction.error} onDismiss={() => startAction.clearError(target)} />
  </div>;
  // A tile's controls belong to a live share, or to an OBS share before its first picture.
  if (target && !row && !sharing && !watching && !externalInput) return null;
  const hasSettings = !watching || !!sharing || pageWatch;
  // An OBS share waiting for its first picture is already a running share's row.
  const liveRow = row && (switchSource || !!externalInput);
  const actionTone = switchSource || target || secondaryStart ? undefined : "primary";
  const tonal = dockStart && secondaryStart ? "is-tonal" : "";
  const commitLabel = actionTarget?.kind === "add" ? "screen.startingShare" : "screen.switchingSource";
  const sourceButtonTitle = disabledReason ? t(disabledReason, { action: sourceTitle }) : sourceTitle;
  // A picture's quick tools carry their words for its settings card; the row shows them as icons.
  const sourcePickerButton = <Btn id={dockStart ? "c3-start-sharing" : undefined} icon={switchSource ? "switchSource" : "cast"} title={{ text: sourceButtonTitle }}
      cap={(compact || liveRow) && !hasPublicationActions ? undefined : { text: label }}
      className={split ? `is-split-main ${tonal}`.trim() : tonal} size="compact" tone={actionTone} quiet={!dockStart && compact}
      textTooltip={Boolean(compact || liveRow || disabledReason)}
      disabled={!canOpenSourcePicker} busy={sourcePending} expanded={directWatch ? undefined : open}
      hasPopup="dialog" controls={directWatch ? undefined : id} popoverTarget={directWatch ? undefined : id}
      onClick={directWatch ? openWatchSource : !target ? () => { openedFrom.current = null; } : undefined} />;
  const switchingPreparation = switchSource && preparation;
  const cancelLabel = switchingPreparation ? "host.capture.cancelPreparation" : "common.cancel";
  const cancelButton = <Btn icon="x" title={cancelLabel}
      cap={compact || split ? undefined : cancelLabel} size="compact" quiet={!split}
      className={split ? "is-split-more" : undefined}
      textTooltip={compact || split}
      onClick={event => {
        // The primary button can become the source picker during this click.
        event?.preventDefault();
        if (!actionTarget) return;
        const restoreFocus = focusAfterShareAction(event?.currentTarget, () => {
          const source = sourceButton();
          return elementVisible(source) ? source : settingsTrigger.current?.querySelector("button");
        });
        void channel.cancelScreenSelection(roomId, actionTarget).catch(() => {}).finally(restoreFocus);
      }} />;
  const stopButton = stopAction && <Btn icon="stop" size="compact" tone="danger"
    title={title ? { text: t("screen.stopSharing", { title }) } : "host.stop"} textTooltip={Boolean(compact || liveRow)}
    cap={compact || liveRow ? undefined : "host.stop"}
    disabled={stopAction.busy} busy={stopAction.busy} onClick={event => {
      event?.preventDefault();
      const restoreFocus = focusAfterShareAction(event?.currentTarget);
      void stopAction.run().finally(restoreFocus);
    }} />;
  let primaryButton: ReactNode = sourcePickerButton;
  if (captureRequest) {
    primaryButton = <ConfirmInApp request={captureRequest} compact={compact} split={split} />;
  } else if (row && cancellable && (!preparation || switchingPreparation)) {
    primaryButton = cancelButton;
  } else if (!switchSource && target && (row || externalInput)) {
    primaryButton = committing ? <Tooltip text={t(commitLabel) + " " + t("screen.commitSubmitted")}><span role="img" tabIndex={0} aria-label={t(commitLabel)}><BrandLoader /></span></Tooltip> : null;
  }
  const sourceControl = <span ref={trigger} className="c3-share-control"
    data-watch-predecessor={watching?.predecessor?.kind === "watch" ? sourceActionKey(roomId, watching.predecessor) : undefined}>
    {primaryButton}{!row && !dockStart && cancellable && (!preparation || switchingPreparation) && cancelButton}
    {switchingPreparation && <span className="c3-share-wait c3-share-phase" role="status">{t(switchingPreparation === "picker" ? "host.capture.chooseInSystem" : "host.capture.preparingPicture")}</span>}
  </span>;
  const panelHasActions = compactCaption && hasPublicationActions && !captureRequest && !cancellable;
  const settingsUnavailable = !!(disabled || busy || qualityPending);
  const settingsButtonTitle = !panelHasActions && disabledReason ? t(disabledReason, { action: settingsTitle }) : settingsTitle;
  // A running share's button opens this card; inside the source picker the same settings are a row.
  const iconOnly = compact || liveRow;
  // Where OBS stands shows on the share's own picture, so an OBS share keeps every running share's settings control.
  const settingsControl = hasSettings && (!row || liveRow) && <span ref={settingsTrigger} className="c3-share-control">
    <Btn icon="sliders"
      title={{ text: settingsButtonTitle }} cap={iconOnly ? undefined : { text: settingsLabel }}
      textTooltip={Boolean(iconOnly || (!panelHasActions && disabledReason))} size="compact" quiet
      disabled={!panelHasActions && settingsUnavailable} busy={!panelHasActions && qualityPending} hasPopup="dialog"
      popoverTarget={`${id}-settings`} controls={`${id}-settings`} expanded={settingsOpen} />
  </span>;
  const resultHost = panelHasActions ? (settingsOpen ? panelActions.current : null) : inlineActions.current?.closest("footer");
  return <>{actionsHost && createPortal(<>{sourceControl}{publicationActions?.(resultHost ?? null)}</>, actionsHost)}
    <span className="c3-share-feedback" data-share-row={row || undefined} data-publication-actions={hasPublicationActions || undefined}>
    {row && <ShareRowTitle title={title} displayTitle={displayTitle} />}
    <span className="c3-share-actions" role="group" aria-label={title ?? t("screen.screenSharing")}>
    <span className={split ? "lr-btn-split" : "c3-share-action-group"}>
      {hasPublicationActions ? <span ref={inlineActions} className="c3-share-inline-actions" /> : sourceControl}
      {(row || split) && captureRequest && cancelButton}
      {!dockStart && settingsControl}
      {!split && !cancellable && stopButton}
    </span>
    </span>
    {committing ? <span className={dockStart ? "visually-hidden" : "c3-share-wait c3-share-phase"} role="status">{joinCompleteSentences(lang, [t(commitLabel), t("screen.commitSubmitted")])}</span>
      : !preparation && actionTarget && <ShareFailure error={startAction.error} onDismiss={() => startAction.clearError(actionTarget)} />}</span>
    <ShareSettingsCard share={share} id={`${id}-settings`} anchor={settingsTrigger} panel={settingsPanel} open={settingsOpen} onOpenChange={setSettingsOpen}
      label={settingsTitle} actionsSlot={hasPublicationActions ? panelActions : undefined} inert={!!hasPublicationActions && settingsUnavailable} />
    <ShareSourcePicker share={share} id={id} anchor={trigger} panel={panel} open={open} onOpenChange={pickerOpenChange} returnFocus={returnPickerFocus}
      roomName={roomName} title={sourceTitle} switching={switchSource} onStart={start} onStartExternal={startExternal}
      onWatch={openWatchSource} onClose={closePicker} />
  </>;
}

export function focusAfterShareAction(button?: HTMLButtonElement, sourceButton?: () => HTMLButtonElement | null | undefined, watchKey?: string) {
  const doc = button?.ownerDocument;
  const dock = button?.closest(".c3-share-dock");
  const list = button?.closest(".c3-share-list");
  const region = watchKey && button?.closest(".c3-share-dock, .c3-monitor");
  return () => doc?.defaultView?.requestAnimationFrame(() => {
    if (doc.activeElement !== doc.body && doc.activeElement !== button) return;
    const source = sourceButton?.();
    if (elementVisible(source) && !source.disabled) {
      source.focus({ preventScroll: true });
      return;
    }
    if (watchKey && region) {
      const successor = region.querySelector<HTMLButtonElement>(`[data-watch-predecessor="${CSS.escape(watchKey)}"] button[aria-haspopup="dialog"]:enabled`);
      if (elementVisible(successor) && !successor.closest("[inert]")) {
        successor.focus({ preventScroll: true });
        return;
      }
    }
    if (button?.isConnected || !dock?.isConnected) return;
    const home = list?.matches(":popover-open") ? list : dock;
    const next = Array.from(home.querySelectorAll<HTMLButtonElement>(".c3-share-actions button:not(:disabled), .c3-share-list-trigger button"))
      .find(control => elementVisible(control));
    next?.focus({ preventScroll: true });
  });
}

function ShareRowTitle({ title, displayTitle }: { title?: string; displayTitle?: ShareDisplayTitle }) {
  return title && <ShareTitleText title={title} displayTitle={displayTitle} className="c3-share-row-title" />;
}

export function ShareTitleText({ title, displayTitle, className }: {
  title: string; displayTitle?: ShareDisplayTitle; className?: string;
}) {
  return <Tooltip className={className} overflow={{ text: title, selector: displayTitle?.suffix ? ".c3-share-title-base" : "strong" }}>
    {displayTitle?.suffix ? <strong className="c3-numbered-share-title">
      <span className="c3-share-title-base">{displayTitle.base}</span><span>{displayTitle.suffix}</span>
    </strong> : <strong>{title}</strong>}
  </Tooltip>;
}

function ShareFailure({ error, onDismiss }: { error?: string; onDismiss(): void }) {
  return error && <span className="c3-share-wait c3-share-failure">
    <ChannelSettingsError error={error} />
    <Btn icon="x" title="notice.dismiss" textTooltip size="dense" quiet onClick={onDismiss} />
  </span>;
}
