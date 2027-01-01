import { act, createElement, type ComponentProps } from "react";
import { expect, it, vi } from "vitest";
import type { ChannelController } from "../src/client/channel/types";
import { RoomSidebar } from "../src/client/pages/room-workspace/RoomSidebar";
import { useRoomManagement } from "../src/client/pages/room-workspace/use-room-management";
import { setCopy, t } from "../src/client/ui/copy";
import { mountReactDOM } from "./fixtures/react-dom";

function Sidebar({ channel }: { channel: ChannelController }) {
  const panel = useRoomManagement(channel, {
    session: channel.sessionId!, rooms: [], removableRooms: channel.state!.channel.removableRooms,
    room: undefined, selected: "", selectRoom() {},
  });
  type Props = ComponentProps<typeof RoomSidebar>;
  return createElement(RoomSidebar, {
    channel, rooms: [], moveRoom: vi.fn(), roomId: "", identity: channel.self!.id,
    form: {} as Props["form"], list: {} as Props["list"], creating: false, canCreateRoom: false,
    signedIn: true, connected: channel.connection === "connected", onOpenRoom() {}, onCreate() {},
    directory: panel.directory, removableRooms: panel.removableRooms, managedRoomId: panel.managedSettings?.id,
    onManage: panel.manage, onCloseSettings: panel.closeRoomSettings, removal: panel.removal, onRemove: panel.removeRoom,
  });
}

it.each(["revoked", "restored", "offline", "legacy", "hosted"] as const)(
  "the removal prompt authorizes only the displayed entry (%s)", async mode => {
    await setCopy({ lang: "en" });
    const { root, container, dispatch } = mountReactDOM();
    Object.assign(document, { body: container });
    const grant = { id: "b" }, live = { ...grant, name: "Studio" };
    const legacy = mode === "legacy", hosted = mode === "hosted";
    const loadRemovableRooms = vi.fn<ChannelController["loadRemovableRooms"]>()
      .mockResolvedValueOnce({ rooms: [{ id: "a", name: "Alpha" }], nextCursor: "a" })
      .mockResolvedValueOnce({ rooms: [grant], nextCursor: null })
      .mockResolvedValue({ rooms: [live], nextCursor: null });
    const deleteRoom = vi.fn(async () => {});
    let reject!: (error: Error) => void;
    const revokeRoomRestore = vi.fn(async () => {});
    if (mode === "restored") revokeRoomRestore.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
    const render = (count: number, connection = "connected") => act(() => root.render(createElement(Sidebar, { channel: {
      sessionId: "session", self: { id: "owner" }, connection, pending: new Set(), loadRemovableRooms, deleteRoom, revokeRoomRestore,
      state: { channel: { id: "site", ownerId: "owner", can: ["manage_site"], roomCreationPolicy: "owner_only",
        hostingMode: hosted ? "hosted" : "lightweight", removableRoomCount: legacy ? undefined : count,
        removableRooms: legacy ? [grant] : [] } },
    } as unknown as ChannelController })));
    const dialog = () => container.getElementsByTagName("dialog").item(0);
    type Scope = Pick<typeof container, "getElementsByTagName">;
    const button = (label: string, scope: Scope = container) => {
      const found = Array.from(scope.getElementsByTagName("button")).filter(b => b.getAttribute("aria-label") === label);
      expect(found, label).toHaveLength(1);
      return found[0];
    };
    const click = (label: string, scope: Scope = container) => act(async () => { dispatch("click", button(label, scope)); });
    const action = t("en", hosted ? "room.action.delete" : "room.action.remove");
    const remove = () => click(action, dialog()!);
    try {
      await render(2);
      if (!legacy) {
        await click(t("en", "room.list.notJoined") + " (2)");
        await click(t("en", "room.list.more"));
        expect(loadRemovableRooms.mock.calls[1][0]).toBe("a");
      }
      await click(t("en", "channel.siteSettings.roomId", { id: grant.id }));
      await remove();
      if (legacy || hosted) {
        const label = t("en", "channel.siteSettings.roomId", { id: grant.id });
        expect(dialog()!.textContent).toContain(t("en",
          hosted ? "room.settings.confirmHostedDelete" : "room.settings.confirmRemoveOther", { name: label }));
        await remove();
        expect(deleteRoom).toHaveBeenCalledExactlyOnceWith(grant.id, hosted);
        expect(revokeRoomRestore).not.toHaveBeenCalled();
        if (legacy) expect(loadRemovableRooms).not.toHaveBeenCalled();
        return;
      }
      expect(dialog()!.textContent).toContain(t("en", "room.settings.confirmRemoveRestoreGrant"));
      if (mode === "revoked") {
        await remove();
        expect(revokeRoomRestore).toHaveBeenCalledExactlyOnceWith(grant.id);
        expect(deleteRoom).not.toHaveBeenCalled();
        expect(dialog()).toBeNull();
        expect(container.textContent).not.toContain(t("en", "channel.siteSettings.roomId", { id: grant.id }));
        return;
      }
      if (mode === "offline") {
        await render(2, "connecting");
        expect(dialog()).toBeNull();
        await render(2);
        expect(revokeRoomRestore).not.toHaveBeenCalled();
      } else {
        await render(3);
        expect(loadRemovableRooms).toHaveBeenCalledTimes(2);
        const confirm = button(action, dialog()!);
        await act(async () => { dispatch("click", confirm); dispatch("click", confirm); });
        expect(revokeRoomRestore).toHaveBeenCalledExactlyOnceWith(grant.id);
        await act(async () => reject(new Error("room_not_in_domain")));
      }
      expect(deleteRoom).not.toHaveBeenCalled();
      expect(dialog()).toBeNull();
      // The same ID now names a live room. Removing it requires a fresh confirmation.
      expect(loadRemovableRooms).toHaveBeenCalledTimes(3);
      expect(loadRemovableRooms.mock.calls[2][0]).toBeUndefined();
      await click(live.name);
      await remove();
      expect(dialog()!.textContent).toContain(t("en", "room.settings.confirmRemoveOther", { name: live.name }));
      expect(deleteRoom).not.toHaveBeenCalled();
      await remove();
      expect(deleteRoom).toHaveBeenCalledExactlyOnceWith(live.id, false);
    } finally {
      await act(() => root.unmount());
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });
