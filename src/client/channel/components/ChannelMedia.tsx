import { WaitingGame } from "./WaitingGame";
import { udpPreparationCopy } from "../presentation";
import { playbackOutput } from "../../media/playback-output";
import { PlaybackDeviceSelect } from "./PlaybackDeviceSelect";
import { useWatchPageSlot } from "./use-watch-page-slot";
import { useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode, type RefObject } from "react";
import { Btn, RangeSlider } from "../../components/living/primitives";
import { BrandMark } from "../../components/living/BrandMark";
import { Comic, type ComicKind } from "../../components/living/Comic";
import { PlaybackControlsReveal } from "../../components/living/PlaybackControlsReveal";
import { PlaybackPictureButton, PlaybackWindowControls } from "../../components/living/PlaybackWindowControls";
import { AudioVolumeControl } from "../../components/living/AudioVolumeControl";
import { PlaybackSettings, PlaybackSettingsHeading } from "../../components/living/PlaybackSettings";
import { RoomChatOverlay, RoomChatOverlaySettings, RoomChatToggle } from "../../components/living/RoomChatOverlay";
import type { RoomInteractionSession } from "../../lib/room-interactions";
import { debugEvent, debugSample, registerDebugCollector } from "../../lib/debug";
import { useAnchoredPopover } from "../../components/living/use-anchored-popover";
import { useVideoRotation } from "../../components/living/use-video-rotation";
import { PlaybackControlsAttention, usePlaybackControlsVisibility } from "../../components/living/use-playback-controls-visibility";
import { useHostPreviewPlayback } from "../../components/living/use-host-preview-playback";
import { usePictureInPicture } from "../../components/living/use-picture-in-picture";
import { bindPlaybackGestures } from "../../components/living/playback-gestures";
import { toggleVideoFullscreen, videoFullscreenState } from "../../components/living/video-fullscreen";
import { ViewerAudio, type ViewerAudioSnapshot, type VoicePlaybackContext } from "../../media/viewer-audio";
import { observeDebugPlayback } from "../../lib/debug-webrtc";
import { observeCompositedVideoFrame, supportsVideoFrameCallbacks } from "../../media/video-frame-proof";
import { elementPlaybackError, playbackErrorFields, playbackFailure, type ScreenPlaybackError } from "../../media/viewer-playback";
import { readRoomPreferences, saveRoomPreferences } from "../../lib/room-preferences";
import type { VideoFit, VideoRotation, VideoSize } from "../../media/video-geometry";
import type { ChannelActions, ChannelScreenInput, ReceiveStage } from "../types";
import type { StagePeer } from "../presentation";
import { watchSeekPosition, watchVolumeLocked } from "../watch-media";
import { useCopy } from "../../ui/copy";
import { useLongWait } from "../../ui/long-wait";
import { Glyph } from "../../ui/icons";
import { RemoteControl } from "../../components/living/RemoteControl";
import type { InputTransport } from "../../remote-control/input-route";
import "./channel-media.css";
import type { WatchPlayer } from "../watch-playback";
import type { WatchPlayback } from "../protocol";
import { channelErrorCopy, channelErrorPresentation } from "../../ui/error-presentation";
import { diagnosisGuide, diagnosisGuideLabel } from "../../ui/diagnosis";
import { ChannelDiagnosisHelp } from "../../components/ChannelDiagnosisHelp";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import type { VoiceRendering } from "../use-voice-playback";
import { formatMediaTime } from "../../media/media-time";
import { mediaLanguageLabel } from "../../media/media-language";

export interface WatchReceiving {
  peerAvailable: boolean; peerUnavailable?: "watch_media_unsupported" | "watch_peer_requires_secure_context"; mode: "direct" | "peer"; browserSource: boolean;
  failed?: boolean;
  /** This endpoint moved to the sharer's bytes by itself after the site did not play. */
  fellBack?: boolean;
  /** The current receiving plan has no upstream yet. */
  connecting?: boolean;
  pending?: boolean; disabled?: boolean; onPeer(): void; onDirect(): void;
}

export function WatchPeerAction({ receiving }: { receiving: WatchReceiving }) {
  const { t } = useCopy();
  if (!receiving.peerAvailable && receiving.mode !== "peer" || receiving.mode === "peer" && !receiving.failed) return null;
  const retry = receiving.mode === "peer";
  const label = retry ? "common.retry" : "watch.forward.peer";
  return !receiving.peerUnavailable ? <Btn icon={retry ? "refresh" : "share"} title={label} cap={label} size="compact"
    disabled={!receiving.peerAvailable || receiving.disabled || receiving.pending} busy={receiving.pending} onClick={receiving.onPeer} />
    : <small>{channelErrorPresentation(receiving.peerUnavailable, t).message}</small>;
}

function WatchPlaybackSettings({ receiving, originalPage, playback, children, audio, audioAvailable, timelineControls }: {
  receiving?: WatchReceiving; originalPage: boolean; children?: ReactNode;
  timelineControls?: RefObject<HTMLDivElement | null>;
  audio?: ComponentProps<typeof AudioVolumeControl>; audioAvailable: boolean;
  playback?: { rate: number; rates: readonly number[]; disabled: boolean; onRate(rate: number): void };
}) {
  const { t } = useCopy();
  const directSelected = receiving?.mode === "direct" && !originalPage;
  const id = useId(), trigger = useRef<HTMLSpanElement>(null), panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const panelRef = useAnchoredPopover(timelineControls ?? trigger, panel, { side: "above", align: "end" });
  return <span ref={trigger} className="c3-watch-settings"><Btn icon="sliders" quiet title="playback.more" textTooltip popoverTarget={id} controls={id} expanded={open} />
    <div ref={panelRef} id={id} popover="auto" role="dialog" className="lr-floating-surface lr-playback-menu c3-watch-receiving" aria-label={t("playback.more")}
      onToggle={event => { if (event.target === event.currentTarget) setOpen(event.newState === "open"); }}>
      <PlaybackSettingsHeading onClose={() => panel.current?.hidePopover()} />
      {audio && <div className="c3-watch-volume lr-audio-settings"><AudioVolumeControl {...audio} /></div>}
      {playback ? <label className="c3-watch-rate"><span>{t("watch.rate")}</span>
        <select className="lr-select" aria-label={t("watch.rate")} value={playback.rate} disabled={playback.disabled}
          onChange={event => playback.onRate(Number(event.target.value))}>
          {playback.rates.map(rate => <option key={rate} value={rate}>{rate}×</option>)}
        </select></label> : audioAvailable && <p>{t("watch.following")}</p>}
      {!audioAvailable && <p>{t("playback.noAudio")}</p>}
      {receiving && <><b>{t("watch.forward.viewing")}</b>
      <p role={receiving.fellBack ? "status" : undefined}>{t(receiving.fellBack ? "watch.forward.fallback" : "watch.forward.receiveHelp")}</p>
      {(receiving.peerAvailable || receiving.mode === "peer") && (!receiving.peerUnavailable ? <Btn icon="share" title="watch.forward.peer" cap="watch.forward.peer" size="compact"
        pressed={receiving.mode === "peer"} disabled={!receiving.peerAvailable || receiving.disabled || receiving.pending
          || receiving.mode === "peer"} busy={receiving.pending} onClick={receiving.onPeer} />
        : <small>{channelErrorPresentation(receiving.peerUnavailable, t).message}</small>)}
      {receiving.browserSource && <Btn icon="globe" quiet title="watch.forward.direct" cap="watch.forward.direct" pressed={directSelected}
        disabled={receiving.disabled || receiving.pending || directSelected && !receiving.failed} onClick={receiving.onDirect} />}</>}
      {children}
    </div>
  </span>;
}

const videoFullscreenEvents = ["loadedmetadata", "webkitbeginfullscreen", "webkitendfullscreen", "webkitpresentationmodechanged"] as const;

