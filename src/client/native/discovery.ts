import { debugEvent } from "../lib/debug";
import { isLoopbackHost } from "../lib/absolute-url";
import { clientRuntimePort } from "../lib/app-launch";
import { NATIVE_CLIENT_PORT_START, NATIVE_CLIENT_PORT_END } from "./discovery-ports";
import type { AppReleaseIdentity } from "../lib/release-update";

export interface AppDiscoveryOptions {
  waitForPermission?: boolean;
  port?: number;
  signal?: AbortSignal;
}

export type AppCompatibilityIssue = "app-update" | "site-update" | "domain_update_required";

export interface AppDiscovery {
  health(options?: AppDiscoveryOptions): Promise<(Partial<AppReleaseIdentity> & { managementURL?: string }) | null>;
  connect(options?: AppDiscoveryOptions): Promise<string | null>;
  navigation?(signal?: AbortSignal): Promise<{ url: string; windowNavigation: boolean } | null>;
  compatibilityIssue(error: unknown): AppCompatibilityIssue | null;
}

export function isLoopbackPage(): boolean {
  return isLoopbackHost(window.location.hostname);
}

async function localPermission(): Promise<PermissionStatus | null> {
  if (isLoopbackPage()) return null;
  for (const name of ["loopback-network", "local-network-access"]) {
    try {
      return await navigator.permissions.query({ name: name as PermissionName });
    } catch { /* Older Browsers may expose neither permission name. */ }
  }
  return null;
}

/** The first verified listener wins. The caller can cancel the outstanding probes. */
export async function discoverLocalApp<T>(
  path: "health" | "connect-discovery", read: (body: unknown, port: number) => T,
  { waitForPermission = true, signal, port }: AppDiscoveryOptions,
  compatibilityIssue: AppDiscovery["compatibilityIssue"],
): Promise<T | null> {
  if (signal?.aborted) return null;
  const permission = waitForPermission ? null : await localPermission();
  const launchPort = clientRuntimePort();
  // WebView2 can report prompt while allowing requests to its launcher's listener.
  const launchedWindow = launchPort !== null && window.top === window && window.piikNativeWindow === "integrated";
  if (!waitForPermission && permission && permission.state !== "granted" && !(launchedWindow && permission.state === "prompt")) {
    debugEvent("native", "unavailable", { stage: "permission", permission: permission.state });
    return null;
  }
  if (signal?.aborted) return null;
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  const selectedPort = launchPort ?? port ?? null;
  try {
    const ports = selectedPort === null ? Array.from({
      length: NATIVE_CLIENT_PORT_END - NATIVE_CLIENT_PORT_START + 1,
    }, (_, index) => NATIVE_CLIENT_PORT_START + index) : [selectedPort];
    return await Promise.any(ports.map(async port => {
      const response = await fetch(`http://127.0.0.1:${port}/${path}`, {
        cache: "no-store", signal: controller.signal,
      });
      if (!response.ok) throw new Error("Piik App discovery was not accepted");
      return read(await response.json(), port);
    }));
  } catch (error) {
    if (signal?.aborted) return null;
    const incompatible = error instanceof AggregateError ? error.errors.find(compatibilityIssue) : undefined;
    if (incompatible) throw incompatible;
    debugEvent("native", "unavailable", { stage: "discovery" });
    return null;
  } finally {
    signal?.removeEventListener("abort", abort);
    controller.abort();
  }
}
