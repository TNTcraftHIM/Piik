import { exportBrowserDebug } from "../src/client/lib/debug";
import Hls, { LoaderContextType } from "hls.js";
import { afterEach, expect, test, vi } from "vitest";
import { ByteDelivery } from "../src/client/channel/byte-delivery";
import { readWatchBytes } from "../src/client/channel/watch-bytes";
import { createResourceWatchMedia } from "../src/client/channel/watch-media";
import { WATCH_MEDIA_RESPONSE_MS, windowWatchReads, type WatchByteReader } from "../src/client/channel/watch-resource";
import { READ_WINDOW } from "../src/shared/core-limits";
import * as hosting from "../src/client/channel/hosting";
import type { WatchBytePlan } from "../src/client/channel/protocol";

const roomId = "room", activityId = crypto.randomUUID(), sessionId = crypto.randomUUID(), peer = crypto.randomUUID();
const source = { sessionId: peer, resourceId: crypto.randomUUID(), format: "file" as const };
const plan: WatchBytePlan = { roomId, activityId, source, upstream: peer, downstream: [], receiving: true };
const key = { roomId, activityId, resourceId: source.resourceId };
/** The WASM engine's place: each `read` sends a pull, and a control message names the effects to return. */
class Core {
  reads: string[] = []; cancels: string[] = [];
  update = vi.fn(() => []);
  read(_key: string, requestId: string) {
    this.reads.push(requestId);
    return [{ type: "send_control", peer, control: { kind: "watch", body: { type: "pull", requestId, key } } }];
  }
  cancel(id: string) { this.cancels.push(id); return []; }
  control(_peer: string, effects: string) { return JSON.parse(effects, (name, value) => name === "bytes" ? Uint8Array.from(value) : value); }
  peer_lost = vi.fn(() => []);
  peer_ready = vi.fn(() => []);
  free = vi.fn();
}
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });
function setup() {
  const core = new Core();
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({ initializeRuntime: async () => {},
    encode_control: (value: string) => new TextEncoder().encode(value),
    ByteDelivery: class { constructor() { return core; } } } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  const send = vi.fn(async () => {});
  const delivery = new ByteDelivery({ send, drop: vi.fn() }, { read: vi.fn(), write: vi.fn(), complete: vi.fn(), failed: vi.fn() });
  delivery.update(sessionId, [plan], [{ peerId: peer, rooms: [roomId] }]);
  const read = (offset: number, length: number, signal = new AbortController().signal) => readWatchBytes(delivery, key, offset, length, signal);
  const answer = (...effects: unknown[]) => delivery.control(peer, JSON.stringify(effects));
  return { delivery, core, send, read, answer };
}
test("watch diagnostics distinguish downstream replacement, reordering and upstream changes", async () => {
  const { delivery } = setup();
  const viewer = crypto.randomUUID(), other = crypto.randomUUID(), replacement = crypto.randomUUID(), relay = crypto.randomUUID();
  const activityId = crypto.randomUUID();
  const update = (upstream: string, downstream: string[]) => delivery.update(sessionId,
    [{ ...plan, activityId, upstream, downstream }], [upstream, ...downstream].map(peerId => ({ peerId, rooms: [roomId] })));
  update(peer, [viewer, other]);
  update(peer, [other, viewer]);
  update(peer, [viewer, other]);
  update(peer, [other, replacement]);
  update(relay, [other, replacement]);
  delivery.update(sessionId, [], []);
  delivery.reset();
  const events = JSON.parse(await exportBrowserDebug()).events.filter((e: { details: { activityId?: string } }) =>
    e.details.activityId === activityId);
  expect(events).toMatchObject([
    { event: "delivery-changed", details: { upstreamChanged: false, downstreamChanged: false, downstreamCount: 2, input: "source" } },
    { event: "delivery-changed", details: { upstreamChanged: false, downstreamChanged: true, downstreamCount: 2 } },
    { event: "delivery-changed", details: { upstreamChanged: true, downstreamChanged: false, input: "peer" } },
    { event: "delivery-ended" },
  ]);
  for (const id of [peer, viewer, other, replacement, relay, source.resourceId]) expect(JSON.stringify(events)).not.toContain(id);
});

test("watch lane diagnostics suppress repeats without filtering the engine's notifications", async () => {
  const { delivery, core } = setup();
  const activityId = crypto.randomUUID(), viewer = crypto.randomUUID();
  const update = (downstream: string[]) => delivery.update(sessionId, [{ ...plan, activityId, downstream }],
    [peer, ...downstream].map(peerId => ({ peerId, rooms: [roomId] })));
  try {
    delivery.lane(viewer, true); // Not yet a watch peer.
    update([viewer]);
    delivery.lane(peer, false);
    delivery.lane(peer, false);
    delivery.lane(viewer, true);
    delivery.lane(peer, true);
    update([viewer]);
    delivery.lane(peer, true);
    delivery.lane(viewer, true);
    update([]);
    update([viewer]);
    delivery.lane(viewer, true);
    delivery.lane(peer, false);
    await vi.waitFor(() => expect(core.peer_lost).toHaveBeenCalledTimes(3));
    expect(core.peer_ready).toHaveBeenCalledTimes(6);
    const events = JSON.parse(await exportBrowserDebug()).events.filter((e: { event: string; details: { activityId?: string } }) =>
      e.details.activityId === activityId && e.event === "lane-notified");
    expect(events).toMatchObject([
      { details: { input: true, ready: false } },
      { details: { input: false, ready: true } },
      { details: { input: true, ready: true } },
      { details: { input: false, ready: true } },
      { details: { input: true, ready: false } },
    ]);
    for (const id of [peer, viewer, source.resourceId]) expect(JSON.stringify(events)).not.toContain(id);
  } finally { delivery.reset(); }
});

const reply = (requestId: string, bytes: number[], totalSize = 3) =>
  ({ type: "received", requestId, result: { mediaType: "video/mp4", totalSize, bytes, eof: true } });

test("a read waits for its reply without polling within the media response deadline", async () => {
  vi.useFakeTimers();
  const { delivery, core, read, answer } = setup();
  try {
    const reading = read(0, 1024);
    await vi.advanceTimersByTimeAsync(0);
    expect(core.reads).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(WATCH_MEDIA_RESPONSE_MS - 1);
    expect(core.reads).toHaveLength(1); expect(core.cancels).toEqual([]);
    answer(reply(core.reads[0], [1, 2, 3]));
    await expect(reading).resolves.toEqual({ mimeType: "video/mp4", totalSize: 3, bytes: Uint8Array.of(1, 2, 3), eof: true });
    expect(vi.getTimerCount()).toBe(0);
  } finally { delivery.reset(); }
});

test("a read that passes its deadline is cancelled in the engine and rejected with the timeout outcome", async () => {
  vi.useFakeTimers();
  const { delivery, core, answer } = setup();
  const read = windowWatchReads((resourceId, offset, length, signal) => readWatchBytes(delivery, { ...key, resourceId }, offset, length, signal), "reader");
  try {
    const reading = read(key.resourceId, 0, 1024, new AbortController().signal);
    const timedOut = expect(reading).rejects.toThrow("watch_media_timeout");
    await vi.advanceTimersByTimeAsync(0);
    expect(core.reads).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(WATCH_MEDIA_RESPONSE_MS);
    await timedOut;
    expect(core.cancels).toEqual(core.reads);
    // A late reply finds no read.
    answer(reply(core.reads[0], [1]));
    expect(vi.getTimerCount()).toBe(0);
  } finally { delivery.reset(); }
});

test("queue time does not consume the next read's response budget", async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const reader = vi.fn<WatchByteReader>(async (_id, offset, _length, signal) => {
    if (offset < READ_WINDOW) await held;
    signal.throwIfAborted();
    return { bytes: Uint8Array.of(1), eof: true, mimeType: "video/mp4", totalSize: 1 };
  });
  const read = windowWatchReads(reader, "reader"), signal = new AbortController().signal;
  const occupied = Array.from({ length: READ_WINDOW }, (_, i) => read(key.resourceId, i, 1, signal));
  const completed = Promise.allSettled(occupied);
  const queued = read(key.resourceId, READ_WINDOW, 1, signal);
  await vi.advanceTimersByTimeAsync(WATCH_MEDIA_RESPONSE_MS);
  expect(reader).toHaveBeenCalledTimes(READ_WINDOW);
  release();
  await completed;
  await expect(queued).resolves.toMatchObject({ eof: true });
});

