const deferredModuleFailures = new WeakSet<object>();

/** Vite emits the original import error as the preload event payload. */
export function installDeferredModuleFailureTracking(): void {
  window.addEventListener("vite:preloadError", event => {
    const payload = (event as Event & { payload?: unknown }).payload;
    if (payload && (typeof payload === "object" || typeof payload === "function"))
      deferredModuleFailures.add(payload);
  });
}

export function isDeferredModuleFailure(error: unknown): boolean {
  return deferredModuleFailures.has(error as object);
}
