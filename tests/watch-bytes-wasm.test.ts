import { framesOf, emittedFrames } from "./fixtures/delivery-frames";
import type { OutgoingFrames } from "../prototype/channel-browser/pkg/piik_channel_browser";
import { readFile } from "node:fs/promises";
import { afterEach, expect, test, vi } from "vitest";
import { ByteDelivery, type ByteLanes, type FileOwner } from "../src/client/channel/byte-delivery";
import { readWatchBytes } from "../src/client/channel/watch-bytes";
import { WATCH_MEDIA_RESPONSE_MS, windowWatchReads } from "../src/client/channel/watch-resource";
import * as hosting from "../src/client/channel/hosting";
import type { ChannelFileKey, WatchBytePlan } from "../src/client/channel/protocol";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

async function actualRuntime() {
  const rust = await import("../prototype/channel-browser/pkg/piik_channel_browser.js");
  await rust.default({ module_or_path: await readFile("prototype/channel-browser/pkg/piik_channel_browser_bg.wasm") });
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({ ...rust, initializeRuntime: async () => {} } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  return rust;
}
type Rust = Awaited<ReturnType<typeof actualRuntime>>;
const ids = (count: number) => Array.from({ length: count }, () => crypto.randomUUID());
const noFiles: FileOwner = { read: vi.fn(), write: vi.fn(), complete: vi.fn(), failed: vi.fn() };
const wire = (rust: Rust, control: unknown) => new TextDecoder().decode(rust.encode_control(JSON.stringify(control)));
const body = (rust: Rust, frame: string) => JSON.parse(rust.decode_control(new TextEncoder().encode(frame))).body;

/** A page's media source as the sharer's App serves it: a raw Core that answers every read from `content`. */
function provider(rust: Rust, id: string, plan: WatchBytePlan, peers: [string, string[]][], content: Uint8Array, deliver: (peer: string, kind: "control" | "chunk", data: string | Uint8Array) => void) {
  const core = new rust.ByteDelivery(id);
  const run = (effects: { type: string; [field: string]: unknown }[]) => {
    for (const effect of effects) {
      if (effect.type === "read") {
        const offset = effect.offset as number, length = effect.length as number, end = Math.min(content.length, offset + length);
        run(core.read_result(effect.requestId as string, content.slice(offset, end),
          JSON.stringify({ mediaType: "video/mp4", totalSize: content.length, eof: end === content.length })));
      } else if (effect.type === "send_reply") {
        for (const frame of emittedFrames(effect)) deliver(effect.peer as string, "chunk", frame);
      }
      else if (effect.type === "send_control") deliver(effect.peer as string, "control", wire(rust, effect.control));
    }
  };
  run(core.update("[]", JSON.stringify([plan]), JSON.stringify(peers)));
  return { core, control: (peer: string, frame: string) => run(core.control(peer, frame)), update: (plans: WatchBytePlan[]) => run(core.update("[]", JSON.stringify(plans), JSON.stringify(peers))) };
}

test("a Browser relay reports a failed write once per request and forwards the next range", async () => {
  const rust = await actualRuntime();
  const [providerId, relayId, viewerId, activityId, resourceId] = ids(5);
  const source = { sessionId: providerId, resourceId, format: "file" as const };
  const plan = { roomId: "room", activityId, source };
  let chunks = 0, errors = 0, available = 0, futureReply = false;
  const relayDrops = vi.fn();
  const viewer = new ByteDelivery({ send: async (_peer, kind, data) => { if (kind === "control") relay.control(viewerId, data as string);
    else for (const frame of framesOf(data as OutgoingFrames)) relay.chunk(viewerId, frame); }, drop: vi.fn() }, noFiles);
  const source_ = provider(rust, providerId, { ...plan, upstream: null, downstream: [relayId], receiving: false }, [[relayId, ["room"]]],
    Uint8Array.from({ length: 65536 }, () => 7), (_peer, kind, data) => kind === "chunk" ? relay.chunk(providerId, data as Uint8Array) : relay.control(providerId, data as string));
  const relay = new ByteDelivery({ send: async (peer, kind, data) => {
    if (peer === providerId) {
      const pull = body(rust, data as string);
      if (futureReply && pull.type === "pull") {
        for (const role of ["notice", "reply"]) relay.control(providerId, JSON.stringify({ kind: "watch", body: { type: "future", role, key: pull.key, requestId: pull.requestId } }));
        return;
      }
      return source_.control(relayId, data as string);
    }
    if (kind === "chunk") {
      for (const frame of framesOf(data as OutgoingFrames)) {
        if (++chunks > available) throw new Error("send_failed");
        viewer.chunk(relayId, frame);
      }
      return;
    }
    expect(body(rust, data as string).type).toBe("error");
    errors++;
    viewer.control(relayId, data as string);
  }, drop: relayDrops }, noFiles);
  try {
    relay.update(relayId, [{ ...plan, upstream: providerId, downstream: [viewerId], receiving: false }], [
      { peerId: viewerId, rooms: ["room"] }, { peerId: providerId, rooms: ["room"] },
    ]);
    viewer.update(viewerId, [{ ...plan, upstream: relayId, downstream: [], receiving: true }], [{ peerId: relayId, rooms: ["room"] }]);
    const read = (length: number) => readWatchBytes(viewer, { roomId: "room", activityId, resourceId }, 0, length, new AbortController().signal);
    for (const freeSlots of [4, 3]) {
      available = freeSlots;
      chunks = 0;
      await expect(read(65536)).rejects.toThrow("watch_source_failed");
      expect(chunks).toBe(freeSlots + 1);
    }
    expect(errors).toBe(2);
    expect(relayDrops).toHaveBeenCalledTimes(2);
    available = Infinity;
    expect((await read(2)).bytes).toEqual(Uint8Array.of(7, 7));
    futureReply = true;
    await expect(read(3)).rejects.toThrow("unknown_outcome");
  } finally { viewer.reset(); relay.reset(); source_.core.free(); }
});

test("a Browser provider can finish a native range outside JS safe integer precision", async () => {
  const rust = await actualRuntime();
  const [providerId, viewerId, activityId, resourceId, requestId] = ids(5);
  const source = { sessionId: providerId, resourceId, format: "file" };
  const key = { roomId: "room", activityId, resourceId };
  const core = new rust.ByteDelivery(providerId);
  try {
    core.update("[]", JSON.stringify([{ roomId: key.roomId, activityId, source, upstream: null, downstream: [viewerId], receiving: false }]), JSON.stringify([[viewerId, [key.roomId]]]));
    for (const offset of [Number.MAX_SAFE_INTEGER + 1, 0]) {
      const [read] = core.control(viewerId, wire(rust, { kind: "watch", body: { type: "pull", key, requestId, offset, length: 1 } }));
      expect(read).toMatchObject({ type: "read", offset, length: 1 });
      expect(core.read_failed(read.requestId, "source_failed")).toMatchObject([
        { type: "send_control", peer: viewerId, control: { kind: "watch", body: { type: "error", requestId, code: "source_failed" } } },
      ]);
    }
  } finally { core.free(); }
});

/** A viewer whose pulls reach a provider over lanes the test can close. */
async function viewerAndProvider(providerPlan = true) {
  const rust = await actualRuntime();
  const [viewerId, providerId, activityId, resourceId] = ids(4);
  const source = { sessionId: providerId, resourceId, format: "file" as const };
  const plan: WatchBytePlan = { roomId: "owned", activityId, source, upstream: providerId, downstream: [], receiving: true };
  const pulls: { type: string; requestId: string }[] = [];
  let open = true, answer = true;
  const content = Uint8Array.from({ length: 64000 }, (_, index) => index % 251);
  const viewer = new ByteDelivery({ send: async (_peer, kind, data) => {
    if (!open) throw new Error("data_channel_unavailable");
    expect(kind).toBe("control");
    pulls.push(body(rust, data as string));
    if (answer) source_.control(viewerId, data as string);
  }, drop: vi.fn() }, noFiles);
  const source_ = provider(rust, providerId, { ...plan, upstream: null, downstream: [viewerId], receiving: false }, [[viewerId, ["owned"]]], content,
    (_peer, kind, data) => kind === "chunk" ? viewer.chunk(providerId, data as Uint8Array) : viewer.control(providerId, data as string));
  if (!providerPlan) source_.update([]);
  // As every player reads: through one window of reads that holds the reader's deadline.
  const windowed = windowWatchReads((_id, offset, length, signal) => readWatchBytes(viewer, { roomId: "owned", activityId, resourceId }, offset, length, signal), "reader");
  const read = (offset: number, length: number, signal = new AbortController().signal) => windowed(resourceId, offset, length, signal);
  return { rust, viewer, viewerId, providerId, plan, pulls, content, read, source: source_, setOpen: (value: boolean) => { open = value; }, setAnswer: (value: boolean) => { answer = value; } };
}

test("an ordinary read clips at EOF and never narrows an unrepresentable JS length", async () => {
  const { viewer, viewerId, providerId, plan, pulls, content, read, source } = await viewerAndProvider();
  try {
    viewer.update(viewerId, [plan], [{ peerId: providerId, rooms: ["owned"] }]);
    const result = await read(7, 65537);
    expect(result.eof).toBe(true);
    expect(result.bytes).toEqual(content.slice(7));
    for (const length of [2 ** 32 + 1, 1.5]) await expect(read(7, length)).rejects.toThrow("invalid_watch_range");
    expect(pulls).toHaveLength(1);
  } finally { viewer.reset(); source.core.free(); }
});

test("a read waits in the engine for its plan and its supplier, then pulls once", async () => {
  const { viewer, viewerId, providerId, plan, pulls, content, read, source } = await viewerAndProvider();
  try {
    viewer.update(viewerId, [], [{ peerId: providerId, rooms: ["owned"] }]);
    const reading = read(0, 3);
    await new Promise(resolve => setTimeout(resolve, 0));
    viewer.update(viewerId, [{ ...plan, upstream: null }], [{ peerId: providerId, rooms: ["owned"] }]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(pulls).toEqual([]);
    viewer.update(viewerId, [plan], [{ peerId: providerId, rooms: ["owned"] }]);
    await expect(reading).resolves.toMatchObject({ bytes: content.slice(0, 3), totalSize: content.length });
    expect(pulls.map(pull => pull.type)).toEqual(["pull"]);
  } finally { viewer.reset(); source.core.free(); }
});

test("a read whose supplier's lane closes waits and is pulled again when the lane is ready", async () => {
  const { viewer, viewerId, providerId, plan, pulls, content, read, source, setAnswer } = await viewerAndProvider();
  try {
    setAnswer(false);
    viewer.update(viewerId, [plan], [{ peerId: providerId, rooms: ["owned"] }]);
    let settled = false;
    const reading = read(0, 3);
    void reading.finally(() => { settled = true; });
    await vi.waitFor(() => expect(pulls).toHaveLength(1));
    viewer.lane(providerId, false);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(settled).toBe(false); expect(pulls).toHaveLength(1);
    setAnswer(true);
    viewer.lane(providerId, true);
    await expect(reading).resolves.toMatchObject({ bytes: content.slice(0, 3) });
    expect(pulls.map(pull => pull.type)).toEqual(["pull", "pull"]);
    expect(pulls[1].requestId).not.toBe(pulls[0].requestId);
  } finally { viewer.reset(); source.core.free(); }
});

test("a read whose plan changes its source ends with the source-changed outcome", async () => {
  const { viewer, viewerId, providerId, plan, read, source, setAnswer } = await viewerAndProvider();
  try {
    setAnswer(false);
    viewer.update(viewerId, [plan], [{ peerId: providerId, rooms: ["owned"] }]);
    const reading = read(0, 3);
    const changed = expect(reading).rejects.toThrow("watch_source_changed");
    await new Promise(resolve => setTimeout(resolve, 0));
    viewer.update(viewerId, [{ ...plan, source: { ...plan.source, resourceId: crypto.randomUUID() } }], [{ peerId: providerId, rooms: ["owned"] }]);
    await changed;
  } finally { viewer.reset(); source.core.free(); }
});

test.each(["abort", "deadline"] as const)("a read that ends by its %s cancels its pull upstream", async ending => {
  const { viewer, viewerId, providerId, plan, pulls, read, source, setAnswer } = await viewerAndProvider();
  vi.useFakeTimers();
  const controller = new AbortController();
  try {
    setAnswer(false);
    viewer.update(viewerId, [plan], [{ peerId: providerId, rooms: ["owned"] }]);
    const reading = read(0, 3, controller.signal);
    const ended = ending === "abort" ? expect(reading).rejects.toMatchObject({ name: "AbortError" }) : expect(reading).rejects.toThrow("watch_media_timeout");
    await vi.advanceTimersByTimeAsync(0);
    expect(pulls.map(pull => pull.type)).toEqual(["pull"]);
    if (ending === "abort") controller.abort();
    else await vi.advanceTimersByTimeAsync(WATCH_MEDIA_RESPONSE_MS);
    await ended;
    await vi.advanceTimersByTimeAsync(0);
    expect(pulls.map(pull => pull.type)).toEqual(["pull", "cancel"]);
    expect(pulls[1].requestId).toBe(pulls[0].requestId);
    expect(vi.getTimerCount()).toBe(0);
  } finally { viewer.reset(); source.core.free(); }
});

test("a real response received before send completion leaves no response deadline", async () => {
  const { viewer, viewerId, providerId, plan, content, read, source } = await viewerAndProvider();
  vi.useFakeTimers();
  try {
    viewer.update(viewerId, [plan], [{ peerId: providerId, rooms: ["owned"] }]);
    const reading = read(0, 3);
    await vi.advanceTimersByTimeAsync(0);
    await expect(reading).resolves.toMatchObject({ bytes: content.slice(0, 3) });
    expect(vi.getTimerCount()).toBe(0);
  } finally { viewer.reset(); source.core.free(); }
});

test.each(["ready", "provider", "viewer"] as const)("Browser range uses real Core typed chunks with late plan at %s", async delayed => {
  const rust = await actualRuntime();
  const [sourceId, viewerId, activityId, resourceId] = ids(4);
  const source = { sessionId: sourceId, resourceId, format: "file" as const };
  const sourcePlan: WatchBytePlan = { roomId: "room", activityId, source, upstream: null, downstream: [viewerId], receiving: false };
  const content = Uint8Array.from({ length: 64000 }, (_, index) => index % 251), frames: number[] = [];
  let pulled = false;
  const delivery = new ByteDelivery({ send: async (peer, kind, data) => {
    expect(peer).toBe(sourceId); expect(kind).toBe("control");
    pulled = true;
    sourceCore.control(viewerId, data as string);
  }, drop: vi.fn() }, noFiles);
  const sourceCore = provider(rust, sourceId, sourcePlan, [[viewerId, ["room"]]], content, (_peer, kind, data) => {
    if (kind === "chunk") {
      const bytes = data as Uint8Array;
      expect(bytes.length).toBeLessThanOrEqual(rust.data_frame_bytes(true));
      frames.push(bytes.length);
      delivery.chunk(sourceId, bytes);
    } else delivery.control(sourceId, data as string);
  });
  if (delayed === "provider") sourceCore.update([]);
  try {
    const viewerPlan = { ...sourcePlan, upstream: sourceId, downstream: [], receiving: true };
    delivery.update(viewerId, [{ ...viewerPlan, upstream: delayed === "viewer" ? null : sourceId }], [{ peerId: sourceId, rooms: ["room"] }]);
    const reading = readWatchBytes(delivery, { roomId: "room", activityId, resourceId }, 0, 65536, new AbortController().signal);
    void reading.catch(() => {});
    if (delayed === "viewer") {
      // Receiving demand precedes the admitted base-tree path in real snapshots.
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(pulled).toBe(false);
      delivery.update(viewerId, [viewerPlan], [{ peerId: sourceId, rooms: ["room"] }]);
    }
    if (delayed === "provider") {
      await vi.waitFor(() => expect(pulled).toBe(true));
      expect(frames).toHaveLength(0);
      sourceCore.update([sourcePlan]);
    }
    expect(await reading).toEqual({ mimeType: "video/mp4", totalSize: content.length, bytes: content, eof: true });
    expect(frames.length).toBeGreaterThan(1);
  } finally { delivery.reset(); sourceCore.core.free(); }
});

test("a download through a lane that closes and opens again resumes from its position", async () => {
  const rust = await actualRuntime();
  const [holderId, receiverId, attachmentId] = ids(3);
  const content = Uint8Array.from({ length: 3 * 65536 + 100 }, (_, index) => (index * 7) % 256);
  const hash = new rust.AttachmentHash(); hash.update(content);
  const attachment = { id: attachmentId, name: "resume.bin", size: content.length, mediaType: "application/octet-stream" as const, sha256: hash.finish() };
  const key: ChannelFileKey = { roomId: "room", messageSeq: 1, attachmentId };
  const plan = { ...key, attachment, authorId: holderId, sourceId: holderId };
  let open = true;
  const held: (() => void)[] = [], pulls: number[] = [];
  const written = new Uint8Array(content.length);
  const lanes = (from: string, to: () => ByteDelivery): ByteLanes => ({
    send: async (_peer, kind, data) => {
      if (!open) throw new Error("data_channel_unavailable");
      await Promise.resolve();
      if (kind === "control") {
        const control = body(rust, data as string);
        if (control.type === "pull") pulls.push(control.offset);
        to().control(from, data as string);
      } else for (const frame of framesOf(data as OutgoingFrames)) to().chunk(from, frame);
    },
    drop: vi.fn(),
  });
  let release = false;
  const holder: ByteDelivery = new ByteDelivery(lanes(holderId, () => receiver), { ...noFiles,
    read: (_key, offset, length) => new Promise(resolve => {
      const answer = () => resolve(content.slice(offset, offset + length));
      if (release) answer(); else held.push(answer);
    }) });
  let completed!: () => void, failed!: (error: Error) => void;
  const complete = new Promise<void>((resolve, reject) => { completed = resolve; failed = reject; });
  const receiver: ByteDelivery = new ByteDelivery(lanes(receiverId, () => holder), { ...noFiles,
    write: (_key, offset, bytes) => { written.set(bytes, offset); receiver.written(key, offset, bytes.length); },
    complete: () => completed(), failed: (_key, code) => failed(new Error(code)) });
  try {
    holder.update(holderId, [], [{ peerId: receiverId, rooms: ["room"] }]);
    holder.setFiles([{ ...plan, upstream: null, downstream: [receiverId], receiving: false }]);
    receiver.update(receiverId, [], [{ peerId: holderId, rooms: ["room"] }]);
    receiver.setFiles([{ ...plan, upstream: holderId, downstream: [], receiving: true }]);
    await receiver.startDownload(key);
    await vi.waitFor(() => expect(held).toHaveLength(4));
    expect(pulls).toEqual([0, 65536, 131072, 196608]);
    held.shift()!();
    await vi.waitFor(() => expect(written.subarray(0, 65536)).toEqual(content.subarray(0, 65536)));
    open = false;
    receiver.lane(holderId, false); holder.lane(receiverId, false);
    // The holder's late answers find no consumer.
    for (const answer of held.splice(0)) answer();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(written.subarray(65536).every(byte => byte === 0)).toBe(true);
    open = true; release = true;
    receiver.lane(holderId, true); holder.lane(receiverId, true);
    await complete;
    expect(written).toEqual(content);
    expect(pulls).toEqual([0, 65536, 131072, 196608, 65536, 131072, 196608]);
  } finally { holder.reset(); receiver.reset(); }
});
