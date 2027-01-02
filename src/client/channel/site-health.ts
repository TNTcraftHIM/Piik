import { anySignal } from "../lib/abort-signal";

export const serviceMessages = {
  busy: "channel.siteEntry.tunnelBusy",
  unavailable: "client.bookmarks.serviceUnavailable",
  offline: "client.bookmarks.channelOffline",
} as const;
export type SiteHealth = "responded" | "unreachable" | keyof typeof serviceMessages;

/** A 503 alone cannot distinguish tunnel capacity from a service or upstream failure. */
export async function currentSiteHealth(signal: AbortSignal): Promise<SiteHealth> {
  try {
    const response = await fetch(new URL("/healthz", location.origin), {
      mode: "same-origin", credentials: "omit", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer",
      signal: anySignal([signal, AbortSignal.timeout(5000)]),
    });
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => {});
      const tunnel = response.headers.get("Piik-Tunnel-Status");
      if (response.status === 503 && tunnel === "busy") return "busy";
      // The node has the address, and no App serves it now.
      if (response.status === 404 && tunnel === "offline") return "offline";
      return response.status === 429 || response.status >= 500 ? "unavailable" : "unreachable";
    }
    if (!response.body) return "unreachable";
    const expected = new TextEncoder().encode("piik-channel"), reader = response.body.getReader();
    let offset = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return offset === expected.length ? "responded" : "unreachable";
        for (const byte of value) if (byte !== expected[offset++]) return "unreachable";
      }
    } finally { await reader.cancel(); }
  } catch {
    return "unreachable";
  }
}
