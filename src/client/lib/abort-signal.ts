export class BrowserUpdateRequired extends Error {
  constructor() { super("browser_update_required"); }
}

export function requireAbortSignalAny(): void {
  if (typeof AbortSignal.any !== "function") throw new BrowserUpdateRequired();
}

export function anySignal(signals: AbortSignal[]): AbortSignal {
  requireAbortSignalAny();
  return AbortSignal.any(signals);
}
