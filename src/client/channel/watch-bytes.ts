import type { ByteDelivery, WatchKey } from "./byte-delivery";
import type { WatchByteSource } from "./protocol";
import type { WatchByteResult } from "./watch-resource";

export const sameWatchByteSource = (a: WatchByteSource, b: WatchByteSource | null | undefined) => a.sessionId === b?.sessionId && a.resourceId === b.resourceId && a.format === b.format;

/** The engine's codes as the page's media readers name them; the others keep their names. */
const readFailures: Readonly<Record<string, string>> = {
  unavailable: "watch_source_changed", forbidden: "watch_media_access_denied", busy: "watch_read_busy",
  invalid_range: "invalid_watch_range", invalid_response: "invalid_watch_response", source_failed: "watch_source_failed",
};

/** A viewer's read in the engine. It ends with the reply, a code, or its signal; the player's read window owns its deadline. */
export function readWatchBytes(delivery: Pick<ByteDelivery, "read" | "cancel">, key: WatchKey, offset: number, length: number | null, signal: AbortSignal): Promise<WatchByteResult> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let id: string | undefined, done = false;
    const finish = (outcome: WatchByteResult | Error) => {
      if (done) return;
      done = true; signal.removeEventListener("abort", abort);
      outcome instanceof Error ? reject(outcome) : resolve(outcome);
    };
    const end = (error: Error) => {
      if (id !== undefined && !done) delivery.cancel(id);
      finish(error);
    };
    const abort = () => end(new DOMException("Cancelled", "AbortError"));
    signal.addEventListener("abort", abort, { once: true });
    delivery.read({ kind: "watch", ...key }, offset, length, outcome => finish(typeof outcome === "string"
      ? new Error(readFailures[outcome] ?? outcome)
      : { mimeType: outcome.mediaType!, totalSize: outcome.totalSize ?? null, bytes: outcome.bytes, eof: outcome.eof }))
      .then(readId => {
        id = readId;
        // A read that ended while the runtime loaded is no longer wanted.
        if (done) delivery.cancel(readId);
      }, error => finish(error instanceof Error ? error : new Error(String(error))));
  });
}
