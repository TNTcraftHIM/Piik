import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { ChannelAttachments, type FileDelivery } from "../src/client/channel/attachments";
import { RoomRecovery } from "../src/client/channel/room-recovery";
import type { ChannelView } from "../src/client/channel/types";
import { RECOVERY_MS } from "../src/shared/core-limits";
import { FileStore } from "../src/client/channel/file-store";
import type { ChannelAttachment, ChannelCommand, ChannelFilePlan, ChannelRoom } from "../src/client/channel/protocol";
import { stubTransferStorage } from "./fixtures/transfer-storage";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const attachment: ChannelAttachment = { id: "file", name: "download", mediaType: "application/octet-stream", size: 8, sha256: "1".repeat(64) };
const key = { roomId: "room", messageSeq: 3, attachmentId: attachment.id };
const plan: ChannelFilePlan = { ...key, attachment, authorId: "author", receiving: true, sourceId: "source", upstream: "source", downstream: [] };
const first = { id: key.roomId, available: true, creatorId: "owner", historyLineage: "copy", reading: true,
  can: ["read"], participantSessionIds: [] as string[], delivery: { bindingId: "one", hostSessionId: "writer" } } as ChannelRoom;
const current = { ...first, delivery: { bindingId: "two", hostSessionId: "writer2" } };
const recovering = new Set([key.roomId]);
const waiting = new Set([key.roomId]);

/** Start a download with four bytes already written under the first binding. */
async function setup(userId = "reader") {
  const events: string[] = [], starts: (() => boolean)[] = [], writes: (() => boolean)[] = [];
  const delivery: FileDelivery = {
    setFiles: plans => { events.push(plans.length ? "set" : "empty"); },
    suspendDownload: () => { events.push("suspend"); },
    startDownload: async (_, valid) => { events.push("start"); if (valid) starts.push(valid); },
    cancelDownload: () => { events.push("cancel"); },
    written: (_, _offset, _length, valid) => { if (valid) writes.push(valid); },
  };
  const write = vi.fn(async () => {});
  vi.spyOn(FileStore.prototype, "list").mockResolvedValue([]);
  stubTransferStorage({ getFileHandle: async () => ({ createWritable: async () => ({ write, abort: async () => {} }) }),
    removeEntry: async () => {} });
  const command = vi.fn(async (command: ChannelCommand) => {
    if (command.type === "file_receive") events.push(command.enabled ? "on" : "off");
  });
  const files = new ChannelAttachments(command, delivery);
  const controller = new AbortController();
  onTestFinished(() => { controller.abort(); files.reset(); });
  const update = (room: ChannelRoom | null, plans: ChannelFilePlan[] = [], recovery?: Parameters<ChannelAttachments["update"]>[4]) =>
    files.update("client", { domainId: "domain", userId }, plans, room ? [room] : [], recovery);
  const suspend = () => update({ ...first, available: false, historyLineage: undefined, delivery: undefined, can: [] },
    [], { changes: recovering, waiting });
  update(first);
  const result = files.content(key, attachment, controller.signal).catch(error => error.message);
  await vi.waitFor(() => expect(events).toContain("on"));
  update(first, [plan]);
  files.write(key, 0, Uint8Array.of(1, 2, 3, 4));
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  starts.length = 0;
  events.length = 0;
  return { files, update, suspend, result, events, starts, controller, command, writes, write };
}

