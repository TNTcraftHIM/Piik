import { WaitingGame } from "./WaitingGame";
import { udpPreparationCopy } from "../presentation";
import { useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Btn, RangeSlider } from "../../components/living/primitives";
import { BrandMark } from "../../components/living/BrandMark";
import { Comic, type ComicKind } from "../../components/living/Comic";
import { PlaybackControlsReveal } from "../../components/living/PlaybackControlsReveal";
import { PlaybackWindowControls } from "../../components/living/PlaybackWindowControls";
import { AudioVolumeControl } from "../../components/living/AudioVolumeControl";
import { PlaybackSettings } from "../../components/living/PlaybackSettings";
import { RoomChatOverlay, RoomChatOverlaySettings, RoomChatToggle } from "../../components/living/RoomChatOverlay";
import type { RoomInteractionSession } from "../../lib/room-interactions";
import { debugEvent, debugSample, registerDebugCollector } from "../../lib/debug";
import { useVideoRotation } from "../../components/living/use-video-rotation";
import { PlaybackControlsAttention, usePlaybackControlsVisibility } from "../../components/living/use-playback-controls-visibility";
import { useHostPreviewPlayback } from "../../components/living/use-host-preview-playback";
import { usePictureInPicture } from "../../components/living/use-picture-in-picture";
import { bindPlaybackGestures } from "../../components/living/playback-gestures";
import { toggleVideoFullscreen, videoFullscreenEvents, videoFullscreenState } from "../../components/living/video-fullscreen";
import { ViewerAudio, type ViewerAudioSnapshot, type VoicePlaybackContext } from "../../media/viewer-audio";
import { observeDebugPlayback } from "../../lib/debug-webrtc";
import { observeCompositedVideoFrame, supportsVideoFrameCallbacks } from "../../media/video-frame-proof";
import { elementPlaybackError, playbackErrorFields, playbackFailure, type ScreenPlaybackError } from "../../media/viewer-playback";
import { readRoomPreferences, saveRoomPreferences } from "../../lib/room-preferences";
import type { VideoFit, VideoRotation, VideoSize } from "../../media/video-geometry";
import type { ChannelActions, ChannelScreenInput, ReceiveStage } from "../types";
import type { StagePeer } from "../presentation";
import { useCopy } from "../../ui/copy";
import { useLongWait } from "../../ui/long-wait";
import { Glyph } from "../../ui/icons";
import { RemoteControl } from "../../components/living/RemoteControl";
import type { InputTransport } from "../../remote-control/input-route";
import "./channel-media.css";
import { GuideLink } from "../../components/GuideLink";
import { ChannelSettingsError } from "./ChannelSettingsDialog";
import type { ChannelErrorInput } from "../../ui/error-presentation";
import type { VoiceRendering } from "../use-voice-playback";
import { TitledCard } from "../../components/living/TitledCard";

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

/** A failed picture operation stays with its picture until its owner clears it or it is dismissed. The help names its
 *  guide only where the picture is shown whole. */
export function PictureFailure({ error, help = true, onDismiss }: { error: ChannelErrorInput; help?: boolean; onDismiss?(): void }) {
  return <div className="c3-picture-failure">
    <ChannelSettingsError error={error} showHelp={help} />
    {onDismiss && <Btn icon="x" title="notice.dismiss" textTooltip size="dense" quiet onClick={onDismiss} />}
  </div>;
}

export type ScreenStageStatus = ReceiveStage & { peer?: StagePeer; udpPreparation?: keyof typeof udpPreparationCopy; waitingForCapacity?: boolean };

/** The one illustration of a picture box that has no picture. The stylesheet shows it where the box is wide enough, in place of the glyph that follows it. */
export function PictureComic({ kind }: { kind: ComicKind }) {
  return <span className="c3-picture-comic"><Comic kind={kind} theme="stage" size={220} /></span>;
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
    case "connected": {
      const route = stage.peer === "site" ? t("connection.siteForwarding")
        : stage.peer ? t(stage.peer.sharer ? "voice.details.receiveFrom" : "screen.stage.through", { name: stage.peer.name }) : undefined;
      label = route ? t("screen.stage.connectedVia", { route }) : t("screen.stage.connected");
      break;
    }
    case "connecting":
      if (stage.peer === "site") label = t("screen.stage.connectingSite");
      else if (stage.peer) label = t(stage.peer.sharer ? "screen.stage.connecting" : "screen.stage.connectingThrough", { name: stage.peer.name });
      else label = t("screen.connectingPicture");
      break;
    case "ready": return null;
  }
  // Until a wait turns slow its slow line keeps its place, hidden, so the line arrives without moving the words or the actions beside them.
  const second = stage.udpPreparation ? <small>{t(udpPreparationCopy[stage.udpPreparation])}</small>
    : <small key={slow ? "slow" : "later"} data-later={!slow || undefined} aria-hidden={!slow || undefined}>{t("screen.stage.slow")}</small>;
  return <span key={stage.step} className="c3-screen-stage-caption">{label}<br />{second}</span>;
}

