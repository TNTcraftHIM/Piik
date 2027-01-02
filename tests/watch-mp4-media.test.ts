import { afterEach, expect, test, vi } from "vitest";
import type { Movie, Track } from "mp4box";
import { isWatchMp4, WatchMp4Media } from "../src/client/channel/watch-mp4-media";
import { HTMLVideoMedia, canReceivePeerWatch, createResourceWatchMedia } from "../src/client/channel/watch-media";
import { hasWatchMediaSource, windowWatchReads, type WatchByteReader, type WatchByteResult } from "../src/client/channel/watch-resource";

const runtime = vi.hoisted(() => ({ parsers: [] as unknown[], malformed: false, oversized: false, info: {} as Partial<Movie>, handler: "vide" }));
vi.mock("mp4box", () => ({
  MP4BoxBuffer: { fromArrayBuffer: (bytes: ArrayBuffer, fileStart: number) => Object.assign(bytes, { fileStart }) },
  createFile: () => {
    const handle = Object.freeze({ mdia: { hdlr: { handler: runtime.handler } } }), samples = Array.from({ length: 32 }, (_, i) => ({ cts: i, timescale: 1, is_sync: i % 2 === 0, size: runtime.oversized ? Number.MAX_SAFE_INTEGER : 1 }));
    const parser = {
      onReady: undefined as ((info: Movie) => void) | undefined, onError: undefined as ((module: string, message: string) => void) | undefined,
      onSegment: undefined as ((id: number, user: unknown, bytes: ArrayBuffer, sampleNumber: number) => void) | undefined,
      initialized: false, started: false, sample: 0,
      appendBuffer: vi.fn((bytes: ArrayBuffer & { fileStart: number }) => {
        if (runtime.malformed) { parser.onError?.("ISOFile", "invalid owned fixture"); return bytes.fileStart + bytes.byteLength; }
        if (!parser.initialized) {
          parser.initialized = true;
          parser.onReady?.({ duration: 24, timescale: 1, tracks: [], videoTracks: [{ id: 1, codec: "avc1.42c00c", type: "video" } as Track], audioTracks: [], ...runtime.info } as unknown as Movie);
        }
        if (parser.started) parser.onSegment?.(1, null, new Uint8Array([1]).buffer, ++parser.sample);
        return bytes.fileStart + bytes.byteLength;
      }),
      getTrackById: vi.fn(() => handle), getTrackSamplesInfo: vi.fn(() => samples),
      releaseSample: vi.fn((track, index) => { expect(track).toBe(handle); expect(index).toBeLessThan(samples.length); return 1; }),
      getAllocatedSampleDataSize: () => 0, setSegmentOptions: vi.fn(), initializeSegmentation: () => ({ buffer: new Uint8Array([0]).buffer }),
      start: () => { parser.started = true; }, stop: () => { parser.started = false; },
      seek: vi.fn((time: number) => { parser.sample = 0; return { offset: Math.floor(time * 1000), time }; }), flush: vi.fn(),
    };
    runtime.parsers.push(parser); return parser;
  },
}));

