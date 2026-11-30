import { useEffect, useId, useRef, useState, type RefObject, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ViewerAudio, type ViewerAudioSnapshot } from "../../media/viewer-audio";
import { useCopy } from "../../ui/copy";
import { debugError } from "../../lib/debug";
import { useGuideLink } from "../../lib/use-project-link";
import { Btn } from "./primitives";
import { PlaybackPictureControls, PlaybackSettings, type PlaybackSettingsProps } from "./PlaybackSettings";
import { Tooltip } from "./Tooltip";
import { useAnchoredPopover } from "./use-anchored-popover";
import { usePlaybackControlsVisibility } from "./use-playback-controls-visibility";
import { usePictureInPicture } from "./use-picture-in-picture";
import { bindPlaybackGestures } from "./playback-gestures";
import { useVideoRotation } from "./use-video-rotation";
import { toggleVideoFullscreen, videoFullscreenState, type FullscreenVideo } from "./video-fullscreen";
import "./playback-controls.css";
import "./floating-panel.css";

type PlaybackVisibility = ReturnType<typeof usePlaybackControlsVisibility>;
export type SharingAudioControl = Pick<ViewerAudioSnapshot, "level" | "muted"> & {
  available: boolean;
  switchingSource?: boolean;
  onChange: (level: number, muted: boolean) => void;
};

