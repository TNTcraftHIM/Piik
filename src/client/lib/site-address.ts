import { debugEvent, debugOperation } from "./debug";
import { launcherPost } from "./launcher-request";
export type SiteBookmark = { id: string; name: string; origin: string };

/** Explicit HTTP(S) entries may include an invitation path, query and fragment. */
export function siteEntryURL(value: string): URL | null {
  try {
    const address = value.trim();
    const url = new URL(address.includes("://") ? address : `https://${address}`);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url : null;
  } catch { return null; }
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
  return url?.protocol === "https:" && !url.port && /^[a-z0-9-]+\.trycloudflare\.com$/.test(url.hostname);
}

export function siteEntryError(reason: unknown, target?: URL | null) {
  if (reason === "temporary_bookmark") return "client.bookmarks.temporaryAddress" as const;
  if (reason === "site_unavailable" && isQuickTunnelAddress(target ?? null)) return "client.bookmarks.temporaryUnavailable" as const;
  if (reason === "not_piik_site") return "client.bookmarks.notPiik" as const;
  if (reason === "site_unavailable") return "client.bookmarks.unavailable" as const;
  return undefined;
}

export class SiteCertificateRequired extends Error {
  constructor(readonly origin: string, readonly fingerprint: string) {
    super("site_certificate_untrusted");
  }
}

export function siteResponseError(result: { detail?: string; fingerprint?: string; origin?: string }): Error {
  const { detail, origin, fingerprint } = result;
  if (detail === "site_certificate_untrusted" && origin && fingerprint && /^[0-9A-F]{64}$/.test(fingerprint)) {
    return new SiteCertificateRequired(origin, fingerprint);
  }
  return new Error(detail);
}

export async function openLauncherSite(url: string, certificate?: string, signal?: AbortSignal): Promise<void> {
  const complete = debugOperation("launcher", "open");
  let status: number | undefined;
  try {
    const response = await launcherPost("open", { url, certificate }, signal);
    signal?.throwIfAborted();
    status = response.status;
    debugEvent("launcher", "open-headers-received", { status });
    const result = await response.json();
    signal?.throwIfAborted();
    if (!response.ok || typeof result.opened !== "boolean") throw siteResponseError(result);
    if (!result.opened) location.assign(url);
    complete(result.opened ? "window-navigation-accepted" : "browser-navigation-requested", { status });
  } catch (error) {
    if (signal?.aborted) complete("cancelled", { status });
    else complete("failed", { status }, error);
    throw error;
  }
}
