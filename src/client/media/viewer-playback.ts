export const SCREEN_BUFFER_TARGET_MAX_MS = 4_000;

/** A replacement may arrive before its ended predecessor leaves the stream.
 * Mute and listening policy apply to the selected track, never to a substitute. */
export function liveAudioTrack(stream: MediaStream | undefined) {
  return stream?.getAudioTracks().find(track => track.readyState === "live");
}

export type ScreenPlaybackError = 3 | 4;

export function elementPlaybackError(error: MediaError | null): ScreenPlaybackError | undefined {
  const code = error?.code;
  return code === 3 || code === 4 ? code : undefined;
}

/** Record only platform error fields, never page-provided text. */
export function playbackErrorFields(error: unknown, mediaError: MediaError | null): { mediaErrorCode?: number; exceptionName?: string } {
  if (mediaError && error === mediaError) return { mediaErrorCode: mediaError.code };
  if (error instanceof DOMException) return { exceptionName: error.name === "NotSupportedError" ? "NotSupportedError" : "DOMException" };
  return {};
}

export function playbackFailure(error: unknown): "autoplay-blocked" | "playback-failed" | null {
  const name = typeof error === "object" && error !== null && "name" in error ? error.name : undefined;
  // pause()/load() cancel pending play promises; cancellation is not failed media.
  if (name === "AbortError") return null;
  return name === "NotAllowedError" ? "autoplay-blocked" : "playback-failed";
}
