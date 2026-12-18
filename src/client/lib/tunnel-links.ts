import { absoluteURL, isLoopbackHost } from "./absolute-url";

/** A page the tunnel's operator links from every page the tunnel serves, under the title they give it. */
export interface TunnelLink { url: URL; title: string }

/** What the invitation tunnel that served this page says of itself: its domain, and its operator's pages.
 *  An unreadable block says nothing. A page that is not HTTPS (or HTTP on this device), or whose address carries
 *  credentials, is left out; a page without a title is named by its host; fields this page does not know are ignored. */
export function tunnelLinks(source: string | null | undefined = document.getElementById("piik-tunnel")?.textContent):
  { domain?: string; links: TunnelLink[] } {
  let value: unknown;
  try { value = source ? JSON.parse(source) : undefined; } catch { value = undefined; }
  const { tunnelDomain, links } = (value !== null && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return {
    domain: typeof tunnelDomain === "string" && tunnelDomain || undefined,
    links: Array.isArray(links) ? links.flatMap((link: unknown) => {
      const { url: href, title } = (link !== null && typeof link === "object" ? link : {}) as Record<string, unknown>;
      const url = typeof href === "string" ? absoluteURL(href) : null;
      if (!url || url.username || url.password) return [];
      if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) return [];
      return [{ url, title: typeof title === "string" && title || url.host }];
    }) : [],
  };
}
