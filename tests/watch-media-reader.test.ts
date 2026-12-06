import { WatchDashMedia } from "../src/client/channel/watch-dash-media";
import Hls from "hls.js";
import { afterEach, expect, test, vi } from "vitest";
import { AppPageMedia, canReceivePeerWatch, createResourceWatchMedia, HTMLVideoMedia, peerWatchUnavailable, needsPeerWatchProbe, probeWatchHls, type WatchMediaEvent, type WatchMediaState } from "../src/client/channel/watch-media";
import { M3U8Parser, watchHlsFailure } from "../src/client/channel/watch-hls";
import { channelErrorPresentation } from "../src/client/ui/error-presentation";
import { t } from "../src/client/ui/copy";
import { WatchPlayer } from "../src/client/channel/watch-playback";
import { supportsWatchTrack } from "../src/client/channel/watch-plan";

function video() {
  return Object.assign(new EventTarget(), { requestVideoFrameCallback: () => 1, cancelVideoFrameCallback: () => {}, src: "", readyState: 0, buffered: { length: 0, start: vi.fn(), end: vi.fn() }, error: null,
    pause: vi.fn(), load: vi.fn(), remove: vi.fn(), removeAttribute: vi.fn() });
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

test("a native-only HLS creator requires an ended media playlist and keeps proven VOD", async () => {
  vi.spyOn(Hls, "isSupported").mockReturnValue(false);
  const v = Object.assign(video(), { currentTime: 0, duration: 120, paused: true, playbackRate: 1, readyState: 2 });
  vi.stubGlobal("document", { createElement: () => v });
  const base = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nsegment.ts\n";
  const fetcher = vi.fn(async () => new Response(base + "#EXT-X-ENDLIST\n"));
  vi.stubGlobal("fetch", fetcher);
  const vod = new HTMLVideoMedia("https://media.test/vod.m3u8", "hls");
  await expect(vod.read()).resolves.toMatchObject({ readyState: 2 }); expect(v.src).toContain("vod.m3u8"); vod.close();
  fetcher.mockImplementation(async () => new Response(base));
  const live = new HTMLVideoMedia("https://media.test/live.m3u8", "hls");
  await expect(live.read()).rejects.toThrow("watch_live_timeline_unsupported"); live.close();
  fetcher.mockImplementation(async () => new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nvariant.m3u8\n"));
  const master = new HTMLVideoMedia("https://media.test/master.m3u8", "hls");
  await expect(master.read()).rejects.toThrow("watch_source_inspection_unavailable"); master.close();
});

test("closing after native HLS inspection prevents assigning a retired source", async () => {
  vi.spyOn(Hls, "isSupported").mockReturnValue(false);
  const v = video();
  vi.stubGlobal("document", { createElement: () => v });
  vi.stubGlobal("fetch", async () => new Response("#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nsegment.ts\n#EXT-X-ENDLIST\n"));
  const parse = M3U8Parser.parseLevelPlaylist;
  const validation = vi.spyOn(M3U8Parser, "parseLevelPlaylist").mockImplementation((...args) => {
    const details = parse.apply(M3U8Parser, args);
    queueMicrotask(() => media.close());
    return details;
  });
  const media = new HTMLVideoMedia("https://media.test/vod.m3u8", "hls");
  await media.read();
  expect(validation).toHaveBeenCalledOnce();
  expect(v.remove).toHaveBeenCalledOnce();
  expect(v.src).toBe("");
});

test("an extensionless DASH response opens the DASH player without consuming the manifest probe body", async () => {
  const element = video();
  vi.stubGlobal("document", { createElement: () => element });
  const cancelled = vi.fn();
  const stream = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("<MPD/>")); }, cancel: cancelled });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(stream, { headers: { "Content-Type": "application/dash+xml; charset=UTF-8" } })));
  const open = vi.spyOn(WatchDashMedia.prototype, "open").mockResolvedValue();
  const media = new HTMLVideoMedia("https://media.test/presentation");
  try {
    await media.read();
    expect(open).toHaveBeenCalledOnce();
    expect(cancelled).toHaveBeenCalledOnce();
    expect(element.src).toBe("");
  } finally { media.close(); }
});
test("an opaque manifest accepts a normal GET and cancels its body after inspecting the prefix", async () => {
  vi.spyOn(Hls, "isSupported").mockReturnValue(false);
  const v = video(); vi.stubGlobal("document", { createElement: () => v });
  const cancel = vi.fn(), stream = new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode("\uFEFF#EXTM3U")); }, cancel,
  });
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => new Headers(init.headers).has("range")
    ? new Response(null, { status: 416 }) : new Response(stream));
  vi.stubGlobal("fetch", fetcher);
  const viewer = new HTMLVideoMedia("https://media.test/opaque", undefined, "program");
  await expect(viewer.read()).rejects.toThrow("watch_live_timeline_unsupported");
  expect(fetcher).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalledOnce();
  viewer.close();
});

