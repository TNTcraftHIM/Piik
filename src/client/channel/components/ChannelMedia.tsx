import { WaitingGame, WaitingGameInvite } from "../../components/living/WaitingGame";
import { receivePreparationLabel, receiveRouteLabel, type ScreenStageStatus } from "../presentation";
import { useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Btn, RangeSlider } from "../../components/living/primitives";
import { BrandMark } from "../../components/living/BrandMark";
import { WaitingCaption } from "../../components/living/WaitingStatus";
import { Comic, type ComicKind } from "../../components/living/Comic";
import { PlaybackControlsReveal } from "../../components/living/PlaybackControlsReveal";
import { PlaybackWindowControls } from "../../components/living/PlaybackWindowControls";
import { AudioVolumeControl } from "../../components/living/AudioVolumeControl";
import { PlaybackSettings } from "../../components/living/PlaybackSettings";
import { RoomChatOverlay, RoomChatOverlayDetails, RoomChatToggle } from "../../components/living/RoomChatOverlay";
import type { RoomInteractionSession } from "../../lib/room-interactions";
import { debugEvent, debugSample, registerDebugCollector } from "../../lib/debug";
import { useVideoRotation } from "../../components/living/use-video-rotation";
import { PlaybackControlsAttention, usePlaybackControlsVisibility } from "../../components/living/use-playback-controls-visibility";
import { useHostPreviewPlayback } from "../../components/living/use-host-preview-playback";
import { usePlaybackWakeLock } from "../../components/living/use-playback-wake-lock";
import { usePictureInPicture } from "../../components/living/use-picture-in-picture";
import { bindPlaybackGestures } from "../../components/living/playback-gestures";
import { useFullscreenTurn, useVideoFullscreen, videoFullscreenState } from "../../components/living/video-fullscreen";
import { ViewerAudio, type ViewerAudioSnapshot, type VoicePlaybackContext } from "../../media/viewer-audio";
import { observeScreenAudio, observeScreenPlayback } from "../../media/screen-audio";
import { observeDebugPlayback } from "../../lib/debug-webrtc";
import { observeCompositedVideoFrame, supportsVideoFrameCallbacks } from "../../media/video-frame-proof";
import { keepPlaying, liveSound } from "../../media/live-sound";
import { elementPlaybackError, liveAudioTrack, playbackErrorFields, playbackFailure, type ScreenPlaybackError } from "../../media/viewer-playback";
import { readRoomPreferences, saveRoomPreferences } from "../../lib/room-preferences";
import type { VideoFit, VideoRotation, VideoSize } from "../../media/video-geometry";
import type { ChannelActions, ChannelScreenInput } from "../types";
import type { SourceSound } from "../source-following";
import { useCopy } from "../../ui/copy";
import { BRIEF_LOSS_MS, useLongWait } from "../../ui/long-wait";
import { Glyph } from "../../ui/icons";
import { late } from "../../ui/late";
import "../../components/living/remote-control.css";
import "../../components/living/remote-pad.css";
import type { InputTransport } from "../../remote-control/input-route";
import "./channel-media.css";
import { GuideLink } from "../../components/GuideLink";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import type { ChannelErrorInput } from "../../ui/error-presentation";
import type { VoiceRendering } from "../use-voice-playback";
import { TitledCard } from "../../components/living/TitledCard";

// The session asks for the current state when it attaches, so it misses nothing by arriving after the picture.
const RemoteControl = late(() => import("../../components/living/RemoteControl").then(module => module.RemoteControl),
  ({ failed, retry, channel }) => failed && channel ? <Btn icon="mouse" title="remote.retryLoad" textTooltip onClick={retry} /> : null);

export function observeChannelInputFrame(element: HTMLVideoElement, stream: MediaStream, negotiatedFlowId: string | undefined, frame: () => void) {
  return observeCompositedVideoFrame(element, stream, () => {
    if (negotiatedFlowId) debugEvent("channel", "first-composited-frame", { flowId: negotiatedFlowId });
    frame();
  });
}

// A replacement can reuse the same flow and MSID while the old layer holds its last frame.
const streamKeys = new WeakMap<MediaStream, number>();
let nextStreamKey = 0;
function streamKey(stream: MediaStream): number {
  const key = streamKeys.get(stream);
  if (key !== undefined) return key;
  streamKeys.set(stream, ++nextStreamKey);
  return nextStreamKey;
}

// pause() changes the element immediately, but its event can arrive after a playback error.
const pausedPictures = new WeakSet<HTMLVideoElement>();
function pausePicture(element: HTMLVideoElement) {
  pausedPictures.add(element);
  element.pause();
}

