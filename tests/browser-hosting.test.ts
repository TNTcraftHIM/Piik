import { afterEach, expect, test, vi } from "vitest";
import { BrowserRoomHost } from "../crates/browser/src/room-host";
import { BrowserHosting, type HostingSession } from "../src/client/channel/browser-hosting";
import * as hosting from "../src/client/channel/hosting";
import type { ChannelView } from "../src/client/channel/types";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

test("a visitor skips storage until there is a room to restore and still sees a real storage failure", async () => {
  const rooms = [{ id: "other", creatorId: "other" }];
  const write = vi.fn(), request = vi.fn(), restoreChanged = vi.fn();
  vi.stubGlobal("indexedDB", {});
  const load = vi.spyOn(hosting, "loadRoomHosting").mockRejectedValue(new Error("storage_failed"));
  const owner = new BrowserHosting({
    view: () => ({ state: { channel: { id: "site", hostingMode: "lightweight", rooms } }, self: { id: "self" } }) as unknown as ChannelView,
    socket: () => null, request, write, report: vi.fn(), restoreChanged, failures: vi.fn(),
  });
  try {
    await owner.restore("session", () => true);
    expect(load).not.toHaveBeenCalled();
    expect(owner.restoreFailure).toBeUndefined();
    rooms.push({ id: "own", creatorId: "self" });
    await owner.restore("session", () => true);
    expect(load).toHaveBeenCalledOnce();
    expect(owner.restoreFailure).toBe("storage_failed");
    rooms.pop();
    await owner.restore("session", () => true);
    expect(load).toHaveBeenCalledOnce();
    expect(owner.restoreFailure).toBeUndefined();
    expect(restoreChanged).toHaveBeenCalledTimes(2);
    expect(request).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  } finally { owner.release(); }
});

