import type {} from "../ui/document-active";
import { useEffect, useState } from "react";
import { z } from "zod";
import type { CopyKey } from "../ui/copy";
import { launcherPost } from "./launcher-request";

const redirectsEnabled = "piik:launcher:redirects-enabled";
const redirectSchema = z.object({ enabled: z.boolean(), hosts: z.record(z.string(), z.string()) });
export type RedirectSettings = z.infer<typeof redirectSchema>;
export type RedirectChange = { enabled: boolean } | { entry: string; host: string };

async function parseSettings(response: Response) {
  if (!response.ok) throw new Error();
  return redirectSchema.parse(await response.json());
}

export async function refreshRedirects(signal: AbortSignal, change?: RedirectChange) {
  const load = () => fetch("/api/app-launcher/redirects", { cache: "no-store", signal }).then(parseSettings);
  // A lost reply does not tell us whether the App saved the change. Read once, never replay it.
  const next = await (change ? launcherPost("redirects", change).then(parseSettings).catch(load) : load());
  if (next.enabled && !signal.aborted) window.dispatchEvent(new Event(redirectsEnabled));
  return next;
}

// Alt+Tab can activate the Windows frame before WebView2 receives focus.
export function watchLauncherFocus(refresh: () => void) {
  const activate = () => { if (window.piikNativeActive) refresh(); };
  const focus = () => { if (window.piikNativeActive === undefined) refresh(); };
  window.addEventListener("piik-window-activity", activate);
  window.addEventListener("focus", focus);
  return () => {
    window.removeEventListener("piik-window-activity", activate);
    window.removeEventListener("focus", focus);
  };
}

export function useSiteEntryError(initial?: CopyKey) {
  const [error, setError] = useState(initial);
  useEffect(() => {
    if (error !== "client.redirect.disabled") return;
    const clear = () => setError(undefined);
    const read = new AbortController();
    // Another window can enable redirects in the same App profile.
    const unwatch = watchLauncherFocus(() => { void refreshRedirects(read.signal).catch(() => {}); });
    window.addEventListener(redirectsEnabled, clear);
    return () => {
      unwatch();
      read.abort();
      window.removeEventListener(redirectsEnabled, clear);
    };
  }, [error]);
  return [error, setError] as const;
}
