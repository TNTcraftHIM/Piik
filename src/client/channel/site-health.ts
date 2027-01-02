import { abortable, anySignal } from "../lib/abort-signal";

export const serviceMessages = {
  busy: "channel.siteEntry.tunnelBusy",
  unavailable: "client.bookmarks.serviceUnavailable",
  offline: "client.bookmarks.channelOffline",
} as const;
export type SiteHealth = "responded" | "unreachable" | keyof typeof serviceMessages;

// Connection help and the manual check can be open together. Never reuse a completed probe.
let pending: { controller: AbortController; result: Promise<SiteHealth>; readers: number } | undefined;
export async function currentSiteHealth(signal: AbortSignal): Promise<SiteHealth> {
  if (signal.aborted) return "unreachable";
  if (!pending) {
    const controller = new AbortController();
    const result = probe(controller.signal).finally(() => {
      if (pending?.controller === controller) pending = undefined;
    });
    pending = { controller, result, readers: 0 };
  }
  const request = pending;
  request.readers++;
  const release = () => {
    if (--request.readers === 0 && pending === request) {
      pending = undefined;
      request.controller.abort();
    }
  };
  signal.addEventListener("abort", release, { once: true });
  try { return await abortable(request.result, signal); }
  catch { return "unreachable"; }
  finally { signal.removeEventListener("abort", release); }
}

async function probe(signal: AbortSignal): Promise<SiteHealth> {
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
