import type { ChannelRoom, ChannelSnapshot, RoomCreationPolicy, RoomSettings } from "./protocol";
import { DEFAULT_RELAY_CAPACITY } from "../../shared/core-limits";
import { readableRoom } from "./protocol";

export class RoomCreationInterrupted extends Error {
  constructor(readonly roomId: string | undefined, readonly committed: boolean, options?: ErrorOptions) {
    super(committed ? "room_created_connection_failed" : "room_creation_unconfirmed", options);
  }
}

export function roomCreationPolicyFor(channel: Pick<ChannelSnapshot["channel"], "ownerId" | "roomCreationPolicy">, userId: string): RoomCreationPolicy {
  return channel.ownerId === userId ? "ordinary" : channel.roomCreationPolicy;
}

/** Both layouts use the same last visit. Only the room's current grants authorize returning. */
export function recentRoom<T extends Pick<ChannelRoom, "id" | "can">>(rooms: readonly T[], lastId?: string): T | undefined {
  return readableRoom(rooms, lastId);
}

export type RoomDraft = Pick<RoomSettings, "name" | "icon" | "picture" | "access" | "hidden" | "voiceBitrate" | "allowServiceRelay"> & { password: string; removePassword: boolean; relayCapacity: number | null };

export function roomDraft(room?: ChannelRoom): RoomDraft {
  return { name: room?.name ?? "", icon: room?.icon ?? "couch", access: room?.access ?? "public", hidden: room?.hidden ?? false,
    password: "", removePassword: false, relayCapacity: room?.relayCapacity ?? DEFAULT_RELAY_CAPACITY };
}

/** A room can revoke existing permission even while the forwarding service is offline. */
export function canSetServiceRelay(relay: ChannelRoom["serviceRelay"]): boolean {
  return !!relay && (relay.available || relay.enabled);
}

export function roomSettingsPatch(dirty: Partial<RoomDraft>, room: Pick<ChannelRoom,
  "name" | "icon" | "picture" | "reading" | "relayCapacity" | "voiceBitrate" | "serviceRelay" | "access" | "hidden" | "hasPassword">,
  inviteOnly = false): Partial<RoomSettings> {
  const { name, icon, picture, relayCapacity, voiceBitrate, allowServiceRelay, password, removePassword, access, hidden } = dirty;
  const changes: Partial<RoomSettings> = {};
  if (name !== undefined && name.trim() !== room.name) changes.name = name.trim();
  if (icon !== undefined && icon !== room.icon) changes.icon = icon;
  // Outside a reading the picture is unknown. Its absence cannot confirm a removal.
  if (picture !== undefined && picture !== (room.reading ? room.picture ?? null : undefined)) changes.picture = picture;
  if (relayCapacity !== undefined && relayCapacity !== room.relayCapacity) changes.relayCapacity = relayCapacity;
  if (voiceBitrate !== undefined && voiceBitrate !== room.voiceBitrate) changes.voiceBitrate = voiceBitrate;
  if (allowServiceRelay !== undefined && canSetServiceRelay(room.serviceRelay) && allowServiceRelay !== room.serviceRelay?.enabled) {
    changes.allowServiceRelay = allowServiceRelay;
  }
  if (inviteOnly) {
    if (Object.keys(changes).length === 0) return changes;
    if (room.access !== "private") changes.access = "private";
    if (!room.hidden) changes.hidden = true;
    if (room.hasPassword) changes.password = null;
    return changes;
  }
  if (access !== undefined && access !== room.access) changes.access = access;
  if ((access ?? room.access) === "public") return changes;
  if (hidden !== undefined && hidden !== room.hidden) changes.hidden = hidden;
  if (password) changes.password = password;
  else if (removePassword && room.hasPassword) changes.password = null;
  return changes;
}

export function roomSettings(value: RoomDraft, inviteOnly = false): RoomSettings {
  const { name, icon, picture, access, hidden, password, removePassword, relayCapacity, voiceBitrate } = value;
  const settings = { name: name.trim(), icon, relayCapacity, ...(picture === undefined ? {} : { picture }), ...(voiceBitrate === undefined ? {} : { voiceBitrate }) };
  if (inviteOnly) return { ...settings, access: "private", hidden: true, password: null };
  return { ...settings, access, hidden: access === "private" && hidden,
    ...(access === "private" && password ? { password } : removePassword ? { password: null } : {}) };
}