test("a read whose runtime load outlasts its deadline is rejected and cancelled when its id arrives", async () => {
  vi.useFakeTimers();
  const { delivery, core } = setup();
  delivery.reset();
  let loaded!: () => void;
  const loading = new Promise<void>(resolve => { loaded = resolve; });
  vi.mocked(hosting.loadRoomHosting).mockImplementationOnce(async () => {
    await loading;
    return { initializeRuntime: async () => {}, encode_control: (value: string) => new TextEncoder().encode(value),
      ByteDelivery: class { constructor() { return core; } } } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>;
  });
  delivery.update(sessionId, [], [{ peerId: peer, rooms: [roomId] }]);
  const read = windowWatchReads((resourceId, offset, length, signal) => readWatchBytes(delivery, { ...key, resourceId }, offset, length, signal), "reader");
  try {
    const reading = read(key.resourceId, 0, 1, new AbortController().signal);
    const timedOut = expect(reading).rejects.toThrow("watch_media_timeout");
    await vi.advanceTimersByTimeAsync(WATCH_MEDIA_RESPONSE_MS);
    await timedOut;
    expect(core.reads).toEqual([]);
    loaded();
    await vi.advanceTimersByTimeAsync(0);
    expect(core.reads).toHaveLength(1);
    expect(core.cancels).toEqual(core.reads);
  } finally { delivery.reset(); }
});