test.each(["late", "cancel", "revoked", "refused", "expired"] as const)(
  "an unobserved download waits for the writer only until its plan arrives (%s)", async outcome => {
    const { files, update, suspend, command, controller, result, starts } = await setup();
    const away = { ...current, reading: false };
    const receive = vi.fn(async () => {
      if (outcome === "refused") throw new Error("attachment_unavailable");
    });
    command.mockImplementation(async event => {
      if (event.type === "file_receive" && event.enabled) await receive();
    });
    suspend();
    update(away);
    expect(files.advanceRecovery(0, new Map([[key.roomId, RECOVERY_MS]]))).toBe(RECOVERY_MS);
    await new Promise(resolve => setImmediate(resolve));
    expect(receive).toHaveBeenCalledOnce();
    if (outcome === "refused") expect(await result).toBe("attachment_unavailable");
    if (outcome !== "expired") update(away, [{ ...plan, sourceId: null, upstream: null }]);
    if (outcome === "cancel") controller.abort();
    if (outcome === "revoked") update({ ...away, can: [] });
    expect(files.advanceRecovery(RECOVERY_MS)).toBe(Infinity);
    if (outcome === "expired") expect(await result).toBe("file_transfer_interrupted");
    if (outcome === "late") expect(files.progress(key)).toMatchObject({ state: "waiting-source", received: 4 });
    update(away, [plan]);
    await new Promise(resolve => setImmediate(resolve));
    expect(receive).toHaveBeenCalledOnce();
    expect(command.mock.calls.some(([event]) => event.type === "observe_files")).toBe(false);
    expect(files.progress(key)?.received).toBe(outcome === "late" ? 4 : undefined);
    expect(starts.filter(valid => valid())).toHaveLength(outcome === "late" ? 1 : 0);
  });

test("a brief disconnect keeps the same receiving plan and offset", async () => {
  const { update, files, events } = await setup();
  update({ ...first, available: false, offlineReason: "disconnected" }, [plan], { changes: recovering, waiting });
  update(first, [plan]);
  expect(events).toEqual(["set", "set"]);
  expect(files.progress(key)?.received).toBe(4);
});

test("a replacement writer gets one receive request and must confirm its plan before restart", async () => {
  const { update, suspend, files, events, starts, controller } = await setup();
  suspend();
  expect(events).toEqual(["suspend", "empty"]);
  expect(files.advanceRecovery(0, new Map([[key.roomId, RECOVERY_MS]]))).toBe(RECOVERY_MS);
  expect(files.progress(key)).toMatchObject({ received: 4, state: "waiting-source" });
  files.resume();
  await Promise.resolve();
  expect(events).not.toContain("on");
  update(current);
  update(current);
  await vi.waitFor(() => expect(events.filter(event => event === "on")).toHaveLength(1));
  expect(starts).toHaveLength(0);
  update(current, [plan]);
  expect(events.slice(-2)).toEqual(["set", "start"]);
  expect(files.advanceRecovery(0)).toBe(Infinity);
  expect(starts).toHaveLength(1);
  expect(starts[0]()).toBe(true);
  controller.abort();
  expect(starts[0]()).toBe(false);
});

test.each(["cancel", "given up", "deleted", "revoked", "copy", "creator", "different file", "timeout"] as const)(
  "a suspended download cannot restart after %s", async reason => {
    const { update, suspend, files, controller, events, result } = await setup();
    suspend();
    if (reason === "cancel") controller.abort();
    else if (reason === "timeout") files.expireRoomRecovery(recovering);
    else if (reason === "deleted") update(null);
    else if (reason === "revoked") update({ ...current, can: [] });
    else if (reason === "copy") update({ ...current, historyLineage: "different" });
    else if (reason === "creator") update({ ...current, creatorId: "other" });
    else if (reason === "different file") update(current, [{ ...plan, attachment: { ...attachment, sha256: "2".repeat(64) } }]);
    else update({ ...current, available: false, delivery: undefined });
    const error = await result;
    if (reason === "different file") expect(error).toBe("attachment_unavailable");
    if (reason === "timeout") expect(error).toBe("file_transfer_interrupted");
    update(current);
    expect(events.filter(event => event === "cancel")).toHaveLength(1);
    expect(files.progress(key)).toBeNull();
    expect(files.advanceRecovery(0)).toBe(Infinity);
    expect(events).not.toContain("on");
    expect(events).not.toContain("start");
  });

test("a write can finish during suspension but cannot acknowledge a retry of the same file", async () => {
  const { files, update, suspend, controller, starts, writes, events } = await setup();
  suspend();
  expect(writes[0]()).toBe(true);
  update(current, [plan]);
  expect(starts[0]()).toBe(true);
  files.expireRoomRecovery(recovering);
  expect(events).not.toContain("cancel");
  controller.abort();
  const retry = new AbortController();
  onTestFinished(() => retry.abort());
  void files.content(key, attachment, retry.signal).catch(() => {});
  await vi.waitFor(() => expect(starts).toHaveLength(2));
  expect(starts[0]()).toBe(false);
  expect(writes[0]()).toBe(false);
  expect(starts[1]()).toBe(true);
});

test("a late receive rejection does not discard a new receiving plan", async () => {
  const { files, update, suspend, command, starts } = await setup();
  let reject!: (error: Error) => void;
  command.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
  suspend();
  update(current);
  await vi.waitFor(() => expect(reject).toBeTypeOf("function"));
  update(current, [plan]);
  reject(new Error("old"));
  await Promise.resolve();
  expect(files.progress(key)?.received).toBe(4);
  expect(starts[0]()).toBe(true);
});

test("an outstanding OPFS write acknowledges exactly once after the plan disappears", async () => {
  const { files, update, suspend, writes, write } = await setup();
  let finish!: () => void;
  write.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  files.write(key, 4, Uint8Array.of(5, 6));
  await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
  suspend();
  finish();
  await vi.waitFor(() => expect(writes).toHaveLength(2));
  expect(writes[1]()).toBe(true);
  expect(files.progress(key)).toMatchObject({ received: 6, state: "waiting-source" });
  update(current, [plan]);
  expect(writes).toHaveLength(2);
  expect(files.progress(key)?.received).toBe(6);
});

function projectRecovery({ files, update }: Awaited<ReturnType<typeof setup>>) {
  const view = { connection: "connected" } as ChannelView;
  const recovery = new RoomRecovery({
    view: () => view, snapshot: () => undefined, socket: () => null, subscribe: () => () => {},
    patch: patch => Object.assign(view, patch), downloads: () => files,
    expired: ids => { files.expireRoomRecovery(ids); return null; },
  });
  let previous: Map<string, ChannelRoom> | undefined;
  let shown: ChannelRoom[] = [];
  const show = (room: ChannelRoom | null, plans: ChannelFilePlan[] = []) => {
    const rooms = new Map(room ? [[room.id, room] as const] : []);
    const state = recovery.update(rooms, previous, "client");
    previous = rooms;
    files.expireRoomRecovery(state.retired);
    shown = recovery.project([...rooms.values()], shown);
    view.recoveringRooms = state.recoveringRooms;
    // Session forwards the writer's rows, even while the UI keeps the old readable row.
    update(room, plans, { changes: state.lost, waiting: state.recoveringRooms });
    recovery.trackDownloads(state.answered);
    return shown;
  };
  return { recovery, show };
}

test("waiting for the writer preserves reading without restoring the previous member list or controls", async () => {
  const { recovery } = projectRecovery(await setup());
  try {
    const old = { ...first, can: ["read", "manage", "moderate", "remove"], members: ["former"],
      fileAvailability: { observationId: "old", available: [true] } };
    const pending = { ...current, can: [], unanswered: true, historyLineage: undefined };
    const rows = recovery.project([pending], [old]);
    expect(rows[0].can).toEqual(["read"]);
    expect(rows[0].members).toBeUndefined();
    expect(rows[0].fileAvailability).toBeUndefined();
    const denied = { ...pending, unanswered: false };
    expect(recovery.project([denied], rows)).toEqual([denied]);
    expect(recovery.project([], rows)).toEqual([]);
  } finally { recovery.release(); }
});

