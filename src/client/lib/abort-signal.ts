export class BrowserUpdateRequired extends Error {
  constructor() { super("browser_update_required"); }
}

export function anySignal(signals: AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === "function") return AbortSignal.any(signals);
  const stopped = signals.find(signal => signal.aborted);
  if (stopped) return stopped;
  const combined = new AbortController();
  // Stop listening to every source as soon as one ends the operation.
  const abort = (event: Event) => combined.abort((event.target as AbortSignal).reason);
  for (const source of signals) source.addEventListener("abort", abort, { once: true, signal: combined.signal });
  return combined.signal;
}
