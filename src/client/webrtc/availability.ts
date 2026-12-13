/** Use the same capability in Join and in the controls for this page. */
export function hasPeerTransport(): boolean {
  return typeof RTCPeerConnection === "function";
}