test.each(["application/vnd.apple.mpegurl", "application/octet-stream"])(
  "native HLS proves an opaque VOD from one %s response", async (contentType) => {
    vi.spyOn(Hls, "isSupported").mockReturnValue(false);
    const v = Object.assign(video(), { currentTime: 0, duration: 2, paused: true, playbackRate: 1, readyState: 2 });
    vi.stubGlobal("document", { createElement: () => v });
    const encoder = new TextEncoder();
    const fetcher = vi.fn(async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode("#EXT"));
        controller.enqueue(encoder.encode("M3U\n#" + " ".repeat(512) + "\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nsegment.ts\n"));
        controller.enqueue(encoder.encode("#EXT-X-ENDLIST\n"));
        controller.close();
      },
    }), { headers: { "content-type": contentType } }));
    vi.stubGlobal("fetch", fetcher);
    const url = "https://media.test/opaque";
    const media = new HTMLVideoMedia(url);
    try {
      await expect(media.read()).resolves.toMatchObject({ readyState: 2 });
      expect(fetcher).toHaveBeenCalledOnce();
      expect(v.src).toBe(url);
      expect((await fetcher.mock.results[0].value).body?.locked).toBe(false);
    } finally { media.close(); }
  },
);

test("native HLS proves VOD across a large prefetched chunk", async () => {
  vi.spyOn(Hls, "isSupported").mockReturnValue(false);
  const v = video();
  vi.stubGlobal("document", { createElement: () => v });
  const fetcher = vi.fn(async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("#EXTM3U\n#" + "x".repeat(1024 * 1024) + "\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\ns.ts\n#EXT-X-ENDLIST\n"));
      controller.close();
    },
  })));
  vi.stubGlobal("fetch", fetcher);
  const media = new HTMLVideoMedia("https://media.test/opaque");
  try {
    await media.read();
    expect(fetcher).toHaveBeenCalledOnce();
    expect(v.src).toBe("https://media.test/opaque");
  } finally { media.close(); }
});

test("closing during native HLS proof aborts the original response and releases its reader", async () => {
  vi.spyOn(Hls, "isSupported").mockReturnValue(false);
  const v = video();
  vi.stubGlobal("document", { createElement: () => v });
  let started!: () => void;
  const reading = new Promise<void>(resolve => { started = resolve; });
  const aborted = vi.fn();
  let fail!: (reason: unknown) => void;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { fail = reason => controller.error(reason); },
    pull: started,
  }, { highWaterMark: 0 });
  const manifest = new Response(stream, { headers: { "content-type": "application/vnd.apple.mpegurl" } });
  const fetcher = vi.fn(async (_url: string, { signal }: RequestInit) => {
    signal?.addEventListener("abort", () => { aborted(); fail(signal.reason); }, { once: true });
    return manifest;
  });
  vi.stubGlobal("fetch", fetcher);
  const media = new HTMLVideoMedia("https://media.test/opaque");
  try {
    const waiting = media.read();
    await Promise.race([reading, waiting]);
    media.close();
    await waiting;
    expect(fetcher).toHaveBeenCalledOnce();
    expect(aborted).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
    expect(v.src).toBe("");
  } finally { media.close(); }
});

