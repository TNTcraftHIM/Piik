import { debugEvent, debugOperation } from "./debug";
import { launcherPost } from "./launcher-request";
import { absoluteURL } from "./absolute-url";
import { rememberAndroidVisit } from "./app-launch";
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
  if (reason === "redirect_blocked") return "client.redirect.blocked" as const;
  if (reason === "redirect_changed") return "client.redirect.changed" as const;
  if (reason === "redirect_disabled") return "client.redirect.disabled" as const;
  if (reason === "redirect_manual") return "client.redirect.manual" as const;
  if (reason === "https_response") return "client.bookmarks.httpsResponse" as const;
  if (reason === "request_timeout") return "channel.error.requestTimeout" as const;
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

export type RedirectChoice = boolean | "remember";
export type ConfirmRedirect = (from: string, to: string, entry: string) => Promise<RedirectChoice>;

// Only the first hop can match the fixed entry's saved host. Always rebuild
// requests from the destination origin, never a redirected invitation.
export async function requestLauncherSite<T extends object>(
  path: "open" | "bookmarks", address: string, payload: (address: string) => T,
  confirm?: ConfirmRedirect, signal?: AbortSignal,
) {
  const via: string[] | undefined = confirm ? [] : undefined;
  let rememberRedirect = false;
  let target = address;
  for (;;) {
    const body = payload(target);
    const response = await launcherPost(path, via ? { ...body, via, rememberRedirect: rememberRedirect || undefined } : body, signal);
    signal?.throwIfAborted();
    if (response.status !== 422 || !via || !confirm) return { response, body };
    const result = await response.clone().json();
    signal?.throwIfAborted();
    if (result.detail !== "site_redirect") return { response, body };
    const from = new URL(target);
    const to = typeof result.target === "string" && publicSiteOrigin(result.target);
    if (from.protocol !== "https:" || !to || to !== result.target || to === from.origin || via.includes(to)) {
      throw new Error("redirect_blocked");
    }
    const first = via.length === 0;
    if (!first || result.trusted !== true) {
      const choice = await confirm(from.origin, to, via[0] ?? from.origin);
      if (!choice) throw new DOMException("Cancelled", "AbortError");
      if (first) rememberRedirect = choice === "remember";
    }
    signal?.throwIfAborted();
    via.push(from.origin);
    target = to;
  }
}

export async function openLauncherSite(url: string, signal?: AbortSignal, confirm?: ConfirmRedirect,
  entryURL: (address: string) => string = address => address): Promise<boolean> {
  const complete = debugOperation("launcher", "open");
  let status: number | undefined;
  const timeout = new AbortController();
  let timer = setTimeout(() => timeout.abort(), OPEN_TIMEOUT_MS);
  const confirmWithTimeout: ConfirmRedirect | undefined = confirm && (async (...args) => {
    clearTimeout(timer);
    try { return await confirm(...args); }
    finally { timer = setTimeout(() => timeout.abort(), OPEN_TIMEOUT_MS); }
  });
  const abort = () => timeout.abort();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  try {
    const { response, body } = await requestLauncherSite("open", url, address => ({ url: entryURL(address) }), confirmWithTimeout, timeout.signal);
    signal?.throwIfAborted();
    status = response.status;
    debugEvent("launcher", "open-headers-received", { status });
    const result = await response.json();
    signal?.throwIfAborted();
    if (!response.ok && result.detail === "site_unavailable") {
      if (result.reason === "https_response") throw new Error("https_response");
      if (result.reason === "timeout") throw new Error("site_timeout");
      if (result.reason === "service_unavailable") throw new Error("site_service_unavailable");
    }
    if (!response.ok || typeof result.opened !== "boolean") throw new Error(result.detail);
    if (!result.opened) {
      rememberAndroidVisit(url, body.url);
      location.assign(body.url);
    }
    complete(result.opened ? "window-navigation-accepted" : "browser-navigation-requested", { status });
    return !result.opened || window.piikNativeWindow === "integrated";
  } catch (error) {
    if (signal?.aborted || (!timeout.signal.aborted && error instanceof DOMException && error.name === "AbortError")) complete("cancelled", { status });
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
