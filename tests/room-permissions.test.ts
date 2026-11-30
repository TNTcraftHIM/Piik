import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { ChannelRoomSettingsDialog } from "../src/client/channel/components/ChannelRoomControls";
import { ChannelRoomListItem } from "../src/client/channel/components/ChannelRoomListItem";
import { ChannelRoomEntry } from "../src/client/channel/components/ChannelRoomEntry";
import { can, roomSchema, type ChannelRoom } from "../src/client/channel/protocol";
import type { ChannelController } from "../src/client/channel/types";
import { setCopy, t } from "../src/client/ui/copy";

vi.mock("../src/client/channel/components/ChannelSettingsDialog", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/client/channel/components/ChannelSettingsDialog")>();
  return { ...actual, ChannelSettingsDialog: ({ children }: { children: ReactNode }) => createElement("div", null, children) };
});

/** Another member's hidden room, as the site shows it to someone it lets remove the room and nothing else. */
const unread = { id: "den", name: "Den", creatorId: "friend", icon: "couch", access: "private", hasPassword: false,
  authorized: false, canManage: false, can: ["remove"], available: false, fileActivity: [], participantSessionIds: [], lastMessageSeq: 0,
  hidden: true, voiceBitrate: 64000, relayCapacity: 2, relayOverride: null, reading: false, capabilities: { attachments: true } } as ChannelRoom;

function controller(room: ChannelRoom, hostingMode: "lightweight" | "hosted") {
  return { connection: "connected", pending: new Set(), readByRoom: {}, ownedScreens: new Set(), profiles: new Map(), messagesByRoom: {}, roomOpenFailures: new Map(),
    state: { channel: { rooms: [room], hostingMode, can: ["create_room", "manage_site"] }, users: [], sessions: [], publications: [], voice: [],
      watchActivities: [], subscriptions: [], watchSubscriptions: [] } } as unknown as ChannelController;
}

test("a name the page does not know matches no control, and a row without names permits nothing", () => {
  const { can: _can, ...bare } = unread;
  expect(roomSchema.parse(bare).can).toEqual([]);
  const future = roomSchema.parse({ ...unread, can: ["pin_message", "remove"] });
  expect(future.can).toEqual(["pin_message", "remove"]);
  expect(can(future, "remove")).toBe(true);
  expect(can(future, "manage")).toBe(false);
  expect(can(undefined, "read")).toBe(false);
  expect(roomSchema.safeParse({ ...unread, can: ["not a key"] }).success).toBe(false);
});

test("a room one may remove and not read keeps its settings entry and does not claim to be offline", () => {
  setCopy({ lang: "en" });
  const channel = controller(unread, "lightweight");
  const row = renderToStaticMarkup(createElement(ChannelRoomListItem, { channel, room: unread, selected: false, settingsOpen: false, onSelect() {}, onManage() {} }));
  expect(row).toContain(t("en", "room.item.settings", { name: "Den" }));
  expect(row).not.toContain("data-offline");
  expect(row).not.toContain(t("en", "room.item.offline"));
  const entry = renderToStaticMarkup(createElement(ChannelRoomEntry, { channel, room: unread }));
  expect(entry).toContain(t("en", "room.entry.invitationNote"));
  expect(entry).not.toContain(t("en", "room.offline.access"));
  const stranger = renderToStaticMarkup(createElement(ChannelRoomListItem, { channel, room: { ...unread, can: [] }, selected: false, settingsOpen: false, onSelect() {}, onManage() {} }));
  expect(stranger).not.toContain(t("en", "room.item.settings", { name: "Den" }));
});

test("the room's own settings hold the removal for whoever may ask for it, with the outcome the site will give", () => {
  setCopy({ lang: "en" });
  const settings = (room: ChannelRoom, hostingMode: "lightweight" | "hosted") => renderToStaticMarkup(createElement(ChannelRoomSettingsDialog, {
    channel: controller(room, hostingMode), room, onClose() {}, onDelete: async () => {},
  }));
  // A room on its maker's device: anyone else only takes it out of this site.
  const removal = settings(unread, "lightweight");
  expect(removal).toContain(t("en", "room.settings.notInRoom"));
  expect(removal).toContain(t("en", "room.action.remove"));
  expect(removal).not.toContain(t("en", "room.action.delete"));
  expect(removal).not.toContain(t("en", "room.offline.empty"));
  expect(removal).not.toContain("<form");
  // The site deletes what it holds.
  expect(settings(unread, "hosted")).toContain(t("en", "room.action.delete"));
  // Its maker, on the device that holds it, deletes it there and keeps the whole form.
  const own = { ...unread, creatorId: "self", authorized: true, canManage: true, available: true, can: ["read", "manage", "moderate", "remove"] } as ChannelRoom;
  const managed = settings(own, "lightweight");
  expect(managed).toContain(t("en", "room.action.delete"));
  expect(managed).toContain("<form");
  expect(managed).not.toContain(t("en", "room.settings.notInRoom"));
  // Without the name there is no removal, whatever else the viewer may do.
  expect(settings({ ...own, can: ["read", "manage", "moderate"] } as ChannelRoom, "lightweight")).not.toContain(t("en", "room.action.delete"));
});
