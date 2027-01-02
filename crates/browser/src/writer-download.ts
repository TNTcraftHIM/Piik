// The workspace and its dialogs can wait on the same download. Observing it
// must not import the generated bindings or start a download.
type Attempt = { since: number; retry(): void };
let current: Attempt | undefined;
const listeners = new Set<() => void>();

export const writerDownload = () => current;
export function observeWriterDownload(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function trackWriterDownload(download: AbortController) {
  const attempt = { since: performance.now(), retry: () => download.abort() };
  current = attempt;
  listeners.forEach(notify => notify());
  return () => {
    if (current !== attempt) return;
    current = undefined;
    listeners.forEach(notify => notify());
  };
}
