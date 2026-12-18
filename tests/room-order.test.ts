import { afterEach, expect, test, vi } from "vitest";
import { mergeVisibleRoomOrder, moveRoom, moveDirectoryRoom, orderedRooms, readRoomOrder, roomOrderKey } from "../src/client/channel/room-order";
import type { ChannelRoom } from "../src/client/channel/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChannelRoomListItem } from "../src/client/channel/components/ChannelRoomListItem";
import { ChannelRoomEntry } from "../src/client/channel/components/ChannelRoomEntry";
import type { ChannelController } from "../src/client/channel/types";
import { setCopy, t } from "../src/client/ui/copy";

afterEach(() => vi.unstubAllGlobals());
test("room order is personal, keeps offline rooms, and appends newly available directory entries", () => {
  const rooms = ["a", "b", "c"].map(id => ({ id, available: id !== "b" }) as ChannelRoom);
  const key = roomOrderKey("site-a", "user-a")!;
  const saved = new Map([[key, JSON.stringify(["b", "retired", "a", "b"])]]);
  vi.stubGlobal("localStorage", { getItem: (key: string) => saved.get(key) ?? null });
  expect(orderedRooms(rooms, readRoomOrder(key)).map(room => room.id)).toEqual(["b", "a", "c"]);
  expect(readRoomOrder(roomOrderKey("site-b", "user-a"))).toEqual([]);
  expect(readRoomOrder(roomOrderKey("site-a", "user-b"))).toEqual([]);
  const renamed = rooms.map(room => ({ ...room, name: room.id === "b" ? "Renamed" : room.id }));
  expect(orderedRooms(renamed, readRoomOrder(key)).map(room => room.id)).toEqual(["b", "a", "c"]);
  const recreated = [...renamed.filter(room => room.id !== "b"), { id: "new-b", name: "Renamed", available: true } as ChannelRoom];
  expect(orderedRooms(recreated, readRoomOrder(key)).map(room => room.id)).toEqual(["a", "c", "new-b"]);
  expect(moveRoom(["b", "a", "c"], "b", "c")).toEqual(["a", "c", "b"]);
  expect(moveRoom(["a", "c", "b"], "b", "a")).toEqual(["b", "a", "c"]);
  expect(moveRoom(["a", "b"], "unknown", "b")).toEqual(["a", "b"]);
  saved.set(key, '{"a":1}'); expect(readRoomOrder(key)).toEqual([]);
});

test("a room can move across an offline room and keeps its place when the host returns", () => {
  const rooms = ["a", "b", "c"].map(id => ({ id, available: id !== "b" }) as ChannelRoom);
  const moved = moveDirectoryRoom(rooms, "c", "b");
  expect(moved).toEqual({ ids: ["a", "c", "b"], position: 2, total: 3 });
  rooms[1].available = true;
  expect(orderedRooms(rooms, moved!.ids).map(room => room.id)).toEqual(["a", "c", "b"]);
});

test("reordering a partial room directory keeps omitted rooms in their saved positions", () => {
  const saved = ["a", "offline", "b", "private"];
  const visible = ["b", "a", "new"];
  expect(mergeVisibleRoomOrder(saved, visible)).toEqual(["b", "offline", "a", "private", "new"]);
});

test("room navigation and private entry use host availability, not the creator's endpoint presence", () => {
  setCopy({ lang: "en" });
  const room = { id: "room", name: "Retained room", creatorId: "owner", icon: "couch", access: "private", hasPassword: true,
    can: [], available: true, fileActivity: [], participantSessionIds: [], lastMessageSeq: 0,
    hidden: false, voiceBitrate: 64000, relayCapacity: 2, relayOverride: null, reading: false, capabilities: { attachments: true } } as ChannelRoom;
  const channel = { connection: "connected", pending: new Set(), readByRoom: {}, ownedScreens: new Set(), profiles: new Map(),
    state: { channel: { rooms: [room] }, users: [], sessions: [
      { id: "owner-browser", userId: "owner", online: false }, { id: "owner-app", userId: "owner", online: false },
    ], publications: [], voice: [], watchActivities: [], subscriptions: [], watchSubscriptions: [] } } as unknown as ChannelController;
  const list = () => renderToStaticMarkup(createElement(ChannelRoomListItem, { channel, room, selected: true, settingsOpen: false, onOpenRoom() {}, onManage() {} }));
  const entry = () => renderToStaticMarkup(createElement(ChannelRoomEntry, { channel, room }));
  expect(list()).not.toContain('data-offline');
  expect(entry().match(/<input\b[^>]*>/)?.[0]).not.toContain('disabled');
  expect(entry()).toContain(t("en", "room.entry.passwordNote"));
  channel.state!.sessions[0].online = true; // A different endpoint's presence cannot revive an unavailable host.
  room.available = false;
  expect(list()).toContain('data-offline="true"');
  expect(list()).toContain('aria-label="Retained room"');
  expect(entry()).toContain(t("en", "room.offline.wait"));
  expect(entry().match(/<input\b[^>]*>/)?.[0]).toContain('disabled');
});

test("a room this device could not open says so instead of offline, and only while it is unavailable", () => {
  setCopy({ lang: "en" });
  const room = { id: "room", name: "Own room", creatorId: "self", icon: "couch", access: "public", hasPassword: false,
    can: ["read", "manage", "moderate", "remove"], available: false, fileActivity: [], participantSessionIds: [], lastMessageSeq: 0,
    hidden: false, voiceBitrate: 64000, relayCapacity: 2, relayOverride: null, reading: false, capabilities: { attachments: true } } as ChannelRoom;
  const channel = { connection: "connected", pending: new Set(), readByRoom: {}, ownedScreens: new Set(), profiles: new Map(),
    state: { channel: { rooms: [room] }, users: [], sessions: [], publications: [], voice: [], watchActivities: [], subscriptions: [], watchSubscriptions: [] } } as unknown as ChannelController;
  const list = (unopened: boolean) => renderToStaticMarkup(createElement(ChannelRoomListItem, { channel, room, selected: false, settingsOpen: false, unopened, onOpenRoom() {}, onManage() {} }));
  expect(list(false)).toContain(t("en", "room.item.offline"));
  expect(list(true)).toContain(t("en", "room.item.unopened"));
  expect(list(true)).not.toContain(`>${t("en", "room.item.offline")}<`);
  room.available = true;
  expect(list(true)).not.toContain(t("en", "room.item.unopened"));
});
