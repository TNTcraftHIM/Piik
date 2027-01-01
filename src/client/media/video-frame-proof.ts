import { BrowserUpdateRequired } from "../lib/abort-signal";

export function supportsVideoFrameCallbacks(video: HTMLVideoElement): boolean {
  return typeof video.requestVideoFrameCallback === "function" && typeof video.cancelVideoFrameCallback === "function";
}

export function requireVideoFrameCallbacks(video: HTMLVideoElement): HTMLVideoElement {
  if (!supportsVideoFrameCallbacks(video)) throw new BrowserUpdateRequired();
  return video;
}

export function observeCompositedVideoFrame(
  video: HTMLVideoElement,
  expectedStream: MediaStream | null,
  onFrame: () => void,
): () => void {
  let active = true;
  let compositedFrameObserved = false;
  let frameCallbackHandle: number | null = null;
  const readyEvents = ["loadeddata", "seeked", "timeupdate", "playing", "resize"] as const;

  function stop(): void {
    active = false;
    for (const event of readyEvents) video.removeEventListener(event, checkReady);
    if (frameCallbackHandle !== null) {
      video.cancelVideoFrameCallback(frameCallbackHandle);
      frameCallbackHandle = null;
    }
  }

  function checkReady(): void {
    if (compositedFrameObserved) finish();
  }

  function finish(): boolean {
    if (!active) return true;
    if (video.srcObject !== expectedStream) {
      stop();
      return true;
    }
    if (!compositedFrameObserved || video.readyState < 2 || !(video.videoWidth > 0 && video.videoHeight > 0)) return false;
    stop();
    onFrame();
    return true;
  }

  function requestNextFrame(): void {
    frameCallbackHandle = video.requestVideoFrameCallback((_, frame) => {
      frameCallbackHandle = null;
      // A rejected video section can still yield an empty frame while audio plays.
      // A paused seek can finish readiness after its final composited frame.
      compositedFrameObserved = frame.width > 0 && frame.height > 0;
      if (!finish()) requestNextFrame();
    });
  }

  for (const event of readyEvents) video.addEventListener(event, checkReady);
  requestNextFrame();
  return stop;
}
