import { framesOf, emittedFrames } from "./fixtures/delivery-frames";
import type { OutgoingFrames } from "../crates/browser/pkg/piik_browser";
import { readFile } from "node:fs/promises";
import { afterEach, expect, test, vi } from "vitest";
import { ByteDelivery, type ByteLanes, type FileOwner } from "../src/client/channel/byte-delivery";
import { readWatchBytes } from "../src/client/channel/watch-bytes";
import { WATCH_MEDIA_RESPONSE_MS, windowWatchReads } from "../src/client/channel/watch-resource";
import * as hosting from "../src/client/channel/hosting";
import type { ChannelFileKey, WatchBytePlan } from "../src/client/channel/protocol";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

async function actualRuntime() {
  const rust = await import("../crates/browser/pkg/piik_browser.js");
  await rust.default({ module_or_path: await readFile("crates/browser/pkg/piik_browser_bg.wasm") });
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

test.each([false, true])("a read waits for its supplier and retires the old pull when control survives (%s)", async controlSurvives => {
  const { viewer, viewerId, providerId, plan, pulls, content, read, source, setAnswer } = await viewerAndProvider();
  try {
    setAnswer(false);
    viewer.update(viewerId, [plan], [{ peerId: providerId, rooms: ["owned"] }]);
    let settled = false;
    const reading = read(0, 3);
    void reading.finally(() => { settled = true; });
    await vi.waitFor(() => expect(pulls).toHaveLength(1));
    viewer.lane(providerId, false, () => controlSurvives);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    expect(pulls.map(pull => pull.type)).toEqual(controlSurvives ? ["pull", "cancel"] : ["pull"]);
    if (controlSurvives) expect(pulls[1].requestId).toBe(pulls[0].requestId);
    setAnswer(true);
    viewer.lane(providerId, true);
    await expect(reading).resolves.toMatchObject({ bytes: content.slice(0, 3) });
    expect(pulls.map(pull => pull.type)).toEqual(controlSurvives ? ["pull", "cancel", "pull"] : ["pull", "pull"]);
    expect(pulls.at(-1)!.requestId).not.toBe(pulls[0].requestId);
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

test("restoring a watch grant does not revive expired or cancelled reads", async () => {
  const { viewer, viewerId, providerId, plan, pulls, content, read, source, setAnswer } = await viewerAndProvider();
  vi.useFakeTimers();
  const grant = (enabled: boolean) => viewer.update(viewerId, [enabled ? plan : { ...plan, upstream: null }],
    [{ peerId: providerId, rooms: enabled ? ["owned"] : [] }]);
  try {
    grant(true);
    setAnswer(false);
    const controller = new AbortController();
    const expired = expect(read(0, 3)).rejects.toThrow("watch_media_timeout");
    const cancelled = expect(read(3, 3, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(0);
    expect(pulls).toHaveLength(2);

    grant(false);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await cancelled;
    expect(viewer.diagnosticReads()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(WATCH_MEDIA_RESPONSE_MS);
    await expired;
    expect(viewer.diagnosticReads()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);

    setAnswer(true);
    grant(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(pulls.map(p => p.type)).toEqual(["pull", "pull"]);
    await expect(read(0, 3)).resolves.toMatchObject({ bytes: content.slice(0, 3) });
    expect(new Set(pulls.map(p => p.requestId)).size).toBe(3);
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

// Keep each synthetic slice pending until the test releases it, including after abort.
async function localWatch(type = "video/mp4") {
  const rust = await actualRuntime();
  const [sessionId, viewerId, activityId, resourceId] = ids(4);
  const key = { roomId: "room", activityId, resourceId };
  const plan: WatchBytePlan = { roomId: "room", activityId, source: { sessionId, resourceId, format: "file" },
    upstream: null, downstream: [viewerId], receiving: false };
  const content = Uint8Array.from({ length: 65539 }, (_, i) => i % 251);
  const file = new File([content], "private-name", { type });
  const whole = vi.spyOn(file, "arrayBuffer");
  const slices = vi.spyOn(file, "slice");
  const pending: Slice[] = [];
  class Slice {
    result: ArrayBuffer | null = null;
    onloadend?: () => void;
    abort = vi.fn(() => this.onloadend?.());
    data!: Blob;
    readAsArrayBuffer(blob: Blob) { this.data = blob; pending.push(this); }
    async finish(short = false) {
      this.result = short ? new ArrayBuffer(0) : await this.data.arrayBuffer();
      this.onloadend?.();
    }
  }
  vi.stubGlobal("FileReader", Slice);
  let held: File | undefined = file;
  const watchFile = vi.fn((room: string, activity: string, resource: string) =>
    room === key.roomId && activity === activityId && resource === resourceId ? held : undefined);
  const frames: Uint8Array[] = [], failures: string[] = [];
  const provider = new ByteDelivery({ send: async (_, kind, data) => {
    if (kind === "control") failures.push(body(rust, data as string).code);
    else for (const frame of framesOf(data as OutgoingFrames)) frames.push(frame);
  }, drop: vi.fn() }, { ...noFiles, watchFile });
  const update = (plans: WatchBytePlan[] = [plan]) => provider.update(sessionId, plans, [{ peerId: viewerId, rooms: ["room"] }]);
  update();
  const pull = (offset: number, length: number | null, resource = resourceId) => {
    const requestId = crypto.randomUUID();
    provider.control(viewerId, wire(rust, { kind: "watch", body: { type: "pull", requestId,
      key: { ...key, resourceId: resource }, offset, length } }));
    return requestId;
  };
  const cancel = (requestId: string) => provider.control(viewerId, wire(rust, {
    kind: "watch", body: { type: "cancel", key, requestId },
  }));
  const close = () => { provider.reset(); vi.unstubAllGlobals(); };
  return { rust, key, plan, provider, viewerId, content, file, slices, whole, watchFile, pending, frames, failures, update,
    hold: (next?: File) => { held = next; }, pull, cancel, close };
}

test.each(["video/mp4", "video/webm"])("a Browser serves only the requested local watch windows (%s)", async type => {
  const f = await localWatch(type);
  const viewer = new f.rust.ByteDelivery(f.viewerId);
  try {
    viewer.update("[]", JSON.stringify([{ ...f.plan, upstream: f.plan.source.sessionId, downstream: [], receiving: true }]),
      JSON.stringify([[f.plan.source.sessionId, ["room"]]]));
    for (const offset of [0, 65536, 65539]) {
      const [pull] = viewer.read(JSON.stringify({ kind: "watch", ...f.key }), crypto.randomUUID(), BigInt(offset), 65536);
      f.provider.control(f.viewerId, wire(f.rust, pull.control));
      await vi.waitFor(() => expect(f.pending).toHaveLength(1));
      await f.pending.shift()!.finish();
      const replies = f.frames.splice(0).flatMap(frame => viewer.chunk(f.plan.source.sessionId, frame));
      const bytes = f.content.slice(offset, offset + 65536);
      expect(replies.find(e => e.type === "received")?.result).toEqual({
        bytes, mediaType: type, totalSize: f.file.size, eof: offset + bytes.length === f.file.size,
      });
    }
    expect(f.whole).not.toHaveBeenCalled();
    expect(f.slices.mock.calls).toEqual([[0, 65536], [65536, 65539], [65539, 65539]]);
  } finally { viewer.free(); f.close(); }
});

test("local watch rejects other resources, unsafe offsets and playlist requests before slicing", async () => {
  const f = await localWatch();
  try {
    f.pull(0, 1, crypto.randomUUID());
    f.pull(Number.MAX_SAFE_INTEGER + 1, 1);
    f.pull(f.file.size + 1, 1);
    f.pull(0, null);
    await vi.waitFor(() => expect(f.failures).toHaveLength(4));
    expect(f.failures).toContain("source_failed");
    expect(f.slices).not.toHaveBeenCalled();
    expect(f.frames).toEqual([]);
  } finally { f.close(); }
});

test.each(["cancel", "reset", "withdraw", "provider", "resource", "revoke", "replace", "owner", "short"] as const)(
  "no local watch data escapes after %s", async change => {
    const f = await localWatch();
    try {
      const id = f.pull(7, 10);
      await vi.waitFor(() => expect(f.pending).toHaveLength(1));
      const [read] = f.pending;
      if (change === "cancel") f.cancel(id);
      if (change === "reset") f.provider.reset();
      if (change === "withdraw") f.update([]);
      if (change === "provider") f.update([{ ...f.plan, source: { ...f.plan.source, sessionId: crypto.randomUUID() } }]);
      if (change === "resource") f.update([{ ...f.plan, source: { ...f.plan.source, resourceId: crypto.randomUUID() } }]);
      if (change === "revoke") f.provider.update(f.plan.source.sessionId, [f.plan], [{ peerId: f.viewerId, rooms: [] }]);
      if (change === "replace") f.hold(new File([f.content], f.file.name, { type: f.file.type }));
      if (change === "owner") f.hold();
      if (["cancel", "reset", "withdraw", "provider", "resource", "revoke"].includes(change))
        await vi.waitFor(() => expect(read.abort).toHaveBeenCalledOnce());
      await read.finish(change === "short");
      expect(f.frames).toHaveLength(0);
      if (change === "replace" || change === "owner" || change === "short") expect(f.failures).toContain("source_failed");
    } finally { f.close(); }
  });

test("cancelling one local window leaves its sibling intact", async () => {
  const f = await localWatch();
  try {
    const id = f.pull(4, 20);
    f.pull(24, 20);
    await vi.waitFor(() => expect(f.pending).toHaveLength(2));
    f.cancel(id);
    await vi.waitFor(() => expect(f.pending[0].abort).toHaveBeenCalledOnce());
    expect(f.pending[1].abort).not.toHaveBeenCalled();
    await f.pending[1].finish();
    expect(f.frames.length).toBeGreaterThan(0);
  } finally { f.close(); }
});

test.each(["", "text/html", "video/ogg"])("an unaccepted watch MIME type %s cannot supply a range", async type => {
  const f = await localWatch(type);
  try {
    f.pull(0, 1);
    await vi.waitFor(() => expect(f.failures).toEqual(["source_failed"]));
    expect(f.slices).not.toHaveBeenCalled();
  } finally { f.close(); }
});
