export function selectedRoom(): string {
  const explicit = new URLSearchParams(location.hash.slice(1)).get("room");
  const saved = history.state?.piikChannelRoom;
  return explicit ?? (typeof saved === "string" ? saved : "");
}

export function rememberRoom(roomId: string, source = location.href): void {
  const url = new URL(source);
  const params = new URLSearchParams(url.hash.slice(1));
  if (!roomId || params.get("room") !== roomId) params.delete("invite");
  if (roomId) params.set("room", roomId);
  else params.delete("room");
  url.hash = params.toString();
  try { history.replaceState({ ...history.state, piikChannelRoom: roomId }, "", url); }
  catch { /* Remembering the view is optional; navigation still succeeds. */ }
}