/** The session owns loading and playback; presentation only mounts its existing element. */
export function ChannelWatchVideo({ player, activityId, owned, paused, label, presentation, theaterMode, onToggleTheater, onPlayback, onResume, disabled, website, originalPageAvailable, originalPageUnavailable, onAppWatch, onFocusWindow, receiving, retryPending, automaticPlayback = true, nativeStage = false, actionFeedback, interaction = null }: {
  player: WatchPlayer; activityId?: string; owned: boolean; paused: boolean; label: string; presentation: "full" | "thumbnail" | "background";
  theaterMode: boolean; onToggleTheater(): void; disabled: boolean;
  onPlayback(patch: Partial<Pick<WatchPlayback, "paused" | "position" | "rate">>): void; onResume(): void;
  website: boolean; originalPageAvailable: boolean; originalPageUnavailable?: string; onAppWatch?: () => void; onFocusWindow(): void;
  receiving?: WatchReceiving;
  retryPending?: boolean;
  automaticPlayback?: boolean;
  nativeStage?: boolean;
  actionFeedback?: ReactNode;
  interaction?: RoomInteractionSession | null;
}) {
  const { lang, t } = useCopy();
  const slot = useRef<HTMLDivElement>(null), controls = useRef<HTMLDivElement>(null);
  const currentActivityId = useRef(activityId);
  currentActivityId.current = activityId;
  const videoRef = useMemo(() => ({ current: player.video }), [player]);
  const snapshot = () => player.mediaState;
  const mediaState = useSyncExternalStore(player.subscribeMedia, snapshot, snapshot);
  const surface = player.presentation, embedded = surface.kind === "embed";
  const overlaySession = surface.kind === "external" ? null : interaction;
  const nativePage = surface.kind === "external" && nativeStage && presentation === "full" && !player.error &&
    window.piikMountWatchPage && player.media.page?.selectedCandidateId ? player.media.page : undefined;
  const pageId = nativePage?.separateWindow ? undefined : nativePage?.id;
  const native = useWatchPageSlot(pageId);
  const audioTracks = player.media.audioTracks?.() ?? [];
  const audioOptions = audioTracks.map(track => ({ ...track, label: [mediaLanguageLabel(track.language, lang) || track.name,
    track.channels ? t("watch.forward.channels", { count: track.channels }) : undefined].filter(Boolean).join(" · ") }));
  const resync = player.blockedReason === "local-seek" || !player.blocked && player.resyncAvailable;
  const resumeLabel = resync ? "watch.resync" : "watch.resume";
  const outputFailed = useSyncExternalStore(playbackOutput.subscribe, () => playbackOutput.failedFor(player.video), () => false);
  const showOutputRecovery = outputFailed && !player.error && !player.blocked;
  const waiting = player.waitingForPicture && !player.error && !player.blocked;
  const nativeWaiting = native.mounted && waiting;
  const ownerPaused = player.video?.paused ?? mediaState?.paused ?? paused;
  const audioAvailable = player.media.audioAvailable?.() !== false;
  const [htmlMedia, setMedia] = useState({ position: 0, duration: 0, volume: 1, muted: false, rate: 1 });
  const live = mediaState?.live;
  const ended = live ? !live.active : player.video?.ended ?? mediaState?.ended;
  const media = player.video && !live ? htmlMedia : { position: mediaState?.position ?? 0, duration: mediaState?.duration ?? 0,
    rate: mediaState?.rate ?? 1, volume: htmlMedia.volume, muted: htmlMedia.muted };
  const listening = player.localListening;
  const silent = !!listening && (listening.muted || listening.volume === 0);
  const [soundFailure, setSoundFailure] = useState<WatchPlayer | null>(null);
  const seekStart = live?.seekable[0]?.[0] ?? 0, seekEnd = live?.seekable.at(-1)?.[1] ?? media.duration;
  const seekAvailable = seekEnd > seekStart && (!live || live.seekable.length > 0);
  const livePosition = live?.active ? live.syncPosition : null;
  const thumbnail = presentation === "thumbnail";
  const waitingLabel = receiving?.connecting && !thumbnail ? "watch.forward.connecting"
    : player.buffering ? "watch.buffering" : "watch.waiting";
  const waitSince = useMemo(() => waiting && !showOutputRecovery ? performance.now() : undefined,
    [player, waiting, showOutputRecovery]);
  const longWait = useLongWait(waitSince);
  const waitCaption = <>{t(waitingLabel)}{longWait && <> <small>{t("common.waitingLong")}</small></>}</>;
  const showTimeline = !embedded && !thumbnail && seekAvailable;
  const [seekPreview, setSeekPreview] = useState<number | null>(null);
  const draggingSeek = useRef(false);
  const actualPosition = Math.max(seekStart, Math.min(media.position, seekEnd || 1));
  const position = Math.max(seekStart, Math.min(seekPreview ?? media.position, seekEnd || 1));
  const seekTarget = (requested: number) =>
    live ? watchSeekPosition(requested, live.seekable, requested - actualPosition) : requested;
  const finishSeek = (requested: number | null) => {
    if (!draggingSeek.current) return;
    draggingSeek.current = false;
    setSeekPreview(null);
    if (requested !== null) onPlayback({ position: seekTarget(requested) });
  };
  const liveOffset = Math.max(0, Math.round(seekEnd - position));
  const timeLabel = live ? t(live.active ? "watch.liveDelay" : "watch.liveRemaining", { seconds: String(liveOffset) })
    : `${formatMediaTime(position)} / ${formatMediaTime(media.duration || Number.NaN)}`;
  const timeReadout = live?.active ? `${t("watch.live")} −${formatMediaTime(liveOffset)}` : timeLabel;
  const [fullscreen, setFullscreen] = useState(() => player.video ? videoFullscreenState(player.video)
    : { supported: false, ready: false, active: false, nativeActive: false });
  const [fullscreenFailed, setFullscreenFailed] = useState(false);
  const receivingSettings = receiving && (receiving.peerAvailable || receiving.mode === "peer" || surface.kind === "external" && receiving.browserSource) ? receiving : undefined;
  const openOriginal = !owned && website && originalPageAvailable ? onAppWatch : undefined;
  const settingsOriginal = !player.error && openOriginal;
  const showWindowAction = surface.kind === "external" && !!player.media.page && (thumbnail || native.mounted);
  const localControls = !!listening || !!player.video || !!receivingSettings || !!settingsOriginal || showWindowAction || owned && !embedded || !!overlaySession;
  const hasControls = nativeWaiting || localControls || !embedded && !thumbnail && !!mediaState;
  const failure = channelErrorCopy(player.error,
    receiving?.mode === "peer" ? "watch.forward.failed" : website && player.video ? "watch.browserFailed" : "watch.failed");
  const showDiagnosis = presentation === "full" && !retryPending && !receiving?.pending ? failure?.diagnosis : null;
  const returnToSource = showDiagnosis && player.error === "watch_media_access_denied" && (owned && !!player.media.page || !!openOriginal);
  const picture = usePictureInPicture(videoRef);
  const toggleFullscreen = useCallback(() => {
    const video = player.video;
    if (!video) return;
    setFullscreenFailed(false);
    void toggleVideoFullscreen(video).catch(() => setFullscreenFailed(true));
  }, [player]);
  const windowControls = player.video && {
    picture, canPlay: player.video.readyState >= 2, quiet: true, theaterMode, onToggleTheater, fullscreen, fullscreenFailed,
    toggleFullscreen,
  };
  const localAudio = surface.kind === "video" ? surface.audio ?? surface.element : null;
  const setSound = (value: Partial<Pick<HTMLMediaElement, "volume" | "muted">>) => {
    setSoundFailure(null);
    void player.setListening(value).catch(() => { if (!player.signal.aborted) setSoundFailure(player); });
  };
  const volumeLocked = watchVolumeLocked(player.video);
  const localVolume = listening && audioAvailable && !volumeLocked ? {
    volume: silent ? 0 : listening.volume, label: "playback.volume" as const, max: 1,
    onVolume: (volume: number) => setSound({ volume, muted: false }),
  } : undefined;
  const visibility = usePlaybackControlsVisibility(videoRef, controls, thumbnail || player.blocked || !!player.error || !!actionFeedback);
  useLayoutEffect(() => {
    if (surface.kind === "external") return;
    const element = surface.element, target = slot.current;
    let stopFrame: (() => void) | undefined;
    let stopDebug: (() => void) | undefined;
    element.dataset.watchSurface = "true";
    if (target && element.parentNode !== target) {
      if (surface.kind === "embed" && element.isConnected) target.moveBefore(element, null);
      else target.prepend(element);
    }
    if (surface.kind === "embed" && element.parentNode === target) surface.mounted();
    if (surface.kind === "video") {
      element.setAttribute("aria-label", label); element.dataset.selected = "true"; element.tabIndex = -1;
      stopDebug = observeDebugPlayback(surface.element, () => ({
        source: "watch", activityId: currentActivityId.current, selected: !element.closest("[inert]"), presentedFrame: player.hasPresentedFrame,
      }));
      if (!player.hasPresentedFrame) stopFrame = observeCompositedVideoFrame(surface.element, null, () => player.presentFrame());
    }
    return () => {
      stopFrame?.();
      stopDebug?.();
      if (element.parentNode === target) {
        if (surface.kind === "embed") surface.setVisible(false);
        else element.remove();
      }
    };
  }, [player]);
  useLayoutEffect(() => {
    if (presentation !== "full" || surface.kind !== "video") return;
    return bindPlaybackGestures(surface.element, toggleFullscreen);
  }, [presentation, surface, toggleFullscreen]);
  useLayoutEffect(() => {
    if (surface.kind !== "embed") return;
    const ownerDocument = surface.element.ownerDocument;
    let visible = false;
    const sync = () => surface.setVisible(presentation !== "background" && ownerDocument.visibilityState === "visible", automaticPlayback && visible);
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting && entry.intersectionRatio > 0.5;
      sync();
    }, { threshold: [0, 0.5, 1] });
    observer.observe(surface.element);
    ownerDocument.addEventListener("visibilitychange", sync);
    sync();
    return () => { observer.disconnect(); ownerDocument.removeEventListener("visibilitychange", sync); };
  }, [player, presentation, automaticPlayback]);
  useEffect(() => { player.video?.setAttribute("aria-label", label); }, [player, label]);
  useEffect(() => {
    const video = player.video;
    if (!video || !localAudio) return;
    const sync = () => {
      setMedia({ position: video.currentTime, duration: Number.isFinite(video.duration) ? video.duration : 0,
        volume: video.volume, muted: localAudio.muted, rate: video.playbackRate });
      setFullscreen(videoFullscreenState(video));
    };
    const events = ["timeupdate", "durationchange", "volumechange", "ratechange", "loadeddata", "waiting", ...videoFullscreenEvents];
    for (const name of events) video.addEventListener(name, sync);
    document.addEventListener("fullscreenchange", sync); sync();
    return () => { for (const name of events) video.removeEventListener(name, sync); document.removeEventListener("fullscreenchange", sync); };
  }, [player, localAudio]);
  const peerWaitGame = waiting && !showOutputRecovery && presentation === "full" && !owned && !paused && !player.buffering
    && receiving?.mode === "peer" && receiving.connecting && !receiving.failed;
  const showWindowPanel = surface.kind === "external" && !thumbnail && !native.mounted;
  const windowCaption = t(owned ? "watch.inWindowSource" : "watch.inWindow");
  const resumeAction = (player.blocked || resync) && <Btn icon={resync ? "refresh" : "play"} title={resumeLabel} cap={resumeLabel}
    size={showWindowPanel ? "compact" : undefined} onClick={onResume} />;
  return <div ref={slot} className="c3-video c3-mini-player c3-watch-player" data-tooltip-player data-native-page={pageId ? true : undefined} data-native-mounted={native.mounted || undefined} data-external={surface.kind === "external" || undefined} data-embed={embedded || undefined} data-failed={!!player.error || undefined}
    data-diagnosis={showDiagnosis || showOutputRecovery && !thumbnail ? true : undefined}
    data-standalone={!embedded && (!player.video || !!player.error && player.error !== "watch_update_failed") || undefined} data-thumbnail={!embedded && presentation === "thumbnail" || undefined}
    data-controls-hidden={!embedded && visibility.hidden} inert={presentation === "background"}>
    <RoomChatOverlay session={overlaySession} visible={presentation === "full" && player.hasUsablePicture
      && !player.blocked && !player.error && !showOutputRecovery} />
    {surface.kind !== "external" && (waiting || showOutputRecovery) && <div className="c3-mini-message">
      {peerWaitGame && <WaitingGame key={player.presentationKey} />}
      {showOutputRecovery ? <div className="c3-frame-wait c3-watch-result c3-watch-output">
        {thumbnail ? <span role="status">{t("voice.output.failed")}</span> : <PlaybackDeviceSelect />}
      </div> : <span className="c3-frame-wait" role="status">{!peerWaitGame && <BrandMark size={thumbnail ? 24 : 32} motion="loop" />}
        {waitCaption}</span>}
    </div>}
    {pageId && <div ref={native.slot} className="c3-watch-native-slot" />}
    {surface.kind === "external" && thumbnail && !player.error && !player.blocked && !resync && <div className="c3-watch-page-thumbnail">
      {waiting ? <><BrandMark size={24} motion="loop" /><span role="status">{waitCaption}</span></>
        : <><Glyph name="globe" size={24} /><span>{t("watch.originalPage")}</span></>}
    </div>}
    {showWindowPanel && !player.error &&
      <div className="c3-mini-message"><div className="c3-frame-wait c3-watch-result">
        {waiting && !nativePage?.separateWindow && <BrandMark size={32} motion="loop" />}
        <span role="status">{waiting ? waitCaption : windowCaption}</span>
        {waiting && nativePage?.separateWindow && <span>{windowCaption}</span>}
        {resumeAction}
        {nativePage?.separateWindow && <Btn icon="tv" size="compact" title="watch.showInRoom" cap="watch.showInRoom" onClick={() => nativePage.showInRoom?.()} />}
        <Btn icon="window" size="compact" title="watch.focusWindow" cap="watch.focusWindow" onClick={onFocusWindow} />
      </div></div>}
    {player.error ? <div className="c3-mini-message"><div className="c3-frame-wait c3-watch-result">
      <span role="alert">{channelErrorPresentation(failure, t).message}</span>
      {!thumbnail && <>
        {returnToSource && <Btn icon="window" title={owned ? "watch.openedPage" : "watch.openPage"}
          cap={owned ? "watch.openedPage" : "watch.openPage"} tone="primary" disabled={disabled || receiving?.pending}
          onClick={owned ? onFocusWindow : openOriginal} />}
        {!owned && receiving?.mode === "direct" && receiving.browserSource && surface.kind !== "external" &&
          <Btn icon="refresh" title="common.retry" cap="common.retry" size="compact" disabled={disabled || receiving.disabled || receiving.pending}
            busy={receiving.pending} onClick={receiving.onDirect} />}
        {owned && (player.error === "watch_update_failed" || player.media.retainedByteSource) && <Btn icon="refresh" title="common.retry" cap="common.retry" size="compact"
          disabled={disabled || retryPending} busy={retryPending} onClick={onResume} />}
        {owned && player.media.page && !returnToSource && <Btn icon="window" title={player.media.retainedByteSource ? "watch.openedPage" : "watch.focusWindow"}
          cap={player.media.retainedByteSource ? "watch.openedPage" : "watch.focusWindow"} onClick={onFocusWindow} />}
        {!owned && website && !returnToSource && (openOriginal
          ? <Btn icon="window" title="watch.openPage" cap="watch.openPage" disabled={disabled || receiving?.pending} onClick={openOriginal} />
          : !(receiving?.peerAvailable && !receiving.peerUnavailable) && (originalPageUnavailable
            ? <small>{originalPageUnavailable}</small> : originalPageAvailable && <small>{t("watch.connectApp")}</small>))}
        {receiving && <WatchPeerAction receiving={{ ...receiving, failed: true, disabled: disabled || receiving.disabled }} />}
        {showDiagnosis && <ChannelDiagnosisHelp key={`${player.error}:${player.media.page?.id ?? ""}`} diagnosis={showDiagnosis}
          details={owned && player.media.page && player.error === "watch_media_access_denied" ? ["diagnosis.sourcePageOpen"] : undefined} />}
      </>}
    </div></div>
      : !showWindowPanel && resumeAction && <div className="c3-mini-message">{resumeAction}</div>}
    {(hasControls || actionFeedback) && <div ref={controls} className={`c3-mini-controls c3-watch-controls lr-media-toolbar lr-media-controls lr-media-overlay`} data-tooltip-controls="playback" role="group" aria-label={t("playback.controls")}>
      {actionFeedback}
      {showTimeline && <div className="c3-watch-timeline">
        {owned ? <RangeSlider min={seekStart} max={seekEnd} step={0.1} value={position}
          aria-label={t("watch.seek")} disabled={disabled}
          aria-valuetext={timeLabel}
          onPointerDown={event => {
            draggingSeek.current = true;
            try { event.currentTarget.setPointerCapture(event.pointerId); } catch {}
          }}
          onInput={event => {
            const requested = Number(event.currentTarget.value);
            if (draggingSeek.current) setSeekPreview(requested);
            else onPlayback({ position: seekTarget(requested) });
          }}
          onPointerUp={event => finishSeek(Number(event.currentTarget.value))}
          onLostPointerCapture={event => finishSeek(Number(event.currentTarget.value))}
          onPointerCancel={() => finishSeek(null)} />
          : <progress className="lr-range" max={seekEnd - seekStart} value={position - seekStart}
            aria-label={t("watch.following")} aria-valuetext={timeLabel} />}
      </div>}
      <div className="c3-watch-actions">
        {!embedded && <div className="c3-watch-shared" role="group" aria-label={t(owned ? "watch.sharedControls" : "watch.following")}>
          {owned && <Btn icon={ownerPaused ? "play" : "pause"} quiet size="dense"
            title={ownerPaused ? "watch.play" : "watch.pause"} textTooltip disabled={disabled} onClick={() => onPlayback({ paused: !ownerPaused })} />}
          {!thumbnail && <div className="c3-watch-position" data-seeking={seekPreview !== null || undefined}>
            {nativeWaiting && <span className="c3-watch-status" role="status">
              <BrandMark size={16} motion="loop" />{waitCaption}
            </span>}
            {ended && <span className="c3-watch-status" role="status">{t("watch.ended")}</span>}
            {live?.active && !seekAvailable && <span className="c3-watch-status">{t("watch.live")}</span>}
            {(!live || seekAvailable) && <span className="c3-watch-time" data-live={!!live || undefined}>{live ? timeReadout : <><strong>{formatMediaTime(position)}</strong>{` / ${formatMediaTime(media.duration || Number.NaN)}`}</>}</span>}
          </div>}
          {owned && livePosition !== null && <Btn icon="arrowRight" quiet size="dense" title="watch.goLive" textTooltip
            disabled={disabled} onClick={() => onPlayback({ position: livePosition, paused: false })} />}
        </div>}
        {soundFailure === player && <small role="alert">{t("playback.volumeFailed")}</small>}
        {localControls && <div className="c3-watch-local">
          {listening && audioAvailable &&
            <Btn icon={silent ? "speakerOff" : "speaker"} quiet size="dense" title={silent ? "playback.unmute" : "playback.mute"} textTooltip
              onClick={() => setSound({ ...(listening?.volume === 0 && { volume: 1 }), muted: !silent })} />}
          {localVolume && !thumbnail && <span className="c3-watch-inline-volume">
            <AudioVolumeControl {...localVolume} compact />
          </span>}
          {!thumbnail && <RoomChatToggle session={overlaySession} quiet />}
          <WatchPlaybackSettings originalPage={surface.kind === "external"} receiving={receivingSettings} audio={localVolume} audioAvailable={audioAvailable}
            timelineControls={showTimeline ? controls : undefined}
            playback={owned && !embedded ? { rate: media.rate, rates: player.media.playbackRates?.() ?? [0.5, 0.75, 1, 1.25, 1.5, 2], disabled,
              onRate: rate => onPlayback({ rate }) } : undefined}>
            {volumeLocked && audioAvailable && <p>{t("playback.deviceVolume")}</p>}
            {settingsOriginal && <Btn icon="window" quiet title="watch.openPage" cap="watch.openPage" size="compact"
              disabled={disabled || receiving?.disabled || receiving?.pending} onClick={settingsOriginal} />}
            {(surface.kind === "embed" || surface.kind === "external") && <small>{t("voice.output.external")}</small>}
            {audioTracks.length > 0 && <label className="c3-watch-audio"><span>{t("watch.audioTrack")}</span>
              <select className="lr-select" aria-label={t("watch.audioTrack")} value={audioTracks.find(track => track.selected)?.id ?? ""} disabled={audioTracks.length === 1}
                onChange={event => player.media.selectAudioTrack?.(Number(event.target.value))}>
                {audioOptions.map(track => <option key={track.id} value={track.id}>{audioOptions.some(other => other.id !== track.id && other.label === track.label)
                  ? `${track.label} — ${track.name}` : track.label}</option>)}
              </select></label>}
            {owned && player.media.page && surface.kind !== "external" && <Btn icon="window" quiet title={player.video ? "watch.openedPage" : "watch.focusWindow"}
              cap={player.video ? "watch.openedPage" : "watch.focusWindow"} onClick={onFocusWindow} />}
            {overlaySession && <RoomChatOverlaySettings session={overlaySession} />}
            {windowControls && <div className="c3-watch-settings-window">
              <b>{t("playback.viewControls")}</b>
              <PlaybackWindowControls {...windowControls} group={thumbnail ? "all" : "display"} />
            </div>}
          </WatchPlaybackSettings>
          {windowControls && <PlaybackPictureButton {...windowControls} />}
          {showWindowAction && <Btn icon="window" quiet title="watch.focusWindow" textTooltip onClick={onFocusWindow} />}
          {!thumbnail && windowControls && <span className="c3-watch-wide-windows">
            <PlaybackWindowControls {...windowControls} group="display" />
          </span>}
          {!thumbnail && windowControls && fullscreen.supported && <PlaybackWindowControls {...windowControls} group="fullscreen" />}
        </div>}
      </div>
    </div>}
  </div>;
}

