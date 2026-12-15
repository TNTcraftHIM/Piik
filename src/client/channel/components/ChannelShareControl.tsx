import { elementVisible } from "../../ui/element-visible";
import { absoluteURL } from "../../lib/absolute-url";
import { hasPeerTransport } from "../../webrtc/availability";
import { createPortal } from "react-dom";
import { floorVideoCodecs, sendableBetterVideoCodecs } from "../../webrtc/video-codec";
import { PrivateWatchPreview } from "./PrivateWatchPreview";
import { WatchEmbedPreview } from "./WatchEmbedPreview";
import { canMoveWatchEmbed, watchEmbed } from "../watch-embed-source";
import { directWatchFormat } from "../../../shared/watch-format";
import { WatchIndexedTrackPicker, WatchMpdSourcePicker } from "./WatchIndexedTrackPicker";
import { defaultIndexedTracks, type WatchOffer } from "../watch-plan";
import { indexedMediaSelection } from "../watch-indexed-source";
import { useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { CaptureSourcePicker, RenderEndpointSelect, type NativeSourceList } from "../../components/living/CaptureSourcePicker";
import { DisclosureSummary, Btn, SwitchItem } from "../../components/living/primitives";
import { ForwardingLimit } from "./ChannelForwardingSettings";
import { LiveAudioExclusion } from "../../components/living/AudioExclusionSelect";
import { useAnchoredPopover } from "../../components/living/use-anchored-popover";
import { joinCompleteSentences, useCopy } from "../../ui/copy";
import { protectFormComposition } from "../../ui/shortcut-key";
import { SharingSettings } from "../../components/living/SharingSettings";
import { AudioBitrateControl, QualityPresets, QualitySummary, PicturePreferenceControl, PictureSettingsSummary, ResolutionControl, VideoRateControls, VideoCodecControl, EncodingExecutionControl } from "../../components/living/QualityPresets";
import { ShareMicrophoneSettings } from "../../components/living/ShareMicrophoneSettings";
import { QUALITY_PROFILES, VIDEO_CAPTURE_LIMITS, matchingQualityProfileId, screenAudioBitrate, type QualityProfile } from "../../media/quality";
import { activateNativePicker } from "../../native/activation";
import { externalInputError, supportsSoftwareCaptureEncoding, type AppPageMediaSelection, type NativeCaptureRequest, type NativeCaptureSources } from "../app-link";
import type { NativeCaptureSelection } from "../../native/capture-selection";
import { sourceActionKey, WatchAddInterrupted, type ChannelController, type SourceTarget } from "../types";
import { directForwardMediaURL, type WatchMediaSources } from "../watch-page-media";
import { screenTitle, shareTitleKey, shareTitles, type ShareDisplayTitle } from "../presentation";
import { formatMediaTime } from "../../media/media-time";
import { channelErrorCopy, channelErrorPresentation } from "../../ui/error-presentation";
import { ChannelSettingsActions, ChannelSettingsDialog, ChannelSettingsError } from "./ChannelSettingsDialog";
import { useSettingsAction, type SettingsAction } from "../../ui/use-settings-action";
import { ChannelAction } from "./ChannelAction";
import { ObsConnection, ObsState, ObsSteps, obsStateLabel } from "./ChannelExternalInput";
import { can, sharableWatchURL, type ChannelPublication } from "../protocol";
import { DEFAULT_RELAY_CAPACITY, MAX_NAME_UNITS, MAX_WATCH_URL_BYTES } from "../../../shared/core-limits";
import "./channel-share-control.css";
import "./channel-interface-control.css";
import { CaptureSourceCard } from "../../components/living/CaptureSourceCard";
import { LoadingStatus } from "../../components/living/WaitingStatus";
import { BrandLoader } from "../../components/living/BrandMark";
import { Tooltip } from "../../components/living/Tooltip";

function ScreenDirectLimit({ sharing, channel, roomLimit, disabled }: {
  sharing: Extract<ChannelPublication, { kind: "screen" }>; channel: ChannelController; roomLimit: number | null; disabled: boolean;
}) {
  const { t } = useCopy();
  const { error, run } = useSettingsAction();
  const pending = channel.pending.has(`direct-limit:${sharing.id}`);
  const label = t("screen.directLimit");
  const roomDefault = t("screen.directLimitDefault", { count: roomLimit === null ? t("channel.forwarding.auto") : String(roomLimit) });
  const value = sharing.directLimit ?? null;
  const change = (limit: number | null) => { void run(() => channel.setScreenDirectLimit(sharing.id, limit)); };
  return <div aria-busy={pending}>
    <ForwardingLimit name="screen-direct-limit" label={label} value={value} min={1} roomDefault={roomDefault}
      disabled={disabled || pending} onChange={change} />
    <p>{t("screen.directLimitHelp")}</p>
    {pending && <p role="status">{t("common.loading")}</p>}
    <ChannelSettingsError error={error} />
  </div>;
}

function ShareTitleEditor({ sharing, channel, disabled }: {
  sharing: Extract<ChannelPublication, { kind: "screen" }>; channel: ChannelController; disabled: boolean;
}) {
  const { t } = useCopy();
  const id = useId(), details = useRef<HTMLDetailsElement>(null), summary = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false), [draft, setDraft] = useState("");
  const { error, run } = useSettingsAction(open);
  const pending = channel.pending.has(`title:${sharing.id}`);
  const automatic = screenTitle({ ...sharing, title: null }, t);
  const close = () => {
    const disclosure = details.current;
    if (!disclosure) return;
    if (disclosure.contains(disclosure.ownerDocument.activeElement)) summary.current?.focus({ preventScroll: true });
    disclosure.open = false;
  };
  return <details ref={details} className="c3-share-title" onToggle={event => {
    if (event.target !== event.currentTarget) return;
    setOpen(event.currentTarget.open);
    if (event.currentTarget.open) setDraft(sharing.title ?? "");
  }}>
    <DisclosureSummary ref={summary}>{t("screen.shareTitle")}</DisclosureSummary>
    {open && <form onSubmit={event => {
      event.preventDefault();
      void run(() => channel.setScreenTitle(sharing.id, draft.trim() || null), close);
    }} onKeyDownCapture={protectFormComposition}>
      <label className="c3-field-label" htmlFor={id}>{t("screen.shareTitle")}</label>
      <input className="c3-input" id={id} value={draft} maxLength={MAX_NAME_UNITS} placeholder={automatic}
        autoComplete="off" disabled={disabled || pending} onChange={event => setDraft(event.target.value)} aria-describedby={`${id}-help`} />
      <p id={`${id}-help`}>{t("screen.shareTitleHelp")}</p>
      <div className="c3-form-actions">
        <Btn icon="x" cap="common.cancel" title="common.cancel" quiet size="compact" disabled={pending} onClick={close} />
        <Btn icon="check" type="submit" cap={{ text: t("screen.save") }} title={{ text: t("screen.saveTitle") }}
          tone="primary" size="compact" busy={pending} disabled={disabled || pending} />
      </div>
      <ChannelSettingsError error={error} />
    </form>}
  </details>;
}

export type PublicationActions = (resultHost?: HTMLElement | null) => ReactNode;

export type ShareStartAction = {
  error?: string;
  run(target: SourceTarget, operation: () => Promise<void>, onSuccess?: () => void, title?: string): void;
  clearError(target: SourceTarget): void;
};