type Parser = { releaseSample: ReturnType<typeof vi.fn>; seek: ReturnType<typeof vi.fn> };
class Ranges {
  values: [number, number][] = [];
  get length() { return this.values.length; }
  start(i: number) { return this.values[i][0]; }
  end(i: number) { return this.values[i][1]; }
}
class Buffer extends EventTarget {
  abort() {}
  updating = false;
  buffered = new Ranges();
  appendBuffer = vi.fn((_bytes: ArrayBuffer) => {
    Source.last.readyState = "open";
    this.updating = true;
    queueMicrotask(() => { this.buffered.values = [[0, 2]]; this.updating = false; this.dispatchEvent(new Event("updateend")); });
  });
  remove = vi.fn((start: number, end: number) => {
    expect(this.updating).toBe(false);
    Source.last.readyState = "open";
    this.updating = true;
    queueMicrotask(() => {
      this.buffered.values = this.buffered.values.flatMap(([a, b]): [number, number][] =>
        start <= a && end >= b ? [] : [[end > a && end < b ? end : a, b]]);
      this.updating = false; this.dispatchEvent(new Event("updateend"));
    });
  });
}
class Source extends EventTarget {
  static last: Source;
  static isTypeSupported = vi.fn(() => true);
  readyState = "closed"; duration = 0; buffer = new Buffer();
  constructor() { super(); Source.last = this; }
  addSourceBuffer = vi.fn(() => this.buffer);
  endOfStream = vi.fn(() => { this.readyState = "ended"; });
}
class Video extends EventTarget {
  requestVideoFrameCallback() { return 1; }
  cancelVideoFrameCallback() {}
  value = ""; position = 0; readyState = 2; error = null; duration = 24; paused = true; ended = false; playbackRate = 1;
  get src() { return this.value; }
  set src(value: string) { this.value = value; if (value.startsWith("blob:")) queueMicrotask(() => { Source.last.readyState = "open"; Source.last.dispatchEvent(new Event("sourceopen")); }); }
  get buffered() { return Source.last?.buffer.buffered ?? new Ranges(); }
  get currentTime() { return this.position; }
  set currentTime(value: number) { this.position = value; this.dispatchEvent(new Event("seeking")); }
  pause = vi.fn(() => { this.paused = true; }); play = vi.fn(async () => { this.paused = false; });
  removeAttribute = vi.fn(() => { this.value = ""; }); load = vi.fn(); remove = vi.fn();
}
const id = "11111111-1111-4111-8111-111111111111";
const first: WatchByteResult = { bytes: new Uint8Array(65536), totalSize: 300000, mimeType: "video/mp4", eof: false };
function setup() {
  const video = new Video();
  vi.stubGlobal("MediaSource", Source); vi.stubGlobal("document", { createElement: () => video });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:owned-mp4"); vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  return video;
}
function worker() {
  const register = vi.fn(async () => {});
  vi.stubGlobal("location", { origin: "https://piik.test" }); vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("navigator", { serviceWorker: Object.assign(new EventTarget(), { controller: { scriptURL: "https://piik.test/watch-media-worker.js" }, register }) });
  return register;
}
afterEach(() => { runtime.parsers.length = 0; runtime.malformed = false; runtime.oversized = false; runtime.info = {}; runtime.handler = "vide"; Source.isTypeSupported.mockReturnValue(true); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

test("closing as MSE opens prevents late parser and listener acquisition", async () => {
  const video = setup(), lifetime = new AbortController();
  const failed = vi.fn(), read = vi.fn<WatchByteReader<number>>();
  Object.defineProperty(video, "src", { set: () => queueMicrotask(() => {
    Source.last.dispatchEvent(new Event("sourceopen"));
    lifetime.abort();
  }) });
  const media = new WatchMp4Media(video as unknown as HTMLVideoElement, id, read, first, lifetime.signal, failed);
  const result = media.open();
  void result.catch(() => {});
  await vi.waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:owned-mp4"));
  expect(runtime.parsers).toHaveLength(0);
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(read).not.toHaveBeenCalled();
});

test("actual MP4 MIME/ftyp facts are separate from generic file and container support", () => {
  setup(); expect(hasWatchMediaSource()).toBe(true);
  expect(isWatchMp4(first)).toBe(true);
  expect(isWatchMp4({ ...first, mimeType: "video/webm" })).toBe(false);
  const bytes = new Uint8Array([0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0]);
  expect(isWatchMp4({ ...first, mimeType: "application/octet-stream", bytes: bytes.subarray(0, 8) })).toBe(true);
  vi.stubGlobal("MediaSource", undefined); expect(hasWatchMediaSource()).toBe(false);
});

test("closing while the MP4 module loads does not acquire a media source or parser", async () => {
  const video = setup(), failed = vi.fn();
  const media = new WatchMp4Media(video as unknown as HTMLVideoElement, id, vi.fn(), first, new AbortController().signal, failed);
  const opening = media.open();
  media.close();
  await expect(opening).rejects.toMatchObject({ name: "AbortError" });
  expect(runtime.parsers).toHaveLength(0);
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  expect(failed).not.toHaveBeenCalled();
});

test("retiring MP4 cancels its four adjacent reads, removes listeners and releases samples", async () => {
  const video = setup(), signals: AbortSignal[] = [], failed = vi.fn();
  const read: WatchByteReader<number> = async (_id, _offset, _length, signal) => {
    signals.push(signal); return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  };
  const media = new WatchMp4Media(video as unknown as HTMLVideoElement, id, windowWatchReads(read, "player"), first, new AbortController().signal, failed);
  await media.open(); await vi.waitFor(() => expect(signals).toHaveLength(4));
  media.close(); await vi.waitFor(() => expect(signals.every(signal => signal.aborted)).toBe(true));
  expect((runtime.parsers[0] as Parser).releaseSample).toHaveBeenCalledTimes(32);
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:owned-mp4"); expect(video.value).toBe("");
  video.currentTime = 20; await Promise.resolve(); expect(failed).not.toHaveBeenCalled();
});

test("backward seek releases old partial samples and resets only the adapter's release cursor", async () => {
  const video = setup(), read: WatchByteReader<number> = async (_id, offset, length) => ({ ...first, bytes: new Uint8Array(Math.min(length, first.totalSize! - offset)), eof: offset + length >= first.totalSize! });
  const media = new WatchMp4Media(video as unknown as HTMLVideoElement, id, windowWatchReads(read, "player"), first, new AbortController().signal, vi.fn());
  await media.open(); const parser = runtime.parsers[0] as Parser;
  await vi.waitFor(() => expect(Source.last.endOfStream).toHaveBeenCalled());
  const releasedBefore = parser.releaseSample.mock.calls.length;
  video.currentTime = 20;
  await vi.waitFor(() => expect(parser.seek).toHaveBeenCalledWith(20, true));
  await vi.waitFor(() => expect(Source.last.endOfStream).toHaveBeenCalledTimes(2));
  video.currentTime = 4;
  await vi.waitFor(() => expect(parser.seek).toHaveBeenCalledWith(4, true));
  await vi.waitFor(() => expect(Source.last.endOfStream).toHaveBeenCalledTimes(3));
  expect(parser.releaseSample.mock.calls.slice(releasedBefore).filter(call => call[1] === 0).length).toBe(2);
  media.close();
});

test("a second seek into the range being removed replaces the first seek", async () => {
  const video = setup(), failed = vi.fn();
  const file = { ...first, totalSize: first.bytes.length, eof: true };
  const read = vi.fn(async (_id: string, offset: number) => ({ ...file, bytes: file.bytes.subarray(offset) }));
  const media = new WatchMp4Media(video as unknown as HTMLVideoElement, id, read, file, new AbortController().signal, failed);
  try {
    await media.open();
    await vi.waitFor(() => expect(Source.last.endOfStream).toHaveBeenCalledOnce());
    const buffer = Source.last.buffer;
    buffer.remove.mockImplementationOnce(() => { buffer.updating = true; });
    video.currentTime = 20;
    await vi.waitFor(() => expect(buffer.remove).toHaveBeenCalledOnce());
    // The old range still covers 1s until the asynchronous removal finishes.
    video.currentTime = 1;
    buffer.buffered.values = [];
    buffer.updating = false;
    buffer.dispatchEvent(new Event("updateend"));
    await vi.waitFor(() => expect(Source.last.endOfStream).toHaveBeenCalledTimes(2));
    expect(read.mock.calls.map(([, offset]) => offset)).toEqual([1000]);
    expect(failed).not.toHaveBeenCalled();
  } finally { media.close(); }
});

test("a stale updateend cannot finish a later seek's pending range removal", async () => {
  const video = setup(), failed = vi.fn();
  const file = { ...first, totalSize: first.bytes.length, eof: true };
  const read: WatchByteReader<number> = async (_, offset) => ({ ...file, bytes: file.bytes.subarray(offset) });
  const media = new WatchMp4Media(video as unknown as HTMLVideoElement, id, read, file, new AbortController().signal, failed);
  try {
    await media.open();
    await vi.waitFor(() => expect(Source.last.endOfStream).toHaveBeenCalledOnce());
    const parser = runtime.parsers[0] as Parser;
    const buffer = Source.last.buffer;
    buffer.remove.mockImplementationOnce(() => {
      buffer.updating = true;
      // The previous append has finished, but the browser posts its event on a later task.
      queueMicrotask(() => buffer.dispatchEvent(new Event("updateend")));
    });
    video.currentTime = 4;
    await vi.waitFor(() => expect(buffer.remove).toHaveBeenCalledOnce());
    expect(parser.seek).not.toHaveBeenCalled();
    buffer.updating = false;
    buffer.dispatchEvent(new Event("updateend"));
    await vi.waitFor(() => expect(parser.seek).toHaveBeenCalledWith(4, true));
    await vi.waitFor(() => expect(Source.last.endOfStream).toHaveBeenCalledTimes(2));
    expect(failed).not.toHaveBeenCalled();
  } finally { media.close(); }
});

test("back-buffer pruning survives input EOF and retires with the same playback operation", async () => {
  const video = setup(), read = vi.fn<WatchByteReader<number>>(async (_id, offset, length) => ({
    ...first, bytes: new Uint8Array(Math.min(length, first.totalSize! - offset)), eof: offset + length >= first.totalSize!,
  }));
  const failed = vi.fn();
  const media = new WatchMp4Media(video as unknown as HTMLVideoElement, id, windowWatchReads(read, "player"), first, new AbortController().signal, failed);
  await media.open();
  await vi.waitFor(() => expect(Source.last.endOfStream).toHaveBeenCalledOnce());
  const readsAtEof = read.mock.calls.length;
  Source.last.buffer.buffered.values = [[0, 64]];
  video.position = 59.2; video.dispatchEvent(new Event("timeupdate"));
  await vi.waitFor(() => expect(Source.last.buffer.remove).toHaveBeenCalledWith(0, 28));
  await vi.waitFor(() => expect(Source.last.endOfStream).toHaveBeenCalledTimes(2));
  expect(video.buffered.values).toEqual([[28, 64]]);
  expect(read).toHaveBeenCalledTimes(readsAtEof);
  media.close(); video.position = 63; video.dispatchEvent(new Event("timeupdate"));
  await Promise.resolve();
  expect(Source.last.buffer.remove).toHaveBeenCalledOnce(); expect(failed).not.toHaveBeenCalled();
});

test.each(["init", "first media"] as const)("quota failure on %s cannot wait for playback with an empty buffer", async stage => {
  const video = setup(), register = worker();
  video.readyState = 0;
  vi.stubGlobal("MediaSource", class extends Source {
    constructor() {
      super();
      if (stage === "first media") {
        // Appending initialization metadata alone produces no playable range.
        this.buffer.appendBuffer.mockImplementationOnce(() => queueMicrotask(() => this.buffer.dispatchEvent(new Event("updateend"))));
      }
      this.buffer.appendBuffer.mockImplementationOnce(() => { throw new DOMException("full", "QuotaExceededError"); });
    }
  });
  const media = createResourceWatchMedia({ resourceId: id, format: "file" }, async () => first);
  const outcome = vi.fn();
  try {
    void media.ready(new AbortController().signal).then(() => outcome("ready"), error => outcome(error.message));
    await vi.waitFor(() => expect(outcome).toHaveBeenCalledExactlyOnceWith("watch_resource_limit"));
    expect(Source.last.buffer.appendBuffer).toHaveBeenCalledTimes(stage === "init" ? 1 : 2);
    expect(register).not.toHaveBeenCalled();
    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:owned-mp4");
  } finally { media.close(); }
});

test.each([[true, true], [true, false], [false, true]] as const)("a distant buffered range cannot block filling a gap (paused %s, history %s)", async (paused, history) => {
  const video = setup(), failed = vi.fn();
  let answer!: () => void;
  const held = new Promise<void>(resolve => { answer = resolve; });
  const read: WatchByteReader<number> = async (_id, offset, length) => {
    await held;
    return { ...first, bytes: new Uint8Array(Math.min(length, first.totalSize! - offset)), eof: offset + length >= first.totalSize! };
  };
  const media = new WatchMp4Media(video as unknown as HTMLVideoElement, id, windowWatchReads(read, "player"), first, new AbortController().signal, failed);
  try {
    await media.open();
    video.paused = paused;
    video.position = 2;
    video.duration = 60;
    Source.last.buffer.buffered.values = history ? [[0, 2], [8, 55]] : [[8, 55]];
    answer();
    await vi.waitFor(() => expect(Source.last.endOfStream).toHaveBeenCalledOnce());
    expect(failed).not.toHaveBeenCalled();
    expect(video.play).not.toHaveBeenCalled();
  } finally { media.close(); }
});

test.each(["resume", "leave"] as const)("an opening batch with playable data can wait for quota until %s", async action => {
  const video = setup(), failed = vi.fn(), lifetime = new AbortController();
  vi.stubGlobal("MediaSource", class extends Source {
    constructor() {
      super();
      const append = this.buffer.appendBuffer;
      // Simulate the parser emitting two adjacent segments in the first batch.
      const appendOne = append.getMockImplementation()!;
      append.mockImplementationOnce(bytes => {
        (runtime.parsers[0] as { onSegment(id: number, user: unknown, bytes: ArrayBuffer, n: number): void })
          .onSegment(1, null, new Uint8Array([2]).buffer, 2);
        appendOne(bytes);
      }).mockImplementationOnce(appendOne)
        .mockImplementationOnce(() => { throw new DOMException("full", "QuotaExceededError"); });
    }
  });
  const media = new WatchMp4Media(video as unknown as HTMLVideoElement, id, vi.fn(), {
    ...first, totalSize: first.bytes.length, eof: true,
  }, lifetime.signal, failed);
  const opened = vi.fn();
  try {
    void media.open().then(opened, failed);
    await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
    const append = Source.last.buffer.appendBuffer;
    expect(append).toHaveBeenCalledTimes(3);
    expect(video.paused).toBe(true);
    if (action === "leave") lifetime.abort();
    else await video.play();
    video.position = 1;
    video.dispatchEvent(new Event("timeupdate"));
    if (action === "resume") {
      await vi.waitFor(() => expect(Source.last.endOfStream).toHaveBeenCalledOnce());
      expect(append.mock.calls[3][0]).toBe(append.mock.calls[2][0]);
    } else {
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(append).toHaveBeenCalledTimes(3);
      expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
    }
    expect(failed).not.toHaveBeenCalled();
  } finally { media.close(); }
});

test.each([
  { start: 0, paused: true, readyState: 2, playable: true },
  { start: .05, paused: true, readyState: 2, playable: true },
  { start: .05, paused: false, readyState: 3, playable: true },
  { start: .05, paused: false, readyState: 2, playable: false },
  { start: .05, paused: false, readyState: 1, playable: false },
  { start: .05, paused: true, readyState: 1, playable: false },
])("a full browser buffer at $start waits only with playable data (paused $paused, ready $readyState)", async ({ start, paused, readyState, playable }) => {
  const video = setup(), failed = vi.fn();
  let answer!: () => void;
  const held = new Promise<void>(resolve => { answer = resolve; });
  const read: WatchByteReader<number> = async (_id, offset, length) => {
    await held;
    return { ...first, bytes: new Uint8Array(Math.min(length, first.totalSize! - offset)), eof: offset + length >= first.totalSize! };
  };
  const media = new WatchMp4Media(video as unknown as HTMLVideoElement, id, windowWatchReads(read, "player"), first, new AbortController().signal, failed);
  await media.open();
  Source.last.buffer.buffered.values = [[start, 2]];
  video.readyState = readyState;
  if (!paused) await video.play();
  const append = Source.last.buffer.appendBuffer;
  append.mockClear().mockImplementationOnce(() => { throw new DOMException("full", "QuotaExceededError"); });
  answer();
  await vi.waitFor(() => expect(append).toHaveBeenCalledOnce());
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(append).toHaveBeenCalledOnce();
  if (!playable) {
    expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "watch_resource_limit" }));
    expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
    return;
  }
  expect(failed).not.toHaveBeenCalled();
  if (paused) await video.play();
  video.position = 1; video.dispatchEvent(new Event("timeupdate"));
  await vi.waitFor(() => expect(Source.last.endOfStream).toHaveBeenCalled());
  expect(append.mock.calls[1][0]).toBe(append.mock.calls[0][0]);
  expect(failed).not.toHaveBeenCalled();
  media.close();
});