test("failed format inspection remains unknown for a creator while explicit files and declared viewers remain usable", async () => {
  vi.spyOn(Hls, "isSupported").mockReturnValue(false);
  const v = Object.assign(video(), { currentTime: 0, duration: 120, paused: true, playbackRate: 1, readyState: 2 });
  vi.stubGlobal("document", { createElement: () => v });
  const fetcher = vi.fn(async () => { throw new TypeError("Failed to fetch"); }); vi.stubGlobal("fetch", fetcher);
  const unknown = new HTMLVideoMedia("https://media.test/opaque");
  await expect(unknown.read()).rejects.toThrow("watch_source_inspection_unavailable"); unknown.close();
  fetcher.mockClear();
  const file = new HTMLVideoMedia("https://media.test/known-file", "file");
  await expect(file.read()).resolves.toMatchObject({ readyState: 2 }); expect(fetcher).not.toHaveBeenCalled(); file.close();
  const viewer = new HTMLVideoMedia("https://media.test/opaque", undefined, "media");
  await expect(viewer.read()).resolves.toMatchObject({ readyState: 2 }); viewer.close();
});

test.each([[2, "watch_media_unavailable"], [3, "watch_media_decode_failed"], [4, "watch_media_unplayable"]])(
  "MediaError code %s reaches the player as %s without exposing the platform message", async (code, expected) => {
    const v = video(); vi.stubGlobal("document", { createElement: () => v });
    const media = new HTMLVideoMedia("https://media.test/private?grant=secret", "file");
    const player = new WatchPlayer("room", false, media, vi.fn());
    Object.defineProperty(v, "error", { value: { code, message: "https://media.test/private?grant=secret" } });
    try {
      v.dispatchEvent(new Event("error"));
      await vi.waitFor(() => expect(player.error).toBe(expected));
      await expect(media.ready(new AbortController().signal)).rejects.toThrow(expected);
      if (code === 4) {
        for (const lang of ["en", "zh", "zh-Hant", "ja", "ko"] as const) {
          const failure = channelErrorPresentation(player.error, key => t(lang, key));
          expect(failure.message).toBe(t(lang, "watch.sourceUnplayable"));
          expect(failure.connectionHelp).toBe(false);
        }
      }
    } finally { player.close(); }
  });

test.each([401, 403])("HLS HTTP %s presents the source access failure", code => {
  const error = watchHlsFailure({ type: Hls.ErrorTypes.NETWORK_ERROR, details: Hls.ErrorDetails.FRAG_LOAD_ERROR,
    response: { url: "https://private.invalid/?token=secret", code, data: undefined, text: "private response" } });
  expect(channelErrorPresentation(error, key => t("en", key)).message).toBe(t("en", "watch.mediaAccessDenied"));
});

test("fatal HLS facts distinguish codec support and input loading without guessing decode", () => {
  expect(watchHlsFailure({ type: Hls.ErrorTypes.MEDIA_ERROR, details: Hls.ErrorDetails.BUFFER_INCOMPATIBLE_CODECS_ERROR })).toBe("watch_media_unsupported");
  expect(watchHlsFailure({ type: Hls.ErrorTypes.NETWORK_ERROR, details: Hls.ErrorDetails.FRAG_LOAD_TIMEOUT })).toBe("watch_media_unavailable");
  expect(watchHlsFailure({ type: Hls.ErrorTypes.NETWORK_ERROR, details: Hls.ErrorDetails.MANIFEST_PARSING_ERROR })).toBe("watch_invalid_manifest");
  expect(watchHlsFailure({ type: Hls.ErrorTypes.MEDIA_ERROR, details: Hls.ErrorDetails.BUFFER_APPEND_ERROR })).toBe("watch_media_failed");
});

