import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { VideoRotation } from "../../media/video-geometry";
import { hasAndroidPickerHandoff } from "../../native/activation";
import { androidFullscreenOrientation } from "../../native/fullscreen";
import { leavePictureInPicture } from "./use-picture-in-picture";

export type FullscreenVideo = HTMLVideoElement & {
  webkitEnterFullscreen?: () => void;
  webkitExitFullscreen?: () => void;
  webkitEnterFullScreen?: () => void;
  webkitExitFullScreen?: () => void;
  webkitSupportsFullscreen?: boolean;
  webkitDisplayingFullscreen?: boolean;
  webkitPresentationMode?: string;
};

/** A video's own events that can change what videoFullscreenState reports, besides the document's fullscreenchange. */
export const videoFullscreenEvents = ["loadedmetadata", "webkitbeginfullscreen", "webkitendfullscreen", "webkitpresentationmodechanged"] as const;

export function videoFullscreenState(video: FullscreenVideo | null, screen = video?.parentElement) {
  const document = screen?.ownerDocument ?? video?.ownerDocument;
  const pageSupported = Boolean(document?.fullscreenEnabled && screen?.requestFullscreen);
  const nativeSupported = typeof (video?.webkitEnterFullscreen ?? video?.webkitEnterFullScreen) === "function";
  const nativeActive = Boolean(video?.webkitDisplayingFullscreen || video?.webkitPresentationMode === "fullscreen");
  return {
    supported: pageSupported || nativeSupported,
    // Native players need not expose Safari's optional readiness property.
    ready: pageSupported || (nativeSupported && !!video && video.readyState >= 1 && video.webkitSupportsFullscreen !== false),
    active: Boolean(screen && document?.fullscreenElement === screen) || nativeActive,
    nativeActive,
  };
}

// Request in the original click stack: fullscreen consumes user activation.
// Native events, rather than a successful method call, confirm Safari entry.
export async function toggleVideoFullscreen(video: FullscreenVideo | null, screen = video?.parentElement): Promise<void> {
  const document = screen?.ownerDocument ?? video?.ownerDocument;
  if (!document) return;
  const state = videoFullscreenState(video, screen);
  if (screen && document.fullscreenElement === screen) {
    await document.exitFullscreen();
  } else if (video && state.nativeActive) {
    (video.webkitExitFullscreen ?? video.webkitExitFullScreen)?.call(video);
  } else if (state.ready) {
    if (document.fullscreenEnabled && screen?.requestFullscreen) {
      await screen.requestFullscreen();
      if (video) await leavePictureInPicture(video).catch(() => undefined);
    } else if (video) {
      (video.webkitEnterFullscreen ?? video.webkitEnterFullScreen)?.call(video);
    }
  }
}

const appTurn = hasAndroidPickerHandoff() ? androidFullscreenOrientation(window) : undefined;

async function turnScreen(orientation: ScreenOrientation | undefined, direction?: "landscape" | "portrait") {
  try {
    if (direction) await orientation?.lock?.(direction);
    else orientation?.unlock?.();
  } catch { /* A browser can refuse a lock or retire the document before release. */ }
}

/** A fullscreen session can outlive its current video, including while the device is turning. */
export function useFullscreenTurn(video: FullscreenVideo | null, active: boolean, rotation: VideoRotation = 0, onUpright?: () => void, box?: RefObject<HTMLElement | null>) {
  const view = (box?.current ?? video)?.ownerDocument.defaultView;
  const picture = useEffectEvent(() => ({ video, rotation }));
  const upright = useEffectEvent(() => onUpright?.());
  const refresh = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    if (!active || !view) return;
    const host = view === window ? appTurn : undefined;
    if (!host && !view.matchMedia("(pointer: coarse)").matches) return;
    const landscape = view.matchMedia("(orientation: landscape)");
    const initial = picture().rotation;
    let restore = !landscape.matches && initial % 180 !== 0;
    let requested: "landscape" | "portrait" | undefined;

    const update = () => {
      const { video, rotation } = picture();
      if (!video?.parentElement || video.ownerDocument.fullscreenElement !== video.parentElement) return;
      if (rotation !== initial) restore = false;
      const { videoWidth: width, videoHeight: height } = video;
      if (!width || !height || width === height) return;
      const wide = width > height;
      if (!wide) restore = false;
      const next = restore || wide !== (rotation % 180 !== 0) ? "landscape" : "portrait";
      if (requested !== next) {
        requested = next;
        if (host) host(next);
        else void turnScreen(view.screen.orientation, next);
      }
      // Only undo a pre-entry quarter-turn once the display itself has turned.
      if (restore && landscape.matches) {
        restore = false;
        upright();
      }
    };
    refresh.current = update;
    landscape.addEventListener("change", update);
    return () => {
      refresh.current = undefined;
      landscape.removeEventListener("change", update);
      if (host) host(undefined);
      else if (requested) void turnScreen(view.screen.orientation);
    };
  }, [active, view]);
  useLayoutEffect(() => {
    const update = refresh.current;
    if (!video || !update) return;
    video.addEventListener("resize", update);
    update();
    return () => video.removeEventListener("resize", update);
  }, [active, view, video, rotation]);
}

/** A player's full screen: its state as the browser reports it, the request, and whether the latest request was refused.
 *  `box` is what fills the screen, else the video's own parent. A later click supersedes an earlier rejection, even if
 *  both target the same video, and so does any change the browser reports. */
export function useVideoFullscreen(video: FullscreenVideo | null, source: unknown, { box, onChange, onFailure }: {
  box?: RefObject<HTMLElement | null>;
  onChange?(state: ReturnType<typeof videoFullscreenState>, event?: Event): void;
  onFailure?(): void;
} = {}) {
  const [fullscreen, setFullscreen] = useState(() => videoFullscreenState(video, box?.current));
  const [fullscreenFailed, setFullscreenFailed] = useState(false);
  const changed = useEffectEvent((state: typeof fullscreen, event?: Event) => onChange?.(state, event));
  useEffect(() => {
    const page = (box?.current ?? video)?.ownerDocument;
    if (!page) return;
    const sync = (event?: Event) => {
      const state = videoFullscreenState(video, box?.current);
      setFullscreen(state);
      setFullscreenFailed(false);
      changed(state, event);
    };
    page.addEventListener("fullscreenchange", sync);
    for (const event of videoFullscreenEvents) video?.addEventListener(event, sync);
    sync();
    return () => {
      page.removeEventListener("fullscreenchange", sync);
      for (const event of videoFullscreenEvents) video?.removeEventListener(event, sync);
    };
  }, [video, box]);
  const attempt = useRef(0);
  useLayoutEffect(() => {
    setFullscreenFailed(false);
    return () => { attempt.current++; };
  }, [video, source]);
  const toggleFullscreen = useCallback(() => {
    if (!video && !box?.current) return;
    const id = ++attempt.current;
    setFullscreenFailed(false);
    void toggleVideoFullscreen(video, box?.current).catch(() => {
      if (attempt.current !== id) return;
      setFullscreenFailed(true);
      onFailure?.();
    });
  }, [video, onFailure, box]);
  return { fullscreen, fullscreenFailed, toggleFullscreen };
}
