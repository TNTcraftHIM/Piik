import type { HlsConfig, Loader, LoaderCallbacks, LoaderConfiguration, LoaderContext, LoaderResponse, LoaderStats, RetryConfig } from "hls.js";
import { mediaFragmentBytes } from "../../shared/media-resource";
import { windowWatchReads, type WatchByteReader, type WatchReadDeadline } from "./watch-resource";
import { readWatchWindows, WATCH_READ_SIZE } from "./watch-read-windows";

// hls.js resolves rewritten UUID basenames here; these URLs never enter fetch().
const resourceOrigin = "https://watch-media.invalid";
const resourcePath = /^\/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
export function watchHlsUrl(resourceId: string): string { return `${resourceOrigin}/${resourceId}`; }

/** hls.js's rule for a retry its loader performs (utils/error-helper.ts shouldRetry, retryForHttpStatus): within
 * maxNumRetry, a timeout or a status that is neither 0 nor 4xx, unless the policy's own callback decides. */
function retries(policy: RetryConfig | null, count: number, timeout: boolean, response: LoaderResponse & { code: number }): policy is RetryConfig {
  if (!policy) return false;
  const retry = count < policy.maxNumRetry && (timeout || response.code !== 0 && (response.code < 400 || response.code > 499));
  return policy.shouldRetry ? policy.shouldRetry(policy, count, timeout, response, retry) : retry;
}
/** hls.js's delay before a retry (utils/error-helper.ts getRetryDelay). */
const retryDelay = (policy: RetryConfig, count: number) =>
  Math.min((policy.backoff === "linear" ? 1 : 2 ** count) * policy.retryDelayMs, policy.maxRetryDelayMs);