test("a missing session writer still withdraws its binding when the visitor owns no room", async () => {
  vi.stubGlobal("indexedDB", {});
  const storedRoomIds = vi.fn(async () => []);
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({ BrowserRoomHost: { storedRoomIds } } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  const write = vi.fn();
  const room = { id: "other", creatorId: "other", delivery: { hostSessionId: "session", bindingId: "old" } };
  const owner = new BrowserHosting({
    view: () => ({ state: { channel: { id: "site", hostingMode: "lightweight", rooms: [room] } }, self: { id: "self" } }) as unknown as ChannelView,
    socket: () => null, request: vi.fn(), write, report: vi.fn(), restoreChanged: vi.fn(), failures: vi.fn(),
  });
  try {
    await owner.restore("session", () => true);
    expect(write).toHaveBeenCalledExactlyOnceWith({ type: "host_stop", roomId: "other", bindingId: "old" });
  } finally { owner.release(); }
});

test("hosts released by an ended session finish closing before the next session opens the same room", async () => {
  const room = { id: "first", creatorId: "self" };
  const installation = crypto.randomUUID();
  const host = (closed: Promise<void>) => ({ installation, roomId: room.id, summary: () => room, close: vi.fn(() => closed) });
  let finishClose!: () => void;
  const released = host(new Promise(resolve => { finishClose = resolve; })), reopened = host(Promise.resolve());
  const openExisting = vi.fn().mockResolvedValueOnce(released).mockResolvedValueOnce(reopened);
  vi.stubGlobal("indexedDB", {});
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({ BrowserRoomHost: { storedRoomIds: async () => [room.id], openExisting } } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  const request = vi.fn(async () => {});
  const owner = new BrowserHosting({
    view: () => ({ state: { channel: { id: "channel", rooms: [room] } }, self: { id: "self" } }) as unknown as ChannelView,
    socket: () => null, request, write: () => {}, report: () => {}, restoreChanged: () => {}, failures: () => {},
  });
  await owner.restore("ended", () => true);
  expect(owner.host(room.id)).toBe(released);
  owner.release();
  expect(released.close).toHaveBeenCalledOnce();
  const restoring = owner.restore("next", () => true);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(openExisting).toHaveBeenCalledOnce();
  finishClose();
  await restoring;
  expect(openExisting).toHaveBeenCalledTimes(2);
  expect(owner.host(room.id)).toBe(reopened);
  expect(request).toHaveBeenLastCalledWith({ type: "host_register", installation: reopened.installation, room, resumeBinding: undefined });
});

test.each(["request_timeout", "disconnected", "forbidden", "released"])("an unlisted reservation survives %s until its first listing", async code => {
  const room = { id: "new", creatorId: "self" };
  const host = { roomId: room.id, installation: crypto.randomUUID(), summary: () => room,
    bind: vi.fn(async () => {}), dispatch: vi.fn(async () => ({})), close: vi.fn(async () => {}) };
  const state = { channel: { id: "site", hostingMode: "lightweight", rooms: [] } } as unknown as NonNullable<ChannelView["state"]>;
  const request = vi.fn<HostingSession["request"]>().mockRejectedValueOnce(new Error(code === "released" ? "disconnected" : code)).mockResolvedValue(undefined);
  const write = vi.fn();
  let socket = {} as WebSocket;
  const owner = new BrowserHosting({
    view: () => ({ state, self: { id: "self" }, sessionId: "session" }) as ChannelView,
    socket: () => socket, request, write, report: vi.fn(), restoreChanged: vi.fn(), failures: vi.fn(),
  });
  vi.stubGlobal("indexedDB", {});
  const openExisting = vi.fn();
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({ BrowserRoomHost: {
    storedRoomIds: async () => [room.id, "deleted"], openExisting,
  } } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  try {
    await expect(owner.register(room.id, host as never, () => {})).rejects.toThrow(code === "released" ? "disconnected" : code);
    if (code === "released" || code === "forbidden") {
      if (code === "released") owner.release();
      await owner.restore("replacement", () => true);
      expect(host.close).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledOnce();
      expect(openExisting).not.toHaveBeenCalled();
      return;
    }
    if (code === "disconnected") socket = {} as WebSocket;
    owner.update(state);
    if (code === "disconnected") await owner.restore("session", () => true);
    expect(request).toHaveBeenCalledTimes(code === "disconnected" ? 2 : 1);
    owner.bound(room.id, "binding");
    owner.input(room.id, { hostSessionId: "session", bindingId: "binding" });
    await Promise.resolve();
    expect(host.bind).toHaveBeenCalledWith("binding");
    expect(write).toHaveBeenCalledWith({ type: "host_output", roomId: room.id, output: {} });

    owner.update({ ...state, channel: { ...state.channel, rooms: [room] } } as unknown as typeof state);
    owner.update(state);
    expect(host.close).toHaveBeenCalledOnce();
    await owner.restore("session", () => true);
    expect(openExisting).not.toHaveBeenCalled();
    expect(owner.host(room.id)).toBeUndefined();
  } finally { owner.release(); }
});

test.each(["request_timeout", "unknown_outcome", "disconnected"])("restoring sibling rooms after %s", async code => {
  const writers = ["first", "second"].map(roomId => ({ roomId, installation: crypto.randomUUID(),
    summary: () => ({ id: roomId, creatorId: "self" }), bind: vi.fn(async () => {}), close: vi.fn(async () => {}) }));
  const rooms = [...writers.map(host => host.summary()), { id: "missing", delivery: { hostSessionId: "session", bindingId: "old" } }];
  vi.stubGlobal("indexedDB", {});
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({ BrowserRoomHost: {
    storedRoomIds: async () => writers.map(host => host.roomId),
    openExisting: async (_database: string, id: string) => writers.find(host => host.roomId === id),
  } } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  let current = true;
  const request = vi.fn<HostingSession["request"]>(async command => {
    if (command.type === "host_register" && command.room.id === "first") {
      current = code !== "disconnected";
      throw new Error(code);
    }
  });
  const write = vi.fn();
  const owner = new BrowserHosting({
    view: () => ({ state: { channel: { id: "site", rooms } }, self: { id: "self" } }) as unknown as ChannelView,
    socket: () => null, request, write, report: vi.fn(), restoreChanged: vi.fn(), failures: vi.fn(),
  });
  await owner.restore("session", () => current);
  if (code === "disconnected") {
    expect(request).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
    expect(owner.restoreFailure).toBeUndefined();
  } else {
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ type: "host_register", room: writers[1].summary() }));
    expect(write).toHaveBeenCalledExactlyOnceWith({ type: "host_stop", roomId: "missing", bindingId: "old" });
    expect(owner.restoreFailure).toBe(code);
    owner.bound("first", "late");
    expect(writers[0].bind).toHaveBeenCalledWith("late");
    expect(writers[0].close).not.toHaveBeenCalled();
  }
  owner.release();
});

test("a room has one host: a host registered over another closes the one it replaces", async () => {
  const room = { id: "first", creatorId: "self" };
  const host = () => ({ roomId: room.id, summary: () => room, close: vi.fn(async () => {}) });
  const first = host(), second = host();
  const owner = new BrowserHosting({
    view: () => ({}) as unknown as ChannelView, socket: () => null, request: async () => {}, write: () => {}, report: () => {}, restoreChanged: () => {}, failures: () => {},
  });
  await owner.register(room.id, first as never, () => {});
  await owner.register(room.id, second as never, () => {});
  expect(owner.host(room.id)).toBe(second);
  expect(first.close).toHaveBeenCalledOnce();
  expect(second.close).not.toHaveBeenCalled();
});

test("only an unanswered dispatch on the current connection and binding withdraws the writer", async () => {
  let socket = {} as WebSocket;
  const write = vi.fn(), report = vi.fn();
  const owner = new BrowserHosting({
    view: () => ({ sessionId: "session" }) as ChannelView, socket: () => socket, request: async () => {},
    write, report, restoreChanged: vi.fn(), failures: vi.fn(),
  });
  const roomId = "first", input = { hostSessionId: "session", bindingId: "binding" };
  const dispatch = vi.fn().mockRejectedValue(new Error("room_host_failed"));
  const host = { roomId, summary: () => ({ id: roomId }), bind: async () => {}, dispatch, close: vi.fn(async () => {}) };
  await owner.register(roomId, host as never, () => {});
  owner.bound(roomId, "old");
  owner.input(roomId, { ...input, bindingId: "old" });
  owner.bound(roomId, input.bindingId);
  await new Promise(resolve => setTimeout(resolve, 0));
  owner.input(roomId, input);
  socket = {} as WebSocket;
  owner.bound(roomId, input.bindingId);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(write).not.toHaveBeenCalled();
  expect(report).not.toHaveBeenCalled();
  expect(host.close).not.toHaveBeenCalled();

  const output = { reply: { result: { type: "error", code: "storage_failed" } } };
  dispatch.mockResolvedValueOnce(output);
  owner.input(roomId, input);
  await Promise.resolve();
  expect(write).toHaveBeenCalledExactlyOnceWith({ type: "host_output", roomId, output });
  write.mockClear();
  owner.input(roomId, input);
  await vi.waitFor(() => expect(report).toHaveBeenCalledExactlyOnceWith("room_host_failed"));
  expect(write).toHaveBeenCalledExactlyOnceWith({ type: "host_stop", roomId, bindingId: input.bindingId });
  expect(host.close).toHaveBeenCalledOnce();
  expect(owner.host(roomId)).toBeUndefined();
  owner.release();
});

test("a storage version change withdraws only its current writer and ignores late work", async () => {
  const writer = (roomId: string) => ({ roomId, summary: () => ({ id: roomId }), bind: vi.fn(async () => {}),
    onInvalidated: undefined as (() => void) | undefined, close: vi.fn(async () => {}) });
  const first = writer("first"), sibling = writer("sibling"), replacement = writer(first.roomId);
  const write = vi.fn(), report = vi.fn(), request = vi.fn(async () => {});
  const owner = new BrowserHosting({
    view: () => ({}) as ChannelView, socket: () => null, request, write, report, restoreChanged: vi.fn(), failures: vi.fn(),
  });
  for (const host of [first, sibling]) {
    await owner.register(host.roomId, host as never, () => {});
    owner.bound(host.roomId, host.roomId);
  }
  const invalidated = first.onInvalidated;
  invalidated?.();
  expect(owner.host(first.roomId)).toBeUndefined();
  expect(first.close).toHaveBeenCalledOnce();
  expect(owner.host(sibling.roomId)).toBe(sibling);
  expect(sibling.close).not.toHaveBeenCalled();
  await owner.register(first.roomId, replacement as never, () => {});
  owner.bound(first.roomId, "replacement");
  invalidated?.();
  expect(owner.host(first.roomId)).toBe(replacement);
  expect(replacement.close).not.toHaveBeenCalled();

  expect(write.mock.calls).toEqual([[{ type: "host_stop", roomId: "first", bindingId: "first" }]]);
  expect(report).toHaveBeenCalledExactlyOnceWith("room_host_offline");
  owner.release();
});

test("committed room media cleanup reports cache failure separately and skips remote bindings", async () => {
  const scope = { historyLineage: "lineage", throughSeq: 7, replies: [] };
  const host = { roomId: "owned", summary: async () => ({}), bind: vi.fn(async () => {}), clearMedia: vi.fn(async () => scope) };
  const other = { ...host, roomId: "remote", clearMedia: vi.fn() };
  const rooms = [host, other].map(({ roomId: id }) => ({ id, delivery: { bindingId: id, hostSessionId: id === "owned" ? "local" : "other" } }));
  const owner = new BrowserHosting({
    view: () => ({ sessionId: "local", state: { channel: { rooms } } }) as unknown as ChannelView,
    socket: () => null, request: async () => {}, write: () => {}, report: () => {}, restoreChanged: () => {}, failures: () => {},
  });
  for (const room of [host, other]) {
    await owner.register(room.roomId, room as never, () => {});
    owner.bound(room.roomId, room.roomId);
  }
  const notify = vi.fn(async () => {}), cache = vi.fn(async () => { throw new Error("cache_failed"); });
  expect(await owner.clearMedia(notify, cache)).toEqual({ clearedRooms: 1, failedRooms: 0, cacheFailures: 1, compactionFailures: 0 });
  expect(notify).toHaveBeenCalledWith(host, scope.replies);
  expect(cache).toHaveBeenCalledWith(host.roomId, scope.historyLineage, scope.throughSeq);
  expect(other.clearMedia).not.toHaveBeenCalled();
});

test("a close that fails does not stop hosting from being restored", async () => {
  const room = { id: "first", creatorId: "self" };
  const failing = { roomId: room.id, summary: () => room, close: vi.fn(async () => { throw new Error("close_failed"); }) };
  const reopened = { roomId: room.id, summary: () => room, close: vi.fn(async () => {}) };
  vi.stubGlobal("indexedDB", {});
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({ BrowserRoomHost: { storedRoomIds: async () => [room.id],
    openExisting: vi.fn().mockResolvedValueOnce(failing).mockResolvedValueOnce(reopened) } } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  const owner = new BrowserHosting({
    view: () => ({ state: { channel: { id: "channel", rooms: [room] } }, self: { id: "self" } }) as unknown as ChannelView,
    socket: () => null, request: async () => {}, write: () => {}, report: () => {}, restoreChanged: () => {}, failures: () => {},
  });
  await owner.restore("ended", () => true);
  owner.release();
  await owner.restore("next", () => true);
  expect(owner.host(room.id)).toBe(reopened);
});

test("reopening a superseded installation reports why this copy cannot host", async () => {
  const room = { id: "first", creatorId: "self" };
  const host = { installation: crypto.randomUUID(), roomId: room.id, summary: () => room, close: vi.fn(async () => {}) };
  vi.stubGlobal("indexedDB", {});
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({ BrowserRoomHost: { storedRoomIds: async () => [room.id],
    openExisting: async () => host } } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  const failures = vi.fn();
  const request = vi.fn().mockRejectedValue(new Error("room_installation_mismatch"));
  const owner = new BrowserHosting({
    view: () => ({ state: { channel: { id: "channel", rooms: [room] } }, self: { id: "self" } }) as unknown as ChannelView,
    socket: () => null, request, write: () => {}, report: () => {}, restoreChanged: () => {}, failures,
  });
  await owner.restore("session", () => true);

  expect(failures).toHaveBeenLastCalledWith(new Map([[room.id, "installation_mismatch"]]));
  expect(owner.host(room.id)).toBeUndefined();
  expect(host.close).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledWith({ type: "host_register", installation: host.installation, room, resumeBinding: undefined });
});

test("a refused installed writer is released so the next Welcome opens the current local installation", async () => {
  const room = { id: "first", creatorId: "self" };
  const host = () => ({ roomId: room.id, installation: crypto.randomUUID(), summary: async () => room, close: vi.fn(async () => {}) });
  const previous = host(), current = host();
  vi.stubGlobal("indexedDB", {});
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({ BrowserRoomHost: {
    storedRoomIds: async () => [room.id], openExisting: async () => current,
  } } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  const request = vi.fn<HostingSession["request"]>(async command => {
    if (command.type === "host_register" && command.installation !== current.installation) throw new Error("room_installation_mismatch");
  });
  const owner = new BrowserHosting({
    view: () => ({ state: { channel: { id: "site", rooms: [room] } }, self: { id: "self" } }) as unknown as ChannelView,
    socket: () => null, request, write: () => {}, report: () => {},
    restoreChanged: () => {}, failures: () => {},
  });

  await expect(owner.register(room.id, previous as never, () => {})).rejects.toThrow("room_installation_mismatch");
  expect(previous.close).toHaveBeenCalledOnce();
  await owner.restore("resumed", () => true);
  expect(owner.host(room.id)).toBe(current);
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenLastCalledWith({ type: "host_register", installation: current.installation, room, resumeBinding: undefined });
});

function offlineRoom() {
  const room = { id: "first", creatorId: "self", available: false };
  const rooms = [room], failures = vi.fn();
  const host = () => ({ roomId: room.id, installation: crypto.randomUUID(), summary: async () => room,
    bind: vi.fn(async () => {}), close: vi.fn(async () => {}) });
  const openExisting = vi.fn(async () => host());
  const storedRoomIds = vi.fn(async () => [room.id]);
  vi.stubGlobal("indexedDB", {});
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({ BrowserRoomHost: {
    storedRoomIds, openExisting,
  } } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  const request = vi.fn<HostingSession["request"]>().mockResolvedValue(undefined);
  const write = vi.fn(), report = vi.fn();
  let socket = {} as WebSocket;
  const owner = new BrowserHosting({
    view: () => ({ state: { channel: { id: "site", hostingMode: "lightweight", rooms } }, self: { id: "self" } }) as unknown as ChannelView,
    socket: () => socket, request, write, report, restoreChanged: vi.fn(), failures,
  });
  return { owner, room, rooms, failures, write, report, request, storedRoomIds, openExisting, host, reconnect: () => { socket = {} as WebSocket; } };
}

test("only a successful registration can trigger a sibling scan", async () => {
  const { owner, room, request, storedRoomIds, openExisting } = offlineRoom();
  try {
    storedRoomIds.mockResolvedValueOnce([]);
    expect(await owner.reopen(room.id, () => true)).toBe(false);
    openExisting.mockRejectedValueOnce(new Error("invalid_room_policy"));
    expect(await owner.reopen(room.id, () => true)).toBe(false);
    expect(await owner.reopen(room.id, () => true)).toBe(true);
    owner.bound(room.id, "waiting");
    expect(await owner.reopen(room.id, () => true)).toBe(false);
    expect(request).toHaveBeenCalledOnce();
  } finally { owner.release(); }
});

test("a failed writer download stops one restore scan without marking rooms unreadable, and entry retries it", async () => {
  const { owner, room, rooms, request, write, failures, openExisting, storedRoomIds } = offlineRoom();
  const sibling = { ...room, id: "second" };
  const visitor = { id: "other", creatorId: "other", available: true };
  rooms.push(sibling, visitor);
  storedRoomIds.mockResolvedValue([visitor.id, room.id, sibling.id]);
  openExisting.mockRejectedValueOnce(new Error("room_writer_unavailable"));
  try {
    await owner.restore("session", () => true);
    expect(owner.restoreFailure).toBe("room_writer_unavailable");
    expect(openExisting).toHaveBeenCalledExactlyOnceWith(hosting.roomDatabaseName("site", "self"), room.id);
    expect(failures).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();

    await owner.reopen(visitor.id, () => true);
    expect(openExisting).toHaveBeenCalledOnce();
    openExisting.mockRejectedValueOnce(new Error("room_writer_unavailable"));
    await expect(owner.reopen(room.id, () => true)).rejects.toThrow("room_writer_unavailable");
    expect(request).not.toHaveBeenCalled();
    await owner.reopen(room.id, () => true);
    expect(openExisting).toHaveBeenCalledTimes(3);
    expect(request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "host_register", room }));
    expect(owner.host(room.id)).toBeDefined();
    expect(failures).not.toHaveBeenCalled();
    // Its sibling is still closed, so the failure stands until a scan has opened that one too.
    expect(owner.restoreFailure).toBe("room_writer_unavailable");
    await owner.restore("session", () => true);
    expect(owner.restoreFailure).toBeUndefined();
    expect(openExisting).toHaveBeenCalledTimes(4);
    expect(owner.host(sibling.id)).toBeDefined();
  } finally { owner.release(); }
});

test.each(["resolve", "reject"])("a writer download from the previous socket cannot replace a resumed host (%s)", async outcome => {
  const { owner, room, request, write, failures, openExisting, reconnect, host } = offlineRoom();
  const late = host(), resumed = host();
  let settle!: () => void;
  openExisting.mockImplementationOnce(() => new Promise((resolve, reject) => {
    settle = () => outcome === "resolve" ? resolve(late) : reject(new Error("room_writer_unavailable"));
  })).mockResolvedValueOnce(resumed);
  let current = true;
  try {
    const restoring = owner.restore("session", () => current);
    await vi.waitFor(() => expect(openExisting).toHaveBeenCalledOnce());
    current = false;
    reconnect();
    await owner.restore("session", () => true);
    owner.bound(room.id, "new-binding");
    settle();
    await restoring;

    expect(owner.host(room.id, "new-binding")).toBe(resumed);
    expect(request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ installation: resumed.installation }));
    expect(late.close).toHaveBeenCalledTimes(outcome === "resolve" ? 1 : 0);
    expect(resumed.close).not.toHaveBeenCalled();
    expect(owner.restoreFailure).toBeUndefined();
    expect(failures).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  } finally { owner.release(); }
});


test.each(["before bind", "idle", "turn", "peer", "quota", "abort", "switch"])(
  "a room database loss withdraws only its current writer (%s)", async mode => {
    const { owner, room, host, write, report, request } = offlineRoom();
    const runtime = {
      summary: () => JSON.stringify(room), free: vi.fn(), dispatch: () => "{}", abort: (code: string) => JSON.stringify(code),
      prepare_peer: () => '{"address":{},"work":{"Err":"ignored"}}',
      finish_peer: (_: string, result: string) => JSON.stringify({ replies: [JSON.parse(result)] }),
    };
    let abort = false;
    const db = Object.assign(new EventTarget(), { close: vi.fn(), transaction: vi.fn(() => {
      const tx = { objectStore: () => ({ get: () => ({}) }), oncomplete: () => {}, onabort: () => {}, error: new DOMException("Interrupted", "AbortError") };
      queueMicrotask(() => abort ? tx.onabort() : tx.oncomplete());
      return tx;
    }) });
    const writer = Reflect.construct(BrowserRoomHost, [db, runtime, "installation", room.id]) as BrowserRoomHost;
    const lost = () => { throw new DOMException("Connection closed", "InvalidStateError"); };
    try {
      await owner.register(room.id, writer, () => {});
      if (mode === "before bind") { db.transaction.mockImplementation(lost); db.dispatchEvent(new Event("close")); }
      owner.bound(room.id, "binding");
      await writer.summary(); // Wait for the serialized bind.
      if (mode === "switch") {
        const next = host();
        await owner.register(room.id, next as never, () => {});
        db.dispatchEvent(new Event("close"));
        expect(owner.host(room.id)).toBe(next);
      } else if (mode === "quota" || mode === "abort") {
        abort = mode === "abort";
        if (mode === "quota") db.transaction.mockImplementationOnce(() => { throw new DOMException("Full", "QuotaExceededError"); });
        await expect(writer.dispatch({ bindingId: "binding" })).resolves.toBe(mode === "quota" ? "storage_failed" : "AbortError");
        expect(owner.host(room.id)).toBe(writer);
      } else {
        db.transaction.mockImplementation(lost);
        if (mode === "turn") await expect(writer.dispatch({ bindingId: "binding" })).resolves.toBe("storage_failed");
        if (mode === "peer") expect((await writer.dispatchPeer({} as never, 0)).replies).toEqual([{ Err: "storage_failed" }]);
        if (mode === "idle") db.dispatchEvent(new Event("close"));
        expect(owner.host(room.id)).toBeUndefined();
        db.dispatchEvent(new Event("close"));
        db.dispatchEvent(new Event("versionchange"));
        expect(write).toHaveBeenCalledExactlyOnceWith({ type: "host_stop", roomId: room.id, bindingId: "binding" });
        expect(report).toHaveBeenCalledExactlyOnceWith("room_host_offline");
        await vi.waitFor(() => expect(runtime.free).toHaveBeenCalledOnce());
        expect(request).toHaveBeenCalledOnce();
        return;
      }
      expect(write).not.toHaveBeenCalled();
      expect(report).not.toHaveBeenCalled();
    } finally { owner.release(); }
  });

test.each(["open", "register"])("manual entry shares automatic recovery during %s and sees its refusal", async phase => {
  const { owner, room, request, openExisting, host } = offlineRoom();
  const first = host();
  let open!: () => void, refuse!: () => void;
  openExisting.mockImplementationOnce(() => new Promise(resolve => { open = () => resolve(first); }));
  request.mockImplementationOnce(() => new Promise((_, reject) => { refuse = () => reject(new Error("room_already_hosted")); }));
  const restoring = owner.restore("session", () => true);
  await vi.waitFor(() => expect(openExisting).toHaveBeenCalledOnce());
  if (phase === "register") {
    open();
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  }
  const entering = owner.reopen(room.id, () => true);
  await new Promise(resolve => setTimeout(resolve, 0));
  if (phase === "open") open();
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  refuse();
  await expect(entering).rejects.toThrow("room_already_hosted");
  await restoring;
  expect(openExisting).toHaveBeenCalledOnce();
  expect(first.close).toHaveBeenCalledOnce();
  expect(owner.host(room.id)).toBeUndefined();
  await owner.reopen(room.id, () => true);
  expect(openExisting).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledTimes(2);
  owner.release();
});

test("a late refusal cannot retire a resumed writer or clear its new registration", async () => {
  const { owner, room, request, reconnect } = offlineRoom();
  let refuse!: () => void, finish!: () => void;
  request.mockImplementationOnce(() => new Promise((_, reject) => { refuse = () => reject(new Error("forbidden")); }))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const original = owner.restore("session", () => true);
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  owner.bound(room.id, "binding");
  reconnect();
  const resumed = owner.restore("session", () => true);
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ resumeBinding: "binding" }));
  refuse();
  await original;
  const entering = owner.reopen(room.id, () => true);
  await new Promise(resolve => setTimeout(resolve, 0));
  finish();
  await Promise.all([entering, resumed]);
  expect(request).toHaveBeenCalledTimes(2);
  expect(owner.host(room.id, "binding")).toBeDefined();
  owner.release();
});

