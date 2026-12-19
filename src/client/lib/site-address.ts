import { debugEvent, debugOperation } from "./debug";
import { launcherPost } from "./launcher-request";
import { absoluteURL } from "./absolute-url";
import { normalizeRoomInviteCode } from "../channel/room-invite-code";
export type SiteBookmark = { id: string; name: string; origin: string };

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
  if (reason === "temporary_bookmark") return "client.bookmarks.temporaryAddress" as const;
  if (reason === "site_unavailable" || reason === "site_timeout" || reason === "site_service_unavailable") {
    if (isQuickTunnelAddress(target ?? null)) return "client.bookmarks.temporaryUnavailable" as const;
    if (reason === "site_timeout") return "client.bookmarks.timeout" as const;
    if (reason === "site_service_unavailable") return "client.bookmarks.serviceUnavailable" as const;
    return "client.bookmarks.unavailable" as const;
  }
  if (reason === "not_piik_site") return "client.bookmarks.notPiik" as const;
  return undefined;
}

export async function openLauncherSite(url: string, signal?: AbortSignal): Promise<void> {
  const complete = debugOperation("launcher", "open");
  let status: number | undefined;
  try {
    const response = await launcherPost("open", { url }, signal);
    signal?.throwIfAborted();
    status = response.status;
    debugEvent("launcher", "open-headers-received", { status });
    const result = await response.json();
    signal?.throwIfAborted();
    if (!response.ok && result.detail === "site_unavailable") {
      if (result.reason === "timeout") throw new Error("site_timeout");
      if (result.reason === "service_unavailable") throw new Error("site_service_unavailable");
    }
    if (!response.ok || typeof result.opened !== "boolean") throw new Error(result.detail);
    if (!result.opened) location.assign(url);
    complete(result.opened ? "window-navigation-accepted" : "browser-navigation-requested", { status });
  } catch (error) {
    if (signal?.aborted) complete("cancelled", { status });
    else complete("failed", { status }, error);
    throw error;
  }
}
