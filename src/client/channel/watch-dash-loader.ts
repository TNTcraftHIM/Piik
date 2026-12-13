import { anySignal } from "../lib/abort-signal";
import type shaka from "shaka-player";
import {
  mediaFragmentBytes,
  mediaManifestBytes,
} from "../../shared/media-resource";
import { windowWatchReads, type WatchByteReader } from "./watch-resource";
import { readWatchWindows, watchReadSize } from "./watch-read-windows";

/** One Shaka player binds one opaque Native resource graph; no origin URLs cross this adapter. */
export function attachWatchDashReader(
  library: typeof shaka,
  player: shaka.Player,
  read: WatchByteReader<number>,
  lifetime: AbortSignal,
) {
  const scheme = `piikwatch${crypto.randomUUID().replaceAll("-", "")}`,
    base = `${scheme}://source/`;
  const bounded = windowWatchReads(read, "player"),
    requests = new Set<AbortController>();
  const unavailable = () => new Error("watch_source_unavailable");
  const parse = (
    uri: string,
    type: shaka.net.NetworkingEngine.RequestType,
    request: shaka.extern.Request,
  ): string => {
    const url = new URL(uri);
    if (
      url.protocol !== `${scheme}:` ||
      url.hostname !== "source" ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !/^\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(url.pathname) ||
      ![
        library.net.NetworkingEngine.RequestType.MANIFEST,
        library.net.NetworkingEngine.RequestType.SEGMENT,
      ].includes(type) ||
      request.method !== "GET" ||
      request.body ||
      request.allowCrossSiteCredentials
    )
      throw unavailable();
    return url.pathname.slice(1);
  };
  const filter: shaka.extern.RequestFilter = (type, request) => {
    for (const uri of request.uris) parse(uri, type, request);
  };
  const network = player.getNetworkingEngine()!;
  network.registerRequestFilter(filter);
  // A route under repair and a full session are passing. Shaka retries a plugin's rejection by
  // retryParameters only when it is a RECOVERABLE shaka.util.Error; a plain Error ends the request.
  const { Severity, Category, Code } = library.util.Error;
  const passing = (error: unknown, uri: string, type: shaka.net.NetworkingEngine.RequestType): unknown => {
    const code = error instanceof Error ? error.message : undefined;
    if (code === "watch_media_timeout")
      return new library.util.Error(Severity.RECOVERABLE, Category.NETWORK, Code.TIMEOUT, uri, type);
    if (code === "watch_read_busy")
      return new library.util.Error(Severity.RECOVERABLE, Category.NETWORK, Code.BAD_HTTP_STATUS, uri, 503, code, {}, type, uri);
    return error;
  };
  const plugin: shaka.extern.SchemePlugin = (uri, request, type, progress) => {
    const controller = new AbortController(),
      signal = anySignal([lifetime, controller.signal]);
    const work = (async (): Promise<shaka.extern.Response> => {
      const id = parse(uri, type, request);
      signal.throwIfAborted();
      requests.add(controller);
      // Shaka's scheme plugin owns the whole-attempt timeout, as its HTTP plugins do.
      const { timeout } = request.retryParameters;
      const timer = timeout ? setTimeout(() => controller.abort(new Error("watch_media_timeout")), timeout) : undefined;
      try {
        const began = performance.now();
        const range = Object.entries(request.headers).find(([key]) => key.toLowerCase() === "range")?.[1];
        const match = range && /^bytes=(\d+)-(\d*)$/.exec(range);
        if (range && !match) throw unavailable();
        const start = match ? Number(match[1]) : 0;
        const requestedEnd = match && match[2] ? Number(match[2]) + 1 : undefined;
        if (!Number.isSafeInteger(start) || requestedEnd !== undefined &&
          (!Number.isSafeInteger(requestedEnd) || requestedEnd <= start)) throw unavailable();
        const budget =
          type === library.net.NetworkingEngine.RequestType.MANIFEST
            ? mediaManifestBytes()
            : mediaFragmentBytes();
        if (requestedEnd !== undefined && requestedEnd - start > budget) throw new Error("watch_resource_limit");
        const length = Math.min(watchReadSize(), (requestedEnd ?? Infinity) - start);
        const first = await bounded(id, start, length, signal);
        signal.throwIfAborted();
        const size = first.totalSize;
        if (size === null || !Number.isSafeInteger(size) || size < 0) throw unavailable();
        const end = requestedEnd ?? size;
        if (end > size || range && start >= end) throw unavailable();
        if (end - start > budget) throw new Error("watch_resource_limit");
        const bytes = new Uint8Array(end - start);
        if (first.bytes.length !== Math.min(bytes.length, length)) throw new Error("watch_media_truncated");
        bytes.set(first.bytes);
        let done = first.bytes.length, progressedAt = performance.now();
        progress(progressedAt - began, done, bytes.length - done);
        for await (const part of readWatchWindows(
          bounded,
          id,
          { start: start + done, end, size },
          signal,
          length => {
            done += length;
            const now = performance.now();
            progress(now - progressedAt, length, bytes.length - done);
            progressedAt = now;
          },
        )) {
          bytes.set(part.bytes, part.offset - start);
        }
        signal.throwIfAborted();
        return {
          uri,
          originalUri: uri,
          originalRequest: request,
          data: bytes.buffer,
          headers: { "content-type": first.mimeType },
          status: range ? 206 : 200,
          timeMs: performance.now() - began,
          fromCache: false,
        };
      } finally {
        clearTimeout(timer);
        requests.delete(controller);
      }
    })().catch(error => { throw passing(signal.aborted ? signal.reason : error, uri, type); })
      .finally(() => controller.abort());
    return new library.util.AbortableOperation(work, () => {
      controller.abort();
      return work.then(
        () => {},
        () => {},
      );
    });
  };
  library.net.NetworkingEngine.registerScheme(
    scheme,
    plugin,
    library.net.NetworkingEngine.PluginPriority.APPLICATION,
    true,
  );
  const close = () => {
    for (const controller of requests) controller.abort();
    network.unregisterRequestFilter(filter);
    library.net.NetworkingEngine.unregisterScheme(scheme);
    lifetime.removeEventListener("abort", close);
  };
  lifetime.addEventListener("abort", close, { once: true });
  return { url: (id: string) => base + id, close };
}