function ChannelVideoInput({ input, sourcePaused, backgroundPaused, localSource, negotiatedFlowId, visible, held, interactive, label, fit, rotation, register, bindAudio, frame, issue, playing, fullscreen }: {
  input: ChannelScreenInput; localSource: boolean; negotiatedFlowId?: string; visible: boolean; interactive: boolean; label: string; fit: VideoFit; rotation: VideoRotation;
  /** This layer left the live inputs and holds its last frame. */
  held: boolean; sourcePaused: boolean; backgroundPaused: boolean;
  bindAudio(element: HTMLVideoElement): void;
  register(input: ChannelScreenInput, element: HTMLVideoElement | null): boolean;
  frame(input: ChannelScreenInput, element: HTMLVideoElement, composited: boolean): void;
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
  const isHeld = useEffectEvent(() => held);
  const suspended = useEffectEvent(() => backgroundPaused);
  const publisherPaused = useEffectEvent(() => sourcePaused);
  const deferred = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (!sourcePaused) deferred.current?.();
  }, [sourcePaused]);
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
    setNaturalSize(undefined);
    let generation = 0, stop = () => {}, stopAudio = () => {};
    let current = input.stream;
    const load = (stream: MediaStream) => {
      stop();
      const attempt = ++generation;
      setComposited(false);
      frame(input, element, false);
      current = stream;
      element.srcObject = stream;
      stopAudio();
      if (stream !== input.stream) stopAudio = observeScreenAudio(stream, () => bindAudio(element));
      stop = observeChannelInputFrame(element, stream, negotiatedFlowId, () => {
        setComposited(true); frame(input, element, true);
      });
      if (!pausedPictures.has(element) && !suspended()) void element.play().catch(error => {
        if (attempt === generation && element.srcObject === stream && !element.error) issue(input, element, error);
      });
    };
    // Chromium can report a failed sound output as a live stream decode error.
    // If the picture fails on its own, report it through the normal recovery path.
    const restart = () => {
      deferred.current = null;
      const error = element.error;
      if (!error || element.srcObject !== current) return;
      const audible = error.code === 3 && !!liveAudioTrack(current);
      // A layer that left keeps its last frame, which a new load would lose.
      if (isHeld() || (pausedPictures.has(element) && !suspended())) {
        if (audible && sound) liveSound.broken(element);
        return;
      }
      if (!audible || !current.getVideoTracks().some(t => t.readyState === "live")) {
        issue(input, element, error, elementPlaybackError(error));
        return;
      }
      if (publisherPaused()) { deferred.current = restart; return; }
      if (sound) sound.broken();
      else load(new MediaStream(input.stream.getVideoTracks()));
    };
    // A local preview is muted and plays the captured tracks, which use another output.
    const sound = localSource ? undefined : keepPlaying(element, input.stream, load);
    // An error pauses the element as well, and a new load can overtake that event. A pause of its own lasts without an error.
    // Firefox also pauses a picture whose stream ended.
    const onPause = () => { if (element.paused && !element.error && !element.ended) pausedPictures.add(element); };
    const onPlay = () => { if (!element.paused) pausedPictures.delete(element); };
    const listeners = { pause: onPause, play: onPlay, loadedmetadata: () => sound?.ready(), error: restart };
    for (const [event, listener] of Object.entries(listeners)) element.addEventListener(event, listener);
    load(input.stream);
    const stopDebug = observeDebugPlayback(element, () => ({
      source: "screen", role: localSource ? "local-preview" : "remote-presentation", ...(negotiatedFlowId ? { flowId: negotiatedFlowId } : {}),
      selected: element.dataset.selected === "true",
      presentedFrame: element.dataset.composited === "true",
    }));
    return () => {
      deferred.current = null;
      generation++; sound?.leave(); stopAudio(); stop(); stopDebug();
      for (const [event, listener] of Object.entries(listeners)) element.removeEventListener(event, listener);
      element.muted = true; element.pause(); element.srcObject = null;
    };
  }, [input.flowId, input.stream, localSource, negotiatedFlowId, bindAudio, frame, issue]);
  return <video ref={attach} playsInline muted inert={!interactive} data-picture-fit={fit} style={{ aspectRatio: heldSize && `${heldSize.width} / ${heldSize.height}` }} aria-label={visible ? label : undefined} aria-hidden={!visible}
    data-flow-id={input.flowId} data-selected={visible} data-composited={composited} data-held-fit={heldSize && fit}
    tabIndex={visible ? 0 : -1} onResize={event => {
      const { videoWidth: width, videoHeight: height } = event.currentTarget;
      if (width && height) setNaturalSize({ width, height });
    }} onPlay={() => playing(input, false)} onPause={() => playing(input, true)}
    onEnded={() => playing(input, true)}
    onKeyDown={event => {
      if (visible && ref.current && event.code === "Space") {
        event.preventDefault();
        const element = event.currentTarget;
        if (element.error) element.load();
        if (element.paused) {
          pausedPictures.delete(element);
          void element.play().catch(error => issue(input, element, error));
        } else pausePicture(element);
      }
    }} />;
}