test("a browser registration refusal reaches readiness as a page capability failure", async () => {
  const v = video(); vi.stubGlobal("document", { createElement: () => v });
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("navigator", { serviceWorker: Object.assign(new EventTarget(), { register: async () => {
    throw new DOMException("An SSL certificate error occurred when fetching the script.", "SecurityError");
  } }) });
  const media = createResourceWatchMedia({ resourceId: "11111111-1111-4111-8111-111111111111", format: "file" }, vi.fn(), { deadline: "reader" });
  const waiting = media.ready(new AbortController().signal);
  await expect(waiting).rejects.toThrow("watch_peer_unavailable"); media.close();
});

test("readiness cancellation remains immediate while setup is pending", async () => {
  vi.useFakeTimers(); const v = video(); vi.stubGlobal("document", { createElement: () => v });
  const media = new HTMLVideoMedia(() => new Promise(() => {}), "file"), lifetime = new AbortController();
  const waiting = media.ready(lifetime.signal); const check = expect(waiting).rejects.toMatchObject({ name: "AbortError" });
  lifetime.abort(); await check; expect(vi.getTimerCount()).toBe(0); media.close();
});

test("a slow resource setup and later media event complete without an invented readiness failure", async () => {
  vi.useFakeTimers(); const v = video(); vi.stubGlobal("document", { createElement: () => v });
  let finish!: (resource: { url: string; close(): void }) => void;
  const media = new HTMLVideoMedia(() => new Promise(resolve => { finish = resolve; }), "file");
  const waiting = media.ready(new AbortController().signal);
  let ready = false; void waiting.then(() => { ready = true; });
  await vi.advanceTimersByTimeAsync(30000); expect(ready).toBe(false);
  finish({ url: "https://media.test/video", close() {} });
  await vi.advanceTimersByTimeAsync(30000); expect(ready).toBe(false);
  v.readyState = 2; v.dispatchEvent(new Event("loadeddata"));
  await waiting; media.close(); expect(vi.getTimerCount()).toBe(0);
});

test("HLS can receive through the Reader when Service Workers are unavailable", async () => {
  const probe = vi.spyOn(Hls, "isSupported").mockReturnValue(true);
  vi.stubGlobal("isSecureContext", false); vi.stubGlobal("navigator", {});
  expect(needsPeerWatchProbe("hls")).toBe(true);
  await Promise.all([probeWatchHls(), probeWatchHls()]);
  expect(canReceivePeerWatch("hls")).toBe(true); expect(canReceivePeerWatch("file")).toBe(false);
  expect(needsPeerWatchProbe("hls")).toBe(false);
  expect(probe).toHaveBeenCalledOnce();
  probe.mockReturnValue(false);
  await probeWatchHls();
  expect(canReceivePeerWatch("hls")).toBe(false);
  const v = video(); vi.stubGlobal("document", { createElement: () => v });
  const media = createResourceWatchMedia({ resourceId: "11111111-1111-4111-8111-111111111111", format: "hls" }, vi.fn(), { deadline: "reader" });
  await expect(media.ready(new AbortController().signal)).rejects.toThrow("watch_peer_requires_secure_context"); media.close();
});

test("managed-only DASH reaches its reader and uses the player's codec probe", () => {
  const isTypeSupported = vi.fn(() => false);
  vi.stubGlobal("MediaSource", undefined);
  vi.stubGlobal("ManagedMediaSource", { isTypeSupported });
  vi.stubGlobal("isSecureContext", false);
  expect(canReceivePeerWatch("dash")).toBe(true);
  expect(supportsWatchTrack("video/mp4", "avc1.640028")).toBe(false);
  expect(isTypeSupported).toHaveBeenCalledWith('video/mp4; codecs="avc1.640028"');
  expect(canReceivePeerWatch("file")).toBe(false);
});