test("a Welcome retiring a missing writer cannot also close a room registered after its storage scan", async () => {
  const { owner, room, storedRoomIds, host } = offlineRoom();
  const missing = host();
  let finish!: () => void;
  missing.close.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  await owner.register(room.id, missing as never, () => {});
  storedRoomIds.mockResolvedValueOnce([]);
  const restoring = owner.restore("session", () => true);
  await vi.waitFor(() => expect(missing.close).toHaveBeenCalledOnce());
  const created = { ...host(), roomId: "new", summary: async () => ({ ...room, id: "new" }) };
  try {
    await owner.register(created.roomId, created as never, () => {});
    owner.bound(created.roomId, "new-binding");
    finish();
    await restoring;
    expect(created.close).not.toHaveBeenCalled();
    expect(owner.host(created.roomId, "new-binding")).toBe(created);
  } finally { finish(); owner.release(); }
});

test("a slow Welcome scan does not register a room a second time after manual entry", async () => {
  const { owner, room, request, storedRoomIds } = offlineRoom();
  let finishScan!: () => void;
  storedRoomIds.mockImplementationOnce(() => new Promise(resolve => { finishScan = () => resolve([room.id]); }));
  const restoring = owner.restore("session", () => true);
  await vi.waitFor(() => expect(storedRoomIds).toHaveBeenCalledOnce());
  request.mockImplementationOnce(async () => owner.bound(room.id, "manual"));
  await owner.reopen(room.id, () => true);
  finishScan();
  await restoring;
  expect(request).toHaveBeenCalledOnce();
  expect(owner.host(room.id, "manual")).toBeDefined();
  owner.release();
});

