import { WatchDashMedia } from "../src/client/channel/watch-dash-media";
import Hls from "hls.js";
import { afterEach, expect, test, vi } from "vitest";
import { AppPageMedia, canReceivePeerWatch, createResourceWatchMedia, HTMLVideoMedia, peerWatchUnavailable, type WatchMediaEvent, type WatchMediaState } from "../src/client/channel/watch-media";
import { watchHlsFailure } from "../src/client/channel/watch-hls";
import { channelErrorPresentation } from "../src/client/ui/error-presentation";
import { t } from "../src/client/ui/copy";
import { WatchPlayer } from "../src/client/channel/watch-playback";
import { supportsWatchTrack } from "../src/client/channel/watch-plan";

function video() {
  return Object.assign(new EventTarget(), { requestVideoFrameCallback: () => 1, cancelVideoFrameCallback: () => {}, src: "", readyState: 0, buffered: { length: 0, start: vi.fn(), end: vi.fn() }, error: null,
    pause: vi.fn(), load: vi.fn(), remove: vi.fn(), removeAttribute: vi.fn() });
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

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
test.each([["application/octet-stream", ["\uFEFF#EXT", "M3U"]], ["application/vnd.apple.mpegurl", ["\n"]]])(
  "an opaque manifest sent as %s is known from one GET, and a browser hls.js cannot play in refuses it", async (contentType, chunks) => {
    vi.spyOn(Hls, "isSupported").mockReturnValue(false);
    const v = video(); vi.stubGlobal("document", { createElement: () => v });
    const cancel = vi.fn(), stream = new ReadableStream({
      start(controller) { for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk)); }, cancel,
    });
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => new Headers(init.headers).has("range")
      ? new Response(null, { status: 416 }) : new Response(stream, { headers: { "content-type": contentType } }));
    vi.stubGlobal("fetch", fetcher);
    const media = new HTMLVideoMedia("https://media.test/opaque");
    await expect(media.read()).rejects.toThrow("watch_media_unsupported");
    expect(fetcher).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
    expect(v.src).toBe("");
    media.close();
  });

test("failed format inspection remains unknown for a creator while explicit files and declared viewers remain usable", async () => {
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
  const media = createResourceWatchMedia({ resourceId: "11111111-1111-4111-8111-111111111111", format: "file" }, vi.fn());
  const waiting = media.ready(new AbortController().signal);
  await expect(waiting).rejects.toThrow("watch_peer_unavailable"); media.close();
});

test("readiness cancellation remains immediate while setup is pending", async () => {
  vi.useFakeTimers(); const v = video(); vi.stubGlobal("document", { createElement: () => v });
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("navigator", { serviceWorker: Object.assign(new EventTarget(), { register: () => new Promise(() => {}) }) });
  const media = createResourceWatchMedia({ resourceId: "11111111-1111-4111-8111-111111111111", format: "file" }, vi.fn()), lifetime = new AbortController();
  const waiting = media.ready(lifetime.signal); const check = expect(waiting).rejects.toMatchObject({ name: "AbortError" });
  lifetime.abort(); await check; expect(vi.getTimerCount()).toBe(0); media.close();
});

test("a slow resource setup and later media event complete without an invented readiness failure", async () => {
  vi.useFakeTimers(); const v = video(); vi.stubGlobal("document", { createElement: () => v });
  let registered!: () => void;
  vi.stubGlobal("isSecureContext", true); vi.stubGlobal("location", { origin: "https://piik.test" });
  vi.stubGlobal("navigator", { serviceWorker: Object.assign(new EventTarget(), { controller: { scriptURL: "https://piik.test/watch-media-worker.js" },
    register: () => new Promise<void>(resolve => { registered = resolve; }) }) });
  const media = createResourceWatchMedia({ resourceId: "11111111-1111-4111-8111-111111111111", format: "file" }, vi.fn());
  const waiting = media.ready(new AbortController().signal);
  let ready = false; void waiting.then(() => { ready = true; });
  await vi.advanceTimersByTimeAsync(30000); expect(ready).toBe(false);
  registered();
  await vi.advanceTimersByTimeAsync(30000); expect(ready).toBe(false);
  v.readyState = 2; v.dispatchEvent(new Event("loadeddata"));
  await waiting; media.close(); expect(vi.getTimerCount()).toBe(0);
});

