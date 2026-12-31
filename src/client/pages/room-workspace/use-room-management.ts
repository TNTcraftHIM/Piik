import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RemovableRoom, RoomRemoval } from "../../channel/components/ChannelRemovableRoom";
import { roomAddress } from "../../channel/navigation";
import type { RoomSettingsSection } from "../../channel/components/ChannelRoomControls";
import { roomSettingsAvailable } from "../../channel/presentation";
import { can, type ChannelRoom } from "../../channel/protocol";
import { RoomCreationInterrupted, roomCreationPolicyFor } from "../../channel/room-creation";
import type { ChannelController } from "../../channel/types";
import { actionFailureCode } from "../../lib/action-failure";
import { type ClosedFormOutcome, type ClosedFormSuccess, useSettingsAction } from "../../ui/use-settings-action";
import type { AfterRoomCreation } from "./RoomOverview";
import { useRemovableDirectory } from "./use-removable-directory";

/** A confirmed result needs no answer; long enough to read a short sentence once (Carbon toasts commonly use 5 s). */
const SUCCESS_NOTICE_MS = 5000;
const isRestore = (success?: ClosedFormSuccess) => success === "channel.backupControls.siteRestored"
  || success === "channel.backupControls.roomRestored" || success === "channel.backupControls.roomRestoredWithoutFiles";

/** This person's management of the site's rooms: one room's settings, a new room, removing or leaving a room, and
    leaving the room on screen once it stops existing or saying that its access ended. A form that closes before its work ends reports the result here.
    A failure stays until it is dismissed or the session ends; a success leaves on its own once read, also into the
    session a channel's restore began. */