export function ChannelVideo({ stream, owned, localSource, sourcePaused = false, waitingGame = false, waitActions, stage, label, presentation = "full", inputs, onPresentation, input, interaction = null, onPlaybackSettings, onOpenConnections, onRetryPicture, retryAvailable = true, failure, clearFailure, theaterMode, onToggleTheater }: {
  /** The selected stream; a remote picture may have only an unselected candidate for a moment. */
  stream?: MediaStream; owned: boolean; localSource: boolean; label: string; inputs?: readonly ChannelScreenInput[];
  presentation?: "full" | "thumbnail" | "background"; sourcePaused?: boolean; stage?: ScreenStageStatus;
  /** The wait for this picture's first frame shows the waiting game's figure. */
  waitingGame?: boolean;
  /** What the person can do about that wait, set with its words. */
  waitActions?: ReactNode;
  input?: InputTransport;
  onPlaybackSettings(trigger: HTMLButtonElement): void;
  onOpenConnections?(): void;
  onRetryPicture?(): void; retryAvailable?: boolean;
  /** The last watch or retry failure of this picture; a composited picture ends it. */
  failure?: ChannelErrorInput; clearFailure?(): void;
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
  const [remoteControlEnabled, setRemoteControlEnabled] = useState(false);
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
  const { t } = useCopy();
  const hasAudio = !localSource && streamHasAudio;
  const silent = audio.muted || audio.level === 0;
  const volumeTitle = !hasAudio ? "playback.noAudio" : "playback.volume";
  const playbackRef = useMemo(() => ({ current: activeVideo }), [activeVideo]);
  const picture = usePictureInPicture(playbackRef);
  const backgroundPaused = useHostPreviewPlayback(playbackRef, owned ? displayed?.stream ?? null : null, previewAutoPause, localSource);
  const previewSuspended = backgroundPaused && !sourcePaused && !blocked && !failure;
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
  const togglePlayback = () => { if (ref.current?.paused) play(); else ref.current?.pause(); };
  const closePictureSettings = () => {
    picturePanel.current?.hidePopover();
    pictureTrigger.current?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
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
  const playbackHelp = pictureOpen && !owned && !localSource && <div className="c3-playback-help">
    {!hasAudio && <p className="c3-playback-help-note">{t("playback.noAudio")}</p>}
    <div className="c3-playback-help-links">
      <GuideLink topic="noSound" />
      <GuideLink topic="pictureQuality" />
    </div>
  </div>;
  return <div className="c3-video c3-mini-player" data-tooltip-player data-message={game || undefined} data-controls-hidden={visibility.hidden} data-thumbnail={thumbnail || undefined} inert={presentation === "background"}>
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
      {failure && <PictureFailure error={failure} onDismiss={clearFailure} />}
      {showWaitActions && waitActions}
    </div>}
    {blocked && !sourcePaused && <div className="c3-mini-message"><Btn icon="play" title="playback.play" cap="playback.play"
      onClick={play} /></div>}
    <div id={controlsId} ref={controls} className="c3-mini-controls lr-media-toolbar lr-media-overlay lr-media-controls" data-tooltip-controls="playback" role="group" aria-label={t("playback.controls")}>
      {!owned && <Btn icon={paused ? "play" : "pause"} title={paused ? "playback.play" : "playback.pause"} quiet
        textTooltip onClick={togglePlayback} />}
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
        onAvailableChange={setRemoteControlEnabled}
        readStickPositions={readStickPositions} onStickPositionChange={(side, position) => {
          saveRoomPreferences({ stickPositions: { ...readStickPositions(), [side]: position } });
        }} />
      </PlaybackControlsAttention.Provider>}
      <span ref={pictureTrigger} className="lr-playback-more"><Btn icon="sliders" quiet title="playback.more" textTooltip
        popoverTarget={pictureId} controls={pictureId} expanded={pictureOpen} /></span>
      <TitledCard id={pictureId} panel={picturePanel} anchor={pictureTrigger} placement={{ align: "center", maxHeight: 540, minVisibleHeight: 300 }}
        title={t("playback.more")} className="lr-playback-card lr-playback-settings" onOpenChange={setPictureOpen}
        footer={pictureOpen && !owned && !localSource && <Btn icon="branch" quiet size="dense"
          title="personal.openPlayback" cap="personal.openPlayback" hasPopup="dialog" onClick={() => {
            picturePanel.current?.hidePopover();
            const trigger = pictureTrigger.current?.querySelector<HTMLButtonElement>("button");
            if (trigger) onPlaybackSettings(trigger);
          }} />}>
        {!hasAudio && playbackHelp}
        {pictureOpen && !localSource && <div className="c3-watch-volume lr-audio-settings">
          <AudioVolumeControl volume={hasAudio ? audio.level : 0} max={audio.boostAvailable ? 2 : 1}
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
        }} preview={owned ? { playback: { enabled: !paused || backgroundPaused, disabled: previewSuspended || !displayed, toggle: togglePlayback },
          autoPause: previewAutoPause, onChange: autoPause => {
          setPreviewAutoPause(autoPause); saveRoomPreferences({ previewAutoPause: autoPause });
        } } : undefined} remoteTouch={!owned && input && remoteControlEnabled ? { mode: remoteTouchMode, onChange: mode => {
          setRemoteTouchMode(mode); saveRoomPreferences({ remoteTouchMode: mode });
        } } : undefined} overlaySettings={interaction && <RoomChatOverlaySettings session={interaction} />} reconnect={!owned && !localSource && onRetryPicture ? <Btn icon="refresh"
          title="screen.retryPicture" cap="screen.retryPicture" disabled={!retryAvailable} onClick={() => {
            closePictureSettings();
            onRetryPicture();
          }} /> : null} />}
        {hasAudio && playbackHelp}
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
