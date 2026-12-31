import { anySignal } from "../lib/abort-signal";
import { RANGE_BYTES, READ_WINDOW } from "../../shared/core-limits";

export interface WatchByteResult {
  mimeType: string;
  totalSize: number | null;
  bytes: Uint8Array;
  eof: boolean;
}
/** A null length at offset zero requests a complete HLS playlist snapshot. */
export type WatchByteReader<L extends number | null = number | null> = (resourceId: string, offset: number, length: L, signal: AbortSignal) => Promise<WatchByteResult>;
export interface WatchResourceLease { url: string; readonly failure?: string; close(): void }

/** Public outcomes from room delivery, the App source reader and the player's bounded reads. */
export const watchReaderFailures: ReadonlySet<string> = new Set([
  "watch_path_unavailable", "watch_read_busy", "watch_source_failed", "watch_source_changed", "unknown_outcome", "unsupported",
  "disconnected", "app_disconnected", "watch_source_unavailable", "watch_source_retired", "watch_resource_unavailable", "watch_resource_limit",
  "watch_media_timeout", "watch_media_unavailable", "watch_media_access_denied", "watch_media_changed", "watch_media_truncated", "invalid_watch_range_response",
  "watch_manifest_extension_unsupported", "watch_media_encryption_unsupported", "watch_live_hls_timeline_unsupported",
  "watch_media_credentials_unavailable", "watch_media_size_unavailable", "watch_media_range_unsupported", "watch_media_encoding_unsupported",
]);

/** Response budget for an individual local-player probe or iframe command, and for a room read. */
export const WATCH_MEDIA_RESPONSE_MS = 5_000;

/** How far a player loads ahead, as hls.js does by default. The reserve a viewer needs before they are moved lies within it. */
export const FORWARD_BUFFER_SECONDS = 30;
/** How much played video a player keeps, for a short step back. */
export const BACK_BUFFER_SECONDS = 30;

/** The reader can bound the next missing range or let the player cancel the request. */
export type WatchReadDeadline = "reader" | "player";

/** A player's reads share a window. A queued read waits for a slot or caller cancellation. */
export function windowWatchReads<L extends number | null>(read: WatchByteReader<L>, deadline: WatchReadDeadline): WatchByteReader<L> {
  let active = 0;
  const waiting = new Set<() => void>();
  // Each worker fetch shares one signal across its ordered range requests.
  const pending = new WeakMap<AbortSignal, Set<() => void>>();
  return async (resourceId, offset, length, signal) => {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const start = () => { signal.removeEventListener("abort", abort); active++; resolve(); };
      const abort = () => { waiting.delete(start); reject(signal.reason); };
      if (active < READ_WINDOW) start();
      else { waiting.add(start); signal.addEventListener("abort", abort, { once: true }); }
    });
    const expiry = deadline === "reader" ? new AbortController() : undefined;
    const reading = expiry ? anySignal([signal, expiry.signal]) : signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => { timer = setTimeout(() => expiry?.abort(), WATCH_MEDIA_RESPONSE_MS); };
    let ranges: Set<() => void> | undefined;
    if (expiry) {
      ranges = pending.get(signal);
      if (!ranges) pending.set(signal, ranges = new Set());
      if (ranges.size === 0) arm();
      ranges.add(arm);
    }
    try {
      reading.throwIfAborted();
      return await read(resourceId, offset, length, reading);
    } catch (error) {
      if (expiry?.signal.aborted && !signal.aborted) throw new Error("watch_media_timeout");
      throw error;
    } finally {
      clearTimeout(timer);
      expiry?.abort();
      if (ranges) {
        // Advance only on the oldest reply. Faster later reads cannot mask a stall.
        const head = ranges.values().next().value === arm;
        ranges.delete(arm);
        if (head && !signal.aborted) ranges.values().next().value?.();
      }
      active--;
      const next = waiting.values().next().value;
      if (next) { waiting.delete(next); next(); }
    }
  };
}

export function watchResourceUnavailable() {
  if (globalThis.isSecureContext !== true) return "watch_peer_requires_secure_context";
  if (!("serviceWorker" in navigator) || typeof MessageChannel === "undefined" || typeof ReadableStream === "undefined")
    return "watch_media_unsupported";
}

export function hasWatchMediaSource(): boolean {
  return typeof MediaSource !== "undefined" && typeof MediaSource.isTypeSupported === "function";
}

/** hls.js and Shaka both prefer the managed constructor, for playback and for codec checks. */
export function playerMediaSource(): typeof MediaSource | undefined {
  const platform = globalThis as typeof globalThis & { ManagedMediaSource?: typeof MediaSource };
  const source = platform.ManagedMediaSource ?? platform.MediaSource;
  return typeof source?.isTypeSupported === "function" ? source : undefined;
}

const workerPath = "/watch-media-worker.js";
const resourceIdPattern = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

type OpenResource = (port: MessagePort, resourceId: unknown) => void;
const pages = new WeakMap<ServiceWorkerContainer, Map<string, OpenResource>>();

