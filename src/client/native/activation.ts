declare global {
  interface Window {
    piikAndroidPickerHandoff?: object;
    piikAndroidLauncher?: object;
    piikReturnToLauncher?: boolean;
  }
}

export function hasAndroidPickerHandoff(): boolean {
  return typeof window !== "undefined" && window.top === window && !!window.piikAndroidPickerHandoff;
}

/** The Windows host supplies this menu action even before the channel links to App. */
export function openMyChannels(): (() => void) | undefined {
  if (typeof window === "undefined" || window.top !== window) return;
  const ipc = window.ipc;
  if (window.piikReturnToLauncher && ipc) return () => ipc.postMessage(JSON.stringify({ kind: "bookmarks" }));
}

/** The host chooses its own launcher. An ordinary browser has no App window to leave. */
export function launcherReturn(): (() => void) | undefined {
  if (typeof window === "undefined" || window.top !== window) return;
  if (window.piikAndroidLauncher) return () => window.location.assign("piik://launcher");
  const ipc = window.ipc;
  if (window.piikReturnToLauncher && ipc) return () => ipc.postMessage(JSON.stringify({ kind: "launcher" }));
}

// Android intents only foreground Piik. App-owned pending requests still own
// permission, and the normal loopback approval/health checks own Site access.
export function androidAppIntent(action: unknown, userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent): string | null {
  // A connected App can name its installed package without frontend version rules.
  if (typeof action === "string" && /^intent:\/\/media(?:\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})?#Intent;scheme=piik;package=[A-Za-z0-9_.]+;end$/.test(action)) return action;
  if (action !== "piik://app" || !/Android/i.test(userAgent)) return null;
  return "intent://app#Intent;scheme=piik;package=tv.piik.app;end";
}

// Called only after the pending picker request has been sent. A browser may
// decline the handoff; the existing confirmation control remains available.
export function activateNativePicker(action: unknown): void {
  const intent = androidAppIntent(action);
  if (!intent) return;
  const embeddedPicker = intent.startsWith("intent://media/") && hasAndroidPickerHandoff();
  if (!embeddedPicker && !navigator.userActivation?.isActive) return;
  try { window.location.assign(intent); } catch { /* Continue with manual confirmation. */ }
}