test.each([0, .03])("a viewer paused at %s, before the first buffered moment, stops reading ahead as well", async position => {
  const video = setup(), size = 40 * 1024 * 1024, failed = vi.fn();
  let answer!: () => void;
  const held = new Promise<void>(resolve => { answer = resolve; });
  const read = vi.fn<WatchByteReader<number>>(async (_id, offset, length) => {
    await held;
    return { ...first, totalSize: size, bytes: new Uint8Array(Math.min(length, size - offset)), eof: offset + length >= size };
  });
  const media = new WatchMp4Media(video as unknown as HTMLVideoElement, id, windowWatchReads(read, "player"), { ...first, totalSize: size }, new AbortController().signal, failed);
  await media.open();
  await vi.waitFor(() => expect(read).toHaveBeenCalled());
  Object.defineProperty(Source.last.buffer.buffered, "values", { get: () => [[.05, 40]], set: () => {} });
  video.position = position;
  const asked = read.mock.calls.length;
  answer();
  await new Promise(resolve => setTimeout(resolve, 50));
  // The window takes one more read as it hands over its first.
  expect(read.mock.calls.length).toBeLessThanOrEqual(asked + 1);
  expect(failed).not.toHaveBeenCalled();
  media.close();
});

test.each([
  { position: .03, start: .999, earlier: false, waits: true },
  { position: .03, start: 1, earlier: false, waits: false },
  { position: .03, start: 1.001, earlier: false, waits: false },
  { position: .03, start: .083, earlier: true, waits: false },
])("paused prefetch at $position with range starting at $start and earlier range $earlier", async ({ position, start, earlier, waits }) => {
  const video = setup(), failed = vi.fn();
  let resume!: () => void;
  const held = new Promise<void>(resolve => { resume = resolve; });
  const read: WatchByteReader<number> = async (_id, offset, length) => {
    await held;
    return { ...first, bytes: new Uint8Array(Math.min(length, first.totalSize! - offset)), eof: offset + length >= first.totalSize! };
  };
  const media = new WatchMp4Media(video as unknown as HTMLVideoElement, id, windowWatchReads(read, "player"), first, new AbortController().signal, failed);
  try {
    await media.open();
    const source = Source.last;
    source.buffer.appendBuffer.mockClear();
    video.position = position;
    video.duration = 60;
    source.buffer.buffered.values = earlier ? [[0, .02], [start, 40]] : [[start, 40]];
    resume();
    await new Promise(resolve => setTimeout(resolve, 0));
    if (waits) {
      expect(source.buffer.appendBuffer).not.toHaveBeenCalled();
      video.position = 12;
      video.dispatchEvent(new Event("timeupdate"));
    }
    await vi.waitFor(() => expect(source.endOfStream).toHaveBeenCalledOnce());
    expect(failed).not.toHaveBeenCalled();
    expect(video.play).not.toHaveBeenCalled();
  } finally { media.close(); }
});

