import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { ChannelRemovableRoom } from "../src/client/channel/components/ChannelRemovableRoom";
import { ChannelRoomSettingsDialog } from "../src/client/channel/components/ChannelRoomControls";
import { ChannelRoomListItem } from "../src/client/channel/components/ChannelRoomListItem";
import { can, roomSchema, snapshotSchema, type ChannelRoom } from "../src/client/channel/protocol";
import type { ChannelController } from "../src/client/channel/types";
import { setCopy, t } from "../src/client/ui/copy";

vi.mock("../src/client/channel/components/ChannelSettingsDialog", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/client/channel/components/ChannelSettingsDialog")>();
  return { ...actual, ChannelSettingsDialog: ({ children }: { children: ReactNode }) => createElement("div", null, children) };
});

/** Another member's private room that is listed: the site lets this viewer remove it, and its writer lets them do nothing. */
const listed = { id: "den", name: "Den", creatorId: "friend", icon: "couch", access: "private", hasPassword: true,
  can: ["remove"], available: true, fileActivity: [], participantSessionIds: [], lastMessageSeq: 0,
  hidden: false, voiceBitrate: 64000, relayCapacity: 2, relayOverride: null, reading: false, capabilities: { attachments: true } } as ChannelRoom;

function controller(room: ChannelRoom, hostingMode: "lightweight" | "hosted") {
  return { connection: "connected", pending: new Set(), readByRoom: {}, ownedScreens: new Set(), profiles: new Map(), messagesByRoom: {}, roomOpenFailures: new Map(),
    state: { channel: { rooms: [room], hostingMode, can: ["create_room", "manage_site"], removableRooms: [] }, users: [], sessions: [], publications: [], voice: [],
      watchActivities: [], subscriptions: [], watchSubscriptions: [] } } as unknown as ChannelController;
}

test("a name the page does not know matches no control, and a row without names permits nothing", () => {
  const { can: _can, ...bare } = listed;
  expect(roomSchema.parse(bare).can).toEqual([]);
  const future = roomSchema.parse({ ...listed, can: ["pin_message", "remove"] });
  expect(future.can).toEqual(["pin_message", "remove"]);
  expect(can(future, "remove")).toBe(true);
  expect(can(future, "manage")).toBe(false);
  expect(can(undefined, "read")).toBe(false);
  expect(roomSchema.safeParse({ ...listed, can: ["not a key"] }).success).toBe(false);
  // The two flags the names replaced are not read.
  expect(roomSchema.parse({ ...bare, authorized: true, canManage: true })).not.toHaveProperty("authorized");
});

test("the operator's inventory passes through the page, and is empty only where the site sent none", () => {
  const inventory = snapshotSchema.shape.channel.shape.managedRoomIds;
  expect(inventory.parse(["den", "a20d8954"])).toEqual(["den", "a20d8954"]);
  expect(inventory.parse(undefined)).toEqual([]);
});

test("what the site lets a viewer remove without a row is a name where it has one, else the identifier", () => {
  setCopy({ lang: "en" });
  const site = snapshotSchema.shape.channel.shape.removableRooms;
  expect(site.parse(undefined)).toEqual([]);
  const [named, identified] = site.parse([{ id: "den", name: "Den", icon: "star", creatorId: "friend" }, { id: "a20d8954" }]);
  expect(named).toEqual({ id: "den", name: "Den", icon: "star" });
  expect(identified).toEqual({ id: "a20d8954" });
  const row = (room: typeof named, compact = false) => renderToStaticMarkup(createElement(ChannelRemovableRoom, {
    channel: controller(listed, "lightweight"), room, compact, open: false, onOpen() {}, onClose() {}, deleting: false, error: null, onDelete: async () => {},
  }));
  expect(row(named)).toContain('aria-label="Den"');
  expect(row(named)).toContain("<strong><span>Den</span>");
  const label = t("en", "channel.siteSettings.roomId", { id: "a20d8954" });
  expect(row(identified)).toContain(`<strong><span>${label}</span>`);
  // Nothing in it claims an availability the site did not give.
  expect(row(named)).not.toContain("data-offline");
  expect(row(named, true)).not.toContain("<strong>");
});

test("a listed room one may remove and not read keeps its settings entry", () => {
  setCopy({ lang: "en" });
  const channel = controller(listed, "lightweight");
  const row = (room: ChannelRoom) => renderToStaticMarkup(createElement(ChannelRoomListItem, { channel, room, selected: false, settingsOpen: false, onOpenRoom() {}, onManage() {} }));
  expect(row(listed)).toContain(t("en", "room.item.settings", { name: "Den" }));
  expect(row({ ...listed, can: [] })).not.toContain(t("en", "room.item.settings", { name: "Den" }));
});

test("leaving a private room belongs to the current reader and stays separate from removing the room", () => {
  setCopy({ lang: "en" });
  const settings = (can: string[], available = true) => {
    const room = { ...listed, can, available };
    return renderToStaticMarkup(createElement(ChannelRoomSettingsDialog, {
      channel: controller(room, "hosted"), room, onClose() {}, onDelete: async () => {}, onLeave: async () => {},
    }));
  };
  const leave = t("en", "room.action.leave");
  const remove = t("en", "room.action.delete");
  expect(settings(["read"])).not.toContain(leave);
  expect(settings(["read", "leave"], false)).not.toContain(leave);
  const reader = settings(["read", "leave"]);
  expect(reader).toContain(leave);
  expect(reader).not.toContain(remove);
  const operator = settings(["read", "leave", "moderate", "remove"]);
  expect(operator).toContain(leave);
  expect(operator.indexOf(remove)).toBeGreaterThan(operator.indexOf(leave));
});

test("the room's own settings hold the removal for whoever may ask for it, with the outcome the site will give", () => {
  setCopy({ lang: "en" });
  const settings = (room: ChannelRoom, hostingMode: "lightweight" | "hosted") => renderToStaticMarkup(createElement(ChannelRoomSettingsDialog, {
    channel: controller(room, hostingMode), room, onClose() {}, onDelete: async () => {},
  }));
  // A room on its maker's device: anyone else only takes it out of this site.
  const removal = settings(listed, "lightweight");
  expect(removal).toContain(t("en", "room.settings.notInRoom"));
  expect(removal).toContain(t("en", "room.action.remove"));
  expect(removal).not.toContain(t("en", "room.action.delete"));
  expect(removal).not.toContain("<form");
  expect(removal).not.toContain('role="tab"');
  // The site deletes what it holds.
  expect(settings(listed, "hosted")).toContain(t("en", "room.action.delete"));
  // Its maker, on the device that holds it, deletes it there and keeps the whole form.
  const own = { ...listed, creatorId: "self", can: ["read", "manage", "moderate", "remove"] } as ChannelRoom;
  const managed = settings(own, "lightweight");
  expect(managed).toContain(t("en", "room.action.delete"));
  expect(managed).toContain("<form");
  expect(managed).not.toContain(t("en", "room.settings.notInRoom"));
  // Without the name there is no removal, whatever else the viewer may do.
  expect(settings({ ...own, can: ["read", "manage", "moderate"] } as ChannelRoom, "lightweight")).not.toContain(t("en", "room.action.delete"));
});