/** A failed picture operation stays with its picture until its owner clears it or it is dismissed. The help names its
 *  guide only where the picture is shown whole. */
export function PictureFailure({ error, help = true, reveal, onDismiss }: { error: ChannelErrorInput; help?: boolean; reveal?: boolean; onDismiss?(): void }) {
  const row = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (reveal) row.current?.scrollIntoView({ block: "nearest" });
  }, [reveal]);
  return <div ref={row} className="c3-picture-failure">
    <ChannelSettingsError error={error} showHelp={help} />
    {onDismiss && <Btn icon="x" title="notice.dismiss" textTooltip size="dense" quiet onClick={onDismiss} />}
  </div>;
}

/** The one illustration of a picture box that has no picture. The stylesheet shows it where the box is wide enough, in place of the glyph that follows it. */
export function PictureComic({ kind }: { kind: ComicKind }) {
  return <span className="c3-picture-comic"><Comic kind={kind} theme="stage" size={220} /></span>;
}

/** A retry can have a connected peer while the picture still waits for capacity. */
export function screenWaitStep(stage?: ScreenStageStatus) {
  return stage?.waitingForCapacity ? "routing" : stage?.step;
}

/** The drawing of the step a watched screen is waiting at. */
export function screenStageComic(stage: ScreenStageStatus): ComicKind | undefined {
  switch (screenWaitStep(stage)) {
    case "requesting": case "routing": return "signal-connecting";
    case "connecting": case "connected": return stage.peer === "site" ? "connecting-sfu"
      : stage.peer && (stage.peer.sharer ? "connecting-p2p" : "connecting-friend");
    case "ready": return undefined;
  }
}

/** Whether a watched screen is waiting at a step where a round of the waiting game may start. */
export function screenStageHoldsGame(stage?: ScreenStageStatus): boolean {
  const step = screenWaitStep(stage);
  return step === "routing" || step === "connecting";
}

export function useScreenStageLongWait(stage?: ScreenStageStatus): boolean {
  const since = useMemo(() => stage?.since ?? performance.now(), [stage?.step, stage?.since]);
  return useLongWait(!stage || stage.step === "ready" || stage.waitingForCapacity ? undefined : since);
}

/** The words of a wait for a picture: its literal step, and under it what is known of the route, the slow line, or
 *  until then the waiting line where `playful` gives it room. The slow line offers the game where the wait holds it. */
export function ScreenStageCaption({ stage, playful = false, game = false }: { stage: ScreenStageStatus; playful?: boolean; game?: boolean }) {
  const { t } = useCopy();
  const slow = useScreenStageLongWait(stage);
  if (stage.waitingForCapacity) return <span className="c3-screen-stage-caption">{t("screen.waitingForCapacity")}</span>;
  if (stage.step === "ready") return null;
  const label = receiveRouteLabel(t, stage.step, stage.peer)
    ?? t(stage.step === "connected" ? "screen.stage.connected" : "screen.connectingPicture");
  // Until a wait turns slow the slow line keeps its place, so it arrives without moving the words or the actions beside them.
  const udp = receivePreparationLabel(t, stage.peer, stage.udpPreparation);
  const second = udp ? <small>{udp}</small> : playful && !slow ? <WaitingCaption />
    : <small key={slow ? "slow" : "later"} data-later={!slow || undefined} aria-hidden={!slow || undefined}>{t("screen.stage.slow")}{game && slow && <WaitingGameInvite />}</small>;
  // A new step brings its own words; the waiting line beside them runs on.
  return <span className="c3-screen-stage-caption"><span key={stage.step} className="c3-screen-stage-step">{label}</span><br />{second}</span>;
}

