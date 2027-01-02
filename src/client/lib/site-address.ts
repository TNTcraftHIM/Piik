import { debugEvent, debugOperation } from "./debug";
import { launcherPost } from "./launcher-request";
import { absoluteURL } from "./absolute-url";
import { normalizeRoomInviteCode } from "../channel/room-invite-code";
export type SiteBookmark = { id: string; name: string; origin: string };
const OPEN_TIMEOUT_MS = 20_000;

/** Explicit HTTP(S) entries may include an invitation path, query and fragment. */
export function siteEntryURL(value: string): URL | null {
  const address = value.trim();
  // URL treats a bare number as an IPv4 address and a hyphenated code as a host.
  if (normalizeRoomInviteCode(address) || /^[\d０-９]+$/.test(address)) return null;
  const url = absoluteURL(address.includes("://") ? address : `https://${address}`);
  return url && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url : null;
}

export function invalidSiteAddressMessage(value: string) {
  return normalizeRoomInviteCode(value) ? "client.bookmarks.roomCode" : "client.bookmarks.invalidAddress";
}

/** A fallback can forward the invitation as entered, never the launcher's own address or App state. */
export function browserFallbackAddress(address: string): string | undefined {
  const url = siteEntryURL(address);
  if (!url || url.origin === location.origin) return;
  for (const fields of [url.searchParams, new URLSearchParams(url.hash.slice(1))]) {
    for (const key of fields.keys()) if (/^(?:owner$|launch$|piik-)/i.test(key)) return;
  }
  return url.href;
}

/** Show the default scheme after editing without rewriting an explicit invitation. */
export function completeSiteAddress(value: string): string {
  return value.includes("://") ? value : siteEntryURL(value)?.href ?? value;
}

/** A configured public entry is a complete HTTPS site, not an invitation or subpath. */
export function publicSiteOrigin(value: string): string | null {
  const url = siteEntryURL(value);
  return url?.protocol === "https:" && url.pathname === "/" && !url.search && !url.hash ? url.origin : null;
}

/** Match the HTTPS origin issued by the App's Cloudflare Quick Tunnel provider. */
export function isQuickTunnelAddress(url: URL | null): boolean {
  return url?.protocol === "https:" && !url.port && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com$/.test(url.hostname);
}

export function siteEntryError(reason: unknown, target?: URL | null) {
  if (reason === "https_response") return "client.bookmarks.httpsResponse" as const;
  if (reason === "request_timeout") return "channel.error.requestTimeout" as const;
  if (reason === "temporary_bookmark") return "client.bookmarks.temporaryAddress" as const;
  if (reason === "site_unavailable" || reason === "site_timeout" || reason === "site_service_unavailable") {
    if (isQuickTunnelAddress(target ?? null)) return "client.bookmarks.temporaryUnavailable" as const;
    if (reason === "site_timeout") return "client.bookmarks.timeout" as const;
    if (reason === "site_service_unavailable") return "client.bookmarks.serviceUnavailable" as const;
    return "client.bookmarks.unavailable" as const;
  }
  if (reason === "site_offline") return "client.bookmarks.channelOffline" as const;
  if (reason === "not_piik_site") return "client.bookmarks.notPiik" as const;
  return undefined;
}

/** Opens a site from the launcher. Resolves to whether this page is the one the site's document replaces. */
export async function openLauncherSite(url: string, signal?: AbortSignal): Promise<boolean> {
  const complete = debugOperation("launcher", "open");
  let status: number | undefined;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), OPEN_TIMEOUT_MS);
  const abort = () => timeout.abort();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const response = await launcherPost("open", { url }, timeout.signal);
    signal?.throwIfAborted();
    status = response.status;
    debugEvent("launcher", "open-headers-received", { status });
    const result = await response.json();
    signal?.throwIfAborted();
    if (!response.ok && result.detail === "site_unavailable") {
      if (result.reason === "https_response") throw new Error("https_response");
      if (result.reason === "timeout") throw new Error("site_timeout");
      if (result.reason === "service_unavailable") throw new Error("site_service_unavailable");
      if (result.reason === "offline") throw new Error("site_offline");
    }
    if (!response.ok || typeof result.opened !== "boolean") throw new Error(result.detail);
    if (!result.opened) location.assign(url);
    complete(result.opened ? "window-navigation-accepted" : "browser-navigation-requested", { status });
    return !result.opened || window.piikNativeWindow === "integrated";
  } catch (error) {
    if (signal?.aborted) complete("cancelled", { status });
    else if (timeout.signal.aborted) {
      const timeoutError = new Error("request_timeout");
      complete("failed", { status }, timeoutError);
      throw timeoutError;
    }
    else complete("failed", { status }, error);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}