test("known codec capability rejection can retain the original SW/native URL path", async () => {
  const video = setup(), register = worker(); Source.isTypeSupported.mockReturnValue(false);
  const read = vi.fn<WatchByteReader>(async () => first);
  const media = createResourceWatchMedia({ resourceId: id, format: "file" }, read);
  await media.read();
  expect(register).toHaveBeenCalledOnce(); expect(video.src).toContain("/__watch-media/");
  expect(URL.revokeObjectURL).toHaveBeenCalledOnce(); media.close();
});

test("a file that is not MP4 goes to the browser's own player", async () => {
  setup(); const register = worker();
  const webm = createResourceWatchMedia({ resourceId: id, format: "file" },
    async () => ({ ...first, mimeType: "video/webm" }));
  await webm.read(); expect(runtime.parsers).toHaveLength(0); expect(register).toHaveBeenCalledOnce(); webm.close();
});

test.each([
  { name: "a box this parser refuses", arrange: () => { runtime.malformed = true; }, alone: "watch_mp4_parse_failed" },
  { name: "a recording in fragments", arrange: () => { runtime.info = { isFragmented: true }; }, alone: "plays" },
  { name: "a sound the parser cannot name", arrange: () => { runtime.info = { tracks: [{ id: 2, type: "metadata", codec: "twos" } as Track] }; runtime.handler = "soun"; }, alone: "plays" },
])("$name goes to the browser's own player where there is one", async ({ arrange, alone }) => {
  arrange(); setup(); const register = worker();
  const open = () => createResourceWatchMedia({ resourceId: id, format: "file" }, async () => first);
  const media = open();
  await media.ready(new AbortController().signal);
  expect(register).toHaveBeenCalledOnce(); media.close();
  register.mockClear(); vi.stubGlobal("isSecureContext", false);
  const insecure = open(), ready = insecure.ready(new AbortController().signal);
  await (alone === "plays" ? expect(ready).resolves.toBeUndefined() : expect(ready).rejects.toThrow(alone));
  expect(register).not.toHaveBeenCalled(); insecure.close();
});