export function observeChannelInputFrame(element: HTMLVideoElement, stream: MediaStream, negotiatedFlowId: string | undefined, frame: () => void) {
  return observeCompositedVideoFrame(element, stream, () => {
    if (negotiatedFlowId) debugEvent("channel", "first-composited-frame", { flowId: negotiatedFlowId });
    frame();
  });
}

function ChannelVideoInput({ input, localSource, negotiatedFlowId, visible, held, interactive, label, fit, rotation, register, frame, issue, playing, fullscreen }: {
  input: ChannelScreenInput; localSource: boolean; negotiatedFlowId?: string; visible: boolean; interactive: boolean; label: string; fit: VideoFit; rotation: VideoRotation;
  /** This layer left the live inputs and holds its last frame. */
  held: boolean;
  register(input: ChannelScreenInput, element: HTMLVideoElement | null): boolean;
  frame(input: ChannelScreenInput, element: HTMLVideoElement): void;
  issue(input: ChannelScreenInput, element: HTMLVideoElement, error: unknown, playbackError?: ScreenPlaybackError): void;
  playing(input: ChannelScreenInput, paused: boolean): void;
  fullscreen(): void;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const [composited, setComposited] = useState(false);
  // A removed track's last frame loses its natural size, and object-fit then stretches it to the box.
  // The element reports no event for that loss, so the held layer takes the picture's last shape as its own box.
  const [naturalSize, setNaturalSize] = useState<VideoSize>();
  const heldSize = held && fit !== "fill" ? naturalSize : undefined;
  useVideoRotation(ref, fit, rotation, heldSize);
  const onPictureFullscreen = useEffectEvent(fullscreen);
  useLayoutEffect(() => {
    const video = ref.current;
    if (!video || !visible || !interactive) return;
    return bindPlaybackGestures(video, onPictureFullscreen);
  }, [visible, interactive]);
  const attach = useCallback((element: HTMLVideoElement | null) => {
    ref.current = register(input, element) ? element : null;
  }, [input.flowId, input.stream, register]);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    element.muted = true;
    element.srcObject = input.stream;
    setComposited(false); setNaturalSize(undefined);
    const stop = observeChannelInputFrame(element, input.stream, negotiatedFlowId, () => {
      setComposited(true); frame(input, element);
    });
    const stopDebug = observeDebugPlayback(element, () => ({
      source: "screen", role: localSource ? "local-preview" : "remote-presentation", streamId: input.stream.id, flowId: negotiatedFlowId, selected: element.dataset.selected === "true",
      presentedFrame: element.dataset.composited === "true",
    }));
    let active = true;
    void element.play().catch(error => { if (active) issue(input, element, error); });
    return () => { active = false; stop(); stopDebug(); element.muted = true; element.pause(); element.srcObject = null; };
  }, [input.flowId, input.stream, localSource, negotiatedFlowId, frame, issue]);
  return <video ref={attach} playsInline muted inert={!interactive} style={{ objectFit: fit, aspectRatio: heldSize && `${heldSize.width} / ${heldSize.height}` }} aria-label={visible ? label : undefined} aria-hidden={!visible}
    data-flow-id={input.flowId} data-selected={visible} data-composited={composited} data-switch-ready={input.switchReady} data-held-fit={heldSize && fit}
    tabIndex={visible ? 0 : -1} onResize={event => {
      const { videoWidth: width, videoHeight: height } = event.currentTarget;
      if (width && height) setNaturalSize({ width, height });
    }} onPlay={() => playing(input, false)} onPause={() => playing(input, true)}
    onEnded={() => playing(input, true)} onError={event => {
      const element = event.currentTarget;
      issue(input, element, element.error, elementPlaybackError(element.error));
    }}
    onKeyDown={event => {
      if (visible && ref.current && event.code === "Space") {
        event.preventDefault();
        const element = event.currentTarget;
        if (element.paused) void element.play().catch(error => issue(input, element, error));
        else element.pause();
      }
    }} />;
}

