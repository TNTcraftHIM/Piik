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

function offlineRoom(can: string[] = ["read", "manage"]): ChannelRoom {
  return { id: "room", name: "Own room", creatorId: "self", icon: "couch", access: "public", hasPassword: false,
    can, available: false, fileActivity: [], participantSessionIds: [], lastMessageSeq: 0,
    hidden: false, voiceBitrate: 64000, relayCapacity: 2, relayOverride: null, reading: false, capabilities: { attachments: true } };
}

test("room settings give the reason a room could not open here in place of offline", () => {
  setCopy({ lang: "en" });
  const room = offlineRoom(["manage", "remove"]);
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
  const room = offlineRoom(["read", "manage", "remove"]);
  const channel = { connection: "connected", sessionId: "page", self: { id: "self", name: "Me" }, pending: new Set(), profiles: new Map(), messagesByRoom: {},
    roomOpenFailures: new Map(), roomBackupAvailable: async () => false, profileNames: async () => [],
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

test("one notice covers the current writer's restore failure until dismissal, keeping other rooms independent", async () => {
  setCopy({ lang: "en" });
  const { root, container } = mountReactDOM();
  const render = async (creatorId: string, dismissed = false) => {
    const room = { ...offlineRoom(["read"]), creatorId };
    const channel = { connection: "connected", pending: new Set(), self: { id: "self" }, roomOpenFailures: new Map(),
      state: { channel: { id: "site", hostingMode: "lightweight", can: [], rooms: [room] } },
      hostingRestoreFailure: "storage_failed" } as unknown as ChannelController;
    const dismissals = { dismissedRestoreFailure: dismissed ? "storage_failed" : null } as never;
    await act(async () => root.render(createElement(RoomStatusNotices, { channel, room, connected: true, dismissals })));
    return container.textContent;
  };
  try {
    const restore = t("en", "room.hosting.restoreFailed"), mine = t("en", "room.offline.owner");
    const current = await render("self");
    expect(current).toContain(restore);
    expect(current).not.toContain(mine);
    expect(await render("self", true)).toContain(mine);
    const other = await render("another");
    expect(other).toContain(restore);
    expect(other).toContain(t("en", "room.offline.wait"));
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("retrying a hosted room scan keeps the same focusable action through a second failure", async () => {
  setCopy({ lang: "en" });
  const { root, container, dispatch } = mountReactDOM();
  const restoreHostedRooms = vi.fn();
  const room = offlineRoom();
  const render = (pending: string[], failure: string | undefined) => act(async () => {
    const channel = { connection: "connected", pending: new Set(pending), roomOpenFailures: new Map(),
      hostingRestoreFailure: failure, restoreHostedRooms } as unknown as ChannelController;
    root.render(createElement(RoomStatusNotices, { channel, room, connected: true, dismissals: {} as never }));
  });
  const retry = () => Array.from(container.getElementsByTagName("button")).find(b => b.getAttribute("aria-label") === t("en", "common.retry"));
  try {
    await render([], "storage_failed");
    const button = retry()!;
    await act(() => dispatch("click", button));
    for (const pending of [["restore-rooms", "reopen:room"], ["restore-rooms"]]) {
      await render(pending, "storage_failed");
      expect(retry() === button).toBe(true);
      expect(button.hasAttribute("disabled")).toBe(false);
      expect(button.getAttribute("aria-busy")).toBe("true");
      expect(button.getAttribute("aria-disabled")).toBe("true");
      await act(() => dispatch("click", button));
    }
    expect(restoreHostedRooms).toHaveBeenCalledOnce();
    await render([], "storage_failed");
    expect(retry() === button).toBe(true);
    await act(() => dispatch("click", button));
    expect(restoreHostedRooms).toHaveBeenCalledTimes(2);
    await render([], undefined);
    expect(retry()).toBeUndefined();
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

test("an App opening failure keeps the local browser copy available in room settings", async () => {
  setCopy({ lang: "en" });
  vi.stubGlobal("indexedDB", {});
  const hosting = await import("../src/client/channel/browser-hosting");
  vi.spyOn(hosting, "browserRoomStorage").mockResolvedValue({
    hasRoom: async id => id === "room", storedRoomIds: vi.fn(), open: vi.fn(), openExisting: vi.fn(),
  });
  const room = offlineRoom();
  const reopenRoom = vi.fn().mockResolvedValue(undefined);
  const channel = { connection: "connected", sessionId: "page", self: { id: "self" }, pending: new Set(), profiles: new Map(),
    roomOpenFailures: new Map(), appConnected: true, reopenRoom, messagesByRoom: {}, roomBackupAvailable: async () => false,
    nativeRoomOpenFailure: async () => ({ holder: "app", reason: "in_use" }),
    state: { channel: { id: "site", hostingMode: "lightweight", can: [], rooms: [room] }, users: [] } } as unknown as ChannelController;
  const { root, container, dispatch } = mountReactDOM();
  try {
    await act(async () => root.render(createElement(ChannelRoomSettingsDialog, {
      channel, room, onClose() {}, onDelete: async () => {},
    })));
    expect(container.textContent).toContain(t("en", "room.unopened.inUse"));
    expect(container.textContent).toContain(t("en", "room.unopened.closeOtherApp"));
    const reopen = Array.from(container.getElementsByTagName("button")).find(b => b.getAttribute("aria-label") === t("en", "room.offline.reopen"));
    expect(reopen).toBeDefined();
    await act(() => dispatch("click", reopen));
    expect(reopenRoom).toHaveBeenCalledWith(room.id);
  } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});
