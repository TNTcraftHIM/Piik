import type { Theme } from "../ui/theme";

declare global {
  interface Window {
    piikAndroidPickerHandoff?: object;
    piikAndroidLauncher?: object;
    piikAndroidLauncherSettings?: object;
    piikAndroidAppearance?: { setTheme(theme: Theme): void };
    piikReturnToLauncher?: boolean;
    /** The App's window can open the page it shows in the person's browser. */
    piikOpenInBrowser?: boolean;
  }
}

export function hasAndroidPickerHandoff(view: Window | null | undefined = typeof window === "undefined" ? undefined : window): boolean {
  return !!view && view.top === view && !!view.piikAndroidPickerHandoff;
}

/** The host chooses its own launcher. An ordinary browser has no App window to leave. */
export function launcherReturn(panel?: "settings"): (() => void) | undefined {
  if (typeof window === "undefined" || window.top !== window) return;
  if (window.piikAndroidLauncher) {
    const settings = panel === "settings" && window.piikAndroidLauncherSettings;
    return () => window.location.assign(settings ? "piik://launcher/settings" : "piik://launcher");
  }
  const ipc = window.ipc;
  if (window.piikReturnToLauncher && ipc) return () => ipc.postMessage(JSON.stringify({ kind: "launcher", settings: panel === "settings" || undefined }));
}

/** The App's own way out of its window: the person presses it, and the App opens the address it is showing in their browser. */
export function browserOpening(): string | undefined {
  if (typeof window === "undefined" || window.top !== window) return;
  return window.piikOpenInBrowser ? "piik://open-browser" : undefined;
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