test("a worker that refuses registration leaves fragmented playback available through MSE", async () => {
  const video = setup(), register = worker();
  register.mockRejectedValueOnce(new DOMException("Unavailable", "SecurityError"));
  runtime.info = { isFragmented: true };
  const media = createResourceWatchMedia({ resourceId: id, format: "file" }, async () => ({ ...first, totalSize: first.bytes.length, eof: true }));
  try {
    await media.ready(new AbortController().signal);
    expect(register).toHaveBeenCalledOnce();
    expect(video.src).toBe("blob:owned-mp4");
    expect(Source.last.buffer.appendBuffer.mock.calls.length).toBeGreaterThan(1);
  } finally { media.close(); }
});

test("Reader I/O errors stay source errors instead of falling through to SW", async () => {
  setup(); const register = worker(); const error = new Error("watch_source_retired");
  const media: HTMLVideoMedia = createResourceWatchMedia({ resourceId: id, format: "file" },
    async () => { throw error; });
  expect(canReceivePeerWatch("file")).toBe(true);
  await expect(media.ready(new AbortController().signal)).rejects.toBe(error);
  expect(register).not.toHaveBeenCalled(); media.close();
});

test.each([
  ["probe", "private reader diagnostic", "watch_media_failed"],
  ["window", "watch_mp4_mse_unavailable", "watch_media_failed"],
  ["window", "watch_source_failed", "watch_source_failed"],
])("MP4 %s reports reader rejection %s as %s", async (phase, message, expected) => {
  const video = setup(), register = worker();
  const read = vi.fn<WatchByteReader>().mockRejectedValue(new Error(message));
  if (phase === "window") read.mockResolvedValueOnce(first);
  const failure = new Promise<void>(resolve => video.addEventListener("error", () => resolve(), { once: true }));
  const media = createResourceWatchMedia({ resourceId: id, format: "file" }, read);
  try {
    await failure;
    await expect(media.read()).rejects.toMatchObject({ message: expected });
    expect(register).not.toHaveBeenCalled();
  } finally { media.close(); }
});

