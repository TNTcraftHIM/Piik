import { debugEvent } from "../../lib/debug";
import { isDocumentActive } from "../../ui/document-active";
import { useEffect, useRef, useState } from "react";
import { mediaPauseChange, mediaPaused } from "../../media/quality";
import { isPictureInPicture } from "./use-picture-in-picture";

export function shouldPauseLocalPreview(
  visibilityState: DocumentVisibilityState,
  hasFocus: boolean,
  pictureInPicture = false,
  autoPause = true,
): boolean {
  return autoPause && !pictureInPicture && (visibilityState !== "visible" || !hasFocus);
}

/** Local playback only; capture and sender quality retain their own lifetimes. A preview stands still behind an
 *  inactive window, and while its share is paused, where it keeps the last picture as the people watching do. Returns
 *  whether one of these holds it, rather than the person. */
export function useHostPreviewPlayback(
  video: HTMLVideoElement | null,
  stream: MediaStream | null,
  autoPause: boolean,
  localSource = stream !== null,
) {
  const lastPreviewState = useRef("");
  const pausedByUser = useRef(false);
  const pausedByPolicy = useRef<HTMLVideoElement | null>(null);
  const [held, setHeld] = useState(false);

  useEffect(() => {
    if (!video || !localSource) return;
    // Native sound controls must not monitor a local capture, including one
    // watched from another page that does not own its sharing controls.
    const keepMuted = () => { video.muted = true; };
    keepMuted();
    video.addEventListener("volumechange", keepMuted);
    return () => video.removeEventListener("volumechange", keepMuted);
  }, [video, localSource]);

  useEffect(() => {
    if (!video || !stream) {
      lastPreviewState.current = "";
      pausedByUser.current = false;
      pausedByPolicy.current = null;
      setHeld(false);
      return;
    }
    const ownerDocument = video.ownerDocument;
    const view = ownerDocument.defaultView;
    if (!view) return;
    let sharePaused = mediaPaused(stream);
    const recordPreview = () => {
      const state = {
        visibility: ownerDocument.visibilityState, focused: ownerDocument.hasFocus(), active: isDocumentActive(ownerDocument),
        pictureInPicture: isPictureInPicture(video), autoPause, paused: video.paused,
        pausedByPolicy: pausedByPolicy.current === video, pausedByUser: pausedByUser.current,
      };
      const signature = JSON.stringify(state);
      if (signature === lastPreviewState.current) return;
      lastPreviewState.current = signature;
      let quality: VideoPlaybackQuality | undefined;
      try { quality = video.getVideoPlaybackQuality?.(); } catch { /* Frame counters are optional. */ }
      debugEvent("playback", "preview-state", { ...state,
        totalVideoFrames: quality?.totalVideoFrames, droppedVideoFrames: quality?.droppedVideoFrames });
    };
    const syncPlayback = () => {
      const shouldPause = sharePaused || shouldPauseLocalPreview(ownerDocument.visibilityState, isDocumentActive(ownerDocument), isPictureInPicture(video), autoPause);
      if (shouldPause || pausedByUser.current) {
        if (!video.paused) {
          pausedByPolicy.current = shouldPause ? video : null;
          video.pause();
        }
      } else if (video.paused && pausedByPolicy.current === video) {
        pausedByPolicy.current = null;
        void video.play().catch(() => undefined);
      }
      recordPreview();
      setHeld(shouldPause && pausedByPolicy.current === video && !pausedByUser.current);
    };
    const sharePauseChanged = (event: Event) => {
      sharePaused = (event as CustomEvent<boolean>).detail;
      syncPlayback();
    };
    const paused = () => {
      if (!video.paused) return;
      if (pausedByPolicy.current !== video) pausedByUser.current = true;
      recordPreview();
    };
    const played = () => {
      if (video.paused) return;
      pausedByPolicy.current = null;
      pausedByUser.current = false;
      syncPlayback();
    };
    video.addEventListener("pause", paused);
    video.addEventListener("play", played);
    stream.addEventListener(mediaPauseChange, sharePauseChanged);
    ownerDocument.addEventListener("visibilitychange", syncPlayback);
    if (autoPause) view.addEventListener("piik-window-activity", syncPlayback);
    view.addEventListener("blur", syncPlayback);
    view.addEventListener("focus", syncPlayback);
    const pictureEvents = ["enterpictureinpicture", "leavepictureinpicture", "webkitpresentationmodechanged"];
    pictureEvents.forEach(event => video.addEventListener(event, syncPlayback));
    syncPlayback();
    return () => {
      video.removeEventListener("pause", paused);
      video.removeEventListener("play", played);
      stream.removeEventListener(mediaPauseChange, sharePauseChanged);
      ownerDocument.removeEventListener("visibilitychange", syncPlayback);
      if (autoPause) view.removeEventListener("piik-window-activity", syncPlayback);
      view.removeEventListener("blur", syncPlayback);
      view.removeEventListener("focus", syncPlayback);
      pictureEvents.forEach(event => video.removeEventListener(event, syncPlayback));
    };
  }, [video, stream, autoPause]);

  return held;
}