test("another tab going online during manual entry releases the unopened copy before a later takeover", async () => {
  const { owner, room, request, openExisting, host } = offlineRoom();
  const first = host();
  first.summary = async () => { room.available = true; return room; };
  openExisting.mockResolvedValueOnce(first);
  await owner.reopen(room.id, () => true);
  expect(request).not.toHaveBeenCalled();
  expect(owner.host(room.id)).toBeUndefined();
  expect(first.close).toHaveBeenCalledOnce();
  room.available = false;
  await owner.reopen(room.id, () => true);
  expect(openExisting).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledOnce();
  owner.release();
});

test("manual entry retries a timed out registration with the late binding on the same connection", async () => {
  const { owner, room, request, openExisting } = offlineRoom();
  request.mockRejectedValueOnce(new Error("request_timeout"));
  await owner.restore("session", () => true);
  expect(owner.restoreFailure).toBe("request_timeout");
  owner.bound(room.id, "late");
  await owner.reopen(room.id, () => true);
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ resumeBinding: "late" }));
  expect(openExisting).toHaveBeenCalledOnce();
  // The session scans again after such an entry, which finds no room left to open.
  await owner.restore("session", () => true);
  expect(owner.restoreFailure).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(2);
  owner.release();
});

test("a replacement registers independently of the previous writer awaiting a reply", async () => {
  const { owner, room, request, host } = offlineRoom();
  let refuse!: () => void;
  request.mockImplementationOnce(() => new Promise((_, reject) => { refuse = () => reject(new Error("forbidden")); }));
  const restoring = owner.restore("session", () => true);
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  const replacement = host();
  await owner.register(room.id, replacement as never, () => {});
  refuse();
  await restoring;
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ installation: replacement.installation }));
  expect(owner.host(room.id)).toBe(replacement);
  expect(replacement.close).not.toHaveBeenCalled();
  owner.release();
});

