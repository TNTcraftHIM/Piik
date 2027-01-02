import { isComposingOrAltGraph } from "../../ui/shortcut-key";
import { WaitingGame, WaitingGameInvite } from "../../components/living/WaitingGame";
import { playbackOutput } from "../../media/playback-output";
import { PlaybackDeviceSelect } from "./PlaybackDeviceSelect";
import { useWatchPageSlot } from "./use-watch-page-slot";
import { useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode, type RefObject } from "react";
import { Btn, RangeSlider } from "../../components/living/primitives";
import { BrandMark } from "../../components/living/BrandMark";
import { WaitingCaption } from "../../components/living/WaitingStatus";
import { PlaybackWindowControls } from "../../components/living/PlaybackWindowControls";
import { AudioVolumeControl } from "../../components/living/AudioVolumeControl";
import { PlaybackSettings } from "../../components/living/PlaybackSettings";
import { RoomChatOverlay, RoomChatOverlayDetails, RoomChatToggle } from "../../components/living/RoomChatOverlay";
import type { RoomInteractionSession } from "../../lib/room-interactions";
import { usePlaybackControlsVisibility } from "../../components/living/use-playback-controls-visibility";
import { usePlaybackWakeLock } from "../../components/living/use-playback-wake-lock";
import { canEnterPictureInPicture, usePictureInPicture } from "../../components/living/use-picture-in-picture";
import { bindPlaybackGestures } from "../../components/living/playback-gestures";
import { liftSubtitles } from "../../components/living/subtitle-lift";
import { useFullscreenTurn, useVideoFullscreen } from "../../components/living/video-fullscreen";
import { observeDebugPlayback } from "../../lib/debug-webrtc";
import { observeCompositedVideoFrame } from "../../media/video-frame-proof";
import { watchSeekPosition, watchVolumeLocked, type WatchTrack } from "../watch-media";
import { useCopy } from "../../ui/copy";
import { useLongWait } from "../../ui/long-wait";
import { Glyph } from "../../ui/icons";
import "./channel-media.css";
import { WATCH_SEEK_STEP, type WatchPlayer } from "../watch-playback";
import type { WatchPlayback } from "../protocol";
import { channelErrorCopy, channelErrorPresentation } from "../../ui/error-presentation";
import { PictureComic, PictureFailure } from "./ChannelMedia";
import { formatMediaTime } from "../../media/media-time";
import { audioChannelLabel, mediaLanguageLabel } from "../../media/media-language";
import { TitledCard } from "../../components/living/TitledCard";

/** How far an arrow key moves the shared video, as in other video players. */
const SEEK_KEY_SECONDS = 5;

export interface WatchReceiving {
  peerAvailable: boolean; peerUnavailable?: "watch_media_unsupported" | "watch_peer_requires_secure_context"; mode: "direct" | "peer"; browserSource: boolean;
  failed?: boolean;
  /** This endpoint moved to the sharer's bytes by itself after the site did not play. */
  fellBack?: boolean;
  /** The current receiving plan has no upstream yet. */
  connecting?: boolean;
  pending?: boolean; disabled?: boolean; onPeer(): void; onDirect(): void;
  /** Cancel the pending route change and keep the current player. */
  onStay?(): void;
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

export function WatchPlaybackSettings({ receiving, originalPage, playback, children, audio, audioAvailable, timelineControls, overlaySettings, onOpenConnections }: {
  receiving?: WatchReceiving; originalPage: boolean; children?: ReactNode; overlaySettings?: ReactNode;
  timelineControls?: RefObject<HTMLDivElement | null>;
  audio?: ComponentProps<typeof AudioVolumeControl>; audioAvailable: boolean;
  playback?: { rate: number; rates: readonly number[]; disabled: boolean; onRate(rate: number): void };
  onOpenConnections?: () => void;
}) {
  const { t } = useCopy();
  const directSelected = receiving?.mode === "direct" && !originalPage;
  const stayOnPeer = receiving?.mode === "peer" ? receiving.onStay : undefined;
  const stayOnDirect = receiving?.mode === "direct" ? receiving.onStay : undefined;
  const id = useId(), trigger = useRef<HTMLSpanElement>(null), panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  return <span ref={trigger} className="c3-watch-settings"><Btn icon="settings" quiet title="playback.more" textTooltip popoverTarget={id} controls={id} expanded={open} />
    <TitledCard id={id} panel={panel} anchor={timelineControls ?? trigger} placement={{ phoneSheet: true, side: "above", align: "end" }} title={t("playback.more")}
      className="lr-playback-card lr-playback-settings c3-watch-receiving" onOpenChange={setOpen}>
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
        pressed={receiving.mode === "peer"} disabled={receiving.disabled || !stayOnPeer && (receiving.mode === "peer" || !receiving.peerAvailable || receiving.pending)}
        busy={receiving.pending && !stayOnPeer} onClick={stayOnPeer ?? receiving.onPeer} />
        : <small>{channelErrorPresentation(receiving.peerUnavailable, t).message}</small>)}
      {receiving.browserSource && <Btn icon="globe" quiet title="watch.forward.direct" cap="watch.forward.direct" pressed={directSelected}
        disabled={receiving.disabled || !stayOnDirect && (receiving.pending || directSelected && !receiving.failed)}
        busy={receiving.pending && !!stayOnPeer} onClick={stayOnDirect ?? receiving.onDirect} />}</>}
      {children}
      {(overlaySettings || onOpenConnections) && <PlaybackSettings reconnect={null} overlaySettings={overlaySettings} onOpenConnections={onOpenConnections && (() => {
        panel.current?.hidePopover();
        onOpenConnections();
      })} />}
    </TitledCard>
  </span>;
}

