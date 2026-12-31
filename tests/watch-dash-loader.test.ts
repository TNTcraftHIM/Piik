import { expect, test, vi } from "vitest";
import { attachWatchDashReader } from "../src/client/channel/watch-dash-loader";
import { requireClearStaticManifest, WatchDashMedia } from "../src/client/channel/watch-dash-media";
import { HTMLVideoMedia } from "../src/client/channel/watch-media";

test("a DASH update must supply a complete static MPD before Shaka applies it", () => {
  const root = { tagName: "MPD", attributes: {}, children: [], parent: null };
  expect(() => requireClearStaticManifest(root)).not.toThrow();
  expect(() => requireClearStaticManifest({ ...root, tagName: "Patch" })).toThrow("watch_invalid_manifest");
  expect(() => requireClearStaticManifest({ ...root, attributes: { type: "dynamic" } })).toThrow("watch_live_timeline_unsupported");
});

const resource = "10000000-0000-4000-8000-000000000001";
/** Shaka's error shape: severity, category, code and a data array that may hold private request facts. */
class ShakaError extends Error {
  static Severity = { RECOVERABLE: 1, CRITICAL: 2 };
  static Category = { NETWORK: 1 };
  static Code = { BAD_HTTP_STATUS: 1001, TIMEOUT: 1003 };
  data: unknown[];
  constructor(public severity: number, public category: number, public code: number, ...data: unknown[]) {
    super(`Shaka Error ${code}`); this.data = data;
  }
}
function sdk() {
  const schemes = new Map<string, any>(),
    filters = new Set<any>();
  return {
    schemes,
    filters,
    library: {
      net: {
        NetworkingEngine: {
          RequestType: { MANIFEST: 0, SEGMENT: 1 },
          AdvancedRequestType: { XLINK: 14, LINKED_MPD: 15 },
          PluginPriority: { APPLICATION: 3 },
          registerScheme: vi.fn((s: string, p: any, _priority: number, _progress: boolean) => schemes.set(s, p)),
          unregisterScheme: (s: string) => schemes.delete(s),
        },
      },
      util: {
        Error: ShakaError,
        AbortableOperation: class {
          constructor(
            public promise: Promise<any>,
            public abort: () => Promise<void>,
          ) {}
        },
      },
    },
    player: {
      getNetworkingEngine: () => ({
        registerRequestFilter: (f: any) => filters.add(f),
        unregisterRequestFilter: (f: any) => filters.delete(f),
      }),
    },
  };
}
const request = (url: string, headers = {}) => ({
  uris: [url],
  method: "GET",
  body: null,
  allowCrossSiteCredentials: false,
  headers,
  retryParameters: { timeout: 0 },
});
test("DASH uses exact range windows and admits only its own opaque media graph", async () => {
  const s = sdk(),
    calls: any[] = [];
  const data = Uint8Array.from({ length: 100000 }, (_, i) => i % 251);
  const life = new AbortController();
  const bridge = attachWatchDashReader(
    s.library as any,
    s.player as any,
    async (id, offset, length) => {
      calls.push({ id, offset, length });
      return {
        mimeType: "video/mp4",
        totalSize: data.length,
        bytes: data.slice(offset, offset + length),
        eof: offset + length >= data.length,
      };
    },
    life.signal,
  );
  const url = bridge.url(resource),
    plugin = [...s.schemes.values()][0],
    req = request(url, { Range: "bytes=7-70006" });
  expect(s.library.net.NetworkingEngine.registerScheme).toHaveBeenCalledWith(new URL(url).protocol.slice(0, -1), plugin, 3, true);
  const progress = vi.fn();
  const out = await plugin(url, req, 1, progress).promise;
  expect(progress.mock.calls.map(([, bytes, remaining]) => [bytes, remaining])).toEqual([[65536, 4464], [4464, 0]]);
  expect(new Uint8Array(out.data)).toEqual(data.slice(7, 70007));
  expect(calls.every((c) => c.length <= 65536)).toBe(true);
  const filter = [...s.filters][0];
  expect(() => filter(1, request("https://example.invalid/seg"))).toThrow(
    "watch_source_unavailable",
  );
  expect(() => filter(2, request(url))).toThrow("watch_source_unavailable");
  expect(() => filter(1, request(url + "?override=1"))).toThrow(
    "watch_source_unavailable",
  );
  life.abort();
  expect(s.schemes.size).toBe(0);
  expect(s.filters.size).toBe(0);
});
test("retiring DASH aborts an in-flight existing Reader without returning late bytes", async () => {
  const s = sdk(),
    life = new AbortController();
  let cancelled = 0;
  let start!: () => void;
  const began = new Promise<void>((r) => (start = r));
  const bridge = attachWatchDashReader(
    s.library as any,
    s.player as any,
    async (_id, _offset, _length, signal) => {
      start();
      return new Promise((_resolve, reject) =>
        signal.addEventListener(
          "abort",
          () => {
            cancelled++;
            reject(signal.reason);
          },
          { once: true },
        ),
      );
    },
    life.signal,
  );
  const url = bridge.url(resource),
    plugin = [...s.schemes.values()][0],
    reading = plugin(url, request(url), 1, () => {}).promise;
  const rejected = expect(reading).rejects.toMatchObject({
    name: "AbortError",
  });
  await began;
  life.abort();
  await rejected;
  expect(cancelled).toBe(1);
  expect(s.schemes.size).toBe(0);
});
test("SegmentBase ranges remain readable from a large selected file without downloading it whole", async () => {
  const s = sdk(),
    life = new AbortController(),
    calls: {
      offset: number;
      length: number;
    }[] = [];
  const size = 128 * 1024 * 1024;
  const bridge = attachWatchDashReader(
    s.library as any,
    s.player as any,
    async (_id, offset, length) => {
      calls.push({ offset, length });
      return {
        mimeType: "video/webm",
        totalSize: size,
        bytes: Uint8Array.from({ length }, (_, i) => (offset + i) % 251),
        eof: offset + length === size,
      };
    },
    life.signal,
  );
  const url = bridge.url(resource),
    plugin = [...s.schemes.values()][0],
    range = request(url, { Range: "bytes=310-552" });
  const result = await plugin(url, range, 1, () => {}).promise;
  expect(new Uint8Array(result.data)).toEqual(
    Uint8Array.from({ length: 243 }, (_, i) => (310 + i) % 251),
  );
  expect(calls).toEqual([
    { offset: 310, length: 243 },
  ]);
  life.abort();
});

