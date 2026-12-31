import { setImmediate as tick } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import "./fixtures/wasm-runtime";
import * as rust from "../crates/browser/pkg/piik_browser.js";
import * as hosting from "../src/client/channel/hosting";
import { emittedFrames, framesOf } from "./fixtures/delivery-frames";
import { ByteDelivery } from "../src/client/channel/byte-delivery";
import type { ChannelFilePlan } from "../src/client/channel/protocol";
afterEach(() => vi.restoreAllMocks());

function setup(count = 1) {
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({ ...rust, initializeRuntime: async () => {} } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  const [source, viewer, other, attachmentId] = Array.from({ length: 4 }, () => crypto.randomUUID());
  const chunk = rust.range_bytes(), bytes = new Uint8Array(count * chunk).fill(17);
  const hash = new rust.AttachmentHash(); hash.update(bytes);
  const key = { roomId: "room", messageSeq: 1, attachmentId };
  const attachment = { id: attachmentId, name: "test.bin", size: bytes.length, mediaType: "application/octet-stream", sha256: hash.finish() };
  const plan: ChannelFilePlan = { ...key, authorId: source, sourceId: source, attachment, receiving: true, upstream: source, downstream: [] };
  const peers = (ids: string[]) => ids.map(peerId => ({ peerId, rooms: [key.roomId] }));
  return { source, viewer, other, bytes, chunk, key, plan, peers };
}

test("a write acknowledged just before suspension cannot pull from the withdrawn writer", async () => {
  const { source, viewer, bytes, chunk, key, plan, peers } = setup(20);
  const holder = new rust.ByteDelivery(source), pull: number[] = [], writes: number[] = [];
  holder.update(JSON.stringify([{ ...plan, receiving: false, upstream: null, downstream: [viewer] }]), "[]", JSON.stringify([[viewer, ["room"]]]));
  const reader: ByteDelivery = new ByteDelivery({ drop() {}, async send(_, kind, data) {
    if (kind !== "control") return;
    for (const read of holder.control(viewer, data as string)) if (read.type === "read") {
      pull.push(read.offset);
      if (read.offset === 0) for (const reply of holder.read_result(read.requestId, bytes.slice(0, chunk)))
        for (const frame of emittedFrames(reply)) reader.chunk(source, frame);
    }
  } }, { read: vi.fn(), write: (_, offset) => writes.push(offset), complete: vi.fn(), failed: vi.fn() });
  try {
    reader.update(viewer, [], peers([source])); reader.setFiles([plan]);
    await reader.startDownload(key); await tick();
    expect(writes).toEqual([0]);
    const count = pull.length;
    expect(count).toBeGreaterThan(0);
    const ack = reader.written(key, 0, chunk, () => true);
    reader.update(viewer, [], []); reader.suspendDownload(key); reader.setFiles([]);
    await ack; await tick();
    expect.soft(pull).toHaveLength(count);
    reader.update(viewer, [], peers([source])); reader.setFiles([plan]);
    let current = true;
    const restart = reader.startDownload(key, () => current);
    current = false; reader.cancelDownload(key);
    await restart; await tick();
    expect(pull).toHaveLength(count);
  } finally { reader.reset(); holder.free(); }
});

test.each(["keep sibling", "withdraw both"])("a shared read already resolved before the projection changes (%s)", async mode => {
  const { source, viewer, other, bytes, key, plan, peers } = setup();
  const a = new rust.ByteDelivery(viewer), b = new rust.ByteDelivery(other);
  const deliveries: string[] = [], dropped: string[] = [];
  let finish!: (bytes: Uint8Array) => void;
  const read = vi.fn(() => new Promise<Uint8Array>(resolve => { finish = resolve; }));
  const holder = new ByteDelivery({ drop: peer => { dropped.push(peer); }, async send(peer, kind, frames) {
    if (kind === "chunk") {
      deliveries.push(peer);
      for (const f of framesOf(frames as rust.OutgoingFrames)) (peer === viewer ? a : b).chunk(source, f);
    }
  } }, { read, write: vi.fn(), complete: vi.fn(), failed: vi.fn() });
  const project = (ids: string[]) => {
    holder.update(source, [], peers(ids));
    holder.setFiles(ids.length ? [{ ...plan, upstream: null, downstream: ids, receiving: false }] : []);
  };
  try {
    project([viewer, other]);
    for (const [id, receiver] of [[viewer, a], [other, b]] as const) {
      receiver.update(JSON.stringify([plan]), "[]", JSON.stringify([[source, ["room"]]]));
      for (const effect of receiver.start_download(JSON.stringify(key)))
        holder.control(id, new TextDecoder().decode(rust.encode_control(JSON.stringify(effect.control))));
    }
    await tick(); expect(read).toHaveBeenCalledOnce();
    const [cancel] = a.update("[]", "[]", JSON.stringify([[source, [key.roomId]]]), JSON.stringify([[key, true]]));
    expect(cancel.control.body.type).toBe("cancel");
    finish(bytes);
    holder.control(viewer, new TextDecoder().decode(rust.encode_control(JSON.stringify(cancel.control))));
    project(mode === "keep sibling" ? [other] : []);
    await tick();
    expect(dropped).toContain(viewer);
    expect(deliveries).toEqual(mode === "keep sibling" ? [other] : []);
  } finally { holder.reset(); a.free(); b.free(); }
});

test("cancelling a pending download in the turn of its first receiving plan does not pull", async () => {
  const { source, viewer, key, plan, peers } = setup();
  const send = vi.fn(async () => {});
  const reader = new ByteDelivery({ drop() {}, send }, { read: vi.fn(), write: vi.fn(), complete: vi.fn(), failed: vi.fn() });
  try {
    reader.update(viewer, [], peers([source]));
    await reader.startDownload(key);
    reader.setFiles([plan]);
    reader.cancelDownload(key);
    await tick();
    expect(send).not.toHaveBeenCalled();
  } finally { reader.reset(); }
});