test("progressive playback accepts a six-second read without cancelling and restarting it", async () => {
  vi.useFakeTimers();
  setup();
  const read = vi.fn<WatchByteReader>(async (_id, offset, length, signal) => {
    if (length === null) throw new Error("expected a file range");
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 6000);
      signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    });
    const end = Math.min(offset + length, first.totalSize!);
    return { ...first, bytes: new Uint8Array(end - offset), eof: end === first.totalSize };
  });
  const media = createResourceWatchMedia({ resourceId: id, format: "file" }, read);
  try {
    await vi.advanceTimersByTimeAsync(6000);
    expect(read.mock.calls.filter(([, offset]) => offset === 0)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(6000);
    expect(Source.last.endOfStream).toHaveBeenCalledOnce();
  } finally { media.close(); vi.useRealTimers(); }
});

test("a sample outside the MSE budget fails before segmentation or an alternate adapter", async () => {
  setup(); const register = worker(); runtime.oversized = true; runtime.info = { isFragmented: true };
  const media = createResourceWatchMedia({ resourceId: id, format: "file" }, async () => first);
  await expect(media.ready(new AbortController().signal)).rejects.toThrow("watch_resource_limit");
  expect(Source.last.addSourceBuffer).not.toHaveBeenCalled(); expect(register).not.toHaveBeenCalled(); media.close();
});

test.each([false, true])("an MP4 reader that cannot load leaves the file to the browser's own player, unless the viewer left (%s)", async cancelled => {
  vi.resetModules();
  let rejectLoad!: (error: Error) => void;
  const loading = new Promise<never>((_, reject) => { rejectLoad = reject; });
  const load = vi.fn(() => loading);
  vi.doMock("mp4box", load);
  try {
    const { createResourceWatchMedia } = await import("../src/client/channel/watch-media");
    setup(); const register = worker(), lifetime = new AbortController();
    const media = createResourceWatchMedia({ resourceId: id, format: "file" }, async () => first);
    const ready = media.ready(lifetime.signal);
    const outcome = cancelled ? expect(ready).rejects.toMatchObject({ name: "AbortError" }) : expect(ready).resolves.toBeUndefined();
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    if (cancelled) lifetime.abort();
    rejectLoad(new Error("Failed to fetch dynamically imported module: /assets/mp4box.js"));
    await outcome;
    expect(runtime.parsers).toHaveLength(0);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(register).toHaveBeenCalledTimes(cancelled ? 0 : 1);
    media.close();
  } finally { vi.doUnmock("mp4box"); vi.resetModules(); }
});

test.each(["padded", "truncated"] as const)("an AAC recording reaches a %s final mdat without looping", async scenario => {
  vi.resetModules();
  vi.doUnmock("mp4box");
  try {
    const { WatchMp4Media } = await import("../src/client/channel/watch-mp4-media");
    const { readFileSync } = await import("node:fs");
    const original = readFileSync(new URL("./fixtures/indexed-aac.mp4", import.meta.url));
    // Replace the optional trailing index with an empty mdat spanning several reads, or cut the last sample short.
    const range = first.bytes.length, end = original.lastIndexOf("mfra") - 4;
    const size = scenario === "padded" ? end + 8 * range : end - 1;
    const bytes = new Uint8Array(size);
    bytes.set(original.subarray(0, Math.min(size, end)));
    if (scenario === "padded") {
      new DataView(bytes.buffer).setUint32(end, size - end);
      bytes.set(new TextEncoder().encode("mdat"), end + 4);
    }
    const video = setup(), failed = vi.fn();
    const reads = new Set<number>();
    const read: WatchByteReader<number> = async (_, offset, length) => {
      if (reads.has(offset)) throw new Error(`repeated range at ${offset}`);
      reads.add(offset);
      return { ...first, bytes: bytes.slice(offset, offset + length), totalSize: size, eof: offset + length === size };
    };
    const media = new WatchMp4Media(video as unknown as HTMLVideoElement, id, read,
      { ...first, bytes: bytes.slice(0, range), totalSize: size, eof: size <= range }, new AbortController().signal, failed);
    try {
      if (scenario === "truncated") {
        await expect(media.open(true)).rejects.toThrow("watch_media_truncated");
        return;
      }
      await media.open(true);
      const source = Source.last;
      const done = async (count: number) => {
        await vi.waitFor(() => expect(source.endOfStream.mock.calls.length + failed.mock.calls.length).toBe(count));
        expect(failed).not.toHaveBeenCalled();
      };
      await done(1);
      // A user seek can legitimately return to a range consumed by the previous pass.
      const seek = async (time: number, count: number) => {
        reads.clear();
        video.currentTime = time;
        await done(count);
        expect(reads.size).toBeGreaterThan(0);
        return Math.min(...reads);
      };
      const later = await seek(4, 2);
      expect(await seek(3, 3)).toBeLessThan(later);
    } finally { media.close(); }
  } finally { vi.resetModules(); }
});

test.each(["unknown", "finite", "no range API"] as const)(
  "a recording with %s duration support retires late reads across seeks and close", async scenario => {
    vi.resetModules();
    vi.doUnmock("mp4box");
    try {
      const { createResourceWatchMedia } = await import("../src/client/channel/watch-media");
      const { readFileSync } = await import("node:fs");
      const original = readFileSync(new URL("./fixtures/indexed-av1.mp4", import.meta.url));
      // Keep the recording open after its first range, with a valid trailing free box.
      const bytes = new Uint8Array(first.bytes.length + 8);
      bytes.set(original);
      new DataView(bytes.buffer).setUint32(original.length, bytes.length - original.length);
      bytes.set(new TextEncoder().encode("free"), original.length + 4);
      const video = setup();
      vi.stubGlobal("isSecureContext", false);
      const pending: { offset: number; signal: AbortSignal; finish(): void }[] = [];
      const media = createResourceWatchMedia({ resourceId: id, format: "file" }, async (_, offset, length, signal) => {
        if (offset) await new Promise<void>(finish => pending.push({ offset, signal, finish }));
        const chunk = bytes.slice(offset, offset + (length ?? bytes.length));
        return { bytes: chunk, totalSize: bytes.length, mimeType: "video/mp4", eof: offset + chunk.length === bytes.length };
      });
      try {
        await media.ready(new AbortController().signal);
        await vi.waitFor(() => expect(pending).toHaveLength(1));
        const source = Source.last, append = source.buffer.appendBuffer;
        const range = vi.fn(), seek = vi.spyOn(video, "currentTime", "set");
        source.duration = scenario === "finite" ? 90 : Infinity;
        if (scenario !== "no range API") Object.assign(source, { setLiveSeekableRange: range });
        append.mockClear();
        await media.patch({ position: 70 });
        expect(seek).toHaveBeenCalledWith(70);
        if (scenario === "unknown") {
          expect(range).toHaveBeenCalledWith(0, 70);
          expect(range).toHaveBeenCalledBefore(seek);
        } else expect(range).not.toHaveBeenCalled();
        expect(pending[0].signal.aborted).toBe(true);
        pending[0].finish();
        await vi.waitFor(() => expect(pending).toHaveLength(2));
        await media.patch({ position: 3 });
        expect(pending[1].signal.aborted).toBe(true);
        pending[1].finish();
        await vi.waitFor(() => expect(pending).toHaveLength(3));
        expect(pending[2].offset).toBeLessThan(pending[1].offset);
        expect(append).not.toHaveBeenCalled();
        media.close();
        expect(pending[2].signal.aborted).toBe(true);
        pending[2].finish();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(append).not.toHaveBeenCalled();
        expect(source.endOfStream).not.toHaveBeenCalled();
        expect(pending).toHaveLength(3);
        expect(video.src).toBe("");
      } finally {
        media.close();
        for (const read of pending) read.finish();
      }
    } finally { vi.resetModules(); }
  },
);