function readStickPositions() {
  return readRoomPreferences("stickPositions");
}

/** A failed picture operation stays with its picture until its owner clears it or it is dismissed. */
export function PictureFailure({ error, onDismiss }: { error: string; onDismiss?(): void }) {
  return <div className="c3-picture-failure">
    <ChannelSettingsError error={error} />
    {onDismiss && <Btn icon="x" title="notice.dismiss" textTooltip size="dense" quiet onClick={onDismiss} />}
  </div>;
}

export type ScreenStageStatus = ReceiveStage & { peer?: StagePeer; udpPreparation?: keyof typeof udpPreparationCopy; waitingForCapacity?: boolean };

/** The one illustration of a picture box that has no picture. The stylesheet shows it where the box is wide enough, in place of the glyph that follows it. */
export function PictureComic({ kind }: { kind: ComicKind }) {
  return <span className="c3-picture-comic"><Comic kind={kind} theme="stage" size={320} /></span>;
}

/** The drawing of the step a watched screen is waiting at. */
export function screenStageComic(stage: ScreenStageStatus): ComicKind | undefined {
  switch (stage.step) {
    case "requesting": return "signal-connecting";
    case "routing": return "signal-connecting";
    case "connecting": case "connected": return stage.peer === "site" ? "connecting-sfu" : stage.peer ? "connecting-p2p" : undefined;
    case "ready": return undefined;
  }
}