/** The session owns loading and playback; presentation only mounts its existing element. */
export function ChannelWatchVideo({ player, activityId, owned, paused, sharerBuffering, label, presentation, theaterMode, onToggleTheater, onPlayback, onResume, disabled, website, addressed = true, originalPageAvailable, originalPageUnavailable, onAppWatch, onFocusWindow, onOpenConnections, receiving, waitHelp, retryPending, automaticPlayback = true, nativeStage = false, actionFeedback, interaction = null, chatOverlay = true }: {
  player: WatchPlayer; activityId?: string; owned: boolean; paused: boolean; label: string; presentation: "full" | "thumbnail" | "background";
  sharerBuffering?: boolean;
  /** The room's messages cross this picture. Full screen always shows them. */
  chatOverlay?: boolean;
  theaterMode: boolean; onToggleTheater(): void; disabled: boolean;
  onPlayback(patch: Partial<Pick<WatchPlayback, "paused" | "position" | "rate">>): void; onResume(): void;
  website: boolean;
  /** False for a video its sharer sends without any address, such as one from their own device. */
  addressed?: boolean;
  originalPageAvailable: boolean; originalPageUnavailable?: string; onAppWatch?: () => void; onFocusWindow(): void;
  onOpenConnections?: () => void;
  receiving?: WatchReceiving;
  /** What a person can look up while no sender of the video is found. */
  waitHelp?: ReactNode;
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
  const snapshot = () => player.mediaState;
  const mediaState = useSyncExternalStore(player.subscribeMedia, snapshot, snapshot);
  const surface = player.presentation, embedded = surface.kind === "embed";
  const nativePage = surface.kind === "external" && nativeStage && presentation === "full" && !player.error &&
    window.piikMountWatchPage && player.media.page?.selectedCandidateId ? player.media.page : undefined;
  const pageId = nativePage?.separateWindow ? undefined : nativePage?.id;
  const native = useWatchPageSlot(pageId);
  const audioTracks = player.media.audioTracks?.() ?? [];
  const subtitleTracks = player.media.subtitleTracks?.() ?? [];
  const trackOptions = (tracks: readonly WatchTrack[]) => {
    const labels = tracks.map(track => [mediaLanguageLabel(track.language, lang) || track.name,
      audioChannelLabel(track.channels, t)].filter(Boolean).join(" · "));
    return tracks.map((track, index) => <option key={track.id} value={track.id}>{labels.filter(label => label === labels[index]).length > 1
      ? `${labels[index]} — ${track.name}` : labels[index]}</option>);
  };
  const resync = player.blockedReason === "local-seek" || !player.blocked && player.resyncAvailable;
  const outputFailed = useSyncExternalStore(playbackOutput.subscribe, () => playbackOutput.failedFor(player.video), () => false);
  const showOutputRecovery = outputFailed && !player.error && !player.blocked;
  // The room pauses the viewer while the sharer buffers. The local video may already have a picture.
  const waitingForSharer = sharerBuffering && presentation === "full" && surface.kind === "video";
  const waiting = (waitingForSharer || player.waitingForPicture) && !player.error && !player.blocked;
  // Ready audio-only media needs no video frame. Keep controls through later buffering.
  const beforePicture = surface.kind === "video" && player.waitingForPicture && !player.hasPresentedFrame;
  const nativeWaiting = native.mounted && waiting;
  const ownerPaused = player.video?.paused ?? mediaState?.paused ?? paused;
  const audioAvailable = player.media.audioAvailable?.() !== false;
  const [htmlMedia, setMedia] = useState({ position: 0, duration: 0, volume: 1, muted: false, rate: 1 });
  const live = mediaState?.live;
  const ended = live ? !live.active : player.ended;
  usePlaybackWakeLock(surface.kind !== "external" && player.hasUsablePicture
    && !player.blocked && !player.error && !ownerPaused && !ended ? surface.element : null, presentation);
  const media = player.video && !live ? htmlMedia : { position: mediaState?.position ?? 0, duration: mediaState?.duration ?? 0,
    rate: mediaState?.rate ?? 1, volume: htmlMedia.volume, muted: htmlMedia.muted };
  const listening = player.localListening;
  const silent = !!listening && (listening.muted || listening.volume === 0);
  const [soundFailure, setSoundFailure] = useState<WatchPlayer | null>(null);
  const seekStart = live?.seekable[0]?.[0] ?? 0, seekEnd = live?.seekable.at(-1)?.[1] ?? media.duration;
  const seekAvailable = seekEnd > seekStart && (!live || live.seekable.length > 0);
  const livePosition = live?.active ? live.syncPosition : null;
  const thumbnail = presentation === "thumbnail";
  // A failed video takes no command until a retry replaces it, and its own message already says so.
  const commandsDisabled = disabled || !!player.video && !!player.error && player.error !== "watch_update_failed";
  const waitingLabel = waitingForSharer ? "watch.sharerBuffering"
    : receiving?.connecting && !thumbnail ? "watch.forward.connecting"
    : player.buffering ? "watch.buffering" : "watch.waiting";
  const waitSince = useMemo(() => waiting && !showOutputRecovery ? performance.now() : undefined,
    [player, waiting, waitingForSharer, showOutputRecovery]);
  const longWait = useLongWait(waitSince);
  // Nothing bounds the wait for a plain video link. A retry that takes long can be pressed again.
  const [retriedAt, setRetriedAt] = useState(() => performance.now());
  // A playback change sent again ends with its answer or its deadline, so until then another press would do nothing.
  const retryLong = useLongWait(retryPending ? retriedAt : undefined), retrying = retryPending && (!retryLong || player.error === "watch_update_failed");
  // Before its first picture the player is empty, so the wait stands in it as a picture's wait does; a later one is a
  // line over the picture it holds.
  const emptyWait = waiting && !waitingForSharer && !player.buffering && !showOutputRecovery && !thumbnail;
  const peerWait = emptyWait && presentation === "full" && !owned
    && receiving?.mode === "peer" && receiving.connecting && !receiving.failed;
  const peerWaitGame = peerWait && !paused;
  const waitCaption = <>{t(waitingLabel)}{longWait && <> <small>{t("common.waitingLong")}{peerWaitGame && <WaitingGameInvite />}</small></>}</>;
  const showTimeline = !beforePicture && !embedded && !thumbnail && seekAvailable;
  const [seekPreview, setSeekPreview] = useState<number | null>(null);
  const timeline = useRef<HTMLInputElement>(null);
  // The room gets one position when the sharer lets go, however long they drag or hold a key.
  const seekHeld = useRef<"pointer" | { key: string; target: EventTarget | null; position: number } | null>(null);
  const actualPosition = Math.max(seekStart, Math.min(media.position, seekEnd || 1));
  const position = Math.max(seekStart, Math.min(seekPreview ?? media.position, seekEnd || 1));
  const seekTarget = (requested: number) =>
    live ? watchSeekPosition(requested, live.seekable, requested - actualPosition) : requested;
  const finishSeek = (requested: number | null) => {
    if (!seekHeld.current) return;
    seekHeld.current = null;
    setSeekPreview(null);
    if (requested !== null && owned && showTimeline && !commandsDisabled) onPlayback({ position: seekTarget(requested) });
  };
  const pressKey = useEffectEvent((event: KeyboardEvent) => {
    const onTimeline = event.target === timeline.current;
    if (event.defaultPrevented || isComposingOrAltGraph(event) || commandsDisabled || beforePicture || !onTimeline && event.target !== player.video
      || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const tenth = (seekEnd - seekStart) / 10;
    const steps: Record<string, number> = { ArrowLeft: -SEEK_KEY_SECONDS, ArrowRight: SEEK_KEY_SECONDS,
      ...onTimeline && { ArrowDown: -SEEK_KEY_SECONDS, ArrowUp: SEEK_KEY_SECONDS, PageDown: -tenth, PageUp: tenth, Home: -Infinity, End: Infinity } };
    const step = showTimeline ? steps[event.key] : undefined;
    if (step !== undefined) {
      const held = seekHeld.current;
      if (held === "pointer") return;
      // Presses and release can arrive before the next render.
      const next = Math.max(seekStart, Math.min((held?.position ?? actualPosition) + step, seekEnd));
      seekHeld.current = { key: event.key, target: event.target, position: next };
      setSeekPreview(next);
    } else if (event.code !== "Space") return;
    else if (!event.repeat) onPlayback({ paused: !ownerPaused });
    event.preventDefault();
  });
  const releaseKey = useEffectEvent((event: Event) => {
    const held = seekHeld.current;
    if (!held || held === "pointer") return;
    if (event.type === "keyup" && (event as KeyboardEvent).key !== held.key) return;
    if (event.type === "focusout" && event.target !== held.target) return;
    finishSeek(held.position);
  });
  useLayoutEffect(() => {
    seekHeld.current = null;
    setSeekPreview(null);
  }, [player, activityId, owned, showTimeline, commandsDisabled]);
  useEffect(() => {
    if (!owned || surface.kind === "embed") return;
    // The page's shortcuts listen on the document. Behind them, a key set for push-to-talk stays with push-to-talk.
    const listeners = new AbortController(), options = { signal: listeners.signal };
    window.addEventListener("keydown", pressKey, options);
    for (const event of ["keyup", "focusout", "blur"]) window.addEventListener(event, releaseKey, options);
    return () => listeners.abort();
  }, [owned, surface]);
  const liveOffset = Math.max(0, Math.round(seekEnd - position));
  const timeLabel = live ? t(live.active ? "watch.liveDelay" : "watch.liveRemaining", { seconds: String(liveOffset) })
    : `${formatMediaTime(position)} / ${formatMediaTime(media.duration || Number.NaN)}`;
  const timeReadout = live?.active ? `${t("watch.live")} −${formatMediaTime(liveOffset)}` : timeLabel;
  const { fullscreen, fullscreenFailed, toggleFullscreen } = useVideoFullscreen(player.video, player);
  useFullscreenTurn(player.video, fullscreen.active && !fullscreen.nativeActive);
  // Messages cross one picture, so only that one offers them.
  const overlaySession = surface.kind !== "external" && (chatOverlay || fullscreen.active) ? interaction : null;
  // A choice needs two ways: the browser itself, another viewer, or the webpage it plays in now.
  const receivingSettings = receiving && [receiving.browserSource, receiving.peerAvailable || receiving.mode === "peer", surface.kind === "external"]
    .filter(Boolean).length > 1 ? receiving : undefined;
  const openOriginal = !owned && website && originalPageAvailable ? onAppWatch : undefined;
  const settingsOriginal = !player.error && openOriginal;
  const showWindowAction = surface.kind === "external" && !!player.media.page && (thumbnail || native.mounted);
  const localControls = !!listening || !!player.video || !!receivingSettings || !!settingsOriginal || showWindowAction || owned && !embedded || !!overlaySession;
  // The controls hold Sync while this viewer is off the shared position, so they show for it and stay up with it.
  const hasControls = !beforePicture && (nativeWaiting || localControls || resync || !embedded && !thumbnail && !!mediaState);
  const playbackAdvice = owned ? "watch.failed" : "watch.viewerFailed";
  const failure = channelErrorCopy(player.error,
    receiving?.mode === "peer" ? "watch.forward.failed" : website && player.video ? "watch.browserFailed" : playbackAdvice);
  // Only the source form can ask for a URL. The player may reject a link after playback starts.
  if (failure?.code === "invalid_watch_url") failure.message = playbackAdvice;
  // Advice about a link, an original page or another receiving method means nothing to the viewer of a video that has none.
  if (failure && !owned && !addressed && ["watch.sourceUnplayable", "watch.forward.unsupported", "watch.forward.failed", "watch.viewerFailed", "watch.browserFailed"].includes(failure.message as string)) {
    failure.message = "watch.viewerUnplayable";
    failure.diagnosis = null;
  }
  // A file has no address and no original page. Its sharer chooses it, or another, again.
  if (failure && owned && player.media.localFile && player.error !== "watch_update_failed") {
    failure.message = player.error === "watch_media_decode_failed" ? "watch.file.unsupported" : "watch.file.unavailable";
    failure.diagnosis = null;
  }
  const showDiagnosis = presentation === "full" && !retryPending && !receiving?.pending ? failure?.diagnosis : null;
  const returnToSource = showDiagnosis && player.error === "watch_media_access_denied" && (owned && !!player.media.page || !!openOriginal);
  const picture = usePictureInPicture(player.video);
  const windowControls = player.video && {
    picture, canPlay: canEnterPictureInPicture(player.video, player.hasPresentedFrame),
    quiet: true, theaterMode, onToggleTheater, fullscreen, fullscreenFailed,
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
  const visibility = usePlaybackControlsVisibility(player.video, controls, beforePicture || thumbnail || player.blocked || resync || !!player.error || !!actionFeedback || seekPreview !== null);
  const subtitled = subtitleTracks.length > 0, controlsShown = hasControls && !visibility.hidden;
  useEffect(() => {
    if (subtitled && controlsShown && player.video && controls.current) return liftSubtitles(player.video, controls.current);
  }, [player, subtitled, controlsShown]);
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
    if (beforePicture || presentation !== "full" || surface.kind !== "video") return;
    return bindPlaybackGestures(surface.element, toggleFullscreen);
  }, [beforePicture, presentation, surface, toggleFullscreen]);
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
    const sync = () => setMedia({ position: video.currentTime, duration: Number.isFinite(video.duration) ? video.duration : 0,
      volume: video.volume, muted: localAudio.muted, rate: video.playbackRate });
    const events = ["timeupdate", "seeking", "durationchange", "volumechange", "ratechange", "loadeddata", "waiting"];
    for (const name of events) video.addEventListener(name, sync);
    sync();
    return () => { for (const name of events) video.removeEventListener(name, sync); };
  }, [player, localAudio]);
  const showWindowPanel = surface.kind === "external" && !thumbnail && !native.mounted;
  const windowCaption = t(owned ? "watch.inWindowSource" : "watch.inWindow");
  const syncAction = resync && <Btn icon="refresh" size="dense" title="watch.resync" cap="watch.resync" onClick={onResume} />;
  const resumeAction = player.blockedReason === "autoplay" ? <Btn icon="play" title="playback.play" cap="playback.play"
    size={showWindowPanel ? "compact" : undefined} onClick={onResume} /> : beforePicture && syncAction;
  // What the player says in its picture's place takes the picture's row above the controls, as a screen's wait does: a
  // wait, a failure and what can be done about it, a picture in another window. So does a play the browser held back,
  // over the picture it starts. Sync moves to the controls once the picture arrives.
  const message = !thumbnail && !embedded && !pageId && (surface.kind !== "external" && (waiting || showOutputRecovery)
    || showWindowPanel || !!player.error || !!resumeAction);
  const retryDownload = !owned && !player.error && receiving && player.video && !receiving.connecting &&
    (receiving.mode === "direct" ? receiving.browserSource && receiving.onDirect
      : receiving.peerAvailable && !receiving.peerUnavailable && receiving.onPeer);
  const retry = owned && (player.error === "watch_update_failed" || player.video && !player.media.localFile)
    ? () => { setRetriedAt(performance.now()); onResume(); } : retryDownload;
  const retryAction = retry && <Btn key="retry" icon="refresh" title="common.retry" cap="common.retry" size="compact"
    disabled={disabled || receiving?.disabled || receiving?.pending || retrying} busy={receiving?.pending || retrying} onClick={retry} />;
  const failureActions = player.error && !thumbnail ? [
    returnToSource && <Btn key="return" icon="window" title={owned ? "watch.openedPage" : "watch.openPage"}
      cap={owned ? "watch.openedPage" : "watch.openPage"} tone="primary" disabled={disabled || receiving?.pending}
      onClick={owned ? onFocusWindow : openOriginal} />,
    !owned && receiving?.mode === "direct" && receiving.browserSource && surface.kind !== "external" &&
      <Btn key="direct" icon="refresh" title="common.retry" cap="common.retry" size="compact" disabled={disabled || receiving.disabled || receiving.pending}
        busy={receiving.pending} onClick={receiving.onDirect} />,
    retryAction,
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
      {emptyWait && <WaitingGame picture key={player.presentationKey} canStart={peerWaitGame} />}
      {showOutputRecovery ? <div className="c3-frame-wait c3-watch-output">
        {thumbnail ? <span role="status">{t("voice.output.failed")}</span> : <PlaybackDeviceSelect />}
      </div> : <span className="c3-frame-wait" role="status">{!emptyWait && <BrandMark size={thumbnail ? 24 : 32} motion="loop" />}
        <span className="c3-screen-stage-caption">{waitCaption}{emptyWait && !longWait && <WaitingCaption />}</span></span>}
      {longWait && !waitingForSharer && !thumbnail && (retryAction || peerWait && waitHelp) && <div className="c3-monitor-wait-actions">
        {/* Until a sender is found there is nothing to ask again. */}
        {retryAction || waitHelp}
      </div>}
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
      {/* A player that never showed a picture draws its failure in the picture's place, as a screen does. */}
      {!thumbnail && !embedded && !player.hasPresentedFrame && <PictureComic kind="playback-failed" />}
      <PictureFailure error={failure} help={!!showDiagnosis} />
      {failureActions.length > 0 && <div className="c3-monitor-wait-actions">{failureActions}</div>}
    </div>
      : !showWindowPanel && resumeAction && <div className="c3-mini-message">{resumeAction}</div>}
    {(hasControls || actionFeedback) && <div ref={controls} className={`c3-mini-controls c3-watch-controls lr-media-toolbar lr-media-controls lr-media-overlay`} data-tooltip-controls="playback" role="group" aria-label={t("playback.controls")}>
      {actionFeedback}
      {showTimeline && <div className="c3-watch-timeline">
        {owned ? <RangeSlider ref={timeline} min={seekStart} max={seekEnd} step={WATCH_SEEK_STEP} value={position}
          aria-label={t("watch.seek")} disabled={commandsDisabled}
          aria-valuetext={timeLabel}
          bubble={at => live ? `−${formatMediaTime(Math.round(seekEnd - at))}` : formatMediaTime(at)}
          onPointerDown={event => {
            seekHeld.current = "pointer";
            try { event.currentTarget.setPointerCapture(event.pointerId); } catch {}
          }}
          onInput={event => {
            const requested = Number(event.currentTarget.value);
            if (seekHeld.current) setSeekPreview(requested);
            else onPlayback({ position: seekTarget(requested) });
          }}
          onPointerUp={event => finishSeek(Number(event.currentTarget.value))}
          onLostPointerCapture={event => finishSeek(Number(event.currentTarget.value))}
          onPointerCancel={() => finishSeek(null)} />
          : <progress className="lr-range" max={seekEnd - seekStart} value={position - seekStart}
            aria-label={t("watch.following")} aria-valuetext={timeLabel} />}
      </div>}
      {hasControls && <div className="c3-watch-actions">
        {!embedded && <div className="c3-watch-shared" role="group" aria-label={t(owned ? "watch.sharedControls" : "watch.following")}>
          {owned && <Btn icon={ownerPaused ? "play" : "pause"} quiet size="dense"
            title={ownerPaused ? "watch.play" : "watch.pause"} textTooltip disabled={commandsDisabled} onClick={() => onPlayback({ paused: !ownerPaused })} />}
          {!thumbnail && <div className="c3-watch-position" data-seeking={seekPreview !== null || undefined}>
            {nativeWaiting && <span className="c3-watch-status" role="status">
              <BrandMark size={16} motion="loop" />{waitCaption}
            </span>}
            {live && ended && <span className="c3-watch-status" role="status">{t("watch.ended")}</span>}
            {live?.active && !seekAvailable && <span className="c3-watch-status">{t("watch.live")}</span>}
            {(!live || seekAvailable) && <span className="c3-watch-time">{live ? timeReadout : <><strong>{formatMediaTime(position)}</strong>{` / ${formatMediaTime(media.duration || Number.NaN)}`}</>}</span>}
          </div>}
          {owned && livePosition !== null && <Btn icon="arrowRight" quiet size="dense" title="watch.goLive" textTooltip
            disabled={commandsDisabled} onClick={() => onPlayback({ position: livePosition, paused: false })} />}
        </div>}
        {syncAction && <span className="c3-watch-resync lr-media-overlay">{syncAction}</span>}
        {soundFailure === player && <small className="c3-settings-error" role="alert">{t("playback.volumeFailed")}</small>}
        {localControls && <div className="c3-watch-local">
          {listening && audioAvailable &&
            <Btn icon={silent ? "speakerOff" : "speaker"} quiet size="dense" title={silent ? "playback.unmute" : "playback.mute"} textTooltip
              onClick={() => setSound({ ...(listening?.volume === 0 && { volume: 1 }), muted: !silent })} />}
          {localVolume && !thumbnail && <span className="c3-watch-inline-volume">
            <AudioVolumeControl {...localVolume} compact />
          </span>}
          {!thumbnail && overlaySession && <RoomChatToggle />}
          <WatchPlaybackSettings originalPage={surface.kind === "external"} receiving={receivingSettings} audio={localVolume} audioAvailable={audioAvailable}
            timelineControls={showTimeline ? controls : undefined} onOpenConnections={onOpenConnections}
            overlaySettings={overlaySession && <RoomChatOverlayDetails />}
            playback={owned && !embedded ? { rate: media.rate, rates: player.media.playbackRates?.() ?? [0.5, 0.75, 1, 1.25, 1.5, 2], disabled: commandsDisabled,
              onRate: rate => onPlayback({ rate }) } : undefined}>
            {volumeLocked && audioAvailable && <p>{t("playback.deviceVolume")}</p>}
            {settingsOriginal && <Btn icon="window" quiet title="watch.openPage" cap="watch.openPage" size="compact"
              disabled={disabled || receiving?.disabled || receiving?.pending} onClick={settingsOriginal} />}
            {(surface.kind === "embed" || surface.kind === "external") && <small>{t("voice.output.external")}</small>}
            {audioTracks.length > 1 && <label className="c3-watch-audio"><span>{t("watch.audioTrack")}</span>
              <select className="lr-select" aria-label={t("watch.audioTrack")} value={audioTracks.find(track => track.selected)?.id ?? ""}
                onChange={event => player.media.selectAudioTrack?.(Number(event.target.value))}>
                {trackOptions(audioTracks)}
              </select></label>}
            {subtitleTracks.length > 0 && <label className="c3-watch-audio"><span>{t("watch.subtitles")}</span>
              <select className="lr-select" aria-label={t("watch.subtitles")} value={subtitleTracks.find(track => track.selected)?.id ?? ""}
                onChange={event => player.media.selectSubtitleTrack?.(event.target.value ? Number(event.target.value) : null)}>
                <option value="">{t("watch.subtitles.off")}</option>
                {trackOptions(subtitleTracks)}
              </select></label>}
            {owned && player.media.page && surface.kind !== "external" && <Btn icon="window" quiet title={player.video ? "watch.openedPage" : "watch.focusWindow"}
              cap={player.video ? "watch.openedPage" : "watch.focusWindow"} onClick={onFocusWindow} />}
          </WatchPlaybackSettings>
          {showWindowAction && <Btn icon="window" quiet title="watch.focusWindow" textTooltip onClick={onFocusWindow} />}
          {windowControls && <PlaybackWindowControls {...windowControls} timelineControls={showTimeline ? controls : undefined} />}
        </div>}
      </div>}
    </div>}
  </div>;
}
