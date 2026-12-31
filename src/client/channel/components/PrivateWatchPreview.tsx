import { useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AudioVolumeControl } from "../../components/living/AudioVolumeControl";
import { Btn, RangeSlider } from "../../components/living/primitives";
import { formatMediaTime } from "../../media/media-time";
import { useCopy, type CopyKey } from "../../ui/copy";
import { useSettingsAction } from "../../ui/use-settings-action";
import { HTMLVideoMedia, watchSeekPosition, watchTimeRanges, watchVolumeLocked, type WatchMedia } from "../watch-media";
import { ChannelSettingsActions, ChannelSettingsError } from "./ChannelSettingsDialog";

export function PrivateWatchPreview({ media, busy, committing, confirmLabel, onConfirm, onCancel, onDiscard, discardLabel, sourceName, otherVideos, onUnloaded, children }: {
  media: WatchMedia; busy: boolean; committing: boolean; confirmLabel: CopyKey; discardLabel: CopyKey; sourceName?: string; otherVideos?: ReactNode; children?: ReactNode;
  /** Takes the failure of a source that never loaded, as there is nothing to preview. */
  onUnloaded?(error: unknown): void; onConfirm(): void; onCancel(): void; onDiscard(): void;
}) {
  const { t } = useCopy();
  const { error, run } = useSettingsAction(true, media);
  const container = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const presentation = media.presentation;
  const video = presentation?.kind === "video" ? presentation.element : undefined;
  const audio = presentation?.kind === "video" ? presentation.audio ?? presentation.element : undefined;
  const needsFinitePreview = media instanceof HTMLVideoMedia && media.needsFinitePreview;
  const [shareable, setShareable] = useState(false);
  const [paused, setPaused] = useState(true);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(NaN);
  const [seekWindow, setSeekWindow] = useState({ start: 0, end: 0 });
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);

  const unloaded = useEffectEvent((error: unknown) => {
    if (!onUnloaded) throw error;
    onUnloaded(error);
  });
  useLayoutEffect(() => {
    heading.current?.focus();
    const host = container.current;
    if (!host || !video || !audio) return;
    const update = () => {
      if (media instanceof HTMLVideoMedia && media.needsFinitePreview) setShareable(media.hasSeekableTimeline());
      setPaused(video.paused);
      setPosition(video.currentTime);
      setDuration(video.duration);
      const seekable = video.seekable, last = seekable.length - 1;
      setSeekWindow(last < 0 ? { start: 0, end: 0 } : {
        start: seekable.start(0), end: seekable.end(last),
      });
      setVolume(video.volume);
      setMuted(audio.muted);
    };
    const events = ["loadedmetadata", "durationchange", "loadeddata", "canplay", "timeupdate", "progress", "seeked", "play", "pause", "volumechange"];
    host.append(video);
    events.forEach(event => video.addEventListener(event, update));
    update();
    // A page that forbids inspection fails only here, as it loads or as it is first played. A read reports that failure.
    const failed = () => { void run(async () => {
      try { await media.read(); }
      catch (error) { if (video.readyState) throw error; unloaded(error); }
    }); };
    video.addEventListener("error", failed);
    failed();
    return () => {
      events.forEach(event => video.removeEventListener(event, update));
      video.removeEventListener("error", failed);
      if (video.parentElement === host) host.removeChild(video);
    };
  }, [video, audio, media, run]);

  const waiting = needsFinitePreview && !shareable;
  const finiteDuration = Number.isFinite(duration) && duration > 0;
  const elapsed = finiteDuration ? position : position - seekWindow.start;
  const total = finiteDuration ? duration : seekWindow.end - seekWindow.start;
  return <div className="c3-settings-panels c3-private-watch-preview">
    <div className="c3-private-watch-content">
      <h3 ref={heading} tabIndex={-1}>{sourceName || t("screen.localPreview")}</h3>
      {otherVideos}
      {waiting && !error && <p>{t("watch.privatePreviewWaiting")}</p>}
      {video && audio && <>
        <div className="c3-private-watch-picture" ref={container} />
        <div className="c3-watch-timeline">
          <RangeSlider aria-label={t("watch.privatePreviewPosition")} min={seekWindow.start}
            max={seekWindow.end} step="any" value={position} disabled={busy || seekWindow.end <= seekWindow.start}
            onChange={event => {
              const time = Number(event.currentTarget.value);
              void run(async () => { video.currentTime = watchSeekPosition(time, watchTimeRanges(video.seekable), time - video.currentTime); });
            }} />
        </div>
        <div className="c3-private-watch-transport">
          <Btn icon={paused ? "play" : "pause"} title={paused ? "playback.play" : "playback.pause"}
            quiet size="compact" textTooltip disabled={busy} onClick={() => { void run(() => media.patch({ paused: !video.paused })); }} />
          <Btn icon={muted ? "speakerOff" : "speaker"} title={muted ? "playback.unmute" : "playback.mute"}
            quiet size="compact" textTooltip disabled={busy} onClick={() => { audio.muted = !audio.muted; }} />
          {watchVolumeLocked(video) ? <small>{t("playback.deviceVolume")}</small> : <span className="c3-private-watch-volume">
            <AudioVolumeControl label="playback.volume" max={1} compact disabled={busy} volume={volume}
              onVolume={level => { video.volume = level; audio.muted = false; }} />
          </span>}
          <span className="c3-watch-time">{formatMediaTime(elapsed)}{total > 0 &&
            " / " + formatMediaTime(total)}</span>
        </div>
      </>}
      {error && <ChannelSettingsError error={error} />}
      {children}
    </div>
    <ChannelSettingsActions lead={<Btn icon="arrowLeft" title={discardLabel} cap={discardLabel} quiet size="compact"
      disabled={busy} onClick={onDiscard} />}>
      <Btn icon="x" title="common.cancel" cap="common.cancel" quiet size="compact" disabled={committing} onClick={onCancel} />
      <Btn icon="play" title={confirmLabel} cap={confirmLabel} tone="primary" size="compact"
        busy={busy} disabled={busy || !video || waiting} onClick={onConfirm} />
    </ChannelSettingsActions>
  </div>;
}