/** Whether a watched screen is waiting at a step where a round of the waiting game may start. */
export function screenStageHoldsGame(stage?: ScreenStageStatus): boolean {
  return stage?.step === "routing" || stage?.step === "connecting";
}

export function useScreenStageLongWait(stage?: ScreenStageStatus): boolean {
  const since = useMemo(() => stage?.since ?? performance.now(), [stage?.step, stage?.since]);
  return useLongWait(!stage || stage.step === "ready" || stage.waitingForCapacity ? undefined : since);
}

export function ScreenStageCaption({ stage }: { stage: ScreenStageStatus }) {
  const { t } = useCopy();
  const slow = useScreenStageLongWait(stage);
  if (stage.waitingForCapacity) return <span className="c3-screen-stage-caption">{t("screen.waitingForCapacity")}</span>;
  let label: string;
  switch (stage.step) {
    case "requesting": case "routing": label = t("screen.connectingPicture"); break;
    case "connected":
      label = t("screen.stage.connected");
      if (stage.peer === "site") label += ` · ${t("connection.siteForwarding")}`;
      else if (stage.peer) label += ` · ${t(stage.peer.sharer ? "voice.details.receiveFrom" : "screen.stage.through", { name: stage.peer.name })}`;
      break;
    case "connecting":
      if (stage.peer === "site") label = t("screen.stage.connectingSite");
      else if (stage.peer) label = t(stage.peer.sharer ? "screen.stage.connecting" : "screen.stage.connectingThrough", { name: stage.peer.name });
      else label = t("screen.connectingPicture");
      break;
    case "ready": return null;
  }
  return <span key={stage.step} className="c3-screen-stage-caption">{label}{stage.udpPreparation && <><br /><small>{t(udpPreparationCopy[stage.udpPreparation])}</small></>}{slow && !stage.udpPreparation && <><br /><small>{t("screen.stage.slow")}</small></>}</span>;
}

