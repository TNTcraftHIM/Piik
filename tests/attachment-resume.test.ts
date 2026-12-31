import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import "./fixtures/wasm-runtime";
import * as rust from "../crates/browser/pkg/piik_browser.js";
import { emittedFrames } from "./fixtures/delivery-frames";
import { stubTransferStorage } from "./fixtures/transfer-storage";
import { RECOVERY_MS } from "../src/shared/core-limits";
import { ChannelAttachments } from "../src/client/channel/attachments";
import { ByteDelivery } from "../src/client/channel/byte-delivery";
import { FileStore } from "../src/client/channel/file-store";
import * as hosting from "../src/client/channel/hosting";
import type { ChannelFilePlan, ChannelRoom } from "../src/client/channel/protocol";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

test.each(["short", "rebind", "short after rebind", "new-binding", "other-copy", "expiry", "cancel", "revoke", "given up", "changed"] as const)(
  "a third-party writer changes after four written ranges (%s)", async mode => {
    vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({ ...rust, initializeRuntime: async () => {} } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
    vi.spyOn(FileStore.prototype, "list").mockResolvedValue([]);
    vi.spyOn(FileStore.prototype, "retain").mockImplementation(async entry => ({ file: entry.file, evicted: [] }));
    const [sender, receiver, userId, creatorId, domainId, historyLineage, hostSessionId] =
      Array.from({ length: 7 }, () => crypto.randomUUID());
    const chunk = rust.range_bytes(), bytes = Uint8Array.from({ length: 8 * chunk }, (_, i) => i % 251);
    const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
      x => x.toString(16).padStart(2, "0")).join("");
    const attachment = { id: crypto.randomUUID(), name: "test.bin", size: bytes.length, mediaType: "application/octet-stream", sha256 };
    const key = { roomId: "room", messageSeq: 1, attachmentId: attachment.id };
    const room = { id: key.roomId, available: true, can: ["read"], historyLineage, creatorId,
      delivery: { hostSessionId, bindingId: crypto.randomUUID() } } as ChannelRoom;
    const plan: ChannelFilePlan = { roomId: key.roomId, messageSeq: 1, authorId: sender, sourceId: sender,
      attachment, upstream: sender, downstream: [], receiving: true };

    const writes: number[] = [], requests: boolean[] = [], held: Uint8Array[] = [];
    const removeEntry = vi.fn(async () => {});
    stubTransferStorage({ removeEntry, getFileHandle: async (name: string) => {
      const parts: Uint8Array<ArrayBuffer>[] = [];
      return { getFile: async () => new File(parts, name), createWritable: async () => ({
        write: async ({ position, data }: { position: number; data: Uint8Array<ArrayBuffer> }) => {
          expect(position).toBe(parts.length * chunk);
          parts.push(data.slice());
          writes.push(position);
        },
        close: async () => {}, abort: async () => {},
      }) };
    } });

    // Both byte engines are real. Only the data channel and temporary directory are in memory.
    const source = new rust.ByteDelivery(sender);
    source.update(JSON.stringify([{ ...plan, receiving: false, upstream: null, downstream: [receiver] }]),
      "[]", JSON.stringify([[receiver, [key.roomId]]]));
    let blocked = true, files: ChannelAttachments;
    const client = new ByteDelivery({ drop() {}, async send(_, kind, frame) {
      if (kind !== "control") throw new Error("unexpected upstream data");
      for (const read of source.control(receiver, frame as string)) {
        if (read.type !== "read") continue;
        for (const reply of source.read_result(read.requestId, bytes.slice(read.offset, read.offset + read.length))) {
          for (const part of emittedFrames(reply)) {
            if (blocked && read.offset >= 4 * chunk) held.push(part);
            else client.chunk(sender, part);
          }
        }
      }
    } }, {
      async read() { throw new Error("not a source"); },
      write: (k, offset, data) => files.write(k, offset, data),
      complete: k => files.complete(k), failed: (k, code) => files.failed(k, code),
    });
    files = new ChannelAttachments(async command => {
      if (command.type === "file_receive") requests.push(command.enabled);
    }, client);
    const project = (r: ChannelRoom, plans: ChannelFilePlan[], changed = false, waiting = false) => {
      client.update(receiver, [], plans.length ? [{ peerId: sender, rooms: [key.roomId] }] : []);
      files.update(receiver, { domainId, userId }, plans, [r], {
        changes: new Set(changed ? [key.roomId] : []), waiting: waiting ? new Set([key.roomId]) : undefined,
      });
    };
    const controller = new AbortController();
    const start = () => files.content(key, attachment, controller.signal).catch((error: Error) => error);
    const enabled = () => requests.filter(Boolean).length;
    const all = Array.from({ length: 8 }, (_, i) => i * chunk);
    try {
      project(room, []);
      const first = start();
      await vi.waitFor(() => expect(enabled()).toBe(1));
      project(room, [plan]);
      await vi.waitFor(() => expect(files.progress(key)?.received).toBe(4 * chunk));
      expect(held.length).toBeGreaterThan(0);
      expect(writes).toEqual(all.slice(0, 4));

      const restored = { ...room, historyLineage: mode === "other-copy" ? crypto.randomUUID() : historyLineage,
        delivery: { hostSessionId, bindingId: crypto.randomUUID() } };
      if (mode === "short") {
        project({ ...room, available: false, offlineReason: "disconnected" }, [plan], true, true);
        project(room, [plan]);
      } else {
        if (mode === "new-binding" || mode === "other-copy") {
          project(restored, [], true);
        } else {
          // The host's page reloads: it stops the room, then registers it again before it knows anyone's access.
          const gone = { ...room, available: false, delivery: undefined, historyLineage: undefined };
          project({ ...gone, offlineReason: "stopped" }, [], true, true);
          project({ ...gone, can: [] }, [], false, true);
          await nextTurn();
          expect(enabled()).toBe(1);
          if (mode === "cancel") controller.abort();
          if (mode === "expiry") files.expireRoomRecovery(new Set([room.id]));
          if (mode === "revoke") project({ ...restored, can: [] }, []);
          if (mode === "given up") project({ ...gone, offlineReason: "paused" }, []);
          if (mode === "changed") project(restored, [{ ...plan, attachment: { ...attachment, sha256: "0".repeat(64) } }]);
          project(restored, []);
        }
        await nextTurn();
      }
      if (mode === "short after rebind") {
        const due = files.advanceRecovery(0, new Map([[room.id, RECOVERY_MS]]));
        expect(due).toBeGreaterThan(500);
        expect(due).toBeLessThanOrEqual(RECOVERY_MS);
        project({ ...restored, available: false, offlineReason: "disconnected", historyLineage: undefined }, []);
        expect(files.advanceRecovery(500)).toBe(due);
        project(restored, []);
        await nextTurn();
      }
      for (const frame of held) client.chunk(sender, frame);
      await nextTurn();
      blocked = false;
      if (mode === "short" || mode === "rebind" || mode === "short after rebind" || mode === "new-binding") {
        expect(enabled()).toBe(mode === "short" ? 1 : 2);
        if (mode !== "short") {
          expect(files.progress(key)?.received).toBe(4 * chunk);
          expect(writes).toEqual(all.slice(0, 4));
          project(restored, [plan]);
        }
        const result = await first;
        if (result instanceof Error) throw result;
        expect(Buffer.compare(Buffer.from(await result.arrayBuffer()), bytes)).toBe(0);
        expect(writes).toEqual(all);
      } else {
        expect(await first).toBeInstanceOf(Error);
        expect(files.progress(key)).toBeNull();
        expect(enabled()).toBe(1);
        expect(writes).toEqual(all.slice(0, 4));
        await vi.waitFor(() => expect(removeEntry).toHaveBeenCalledOnce());
        if (mode === "expiry") {
          const manual = start();
          await vi.waitFor(() => expect(enabled()).toBe(2));
          project(restored, [plan]);
          const result = await manual;
          if (result instanceof Error) throw result;
          expect(Buffer.compare(Buffer.from(await result.arrayBuffer()), bytes)).toBe(0);
          expect(writes).toEqual([...all.slice(0, 4), ...all]);
        }
      }
    } finally {
      controller.abort(); files.reset(); client.reset(); source.free();
    }
  });
