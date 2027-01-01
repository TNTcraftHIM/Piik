import Hls, { type ErrorData } from "hls.js";
import { watchReaderFailures } from "./watch-resource";
export { default as Hls } from "hls.js";
/** A reader's timeout reaches hls.js as its loader's timeout of a fragment, key, playlist or manifest. */
const readerTimeouts: ReadonlySet<string> = new Set([Hls.ErrorDetails.FRAG_LOAD_TIMEOUT, Hls.ErrorDetails.KEY_LOAD_TIMEOUT, Hls.ErrorDetails.LEVEL_LOAD_TIMEOUT,
  Hls.ErrorDetails.AUDIO_TRACK_LOAD_TIMEOUT, Hls.ErrorDetails.SUBTITLE_TRACK_LOAD_TIMEOUT, Hls.ErrorDetails.MANIFEST_LOAD_TIMEOUT]);
export function watchHlsFailure(error: Pick<ErrorData, "type" | "details" | "response">, fromReader = false): string {
  // Once the load policy's retries are spent, the person reads the reader's outcome.
  const readCode = error.response?.text;
  if (fromReader && error.type === Hls.ErrorTypes.NETWORK_ERROR && readCode && watchReaderFailures.has(readCode)) return readCode;
  if (fromReader && readerTimeouts.has(error.details)) return "watch_media_timeout";
  if (error.type === Hls.ErrorTypes.NETWORK_ERROR && (error.response?.code === 401 || error.response?.code === 403)) return "watch_media_access_denied";
  if (error.details === Hls.ErrorDetails.MANIFEST_INCOMPATIBLE_CODECS_ERROR
    || error.details === Hls.ErrorDetails.BUFFER_INCOMPATIBLE_CODECS_ERROR)
    return "watch_media_unsupported";
  if (error.details === Hls.ErrorDetails.MANIFEST_PARSING_ERROR || error.details === Hls.ErrorDetails.LEVEL_PARSING_ERROR)
    return "watch_invalid_manifest";
  if (error.type === Hls.ErrorTypes.KEY_SYSTEM_ERROR) return "watch_media_encryption_unsupported";
  if (error.type === Hls.ErrorTypes.NETWORK_ERROR) return "watch_media_unavailable";
  return "watch_media_failed";
}
