import { act, createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { ChannelRoomSettingsDialog } from "../src/client/channel/components/ChannelRoomControls";
import type { ChannelRoom } from "../src/client/channel/protocol";
import type { ChannelController } from "../src/client/channel/types";
import { RoomStatusNotices } from "../src/client/pages/room-workspace/RoomStatusNotices";
import { setCopy, t } from "../src/client/ui/copy";
import { mountReactDOM } from "./fixtures/react-dom";

vi.mock("../src/client/channel/components/ChannelSettingsDialog", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/client/channel/components/ChannelSettingsDialog")>();
  return { ...actual, ChannelSettingsDialog: ({ children }: { children: ReactNode }) => createElement("div", null, children) };
});

test("room settings give the reason a room could not open here in place of offline", () => {
  setCopy({ lang: "en" });
  const room = { id: "room", name: "Own room", creatorId: "self", icon: "couch", access: "public", hasPassword: false,
    can: ["manage", "remove"], available: false, fileActivity: [], participantSessionIds: [], lastMessageSeq: 0,
    hidden: false, voiceBitrate: 64000, relayCapacity: 2, relayOverride: null, reading: false, capabilities: { attachments: true } } as ChannelRoom;
  const settings = (roomOpenFailures: ChannelController["roomOpenFailures"]) => renderToStaticMarkup(createElement(ChannelRoomSettingsDialog, {
    channel: { connection: "connected", pending: new Set(), profiles: new Map(), messagesByRoom: {}, roomOpenFailures,
      state: { channel: { rooms: [room] }, users: [] } } as unknown as ChannelController, room, onClose() {}, onDelete: async () => {},
  }));
  const offline = t("en", "room.settings.offlineManager");
  expect(settings(new Map())).toContain(offline);
  expect(settings(new Map([["other", "unreadable"]]))).toContain(offline);
  const unreadable = settings(new Map([["room", "unreadable"]]));
  expect(unreadable).toContain(t("en", "room.unopened.unreadable"));
  expect(unreadable).not.toContain(offline);
  expect(settings(new Map([["room", "unsupported_version"]]))).toContain(t("en", "channel.error.unsupportedStorageVersion"));
});

test("a closed room's page and its settings give the reason its server gives", async () => {
  setCopy({ lang: "en" });
  const room = { id: "room", name: "Own room", creatorId: "self", icon: "couch", access: "public", hasPassword: false,
    can: ["read", "manage", "remove"], available: false, fileActivity: [], participantSessionIds: [], lastMessageSeq: 0,
    hidden: false, voiceBitrate: 64000, relayCapacity: 2, relayOverride: null, reading: false, capabilities: { attachments: true } } as ChannelRoom;
  const channel = { connection: "connected", sessionId: "page", self: { id: "self", name: "Me" }, pending: new Set(), profiles: new Map(), messagesByRoom: {},
    roomOpenFailures: new Map(), roomBackupAvailable: async () => false, loadProfiles: async () => [],
    nativeRoomOpenFailure: async () => ({ holder: "site", reason: "in_use" }),
    state: { channel: { id: "domain", hostingMode: "hosted", can: ["manage_site"], rooms: [room] }, users: [] } } as unknown as ChannelController;
  const { container, root } = mountReactDOM();
  try {
    for (const view of [
      createElement(RoomStatusNotices, { channel, room, connected: true, dismissals: {} as never }),
      createElement(ChannelRoomSettingsDialog, { channel, room, onClose() {}, onDelete: async () => {} }),
    ]) {
      await act(async () => { root.render(view); });
      expect(container.textContent).toContain(t("en", "room.unopened.siteServer"));
      expect(container.textContent).toContain(t("en", "room.unopened.inUse"));
      expect(container.textContent).not.toContain(t("en", "room.offline.operator"));
      expect(container.textContent).not.toContain(t("en", "room.settings.offlineHostedManager"));
    }
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
