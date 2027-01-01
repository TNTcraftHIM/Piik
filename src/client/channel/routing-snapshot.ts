import type { ChannelRoom, ChannelSnapshot } from "./protocol";

// Every decoded snapshot has a fresh room list. Reuse its index for the host,
// readers and recovery checks without retaining a retired snapshot.
const directories = new WeakMap<readonly ChannelRoom[], ReadonlyMap<string, ChannelRoom>>();

export function roomsById(rooms: readonly ChannelRoom[]): ReadonlyMap<string, ChannelRoom> {
  let directory = directories.get(rooms);
  if (!directory) {
    directory = new Map(rooms.map(room => [room.id, room]));
    directories.set(rooms, directory);
  }
  return directory;
}

/** Only a row from the current authority snapshot can admit a reader or a writer. */
export function listedRoom(state: ChannelSnapshot | null | undefined, id: string): ChannelRoom | undefined {
  if (!state) return;
  const rows = state.channel.rooms, directory = roomsById(rows);
  return rows.length === directory.size ? directory.get(id) : rows.find(room => room.id === id);
}

export function withoutRoomPictures(state: ChannelSnapshot): ChannelSnapshot {
  const rooms = state.channel.rooms.map(({ picture: _picture, ...room }) => room);
  return { ...state, channel: { ...state.channel, rooms } };
}

/** Forwarding and input routing need the caller's live view. Keep the site
 * management inventory and the rooms' pictures on the page and out of the copy passed to WASM. */
export function encodeRoutingSnapshot(state: ChannelSnapshot): string {
  const { managedRoomIds: _ids, removableRooms: _rooms, removableRoomCount: _count, ...channel } = withoutRoomPictures(state).channel;
  return JSON.stringify({ ...state, channel });
}