type CaptureConfirmation = { request: NativeCaptureRequest; compact: boolean };

function ConfirmInApp({ request, compact, split }: CaptureConfirmation & { split?: boolean }) {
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
  const chooser = useRef<SourceTarget | null>(null);
  const request = useRef<AbortController | null>(null);
  const [open, setOpen] = useState(false);
  const [otherSourcesRequested, setOtherSourcesRequested] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [sources, setSources] = useState<Exclude<NativeSourceList, { kind: "ready" }> | ({ kind: "ready" } & NativeCaptureSources)>({ kind: "browser" });
  const { appConnected, nativeSources, startNativeScreen, startScreen } = channel;
  const browserSupported = hasPeerTransport() && typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getDisplayMedia === "function";
  const cameraSupported = hasPeerTransport() && typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getUserMedia === "function";
  const actionTarget = target ?? chooser.current;
  const captureRequest = actionTarget ? channel.nativeCaptureRequest(roomId, actionTarget) : undefined;
  const selectedNative = actionTarget ? channel.nativeCaptureSelection(roomId, actionTarget) : undefined;
  const pickerOptions = selectedNative ?? channel.captureOptions;
  const externalInput = actionTarget ? channel.externalInput(roomId, actionTarget) : undefined;
  const externalInputFailed = !!externalInput && !!externalInputError(externalInput);
  const externalBusy = !!externalInput && (channel.pending.has(`stop:${externalInput.publicationId}`) || !!actionTarget && channel.sourceSelectionCommitting(roomId, actionTarget));
  const soundCarrier = (source: NativeCaptureSelection["target"], options?: Pick<NativeCaptureSelection, "renderEndpointId" | "excludeAudio">) => {
    const carrierId = actionTarget && channel.soundCarrier(roomId, actionTarget, source, options);
    return carrierId ? screenTitleFor?.(carrierId) ?? t("screen.preparingShare") : undefined;
  };
  const sharing = target?.kind === "screen" ? channel.state?.publications.find(publication => publication.kind === "screen" &&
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
  const currentCamera = sharing ? channel.streams.get(sharing.id)?.getVideoTracks()
    .find(track => track.readyState === "live")?.getSettings().deviceId : undefined;
  const activeCodec = sharing ? channel.screenCodec(sharing.id) : undefined;
  const codecMode = activeCodec?.mode ?? channel.videoCodecMode;
  const encodingBusy = !!sharing && channel.pending.has(`codec:${sharing.id}`);
  const encoderLocked = sharing ? t("host.advanced.lockedWhileSharing") : undefined;
  const encodingExecution = (sharing ? channel.screenEncodingExecution(sharing.id) : undefined) ?? channel.encodingExecution;
  const softwareAvailable = sources.kind === "ready" && supportsSoftwareCaptureEncoding(sources.softwareEncodingCodecs, codecMode);
  const canChooseExecution = appConnected && sources.kind === "ready" && sources.codecs.length > 0
    && (sharing ? !!selectedNative?.current && !externalInput : sources.sources.length > 0 && !externalInput);
  const showExecution = canChooseExecution || encodingExecution !== "auto" && !externalInput && (!sharing || selectedNative?.current);
  const executionUnavailable = canChooseExecution ? undefined
    : t(!appConnected ? "channel.error.appDisconnected" : sources.kind === "loading"
      ? "host.sourcePicker.loading" : "channel.error.captureEncodingUnsupported");
  // A connected App whose sources have not been asked for yet is already loading, so the picker opens with the App's kinds.
  const pickerSources: NativeSourceList = appConnected && sources.kind === "browser" ? { kind: "loading", appDetected: true }
    : !appConnected && sources.kind === "ready" ? { kind: "unavailable" } : sources.kind === "ready" &&
    (!(codecMode === "auto" ? sources.codecs.length > 0 : sources.codecs.includes(codecMode)) || (encodingExecution === "software" && !softwareAvailable))
    ? { kind: "unsupported" } : sources;
  const screenQuality = sharing ? channel.screenQuality(sharing.id) : undefined;
  const quality = screenQuality?.requested ?? channel.quality;
  const shareSettings = useSettingsAction(settingsOpen, sharing?.id);
  const microphoneAction = useSettingsAction(settingsOpen, sharing?.id);
  const setQuality = (profile: QualityProfile) => {
    if (disabled) return;
    if (sharing) void shareSettings.run(() => channel.setScreenQuality(sharing.id, profile));
    else channel.setQuality(profile);
  };
  const qualityPending = !!sharing && channel.pending.has(`quality:${sharing.id}`);
  const sourceAudio = sharing ? channel.sourceAudio(sharing.id) : undefined;
  const systemAudioActive = sourceAudio?.sourceAudioAvailable === true;
  const computerCarrier = settingsOpen && selectedNative?.target.kind === "display" ? soundCarrier(selectedNative.target, selectedNative) : undefined;
  const canChoosePreference = sources.kind === "ready" && sources.videoAdaptation
    || !selectedNative?.current && (!appConnected || !!sharing);
  const microphone = sharing ? channel.sourceMicrophone(sharing.id) : undefined;
  const microphoneSettings = microphone?.requested ?? microphone;
  const microphonePending = !!sharing && channel.pending.has(`source-microphone:${sharing.id}`);
  const { sourceMicrophones } = channel;
  const loadAudioApplications = useCallback(async (signal: AbortSignal) => (await nativeSources(signal)).sources, [nativeSources]);
  const sharingId = sharing?.id;
  const loadMicrophones = useCallback((signal?: AbortSignal) => sharingId ? sourceMicrophones(sharingId, signal) : Promise.resolve([]), [sharingId, sourceMicrophones]);
  const roomMicrophone = channel.state?.voice.some(voice => voice.sessionId === channel.sessionId && !voice.muted);
  const sourcePending = !!actionTarget && channel.pending.has(sourceActionKey(roomId, actionTarget));
  const busy = sourcePending || !!sharing && channel.pending.has(`source-audio:${sharing.id}`);
  const canOpenSourcePicker = !captureRequest && !disabled && !busy && !qualityPending && !microphonePending;
  const committing = !!actionTarget && channel.sourceSelectionCommitting(roomId, actionTarget);
  const preparation = actionTarget ? channel.browserCapturePreparation(roomId, actionTarget) : undefined;
  const cancellable = !!captureRequest || !committing && (sourcePending || !!preparation || target?.kind === "add" && !externalInput);
  const directLimit = settingsOpen && sharing?.kind === "screen" ? <ScreenDirectLimit key={sharing.id} sharing={sharing} channel={channel}
    roomLimit={room?.relayCapacity ?? DEFAULT_RELAY_CAPACITY} disabled={disabled || busy} /> : undefined;
  const switchSource = !!(sharing || watching);
  const label = t(switchSource ? "host.switchSource" : "host.start");
  const sourceTitle = switchSource && title ? t("screen.switchNamedSource", { title }) : sharing && roomName
    ? t("screen.switchRoomSource", { room: roomName })
    : label;
  // The inner grid scrolls independently, so its clipped outer scrollHeight cannot size placement.
  const sourceButton = useCallback(() => trigger.current?.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]'), []);
  const openedFrom = useRef<HTMLButtonElement | null>(null);
  const returnPickerFocus = useCallback(() => elementVisible(openedFrom.current) ? openedFrom.current : sourceButton(), [sourceButton]);
  const panelRef = useAnchoredPopover(trigger, panel, { phoneSheet: "full", side: "viewport", maxHeight: 800, returnFocus: returnPickerFocus });
  const dockStart = dock && !row && !target;
  // A confirmation waiting in the App pairs with its Cancel.
  const split = dockStart && !!captureRequest;
  const settingsPanelRef = useAnchoredPopover(settingsTrigger, settingsPanel, {
    phoneSheet: true, side: "below", maxHeight: 640, preferredHeight: 640, minVisibleHeight: 240,
  });
  const closePicker = useCallback(() => panel.current?.hidePopover(), []);
  const close = useCallback(() => { closePicker(); settingsPanel.current?.hidePopover(); }, [closePicker]);
  const refresh = useCallback(() => {
    request.current?.abort();
    const current = request.current = new AbortController();
    setSources({ kind: "loading", appDetected: true });
    void nativeSources(current.signal).then(result => {
      if (!current.signal.aborted) setSources({ kind: "ready", ...result });
    }, error => {
      if (current.signal.aborted) return;
      if (error instanceof DOMException && error.name === "AbortError") {
        setSources({ kind: "unavailable" });
        return;
      }
      const code = error instanceof Error ? error.message : "";
      setSources(code === "app_disconnected" || code === "app_context_changed" ? { kind: "unavailable" } : { kind: "failed", error: code });
    }).finally(() => {
      if (request.current === current) request.current = null;
    });
  }, [nativeSources]);
  const settingsNeedSources = !open && settingsOpen && !watching && externalInput?.state !== "live"
    && (!sharing || selectedNative?.current === true);
  useEffect(() => {
    return () => { request.current?.abort(); request.current = null; };
  }, [open, settingsNeedSources, refresh]);
  useEffect(() => {
    if (appConnected && (open || settingsNeedSources) && !request.current) refresh();
    if (!appConnected && !request.current) {
      setSources(previous => {
        if (previous.kind === "browser" || (open && previous.kind === "unavailable")) return previous;
        return open ? { kind: "unavailable" } : { kind: "browser" };
      });
    }
  }, [open, settingsNeedSources, appConnected, refresh]);
  useLayoutEffect(() => { close(); chooser.current = null; }, [roomId, target?.kind, target?.id, close]);
  useEffect(() => {
    if ((!openRequested && !otherSourcesRequested) || !panel.current) return;
    const stage = pickerSource?.current;
    openedFrom.current = openRequested && stage?.isConnected ? stage : null;
    const source = returnPickerFocus();
    if (canOpenSourcePicker && source) {
      if (!target) chooser.current = { kind: "add", id: crypto.randomUUID() };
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
    chooser.current = null;
    startAction.run(actionTarget, operation, onSuccess, candidateTitle);
  };
  // Connecting OBS keeps the picker open: the values OBS asks for appear on its OBS page, which follows the input
  // and closes when OBS first sends a picture. Closed earlier, the input waits under its share's own settings.
  const externalConnect = useSettingsAction(open, actionTarget?.id);
  const connectExternal = () => {
    if (actionTarget) void externalConnect.run(() => channel.startExternalScreen(roomId, actionTarget));
  };
  const cancelExternal = () => { if (actionTarget) void channel.cancelExternalScreen(roomId, actionTarget).catch(() => {}); };
  const externalLive = externalInput?.state === "live";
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
  if (target && !row && !sharing && !watching) return null;
  const hasSettings = !watching || !!sharing || pageWatch;
  const liveRow = row && switchSource;
  const actionTone = switchSource || target || secondaryStart ? undefined : "primary";
  const tonal = dockStart && secondaryStart ? "is-tonal" : "";
  const commitLabel = actionTarget?.kind === "add" ? "screen.startingShare" : "screen.switchingSource";
  const sourceButtonTitle = disabledReason ? t(disabledReason, { action: sourceTitle }) : sourceTitle;
  const sourcePickerButton = <Btn id={dockStart ? "c3-start-sharing" : undefined} icon={switchSource ? "switchSource" : "cast"} title={{ text: sourceButtonTitle }} cap={compact || liveRow ? undefined : { text: label }}
      className={split ? `is-split-main ${tonal}`.trim() : tonal} size="compact" tone={actionTone} quiet={!dockStart && compact}
      textTooltip={Boolean(compact || liveRow || disabledReason)}
      disabled={!canOpenSourcePicker} busy={sourcePending} expanded={directWatch ? undefined : open}
      hasPopup="dialog" controls={directWatch ? undefined : id} popoverTarget={directWatch ? undefined : id}
      onClick={directWatch ? openWatchSource : !target ? () => { openedFrom.current = null; chooser.current = { kind: "add", id: crypto.randomUUID() }; } : undefined} />;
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
  } else if (row && !switchSource && target) {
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
  // While OBS sends no picture, before it starts, after it stops or when its input fails, the share's settings control
  // names that state: the share stays in the room, and OBS resumes it with the same values.
  const externalRow = !!externalInput && (externalInputFailed || !externalLive);
  const externalLabel = externalInputFailed ? t("screen.obsFailed") : t("screen.obsWaiting");
  const settingsControl = hasSettings && (!row || switchSource || externalRow) && <span ref={settingsTrigger} className="c3-share-control">
    <Btn icon={externalRow ? externalInputFailed ? "alert" : "cast" : "sliders"}
      title={{ text: externalRow ? externalLabel : settingsButtonTitle }} cap={iconOnly && !externalRow ? undefined : { text: externalRow ? externalLabel : settingsLabel }}
      textTooltip={Boolean(iconOnly && !externalRow || (!panelHasActions && disabledReason))} size="compact" quiet
      disabled={!panelHasActions && settingsUnavailable} busy={!panelHasActions && qualityPending} hasPopup="dialog"
      popoverTarget={`${id}-settings`} controls={`${id}-settings`} expanded={settingsOpen} />
  </span>;
  const canAdjustComputerSound = selectedNative?.current && selectedNative.target.kind === "display" && sources.kind === "ready" && sources.systemAudio;
  const audioBitrate = sourceAudio?.bitrate ?? screenAudioBitrate(quality.maxAudioBitrate);
  // A running share's card and the next share's row in the source picker show the same settings.
  const sharingSettings = (shown: boolean, settingsId: string, stacked?: boolean) => <SharingSettings id={settingsId} open={shown} stacked={stacked}
        busy={qualityPending || microphonePending || encodingBusy} connection={directLimit}
        presets={shown ? <QualityPresets selected={matchingQualityProfileId(quality)} disabled={disabled || busy} busy={qualityPending}
          onSelect={preset => setQuality({ ...QUALITY_PROFILES[preset], maxAudioBitrate: quality.maxAudioBitrate })} /> : null}
        pictureSummary={shown ? <PictureSettingsSummary value={screenQuality?.applied ?? quality} /> : undefined}
        picture={shown ? <>{canChoosePreference && <PicturePreferenceControl value={quality.degradationPreference} disabled={disabled || busy || qualityPending}
          onChange={degradationPreference => setQuality({ ...quality, degradationPreference })} />}
          <ResolutionControl value={quality.resolution} limits={VIDEO_CAPTURE_LIMITS} disabled={disabled || busy}
          onChange={resolution => setQuality({ ...quality, resolution })} />
          <VideoRateControls value={quality} limits={VIDEO_CAPTURE_LIMITS} disabled={disabled || busy}
            onChange={next => setQuality({ ...quality, ...next })} />
          <VideoCodecControl value={codecMode} lockedReason={activeCodec?.editable ? undefined : encoderLocked}
            unavailableReason={t(sources.kind === "loading" ? "host.sourcePicker.loading"
              : selectedNative?.current ? "channel.error.captureCodecUnsupported" : "channel.error.videoCodecUnsupported")}
            formats={activeCodec?.formats ?? [...floorVideoCodecs("h264"), ...sendableBetterVideoCodecs(), ...(appConnected && sources.kind === "ready" ? sources.codecs : [])]}
            disabled={disabled || busy || !!captureRequest || encodingBusy}
            onChange={mode => sharing ? void shareSettings.run(() => channel.setScreenCodec(sharing.id, mode)) : channel.setVideoCodecMode(mode)} />
          {showExecution && <EncodingExecutionControl value={encodingExecution}
            lockedReason={sharing ? executionUnavailable ?? (channel.screenEncodingExecutionEditable(sharing.id) ? undefined : encoderLocked) : undefined}
            manualUnavailableReason={executionUnavailable} softwareAvailable={softwareAvailable}
            disabled={disabled || busy || !!captureRequest || encodingBusy}
            onChange={execution => sharing ? void shareSettings.run(() => channel.setScreenEncodingExecution(sharing.id, execution)) : channel.setEncodingExecution(execution)} />}</> : undefined}
        audio={shown && sharing && (actionTarget && canAdjustComputerSound || microphone && microphoneSettings || microphoneAction.error) ? <>
          {actionTarget && selectedNative && canAdjustComputerSound && sources.kind === "ready" &&
            <div className="lr-door-group lr-source-audio-settings">
              {computerCarrier ? <p role="status">{t("screen.computerSoundInUse", { title: computerCarrier })}</p> : <>
              <SwitchItem checked={systemAudioActive} label={t("host.sourcePicker.shareComputerSound")}
                disabled={disabled || busy || qualityPending || microphonePending || sharing.paused}
                onChange={audio => { void shareSettings.run(() => startNativeScreen(roomId, actionTarget, { ...selectedNative, audio })); }} />
              {!selectedNative.excludeAudio && sources.renderEndpoints !== undefined && <RenderEndpointSelect onRefresh={refresh} devices={sources.renderEndpoints} value={selectedNative.renderEndpointId}
                disabled={!selectedNative.audio || disabled || busy || qualityPending || microphonePending || sharing.paused}
                onChange={id => { void shareSettings.run(() => startNativeScreen(roomId, actionTarget, { ...selectedNative, audio: true, excludeAudio: undefined, renderEndpointId: id })); }} />}
              {!selectedNative.renderEndpointId && sources.processAudioExclusion && <LiveAudioExclusion initialSources={sources.sources} load={loadAudioApplications} value={selectedNative.excludeAudio}
                disabled={!selectedNative.audio || disabled || busy || qualityPending || microphonePending || sharing.paused}
                onChange={excludeAudio => { void shareSettings.run(() => startNativeScreen(roomId, actionTarget, { ...selectedNative, audio: true, excludeAudio, renderEndpointId: undefined })); }} />}
              </>}
            </div>}
          {sharing && microphone && microphoneSettings && <ShareMicrophoneSettings available={microphone.available}
            canDisable={microphone.canDisable}
            enabled={microphone.enabled} disabled={disabled || busy} busy={microphonePending} browser={microphone.browser}
            roomMicrophone={roomMicrophone} volume={microphoneSettings.volume} deviceId={microphoneSettings.deviceId}
            voiceProcessing={microphoneSettings.voiceProcessing} loadDevices={loadMicrophones}
            onEnabled={enabled => { void microphoneAction.run(() => channel.setSourceMicrophone(sharing.id, { enabled })); }}
            onVolume={volume => { void microphoneAction.run(() => channel.setSourceMicrophone(sharing.id, { volume })); }}
            onDevice={deviceId => { void microphoneAction.run(() => channel.setSourceMicrophone(sharing.id, { deviceId })); }}
            onVoiceProcessing={voiceProcessing => { void microphoneAction.run(() => channel.setSourceMicrophone(sharing.id, { voiceProcessing })); }} />}
          <ChannelSettingsError error={microphoneAction.error} />
        </> : undefined}
        audioQualitySummary={shown ? <span className="lr-sharing-picture-summary">{audioBitrate / 1000} kbps</span> : undefined}
        audioQuality={shown ? <AudioBitrateControl value={audioBitrate}
          disabled={disabled || busy || qualityPending}
          onChange={bitrate => {
            if (sharing) void shareSettings.run(() => channel.setSourceAudio(sharing.id, { bitrate }));
            else setQuality({ ...quality, maxAudioBitrate: bitrate });
          }} /> : undefined} />;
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
    <div ref={settingsPanelRef} id={`${id}-settings`} popover="auto" role="dialog" aria-label={settingsTitle} className="lr-anchored-card lr-anchored-dialog c3-quality-picker"
      onToggle={event => { if (event.target === event.currentTarget) setSettingsOpen(event.newState === "open"); }}>
      <header>
        <div className="lr-anchored-dialog-heading">
          <h3>{watching ? t("watch.forward.title") : settingsLabel}</h3>
          <ChannelAction icon="x" iconOnly quiet textTooltip label={t("common.close")}
            onClick={() => settingsPanel.current?.hidePopover()} />
        </div>
        <ChannelSettingsError error={shareSettings.error} />
      </header>
      <div className="lr-anchored-dialog-body">
      {hasPublicationActions && <div ref={panelActions} className="c3-share-publication-actions" role="group" aria-label={t("host.shareControls")} />}
      <div className="c3-share-settings-content" inert={!!hasPublicationActions && settingsUnavailable}>
      {watching ? settingsOpen && <WatchForwardSettings channel={channel} activityId={watching.id} disabled={disabled} /> : <>
      {sharing && <div className="c3-quality-description">{t("screen.shareSettingsHelp", { room: roomName ?? t("screen.currentRoom") })}</div>}
      {settingsOpen && sharing?.kind === "screen" && <ShareTitleEditor key={sharing.id} sharing={sharing} channel={channel} disabled={disabled || busy} />}
      {externalInput ? <div className="c3-settings-panels">
        <ObsConnection input={externalInput} busy={externalBusy} onCancel={sharing ? undefined : cancelExternal} />
        {directLimit && <details className="lr-sharing-connection"><DisclosureSummary>{t("host.settings.connection")}</DisclosureSummary>{directLimit}</details>}
      </div>
        : sharingSettings(settingsOpen, `${id}-quality`)}</>}
      </div>
      </div>
    </div>
    <div ref={panelRef} id={id} popover="auto" className="lr-anchored-card c3-share-picker"
      onBeforeToggle={event => {
        // The browser can combine a close and reopen into a single open toggle.
        if (event.target === event.currentTarget && event.newState === "closed") setOpen(false);
      }}
      onToggle={event => { if (event.target === event.currentTarget && event.newState === "open") setOpen(true); }}>
      {open && actionTarget && <CaptureSourcePicker roomName={roomName} title={sourceTitle} switching={switchSource} nativeSources={pickerSources} systemPicker={channel.captureSystemPicker} browserSupported={browserSupported} cameraSupported={cameraSupported}
        settings={switchSource ? undefined : sharingSettings(true, `${id}-next`, true)}
        settingsSummary={<QualitySummary value={quality} />}
        loadCameras={channel.cameraPreviews} initialCamera={currentCamera}
        initialTab="window" selectionDisabled={disabled || busy || qualityPending || microphonePending}
        initialAudio={pickerOptions.audio} initialRenderEndpointId={selectedNative?.renderEndpointId} initialExcludeAudio={selectedNative?.excludeAudio}
        initialShowCaptureBorder={pickerOptions.showCaptureBorder} initialShowCursor={pickerOptions.showCursor}
        onOptions={channel.setCaptureOptions}
        soundCarrier={soundCarrier}
        onBrowser={() => start(() => startScreen(roomId, actionTarget))}
        onWatch={openWatchSource}
        onCamera={deviceId => start(() => startScreen(roomId, actionTarget, "camera", deviceId), undefined, t("host.device.camera"))}
        external={channel.externalScreenInputAvailable ? {
          // Once connected, where OBS stands follows the step that starts it, waiting as every Piik wait does, with what
          // happens when the picture arrives; a failure there says why. The foot keeps what this source is.
          steps: <>{externalConnect.error && <ChannelSettingsError error={externalConnect.error} fallback="channel.error.externalInputFailed" />}
            <ObsSteps key={externalInput?.publicationId} input={externalInput} onLive={closePicker} status={externalInput && <div className="c3-obs-well">
              {externalInputFailed || externalLive ? <ObsState input={externalInput} />
                : <><LoadingStatus compact label={obsStateLabel(externalInput)} /><small>{t("screen.obsAutoClose")}</small></>}
            </div>} /></>,
          status: t("host.sourcePicker.externalHint"),
          action: externalInput ? !externalLive && <ChannelAction icon="stop" danger quiet label={t("screen.obsCancel")} busy={externalBusy} onClick={cancelExternal} />
            : <Btn icon="cast" size="compact" tone="primary" title="host.sourcePicker.externalAction" cap="host.sourcePicker.externalAction"
              busy={sourcePending} disabled={disabled || busy || qualityPending || microphonePending} onClick={connectExternal} />,
        } : undefined}
        onNative={selection => start(() => startNativeScreen(roomId, actionTarget, selection), undefined, selection.target.title)}
        onPreview={channel.nativePreview} onRefresh={refresh} onCancel={closePicker} />}
    </div>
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

export function ChannelShareListDisclosure({ rowCount, publishedCount, failures = [], compact, confirmation, children }: {
  rowCount: number; publishedCount: number;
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
  const label = [
    t("host.shareControls"),
    publishedCount ? t("screen.shares", { count: String(publishedCount) }) : undefined,
    !publishedCount && rowCount > failures.length ? t("screen.preparingShare") : undefined,
    ...new Set(failures.map(failure => failure.label ?? t("host.shareStartFailed"))),
  ].filter(Boolean).join(" · ");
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
      <Btn size="compact" className="is-tonal" icon={failed ? "alert" : "cast"} cap={publishedCount ? { text: String(publishedCount) } : undefined} title={{ text: label }} textTooltip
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

function WatchForwardSettings({ channel, activityId, disabled }: { channel: ChannelController; activityId: string; disabled: boolean }) {
  const { t } = useCopy();
  const [sources, setSources] = useState<WatchMediaSources | null>(null);
  const discovery = useRef<AbortController | null>(null);
  useEffect(() => () => discovery.current?.abort(), [activityId]);
  const cancel = () => { discovery.current?.abort(); discovery.current = null; setSources(null); };
  const { error, run } = useSettingsAction();
  const activity = channel.state?.watchActivities.find(value => value.id === activityId);
  const busy = channel.pending.has(`watch-source:${activityId}`);
  const player = channel.watchPlayers.get(activityId);
  const retained = player?.media.retainedByteSource;
  const forwarding = activity?.byteSource || player?.forwarding.desired;
  const failure = error ?? sources?.error;
  const forward = (choice: AppPageMediaSelection) => {
    discovery.current?.abort();
    const controller = discovery.current = new AbortController();
    void run(() => channel.setWatchByteSource(activityId, choice, controller.signal));
  };
  const hasMpdTracks = !!sources?.mpd.find(choice => choice.catalog)?.catalog?.tracks.length;
  const hasChooserHelp = !!(sources?.choices.length || sources?.indexed.length || hasMpdTracks);
  // One way to forward with its commit on screen is the step's one picker: Cancel joins that commit.
  const lone = !!sources && [sources.choices, sources.indexed, sources.mpd].filter(way => way.length).length === 1
    && (sources.indexed.length > 0 || hasMpdTracks);
  const cancelAction = <Btn icon="x" quiet title="common.cancel" cap="common.cancel" disabled={busy} onClick={cancel} />;
  return <div className="c3-watch-forward-settings c3-external-input">
    {/* The chooser's own lines say what confirming uses. */}
    {(forwarding || retained || !hasChooserHelp) && <p>{t("watch.forward.upload")}</p>}
    {forwarding ? <><p role="status">{t(activity?.byteSource ? "watch.forward.active" : "watch.forward.recovering")}</p>
      <Btn icon="stop" title="watch.forward.stop" cap="watch.forward.stop" disabled={disabled || busy} busy={busy}
        onClick={() => { void run(() => channel.setWatchByteSource(activityId, null), cancel); }} /></>
      : retained ? <Btn icon="share" title="watch.forward.resume" cap="watch.forward.resume" disabled={disabled || busy} busy={busy}
        onClick={() => forward(retained.resourceId)} />
      : sources === null ? <>
        {busy ? <LoadingStatus label="watch.forward.findingSources" compact />
          : <Btn icon="share" title="watch.forward.prepare" cap="watch.forward.prepare" disabled={disabled}
            onClick={() => { discovery.current?.abort(); const controller = discovery.current = new AbortController();
              const publish = (value: WatchMediaSources) => { if (!controller.signal.aborted) setSources(value); };
              void run(() => channel.watchMediaChoices(activityId, controller.signal, publish), publish); }} />}
        {busy && <Btn icon="x" quiet title="common.cancel" cap="common.cancel" onClick={cancel} />}
      </> : <>
        {sources.choices.length > 0 && <><p>{t("watch.forward.choose")}</p><div className="lr-source-picker-list" data-text-list>
          {sources.choices.map(choice => {
            const source = new URL(choice.displayURL), name = choice.name || source.host;
            return <CaptureSourceCard key={choice.id} title={name} description={source.host + source.pathname}
              action={t("watch.forward.enableNamed", { name })} icon="play"
              disabled={disabled || busy} onSelect={() => forward(choice.id)} />;
          })}
        </div></>}
        {/* Indexed tracks and an inspected manifest are alternatives: each commit is filled only while it is the one way to forward. */}
        <WatchIndexedTrackPicker choices={sources.indexed} primary={!sources.mpd.some(choice => choice.catalog)} onRetry={sources.retryIndexed} disabled={disabled} busy={busy}
          cancel={lone ? cancelAction : undefined}
          onConfirm={(videoId, audioId) => {
            const video = sources.indexed.find(value => value.candidate.id === videoId)?.inspection;
            const audio = audioId ? sources.indexed.find(value => value.candidate.id === audioId)?.inspection : undefined;
            if (video) forward(indexedMediaSelection(video, audio));
          }} />
        {sources.mpd.length > 0 && <WatchMpdSourcePicker choices={sources.mpd} primary={!sources.indexed.length} disabled={disabled} busy={busy} onConfirm={forward}
          cancel={lone ? cancelAction : undefined}
          onInspect={(choiceId, signal) => run(async () => {
            const catalog = await channel.inspectWatchMpdSource(activity!.roomId, activityId, choiceId, signal);
            if (!signal.aborted) setSources(previous => previous && {
              ...previous,
              mpd: previous.mpd.map(({ catalog: _catalog, error: _error, ...rest }) =>
                rest.candidate.id === choiceId ? { ...rest, catalog } : rest),
            });
          })} />}
        {!sources.choices.length && !sources.indexed.length && !sources.mpd.length && <p role="status">{t("watch.forward.none")}</p>}
        {!lone && cancelAction}
      </>}
    <ChannelSettingsError error={failure ?? null} />
  </div>;
}

/** The room page shows one source dialog, opened here or from a published App webpage. */
export function useWatchSourceDialog(cancelSelection: ChannelController["cancelScreenSelection"], selectRoom: (id: string) => void) {
  const [watchSource, setWatchSource] = useState<{ roomId: string; target: SourceTarget; onOtherSources?(): void; restoreFocus?(): void } | null>(null);
  const openWatchSource = (roomId: string, target: SourceTarget, onOtherSources?: () => void, restoreFocus?: () => void) => {
    if (watchSource && sourceActionKey(watchSource.roomId, watchSource.target) !== sourceActionKey(roomId, target))
      void cancelSelection(watchSource.roomId, watchSource.target).catch(() => {});
    setWatchSource({ roomId, target, onOtherSources, restoreFocus });
  };
  const requested = useEffectEvent((event: Event) => {
    const { roomId, activityId } = (event as CustomEvent<{ roomId: string; activityId: string }>).detail;
    selectRoom(roomId);
    openWatchSource(roomId, { kind: "watch", id: activityId });
  });
  useEffect(() => {
    window.addEventListener("piik-watch-source-picker", requested);
    return () => window.removeEventListener("piik-watch-source-picker", requested);
  }, []);
  return { watchSource, setWatchSource, openWatchSource };
}

export function WatchSourceDialog({ channel, roomId, target, initialURL = "", operationOwner, onOtherSources, onAddInterrupted, onClose }: {
  channel: ChannelController; roomId: string; target: SourceTarget | string; initialURL?: string;
  operationOwner?: object;
  onOtherSources?(): void; onAddInterrupted?(error: WatchAddInterrupted): void; onClose(): void;
}) {
  const { t, lang } = useCopy();
  const [url, setURL] = useState(initialURL), addressForm = useId();
  const { error, run: runSettings, clearError } = useSettingsAction(true, operationOwner);
  const activityId = typeof target === "string" ? target : undefined;
  const sourceTarget = typeof target === "string" ? undefined : target;
  const run: SettingsAction = (operation, onSuccess) => runSettings(async signal => {
    try { return await operation(signal); }
    catch (error) {
      if (!signal.aborted && error instanceof WatchAddInterrupted) onAddInterrupted?.(error);
      throw error;
    }
  }, onSuccess);
  const replacing = !!sourceTarget && sourceTarget.kind !== "add";
  const currentWatch = sourceTarget?.kind === "watch" ? channel.state?.watchActivities.find(activity =>
    activity.id === sourceTarget.id && activity.roomId === roomId && activity.sessionId === channel.sessionId) : undefined;
  const currentName = currentWatch && shareTitles(channel.state, t).get(shareTitleKey("watch", currentWatch.id))?.text;
  const currentPageAvailable = currentWatch?.source.kind === "website" &&
    (currentWatch.source.url || channel.watchPlayers.get(currentWatch.id)?.media.page);
  const page = channel.watchPage(roomId, target);
  const confirmLabel = activityId ? "watch.start" : replacing ? "watch.switchVideo" : "watch.startVideo";
  const windowAction = useSettingsAction(!!page, page?.pageId);
  const preview = sourceTarget ? channel.watchPreview(roomId, sourceTarget) : undefined;
  const closeAfterPublish = () => { if (sourceTarget && !channel.watchPreview(roomId, sourceTarget) && !channel.watchPage(roomId, sourceTarget)?.watchSources) onClose(); };
  const portableEmbed = canMoveWatchEmbed() && !!watchEmbed(url.trim());
  const mediaURL = absoluteURL(url.trim());
  const validURL = mediaURL !== null && sharableWatchURL(mediaURL.href);
  const directFile = validURL && directWatchFormat(mediaURL) !== undefined;
  const addressAction = channel.pagePlayer && validURL && !portableEmbed && !directFile ? "watch.openPage" : confirmLabel;
  const appPageAvailable = channel.appConnected && channel.pagePlayer;
  const pageSources = !activityId ? page?.watchSources : undefined;
  const sourceCandidate = page?.candidates.find(candidate => candidate.id === pageSources?.candidateId);
  /** What the page offers, with a manifest's tracks named by the person instead of taken by default. */
  type SourceChoice = Exclude<WatchOffer, { kind: "mpd" }>
    | { kind: "mpd"; selection: Parameters<ChannelController["selectWatchMpdSource"]>[2] };
  const [sourceDraft, setSourceDraft] = useState<{ pageId: string; candidateId: string; choice: SourceChoice }>();
  const videos = page?.candidates ?? [];
  const videoName = (video: typeof videos[number], index: number) => video.title || t("watch.videoNumber", { number: String(index + 1) });
  const describeChoice = (choice: SourceChoice) => {
    switch (choice.kind) {
      case "current":
        if (pageSources?.currentURL === choice.url)
          return { name: sourceCandidate?.title || t("watch.video"), capability: t("watch.forward.direct") };
        return;
      case "direct":
      case "forward": {
        const entry = pageSources?.choices.find(entry => entry.id === choice.id);
        if (entry) return { name: entry.name || new URL(entry.displayURL).hostname,
          capability: t(choice.kind === "direct" ? "watch.forward.direct" : directForwardMediaURL(entry) ? "watch.forward.originFallback" : "watch.forward.upload") };
        return;
      }
      case "website":
        if (sourceCandidate?.pageURL) return { name: sourceCandidate.title || t("watch.video"), capability: t("watch.browserSource.skip") };
        return;
      case "indexed": {
        const video = pageSources?.indexed.find(entry => entry.candidate.id === choice.videoId && entry.inspection?.metadata.kind === "video");
        if (video && (!choice.audioId || pageSources?.indexed.some(entry => entry.candidate.id === choice.audioId && entry.inspection?.metadata.kind === "audio"))) {
          return { name: video.candidate.name || t("watch.video"), capability: t("watch.forward.upload") };
        }
        return;
      }
      case "mpd": {
        const { sourceId, videoId, audioId } = choice.selection;
        const entry = pageSources?.mpd.find(entry => entry.catalog?.sourceId === sourceId);
        const tracks = entry?.catalog?.tracks;
        if (tracks?.some(track => track.id === videoId && track.kind === "video")
          && (!audioId || tracks.some(track => track.id === audioId && track.kind === "audio"))) {
          return { name: entry?.candidate.name || t("watch.video"), capability: t("watch.forward.upload") };
        }
        return;
      }
    }
  };
  const sourceOptions = (pageSources?.choices ?? []).map(entry => {
    const direct = { kind: "direct", id: entry.id } as const;
    const forward = { kind: "forward", id: entry.id } as const;
    return directForwardMediaURL(entry) ? { preferred: forward, alternate: direct } : { preferred: direct, alternate: forward };
  });
  const website = { kind: "website" } as const;
  const current = pageSources?.currentURL ? { kind: "current", url: pageSources.currentURL } as const : undefined;
  const staged = sourceDraft && sourceDraft.pageId === page?.pageId && sourceDraft.candidateId === pageSources?.candidateId
    ? sourceDraft.choice : undefined;
  const hasTrackChoices = !!(pageSources?.indexed.length || pageSources?.mpd.length);
  const suggestedTracks = pageSources && !sourceOptions.length && !pageSources.mpd.length
    ? defaultIndexedTracks(pageSources.indexed, sourceCandidate?.duration) : undefined;
  const choice = staged ?? current ?? (suggestedTracks ? { kind: "indexed", ...suggestedTracks } as const
    : !hasTrackChoices && sourceOptions.length === 1 ? sourceOptions[0].preferred : undefined);
  const source = choice && describeChoice(choice);
  const selectedOption = choice?.kind === "direct" || choice?.kind === "forward"
    ? sourceOptions.find(option => option.preferred.id === choice.id) : undefined;
  const sourceTitle = sourceCandidate?.title || t("watch.video");
  const stageSource = (choice: SourceChoice) => {
    if (!page || !pageSources) return;
    clearError();
    setSourceDraft({ pageId: page.pageId, candidateId: pageSources.candidateId, choice });
  };
  const commitSource = (choice: SourceChoice) => {
    if (!sourceTarget) return Promise.resolve();
    return choice.kind === "mpd" ? channel.selectWatchMpdSource(roomId, sourceTarget, choice.selection)
      : channel.selectWatchSource(roomId, sourceTarget, choice);
  };
  const pageSourcesHeading = useRef<HTMLHeadingElement>(null);
  const pageInstruction = useRef<HTMLParagraphElement>(null);
  const addressInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (pageSources) pageSourcesHeading.current?.focus();
    else if (page) pageInstruction.current?.focus();
    else addressInput.current?.focus({ preventScroll: true });
  }, [!!page, pageSources?.candidateId, !!preview]);
  const committing = !!sourceTarget && channel.sourceSelectionCommitting(roomId, sourceTarget);
  const busy = committing || channel.pending.has(sourceTarget ? sourceActionKey(roomId, sourceTarget) : `watch-video:${activityId}`);
  const prepareExistingWatch = () => { void run(() => channel.prepareWatchPage(roomId, target, initialURL)); };
  useEffect(() => {
    if (activityId) prepareExistingWatch();
    else if (currentWatch && appPageAvailable && currentPageAvailable && !page && !preview)
      void run(() => channel.chooseCurrentWatchPage(roomId, currentWatch.id));
    // Open the existing page once for this share; choosing another address stays on the address form.
  }, [roomId, activityId, currentWatch?.id]);
  const prepareVideo = (id: string) => {
    setSourceDraft(undefined);
    return run(() => channel.selectWatchPage(roomId, target, id, "choose-source"));
  };
  // An element-bound source opens its private preview. Other resources stay in this picker.
  const chooseVideo = (id: string) => {
    setSourceDraft(undefined);
    if (sourceTarget) void run(() => channel.startPageWatch(roomId, sourceTarget, id), closeAfterPublish);
    else void run(() => channel.selectWatchPage(roomId, target, id), committed => { if (committed) onClose(); });
  };
  const otherVideos = pageSources && videos.length > 1 && <section className="c3-external-input">
    <h3>{t("watch.chooseAnotherVideo")}</h3>
    <div className="lr-source-picker-list c3-watch-source-list" data-text-list>
      {videos.filter(video => video.id !== sourceCandidate?.id).map(video => {
        const index = videos.indexOf(video);
        return <CaptureSourceCard key={video.id} title={videoName(video, index)}
          action={t("watch.selectVideoNamed", { name: video.title || String(index + 1) })}
          icon="play" disabled={busy} onSelect={() => chooseVideo(video.id)} />;
      })}
    </div>
  </section>;
  const changeAddress = sourceTarget && <Btn icon="arrowLeft" quiet size="compact" title="watch.changeAddress" cap="watch.changeAddress" disabled={busy}
    onClick={() => { void run(async () => {
      setURL(page?.url || url);
      await channel.cancelScreenSelection(roomId, sourceTarget);
    }); }} />;
  const failure = channelErrorCopy(error ?? pageSources?.error);
  const close = () => {
    if (sourceTarget && channel.sourceSelectionCommitting(roomId, sourceTarget)) return;
    if (activityId) channel.cancelWatchPage(activityId);
    else if (sourceTarget && (busy || page || preview)) void channel.cancelScreenSelection(roomId, sourceTarget).catch(() => {});
    onClose();
  };
  return <ChannelSettingsDialog compact className="c3-watch-source-dialog" title={t(replacing ? "watch.switchVideo" : "watch.start")} caption={currentName ? t("watch.currentlySharing", { name: currentName }) : channel.state?.channel.rooms.find(room => room.id === roomId && can(room, "read"))?.name} error={failure} onClose={close} closeDisabled={committing}>
    {committing && <p className="c3-share-commit-status" role="status">{joinCompleteSentences(lang, [t(replacing ? "screen.switchingSource" : "screen.startingShare"), t("screen.commitSubmitted")])}</p>}
    {sourceTarget && preview?.presentation?.kind === "embed" ? <WatchEmbedPreview media={preview} busy={busy}
      confirmLabel={confirmLabel} onConfirm={() => { void run(() => channel.confirmWatchPreview(roomId, sourceTarget, preview), onClose); }} onCancel={close}
      onOriginalPage={appPageAvailable ? () => { void run(async () => {
        await channel.discardWatchPreview(roomId, sourceTarget, preview);
        await channel.cancelScreenSelection(roomId, sourceTarget); await channel.prepareWatchPage(roomId, sourceTarget, url.trim());
    }); } : undefined} /> : sourceTarget && preview ? <PrivateWatchPreview media={preview} busy={busy} confirmLabel={confirmLabel}
      sourceName={(staged && source?.name) || sourceCandidate?.title}
      otherVideos={otherVideos && <details key={sourceCandidate?.id} className="c3-settings-details">
        <DisclosureSummary>{t("watch.chooseOnCurrentPage")}</DisclosureSummary>{otherVideos}
      </details>}
      onConfirm={() => { void run(() => channel.confirmWatchPreview(roomId, sourceTarget, preview), onClose); }}
      discardLabel={!page ? "watch.changeAddress" : pageSources ? "watch.browserSource.title" : "watch.chooseAnotherVideo"}
      onDiscard={() => { void run(() => page ? channel.discardWatchPreview(roomId, sourceTarget, preview) : channel.cancelScreenSelection(roomId, sourceTarget)); }}>
      {page?.sharesVideoLink && <p>{t("watch.forward.addressShared")}</p>}</PrivateWatchPreview>
      : page ? <div className="c3-settings-panels c3-external-input">
      <p className="lr-source-option-copy"><small>{t("watch.url")}</small><span>{page.url}</span></p>
      <Btn icon="window" quiet size="compact" title="watch.openedPage" cap="watch.openedPage" onClick={() => { void windowAction.run(() => channel.focusWatchPage(roomId, target)); }} />
      <ChannelSettingsError error={windowAction.error} />
      {pageSources ? <>
        <h3 ref={pageSourcesHeading} tabIndex={-1}>{sourceTitle}</h3>
        {source ? <p className="lr-source-option-copy">{source.name !== sourceTitle && <strong>{source.name}</strong>}<small>{source.capability}</small></p>
          : <p role="status">{t(sourceOptions.length || sourceCandidate?.pageURL || hasTrackChoices ? "watch.browserSource.title" : "watch.waitForVideo")}</p>}
        {(current || sourceOptions.length > 0) && <div className="lr-source-picker-list c3-watch-source-list" data-text-list>
          {current && <CaptureSourceCard title={t("watch.forward.direct")} action={t("watch.forward.direct")} icon="play"
            selected={choice?.kind === "current"} disabled={busy} onSelect={() => stageSource(current)} />}
          {sourceOptions.map(option => {
            const detail = describeChoice(option.preferred);
            if (!detail) return null;
            return <CaptureSourceCard key={option.preferred.id} title={detail.name}
              action={detail.name} icon="play" selected={selectedOption === option}
              disabled={busy} onSelect={() => stageSource(option.preferred)} />;
          })}
        </div>}
        {selectedOption && <details className="c3-settings-details">
          <DisclosureSummary>{t("watch.playbackMethod")}</DisclosureSummary>
          <select className="lr-select" aria-label={t("watch.playbackMethod")} value={choice?.kind} disabled={busy}
            onChange={event => stageSource(event.target.value === selectedOption.preferred.kind ? selectedOption.preferred : selectedOption.alternate)}>
            {[selectedOption.preferred, selectedOption.alternate].map(option =>
              <option key={option.kind} value={option.kind}>{describeChoice(option)?.capability}</option>)}
          </select>
        </details>}
        {sourceCandidate?.pageURL && <CaptureSourceCard title={t("watch.browserSource.skip")} description={t("watch.browserSource.originalHelp")}
          action={t("watch.browserSource.skip")} icon="globe" selected={choice?.kind === "website"}
          disabled={busy} onSelect={() => stageSource(website)} />}
        {hasTrackChoices && <details className="c3-settings-details" open={source ? undefined : true}>
          <DisclosureSummary>{t("watch.forward.trackOptions")}</DisclosureSummary>
          <WatchIndexedTrackPicker choices={pageSources.indexed} onRetry={pageSources.retryIndexed} busy={busy} mainPlayback confirmLabel="watch.useTracks"
            onConfirm={(videoId, audioId) => stageSource({ kind: "indexed", videoId, audioId })} />
          {pageSources.mpd.length > 0 && <WatchMpdSourcePicker choices={pageSources.mpd} busy={busy} mainPlayback confirmLabel="watch.useTracks"
            onInspect={(choiceId, signal) => run(() => channel.inspectWatchMpdSource(roomId, target, choiceId, signal))}
            onConfirm={selection => stageSource({ kind: "mpd", selection })} />}
        </details>}
        {otherVideos}
      </> : <>
        <p ref={pageInstruction} tabIndex={-1}>{t(busy ? "watch.preparingVideo" : videos.length ? "watch.chooseVideo" : "watch.waitForVideo")}</p>
        {videos.length > 0 && <div className="lr-source-picker-list c3-watch-source-list" data-text-list>
          {videos.map((video, index) => <CaptureSourceCard key={video.id} title={videoName(video, index)}
            description={video.duration ? formatMediaTime(video.duration) : undefined}
            action={t("watch.selectVideoNamed", { name: video.title || String(index + 1) })}
            icon="play" disabled={busy} onSelect={() => chooseVideo(video.id)} />)}
        </div>}
        {!activityId && videos.length > 0 && <details className="c3-settings-details">
          <DisclosureSummary>{t("watch.manual")}</DisclosureSummary>
          <p>{t("watch.manualHelp")}</p>
          <div className="lr-source-picker-list c3-watch-source-list" data-text-list>
            {videos.map((video, index) => <CaptureSourceCard key={video.id} title={videoName(video, index)}
              action={t("watch.manualNamed", { name: video.title || String(index + 1) })}
              icon="sliders" disabled={busy} onSelect={() => { void prepareVideo(video.id); }} />)}
          </div>
        </details>}
      </>}
      <ChannelSettingsActions lead={changeAddress}>
        <Btn icon="x" quiet size="compact" title="common.cancel" cap="common.cancel" disabled={committing} onClick={close} />
        {pageSources && <Btn icon="play" tone="primary" size="compact" title={choice?.kind === "website" ? confirmLabel : "screen.localPreview"}
          cap={choice?.kind === "website" ? confirmLabel : "screen.localPreview"} busy={busy} disabled={busy || !source}
          onClick={() => { if (choice && source) { stageSource(choice); void run(() => commitSource(choice), closeAfterPublish); } }} />}
      </ChannelSettingsActions>
    </div> : activityId ? <div className="c3-settings-panels c3-external-input"><p role="status">{busy ? t("watch.openingPage") : t("watch.pageUnavailable")}</p>
      <ChannelSettingsActions>
        <Btn icon="x" quiet title="common.cancel" cap="common.cancel" onClick={close} />
        <Btn icon="refresh" tone="primary" title="common.retry" cap="common.retry" busy={busy} disabled={busy} onClick={prepareExistingWatch} />
      </ChannelSettingsActions></div> : <form id={addressForm} className="c3-settings-panels c3-external-input" onSubmit={event => {
      event.preventDefault();
      // One address and one press: which kind of address it is, and how it reaches people, is the session's to find out.
      if (sourceTarget) void run(() => channel.watchTogether(roomId, sourceTarget, url.trim()), outcome => { if (outcome === "started") onClose(); });
    }} onKeyDownCapture={protectFormComposition}>
      <p>{t("watch.urlHelp")}</p>
      {appPageAvailable && currentPageAvailable && <Btn icon="window" quiet size="compact" title="watch.chooseOnCurrentPage"
        cap="watch.chooseOnCurrentPage" disabled={busy} onClick={() => {
          void run(() => channel.chooseCurrentWatchPage(roomId, currentWatch.id));
        }} />}
      <label className="c3-external-input-field">{t("watch.url")}<span className="lr-input">
        <input ref={addressInput} type="url" required maxLength={MAX_WATCH_URL_BYTES} value={url} placeholder="https://example.com/video.mp4" disabled={busy}
          onChange={event => setURL(event.target.value)} autoComplete="off" />
      </span></label>
      {!channel.pagePlayer && !portableEmbed && !directFile && <p>{t(channel.appConnected ? "watch.pageUnsupported" : "watch.connectApp")}</p>}
      <ChannelSettingsActions>
        {onOtherSources && <Btn icon="cast" quiet title="watch.otherSources" cap="watch.otherSources" disabled={busy} onClick={() => {
          close();
          onOtherSources();
        }} />}
        <Btn icon="x" quiet title="common.cancel" cap="common.cancel" disabled={committing} onClick={close} />
        <Btn type="submit" form={addressForm} icon="play" tone="primary" title={addressAction} cap={addressAction} busy={busy} disabled={busy || !validURL} />
      </ChannelSettingsActions>
    </form>}
  </ChannelSettingsDialog>;
}
