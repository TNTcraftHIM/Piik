// Source WebViews supply only movement; the host binds each request to its own window.
export function installCaptionTouch(bar, excluded, modalHit) {
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  const capture = { signal: listeners.signal, capture: true };
  let drag;
  let captured;
  function begin(event, target) {
    if (!event.isTrusted || !event.isPrimary || event.button !== 0 || !["touch", "pen"].includes(event.pointerType)
      || document.fullscreenElement) return false;
    event.preventDefault(); // Suppress the compatibility mouse drag after a touch release.
    try { target?.setPointerCapture?.(event.pointerId); } catch {}
    captured = target;
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY };
    return true;
  }
  bar.addEventListener("pointerdown", event => {
    if (event.target.closest(excluded)) return;
    begin(event, bar);
  }, options);
  // WebView2 reports touch screen coordinates relative to its child window.
  // Keep the contact over its original point on the moving caption.
  function move(event) {
    if (!drag || drag.id !== event.pointerId) return;
    const dx = Math.round((event.clientX - drag.x) * devicePixelRatio);
    const dy = Math.round((event.clientY - drag.y) * devicePixelRatio);
    if (dx || dy) window.ipc.postMessage(JSON.stringify({ kind: "captionmove", dx, dy }));
  }
  function finish(event) {
    if (drag?.id !== event.pointerId) return;
    drag = undefined;
    captured = undefined;
  }
  bar.addEventListener("pointermove", move, options);
  bar.addEventListener("pointerup", move, options);
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) bar.addEventListener(type, finish, options);
  if (modalHit) {
    addEventListener("pointerdown", event => {
      if (!modalHit(event)) return;
      const target = event.target instanceof Element ? event.target : null;
      if (begin(event, target)) event.stopImmediatePropagation();
    }, capture);
    addEventListener("pointermove", event => {
      if (drag?.id === event.pointerId && captured !== bar) {
        move(event);
        event.stopImmediatePropagation();
      }
    }, capture);
    addEventListener("pointerup", event => {
      if (drag?.id === event.pointerId && captured !== bar) {
        move(event);
        finish(event);
        event.stopImmediatePropagation();
      }
    }, capture);
    for (const type of ["pointercancel", "lostpointercapture"]) {
      addEventListener(type, event => {
        if (drag?.id === event.pointerId && captured !== bar) finish(event);
      }, capture);
    }
  }
  return () => listeners.abort();
}