// Reflect the existing media element; binding, autoplay recovery and room
// presentation retain their existing owners.
export function PlaybackControls({
  videoRef, stream, audioTrackKey, audioAvailable, canPlay, theaterMode, onPlay, onPause,
  onToggleTheater, onReconnect, reconnectAvailable,
  overlayAction, overlaySettings, remoteActions, settings, sharingAudio,
}: {
  videoRef: RefObject<HTMLVideoElement | null>;
  stream: MediaStream | null;
  audioTrackKey?: string;
  audioAvailable?: boolean | null;
  canPlay: boolean;
  theaterMode: boolean;
  onPlay: () => void;
  onPause?: () => void;
  onToggleTheater: () => void;
  onReconnect?: () => void;
  reconnectAvailable?: boolean;
  overlayAction?: ReactNode;
  overlaySettings?: ReactNode;
  remoteActions?: ReactNode;
  settings?: PlaybackSettingsProps;
  sharingAudio?: SharingAudioControl;
}) {
  const audioRef = useRef<ViewerAudio | null>(null);
  const controlsRef = useRef<HTMLDivElement | null>(null);
  const [audio, setAudio] = useState<ViewerAudioSnapshot>({
    level: 1, muted: false, boostAvailable: true,
  });
  const [paused, setPaused] = useState(true);
  const [hasAudio, setHasAudio] = useState(false);
  const [fullscreen, setFullscreen] = useState({ supported: false, ready: false, active: false });
  const [fullscreenFailed, setFullscreenFailed] = useState(false);
  const visibility = usePlaybackControlsVisibility(videoRef, controlsRef, paused || !canPlay);
  const picture = usePictureInPicture(videoRef);
  const controlsSharingAudio = sharingAudio !== undefined;
  useVideoRotation(videoRef, settings?.pictureFit, settings?.pictureRotation ?? 0);

  const togglePlayback = () => {
    if (!canPlay) return;
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      audioRef.current?.resume();
      onPlay();
    } else {
      video.pause();
      onPause?.();
    }
  };
  const toggleFullscreen = () => {
    const video = videoRef.current as FullscreenVideo | null;
    if (!video) return;
    setFullscreenFailed(false);
    void toggleVideoFullscreen(video).catch((error: unknown) => {
      debugError("playback", "fullscreen-failed", error);
      if (videoRef.current === video) setFullscreenFailed(true);
    });
  };
  const actionsRef = useRef({ togglePlayback, toggleFullscreen });
  actionsRef.current = { togglePlayback, toggleFullscreen };

  useEffect(() => {
    const video = videoRef.current as FullscreenVideo | null;
    if (!video) return;
    const output = controlsSharingAudio ? null : new ViewerAudio(video, setAudio);
    audioRef.current = output;
    const syncPlayback = () => setPaused(video.paused);
    const syncFullscreen = () => {
      const state = videoFullscreenState(video);
      setFullscreen(state);
      setFullscreenFailed(false);
      if (state.nativeActive) output?.useNativeControls();
    };
    const fullscreenEvents = ["loadedmetadata", "loadeddata", "emptied", "webkitbeginfullscreen", "webkitendfullscreen", "webkitpresentationmodechanged"];
    const onKey = (event: KeyboardEvent) => {
      if (event.code !== "Space" || event.target !== video) return;
      event.preventDefault();
      actionsRef.current.togglePlayback();
    };
    syncPlayback();
    syncFullscreen();
    for (const event of ["play", "pause", "ended", "emptied"]) video.addEventListener(event, syncPlayback);
    for (const event of fullscreenEvents) video.addEventListener(event, syncFullscreen);
    video.addEventListener("keydown", onKey);
    document.addEventListener("fullscreenchange", syncFullscreen);
    const unbindGestures = bindPlaybackGestures(video,
      () => actionsRef.current.toggleFullscreen());
    return () => {
      unbindGestures();
      output?.dispose();
      audioRef.current = null;
      for (const event of ["play", "pause", "ended", "emptied"]) video.removeEventListener(event, syncPlayback);
      for (const event of fullscreenEvents) video.removeEventListener(event, syncFullscreen);
      video.removeEventListener("keydown", onKey);
      document.removeEventListener("fullscreenchange", syncFullscreen);
    };
  }, [videoRef, controlsSharingAudio]);

  useEffect(() => {
    audioRef.current?.bind(stream);
    const track = stream?.getAudioTracks()[0];
    const syncAudio = () => setHasAudio(Boolean(track && track.readyState !== "ended"));
    syncAudio();
    track?.addEventListener("ended", syncAudio);
    return () => track?.removeEventListener("ended", syncAudio);
  }, [stream, audioTrackKey]);

  const displayedAudio = sharingAudio ? { ...sharingAudio, boostAvailable: true } : audio;
  const silent = displayedAudio.muted || displayedAudio.level === 0;

  return <PlaybackControlsView controlsRef={controlsRef} visibility={visibility} audio={displayedAudio}
    sharingAudio={controlsSharingAudio} audioControlAvailable={sharingAudio?.available}
    switchingAudioSource={sharingAudio?.switchingSource}
    paused={paused} hasAudio={hasAudio && audioAvailable !== false} canPlay={canPlay} theaterMode={theaterMode}
    fullscreen={fullscreen} fullscreenFailed={fullscreenFailed} picture={picture}
    togglePlayback={togglePlayback} toggleFullscreen={toggleFullscreen}
    toggleMute={() => {
      if (sharingAudio) { sharingAudio.onChange(sharingAudio.level || 1, !silent); return; }
      if (audio.level === 0) audioRef.current?.setLevel(1);
      audioRef.current?.setMuted(!silent);
    }} setLevel={level => {
      if (sharingAudio) { sharingAudio.onChange(level, false); return; }
      audioRef.current?.setLevel(level);
      audioRef.current?.setMuted(false);
    }} onToggleTheater={onToggleTheater} onReconnect={onReconnect}
    reconnectAvailable={reconnectAvailable} overlayAction={overlayAction} overlaySettings={overlaySettings} remoteActions={remoteActions} settings={settings} />;
}

