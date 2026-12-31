type Direction = "landscape" | "portrait";

/** Android may offer the fullscreen port before fullscreenchange, or replace it after resume. */
export function androidFullscreenOrientation(view: Window) {
  let port: MessagePort | undefined;
  let direction: Direction | undefined;
  function release() {
    port?.close();
    port = undefined;
    direction = undefined;
  }
  view.addEventListener("message", event => {
    if (event.data !== "piik-fullscreen-orientation" || !event.isTrusted || event.source !== null || event.ports.length !== 1) return;
    port?.close();
    port = event.ports[0];
    if (direction) port.postMessage(direction);
  });
  view.document.addEventListener("fullscreenchange", () => {
    if (!view.document.fullscreenElement) release();
  });
  view.addEventListener("pagehide", release);
  return (next: Direction | undefined) => {
    direction = next;
    if (direction) port?.postMessage(direction);
  };
}