test("native file playback attributes an ambiguous source error through a pending retry", async () => {
  const v = video(), controller = { scriptURL: "https://piik.test/watch-media-worker.js" };
  const worker = Object.assign(new EventTarget(), { controller, register: async () => {} });
  vi.stubGlobal("document", { createElement: () => v });
  vi.stubGlobal("isSecureContext", true); vi.stubGlobal("location", { origin: "https://piik.test" });
  vi.stubGlobal("navigator", { serviceWorker: worker }); vi.stubGlobal("MediaSource", undefined);
  const resourceId = "11111111-1111-4111-8111-111111111111";
  let rejectOld!: (reason: Error) => void;
  const old = new Promise<never>((_, reject) => { rejectOld = reject; });
  const read = vi.fn().mockRejectedValueOnce(new Error("watch_media_timeout")).mockReturnValueOnce(old)
    .mockRejectedValueOnce(new Error("private source URL"));
  const media = createResourceWatchMedia({ resourceId, format: "file" }, read);
  const fetchRange = () => {
    const port = { postMessage: vi.fn(), close: vi.fn(), onmessage: undefined as unknown as (event: object) => Promise<void> };
    worker.dispatchEvent(Object.assign(new Event("message"), { source: controller, ports: [port],
      data: { type: "watch_resource_open", leaseId: v.src.split("/")[2], resourceId } }));
    return port.onmessage({ data: { type: "stat", id: 1 } });
  };
  try {
    await media.read();
    await fetchRange();
    const error = { code: 4 };
    Object.defineProperty(v, "error", { value: error });
    await expect(media.read()).rejects.toThrow("watch_media_timeout");
    error.code = 3;
    await expect(media.read()).rejects.toThrow("watch_media_decode_failed");
    error.code = 4;
    const pending = fetchRange();
    await expect(media.read()).rejects.toThrow("watch_media_timeout");
    await fetchRange();
    rejectOld(new Error("watch_source_changed")); await pending;
    await expect(media.ready(new AbortController().signal)).rejects.toThrow("watch_media_unplayable");
  } finally { media.close(); }
});

test("managed-only HLS and DASH reach their reader and use the player's codec probe", () => {
  const isTypeSupported = vi.fn(() => false);
  vi.stubGlobal("MediaSource", undefined);
  vi.stubGlobal("ManagedMediaSource", { isTypeSupported });
  vi.stubGlobal("isSecureContext", false);
  expect(canReceivePeerWatch("hls")).toBe(true);
  expect(canReceivePeerWatch("dash")).toBe(true);
  expect(supportsWatchTrack("video/mp4", "avc1.640028")).toBe(false);
  expect(isTypeSupported).toHaveBeenCalledWith('video/mp4; codecs="avc1.640028"');
  expect(canReceivePeerWatch("file")).toBe(false);
});

test("HLS and DASH require MSE even when the worker can receive files", () => {
  vi.stubGlobal("isSecureContext", true); vi.stubGlobal("navigator", { serviceWorker: {} });
  vi.stubGlobal("MediaSource", {});
  expect(peerWatchUnavailable("hls")).toBe("watch_media_unsupported");
  expect(peerWatchUnavailable("dash")).toBe("watch_media_unsupported");
  expect(canReceivePeerWatch("file")).toBe(true);
  expect(canReceivePeerWatch()).toBe(true);
  vi.stubGlobal("isSecureContext", false);
  vi.stubGlobal("MediaSource", { isTypeSupported: () => false });
  expect(canReceivePeerWatch("hls")).toBe(true);
  expect(canReceivePeerWatch("dash")).toBe(true);
  expect(canReceivePeerWatch("file")).toBe(true);
  expect(canReceivePeerWatch()).toBe(false);
});

test("peer HLS preserves controlled Reader failure boundaries without publishing arbitrary response text", () => {
  for (const code of ["watch_path_unavailable", "watch_media_timeout", "watch_source_failed", "unknown_outcome", "unsupported",
    "disconnected", "app_disconnected", "watch_resource_unavailable", "watch_media_unavailable", "watch_media_changed",
    "watch_media_truncated", "invalid_watch_range_response", "watch_media_credentials_unavailable", "watch_media_size_unavailable",
    "watch_media_range_unsupported", "watch_media_encoding_unsupported", "watch_manifest_extension_unsupported", "watch_media_encryption_unsupported",
    "watch_live_hls_timeline_unsupported"]) {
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

test.each([Hls.ErrorDetails.FRAG_LOAD_TIMEOUT, Hls.ErrorDetails.KEY_LOAD_TIMEOUT, Hls.ErrorDetails.LEVEL_LOAD_TIMEOUT, Hls.ErrorDetails.AUDIO_TRACK_LOAD_TIMEOUT,
  Hls.ErrorDetails.SUBTITLE_TRACK_LOAD_TIMEOUT, Hls.ErrorDetails.MANIFEST_LOAD_TIMEOUT])("a reader timeout that outlives hls.js retries (%s) names the read timeout", details => {
  expect(watchHlsFailure({ type: Hls.ErrorTypes.NETWORK_ERROR, details }, true)).toBe("watch_media_timeout");
  expect(watchHlsFailure({ type: Hls.ErrorTypes.NETWORK_ERROR, details })).toBe("watch_media_unavailable");
});

test.each([Hls.ErrorDetails.KEY_LOAD_ERROR, Hls.ErrorDetails.INTERNAL_ABORTED])("a reader key failure or cancellation (%s) is not a timeout", details => {
  expect(watchHlsFailure({ type: Hls.ErrorTypes.NETWORK_ERROR, details }, true)).toBe("watch_media_unavailable");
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