test("DASH requires MSE even when the worker can receive HLS and files", () => {
  vi.stubGlobal("isSecureContext", true); vi.stubGlobal("navigator", { serviceWorker: {} });
  vi.stubGlobal("MediaSource", {});
  expect(peerWatchUnavailable("dash")).toBe("watch_media_unsupported");
  expect(canReceivePeerWatch("dash")).toBe(false);
  expect(canReceivePeerWatch("hls")).toBe(true);
  expect(needsPeerWatchProbe("hls")).toBe(false);
  expect(canReceivePeerWatch("file")).toBe(true);
  expect(canReceivePeerWatch()).toBe(true);
  vi.stubGlobal("isSecureContext", false);
  vi.stubGlobal("MediaSource", { isTypeSupported: () => false });
  expect(canReceivePeerWatch("dash")).toBe(true);
  expect(canReceivePeerWatch("file")).toBe(true);
  expect(canReceivePeerWatch()).toBe(false);
});

test("peer HLS preserves controlled Reader failure boundaries without publishing arbitrary response text", () => {
  for (const code of ["watch_path_unavailable", "watch_media_timeout", "watch_source_failed", "unknown_outcome", "unsupported",
    "disconnected", "app_disconnected", "watch_resource_unavailable", "watch_media_unavailable", "watch_media_changed",
    "watch_media_truncated", "invalid_watch_range_response", "watch_media_credentials_unavailable", "watch_media_size_unavailable",
    "watch_media_range_unsupported", "watch_media_encoding_unsupported", "watch_manifest_extension_unsupported", "watch_media_encryption_unsupported"]) {
    const error = { type: Hls.ErrorTypes.NETWORK_ERROR, details: Hls.ErrorDetails.MANIFEST_LOAD_ERROR,
      response: { url: "https://watch-media.invalid/resource", code: 0, data: undefined, text: code } };
    expect(watchHlsFailure(error, true)).toBe(code);
    expect(watchHlsFailure(error)).toBe("watch_media_unavailable");
    // A reader outcome reported with a retryable status still names the reader's outcome once retries are spent.
    expect(watchHlsFailure({ ...error, response: { ...error.response, code: 503 } }, true)).toBe(code);
  }
  expect(watchHlsFailure({ type: Hls.ErrorTypes.NETWORK_ERROR, details: Hls.ErrorDetails.FRAG_LOAD_ERROR,
    response: { url: "https://watch-media.invalid/resource", code: 0, data: undefined, text: "https://private.invalid/?token=secret" } }, true)).toBe("watch_media_unavailable");
});

test.each([Hls.ErrorDetails.FRAG_LOAD_TIMEOUT, Hls.ErrorDetails.LEVEL_LOAD_TIMEOUT, Hls.ErrorDetails.AUDIO_TRACK_LOAD_TIMEOUT,
  Hls.ErrorDetails.SUBTITLE_TRACK_LOAD_TIMEOUT, Hls.ErrorDetails.MANIFEST_LOAD_TIMEOUT])("a reader timeout that outlives hls.js retries (%s) names the read timeout", details => {
  expect(watchHlsFailure({ type: Hls.ErrorTypes.NETWORK_ERROR, details }, true)).toBe("watch_media_timeout");
  expect(watchHlsFailure({ type: Hls.ErrorTypes.NETWORK_ERROR, details })).toBe("watch_media_unavailable");
});

test("App error during readiness rejects immediately even when its pending state read succeeds", async () => {
  vi.useFakeTimers();
  let emit!: (event: WatchMediaEvent) => void, resolveRead!: (state: WatchMediaState) => void;
  const media = new AppPageMedia({
    read: () => new Promise(resolve => { resolveRead = resolve; }), patch: async () => {}, focus: async () => {}, close() {},
    listen(listener) { emit = listener; return () => {}; },
  });
  try {
    await media.opening;
    const waiting = media.ready(new AbortController().signal);
    const rejected = expect(waiting).rejects.toThrow("watch_media_failed");
    await vi.advanceTimersByTimeAsync(0);
    emit("error");
    resolveRead({ position: 0, paused: true, rate: 1, duration: 60, readyState: 4, ended: false, buffered: [[0, 60]] });
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
  } finally { media.close(); }
});
