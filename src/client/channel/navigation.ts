import type { RoomLayout } from "../lib/room-preferences";
import { siteEntryURL } from "../lib/site-address";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function compact(value: string): string {
  const bytes = value.replaceAll("-", "").match(/../g)!.map(pair => parseInt(pair, 16));
  return btoa(String.fromCharCode(...bytes)).replace(/=+$/, "").replaceAll("+", "-").replaceAll("/", "_");
}

function expand(value: string | null): string | null {
  // Sixteen bytes leave just two significant bits in the last Base64 digit.
  if (!value || !/^[A-Za-z0-9_-]{21}[AQgw]$/.test(value)) return null;
  const bytes = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  const hex = Array.from(bytes, byte => byte.charCodeAt(0).toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

function writeRoom(params: URLSearchParams, room: string, invite?: string) {
  params.delete("invite");
  params.delete("i");
  params.delete("l");
  if (!room) {
    params.delete("room");
    params.delete("r");
    return;
  }
  const short = uuid.test(room) && (invite === undefined || uuid.test(invite));
  params.delete(short ? "room" : "r");
  params.set(short ? "r" : "room", short ? compact(room) : room);
  if (invite !== undefined) params.set(short ? "i" : "invite", short ? compact(invite) : invite);
}

/** Only the room link carries this hint. Full is already the default. */
export function withRoomLayout(link: string, layout?: RoomLayout): string {
  return link && layout === "minimal" ? link + "&l=m" : link;
}

export function roomHash(room: string, invite?: string, layout?: RoomLayout): string {
  const params = new URLSearchParams();
  writeRoom(params, room, invite);
  return withRoomLayout(params.toString(), layout);
}

export function roomAddress(hash: string) {
  const params = new URLSearchParams(hash.slice(1));
  const layout: RoomLayout | undefined = params.get("l") === "m" ? "minimal" : undefined;
  // Legacy IDs are opaque. Never assemble an invitation across the two formats.
  if (params.has("room") || params.has("invite")) {
    params.delete("r");
    params.delete("i");
    return { params, layout, room: params.get("room"), invite: params.get("invite") };
  }
  return { params, layout, room: expand(params.get("r")), invite: expand(params.get("i")) };
}

/** A bare channel address opens its home. A malformed invitation must never fall back to it. */
export function parseRoomLink(value: string, current: Pick<Location, "origin" | "pathname">) {
  const address = value.trim();
  if (/^[/\\]/.test(address)) return "invalid";
  const url = siteEntryURL(address);
  if (!url) return "invalid";
  const { room, invite, layout, params } = roomAddress(url.hash);
  if (!room) {
    // URL also interprets short integers as IPv4 addresses. Require a recognisable host.
    const host = address.replace(/^https?:\/\//i, "").replace(/\/$/, "").replace(/:\d+$/, "");
    if (/[#?@\\\s]/.test(address) || host.includes("/") ||
      !(host.includes(".") || host.startsWith("[") || url.hostname === "localhost")) return "invalid";
  } else if (!invite && (params.has("invite") || params.has("i"))) return "invalid";
  const hash = room ? roomHash(room, invite ?? undefined, layout) : "";
  // Resolve an omitted scheme against this HTTP channel before defaulting to HTTPS elsewhere.
  if (url.pathname === current.pathname && (url.origin === current.origin ||
    (current.origin.startsWith("http://") && !address.includes("://") && siteEntryURL("http://" + address)?.origin === current.origin))) {
    return { hash };
  }
  url.search = "";
  url.hash = hash;
  return { hash, destination: url };
}

export function selectedRoom(): string {
  const explicit = roomAddress(location.hash).room;
  const saved = history.state?.piikChannelRoom;
  return explicit ?? (typeof saved === "string" ? saved : "");
}

export function rememberRoom(roomId: string, source = location.href): void {
  const url = new URL(source);
  const { params, room } = roomAddress(url.hash);
  if (!roomId || room !== roomId) writeRoom(params, roomId);
  url.hash = params.toString();
  try { history.replaceState({ ...history.state, piikChannelRoom: roomId }, "", url); }
  catch { /* Remembering the view is optional; navigation still succeeds. */ }
}