// A fetch can finish looking up its page after the last player has closed.
// Keep one dispatcher for the page, but retain only open leases in it.
function pageReaders(worker: ServiceWorkerContainer) {
  const current = pages.get(worker);
  if (current) return current;
  const readers = new Map<string, OpenResource>();
  pages.set(worker, readers);
  worker.addEventListener("message", event => {
    if (event.data?.type !== "watch_resource_open") return;
    const port = event.ports[0];
    if (!port) return;
    const open = worker.controller && event.source === worker.controller && readers.get(event.data.leaseId);
    if (open) open(port, event.data.resourceId);
    else {
      port.postMessage({ error: "watch_media_failed" });
      port.close();
    }
  });
  return readers;
}

/** A page owns the reader lease; the worker holds only the current fetch's port. */
export async function openWatchResource(resourceId: string, read: WatchByteReader<number>, deadline: WatchReadDeadline, signal: AbortSignal): Promise<WatchResourceLease> {
  signal.throwIfAborted();
  const unavailable = watchResourceUnavailable();
  if (unavailable) throw new Error(unavailable);
  await new Promise<void>((resolve, reject) => {
    let finished = false, registered = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: unknown) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer); signal.removeEventListener("abort", abort);
      navigator.serviceWorker.removeEventListener("controllerchange", check);
      error ? reject(error) : resolve();
    };
    const abort = () => finish(signal.reason);
    const check = () => {
      if (registered && navigator.serviceWorker.controller?.scriptURL === new URL(workerPath, location.origin).href) finish();
    };
    signal.addEventListener("abort", abort, { once: true });
    navigator.serviceWorker.addEventListener("controllerchange", check);
    if (signal.aborted) { abort(); return; }
    // Registration belongs to the Browser and cannot be aborted, but its caller can retire.
    // A late completion must not start a controller wait or acquire a media lease.
    void navigator.serviceWorker.register(workerPath, { scope: "/" }).then(() => {
      if (finished) return;
      registered = true;
      timer = setTimeout(() => finish(new Error("watch_peer_unavailable")), 10000);
      check();
    }, () => finish(new Error("watch_peer_unavailable")));
  });
  signal.throwIfAborted();
  const leaseId = crypto.randomUUID(), requests = new Set<AbortController>();
  let closed = false;
  let latest: { failure: string | undefined } | undefined;
  const readBounded = windowWatchReads(read, deadline);
  const readers = pageReaders(navigator.serviceWorker);
  readers.set(leaseId, (port, id) => {
    const request = new AbortController();
    requests.add(request);
    // A pending retry or size probe has not delivered media yet. Late replies stay on their own port.
    const fetchState = { failure: latest?.failure };
    latest = fetchState;
    let advertisedSize: number | null = null;
    const close = () => request.abort();
    request.signal.addEventListener("abort", () => {
      requests.delete(request);
      port.postMessage({ error: "watch_media_failed" }); port.close();
    }, { once: true });
    port.onmessage = async ({ data }) => {
      if (data?.type === "cancel") { close(); return; }
      if (closed || typeof id !== "string" || !resourceIdPattern.test(id)) { close(); return; }
      const offset = data?.type === "stat" ? 0 : data?.offset;
      const requestedLength = data?.type === "stat" ? 1 : data?.length;
      if (!Number.isSafeInteger(data?.id) || !["stat", "read"].includes(data?.type)
        || !Number.isSafeInteger(offset) || offset < 0
        || (requestedLength !== undefined && (!Number.isSafeInteger(requestedLength) || requestedLength < 1))) { close(); return; }
      const length = Math.min(RANGE_BYTES, requestedLength ?? RANGE_BYTES);
      if (!Number.isSafeInteger(offset + length)) { close(); return; }
      try {
        // The reader owns route readiness and source I/O; the port owns cancellation.
        const result = await readBounded(id, offset, length, request.signal);
        request.signal.throwIfAborted();
        if (result.bytes.byteLength > length || (result.totalSize !== null && (!Number.isSafeInteger(result.totalSize) || result.totalSize < 0))) throw new Error("watch_media_failed");
        if (advertisedSize !== null && result.totalSize !== advertisedSize) throw new Error("watch_media_changed");
        advertisedSize = result.totalSize;
        const reply = { id: data.id, size: advertisedSize, mimeType: result.mimeType, window: READ_WINDOW, chunkSize: RANGE_BYTES };
        if (data.type === "stat") port.postMessage(reply);
        else {
          const bytes = new Uint8Array(result.bytes).buffer;
          port.postMessage({ ...reply, bytes }, [bytes]);
          if (result.bytes.byteLength) fetchState.failure = undefined;
        }
      } catch (error) {
        if (!request.signal.aborted)
          fetchState.failure = error instanceof Error && watchReaderFailures.has(error.message) ? error.message : undefined;
        close();
      }
    };
  });
  const close = () => {
    if (closed) return;
    closed = true; signal.removeEventListener("abort", close);
    latest = undefined; readers.delete(leaseId);
    for (const request of requests) request.abort();
  };
  signal.addEventListener("abort", close, { once: true });
  if (signal.aborted) { close(); signal.throwIfAborted(); }
  return { url: `/__watch-media/${leaseId}/${resourceId}`, get failure() { return latest?.failure; }, close };
}