export function ChannelVideo({ stream, owned, localSource, sourcePaused = false, waitingGame = false, waitActions, stage, label, presentation = "full", inputs, onPresentation, input, interaction = null, onPlaybackSettings, onRetryPicture, retryAvailable = true, failure, clearFailure, theaterMode, onToggleTheater }: {
  /** The selected stream; a remote picture may have only an unselected candidate for a moment. */
  stream?: MediaStream; owned: boolean; localSource: boolean; label: string; inputs?: readonly ChannelScreenInput[];
  presentation?: "full" | "thumbnail" | "background"; sourcePaused?: boolean; stage?: ScreenStageStatus;
  /** The wait for this picture's first frame shows the waiting game's figure. */
  waitingGame?: boolean;
  /** What the person can do about that wait, set with its words. */
  waitActions?: ReactNode;
  input?: InputTransport;
  onPlaybackSettings(trigger: HTMLButtonElement): void;
  onRetryPicture?(): void; retryAvailable?: boolean;
  /** The last watch or retry failure of this picture; a composited picture ends it. */
  failure?: string; clearFailure?(): void;
  interaction?: RoomInteractionSession | null;
  theaterMode: boolean; onToggleTheater(): void;
  onPresentation?: ChannelActions["screenPresentation"];
}) {
  const thumbnail = presentation === "thumbnail", interactive = presentation === "full";
  const selected = inputs?.find(input => input.selected) ?? (stream && { flowId: stream.id, stream, selected: true, switchReady: false, localDisplayKey: true });
  const [displayed, setDisplayed] = useState(selected);
  const shown = (input: ChannelScreenInput) => input.flowId === displayed?.flowId && input.stream === displayed.stream;
  // Without a selection the displayed layer stays, and the candidate keeps preparing beside it.
  const next = selected && !shown(selected) ? selected : inputs?.find(input => !input.selected && !shown(input));
  const rendered = [displayed, next].filter(input => input !== undefined);
  // A layer that has left the live inputs holds its last frame, which must not look live.
  const held = !!displayed && !!inputs && !inputs.some(shown);
  const consumers = useRef(new Map<MediaStream, { element: HTMLVideoElement; composited: boolean }>());
  const [consumerVersion, changeConsumer] = useState(0);
  const [activeVideo, setActiveVideo] = useState<HTMLVideoElement | null>(null);
  const ref = useRef<HTMLVideoElement>(null);
  const controls = useRef<HTMLDivElement>(null);
  const controlsId = useId();
  const pictureId = useId();
  const pictureTrigger = useRef<HTMLSpanElement>(null), picturePanel = useRef<HTMLDivElement>(null);
  const [pictureOpen, setPictureOpen] = useState(false);
  const [pictureFit, setPictureFit] = useState(() => readRoomPreferences("pictureFit"));
  const [pictureRotation, setPictureRotation] = useState<VideoRotation>(0);
  const [previewAutoPause, setPreviewAutoPause] = useState(() => readRoomPreferences("previewAutoPause"));
  const [remoteTouchMode, setRemoteTouchMode] = useState(() => readRoomPreferences("remoteTouchMode"));
  const output = useRef<ViewerAudio | null>(null);
  const [blocked, setBlocked] = useState(false);
  const [browserUpdateRequired, setBrowserUpdateRequired] = useState(false);
  const [ready, setReady] = useState(false);
  const [paused, setPaused] = useState(true);
  const [streamHasAudio, setStreamHasAudio] = useState(false);
  const [audio, setAudio] = useState<ViewerAudioSnapshot>({ level: 1, muted: false, boostAvailable: true });
  const [fullscreen, setFullscreen] = useState({ supported: false, ready: false, active: false, nativeActive: false });
  const [fullscreenFailed, setFullscreenFailed] = useState(false);
  const nativeRequested = useRef(false);
  const current = useRef({ displayed, inputs, onPresentation });
  current.current = { displayed, inputs, onPresentation };
  const { lang, t } = useCopy();
  const hasAudio = !localSource && streamHasAudio;
  const silent = audio.muted || audio.level === 0;
  const volumeTitle = !hasAudio ? "playback.noAudio" : "playback.volume";
  const playbackRef = useMemo(() => ({ current: activeVideo }), [activeVideo]);
  const picture = usePictureInPicture(playbackRef);
  const backgroundPaused = useHostPreviewPlayback(playbackRef, owned ? displayed?.stream ?? null : null, previewAutoPause, localSource);
  const previewSuspended = backgroundPaused && !sourcePaused && !blocked && !failure;
  const picturePanelRef = useAnchoredPopover(pictureTrigger, picturePanel, { align: "center", maxHeight: 360, minVisibleHeight: 240 });
  const attachPicturePanel = useCallback((panel: HTMLDivElement | null) => {
    // Native popover focus runs before the settings content mounts.
    panel?.setAttribute("autofocus", "");
    return picturePanelRef(panel);
  }, [picturePanelRef]);
  useLayoutEffect(() => { if (presentation === "background") picturePanel.current?.hidePopover(); }, [presentation]);
  const visibility = usePlaybackControlsVisibility(playbackRef, controls, blocked || !ready);
  const register = useCallback((input: ChannelScreenInput, element: HTMLVideoElement | null) => {
    if (element && !supportsVideoFrameCallbacks(element)) {
      setBrowserUpdateRequired(true);
      return false;
    }
    if (element) consumers.current.set(input.stream, { element, composited: false });
    else consumers.current.delete(input.stream);
    return true;
  }, []);
  const frame = useCallback((input: ChannelScreenInput, element: HTMLVideoElement) => {
    const consumer = consumers.current.get(input.stream);
    if (consumer?.element !== element) return;
    consumer.composited = true;
    changeConsumer(value => value + 1);
  }, []);
  const issue = useCallback((input: ChannelScreenInput, element: HTMLVideoElement, error: unknown, playbackError?: ScreenPlaybackError) => {
    const failure = playbackFailure(error);
    if (!failure || consumers.current.get(input.stream)?.element !== element) return;
    const state = current.current;
    const displayed = state.displayed?.flowId === input.flowId && state.displayed.stream === input.stream;
    if (displayed) setBlocked(true);
    if (failure === "playback-failed" && state.inputs?.some(value => value.flowId === input.flowId && value.stream === input.stream)) {
      debugEvent("channel", "flow-playback-failed", { flowId: input.flowId, ...playbackErrorFields(error, element.error) });
      state.onPresentation?.(input.flowId, input.stream, "failed", displayed ? playbackError : undefined);
    }
  }, []);
  const playing = useCallback((input: ChannelScreenInput, value: boolean) => {
    if (current.current.displayed?.flowId !== input.flowId || current.current.displayed.stream !== input.stream) return;
    setPaused(value); if (!value) setBlocked(false);
  }, []);
  const play = () => {
    const element = ref.current, displayed = current.current.displayed;
    if (!element || !displayed) return;
    output.current?.resume();
    void element.play().then(() => {
      if (ref.current === element && consumers.current.get(displayed.stream)?.element === element) setBlocked(false);
    }).catch(error => issue(displayed, element, error));
  };
  const fullscreenToggle = () => {
    const element = ref.current;
    if (!element) return;
    const state = videoFullscreenState(element);
    if (!state.active && !state.ready) return;
    const container = Boolean(document.fullscreenEnabled && element.parentElement?.requestFullscreen);
    const candidate = inputs?.find(input => !input.selected);
    if (!state.active && !container) {
      if (candidate?.switchReady) return;
      nativeRequested.current = true;
      if (candidate) onPresentation?.(candidate.flowId, candidate.stream, "waiting");
    }
    setFullscreenFailed(false);
    void toggleVideoFullscreen(element).catch(() => {
      nativeRequested.current = false;
      if (ref.current === element) { setFullscreenFailed(true); changeConsumer(value => value + 1); }
    });
  };
  const pictureToggle = async () => {
    const candidate = inputs?.find(input => !input.selected);
    if (!picture.active) {
      if (candidate?.switchReady) return;
      nativeRequested.current = true;
      if (candidate) onPresentation?.(candidate.flowId, candidate.stream, "waiting");
    }
    try { await picture.toggle(); }
    finally { nativeRequested.current = false; changeConsumer(value => value + 1); }
  };
  useLayoutEffect(() => {
    if (!selected) return;
    const binding = consumers.current.get(selected.stream);
    if (!binding) return;
    const swapping = !shown(selected);
    if (displayed && swapping && !binding.composited) return;
    // Only remote playback owns a listening output, even when the video stays.
    if (ref.current !== binding.element || Boolean(output.current) !== !localSource) {
      const previous = ref.current, listening = output.current;
      const saved = listening?.snapshot ?? audio;
      const keepPaused = previous?.paused ?? false;
      listening?.setMuted(true);
      listening?.dispose();
      if (previous) previous.muted = true;
      const element = binding.element;
      if (keepPaused && !owned) element.pause();
      element.volume = Math.min(saved.level, 1); element.muted = true;
      const nextAudio = localSource ? null : new ViewerAudio(element, setAudio);
      nextAudio?.bind(selected.stream); nextAudio?.setLevel(saved.level); nextAudio?.setMuted(saved.muted);
      if (localSource) setAudio(saved);
      output.current = nextAudio; ref.current = element;
      setActiveVideo(element); setPaused(owned ? element.paused : keepPaused); setBlocked(false);
      if (previous !== element) previous?.pause();
    }
    setReady(binding.composited);
    if (swapping) setDisplayed(selected);
    else if (binding.composited && binding.element.dataset.selected === "true" && !("localDisplayKey" in selected)) {
      onPresentation?.(selected.flowId, selected.stream, "shown");
    }
  }, [selected?.flowId, selected?.stream, displayed?.flowId, displayed?.stream, consumerVersion, owned, localSource, onPresentation]);
  useEffect(() => {
    if (!activeVideo || !displayed) return;
    const selectedStream = displayed.stream;
    const syncAudio = () => {
      if (ref.current !== activeVideo) return;
      setStreamHasAudio(selectedStream.getAudioTracks().some(track => track.readyState === "live"));
      output.current?.bind(selectedStream);
    };
    syncAudio();
    selectedStream.addEventListener("addtrack", syncAudio);
    selectedStream.addEventListener("removetrack", syncAudio);
    return () => {
      selectedStream.removeEventListener("addtrack", syncAudio);
      selectedStream.removeEventListener("removetrack", syncAudio);
    };
  }, [activeVideo, displayed?.stream]);
  useEffect(() => () => { output.current?.dispose(); output.current = null; ref.current = null; }, []);
  useEffect(() => {
    const element = activeVideo;
    if (!element) return;
    const sync = (event?: Event) => {
      const state = videoFullscreenState(element);
      if (state.nativeActive || event?.type.startsWith("webkit")) nativeRequested.current = false;
      setFullscreen(state);
      setFullscreenFailed(false);
      if (state.nativeActive) output.current?.useNativeControls();
    };
    sync();
    document.addEventListener("fullscreenchange", sync);
    for (const event of videoFullscreenEvents) element.addEventListener(event, sync);
    return () => {
      document.removeEventListener("fullscreenchange", sync);
      for (const event of videoFullscreenEvents) element.removeEventListener(event, sync);
    };
  }, [activeVideo]);
  useLayoutEffect(() => {
    for (const input of inputs ?? []) if (!input.selected && !input.switchReady) {
      const consumer = consumers.current.get(input.stream);
      if (!consumer) continue;
      const state = nativeRequested.current || fullscreen.nativeActive || picture.active ? "waiting" : consumer.composited ? "prepared" : "waiting";
      onPresentation?.(input.flowId, input.stream, state);
    }
  }, [inputs, onPresentation, consumerVersion, fullscreen.nativeActive, picture.active]);
  useEffect(() => { if (ready) clearFailure?.(); }, [ready]);
  const nativeEntryBlocked = inputs?.some(input => !input.selected && input.switchReady)
    && !fullscreen.active && !(document.fullscreenEnabled && activeVideo?.parentElement?.requestFullscreen);
  const windowControls = {
    picture: { ...picture, toggle: pictureToggle },
    canPlay: ready && !inputs?.some(input => !input.selected && input.switchReady),
    theaterMode, onToggleTheater,
    fullscreen: { ...fullscreen, ready: fullscreen.ready && !nativeEntryBlocked },
    fullscreenFailed, toggleFullscreen: fullscreenToggle, quiet: true,
  };
  const waitingForFrame = held || !ready;
  // A held frame is a picture: its status stays a line over it.
  const comic = !interactive || ready || held || failure ? undefined
    : sourcePaused ? "host-paused" : stage && screenStageComic(stage);
  const game = waitingGame && !blocked && !sourcePaused && !held && !ready && !failure;
  const showWaitActions = !blocked && !sourcePaused
    && (held || Boolean(failure) || !ready && (waitingGame || Boolean(stage && stage.step !== "ready")));
  return <div className="c3-video c3-mini-player" data-tooltip-player data-screen-wait={game || undefined} data-controls-hidden={visibility.hidden} data-thumbnail={thumbnail || undefined} inert={presentation === "background"}>
    {rendered.map(input => <ChannelVideoInput key={`${input.flowId}:${input.stream.id}`} input={input} localSource={localSource} visible={shown(input)} held={held && shown(input)}
      negotiatedFlowId={"localDisplayKey" in input ? undefined : input.flowId}
      interactive={interactive} label={label} fit={pictureFit} rotation={pictureRotation} register={register} frame={frame} issue={issue} playing={playing} fullscreen={fullscreenToggle} />)}
    <RoomChatOverlay session={interaction} visible={interactive && ready && !blocked && !paused && !sourcePaused} />
    {browserUpdateRequired ? <div className="c3-mini-message"><PictureFailure error="browser_update_required" /></div>
      : previewSuspended ? <div className="c3-mini-message" data-preview-paused>
        <span className="c3-frame-wait" role="status"><Glyph name="eyeOff" size={18} />{t("host.previewPausedInBackground")}</span>
      </div> : (sourcePaused || !blocked && (waitingForFrame || failure)) && <div className="c3-mini-message" data-source-paused={sourcePaused || undefined}>
      {game && <WaitingGame canStart={screenStageHoldsGame(stage)}>{comic && <PictureComic kind={comic} />}</WaitingGame>}
      {(sourcePaused || waitingForFrame) && <span className="c3-frame-wait" role="status">
        {!game && <>{comic && <PictureComic kind={comic} />}{sourcePaused ? <Glyph name="pause" size={24} /> : <BrandMark size={32} motion="loop" />}</>}
        {sourcePaused ? t("host.pauseNotice") : stage && stage.step !== "ready" ? <ScreenStageCaption stage={stage} /> : t("screen.waitingPicture")}</span>}
      {showWaitActions && waitActions}
      {failure && <PictureFailure error={failure} onDismiss={clearFailure} />}
    </div>}
    {blocked && !sourcePaused && <div className="c3-mini-message"><Btn icon="play" title="playback.play" cap="playback.play"
      onClick={play} /></div>}
    <div id={controlsId} ref={controls} className="c3-mini-controls lr-media-toolbar lr-media-overlay lr-media-controls" data-tooltip-controls="playback" role="group" aria-label={t("playback.controls")}>
      <Btn icon={previewSuspended ? "eyeOff" : paused ? "play" : "pause"}
        title={previewSuspended ? "host.previewPausedInBackground" : paused ? "playback.play" : "playback.pause"} quiet disabled={previewSuspended}
        textTooltip onClick={() => { if (ref.current?.paused) play(); else ref.current?.pause(); }} />
      {!localSource && <>
        <Btn icon={!hasAudio || silent ? "speakerOff" : "speaker"} quiet
          title={!hasAudio ? "playback.noAudio" : silent ? "playback.unmute" : "playback.mute"}
          textTooltip hintTone={!hasAudio ? "warn" : undefined}
          disabled={!hasAudio}
          onClick={() => {
            if (audio.level === 0) output.current?.setLevel(1);
            output.current?.setMuted(!silent);
          }} />
        {!thumbnail && <RangeSlider className="c3-mini-volume" min={0} max={audio.boostAvailable ? 2 : 1} step={0.05} value={hasAudio ? audio.level : 0}
          disabled={!hasAudio} aria-label={t(volumeTitle)} aria-valuetext={hasAudio ? `${Math.round(audio.level * 100)}%` : t("playback.noAudio")}
          onChange={event => {
            const level = Number(event.currentTarget.value);
            output.current?.setLevel(level); output.current?.setMuted(false);
          }} />}
      </>}
      <span className="c3-mini-space" />
      <RoomChatToggle session={interaction} quiet />
      {!owned && <PlaybackControlsAttention.Provider value={visibility.setAttention}>
        <RemoteControl channel={input ?? null} videoRef={playbackRef} available={interactive && ready && !sourcePaused && !!selected && displayed?.flowId === selected.flowId}
        pictureFit={pictureFit} pictureRotation={pictureRotation} touchMode={remoteTouchMode}
        readStickPositions={readStickPositions} onStickPositionChange={(side, position) => {
          saveRoomPreferences({ stickPositions: { ...readStickPositions(), [side]: position } });
        }} />
      </PlaybackControlsAttention.Provider>}
      <span ref={pictureTrigger} className="lr-playback-more"><Btn icon="sliders" quiet title="playback.more" textTooltip
        popoverTarget={pictureId} controls={pictureId} expanded={pictureOpen} /></span>
      <div ref={attachPicturePanel} id={pictureId} popover="auto" role="dialog" tabIndex={-1} aria-label={t("playback.more")}
        className="lr-floating-surface lr-playback-menu lr-playback-settings" onToggle={event => {
          if (event.target === event.currentTarget) setPictureOpen(event.newState === "open");
        }}>
        <PlaybackSettingsHeading onClose={() => picturePanel.current?.hidePopover()} />
        {pictureOpen && thumbnail && !localSource && <div className="lr-audio-settings">
          <AudioVolumeControl volume={hasAudio ? audio.level : 0} max={audio.boostAvailable ? 2 : 1}
            disabled={!hasAudio} label={volumeTitle} onVolume={level => {
              output.current?.setLevel(level); output.current?.setMuted(false);
            }} />
        </div>}
        {pictureOpen && <PlaybackSettings
          windowControls={<div className="c3-watch-settings-window">
            <PlaybackWindowControls {...windowControls} group={thumbnail ? "all" : "display"} />
          </div>} picture={{ pictureFit, pictureRotation,
          setPictureFit: (fit: VideoFit) => { setPictureFit(fit); saveRoomPreferences({ pictureFit: fit }); },
          setPictureRotation,
        }} preview={owned ? { autoPause: previewAutoPause, onChange: autoPause => {
          setPreviewAutoPause(autoPause); saveRoomPreferences({ previewAutoPause: autoPause });
        } } : undefined} remoteTouch={!owned && input ? { mode: remoteTouchMode, onChange: mode => {
          setRemoteTouchMode(mode); saveRoomPreferences({ remoteTouchMode: mode });
        } } : undefined} overlaySettings={interaction && <RoomChatOverlaySettings session={interaction} />} reconnect={!owned && !localSource && onRetryPicture ? <Btn icon="refresh" quiet size="dense"
          title="screen.retryPicture" cap="screen.retryPicture" disabled={!retryAvailable} onClick={() => {
            picturePanel.current?.hidePopover(); pictureTrigger.current?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true }); onRetryPicture();
          }} /> : null} />}
        {pictureOpen && !owned && !localSource && <div className="c3-playback-help">
          {!hasAudio && <p className="c3-playback-help-note">{t("playback.noAudio")}</p>}
          <div className="c3-playback-help-links">
            <a className="c3-inline-guide-link" href={diagnosisGuide("noSound", lang)} target="_blank" rel="noopener noreferrer">
              <Glyph name="book" size={14} />{t(diagnosisGuideLabel("noSound"))}
            </a>
            <a className="c3-inline-guide-link" href={diagnosisGuide("pictureQuality", lang)} target="_blank" rel="noopener noreferrer">
              <Glyph name="book" size={14} />{t(diagnosisGuideLabel("pictureQuality"))}
            </a>
          </div>
        </div>}
        {pictureOpen && !owned && !localSource && <footer className="lr-playback-settings-more"><Btn icon="branch" quiet size="dense"
          title="personal.openPlayback" cap="personal.openPlayback" hasPopup="dialog" onClick={() => {
            picturePanel.current?.hidePopover();
            const trigger = pictureTrigger.current?.querySelector<HTMLButtonElement>("button");
            if (trigger) onPlaybackSettings(trigger);
          }} /></footer>}
      </div>
      <PlaybackPictureButton {...windowControls} />
      {!thumbnail && <span className="c3-watch-wide-windows">
        <PlaybackWindowControls {...windowControls} group="display" />
      </span>}
      {!thumbnail && fullscreen.supported && <PlaybackWindowControls {...windowControls} group="fullscreen" />}
    </div>
    <PlaybackControlsReveal controls={controls} controlsId={controlsId} hidden={visibility.hidden} />
  </div>;
}