export function useRoomManagement(channel: ChannelController, { session, rooms, removableRooms: inlineRooms, room, selected, selectRoom }: {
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
  const [managedSettings, setManagedSettings] = useState<{ id: string; section?: RoomSettingsSection } | null>(null);
  const managedRoomId = managedSettings?.id;
  const { directory, rows, removed, refresh } = useRemovableDirectory(channel, session);
  const visibleRows = useMemo(() => {
    if (!rows.length) return rows;
    const listed = new Set(rooms.map(room => room.id));
    return rows.filter(row => !listed.has(row.id));
  }, [rows, rooms]);
  const removableRooms = directory ? visibleRows : inlineRooms;
  const submitting = useRef<AbortSignal | null>(null);
  const [newRoom, setNewRoom] = useState<{ after: AfterRoomCreation; interruption?: RoomCreationInterrupted } | null>(null);
  const [closedOutcome, setClosedOutcome] = useState<{ target: string; code: string | null; success?: ClosedFormSuccess; interruption?: RoomCreationInterrupted; lostRoomId?: string }>();
  const owner = useMemo(() => ({}), [session]);
  const restoring = pending.has("domain-backup") || pending.has("room-backup");
  const restoreOwner = useRef<{ sender: object; pending: boolean } | null>(null);
  const feedbackOwner = useRef<object | null>(owner);
  useLayoutEffect(() => {
    feedbackOwner.current = owner;
    // Only a restore can carry its own result through the session it replaces.
    const crossing = restoreOwner.current?.pending;
    setClosedOutcome(current => crossing && isRestore(current?.success) ? current : undefined);
    return () => { feedbackOwner.current = null; };
  }, [owner]);
  useLayoutEffect(() => {
    // The closed form may report after useChannel has cleared its pending flag.
    const previous = restoreOwner.current;
    restoreOwner.current = previous?.pending ? { sender: previous.sender, pending: restoring }
      : restoring ? { sender: owner, pending: true } : null;
  }, [owner, restoring]);
  // One report for a session's whole life: an action that ends after it reports to the session it began in.
  const reportClosedOutcome = useCallback<ClosedFormOutcome>((target, error, success) => {
    const code = success ? null : actionFailureCode(error);
    if ((success || code) && (feedbackOwner.current === owner ||
      (restoreOwner.current?.sender === owner && isRestore(success)))) {
      setClosedOutcome({ target, code, success, interruption: error instanceof RoomCreationInterrupted ? error : undefined });
    }
  }, [owner]);
  useEffect(() => {
    if (!closedOutcome?.success) return;
    const timer = window.setTimeout(() => setClosedOutcome(undefined), SUCCESS_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [closedOutcome]);
  const closeRoomSettings = useCallback(() => setManagedSettings(null), []);
  const knownSelection = useRef<{ siteId: string; userId: string | undefined; roomId: string; name: string; readable: boolean } | null>(null);
  const lostRoomId = closedOutcome?.lostRoomId;
  if (lostRoomId && (room && room.id !== lostRoomId || rooms.some(value => value.id === lostRoomId && can(value, "read")))) setClosedOutcome(undefined);
  const readable = can(room, "read"), answered = !!room?.available && !room.unanswered;
  useEffect(() => {
    if (!state || connection !== "connected") return;
    const previous = knownSelection.current;
    const same = previous?.siteId === state.channel.id && previous.userId === self?.id && previous.roomId === selected;
    // An unanswered writer can disconnect. Keep the last answer only for the access notice, never for permission.
    if (room && same && !readable && !answered) return;
    knownSelection.current = room ? { siteId: state.channel.id, userId: self?.id, roomId: room.id, name: room.name, readable } : null;
    if (room && same && previous.readable !== readable && removalRoom?.id !== selected)
      setClosedOutcome(current => !readable ? { target: room.name, code: "room_access_lost", lostRoomId: room.id } : current);
    if (!room && previous?.siteId === state.channel.id && previous.roomId === selected) {
      if (removalRoom?.id === selected && roomAddress(location.hash).invite) return;
      if (previous.userId === self?.id && removalRoom?.id !== selected)
        setClosedOutcome({ target: previous.name, code: "room_unavailable", lostRoomId: previous.roomId });
      selectRoom("");
    }
  }, [state?.channel.id, self?.id, connection, room?.id, room?.name, readable, answered, selected, selectRoom, removalRoom?.id]);
  const managedRoom = rooms.find(value => value.id === managedRoomId && roomSettingsAvailable(value));
  const managedRemovableRoom = removableRooms.find(value => value.id === managedRoomId);
  const removeRoom = (deleting: { id: string; name: string }, intent: RoomRemoval | "leave") => {
    const action = intent === "leave" ? `revoke:${deleting.id}:${self?.id}` : `delete:${deleting.id}`;
    if (pending.has(action) || submitting.current && !submitting.current.aborted) return Promise.resolve();
    const row = directory && removableRooms.find(room => room.id === deleting.id);
    setRemovalRoom({ id: deleting.id, name: deleting.name, action });
    return removal.run(async signal => {
      submitting.current = signal;
      try {
        if (intent === "leave") {
          if (!self) throw new Error("room_unavailable");
          await channel.revokeRoomAccess(deleting.id, self.id);
        } else if (intent === "revokeRestore") {
          await channel.revokeRoomRestore(deleting.id);
        } else {
          await channel.deleteRoom(deleting.id, intent === "delete");
        }
      } catch (error) {
        // A restore grant may now be a live room. Discard the old confirmation.
        if (row && !signal.aborted) {
          setManagedSettings(current => current?.id === row.id ? null : current);
          refresh();
        }
        throw error;
      } finally {
        if (submitting.current === signal) submitting.current = null;
      }
    }, () => {
      if (row) removed(row.id);
      if (knownSelection.current?.roomId === deleting.id && !(intent === "leave" && roomAddress(location.hash).invite)) {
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
    directory, removableRooms,
    creationPolicy: state && self ? roomCreationPolicyFor(state.channel, self.id) : "owner_only",
    canCreateRoom: can(state?.channel, "create_room"),
    managedSettings, managedRoom, closeRoomSettings,
    manage: (id: string, section?: RoomSettingsSection) => setManagedSettings({ id, section }),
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