test("an open-ended DASH range takes its size and payload from the requested offset", async () => {
  const s = sdk(), life = new AbortController();
  const read = vi.fn(async (_id: string, offset: number, length: number) => ({
    totalSize: 9, mimeType: "video/mp4", bytes: Uint8Array.from({ length: Math.min(length, 9 - offset) }, (_, i) => offset + i), eof: true,
  }));
  const bridge = attachWatchDashReader(s.library as never, s.player as never, read, life.signal);
  try {
    const url = bridge.url(resource);
    const out = await [...s.schemes.values()][0](url, request(url, { Range: "bytes=7-" }), 1, () => {}).promise;
    expect([...new Uint8Array(out.data)]).toEqual([7, 8]);
    expect(read.mock.calls.map(([, offset]) => offset)).toEqual([7]);
  } finally { life.abort(); }
});

test("a DASH resource of unknown size is reported as what it is", async () => {
  const s = sdk(), life = new AbortController();
  const bridge = attachWatchDashReader(s.library as never, s.player as never, async (_id, _offset, length) =>
    ({ totalSize: null, mimeType: "video/mp4", bytes: new Uint8Array(length), eof: false }), life.signal);
  try {
    const url = bridge.url(resource);
    await expect([...s.schemes.values()][0](url, request(url), 1, () => {}).promise).rejects.toThrow("watch_media_size_unavailable");
  } finally { life.abort(); }
});

test("DASH rejects an oversized requested allocation before reading its body", async () => {
  const s = sdk(),
    life = new AbortController(),
    calls: number[] = [];
  const bridge = attachWatchDashReader(
    s.library as any,
    s.player as any,
    async (_id, _offset, length) => {
      calls.push(length);
      return {
        mimeType: "video/webm",
        totalSize: 128 * 1024 * 1024,
        bytes: new Uint8Array(length),
        eof: false,
      };
    },
    life.signal,
  );
  const url = bridge.url(resource),
    plugin = [...s.schemes.values()][0];
  for (const [type, headers] of [
    [1, {}],
    [1, { Range: "bytes=0-60000000" }],
    [0, { Range: "bytes=0-1048576" }],
  ] as const) {
    await expect(
      plugin(url, request(url, headers), type, () => {}).promise,
    ).rejects.toThrow("watch_resource_limit");
  }
  expect(calls).toEqual([65536]);
  life.abort();
});

test.each([
  ["reader", null, "watch_resource_limit"],
  ["reader", new Error("watch_source_failed"), "watch_source_failed"],
  ["reader", new Error("watch_read_busy"), "watch_read_busy"],
  ["reader", new Error("watch_media_timeout"), "watch_media_timeout"],
  ["reader", new ShakaError(2, 1, 1001, "private://uri", 503, "https://private.invalid/?token=secret"), "watch_media_unavailable"],
  ["reader", new Error("unknown_outcome"), "unknown_outcome"],
  ["reader", new Error("watch_live_timeline_unsupported"), "watch_media_failed"],
  ["direct", new Error("watch_invalid_manifest"), "watch_invalid_manifest"],
  ["direct", new Error("watch_read_busy"), "watch_media_failed"],
  ["direct", { category: 1, data: ["watch_resource_limit", "private diagnostic"] }, "watch_media_unavailable"],
] as const)("DASH %s reports %s as %s in load rejections and error events", async (mode, error, message) => {
  const s = sdk(), failed = vi.fn();
  class Player extends EventTarget {
    static isBrowserSupported() { return true; }
    getNetworkingEngine = s.player.getNetworkingEngine;
    configure() {}
    async attach() {}
    async destroy() {}
    async load(url: string) {
      try {
        if (mode === "direct") throw error;
        const plugin = [...s.schemes.values()][0];
        await plugin(url, request(url), 1, () => {}).promise;
      } catch (detail) {
        this.dispatchEvent(new CustomEvent("error", { detail }));
        throw detail;
      }
    }
  }
  vi.doMock("shaka-player", () => ({ default: { ...s.library, Player } }));
  const read = error ? vi.fn().mockRejectedValue(error) : vi.fn().mockResolvedValue({ totalSize: 60_000_001 });
  const source = mode === "reader" ? { resourceId: resource, read } : "https://example.invalid/movie.mpd";
  const media = new WatchDashMedia({} as HTMLVideoElement, source, new AbortController().signal, failed);
  try {
    await expect(media.open()).rejects.toMatchObject({ message });
    expect(failed).toHaveBeenCalledWith(expect.objectContaining({ message }));
  } finally { media.close(); vi.doUnmock("shaka-player"); }
});

test("a friend's DASH video loads from where the room stands instead of from the beginning", async () => {
  const load = vi.fn(async () => {});
  class Player extends EventTarget {
    static isBrowserSupported() { return true; }
    getNetworkingEngine = sdk().player.getNetworkingEngine;
    configure() {}
    async attach() {}
    async destroy() {}
    load = load;
  }
  vi.doMock("shaka-player", () => ({ default: { net: { NetworkingEngine: { AdvancedRequestType: {} } }, Player } }));
  const video = Object.assign(new EventTarget(), { requestVideoFrameCallback: () => 1, cancelVideoFrameCallback() {}, pause() {}, load() {}, removeAttribute() {}, remove() {} });
  vi.stubGlobal("document", { createElement: () => video });
  const media = new HTMLVideoMedia("https://example.invalid/movie.mpd", "dash", "media");
  try {
    media.setStartPosition(() => 61);
    await vi.waitFor(() => expect(load).toHaveBeenCalledExactlyOnceWith("https://example.invalid/movie.mpd", 61, "application/dash+xml"));
  } finally { media.close(); vi.unstubAllGlobals(); vi.doUnmock("shaka-player"); }
});

test.each([
  ["watch_media_timeout", { severity: 1, category: 1, code: 1003 }],
  ["watch_read_busy", { severity: 1, category: 1, code: 1001, data: [expect.any(String), 503, "watch_read_busy", {}, 1, expect.any(String)] }],
] as const)("a reader's %s rejects as a RECOVERABLE network error Shaka retries by retryParameters", async (code, shape) => {
  const s = sdk(), life = new AbortController();
  const bridge = attachWatchDashReader(s.library as never, s.player as never, vi.fn().mockRejectedValue(new Error(code)), life.signal);
  const plugin = [...s.schemes.values()][0], url = bridge.url(resource);
  const rejected = await plugin(url, request(url), 1, () => {}).promise.catch((error: unknown) => error);
  expect(rejected).toBeInstanceOf(ShakaError);
  expect(rejected).toMatchObject(shape);
  life.abort();
});

test("another reader outcome still ends the DASH request as itself", async () => {
  const s = sdk(), life = new AbortController();
  const bridge = attachWatchDashReader(s.library as never, s.player as never, vi.fn().mockRejectedValue(new Error("watch_source_failed")), life.signal);
  const plugin = [...s.schemes.values()][0], url = bridge.url(resource);
  const rejected = await plugin(url, request(url), 1, () => {}).promise.catch((error: unknown) => error);
  expect(rejected).not.toBeInstanceOf(ShakaError);
  expect(rejected).toMatchObject({ message: "watch_source_failed" });
  life.abort();
});