// The film shares the rendered controls; the component above alone owns media effects.
export function PlaybackControlsView({
  controlsRef, visibility, audio, paused, hasAudio, canPlay, theaterMode,
  fullscreen, fullscreenFailed, picture, togglePlayback, toggleFullscreen,
  toggleMute, setLevel, onToggleTheater, onReconnect, reconnectAvailable, overlayAction, overlaySettings, remoteActions, settings,
  sharingAudio = false, audioControlAvailable = true, switchingAudioSource = false,
}: {
  controlsRef?: RefObject<HTMLDivElement | null>; visibility?: PlaybackVisibility;
  audio: ViewerAudioSnapshot; paused: boolean; hasAudio: boolean; canPlay: boolean;
  theaterMode: boolean; fullscreen: { supported: boolean; ready: boolean; active: boolean };
  fullscreenFailed?: boolean;
  picture: Pick<ReturnType<typeof usePictureInPicture>, "active" | "supported" | "failed" | "toggle">;
  togglePlayback: () => void; toggleFullscreen: () => void; toggleMute: () => void;
  setLevel: (level: number) => void; onToggleTheater: () => void; onReconnect?: () => void;
  reconnectAvailable?: boolean; overlayAction?: ReactNode; overlaySettings?: ReactNode; remoteActions?: ReactNode;
  settings?: PlaybackSettingsProps;
  sharingAudio?: boolean; audioControlAvailable?: boolean; switchingAudioSource?: boolean;
}) {
  const { t, vis, lang } = useCopy();
  const showSoundHelp = canPlay && !hasAudio && !sharingAudio;
  const soundGuide = useGuideLink(lang, "sound-help", showSoundHelp, { en: "i-can-see-the-picture-but-cannot-hear-the-game", zh: "有画面但听不到游戏声音" });
  const controlsId = useId();
  const localControlsRef = useRef<HTMLDivElement>(null);
  const barRef = controlsRef ?? localControlsRef;
  const [chin, setChin] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setChin(barRef.current?.closest(".lr-tv")?.querySelector<HTMLElement>(".lr-tv-chin") ?? null);
  }, [barRef]);
  const silent = audio.muted || audio.level === 0;
  const percent = Math.round(audio.level * 100);
  const audioBlocked = switchingAudioSource || !hasAudio || !audioControlAvailable;
  const audioBlockedTitle = switchingAudioSource ? "host.switchingSource"
    : !hasAudio ? "playback.noAudio" : "host.shareVolume.unavailable";
  const volumeTitle = audioBlocked ? audioBlockedTitle : sharingAudio ? "host.shareVolume"
    : audio.boostAvailable ? "playback.volume" : "playback.volumeBasic";
  const pipTitle = picture.failed ? "playback.pipFailed" : !picture.supported ? "playback.pipUnavailable"
    : picture.active ? "playback.exitPip" : !canPlay ? "playback.pipWaiting" : "playback.pip";
  const theaterTitle = theaterMode ? "viewer.theater.exit" : "viewer.theater";
  const displayActions = <>
    <Btn icon={picture.active ? "pipExit" : "pip"} draw="playback-pip" title={pipTitle}
      hintTone={picture.failed ? "bad" : undefined}
      hint={!picture.supported || picture.failed || (!picture.active && !canPlay) ? "hint-pip-unavailable" : picture.active ? "hint-pip-exit" : "hint-pip"}
      pressed={picture.active} disabled={!picture.supported || (!picture.active && !canPlay)}
      onClick={() => { void picture.toggle(); }} />
    {!fullscreen.active && <Btn icon={theaterMode ? "theaterExit" : "theater"} draw="playback-theater" title={theaterTitle}
      hint={theaterMode ? "hint-theater-exit" : "hint-theater"}
      pressed={theaterMode} onClick={onToggleTheater} />}
  </>;
  const reveal = <button type="button" className="lr-playback-reveal" aria-label={t("playback.showControls")}
    aria-controls={controlsId} aria-expanded={!visibility?.hidden}
    onClick={() => barRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true })} />;

  return <>
    <div id={controlsId} ref={barRef} className={`lr-playback lr-media-toolbar lr-media-controls${visibility?.hidden ? " is-hidden" : ""}`}
      role="group" aria-label={t("playback.controls")} data-tooltip-controls="playback">
      <div className="lr-playback-main">
        <span className="lr-playback-watch">
          <Btn icon={paused ? "play" : "pause"}
            draw="playback-state"
            title={paused ? "playback.play" : "playback.pause"}
            hint={paused ? "hint-local-play" : "hint-local-pause"}
            disabled={!canPlay} onClick={togglePlayback} />
          <Btn icon={!hasAudio || silent ? "speakerOff" : "speaker"}
            draw="playback-sound"
            title={audioBlocked ? audioBlockedTitle
              : sharingAudio ? silent ? "host.shareVolume.unmute" : "host.shareVolume.mute" : silent ? "playback.unmute" : "playback.mute"}
            hint={!hasAudio ? "hint-no-audio" : silent ? "hint-unmute" : "hint-mute"} disabled={audioBlocked}
            onClick={toggleMute} />
          <Tooltip kind={!hasAudio ? "hint-no-audio" : audio.boostAvailable ? "hint-volume" : "hint-volume-basic"}
            text={vis ? undefined : t(volumeTitle)}
            className="lr-playback-volume">
            <input type="range" min={0} max={audio.boostAvailable ? 200 : 100} step={1}
              value={hasAudio ? percent : 0} disabled={audioBlocked}
              aria-label={t(volumeTitle)}
              aria-valuetext={hasAudio ? `${percent}%` : t("playback.noAudio")}
              onChange={(event) => setLevel(Number(event.target.value) / 100)} />
          </Tooltip>
          <span className={`lr-playback-level${hasAudio && percent > 100 ? " is-boosted" : ""}`} aria-hidden="true">
            {hasAudio ? `${percent}%` : null}
          </span>
        </span>
        {remoteActions}
        <span className="lr-playback-view" role="group" aria-label={t("playback.viewControls")}>
          {overlayAction}
          {settings && <span className="lr-playback-picture-actions"><PlaybackPictureControls settings={settings} /></span>}
          <PlaybackMore anchor={barRef} settings={settings} overlaySettings={overlaySettings}
            soundHelp={showSoundHelp ? soundGuide : undefined}
            onReconnect={onReconnect} reconnectAvailable={reconnectAvailable} />
        </span>
      </div>
      <span className="lr-playback-window" role="group" aria-label={t("playback.windowControls")}>
        {displayActions}
        {fullscreen.supported ? (
          <Btn icon={fullscreen.active ? "contract" : "expand"}
            draw="playback-fullscreen"
            title={fullscreenFailed ? "playback.fullscreenFailed" : fullscreen.active ? "playback.exitFullscreen"
              : !fullscreen.ready ? "playback.fullscreenWaiting" : "playback.fullscreen"}
            hint={fullscreenFailed || (!fullscreen.active && !fullscreen.ready) ? "hint-fullscreen-unavailable"
              : fullscreen.active ? "hint-fullscreen-exit" : "hint-fullscreen"}
            hintTone={fullscreenFailed ? "bad" : !fullscreen.ready ? "warn" : undefined}
            disabled={!fullscreen.active && !fullscreen.ready}
            pressed={fullscreen.active}
            onClick={toggleFullscreen} />
        ) : null}
      </span>
    </div>
    {chin && !theaterMode && !fullscreen.active ? createPortal(reveal, chin) : reveal}
  </>;
}