export function ChannelAudio({ publicationId, stream, muted, volume, voiceContext, label, onRendering, onPlaybackObservation }: {
  publicationId: string; stream: MediaStream; muted: boolean; volume: number; voiceContext: VoicePlaybackContext; label: string;
  onRendering(publicationId: string, stream: MediaStream, state: VoiceRendering | undefined): void;
  onPlaybackObservation: ChannelActions["voicePlaybackObservation"];
}) {
  const ref = useRef<HTMLAudioElement>(null);
  const output = useRef<ViewerAudio | null>(null);
  const track = stream.getAudioTracks()[0];
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    element.srcObject = stream;
    let current = true, playing = false, outputReady = false;
    const ownsBinding = () => current && element.srcObject === stream && stream.getAudioTracks()[0] === track;
    const play = () => {
      void element.play().catch(error => {
        if (!ownsBinding()) return;
        const name = error instanceof DOMException ? error.name : undefined;
        const exceptionName = name === "NotAllowedError" || name === "NotSupportedError" || name === "AbortError" ? name : "unknown";
        if (track) onPlaybackObservation(publicationId, stream, track, { stage: "voice_play_rejected", exceptionName });
        if (playbackFailure(error)) onRendering(publicationId, stream, blocked);
      });
    };
    const blocked = { retry() {
      if (!ownsBinding()) return;
      playback.resume();
      play();
    } };
    // Room and person levels each range from 0 to 2, as in the shared voice sink.
    const playback = output.current = new ViewerAudio(element, () => {}, voiceContext, 4, ready => {
      outputReady = ready;
      if (playing && !element.paused) onRendering(publicationId, stream, ready ? "playing" : blocked);
    });
    playback.bind(stream);
    const unregister = registerDebugCollector("voice-playback", () => debugSample("audio", "voice-player", () => ({
      publicationId, streamId: stream.id, trackId: track?.id ?? null, playing: playing && !element.paused,
      outputReady, currentTime: element.currentTime, elementMuted: element.muted,
    })));
    const onPlaying = () => {
      if (!ownsBinding() || element.paused) return;
      playing = true;
      if (track) onPlaybackObservation(publicationId, stream, track, { stage: "voice_playing" });
      onRendering(publicationId, stream, outputReady ? "playing" : blocked);
    };
    const stopRendering = () => {
      playing = false;
      onRendering(publicationId, stream, undefined);
    };
    const onPause = () => {
      if (!element.paused || element.srcObject !== stream || element.ended) return;
      playing = false;
      onRendering(publicationId, stream, blocked);
    };
    // A rebinding can queue the previous binding's emptied event.
    const onEmptied = () => { if (element.srcObject !== stream) stopRendering(); };
    const listeners = { playing: onPlaying, waiting: stopRendering, pause: onPause, ended: stopRendering, emptied: onEmptied };
    for (const [event, listener] of Object.entries(listeners)) element.addEventListener(event, listener);
    play();
    return () => {
      current = false;
      for (const [event, listener] of Object.entries(listeners)) element.removeEventListener(event, listener);
      stopRendering();
      unregister();
      playback.dispose();
      output.current = null;
      element.pause();
      element.srcObject = null;
    };
  }, [publicationId, stream, track, voiceContext, onRendering, onPlaybackObservation]);
  useEffect(() => { output.current?.setLevel(volume); output.current?.setMuted(muted); }, [stream, track, volume, muted]);
  return <audio hidden ref={ref} aria-label={label} />;
}