test.each(["stopped", "paused", "replaced", "expired", "removed", "timeout", "revoked"] as const)(
  "room recovery decides whether a host departure preserves the download (%s)", async reason => {
    // A policy pause or copy replacement forgets ordinary readers. The creator's other session still sees the row.
    const fixture = await setup(reason === "paused" || reason === "replaced" ? first.creatorId : "reader");
    const { files, starts, events, result } = fixture;
    const { recovery, show } = projectRecovery(fixture);
    vi.useFakeTimers();
    try {
      show(first, [plan]);
      const away = { ...first, available: false, delivery: undefined, historyLineage: undefined, reading: false };
      const end = reason === "paused" || reason === "replaced" || reason === "expired";
      if (reason === "expired") show({ ...first, available: false, offlineReason: "disconnected" }, [plan]);
      show(reason === "removed" ? null : { ...away, offlineReason: end ? reason : "stopped" });
      const waiting = !end && reason !== "removed";
      expect(recovery.waiting(first.id)).toBe(waiting);
      if (waiting) {
        const shown = show({ ...away, can: [] });
        expect(shown[0]).toMatchObject({ available: false, can: ["read"] });
        expect(files.progress(key)?.received).toBe(4);
        await vi.advanceTimersByTimeAsync(reason === "timeout" ? RECOVERY_MS : RECOVERY_MS - 1);
        if (reason === "revoked") show({ ...current, can: [], historyLineage: undefined });
      }
      expect(events).not.toContain("on");
      show({ ...current, reading: false });
      await vi.advanceTimersByTimeAsync(0);
      if (reason === "stopped") {
        expect(events.filter(e => e === "on")).toHaveLength(1);
        show({ ...current, reading: false }, [plan]);
        await vi.advanceTimersByTimeAsync(RECOVERY_MS);
        expect(files.progress(key)?.received).toBe(4);
        expect(starts.filter(valid => valid())).toHaveLength(1);
      } else {
        expect(await result).toMatch(/room_unavailable|file_transfer_interrupted/);
        expect(files.progress(key)).toBeNull();
        expect(events).not.toContain("on");
        expect(starts).toHaveLength(0);
      }
    } finally { recovery.release(); vi.useRealTimers(); }
  });

test("a later file in the same room keeps its own recovery deadline", async () => {
  const fixture = await setup();
  const { files, controller, writes } = fixture;
  const { recovery, show } = projectRecovery(fixture);
  const other = { ...attachment, id: "second" };
  const otherKey = { ...key, attachmentId: other.id };
  const second = { ...plan, attachment: other };
  const startSecond = () => files.content(otherKey, other, controller.signal).catch(() => {});
  vi.useFakeTimers();
  try {
    show(first, [plan]);
    show(current, []);
    // B starts on the returned writer while A still waits for its sender.
    void startSecond();
    await vi.advanceTimersByTimeAsync(0);
    show(current, [second]);
    files.write(otherKey, 0, Uint8Array.of(1, 2));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(writes).toHaveLength(2);
    const third = { ...current, delivery: { hostSessionId: "writer3", bindingId: "three" } };
    show(third, []);
    await vi.advanceTimersByTimeAsync(0);
    show(third, [plan]);
    vi.advanceTimersByTime(RECOVERY_MS - 5_000);
    expect(files.progress(key)?.received).toBe(4);
    expect(files.progress(otherKey)?.received).toBe(2);
    vi.advanceTimersByTime(5_000);
    expect(files.progress(otherKey)).toBeNull();
    expect(files.progress(key)?.received).toBe(4);
  } finally { recovery.release(); vi.useRealTimers(); }
});

test("a returning directory keeps waiting rows at their previous positions without restoring their grants", () => {
  vi.useFakeTimers();
  const recovery = new RoomRecovery({
    view: () => ({} as ChannelView), snapshot: () => undefined, socket: () => null,
    subscribe: () => () => {}, patch: () => {}, expired: () => null, downloads: () => ({ advanceRecovery: () => Infinity }),
  });
  try {
    const shown = ["a", "b", "c", "d", "e", "f"].map(id => ({ ...first, id, name: id }));
    const listed = [{ ...first, id: "x" }, { ...first, id: "d", can: [], available: false },
      { ...first, id: "a", can: [], available: true }];
    const byId = new Map(listed.map(room => [room.id, room]));
    recovery.update(byId, undefined, "viewer", shown);
    const expected = recovery.project(listed, shown);
    expect(expected.map(room => room.id)).toEqual(["x", "b", "c", "d", "e", "f", "a"]);
    expect(expected.at(-1)).toBe(listed[2]);
    for (const row of expected.slice(1, -1)) {
      expect(row).toMatchObject({ available: false, reading: false, can: ["read"] });
      expect(row.delivery).toBeUndefined();
      expect(row.historyLineage).toBeUndefined();
    }
    expect(recovery.project(listed, expected)).toEqual(expected);
    expect(byId.get("d")?.can).toEqual([]);
  } finally { recovery.release(); vi.useRealTimers(); }
});