test("entering a local offline room reopens only that copy after its previous tab leaves", async () => {
  const room = { id: "first", creatorId: "self", available: true };
  const sibling = { ...room, id: "second", available: false };
  let view = { state: { channel: { id: "site", hostingMode: "lightweight", rooms: [room, sibling] } }, self: { id: "self" } } as unknown as ChannelView;
  const host = () => ({ roomId: room.id, installation: crypto.randomUUID(), summary: () => room, close: vi.fn(async () => {}) });
  const previous = host(), reopened = host();
  const openExisting = vi.fn().mockResolvedValueOnce(previous).mockResolvedValueOnce(reopened);
  vi.stubGlobal("indexedDB", {});
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({ BrowserRoomHost: {
    storedRoomIds: async () => [room.id], openExisting,
  } } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  const request = vi.fn().mockRejectedValueOnce(new Error("room_already_hosted")).mockResolvedValue(undefined);
  const owner = new BrowserHosting({ view: () => view, socket: () => null, request,
    write: vi.fn(), report: vi.fn(), restoreChanged: vi.fn(), failures: vi.fn() });
  await owner.restore("second-tab", () => true);
  expect(previous.close).toHaveBeenCalledOnce();
  expect(owner.host(room.id)).toBeUndefined();
  await owner.reopen(room.id, () => true);
  expect(openExisting).toHaveBeenCalledOnce();
  view = { ...view, state: { ...view.state!, channel: { ...view.state!.channel, rooms: [{ ...room, available: false }, sibling] } } } as ChannelView;
  owner.update(view.state!);
  expect(openExisting).toHaveBeenCalledOnce();
  await owner.reopen(room.id, () => true);
  expect(owner.host(room.id)).toBe(reopened);
  expect(openExisting.mock.calls.map(([, id]) => id)).toEqual([room.id, room.id]);
  expect(request).toHaveBeenLastCalledWith({ type: "host_register", room, installation: reopened.installation, resumeBinding: undefined });
  owner.release();
});

test.each(["missing", "damaged", "other-user", "hosted"])("offline room entry preserves the storage owner when %s", async mode => {
  const room = { id: "first", creatorId: mode === "other-user" ? "another" : "self", available: false };
  const openExisting = vi.fn().mockRejectedValue(new Error(mode === "missing" ? "room_not_found" : "unsupported_storage_version"));
  vi.stubGlobal("indexedDB", {});
  const storedRoomIds = vi.fn(async () => mode === "missing" ? [] : [room.id]);
  const runtime = vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({ BrowserRoomHost: { storedRoomIds, openExisting } } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  const request = vi.fn(), failures = vi.fn();
  const owner = new BrowserHosting({
    view: () => ({ state: { channel: { id: "site", hostingMode: mode === "hosted" ? "hosted" : "lightweight", rooms: [room] } }, self: { id: "self" } }) as unknown as ChannelView,
    socket: () => null, request, write: vi.fn(), report: vi.fn(), restoreChanged: vi.fn(), failures,
  });
  await owner.reopen(room.id, () => true);
  expect(request).not.toHaveBeenCalled();
  expect(owner.host(room.id)).toBeUndefined();
  if (mode === "damaged") expect(failures).toHaveBeenLastCalledWith(new Map([[room.id, "unsupported_version"]]));
  else expect(failures).not.toHaveBeenCalled();
  expect(openExisting).toHaveBeenCalledTimes(mode === "damaged" ? 1 : 0);
  expect(runtime).toHaveBeenCalledTimes(mode === "missing" || mode === "damaged" ? 1 : 0);
});

test("restore opens and registers prioritized active rooms before idle stored rooms", async () => {
  const ids = ["idle-a", "idle-b", "active-room", "voice-room"];
  const writers = new Map(ids.map(roomId => [roomId, {
    roomId,
    installation: crypto.randomUUID(),
    summary: () => ({ id: roomId, creatorId: "self" }),
    close: vi.fn(async () => {}),
  }]));
  const opened: string[] = [];
  const registered: string[] = [];
  vi.stubGlobal("indexedDB", {});
  vi.spyOn(hosting, "loadRoomHosting").mockResolvedValue({ BrowserRoomHost: {
    storedRoomIds: async () => ids,
    openExisting: async (_database: string, id: string) => { opened.push(id); return writers.get(id); },
  } } as unknown as Awaited<ReturnType<typeof hosting.loadRoomHosting>>);
  const request = vi.fn<HostingSession["request"]>(async command => {
    if (command.type === "host_register") registered.push(command.room.id);
  });
  const owner = new BrowserHosting({
    view: () => ({
      state: { channel: { id: "site", hostingMode: "lightweight", rooms: ids.map(id => ({ id, creatorId: "self" })) } },
      self: { id: "self" },
    }) as unknown as ChannelView,
    socket: () => null, request, write: vi.fn(), report: vi.fn(), restoreChanged: vi.fn(), failures: vi.fn(),
  });
  await owner.restore("session", () => true, undefined, ["active-room", "not-stored", "voice-room", "active-room"]);
  expect(opened).toEqual(["active-room", "voice-room", "idle-a", "idle-b"]);
  expect(registered).toEqual(["active-room", "voice-room", "idle-a", "idle-b"]);
  owner.release();
});
