import initParticipant from "../pkg/piik_browser.js";
import initWriter from "../pkg/piik_writer.js";
import { debugOperation } from "../../../src/client/lib/debug";
import { compileVerifiedWasm } from "../../../src/client/lib/verified-asset";
import { trackWriterDownload } from "./writer-download";

// Each binding owns its memory and its one in-flight download. Never pass a
// wasm-bindgen object between the two instances.
function runtime(url: string, required: string, init: (source: { module_or_path: WebAssembly.Module }) => Promise<unknown>,
  options?: { track(download: AbortController): () => void; failure: string }) {
  let ready: Promise<void> | undefined;
  let download: AbortController | undefined;
  let firstParticipantLoad = !options;
  async function load() {
    // All callers share this load, including any manual restarts of its download.
    const complete = firstParticipantLoad ? debugOperation("channel", "participant-runtime") : undefined;
    firstParticipantLoad = false;
    const started = performance.now();
    let restarts = 0;
    for (;;) {
      download = new AbortController();
      const { signal } = download;
      const finish = options?.track(download);
      let compiled: number | undefined;
      try {
        const module = await compileVerifiedWasm(url, signal);
        // Streamed compilation overlaps transfer. Mirror verification and any local fallback are included here.
        compiled = performance.now();
        signal.throwIfAborted();
        // bindgen caches a successful instantiation. Reject an incomplete or
        // swapped module before that cache can make a bad response permanent.
        if (!WebAssembly.Module.exports(module).some(item => item.kind === "function" && item.name === required)) {
          throw new Error("room_runtime_unavailable");
        }
        await init({ module_or_path: module });
        complete?.("ready", { restarts, fetchAndCompileMs: compiled - started, initializeMs: performance.now() - compiled });
        return;
      } catch (error) {
        if (!signal.aborted) {
          complete?.("failed", compiled === undefined
            ? { restarts, phase: "fetch-compile" } : { restarts, phase: "initialize", fetchAndCompileMs: compiled - started });
          throw error;
        }
        restarts++;
      } finally {
        download = undefined;
        finish?.();
      }
    }
  }
  return {
    initialize: () => ready ??= load().catch(error => {
      ready = undefined;
      if (options) throw new Error(options.failure, { cause: error });
      throw error;
    }),
    retry: () => download?.abort(),
  };
}

const participant = runtime(new URL("../pkg/piik_browser_bg.wasm", import.meta.url).href, "verify_conversation", initParticipant);
const writer = runtime(new URL("../pkg/piik_writer_bg.wasm", import.meta.url).href, "roomhost_new", initWriter,
  { track: trackWriterDownload, failure: "room_writer_unavailable" });

export const initializeRuntime = participant.initialize;
export const retryRuntimeDownload = participant.retry;
export const initializeWriter = writer.initialize;
