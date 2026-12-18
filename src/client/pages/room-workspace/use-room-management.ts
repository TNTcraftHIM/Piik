import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RemovableRoom } from "../../channel/components/ChannelRemovableRoom";
import { roomAddress } from "../../channel/navigation";
import { roomSettingsAvailable } from "../../channel/presentation";
import { can, type ChannelRoom } from "../../channel/protocol";
import { RoomCreationInterrupted, roomCreationPolicyFor } from "../../channel/room-creation";
import type { ChannelController } from "../../channel/types";
import { type ClosedFormOutcome, type ClosedFormSuccess, settingsActionFailure, useSettingsAction } from "../../ui/use-settings-action";
import type { AfterRoomCreation } from "./RoomOverview";

/** A confirmed result needs no answer; long enough to read a short sentence once (Carbon toasts commonly use 5 s). */
const SUCCESS_NOTICE_MS = 5000;

/** This person's management of the site's rooms: one room's settings, a new room, removing or leaving a room, and
    leaving the room on screen once it stops existing. A form that closes before its work ends reports the result here.
    A failure stays until it is dismissed or the session ends; a success leaves on its own once read. */
export function useRoomManagement(channel: ChannelController, { session, rooms, removableRooms, room, selected, selectRoom }: {
  session: string;
  rooms: readonly ChannelRoom[];
  removableRooms: readonly RemovableRoom[];
  /** The room on screen. */
  room: ChannelRoom | undefined;
  selected: string;
  selectRoom(id: string): void;
}) {
  const { state, self, connection, pending } = channel;
  const removal = useSettingsAction(true, session);
  const [removalRoom, setRemovalRoom] = useState<{ id: string; name: string; action: string } | null>(null);
  const [managedSettings, setManagedSettings] = useState<{ id: string; section?: "relay" } | null>(null);
  const managedRoomId = managedSettings?.id;
  const [newRoom, setNewRoom] = useState<{ after: AfterRoomCreation; interruption?: RoomCreationInterrupted } | null>(null);
  const [closedOutcome, setClosedOutcome] = useState<{ target: string; code: string | null; success?: ClosedFormSuccess; interruption?: RoomCreationInterrupted }>();
  const owner = useMemo(() => ({}), [session]);
  const feedbackOwner = useRef<object | null>(owner);
  useLayoutEffect(() => {
    feedbackOwner.current = owner;
    setClosedOutcome(undefined);
    return () => { feedbackOwner.current = null; };
  }, [owner]);
  const reportClosedOutcome: ClosedFormOutcome = (target, error, success) => {
    const code = success ? null : settingsActionFailure(error);
    if ((code || success) && feedbackOwner.current === owner) {
      setClosedOutcome({ target, code, success, interruption: error instanceof RoomCreationInterrupted ? error : undefined });
    }
  };
  useEffect(() => {
    if (!closedOutcome?.success) return;
    const timer = window.setTimeout(() => setClosedOutcome(undefined), SUCCESS_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [closedOutcome]);
  const closeRoomSettings = useCallback(() => setManagedSettings(null), []);
  const knownSelection = useRef<{ siteId: string; userId: string | undefined; roomId: string; name: string } | null>(null);
  // A new session can be welcomed before the rows of rooms this person could read. The room on screen has not stopped
  // existing while the session recovers it; once recovery ends, a missing row counts again.
  const recovering = !!channel.recoveringRooms?.has(selected);
  useEffect(() => {
    if (!state || connection !== "connected" || !room && recovering) return;
    const previous = knownSelection.current;
    knownSelection.current = room ? { siteId: state.channel.id, userId: self?.id, roomId: room.id, name: room.name } : null;
    if (!room && previous?.siteId === state.channel.id && previous.roomId === selected) {
      if (removalRoom?.id === selected && roomAddress(location.hash).invite) return;
      if (previous.userId === self?.id && removalRoom?.id !== selected)
        setClosedOutcome({ target: previous.name, code: "room_unavailable" });
      selectRoom("");
    }
  }, [state?.channel.id, self?.id, connection, room?.id, room?.name, selected, selectRoom, removalRoom?.id, recovering]);
  const managedRoom = rooms.find(value => value.id === managedRoomId && roomSettingsAvailable(value));
  const managedRemovableRoom = removableRooms.find(value => value.id === managedRoomId);
  const removeRoom = (deleting: { id: string; name: string }, deleteData: boolean | "leave") => {
    const action = deleteData === "leave" ? `revoke:${deleting.id}:${self?.id}` : `delete:${deleting.id}`;
    setRemovalRoom({ id: deleting.id, name: deleting.name, action });
    return removal.run(async signal => {
      if (deleteData === "leave") {
        if (!self) throw new Error("room_unavailable");
        return channel.revokeRoomAccess(deleting.id, self.id);
      }
      const result = await channel.deleteRoom(deleting.id, deleteData, signal);
      if (deleteData && !result.dataRemoved) throw new Error("room_data_removal_unconfirmed");
    }, () => {
      if (knownSelection.current?.roomId === deleting.id && !(deleteData === "leave" && roomAddress(location.hash).invite)) {
        knownSelection.current = null;
        selectRoom("");
      }
      setRemovalRoom(null);
      setManagedSettings(current => current?.id === deleting.id ? null : current);
    });
  };
  // The site's settings button, where focus goes when the room whose settings were open disappears.
  const siteHome = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!state || !managedRoomId || managedRoom || managedRemovableRoom) return;
    setManagedSettings(null);
    const home = siteHome.current;
    // Native dialog focus restoration cannot reach a room control that has disappeared.
    if (home && home.ownerDocument.activeElement === home.ownerDocument.body) home.focus();
  }, [state?.channel.id, managedRoomId, managedRoom?.id, managedRemovableRoom?.id]);
  return {
    siteHome,
    creationPolicy: state && self ? roomCreationPolicyFor(state.channel, self.id) : "owner_only",
    canCreateRoom: can(state?.channel, "create_room"),
    managedSettings, managedRoom, closeRoomSettings,
    manage: (id: string, section?: "relay") => setManagedSettings({ id, section }),
    newRoom,
    requestCreation: (after: AfterRoomCreation, interruption?: RoomCreationInterrupted) => setNewRoom({ after, interruption }),
    closeCreation: () => setNewRoom(null),
    removal: {
      roomId: removalRoom?.id, name: removalRoom?.name, pending: !!removalRoom && pending.has(removalRoom.action), error: removal.error,
      dismiss: () => { removal.clearError(); setRemovalRoom(null); },
    },
    removeRoom,
    closedOutcome, reportClosedOutcome,
    dismissClosedOutcome: () => setClosedOutcome(undefined),
  };
}

export type RoomManagement = ReturnType<typeof useRoomManagement>;