test.each(["original bytes", "split fragment", "incomplete fragment", "free", "mdat", "native", "missing header",
  "short header", "init only", "short first sample", "short tail", "short range", "read error"] as const)(
  "real MP4 playback handles a fragmented recording with %s", async scenario => {
    vi.resetModules();
    vi.doUnmock("mp4box");
    try {
      const { createResourceWatchMedia } = await import("../src/client/channel/watch-media");
      const { readFileSync } = await import("node:fs");
      const original = readFileSync(new URL("./fixtures/indexed-av1.mp4", import.meta.url));
      const header = original.indexOf("tkhd"), data = original.indexOf("mdat");
      expect(header).toBeGreaterThan(0);
      expect(data).toBeGreaterThan(header);
      let bytes = Uint8Array.from(original);
      const unmodified = scenario === "original bytes" || scenario === "split fragment";
      const valid = unmodified || scenario === "free" || scenario === "mdat";
      if (scenario === "split fragment" || scenario === "free" || scenario === "mdat" || scenario === "native" || scenario === "short range" || scenario === "read error") {
        // A large box before moov: only mdat can be skipped without merging the gap.
        const start = original.readUInt32BE(0);
        const padding = scenario === "split fragment" ? first.bytes.length - original.indexOf("moof") - 4 : 400_000;
        bytes = new Uint8Array(original.length + padding);
        bytes.set(original.subarray(0, start));
        new DataView(bytes.buffer).setUint32(start, padding);
        bytes.set(new TextEncoder().encode(scenario === "mdat" ? "mdat" : "free"), start + 4);
        bytes.set(original.subarray(start), start + padding);
      } else if (scenario === "incomplete fragment") bytes = bytes.subarray(0, original.lastIndexOf("moof") + 12);
      else if (scenario === "missing header") bytes.set(new TextEncoder().encode("xxxx"), header);
      else if (!valid) bytes = bytes.subarray(0, scenario === "short header" ? header + 5
        : scenario === "init only" ? original.indexOf("sidx") - 4 : scenario === "short first sample" ? data + 8 : original.lastIndexOf("mdat") + 1024);
      const video = setup(), register = worker(), reads = new Set<number>();
      if (valid || scenario === "missing header" || scenario === "incomplete fragment") vi.stubGlobal("isSecureContext", false);
      video.readyState = valid || scenario === "native" ? 2 : 0;
      const media = createResourceWatchMedia({ resourceId: id, format: "file" }, async (_, offset, length) => {
        if (reads.has(offset)) throw new Error("repeated range");
        reads.add(offset);
        if (scenario === "read error" && offset) throw new Error("invalid_watch_response");
        if (length === null) throw new Error("expected a file range");
        const chunk = bytes.slice(offset, offset + (scenario === "short range" && offset ? 0 : length));
        return { bytes: chunk, totalSize: bytes.length, mimeType: "video/mp4", eof: offset + chunk.length === bytes.length };
      });
      try {
        const ready = media.ready(new AbortController().signal);
        if (scenario === "native") {
          await ready;
          expect(register).toHaveBeenCalledOnce();
          expect(video.src).toContain("/__watch-media/");
          return;
        }
        if (valid) {
          await ready;
          expect(reads.has(first.bytes.length)).toBe(scenario === "free" || scenario === "split fragment");
          if (unmodified) {
            await vi.waitFor(() => expect(Source.last.endOfStream).toHaveBeenCalledOnce());
            const appended = new Blob(Source.last.buffer.appendBuffer.mock.calls.map(([chunk]) => chunk));
            expect(new Uint8Array(await appended.arrayBuffer())).toEqual(bytes);
          } else expect(Source.last.buffer.appendBuffer.mock.calls.length).toBeGreaterThan(1);
        } else await expect(ready).rejects.toThrow(scenario === "missing header" ? "watch_mp4_parse_failed"
          : scenario === "read error" ? "watch_media_failed" : "watch_media_truncated");
        expect(register).not.toHaveBeenCalled();
      } finally { media.close(); }
    } finally { vi.resetModules(); }
  },
);