export function ChannelVideo({ stream, returning, waitingStatus, owned, localSource, sourcePaused = false, waitingGame = false, waitActions, unavailableMessage, stage, label, presentation = "full", inputs, onPresentation, input, interaction = null, onPlaybackSettings, onOpenConnections, onRetryPicture, retryAvailable = true, failure, clearFailure, sound, onSound, chatOverlay = true, theaterMode, onToggleTheater }: {
  /** The selected stream; a remote picture may have only an unselected candidate for a moment. An empty list of inputs
   *  keeps the last frame. Without a stream or a list the share has no picture: the frame goes and the player stays, so
   *  full screen, theater and rotation outlast the gap. */
  stream?: MediaStream; owned: boolean; localSource: boolean; label: string; inputs?: readonly ChannelScreenInput[];
  /** A lost picture is on its way back, so its last frame stands in for it until the loss outlasts BRIEF_LOSS_MS. */
  returning?: boolean;
  /** What stands in the picture's place while the share is paused, failed or a small tile's wait. */
  waitingStatus?: ReactNode;
  presentation?: "full" | "thumbnail" | "background"; sourcePaused?: boolean; stage?: ScreenStageStatus;
  /** The wait for this picture's first frame shows the waiting game's figure. */
  waitingGame?: boolean;
  /** What the person can do about that wait, set with its words. */
  waitActions?: ReactNode;
  unavailableMessage?: string;
  input?: InputTransport;
  onPlaybackSettings(trigger: HTMLButtonElement): void;
  onOpenConnections?(): void;
  onRetryPicture?(): void; retryAvailable?: boolean;
  /** The last watch or retry failure of this picture; a composited picture ends it. */
  failure?: ChannelErrorInput; clearFailure?(): void;
  /** Where the sound starts, and each change of it. */
  sound?: SourceSound; onSound?(sound: SourceSound): void;
  interaction?: RoomInteractionSession | null;
  /** The room's messages cross this picture. Full screen always shows them. */
  chatOverlay?: boolean;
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
  const [remoteControlEnabled, setRemoteControlEnabled] = useState(false);
  const output = useRef<ViewerAudio | null>(null);
  const [blocked, setBlocked] = useState(false);
  const [browserUpdateRequired, setBrowserUpdateRequired] = useState(false);
  const [ready, setReady] = useState(false);
  // Remote control's code would share the line with the first picture, so it waits for that. It then stays through later waits.
  const [controllable, setControllable] = useState(false);
  const currentPicture = ready && !!selected && shown(selected) && (!input?.route || input.route.flowId === selected.flowId);
  if (!controllable && !owned && input && currentPicture) setControllable(true);
  // A layer that has left the live inputs holds its last frame, which must not look live for longer than a brief loss.
  const lost = !!displayed && (inputs ? !inputs.some(shown) : !stream);
  const lasting = useLongWait(useMemo(() => lost ? performance.now() : undefined, [lost]), BRIEF_LOSS_MS);
  const brief = lost && ready && !!returning && !lasting;
  const withdrawn = !stream && !inputs && !brief;
  const held = lost && !withdrawn;
  const [paused, setPaused] = useState(true);
  const [streamHasAudio, setStreamHasAudio] = useState(false);
  const [audio, setAudio] = useState<ViewerAudioSnapshot>({ level: 1, muted: false, ...sound, boostAvailable: true });
  const box = useRef<HTMLDivElement>(null);
  const nativeRequested = useRef(false);
  useLayoutEffect(() => { nativeRequested.current = false; }, [activeVideo, displayed]);
  const { fullscreen, fullscreenFailed, toggleFullscreen } = useVideoFullscreen(activeVideo, displayed, {
    box,
    onChange(state, event) {
      if (state.nativeActive || event?.type.startsWith("webkit")) nativeRequested.current = false;
      if (state.nativeActive) output.current?.useNativeControls();
    },
    onFailure() {
      nativeRequested.current = false;
      changeConsumer(value => value + 1);
    },
  });
  const current = useRef({ displayed, inputs, onPresentation });
  current.current = { displayed, inputs, onPresentation };
  const { t } = useCopy();
  const hasAudio = !localSource && streamHasAudio;
  // Without a picture nothing is known about the share's sound.
  const noAudio = !!activeVideo && !hasAudio && !brief;
  const silent = audio.muted || audio.level === 0;
  // A picture the person muted says so. Its sound is lost only where they expect to hear it.
  const soundLost = useSyncExternalStore(liveSound.subscribe, () => liveSound.lost, () => false) && hasAudio && !silent;
  const volumeTitle = noAudio ? "playback.noAudio" : "playback.volume";
  // The gear on a person's own picture is the share's, so what this page does with the preview goes by its own name and mark.
  const pictureSettings = owned ? "host.preview" : "playback.more";
  const playbackRef = useMemo(() => ({ current: activeVideo }), [activeVideo]);
  const picture = usePictureInPicture(activeVideo);
  const previewHeld = useHostPreviewPlayback(activeVideo, owned ? displayed?.stream ?? null : null, previewAutoPause, localSource) && !blocked && !failure;
  const previewSuspended = previewHeld && !sourcePaused;
  useLayoutEffect(() => { if (presentation === "background") picturePanel.current?.hidePopover(); }, [presentation]);
  const visibility = usePlaybackControlsVisibility(activeVideo, controls, blocked || !ready || soundLost);
  const register = useCallback((input: ChannelScreenInput, element: HTMLVideoElement | null) => {
    if (element && !supportsVideoFrameCallbacks(element)) {
      setBrowserUpdateRequired(true);
      return false;
    }
    if (element) consumers.current.set(input.stream, { element, composited: false });
    else consumers.current.delete(input.stream);
    return true;
  }, []);
  // The source tells us what can return. Only the tracks on the displayed layer may reach the gain graph.
  const bindAudio = useCallback((element: HTMLVideoElement) => {
    if (ref.current === element) output.current?.bind(element.srcObject as MediaStream | null);
  }, []);
  const frame = useCallback((input: ChannelScreenInput, element: HTMLVideoElement, composited: boolean) => {
    const consumer = consumers.current.get(input.stream);
    if (consumer?.element !== element) return;
    if (consumer.composited === composited) return;
    consumer.composited = composited;
    if (!composited && current.current.inputs?.some(value => !value.selected && value.flowId === input.flowId && value.stream === input.stream))
      current.current.onPresentation?.(input.flowId, input.stream, "waiting");
    changeConsumer(value => value + 1);
  }, []);
  const issue = useCallback((input: ChannelScreenInput, element: HTMLVideoElement, error: unknown, playbackError?: ScreenPlaybackError) => {
    const failure = playbackFailure(error);
    if (!failure || consumers.current.get(input.stream)?.element !== element) return;
    const state = current.current;
    const displayed = state.displayed?.flowId === input.flowId && state.displayed.stream === input.stream;
    if (displayed) setBlocked(true);
    else if (failure === "autoplay-blocked" && pausedAway.current) { pausedAway.current = "no frame"; changeConsumer(value => value + 1); }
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
    pausedPictures.delete(element);
    output.current?.resume();
    if (element.error) element.load();
    void element.play().then(() => {
      if (ref.current === element && consumers.current.get(displayed.stream)?.element === element) setBlocked(false);
    }).catch(error => issue(displayed, element, error));
  };
  const togglePlayback = () => { if (ref.current?.paused) play(); else if (ref.current) pausePicture(ref.current); };
  const closePictureSettings = () => {
    picturePanel.current?.hidePopover();
    pictureTrigger.current?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
  };
  const fullscreenToggle = () => {
    const element = activeVideo;
    if (!element && !box.current) return;
    const state = videoFullscreenState(element, box.current);
    if (!state.active && !state.ready) return;
    const container = Boolean(document.fullscreenEnabled && box.current?.requestFullscreen);
    const candidate = inputs?.find(input => !input.selected);
    if (!state.active && !container) {
      if (candidate?.switchReady) return;
      nativeRequested.current = true;
      if (candidate) onPresentation?.(candidate.flowId, candidate.stream, "waiting");
    }
    toggleFullscreen();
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
  useFullscreenTurn(activeVideo, fullscreen.active && !fullscreen.nativeActive, pictureRotation, () => setPictureRotation(0), box);
  // A pause of this person's outlasts the time in which the source has no picture at all.
  const pausedAway = useRef<false | "awaits frame" | "no frame">(false);
  useLayoutEffect(() => {
    if (withdrawn) {
      if (ref.current) pausedAway.current = pausedPictures.has(ref.current) && "awaits frame";
      output.current?.dispose();
      output.current = null;
      ref.current = null;
      setDisplayed(undefined);
      setActiveVideo(null);
      setStreamHasAudio(false);
      setReady(false);
      setBlocked(false);
      setBrowserUpdateRequired(false);
      return;
    }
    if (!selected) return;
    const binding = consumers.current.get(selected.stream);
    if (!binding) return;
    const swapping = !shown(selected);
    // A picture that returns paused first needs a frame to stand still on, unless the browser refuses to play it.
    if ((displayed || pausedAway.current === "awaits frame") && swapping && !binding.composited) return;
    // Only remote playback owns a listening output, even when the video stays.
    if (ref.current !== binding.element || Boolean(output.current) !== !localSource) {
      const previous = ref.current, listening = output.current;
      const saved = listening?.snapshot ?? audio;
      const refused = pausedAway.current === "no frame";
      const keepPaused = previous ? pausedPictures.has(previous) || previous.paused && !previous.ended && !previous.error : !!pausedAway.current;
      pausedAway.current = false;
      listening?.setMuted(true);
      listening?.dispose();
      if (previous) previous.muted = true;
      const element = binding.element;
      if (keepPaused && !owned) pausePicture(element);
      element.volume = Math.min(saved.level, 1); element.muted = true;
      const nextAudio = localSource ? null : new ViewerAudio(element, setAudio);
      nextAudio?.bind(element.srcObject as MediaStream | null); nextAudio?.setLevel(saved.level); nextAudio?.setMuted(saved.muted);
      if (localSource) setAudio(saved);
      output.current = nextAudio; ref.current = element;
      setActiveVideo(element); setPaused(owned ? element.paused : keepPaused); setBlocked(refused);
      if (previous !== element) previous?.pause();
    }
    setReady(binding.composited);
    if (swapping) setDisplayed(selected);
    else if (binding.composited && binding.element.dataset.selected === "true" && !("localDisplayKey" in selected)) {
      onPresentation?.(selected.flowId, selected.stream, "shown");
    }
  }, [withdrawn, selected?.flowId, selected?.stream, displayed?.flowId, displayed?.stream, consumerVersion, owned, localSource, onPresentation]);
  useEffect(() => {
    if (!activeVideo || !displayed) return;
    const selectedStream = displayed.stream;
    return observeScreenPlayback(selectedStream, tracks => {
      if (ref.current !== activeVideo) return;
      setStreamHasAudio(tracks.length > 0);
      if (activeVideo.srcObject === selectedStream) bindAudio(activeVideo);
    });
  }, [activeVideo, displayed?.stream, bindAudio]);
  useEffect(() => () => { output.current?.dispose(); output.current = null; ref.current = null; }, []);
  useEffect(() => { onSound?.({ level: audio.level, muted: audio.muted }); }, [audio.level, audio.muted]);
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
  usePlaybackWakeLock(!owned && !localSource && !waitingForFrame && !sourcePaused && !blocked && !failure
    ? activeVideo : null, presentation);
  // A held frame is a picture: its status stays a line over it.
  const comic = !interactive || ready || held || failure ? undefined
    : sourcePaused ? "host-paused" : stage && screenStageComic(stage);
  const game = waitingGame && !blocked && !sourcePaused && !held && !ready && !failure;
  const playBlocked = blocked && !sourcePaused && !thumbnail;
  const showWaitActions = !blocked && !sourcePaused
    && (held || Boolean(failure) || !ready && (unavailableMessage || waitingGame || Boolean(stage && stage.step !== "ready")));
  const playbackHelp = pictureOpen && !owned && !localSource && <div className="c3-playback-help">
    {noAudio && <p className="c3-playback-help-note">{t("playback.noAudio")}</p>}
    <div className="c3-playback-help-links">
      <GuideLink topic="noSound" />
      <GuideLink topic="pictureQuality" />
    </div>
  </div>;
  // A status in the picture's place leaves only the ways out of theater and full screen to the toolbar, which else keeps
  // its row empty, so the status and its buttons stand where the wait had them.
  const instead = !brief && waitingStatus;
  // Messages cross one picture, so only that one offers them.
  const overlaySession = chatOverlay || fullscreen.active ? interaction : null;
  const controlsNeeded = !instead || theaterMode || fullscreen.active;
  return <div ref={box} className="c3-video c3-mini-player" data-tooltip-player data-message={game || playBlocked || !!instead || undefined} data-controls-hidden={visibility.hidden} data-thumbnail={thumbnail || undefined} inert={presentation === "background"}>
    {rendered.map(input => <ChannelVideoInput key={`${input.flowId}:${streamKey(input.stream)}`} input={input} localSource={localSource} visible={shown(input)} held={held && shown(input)}
      sourcePaused={sourcePaused} backgroundPaused={previewHeld && shown(input)}
      negotiatedFlowId={"localDisplayKey" in input ? undefined : input.flowId}
      interactive={interactive} label={label} fit={pictureFit} rotation={pictureRotation} register={register} bindAudio={bindAudio} frame={frame} issue={issue} playing={playing} fullscreen={fullscreenToggle} />)}
    <RoomChatOverlay session={overlaySession} visible={interactive && ready && !blocked && !paused && !sourcePaused} />
    {!brief && (waitingStatus || (browserUpdateRequired ? <div className="c3-mini-message"><PictureFailure error="browser_update_required" /></div>
      : previewSuspended ? <div className="c3-mini-message" data-preview-paused>
        <span className="c3-frame-wait" role="status"><Glyph name="eyeOff" size={18} />{t("host.previewPausedInBackground")}</span>
      </div> : (sourcePaused || !blocked && (waitingForFrame || failure)) && <div className="c3-mini-message" data-source-paused={sourcePaused || undefined}>
      {game && <WaitingGame picture canStart={screenStageHoldsGame(stage)}>{comic && <PictureComic kind={comic} />}</WaitingGame>}
      {waitingForFrame && !sourcePaused && unavailableMessage
        ? <div className="c3-picture-failure"><span className="c3-settings-error" role="status">{unavailableMessage}</span></div>
        : (sourcePaused || waitingForFrame) && <span className="c3-frame-wait" role="status">
        {!game && <>{comic && <PictureComic kind={comic} />}{sourcePaused ? <Glyph name="pause" size={24} /> : <BrandMark size={32} motion="loop" />}</>}
        {sourcePaused ? t("host.pauseNotice") : stage && stage.step !== "ready" ? <ScreenStageCaption stage={stage} playful={game} game={game && screenStageHoldsGame(stage)} /> : t("screen.waitingPicture")}</span>}
      {failure && <PictureFailure error={failure} onDismiss={clearFailure} />}
      {showWaitActions && waitActions}
    </div>))}
    {playBlocked && <div className="c3-mini-message"><Btn icon="play" title="playback.play" cap="playback.play"
      onClick={play} /></div>}
    <div id={controlsId} ref={controls} data-idle={!controlsNeeded || undefined} className="c3-mini-controls lr-media-toolbar lr-media-overlay lr-media-controls" data-tooltip-controls="playback" role="group" aria-label={t("playback.controls")}>
      {!owned && <Btn icon={paused ? "play" : "pause"} title={paused ? "playback.play" : "playback.pause"} quiet
        textTooltip disabled={!activeVideo} onClick={togglePlayback} />}
      {!localSource && <>
        <Btn icon={noAudio || silent ? "speakerOff" : "speaker"} quiet
          title={noAudio ? "playback.noAudio" : soundLost ? "playback.soundLost" : silent ? "playback.unmute" : "playback.mute"}
          textTooltip hintTone={noAudio || soundLost ? "warn" : undefined}
          disabled={!hasAudio}
          onClick={() => {
            liveSound.retry();
            if (soundLost) return;
            if (audio.level === 0) output.current?.setLevel(1);
            output.current?.setMuted(!silent);
          }} />
        {!thumbnail && <span className="c3-mini-volume"><RangeSlider min={0} max={audio.boostAvailable ? 2 : 1} step={0.05} value={noAudio ? 0 : audio.level}
          rest={1} bubble={`${Math.round(audio.level * 100)}%`}
          disabled={!hasAudio} aria-label={t(volumeTitle)} aria-valuetext={noAudio ? t("playback.noAudio") : `${Math.round(audio.level * 100)}%`}
          onChange={event => {
            const level = Number(event.currentTarget.value);
            output.current?.setLevel(level); output.current?.setMuted(false);
          }} /></span>}
      </>}
      <span className="c3-mini-space" />
      {overlaySession && <RoomChatToggle />}
      {!owned && controllable && <PlaybackControlsAttention.Provider value={visibility.setAttention}>
        <RemoteControl channel={input ?? null} videoRef={playbackRef} available={interactive && !sourcePaused && currentPicture}
        pictureFit={pictureFit} pictureRotation={pictureRotation} touchMode={remoteTouchMode}
        immersive={theaterMode || fullscreen.active} onToggleImmersive={onToggleTheater}
        onAvailableChange={setRemoteControlEnabled} />
      </PlaybackControlsAttention.Provider>}
      <span ref={pictureTrigger} className="lr-playback-more"><Btn icon={owned ? "tv" : "settings"} quiet title={pictureSettings} textTooltip
        popoverTarget={pictureId} controls={pictureId} expanded={pictureOpen} /></span>
      <TitledCard id={pictureId} panel={picturePanel} anchor={pictureTrigger} placement={{ phoneSheet: true, align: "center", maxHeight: 540, minVisibleHeight: 460 }}
        title={t(pictureSettings)} className="lr-playback-card lr-playback-settings" onOpenChange={setPictureOpen}
        footer={pictureOpen && !owned && !localSource && <Btn icon="branch" quiet size="dense"
          title="personal.openPlayback" cap="personal.openPlayback" hasPopup="dialog" onClick={() => {
            picturePanel.current?.hidePopover();
            const trigger = pictureTrigger.current?.querySelector<HTMLButtonElement>("button");
            if (trigger) onPlaybackSettings(trigger);
          }} />}>
        {noAudio && playbackHelp}
        {pictureOpen && !localSource && <div className="c3-watch-volume lr-audio-settings">
          <AudioVolumeControl volume={noAudio ? 0 : audio.level} max={audio.boostAvailable ? 2 : 1}
            disabled={!hasAudio} label={volumeTitle} onVolume={level => {
              output.current?.setLevel(level); output.current?.setMuted(false);
            }} />
        </div>}
        {pictureOpen && <PlaybackSettings onOpenConnections={onOpenConnections && (() => {
          closePictureSettings();
          onOpenConnections();
        })}
          picture={{ pictureFit, pictureRotation,
          setPictureFit: (fit: VideoFit) => { setPictureFit(fit); saveRoomPreferences({ pictureFit: fit }); },
          setPictureRotation,
        }} preview={owned ? { playback: { enabled: !paused || previewHeld, disabled: previewHeld || !displayed, toggle: togglePlayback },
          autoPause: previewAutoPause, onChange: autoPause => {
          setPreviewAutoPause(autoPause); saveRoomPreferences({ previewAutoPause: autoPause });
        } } : undefined} remoteTouch={!owned && input && remoteControlEnabled && matchMedia("(any-pointer: coarse)").matches ? { mode: remoteTouchMode, onChange: mode => {
          setRemoteTouchMode(mode); saveRoomPreferences({ remoteTouchMode: mode });
        } } : undefined} overlaySettings={overlaySession && <RoomChatOverlayDetails />} reconnect={!owned && !localSource && onRetryPicture ? <Btn icon="refresh"
          title="screen.retryPicture" cap="screen.retryPicture" disabled={!retryAvailable} onClick={() => {
            closePictureSettings();
            onRetryPicture();
          }} /> : null} />}
        {!noAudio && playbackHelp}
      </TitledCard>
      <PlaybackWindowControls {...windowControls} />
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
  const track = liveAudioTrack(stream);
  const applyListening = useEffectEvent((player: ViewerAudio) => {
    player.setLevel(volume);
    player.setMuted(muted);
  });
  useEffect(() => {
    if (output.current) applyListening(output.current);
  }, [volume, muted]);
  useEffect(() => {
    const element = ref.current;
    if (!element || !track) return;
    // Native playback and the gain graph must hear only the selected receiver.
    const selected = new MediaStream([track]);
    const leave = liveSound.join(element, () => play());
    element.srcObject = selected;
    let current = true, playing = false, outputReady = false;
    const ownsBinding = () => current && element.srcObject === selected && liveAudioTrack(stream) === track;
    const play = () => {
      // A sound output that broke leaves an error, which only a new load clears.
      if (element.error) element.load();
      void element.play().catch(error => {
        if (!ownsBinding()) return;
        const name = error instanceof DOMException ? error.name : undefined;
        const exceptionName = name === "NotAllowedError" || name === "NotSupportedError" || name === "AbortError" ? name : "unknown";
        onPlaybackObservation(publicationId, stream, track, { stage: "voice_play_rejected", exceptionName });
        if (playbackFailure(error)) onRendering(publicationId, stream, blocked);
      });
    };
    const blocked = { retry() {
      if (!ownsBinding()) return;
      playback.resume();
      if (liveSound.lost) liveSound.retry();
      else play();
    } };
    const report = () => onRendering(publicationId, stream, outputReady && !liveSound.lost ? "playing" : blocked);
    // Room and person levels each range from 0 to 2, as in the shared voice sink.
    const playback = output.current = new ViewerAudio(element, () => {}, voiceContext, 4, ready => {
      outputReady = ready;
      if (playing && !element.paused) report();
    });
    applyListening(playback);
    playback.bind(selected);
    const unregister = registerDebugCollector("voice-playback", () => debugSample("audio", "voice-player", () => ({
      publicationId, streamId: stream.id, trackId: track.id, playing: playing && !element.paused,
      outputReady, currentTime: element.currentTime, elementMuted: element.muted,
    })));
    const onPlaying = () => {
      if (!ownsBinding() || element.paused || element.error) return;
      playing = true;
      if (!liveSound.lost) onPlaybackObservation(publicationId, stream, track, { stage: "voice_playing" });
      report();
    };
    const stopRendering = () => {
      playing = false;
      onRendering(publicationId, stream, undefined);
    };
    const onPause = () => {
      if (!element.paused || element.srcObject !== selected || element.ended) return;
      playing = false;
      onRendering(publicationId, stream, blocked);
    };
    // A rebinding can queue the previous binding's emptied event.
    const onEmptied = () => { if (element.srcObject !== selected) stopRendering(); };
    const onError = () => {
      if (!ownsBinding() || !element.error) return;
      playing = false;
      if (liveSound.broken(element)) play();
      if (liveSound.lost) onRendering(publicationId, stream, blocked);
    };
    const listeners = { playing: onPlaying, error: onError, waiting: stopRendering, pause: onPause, ended: stopRendering, emptied: onEmptied };
    for (const [event, listener] of Object.entries(listeners)) element.addEventListener(event, listener);
    const unsubscribe = liveSound.subscribe(() => { if (playing) onPlaying(); });
    play();
    return () => {
      current = false;
      unsubscribe(); leave();
      for (const [event, listener] of Object.entries(listeners)) element.removeEventListener(event, listener);
      stopRendering();
      unregister();
      playback.dispose();
      output.current = null;
      element.pause();
      element.srcObject = null;
    };
  }, [publicationId, stream, track, voiceContext, onRendering, onPlaybackObservation]);
  return <audio hidden ref={ref} aria-label={label} />;
}