test("the engine's codes become the page's reader outcomes", async () => {
  const { delivery, core, read, answer } = setup();
  const outcomes = { unavailable: "watch_source_changed", forbidden: "watch_media_access_denied", busy: "watch_read_busy",
    invalid_range: "invalid_watch_range", invalid_response: "invalid_watch_response", source_failed: "watch_source_failed",
    unsupported: "unsupported", unknown_outcome: "unknown_outcome" };
  try {
    for (const [code, outcome] of Object.entries(outcomes)) {
      const reading = read(0, 1);
      await vi.waitFor(() => expect(core.reads.length).toBeGreaterThan(Object.keys(outcomes).indexOf(code)));
      answer({ type: "failed", requestId: core.reads.at(-1), code });
      await expect(reading).rejects.toThrow(outcome);
    }
    expect(core.cancels).toEqual([]);
  } finally { delivery.reset(); }
});

test("a failed runtime load is retried by the next read", async () => {
  const { delivery, core } = setup();
  delivery.reset();
  vi.mocked(hosting.loadRoomHosting).mockRejectedValueOnce(new Error("room_runtime_unavailable"));
  delivery.update(sessionId, [plan], [{ peerId: peer, rooms: [roomId] }]);
  try {
    await expect(readWatchBytes(delivery, key, 0, 1, new AbortController().signal)).rejects.toThrow("room_runtime_unavailable");
    void readWatchBytes(delivery, key, 0, 1, new AbortController().signal).catch(() => {});
    await vi.waitFor(() => expect(core.reads).toHaveLength(1));
  } finally { delivery.reset(); }
});

test("a silent range can be cancelled while another range completes", async () => {
  const { delivery, core, read, answer } = setup();
  const controller = new AbortController();
  try {
    const waiting = read(0, 1, controller.signal);
    const rejected = expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    const healthy = read(1, 1);
    await vi.waitFor(() => expect(core.reads).toHaveLength(2));
    const [silentId, healthyId] = core.reads;
    answer(reply(healthyId, [7], 2));
    await expect(healthy).resolves.toMatchObject({ bytes: Uint8Array.of(7) });
    controller.abort();
    await rejected;
    await vi.waitFor(() => expect(core.cancels).toEqual([silentId]));
  } finally { delivery.reset(); }
});

