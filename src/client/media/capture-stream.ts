import { playbackOutput } from "./playback-output";

/** Retire the caller immediately; a late permission grant still owns real tracks. */
export async function acquireMediaStream(start: () => Promise<MediaStream>, signal?: AbortSignal): Promise<MediaStream> {
  signal?.throwIfAborted();
  const pending = start();
  return new Promise((resolve, reject) => {
    const abort = () => { signal?.removeEventListener("abort", abort); reject(signal!.reason); };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    pending.then(stream => {
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) stream.getTracks().forEach(track => track.stop());
      else resolve(stream);
    }, error => {
      signal?.removeEventListener("abort", abort);
      reject(error);
    });
  });
}

/** Device access can fail with AbortError even while the caller still wants capture. A chosen device that is gone fails
 *  its exact constraint. A computer without a microphone has nothing to free or allow, so that is an answer of its own. */
export async function acquireUserMedia(constraints: MediaStreamConstraints, signal?: AbortSignal): Promise<MediaStream> {
  try {
    const stream = await acquireMediaStream(() => navigator.mediaDevices.getUserMedia(constraints), signal);
    // Some browsers name playback devices only after microphone access.
    if (constraints.audio) playbackOutput.restore();
    return stream;
  } catch (error) {
    signal?.throwIfAborted();
    if (constraints.audio && error instanceof Error && error.name === "NotFoundError") throw new Error("microphone_not_found", { cause: error });
    if (error instanceof Error && ["AbortError", "OverconstrainedError"].includes(error.name)) {
      throw new Error(constraints.audio ? "microphone_unavailable" : "capture_unavailable", { cause: error });
    }
    throw error;
  }
}