/** One player's HLS requests share one window of source reads; a request beyond it waits its turn. */
export function createWatchHlsLoader(sourceRead: WatchByteReader, lifetime: AbortSignal,
  deadline: WatchReadDeadline = "player"): HlsConfig["loader"] {
  const read = windowWatchReads(sourceRead, deadline);
  return class WatchHlsLoader implements Loader<LoaderContext> {
    context: LoaderContext | null = null;
    stats: LoaderStats = { aborted: false, loaded: 0, total: 0, retry: 0, chunkCount: 0, bwEstimate: 0,
      loading: { start: 0, first: 0, end: 0 }, parsing: { start: 0, end: 0 }, buffering: { start: 0, first: 0, end: 0 } };
    private controller = new AbortController();
    private callbacks: LoaderCallbacks<LoaderContext> | null = null;
    private timer?: ReturnType<typeof setTimeout>;
    private finished = false;
    private cancel = () => this.abort();

    /** Honours the policy hls.js hands it as its own loaders do (utils/base-loader.ts loadtimeout and retry,
     * utils/xhr-loader.ts): hls.js hands retries only for a manifest (and a key), so nothing is retried twice. */
    load(context: LoaderContext, config: LoaderConfiguration, callbacks: LoaderCallbacks<LoaderContext>): void {
      this.context = context; this.callbacks = callbacks;
      this.stats.loading.start = performance.now();
      lifetime.addEventListener("abort", this.cancel, { once: true });
      if (lifetime.aborted) { this.abort(); return; }
      const { maxTimeToFirstByteMs, maxLoadTimeMs, timeoutRetry, errorRetry } = config.loadPolicy;
      const attempt = () => {
        const controller = this.controller = new AbortController(), started = performance.now();
        const current = () => !this.finished && !controller.signal.aborted && this.controller === controller;
        // A route under repair and a full session are passing: a timeout and a 503 are what a policy retries.
        const failed = (text: string) => {
          if (!current()) return;
          controller.abort(); clearTimeout(this.timer);
          const timeout = text === "watch_media_timeout", response = { url: context.url, data: undefined, code: text === "watch_read_busy" ? 503 : 0, text };
          const policy = timeout ? timeoutRetry : errorRetry;
          if (retries(policy, this.stats.retry, timeout, response)) {
            this.timer = setTimeout(attempt, retryDelay(policy, this.stats.retry++));
            return;
          }
          if (!this.finish()) return;
          if (timeout) { this.stats.aborted = true; callbacks.onTimeout(this.stats, context, null); }
          else callbacks.onError({ code: response.code, text }, context, null, this.stats);
        };
        const arm = (duration: number) => {
          clearTimeout(this.timer);
          // A room read carries the reader's deadline; a page source's follows the player's load policy.
          if (deadline === "player" && Number.isFinite(duration)) this.timer = setTimeout(() => failed("watch_media_timeout"), Math.max(0, duration));
        };
        arm(Math.min(maxTimeToFirstByteMs, maxLoadTimeMs));
        void this.read(context, controller.signal, () => {
          this.stats.loading.first = performance.now();
          arm(maxLoadTimeMs - (this.stats.loading.first - started));
        }).then(data => {
          if (!current() || !this.finish()) return;
          const stats = this.stats;
          stats.loading.end = performance.now();
          const elapsed = stats.loading.end - stats.loading.start;
          stats.bwEstimate = elapsed > 0 ? stats.loaded * 8000 / elapsed : 0;
          callbacks.onProgress?.(stats, context, data, null);
          callbacks.onSuccess({ url: context.url, code: 200, data }, stats, context, null);
        }, error => failed(error instanceof Error ? error.message : "watch_media_failed"));
      };
      attempt();
    }

    private async read(context: LoaderContext, signal: AbortSignal, first: () => void): Promise<string | ArrayBuffer> {
      const url = new URL(context.url);
      if (url.origin !== resourceOrigin || !resourcePath.test(url.pathname) || url.search || url.hash)
        throw new Error("watch_resource_unavailable");
      const id = url.pathname.slice(1);
      // hls.js uses rangeEnd=0 for ordinary whole-resource requests.
      const requestedEnd = context.rangeEnd === 0 ? undefined : context.rangeEnd;
      const start = requestedEnd === undefined ? 0 : context.rangeStart ?? 0;
      if (!Number.isSafeInteger(start) || start < 0 || requestedEnd !== undefined && (!Number.isSafeInteger(requestedEnd) || requestedEnd <= start))
        throw new Error("invalid_watch_range");
      // A live playlist is one atomic response; stat-then-range reads could mix revisions.
      if (context.responseType !== "arraybuffer") {
        if (requestedEnd !== undefined) throw new Error("invalid_watch_range");
        const snapshot = await read(id, 0, null, signal);
        signal.throwIfAborted(); first();
        if (!snapshot.eof || snapshot.totalSize !== snapshot.bytes.length) throw new Error("watch_media_truncated");
        this.stats.total = this.stats.loaded = snapshot.bytes.length;
        return new TextDecoder().decode(snapshot.bytes);
      }
      const firstLength = Math.min(WATCH_READ_SIZE, (requestedEnd ?? Infinity) - start);
      const initial = await read(id, start, firstLength, signal);
      signal.throwIfAborted(); first();
      const size = initial.totalSize;
      if (size === null || !Number.isSafeInteger(size) || size < 0) throw new Error("watch_media_size_unavailable");
      const end = requestedEnd ?? size;
      if (end > size || start > end) throw new Error("watch_media_truncated");
      if (end - start > mediaFragmentBytes()) throw new Error("watch_resource_limit");
      const bytes = new Uint8Array(end - start);
      this.stats.total = bytes.length;
      if (initial.bytes.length !== Math.min(end - start, firstLength))
        throw new Error("watch_media_truncated");
      bytes.set(initial.bytes);
      const next = start + initial.bytes.length;
      this.stats.loaded = initial.bytes.length;
      for await (const window of readWatchWindows(read, id, { start: next, end, size }, signal, length => { this.stats.loaded += length; }))
        bytes.set(window.bytes, window.offset - start);
      return bytes.buffer;
    }

    private finish(): boolean {
      if (this.finished) return false;
      this.finished = true; clearTimeout(this.timer);
      lifetime.removeEventListener("abort", this.cancel);
      return true;
    }
    abort(): void {
      if (!this.finish()) return;
      this.stats.aborted = true; this.controller.abort();
      if (this.context) this.callbacks?.onAbort?.(this.stats, this.context, null);
    }
    destroy(): void { this.callbacks = null; this.abort(); this.context = null; }
  };
}
