import type { ChannelSnapshot } from "./protocol";

/** Forwarding and input routing need the caller's live view. Keep the site
 * management inventory on the page and out of the copy passed to WASM. */
export function encodeRoutingSnapshot(state: ChannelSnapshot): string {
  const { managedRoomIds: _ids, removableRooms: _rooms, ...channel } = state.channel;
  return JSON.stringify({ ...state, channel });
}