// Only detailed preferences belong here; direct playback actions stay outside.
function PlaybackMore({ anchor, settings, overlaySettings, onReconnect, reconnectAvailable, soundHelp }: {
  anchor: RefObject<HTMLDivElement | null>; settings?: PlaybackSettingsProps; overlaySettings?: ReactNode;
  onReconnect?: () => void; reconnectAvailable?: boolean;
  soundHelp?: string;
}) {
  const { t } = useCopy();
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const detailed = Boolean(settings?.preview || settings?.buffering || settings?.remoteTouch || overlaySettings || settings?.route || settings?.relayVolunteer || onReconnect || soundHelp);
  const available = detailed || Boolean(settings);
  useAnchoredPopover(anchor, panel, { align: "center", minVisibleHeight: 160, enabled: available });
  const reconnect = onReconnect ? <Btn icon="refresh" title="viewer.reconnect" size="dense" hint="hint-reconnect" draw="playback-reconnect"
    cap="viewer.reconnect" disabled={!reconnectAvailable} onClick={() => {
      panel.current?.hidePopover();
      onReconnect();
    }} /> : null;
  if (!available) return null;
  return <span className={`lr-playback-more${detailed ? "" : " is-compact-only"}`}>
    <Btn icon="sliders" title="playback.more" hint="hint-advanced" popoverTarget={id} expanded={open} controls={id} />
    <div id={id} ref={panel} className="lr-floating-surface lr-playback-menu lr-playback-settings" popover="auto" role="dialog" aria-label={t("playback.more")}
      onToggle={event => { if (event.target === event.currentTarget) setOpen(event.newState === "open"); }}>
      <header className="lr-viewer-settings-heading lr-playback-settings-heading">
        <h3>{t("playback.more")}</h3>
        <Btn icon="x" title="common.close" hint="hint-close" quiet size="compact" onClick={() => panel.current?.hidePopover()} />
      </header>
      <PlaybackSettings {...settings} picture={settings} overlaySettings={overlaySettings} reconnect={reconnect} />
      {soundHelp && <a className="lr-btn is-quiet" href={soundHelp} target="_blank" rel="noopener noreferrer">{t("playback.soundHelp")}</a>}
    </div>
  </span>;
}
