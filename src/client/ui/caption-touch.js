// Source WebViews supply only movement; the host binds each request to its own window.
export function installCaptionTouch(bar, excluded) {
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  let drag;
  bar.addEventListener("pointerdown", event => {
    if (!event.isTrusted || !event.isPrimary || event.button !== 0 || !["touch", "pen"].includes(event.pointerType)
      || document.fullscreenElement || event.target.closest(excluded)) return;
    event.preventDefault(); // Suppress the compatibility mouse drag after a touch release.
    bar.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY };
  }, options);
  // WebView2 reports touch screen coordinates relative to its child window.
  // Keep the contact over its original point on the moving caption.
  function move(event) {
    if (!drag || drag.id !== event.pointerId) return;
    const dx = Math.round((event.clientX - drag.x) * devicePixelRatio);
    const dy = Math.round((event.clientY - drag.y) * devicePixelRatio);
    if (dx || dy) window.ipc.postMessage(JSON.stringify({ kind: "captionmove", dx, dy }));
  }
  bar.addEventListener("pointermove", move, options);
  bar.addEventListener("pointerup", move, options);
  function finish(event) {
    if (drag?.id === event.pointerId) drag = undefined;
  }
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) bar.addEventListener(type, finish, options);
  return () => listeners.abort();
}
