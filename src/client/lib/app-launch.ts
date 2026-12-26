import { isLang, type Lang } from "../locales/meta";
import { withBrowserDebug } from "./debug";

const CLIENT_LAUNCH_STORAGE_KEY = "piik:app-launch:v1";
const CLIENT_RUNTIME_STORAGE_KEY = "piik:app-runtime-port";
const ANDROID_VISIT_KEY = "piik:launcher:android-visit";
const CLIENT_ACTIVATION_EVENT = "piik-app-activation";
export type AppMode = "local" | "link";

// Android returns the loaded origin in #recent. Keep only the current visit
// in the launcher's own WebView session, without any invitation parameters.
export function rememberAndroidVisit(address: string, destination: string) {
  if (!window.piikAndroidLauncher) return;
  const entry = new URL(address).origin;
  const site = new URL(destination).origin;
  writeSessionValue(ANDROID_VISIT_KEY, entry === site ? "" : new URLSearchParams({ entry, site }).toString());
}

export function recentEntry(site: string | null) {
  if (!site || !window.piikAndroidLauncher) return site;
  const visit = new URLSearchParams(readSessionValue(ANDROID_VISIT_KEY) ?? "");
  return visit.get("site") === site ? visit.get("entry") : site;
}

export function isStartupSite(origin: string, startupSite: string, mode: AppMode | undefined, ownedSites: readonly string[]): boolean {
  return origin === startupSite || Boolean(mode && ownedSites.includes(origin));
}

// Keep the selected App through this tab's reloads, without copying it into invites.
let clientPortInPage = parseClientRuntimePort(readSessionValue(CLIENT_RUNTIME_STORAGE_KEY));
let clientActivatedInPage = clientPortInPage !== null;

export function clientRuntimePort(): number | null { return clientPortInPage; }

function parseClientRuntimePort(value: string | null): number | null {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

export function isClientActivated(): boolean {
  try { return clientActivatedInPage || window.localStorage.getItem(CLIENT_LAUNCH_STORAGE_KEY) === "1"; }
  catch { return clientActivatedInPage; }
}

export function activateClient(): void {
  clientActivatedInPage = true;
  try { window.localStorage.setItem(CLIENT_LAUNCH_STORAGE_KEY, "1"); } catch { /* Optional persistence. */ }
  window.dispatchEvent(new Event(CLIENT_ACTIVATION_EVENT));
}

export function watchClientActivation(changed: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === CLIENT_LAUNCH_STORAGE_KEY || event.key === null) changed();
  };
  window.addEventListener(CLIENT_ACTIVATION_EVENT, changed);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CLIENT_ACTIVATION_EVENT, changed);
    window.removeEventListener("storage", onStorage);
  };
}

export interface ClientLaunchPresentation {
  lang: Lang;
  theme: "light" | "dark" | null;
  /** Domains explicitly chosen in the launcher, rather than system defaults. */
  explicit?: readonly ("copy" | "theme")[];
}

export function clientLaunchURL(target: string, presentation: ClientLaunchPresentation, controlPort?: number): string {
  const url = new URL(target);
  const params = new URLSearchParams(url.hash.slice(1));
  if (controlPort !== undefined) url.searchParams.set("piik-app-port", String(controlPort));
  params.set("piik-app", "1");
  params.set("piik-lang", presentation.lang);
  params.set("piik-theme", presentation.theme ?? "system");
  url.searchParams.delete("piik-preferences");
  if (presentation.explicit?.length) {
    url.searchParams.set("piik-preferences", presentation.explicit.join(","));
  }
  url.hash = params.toString();
  return withBrowserDebug(url.toString());
}

export function clientNavigationURL(managementURL: string, targetURL: string): string {
  const url = new URL(managementURL);
  url.hash = new URLSearchParams({ open: targetURL }).toString();
  return url.href;
}

export function takeClientLaunchBootstrap(): Partial<ClientLaunchPresentation> | null {
  const params = new URLSearchParams(window.location.hash.replace(/^#/, ""));
  const keys = ["piik-app", "piik-lang", "piik-theme"] as const;
  const query = new URLSearchParams(window.location.search);
  const present = keys.some((key) => params.has(key)) || query.has("piik-preferences") || query.has("piik-app-port");
  const launchedFromFragment = params.get("piik-app") === "1";
  if (launchedFromFragment) {
    clientActivatedInPage = true;
    clientPortInPage = parseClientRuntimePort(query.get("piik-app-port"));
    if (clientPortInPage !== null) writeSessionValue(CLIENT_RUNTIME_STORAGE_KEY, String(clientPortInPage));
    else try { window.sessionStorage.removeItem(CLIENT_RUNTIME_STORAGE_KEY); } catch { /* Storage is optional. */ }
    try { window.localStorage.setItem(CLIENT_LAUNCH_STORAGE_KEY, "1"); } catch { /* Storage is optional. */ }
  }
  const lang = params.get("piik-lang");
  const theme = params.get("piik-theme");
  const preferenceFields = query.get("piik-preferences")?.split(",") ?? [];
  const presentation: Partial<ClientLaunchPresentation> = {
    ...(isLang(lang) ? { lang } : {}),
    ...(theme === "light" || theme === "dark" || theme === "system"
      ? { theme: theme === "system" ? null : theme } : {}),
  };
  if (present) {
    for (const key of keys) params.delete(key);
    query.delete("piik-preferences");
    query.delete("piik-app-port");
    const search = query.toString();
    const remaining = params.toString();
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${search ? `?${search}` : ""}${remaining ? `#${remaining}` : ""}`,
    );
  }
  return launchedFromFragment && Object.keys(presentation).length > 0
    ? {
        ...presentation,
        explicit: (["copy", "theme"] as const).filter((key) => preferenceFields.includes(key)),
      }
    : null;
}

function readSessionValue(key: string): string | null {
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeSessionValue(key: string, value: string): void {
  try {
    window.sessionStorage.setItem(key, value);
  } catch {
    // The current page can still use the in-memory value in restricted browsers.
  }
}
