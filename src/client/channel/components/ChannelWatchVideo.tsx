import { WaitingGame } from "./WaitingGame";
import { playbackOutput } from "../../media/playback-output";
import { PlaybackDeviceSelect } from "./PlaybackDeviceSelect";
import { useWatchPageSlot } from "./use-watch-page-slot";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode, type RefObject } from "react";
import { Btn, RangeSlider } from "../../components/living/primitives";
import { BrandMark } from "../../components/living/BrandMark";
import { PlaybackWindowControls } from "../../components/living/PlaybackWindowControls";
import { AudioVolumeControl } from "../../components/living/AudioVolumeControl";
import { RoomChatOverlay, RoomChatOverlaySettings, RoomChatToggle } from "../../components/living/RoomChatOverlay";
import type { RoomInteractionSession } from "../../lib/room-interactions";
import { usePlaybackControlsVisibility } from "../../components/living/use-playback-controls-visibility";
import { usePictureInPicture } from "../../components/living/use-picture-in-picture";
import { bindPlaybackGestures } from "../../components/living/playback-gestures";
import { toggleVideoFullscreen, videoFullscreenEvents, videoFullscreenState } from "../../components/living/video-fullscreen";
import { observeDebugPlayback } from "../../lib/debug-webrtc";
import { observeCompositedVideoFrame } from "../../media/video-frame-proof";
import { watchSeekPosition, watchVolumeLocked } from "../watch-media";
import { useCopy } from "../../ui/copy";
import { useLongWait } from "../../ui/long-wait";
import { Glyph } from "../../ui/icons";
import "./channel-media.css";
import type { WatchPlayer } from "../watch-playback";
import type { WatchPlayback } from "../protocol";
import { channelErrorCopy, channelErrorPresentation } from "../../ui/error-presentation";
import { PictureFailure } from "./ChannelMedia";
import { formatMediaTime } from "../../media/media-time";
import { mediaLanguageLabel } from "../../media/media-language";
import { TitledCard } from "../../components/living/TitledCard";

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
  const id = useId(), trigger = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  return <span ref={trigger} className="c3-watch-settings"><Btn icon="sliders" quiet title="playback.more" textTooltip popoverTarget={id} controls={id} expanded={open} />
    <TitledCard id={id} anchor={timelineControls ?? trigger} placement={{ side: "above", align: "end" }} title={t("playback.more")}
      className="lr-playback-card c3-watch-receiving" onOpenChange={setOpen}>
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
    </TitledCard>
  </span>;
}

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
  // The controls hold Sync while this viewer is off the shared position, so they show for it and stay up with it.
  const hasControls = nativeWaiting || localControls || resync || !embedded && !thumbnail && !!mediaState;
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
  const visibility = usePlaybackControlsVisibility(videoRef, controls, thumbnail || player.blocked || resync || !!player.error || !!actionFeedback);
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
  const resumeAction = player.blockedReason === "autoplay" && <Btn icon="play" title="watch.resume" cap="watch.resume"
    size={showWindowPanel ? "compact" : undefined} onClick={onResume} />;
  // What the player says in its picture's place takes the picture's row above the controls, as a screen's wait does: a
  // wait, a failure and what can be done about it, a picture in another window. A play the browser held back floats over
  // the picture it starts; Sync is in the controls beside the position it restores.
  const message = !thumbnail && !embedded && !pageId && (surface.kind !== "external" && (waiting || showOutputRecovery)
    || showWindowPanel || !!player.error);
  const failureActions = player.error && !thumbnail ? [
    returnToSource && <Btn key="return" icon="window" title={owned ? "watch.openedPage" : "watch.openPage"}
      cap={owned ? "watch.openedPage" : "watch.openPage"} tone="primary" disabled={disabled || receiving?.pending}
      onClick={owned ? onFocusWindow : openOriginal} />,
    !owned && receiving?.mode === "direct" && receiving.browserSource && surface.kind !== "external" &&
      <Btn key="direct" icon="refresh" title="common.retry" cap="common.retry" size="compact" disabled={disabled || receiving.disabled || receiving.pending}
        busy={receiving.pending} onClick={receiving.onDirect} />,
    owned && (player.error === "watch_update_failed" || player.media.retainedByteSource) && <Btn key="retry" icon="refresh" title="common.retry"
      cap="common.retry" size="compact" disabled={disabled || retryPending} busy={retryPending} onClick={onResume} />,
    owned && player.media.page && !returnToSource && <Btn key="window" icon="window" title={player.media.retainedByteSource ? "watch.openedPage" : "watch.focusWindow"}
      cap={player.media.retainedByteSource ? "watch.openedPage" : "watch.focusWindow"} onClick={onFocusWindow} />,
    !owned && website && !returnToSource && (openOriginal
      ? <Btn key="page" icon="window" title="watch.openPage" cap="watch.openPage" disabled={disabled || receiving?.pending} onClick={openOriginal} />
      : !(receiving?.peerAvailable && !receiving.peerUnavailable) && (originalPageUnavailable
        ? <small key="page">{originalPageUnavailable}</small> : originalPageAvailable && <small key="page">{t("watch.connectApp")}</small>)),
    receiving && <WatchPeerAction key="peer" receiving={{ ...receiving, failed: true, disabled: disabled || receiving.disabled }} />,
  ].filter(Boolean) : [];
  return <div ref={slot} className="c3-video c3-mini-player c3-watch-player" data-tooltip-player data-native-page={pageId ? true : undefined} data-native-mounted={native.mounted || undefined} data-external={surface.kind === "external" || undefined} data-embed={embedded || undefined}
    data-message={message || undefined} data-thumbnail={!embedded && presentation === "thumbnail" || undefined}
    data-controls-hidden={!embedded && visibility.hidden} inert={presentation === "background"}>
    <RoomChatOverlay session={overlaySession} visible={presentation === "full" && player.hasUsablePicture
      && !player.blocked && !player.error && !showOutputRecovery} />
    {surface.kind !== "external" && (waiting || showOutputRecovery) && <div className="c3-mini-message">
      {peerWaitGame && <WaitingGame key={player.presentationKey} />}
      {showOutputRecovery ? <div className="c3-frame-wait c3-watch-output">
        {thumbnail ? <span role="status">{t("voice.output.failed")}</span> : <PlaybackDeviceSelect />}
      </div> : <span className="c3-frame-wait" role="status">{!peerWaitGame && <BrandMark size={thumbnail ? 24 : 32} motion="loop" />}
        {waitCaption}</span>}
    </div>}
    {pageId && <div ref={native.slot} className="c3-watch-native-slot" />}
    {surface.kind === "external" && thumbnail && !player.error && !player.blocked && !resync && <div className="c3-watch-page-thumbnail">
      {waiting ? <><BrandMark size={24} motion="loop" /><span role="status">{waitCaption}</span></>
        : <><Glyph name="globe" size={24} /><span>{t("watch.originalPage")}</span></>}
    </div>}
    {showWindowPanel && !player.error && <div className="c3-mini-message">
      <span className="c3-frame-wait" role="status">
        {waiting && !nativePage?.separateWindow && <BrandMark size={32} motion="loop" />}
        <span>{waiting ? waitCaption : windowCaption}{waiting && nativePage?.separateWindow && <><br /><small>{windowCaption}</small></>}</span>
      </span>
      <div className="c3-monitor-wait-actions">
        {resumeAction}
        {nativePage?.separateWindow && <Btn icon="tv" size="compact" title="watch.showInRoom" cap="watch.showInRoom" onClick={() => nativePage.showInRoom?.()} />}
        <Btn icon="window" size="compact" title="watch.focusWindow" cap="watch.focusWindow" onClick={onFocusWindow} />
      </div>
    </div>}
    {player.error ? <div className="c3-mini-message">
      <PictureFailure error={failure} help={!!showDiagnosis} />
      {failureActions.length > 0 && <div className="c3-monitor-wait-actions">{failureActions}</div>}
    </div>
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
        {resync && <span className="c3-watch-resync lr-media-overlay"><Btn icon="refresh" size="dense" title="watch.resync" cap="watch.resync" onClick={onResume} /></span>}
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
          </WatchPlaybackSettings>
          {showWindowAction && <Btn icon="window" quiet title="watch.focusWindow" textTooltip onClick={onFocusWindow} />}
          {windowControls && <PlaybackWindowControls {...windowControls} timelineControls={showTimeline ? controls : undefined} />}
        </div>}
      </div>
    </div>}
  </div>;
}