test.each(["response", "source failure", "cancel"] as const)("HLS reads carry the reader's deadline and no loader deadline before %s", async outcome => {
  vi.useFakeTimers();
  const { delivery, core, answer } = setup();
  const hlsSource = { ...source, format: "hls" as const };
  const callbacks = { onSuccess: vi.fn(), onError: vi.fn(), onTimeout: vi.fn(), onAbort: vi.fn() };
  const video = Object.assign(new EventTarget(), { requestVideoFrameCallback: () => 1, cancelVideoFrameCallback: () => {}, pause: vi.fn(), removeAttribute: vi.fn(), load: vi.fn(), remove: vi.fn() });
  vi.stubGlobal("document", { createElement: () => video });
  const supported = vi.spyOn(Hls, "isSupported").mockReturnValue(true);
  const loadSource = vi.spyOn(Hls.prototype, "loadSource").mockImplementation(() => {});
  const attached = new Promise<Hls>(resolve => {
    vi.spyOn(Hls.prototype, "attachMedia").mockImplementation(function (this: Hls) { resolve(this); });
  });
  const media = createResourceWatchMedia(hlsSource, (id, offset, length, signal) =>
    readWatchBytes(delivery, { ...key, resourceId: id }, offset, length, signal));
  try {
    const { config } = await attached;
    expect(supported).toHaveBeenCalledOnce();
    const loadPolicy = config.manifestLoadPolicy.default;
    new config.loader(config).load({ type: LoaderContextType.MANIFEST, url: loadSource.mock.calls[0][0], responseType: "text" },
      { loadPolicy, timeout: 1, maxRetry: 0, retryDelay: 0, maxRetryDelay: 0 }, callbacks);
    await vi.advanceTimersByTimeAsync(WATCH_MEDIA_RESPONSE_MS - 1);
    expect(core.reads).toHaveLength(1);
    expect(Object.values(callbacks).every(callback => callback.mock.calls.length === 0)).toBe(true);

    const requestId = core.reads[0];
    if (outcome === "cancel") {
      media.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(callbacks.onAbort).toHaveBeenCalledOnce();
      expect(core.cancels).toEqual([requestId]);
    } else if (outcome === "response") {
      const manifest = "#EXTM3U\n#EXT-X-ENDLIST\n";
      const payload = Array.from(new TextEncoder().encode(manifest));
      answer({ type: "received", requestId, result: { mediaType: "application/vnd.apple.mpegurl", totalSize: payload.length, bytes: payload, eof: true } });
      await vi.advanceTimersByTimeAsync(0);
      expect(callbacks.onError).not.toHaveBeenCalled();
      expect(callbacks.onSuccess.mock.calls[0][0].data).toBe(manifest);
    } else {
      answer({ type: "failed", requestId, code: "source_failed" });
      await vi.advanceTimersByTimeAsync(0);
      expect(callbacks.onError.mock.calls[0][0].text).toBe("watch_source_failed");
    }
    expect(callbacks.onTimeout).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally { media.close(); delivery.reset(); }
});

test.each([false, true])("a shared video starts its player, and with it every read deadline, once the runtime has loaded (closed first: %s)", async closed => {
  vi.useFakeTimers();
  const { delivery, core } = setup();
  let release!: () => void;
  const loaded = new Promise<void>(resolve => { release = resolve; }), module = await hosting.loadRoomHosting();
  vi.mocked(hosting.loadRoomHosting).mockResolvedValue({ ...module, initializeRuntime: () => loaded });
  delivery.reset(); delivery.update(sessionId, [plan], [{ peerId: peer, rooms: [roomId] }]);
  const video = Object.assign(new EventTarget(), { requestVideoFrameCallback: () => 1, cancelVideoFrameCallback: () => {}, pause: vi.fn(), removeAttribute: vi.fn(), load: vi.fn(), remove: vi.fn() });
  vi.stubGlobal("document", { createElement: () => video });
  vi.stubGlobal("MediaSource", { isTypeSupported: () => true });
  const failed = vi.fn(); video.addEventListener("error", failed);
  const media = createResourceWatchMedia(source, (id, offset, length, signal) =>
    readWatchBytes(delivery, { ...key, resourceId: id }, offset, length, signal), undefined, () => delivery.ready());
  const read = vi.spyOn(delivery, "read");
  try {
    const waiting = media.ready(new AbortController().signal).catch((error: Error) => error.name);
    await vi.advanceTimersByTimeAsync(4 * WATCH_MEDIA_RESPONSE_MS);
    expect(read).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(failed).not.toHaveBeenCalled();
    if (closed) { media.close(); expect(await waiting).toBe("AbortError"); }
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(core.reads).toHaveLength(closed ? 0 : 1);
  } finally { release(); media.close(); delivery.reset(); }
});

test("initial projection failure releases the allocated delivery", async () => {
  const core = new Core();
  core.update.mockImplementationOnce(() => { throw new Error("projection"); });
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({ initializeRuntime: async () => {},
    ByteDelivery: class { constructor() { return core; } } } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  const delivery = new ByteDelivery({ send: vi.fn(), drop: vi.fn() }, { read: vi.fn(), write: vi.fn(), complete: vi.fn(), failed: vi.fn() });
  delivery.update(sessionId, [plan], []);
  await expect(readWatchBytes(delivery, key, 0, 1, new AbortController().signal)).rejects.toThrow("projection");
  expect(core.free).toHaveBeenCalledTimes(1);
  delivery.reset();
});
