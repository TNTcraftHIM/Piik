import { act, createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { ChannelRoom } from "../src/client/channel/protocol";
import type { ChannelController } from "../src/client/channel/types";
import { type RoomManagement, useRoomManagement } from "../src/client/pages/room-workspace/use-room-management";
import { mountReactDOM } from "./fixtures/react-dom";

afterEach(() => { vi.unstubAllGlobals(); });

const lounge = { id: "lounge", name: "Lounge", available: true, can: ["read"] } as unknown as ChannelRoom;

function Host({ channel, session, rooms, selectRoom, report }: {
  channel: ChannelController; session: string; rooms: ChannelRoom[]; selectRoom(id: string): void; report(value: RoomManagement): void;
}) {
  report(useRoomManagement(channel, {
    session, rooms, removableRooms: [], room: rooms.find(room => room.id === lounge.id), selected: lounge.id, selectRoom,
  }));
  return null;
}

it("leaves the room on screen once its row is gone, and says while it refuses that the access ended", async () => {
  const { root } = mountReactDOM();
  const selectRoom = vi.fn();
  let management: RoomManagement | undefined;
  const render = (rooms: ChannelRoom[]) => act(() => root.render(createElement(Host, {
    channel: {
      state: { channel: { id: "site", ownerId: "owner", roomCreationPolicy: "owner_only", can: [] } },
      self: { id: "member" }, connection: "connected", pending: new Set<string>(),
    } as unknown as ChannelController,
    session: "session", rooms, selectRoom, report: value => { management = value; },
  })));
  try {
    await render([lounge]);
    await render([{ ...lounge, unanswered: true, can: [] }]);
    expect(management?.closedOutcome).toBeUndefined();
    await render([{ ...lounge, available: false, offlineReason: "disconnected", can: [] }]);
    expect(management?.closedOutcome).toBeUndefined();
    await render([{ ...lounge, can: [] }]);
    expect(management?.closedOutcome).toEqual({ target: lounge.name, code: "room_access_lost", lostRoomId: lounge.id });
    await render([lounge]);
    expect(management?.closedOutcome).toBeUndefined();
    expect(selectRoom).not.toHaveBeenCalled();
    await render([]);
    expect(selectRoom.mock.calls).toEqual([[""]]);
    expect(management?.closedOutcome).toEqual({ target: lounge.name, code: "room_unavailable", lostRoomId: lounge.id });
    await render([lounge]);
    expect(management?.closedOutcome).toBeUndefined();
  } finally {
    await act(() => root.unmount());
  }
});

it("only a restore result follows the session it replaced", async () => {
  const { root } = mountReactDOM();
  Object.assign(window, { setTimeout, clearTimeout });
  let management: RoomManagement | undefined;
  const render = (session: string, restoring = false) => act(() => root.render(createElement(Host, {
    channel: { state: null, self: null, connection: "connecting", pending: new Set(restoring ? ["domain-backup"] : []) } as unknown as ChannelController,
    session, rooms: [lounge], selectRoom: vi.fn(), report: value => { management = value; },
  })));
  try {
    await render("before");
    const report = management!.reportClosedOutcome;
    await render("before", true);
    await render("after", true);
    await act(() => report("Friends", new Error("room_unavailable")));
    expect(management?.closedOutcome).toBeUndefined();
    await act(() => report("Other", undefined, "common.saved"));
    expect(management?.closedOutcome).toBeUndefined();
    await act(() => report("Friends", undefined, "channel.backupControls.siteRestored"));
    await render("welcomed");
    expect(management?.closedOutcome).toMatchObject({ target: "Friends", success: "channel.backupControls.siteRestored" });
    await act(() => management!.dismissClosedOutcome());
    await act(() => report("Friends", undefined, "channel.backupControls.siteRestored"));
    expect(management?.closedOutcome?.target).toBe("Friends");
    await render("signed out");
    expect(management?.closedOutcome).toBeUndefined();
    await render("before");
    await act(() => report("Old site", undefined, "channel.backupControls.siteRestored"));
    expect(management?.closedOutcome).toBeUndefined();
    await act(() => report("Old room", undefined, "room.chat.historyPurged"));
    expect(management?.closedOutcome).toBeUndefined();
  } finally { await act(() => root.unmount()); }
});

it("keeps loaded rows across count changes and retires stale page requests", async () => {
  const { root } = mountReactDOM();
  type Page = Awaited<ReturnType<ChannelController["loadRemovableRooms"]>>;
  const reads: {
    after?: string; signal?: AbortSignal;
    resolve(page: Page): void; reject(error: Error): void;
  }[] = [];
  const loadRemovableRooms: ChannelController["loadRemovableRooms"] = (after, signal) =>
    new Promise<Page>((resolve, reject) => reads.push({ after, signal, resolve, reject }));
  let management!: RoomManagement;
  const render = (total: number, session = "first", connection = "connected") => act(() => {
    root.render(createElement(Host, {
      channel: {
        state: { channel: { id: "site", can: ["manage_site"], removableRoomCount: total } },
        connection, pending: new Set<string>(), loadRemovableRooms,
      } as unknown as ChannelController,
      session, rooms: [lounge], selectRoom: vi.fn(), report: value => { management = value; },
    }));
  });
  const directory = () => management.directory!;
  const a = { id: "a", name: "Alpha" }, b = { id: "b", name: "Beta" };
  const last = { rooms: [b], nextCursor: null };
  try {
    await render(0);
    expect(directory()).toMatchObject({ open: false, total: 0 });
    await render(2);
    expect(reads).toHaveLength(0);
    await act(() => directory().setOpen(true));
    await act(() => reads[0].resolve({ rooms: [a], nextCursor: a.id }));
    await render(3);
    expect(management.removableRooms).toEqual([a]);
    expect(reads).toHaveLength(1);
    await act(() => { directory().loadMore(); directory().loadMore(); });
    expect(reads).toHaveLength(2);
    expect(reads[1].after).toBe(a.id);
    await act(() => reads[1].reject(new Error("offline")));
    expect(directory().error).toBe(true);
    await act(() => directory().retry());
    expect(reads[2].after).toBe(a.id);
    await act(() => reads[2].resolve(last));
    expect(management.removableRooms).toEqual([a, b]);
    expect(directory().more).toBe(false);

    await act(() => directory().setOpen(false));
    await act(() => directory().setOpen(true));
    await render(2, "first", "connecting");
    expect(reads[3].signal?.aborted).toBe(true);
    await render(2);
    await act(() => reads[3].resolve(last));
    expect(management.removableRooms).toEqual([]);
    await render(2, "second");
    expect(reads[4].signal?.aborted).toBe(true);
    await act(() => reads[4].resolve(last));
    expect(directory().open).toBe(false);
    expect(management.removableRooms).toEqual([]);
  } finally {
    await act(() => root.unmount());
  }
});
