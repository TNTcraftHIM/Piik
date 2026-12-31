import { useEffect } from "react";
import { useSurfaceDocument } from "../../ui/panel-window";
import { videoFullscreenEvents, videoFullscreenState } from "./video-fullscreen";

const locks = new WeakMap<Document, { viewers: number; request: Promise<WakeLockSentinel | null> }>();

async function requestScreen(lock: WakeLock) {
  try { return await lock.request("screen"); }
  catch { return null; } // Power policy may deny the request. Playback remains independent.
}

function acquire(owner: Document, lock: WakeLock) {
  const current = locks.get(owner) ?? { viewers: 0, request: requestScreen(lock) };
  locks.set(owner, current);
  current.viewers++;
  return () => {
    if (--current.viewers) return;
    locks.delete(owner);
    // Retire this request even if another viewing session starts before it resolves.
    void current.request.then(sentinel => sentinel?.release()).catch(() => {});
  };
}

/** Call only for a presented picture. Embedded players supply playback state through WatchPlayer. */
export function observePlaybackWakeLock(element: HTMLElement, presentation: "full" | "thumbnail") {
  const owner = element.ownerDocument, view = owner.defaultView;
  const lock = view?.navigator?.wakeLock;
  if (!lock || !view?.IntersectionObserver) return;
  const video = element.localName === "video" ? element as HTMLVideoElement : null;
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let visible = false, hidden = false;
  let release: (() => void) | undefined;
  const sync = () => {
    const fullscreen = owner.fullscreenElement;
    const playing = !video || !video.paused && !video.ended && !video.error && !video.seeking
      && video.readyState >= 3 && video.videoWidth > 0;
    // A thumbnail can enter fullscreen without becoming the focused tile. Embedded
    // players put their iframe, not its wrapper, in the document's fullscreen slot.
    const ownFullscreen = video ? videoFullscreenState(video).active || fullscreen === video
      : !!fullscreen && element.contains(fullscreen);
    const inline = presentation === "full" && visible && (!fullscreen || fullscreen.contains(element));
    const viewing = playing && !signal.aborted && !hidden && owner.visibilityState === "visible"
      && element.isConnected && element.ownerDocument === owner && (inline || ownFullscreen);
    if (viewing) release ??= acquire(owner, lock);
    else { release?.(); release = undefined; }
  };
  const observer = new view.IntersectionObserver(entries => {
    const last = entries[entries.length - 1];
    visible = last.isIntersecting && last.intersectionRatio > 0;
    sync();
  }, { threshold: Number.EPSILON }); // Also observe the transition from touching an edge to visible area.
  observer.observe(element);
  owner.addEventListener("visibilitychange", sync, { signal });
  owner.addEventListener("fullscreenchange", sync, { signal });
  view.addEventListener("pagehide", () => { hidden = true; sync(); }, { signal });
  view.addEventListener("pageshow", () => { hidden = false; sync(); }, { signal });
  if (video) {
    for (const event of ["playing", "pause", "ended", "error", "emptied", "waiting", "seeking", "seeked", "resize", ...videoFullscreenEvents]) {
      video.addEventListener(event, sync, { signal });
    }
  }
  return () => { lifetime.abort(); observer.disconnect(); sync(); };
}

export function usePlaybackWakeLock(element: HTMLElement | null, presentation: "full" | "thumbnail" | "background") {
  const owner = useSurfaceDocument();
  useEffect(() => {
    if (element && presentation !== "background") return observePlaybackWakeLock(element, presentation);
  }, [element, owner, presentation]);
}
