import { useEffect, useRef, useState } from "react";
import type { AppDiscovery } from "../../native/discovery";
import { clientNavigationURL } from "../../lib/app-launch";
import type { AppConnectionIssue } from "../../ui/diagnosis";
import { Btn } from "./primitives";

interface NavigationAttempt { controller: AbortController; popup: Window }
export type AppNavigationIssue = "unsupported" | "popup-blocked" | AppConnectionIssue;

/** Navigation asks the local launcher to confirm a destination; it never approves a site. */
export function OpenInClient({ discovery, targetURL, port, active, onIssue }: {
  discovery: AppDiscovery; targetURL: string; port?: number; active: boolean;
  onIssue: (issue: AppNavigationIssue | null) => void;
}) {
  const [busy, setBusy] = useState(false);
  const pending = useRef<NavigationAttempt | null>(null);
  useEffect(() => {
    const cancel = () => {
      pending.current?.controller.abort(); pending.current?.popup.close(); pending.current = null;
    };
    setBusy(false);
    return cancel;
  }, [active, discovery, port, targetURL]);

  async function open(): Promise<void> {
    if (!active || pending.current) return;
    onIssue(null);
    // The launcher can restart on another port. Reserve a tab in each click before rediscovering it.
    const popup = window.open("about:blank", "_blank");
    if (!popup) { onIssue("popup-blocked"); return; }
    popup.opener = null;
    const attempt = { controller: new AbortController(), popup };
    pending.current = attempt;
    popup.addEventListener("pagehide", () => {
      if (pending.current !== attempt) return;
      pending.current = null;
      attempt.controller.abort();
      setBusy(false);
    }, { once: true, signal: attempt.controller.signal });
    setBusy(true);
    try {
      const result = await discovery.navigation?.(attempt.controller.signal, port);
      if (pending.current !== attempt || attempt.controller.signal.aborted) return;
      if (!result) { onIssue("unavailable"); return; }
      if (!result.windowNavigation) { onIssue("unsupported"); return; }
      if (!popup.closed) popup.location.replace(clientNavigationURL(result.url, targetURL));
      // After navigation, the local confirmation page owns this tab.
      pending.current = null;
      setBusy(false);
    } catch (error) {
      if (pending.current === attempt && !attempt.controller.signal.aborted)
        onIssue(discovery.compatibilityIssue(error) ?? "unavailable");
    } finally {
      attempt.controller.abort();
      if (pending.current === attempt) {
        popup.close();
        pending.current = null;
        setBusy(false);
      }
    }
  }

  return <Btn title="client.connect.openInClient" cap="client.connect.openInClient"
    disabled={busy} busy={busy} onClick={() => void open()} />;
}
