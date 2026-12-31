import { PRODUCT_VERSION } from "../src/client/channel/product-version";
import { act, createElement, useEffect, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NATIVE_CLIENT_PORT_START, NATIVE_CLIENT_PORT_END } from "../src/client/native/discovery-ports";
import { ChannelApp, channelAppDiscovery, discoverChannelAppHealth, nativeConnectionMetricsSchema } from "../src/client/channel/app-link";
import { collectNativeConnectionMetrics, type NativeMetricSamples } from "../src/client/channel/native-connection-metrics";
import { HostRemoteControl } from "../src/client/components/living/HostRemoteControl";
import { secondaryMetrics } from "../src/client/components/living/Metrics";
import { QUALITY_PROFILES } from "../src/client/media/quality";
import { takeClientLaunchBootstrap } from "../src/client/lib/app-launch";
import { exportBrowserDebug } from "../src/client/lib/debug";
import { setCopy, t } from "../src/client/ui/copy";

import { nativeCaptureTargetSchema, nativeVideoCodecSchema, nativeVoiceShortcutsReportSchema, remoteControlStateSchema } from "../src/client/native/wire";
import { mountReactDOM } from "./fixtures/react-dom";

vi.mock("../src/client/components/living/FloatingPanel", () => ({
  FloatingPanel: ({ children, onOpenChange }: { children: ReactNode; onOpenChange: (open: boolean, owner: Document) => void }) => {
    useEffect(() => { onOpenChange(true, document); }, [onOpenChange]);
    return children;
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("Native metrics preserve nullable measurements and omit unscoped response fields", () => {
  const id = crypto.randomUUID();
  const value = { sessionId: id, bindingId: id, connections: [{ pairId: id, connectionId: id, peerId: id,
    sampleTimestampMs: null, ageMs: null, rttMs: null, bweBps: null,
    streams: [{ flowId: id, publicationId: id, selected: false, direction: "receive", media: "audio",
      outputId: null, mid: "sound", rid: null, codec: null, sampleTimestampMs: 500, ageMs: 20, bytes: 100, packets: 2,
      rttMs: null, lossFraction: null, jitterMs: null }] }] };
  expect(nativeConnectionMetricsSchema.parse(value)).toEqual(value);
  const connection = value.connections[0];
  expect(nativeConnectionMetricsSchema.parse({ ...value, address: "private", connections: [{
    ...connection, address: "private", streams: [{ ...connection.streams[0], address: "private" }],
  }] })).toEqual(value);
  expect(nativeConnectionMetricsSchema.safeParse({ ...value, connections: [{ ...value.connections[0], streams: [
    { ...value.connections[0].streams[0], sampleTimestampMs: -1 },
  ] }] }).success).toBe(false);
  expect(nativeConnectionMetricsSchema.safeParse({ ...value, connections: [{ ...value.connections[0], streams: [
    { ...value.connections[0].streams[0], outputId: undefined },
  ] }] }).success).toBe(false);
});

it("discovers the room App independently of v10 media control and checks health after approval", async () => {
  vi.stubGlobal("window", { setTimeout, clearTimeout, location: new URL("https://channel.example/") });
  let approved = false;
  vi.stubGlobal("fetch", vi.fn(async (raw: string) => {
    const url = new URL(raw), port = Number(url.port);
    if (port === NATIVE_CLIENT_PORT_START) return Response.json({ service: "piik-client", protocol: 10, port });
    if (port !== NATIVE_CLIENT_PORT_START + 1) throw new TypeError("No listener");
    const identity = { service: "piik-app", ...PRODUCT_VERSION, port };
    if (url.pathname === "/connect-discovery") return Response.json({ ...identity, connectURL: `http://127.0.0.1:${port}/app` });
    return approved ? Response.json({ ...identity, token: "instance-token", version: "v3.0.0-beta.78",
      revision: "5c15f54d", packageTarget: "windows-x64" }) : new Response(null, { status: 403 });
  }));
  await expect(channelAppDiscovery.connect()).resolves.toBe(`http://127.0.0.1:${NATIVE_CLIENT_PORT_START + 1}/app?site=https%3A%2F%2Fchannel.example`);
  await expect(discoverChannelAppHealth().catch(channelAppDiscovery.compatibilityIssue)).resolves.toBe("app-update");
  approved = true;
  await expect(discoverChannelAppHealth()).resolves.toMatchObject({ ...PRODUCT_VERSION, port: NATIVE_CLIENT_PORT_START + 1, token: "instance-token" });
  const report = JSON.parse(await exportBrowserDebug());
  expect(report.events.findLast((entry: { event: string }) => entry.event === "app-build")?.details)
    .toEqual({ version: "v3.0.0-beta.78", revision: "5c15f54d", packageTarget: "windows-x64" });
});

it("uses an explicit non-secret App port outside the default scan range", async () => {
  const page = { setTimeout, clearTimeout, location: new URL("https://channel.example/?piik-app-port=48995#piik-app=1"),
    history: { state: null, replaceState: vi.fn() } };
  vi.stubGlobal("window", page);
  const bootstrap = await import("../src/client/lib/app-launch");
  bootstrap.takeClientLaunchBootstrap();
  try {
    const fetcher = vi.fn(async () => Response.json({ service: "piik-app", ...PRODUCT_VERSION, port: 48995, token: "instance-token" }));
    vi.stubGlobal("fetch", fetcher);
    await expect(discoverChannelAppHealth()).resolves.toMatchObject({ port: 48995 });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledWith("http://127.0.0.1:48995/health", expect.anything());
    expect(page.history.replaceState).toHaveBeenCalledWith(null, "", "/");
  } finally {
    page.location = new URL("https://channel.example/#piik-app=1");
    bootstrap.takeClientLaunchBootstrap();
  }
});

describe("current App discovery", () => {
  it.each([true, false])("targets the selected App without falling back or changing the tab's launch port (available=%s)", async available => {
    const location = new URL("https://site.example/?piik-app-port=39721#piik-app=1");
    vi.stubGlobal("window", { location, history: { replaceState: vi.fn() } });
    vi.stubGlobal("navigator", { permissions: { query: async () => ({ state: "granted" }) } });
    const fetcher = vi.fn(async (input: string) => {
      const port = Number(new URL(input).port);
      if (port === 39722 && !available) throw new TypeError("No listener");
      return Response.json({ service: "piik-app", ...PRODUCT_VERSION, port, token: "fixture-token",
        windowNavigation: true, connectURL: `http://127.0.0.1:${port}/app` });
    });
    vi.stubGlobal("fetch", fetcher);
    takeClientLaunchBootstrap();
    try {
      const health = await channelAppDiscovery.health({ waitForPermission: false, port: 39722 });
      const navigation = await channelAppDiscovery.navigation!(undefined, 39722);
      await expect(discoverChannelAppHealth()).resolves.toMatchObject({ port: 39721 });
      expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
        "http://127.0.0.1:39722/health", "http://127.0.0.1:39722/connect-discovery", "http://127.0.0.1:39721/health",
      ]);
      expect(health?.managementURL ?? null).toBe(available ? "http://127.0.0.1:39722/app" : null);
      expect(navigation).toEqual(available ? { url: "http://127.0.0.1:39722/app", windowNavigation: true } : null);
    } finally {
      location.search = "";
      takeClientLaunchBootstrap();
    }
  });

  it.each([
    { windowKind: "browser", launched: true, state: "prompt", port: 39721 },
    { windowKind: "child", launched: true, state: "prompt", port: 39721 },
    { windowKind: "main", launched: false, state: "prompt", port: 39721 },
    { windowKind: "main", launched: true, state: "denied", port: 39721 },
    { windowKind: "main", launched: true, state: "prompt", port: 39722 },
    { windowKind: "main", launched: true, state: "denied", port: 39722 },
  ])("skips passive discovery in $windowKind with launched=$launched and permission=$state ($port)", async ({ windowKind, launched, state, port }) => {
    const location = new URL("https://site.example/#piik-app=1");
    if (launched) location.searchParams.set("piik-app-port", "39721");
    const page = { location, history: { replaceState: vi.fn() }, piikNativeWindow: windowKind === "browser" ? undefined : "integrated" };
    Object.assign(page, { top: windowKind === "child" ? {} : page });
    vi.stubGlobal("window", page);
    vi.stubGlobal("navigator", { permissions: { query: async () => ({ state }) } });
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    takeClientLaunchBootstrap();
    try {
      await expect(discoverChannelAppHealth({ waitForPermission: false, port })).resolves.toBeNull();
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      location.search = "";
      takeClientLaunchBootstrap();
    }
  });

  it("waits for the selected App while WebView2 still reports prompt", async () => {
    vi.useFakeTimers();
    const location = new URL("https://site.example/?piik-app-port=39721#piik-app=1");
    const page = { location, setTimeout, clearTimeout, history: { replaceState: vi.fn() }, piikNativeWindow: "integrated" };
    Object.assign(page, { top: page });
    vi.stubGlobal("window", page);
    vi.stubGlobal("navigator", { permissions: { query: async () => ({ state: "prompt" }) } });
    let respond!: (response: Response) => void;
    const fetcher = vi.fn((_url: string, { signal }: { signal: AbortSignal }) => new Promise<Response>((resolve, reject) => {
      respond = resolve;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    vi.stubGlobal("fetch", fetcher);
    takeClientLaunchBootstrap();
    try {
      const health = discoverChannelAppHealth({ waitForPermission: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(fetcher).toHaveBeenCalledExactlyOnceWith("http://127.0.0.1:39721/health", expect.anything());
      await vi.advanceTimersByTimeAsync(12_000);
      expect(fetcher.mock.calls[0][1].signal.aborted).toBe(false);
      respond(Response.json({ service: "piik-app", ...PRODUCT_VERSION, port: 39721, token: "fixture-token" }));
      await expect(health).resolves.toMatchObject({ port: 39721 });
      expect(fetcher.mock.calls[0][1].signal.aborted).toBe(true);
    } finally {
      location.search = "";
      takeClientLaunchBootstrap();
    }
  });

  const health = { service: "piik-app", ...PRODUCT_VERSION, port: NATIVE_CLIENT_PORT_START, token: "fixture-token" };

  it("discovers with caller cancellation when AbortSignal.any is unavailable", async () => {
    vi.stubGlobal("AbortSignal", class extends AbortSignal { static override any = undefined!; });
    vi.stubGlobal("window", { setTimeout, clearTimeout, location: new URL("http://127.0.0.1:8787/") });
    const fetcher = vi.fn(async (url: string) => {
      if (new URL(url).port !== String(health.port)) throw new TypeError("No listener");
      return new Response(JSON.stringify(health));
    });
    vi.stubGlobal("fetch", fetcher);
    await expect(discoverChannelAppHealth({ signal: new AbortController().signal })).resolves.toMatchObject({ port: health.port });
    expect(fetcher).toHaveBeenCalled();
  });

  it("discovers only a local approval page without opening native control", async () => {
    vi.stubGlobal("window", { setTimeout, clearTimeout, location: new URL("https://piik.example/r/9527") });
    const socket = vi.fn();
    vi.stubGlobal("WebSocket", socket);
    const local = `http://127.0.0.1:${health.port}/app`;
    const fetcher = vi.fn(async (url: string) => url === `http://127.0.0.1:${health.port}/connect-discovery`
      ? Response.json({ ...health, connectURL: local })
      : new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetcher);
    await expect(channelAppDiscovery.connect()).resolves.toBe(`${local}?site=https%3A%2F%2Fpiik.example`);
    expect(fetcher.mock.calls.every(([url]) => url.endsWith("/connect-discovery"))).toBe(true);
    expect(socket).not.toHaveBeenCalled();
  });

  it("waits for a consistent launcher address when an earlier response reports another port", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { setTimeout, clearTimeout, location: new URL("https://piik.example/") });
    const laterPort = health.port + 1;
    const local = `http://127.0.0.1:${laterPort}/app`;
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      const port = Number(new URL(input).port);
      if (port === health.port) return Response.json({ ...health, connectURL: `http://127.0.0.1:${laterPort + 1}/app` });
      if (port !== laterPort) return new Response(null, { status: 404 });
      await new Promise(resolve => setTimeout(resolve, 10));
      return Response.json({ ...health, port, connectURL: local });
    }));
    const approval = channelAppDiscovery.connect();
    await vi.advanceTimersByTimeAsync(10);
    await expect(approval).resolves.toBe(`${local}?site=https%3A%2F%2Fpiik.example`);
  });

  it.each([
    "https://untrusted.example/app", `http://localhost:${health.port}/app`, `http://127.0.0.1:${health.port}/other`,
    `http://user@127.0.0.1:${health.port}/app`, `http://127.0.0.1:${health.port}/app?site=https://other.example`,
  ])("rejects an unsafe App approval address: %s", async (connectURL) => {
    vi.stubGlobal("window", { setTimeout, clearTimeout, location: new URL("https://piik.example/") });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url === `http://127.0.0.1:${health.port}/connect-discovery`
      ? new Response(JSON.stringify({ ...health, connectURL })) : new Response(null, { status: 404 })));
    await expect(channelAppDiscovery.connect()).resolves.toBeNull();
  });

  it.each([false, true])("cancels the whole approval scan with its caller (permission prompt: %s)", async prompting => {
    vi.stubGlobal("AbortSignal", class extends AbortSignal { static override any = undefined!; });
    vi.stubGlobal("window", { setTimeout, clearTimeout, location: new URL("https://piik.example/") });
    if (prompting) vi.stubGlobal("navigator", { permissions: {
      query: vi.fn().mockResolvedValue(Object.assign(new EventTarget(), { state: "prompt" })),
    } });
    const signals: AbortSignal[] = [];
    vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      const signal = init.signal!;
      signals.push(signal);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    })));
    const controller = new AbortController();
    const result = channelAppDiscovery.connect({ signal: controller.signal });
    await vi.waitFor(() => expect(signals).toHaveLength(NATIVE_CLIENT_PORT_END - NATIVE_CLIENT_PORT_START + 1));
    controller.abort();
    await expect(result).resolves.toBeNull();
    expect(signals).toHaveLength(NATIVE_CLIENT_PORT_END - NATIVE_CLIENT_PORT_START + 1);
    expect(signals.every(signal => signal.aborted)).toBe(true);
  });

  it.each(["prompt", "denied"] as const)("does not hold Viewer reception for %s permission and observes a later grant", async (state) => {
    vi.stubGlobal("window", { setTimeout, clearTimeout, location: { hostname: "piik.example" } });
    const query = vi.fn().mockResolvedValue({ state });
    vi.stubGlobal("navigator", { permissions: { query } });
    const fetcher = vi.fn(async () => new Response(JSON.stringify(health)));
    vi.stubGlobal("fetch", fetcher);
    const socket = vi.fn();
    vi.stubGlobal("WebSocket", socket);

    await expect(discoverChannelAppHealth({ waitForPermission: false })).resolves.toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
    expect(socket).not.toHaveBeenCalled();
    query.mockResolvedValue({ state: "granted" });
    await expect(discoverChannelAppHealth({ waitForPermission: false })).resolves.toMatchObject({ port: health.port });
  });

  it("lets the explicit discovery request prompt for local access without a permission preflight", async () => {
    vi.stubGlobal("window", { setTimeout, clearTimeout, location: { hostname: "piik.example" } });
    const query = vi.fn().mockResolvedValue(Object.assign(new EventTarget(), { state: "prompt" }));
    vi.stubGlobal("navigator", { permissions: { query } });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(health))));
    await expect(discoverChannelAppHealth()).resolves.toMatchObject({ port: health.port });
    expect(query).not.toHaveBeenCalled();
  });

  it.each(["localhost", "127.0.0.1", "[::1]"])("keeps App Local reception on %s available without cross-address-space consent", async (hostname) => {
    vi.stubGlobal("window", { setTimeout, clearTimeout, location: { hostname } });
    const query = vi.fn().mockResolvedValue({ state: "prompt" });
    vi.stubGlobal("navigator", { permissions: { query } });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(health))));
    await expect(discoverChannelAppHealth({ waitForPermission: false })).resolves.toMatchObject({ port: health.port });
    expect(query).not.toHaveBeenCalled();
  });

  it("uses the older combined permission when split permission is unsupported", async () => {
    vi.stubGlobal("window", { setTimeout, clearTimeout, location: { hostname: "piik.example" } });
    const query = vi.fn().mockRejectedValueOnce(new TypeError("Unsupported permission"))
      .mockResolvedValue({ state: "prompt" });
    vi.stubGlobal("navigator", { permissions: { query } });
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    await expect(discoverChannelAppHealth({ waitForPermission: false })).resolves.toBeNull();
    expect(query).toHaveBeenLastCalledWith({ name: "local-network-access" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([undefined, { query: vi.fn().mockRejectedValue(new TypeError("Unsupported permission")) }])(
    "retains ordinary discovery when local permissions cannot be queried",
    async (permissions) => {
      vi.stubGlobal("window", { setTimeout, clearTimeout, location: { hostname: "piik.example" } });
      vi.stubGlobal("navigator", { permissions });
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(health))));
      await expect(discoverChannelAppHealth({ waitForPermission: false })).resolves.toMatchObject({ port: health.port });
    },
  );

  it("prefers a compatible App on a later port after observing an incompatible App", async () => {
    vi.stubGlobal("window", { setTimeout, clearTimeout, location: new URL("https://piik.example/") });
    const fetcher = vi.fn(async (url: string) => {
      const port = Number(new URL(url).port);
      return new Response(JSON.stringify({ ...health, port,
        major: port === health.port ? health.major + 1 : health.major,
      }));
    });
    vi.stubGlobal("fetch", fetcher);
    await expect(discoverChannelAppHealth()).resolves.toMatchObject({
      ...PRODUCT_VERSION, port: NATIVE_CLIENT_PORT_START + 1,
      managementURL: `http://127.0.0.1:${NATIVE_CLIENT_PORT_START + 1}/app`,
    });
    expect(fetcher).toHaveBeenCalledTimes(NATIVE_CLIENT_PORT_END - NATIVE_CLIENT_PORT_START + 1);
  });

  it("keeps discovery alive while local access takes longer than 400 ms", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { setTimeout, clearTimeout, location: new URL("https://piik.example/") });
    vi.stubGlobal("fetch", vi.fn(async (url: string, options: RequestInit) => {
      if (new URL(url).port !== String(health.port)) throw new TypeError("No listener");
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 1_500);
        options.signal!.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
      });
      return new Response(JSON.stringify(health));
    }));
    const discovery = discoverChannelAppHealth();
    await vi.advanceTimersByTimeAsync(1_500);
    await expect(discovery).resolves.toMatchObject({ port: health.port });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("accepts a late valid listener while the remaining ports have refused", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { location: new URL("https://piik.example/") });
    let respond!: (response: Response) => void;
    vi.stubGlobal("fetch", (url: string, options: RequestInit) => {
      if (Number(new URL(url).port) !== health.port) return Promise.reject(new TypeError("No listener"));
      return new Promise<Response>((resolve, reject) => {
        respond = resolve;
        options.signal!.addEventListener("abort", () => reject(options.signal!.reason), { once: true });
      });
    });
    const discovery = discoverChannelAppHealth();
    await vi.advanceTimersByTimeAsync(12_000);
    respond(Response.json(health));
    await expect(discovery).resolves.toMatchObject({ port: health.port });
  });

  it("finds a later App without waiting for a silent port and aborts the unused probe", async () => {
    vi.stubGlobal("window", { setTimeout, clearTimeout, location: new URL("https://piik.example/") });
    let silentSignal: AbortSignal | undefined;
    vi.stubGlobal("fetch", vi.fn(async (url: string, options: RequestInit) => {
      const port = Number(new URL(url).port);
      if (port === health.port) {
        silentSignal = options.signal!;
        return new Promise<Response>((_resolve, reject) => {
          silentSignal!.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        });
      }
      if (port !== health.port + 1) throw new TypeError("No listener");
      return new Response(JSON.stringify({ ...health, port }));
    }));
    await expect(discoverChannelAppHealth()).resolves.toMatchObject({ port: health.port + 1 });
    expect(silentSignal?.aborted).toBe(true);
  });

  it("finishes an unsuccessful scan when every discovery port rejects", async () => {
    vi.stubGlobal("window", { location: new URL("https://piik.example/") });
    const fetcher = vi.fn().mockRejectedValue(new TypeError("No listener"));
    vi.stubGlobal("fetch", fetcher);
    await expect(discoverChannelAppHealth()).resolves.toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(NATIVE_CLIENT_PORT_END - NATIVE_CLIENT_PORT_START + 1);
  });

  it("discovers the App from a hosted page on Browsers that reject the address-space hint", async () => {
    vi.stubGlobal("window", { setTimeout, clearTimeout, location: new URL("https://piik.example/") });
    vi.stubGlobal("navigator", { permissions: { query: vi.fn().mockResolvedValue({ state: "granted" }) } });
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      if ("targetAddressSpace" in init) throw new TypeError("Unsupported IPAddressSpace");
      return Response.json(health);
    });
    vi.stubGlobal("fetch", fetcher);
    await expect(discoverChannelAppHealth({ port: health.port })).resolves.toMatchObject({ port: health.port });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls[0][0]).toBe(`http://127.0.0.1:${health.port}/health`);
  });

  it.each([[-1, "app-update"], [1, "site-update"]] as const)("reports an App major offset of %s before reading approval data", async (offset, issue) => {
    vi.stubGlobal("window", { setTimeout, clearTimeout, location: new URL("http://127.0.0.1/") });
    vi.stubGlobal("fetch", vi.fn(async (input: string) => Response.json({
      service: "piik-app", major: PRODUCT_VERSION.major + offset, minor: PRODUCT_VERSION.minor,
      port: Number(new URL(input).port), token: { format: "different-version" },
    })));
    await expect(channelAppDiscovery.health().catch(channelAppDiscovery.compatibilityIssue)).resolves.toBe(issue);
    await expect(channelAppDiscovery.connect().catch(channelAppDiscovery.compatibilityIssue)).resolves.toBe(issue);
    await expect(channelAppDiscovery.navigation!().catch(channelAppDiscovery.compatibilityIssue)).resolves.toBe(issue);
  });

  it.each(["health", "connect"] as const)("identifies the public 2.x App through %s without using its control protocol", async method => {
    vi.stubGlobal("window", { setTimeout, clearTimeout, location: new URL("http://127.0.0.1/") });
    vi.stubGlobal("fetch", vi.fn(async (input: string) => Response.json({
      service: "piik-client", protocol: 10, port: Number(new URL(input).port), instanceToken: "fixture-token",
    })));
    await expect(channelAppDiscovery[method]().catch(channelAppDiscovery.compatibilityIssue)).resolves.toBe("app-update");
  });

  it("accepts newer App minors and ignores additional discovery fields", async () => {
    vi.stubGlobal("window", { setTimeout, clearTimeout, location: new URL("http://127.0.0.1/") });
    const minor = PRODUCT_VERSION.minor + 1;
    const origin = "http://127.0.0.1:" + health.port;
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      if (new URL(input).port !== String(health.port)) throw new TypeError("No fixture App");
      return Response.json({ ...health, minor, connectURL: origin + "/app", windowNavigation: true, extra: { ignored: true } });
    }));
    await expect(channelAppDiscovery.health()).resolves.toEqual({ ...health, minor, windowNavigation: true, managementURL: origin + "/app" });
    await expect(channelAppDiscovery.connect()).resolves.toBe(origin + "/app?site=http%3A%2F%2F127.0.0.1");
    await expect(channelAppDiscovery.navigation!()).resolves.toEqual({ url: origin + "/app", windowNavigation: true });
  });

  it("treats denied, absent and malformed endpoints as ordinary Browser-only operation", async () => {
    vi.stubGlobal("window", { setTimeout, clearTimeout, location: new URL("https://piik.example/") });
    const malformed = [
      { ...health, service: "another-service" },
      { ...health, service: "piik-client", protocol: "10" },
      { ...health, service: "piik-client", protocol: 10, port: NATIVE_CLIENT_PORT_END },
      { ...health, major: String(PRODUCT_VERSION.major) },
      { ...health, minor: undefined },
      { ...health, token: 42 },
      { ...health, token: undefined },
      { ...health, major: PRODUCT_VERSION.major + 1, port: NATIVE_CLIENT_PORT_END },
    ];
    let responseIndex = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      const body = malformed[responseIndex++];
      if (body) return new Response(JSON.stringify(body));
      if (responseIndex % 2 === 0) return new Response(null, { status: 403 });
      throw new TypeError("Network unavailable");
    }));
    await expect(discoverChannelAppHealth()).resolves.toBeNull();
  });
});

describe("Native capture and input schemas", () => {
  it("requires a non-empty controlled App platform in remote-control state while allowing future platforms", () => {
    const state = { mode: "off", requests: [] };
    expect(remoteControlStateSchema.safeParse(state).success).toBe(false);
    for (const platform of ["windows", "darwin", "linux", "android"]) {
      expect(remoteControlStateSchema.parse({ ...state, platform })).toMatchObject({ platform });
    }
    for (const platform of ["", 42]) {
      expect(remoteControlStateSchema.safeParse({ ...state, platform }).success).toBe(false);
    }
  });

  it("shows OS-specific stop guidance only for known desktop platforms and neutral copy otherwise", async () => {
    setCopy({ lang: "en" });
    const { root } = mountReactDOM();
    const body = document.createElement("body");
    Object.assign(document, { body });
    const render = async (platform: string, shortcut?: { stopShortcut: number | null; stopShortcutLabel?: string }) => {
      await act(() => root.render(createElement(HostRemoteControl, { id: "remote",
        mode: "room",
        platform,
        requests: [],
        decisions: { decide: vi.fn(async () => {}), errorFor: () => undefined, isPending: () => false },
        onPolicy: vi.fn(async () => {}),
        ...(shortcut && { ...shortcut, onShortcut: vi.fn() }),
      })));
      return body.textContent ?? "";
    };
    try {
      const windows = await render("windows");
      expect(windows).toContain(t("en", "remote.shortcut"));
      expect(windows).toContain("Ctrl + Alt + F10");
      expect(windows).not.toContain("Ctrl + Option + F10");
      expect(windows).not.toContain(t("en", "remote.panelStop"));

      const darwin = await render("darwin");
      expect(darwin).toContain(t("en", "remote.shortcut"));
      expect(darwin).toContain("Ctrl + Option + F10");
      expect(darwin).not.toContain("Ctrl + Alt + F10");
      expect(darwin).not.toContain(t("en", "remote.panelStop"));

      const linux = await render("linux");
      expect(linux).toContain(t("en", "remote.linuxStop"));
      expect(linux).not.toContain("Ctrl + Alt + F10");
      expect(linux).not.toContain("Ctrl + Option + F10");
      expect(linux).not.toContain(t("en", "remote.panelStop"));

      for (const platform of ["android", "future_os"]) {
        const neutral = await render(platform);
        expect(neutral).toContain(t("en", "remote.panelStop"));
        expect(neutral).not.toContain("Ctrl + Alt + F10");
        expect(neutral).not.toContain("Ctrl + Option + F10");
        expect(neutral).not.toContain(t("en", "remote.shortcut"));
        expect(neutral).not.toContain(t("en", "remote.linuxStop"));
      }

      const configurable = await render("future_os", { stopShortcut: 10, stopShortcutLabel: "Meta + Shift + F10" });
      expect(configurable).toContain("Meta + Shift + F10");
      const options = Array.from(body.getElementsByTagName("option"), option => option.textContent);
      expect(options).toContain("F10");
      expect(options.every(label => /^F\d+$/.test(label ?? ""))).toBe(true);

      const unbound = await render("future_os", { stopShortcut: null });
      expect(unbound).toContain(t("en", "remote.panelStop"));
    } finally {
      await act(() => root.unmount());
      setCopy({ lang: "zh" });
    }
  });

  it("requires a working stop shortcut before enabling Ask unless the App checks it on approval", async () => {
    const { root, dispatch } = mountReactDOM();
    const body = document.createElement("body");
    Object.assign(document, { body });
    try {
      for (const [deferred, succeeds] of [[undefined, false], [undefined, true], [true, false]] as const) {
        const calls: string[] = [];
        const onShortcut = async (key: number) => {
          calls.push("register");
          return { key, available: succeeds };
        };
        await act(() => root.render(createElement(HostRemoteControl, { id: "remote",
          key: String(deferred) + String(succeeds), mode: "off", platform: "windows",
          askBeforePermission: deferred, requests: [], onShortcut,
          decisions: { decide: vi.fn(async () => {}), errorFor: () => undefined, isPending: () => false },
          onPolicy: async mode => { calls.push(mode); },
        })));
        const toggle = Array.from(body.getElementsByTagName("button")).find(item => item.getAttribute("role") === "switch");
        await act(() => dispatch("click", toggle!));
        expect(calls).toEqual(deferred ? ["ask"] : succeeds ? ["register", "ask"] : ["register"]);
      }
    } finally {
      await act(() => root.unmount());
    }
  });

  it("shows macOS Accessibility permission guidance when changing the stop shortcut rejects with input_permission_required on darwin", async () => {
    setCopy({ lang: "en" });
    const { root, dispatch } = mountReactDOM();
    const body = document.createElement("body");
    Object.assign(document, { body });
    try {
      for (const [platform, errorCode, expectedKey, unexpectedKey] of [
        ["darwin", "input_permission_required", "remote.macPermission", "remote.shortcutFailed"],
        ["darwin", "input_shortcut_unavailable", "remote.shortcutFailed", "remote.macPermission"],
        ["windows", "input_permission_required", "remote.shortcutFailed", "remote.macPermission"],
      ] as const) {
        const onShortcut = vi.fn(async () => { throw new Error(errorCode); });
        await act(() => root.render(createElement(HostRemoteControl, { id: "remote",
          key: `${platform}-${errorCode}`,
          mode: "off",
          platform,
          requests: [],
          decisions: { decide: vi.fn(async () => {}), errorFor: () => undefined, isPending: () => false },
          onPolicy: vi.fn(async () => {}),
          stopShortcut: 10, onShortcut,
        })));
        const select = body.getElementsByTagName("select")[0];
        expect(select).toBeDefined();
        await act(async () => {
          Object.assign(select!, { value: "9" });
          dispatch("change", select);
        });
        expect(onShortcut).toHaveBeenCalledWith(9);
        expect(body.textContent ?? "").toContain(t("en", expectedKey));
        expect(body.textContent ?? "").not.toContain(t("en", unexpectedKey));
      }
    } finally {
      await act(() => root.unmount());
      setCopy({ lang: "zh" });
    }
  });

  it("uses one controller identity in the current source approval view", () => {
    const request = { id: "a".repeat(32), peerId: crypto.randomUUID(), state: "pending" };
    const view = { mode: "ask", platform: "windows", requests: [request], simultaneous: true, gamepad: false };
    expect(remoteControlStateSchema.parse(view)).toEqual(view);
    const endpointId = request.peerId.replaceAll("-", "");
    expect(remoteControlStateSchema.parse({ ...view, requests: [{ ...request, endpointId }] })).toEqual(view);
    expect(remoteControlStateSchema.safeParse({ ...view, requests: [{ id: request.id, state: request.state, endpointId }] }).success).toBe(false);
    expect(remoteControlStateSchema.safeParse({ ...view, requests: [{ ...request, peerId: "invalid id" }] }).success).toBe(false);
  });

  it("keeps exact positive physical identities and accepts system picker zero", () => {
    expect(
      nativeCaptureTargetSchema.safeParse({
        kind: "window",
        sourceId: "12345678901234567890",
        pid: 1234,
        creationTime: "134327999999999999",
        title: "Game",
      }).success,
    ).toBe(true);
    expect(
      nativeCaptureTargetSchema.safeParse({
        kind: "window",
        sourceId: 12345678901234567890,
        pid: 1234,
        creationTime: 134327999999999999,
        title: "Game",
      }).success,
    ).toBe(false);
    expect(
      nativeCaptureTargetSchema.safeParse({
        kind: "display",
        sourceId: "65537",
        title: "Display 1",
      }).success,
    ).toBe(true);
    expect(
      nativeCaptureTargetSchema.safeParse({
        kind: "picker",
        sourceId: "1",
        title: "System picker",
      }).success,
    ).toBe(true);
    expect(nativeCaptureTargetSchema.safeParse({
      kind: "picker", sourceId: "0", title: "System picker",
    }).success).toBe(true);
    expect(nativeCaptureTargetSchema.safeParse({
      kind: "display", sourceId: "0", title: "Display",
    }).success).toBe(false);
    expect(nativeCaptureTargetSchema.safeParse({
      kind: "window", sourceId: "0", pid: 1234, creationTime: "134327999999999999", title: "Game",
    }).success).toBe(false);
  });

  it("requires an actual Native codec instead of Auto", () => {
    for (const codec of ["h264", "vp8"]) expect(nativeVideoCodecSchema.parse(codec)).toBe(codec);
    expect(nativeVideoCodecSchema.safeParse(undefined).success).toBe(false);
    expect(nativeVideoCodecSchema.safeParse("auto").success).toBe(false);
  });

  it("opens descriptive App-Link enums and handles unfamiliar CaptureEncoding codecs without breaking the control socket", async () => {
    expect(nativeVoiceShortcutsReportSchema.parse({ microphone: "conflict", listening: "registered" }))
      .toEqual({ microphone: "conflict", listening: "registered" });
    expect(nativeVoiceShortcutsReportSchema.safeParse({ microphone: "", listening: "registered" }).success).toBe(false);

    const request = { id: "a".repeat(32), peerId: crypto.randomUUID(), state: "pending" as const };
    const unfamiliarRequest = { id: "b".repeat(32), peerId: crypto.randomUUID(), state: "cooling_down" };
    expect(remoteControlStateSchema.parse({
      mode: "ask", platform: "windows", requests: [request, unfamiliarRequest], gamepad: false, simultaneous: true,
    })).toEqual({
      mode: "ask", platform: "windows", requests: [request], gamepad: false, simultaneous: true,
    });
    expect(remoteControlStateSchema.safeParse({
      mode: "ask", platform: "windows", requests: [{ ...request, state: "" }],
    }).success).toBe(false);

    const id = crypto.randomUUID();
    const metricReport = nativeConnectionMetricsSchema.parse({
      sessionId: id, bindingId: id, connections: [{
        pairId: id, connectionId: id, peerId: id,
        sampleTimestampMs: 1000, ageMs: 1, rttMs: 20, bweBps: 8_000_000,
        streams: [
          {
            flowId: id, publicationId: id, selected: true, direction: "send", media: "video",
            outputId: id, mid: "v1", rid: "h", codec: "video/H264", sampleTimestampMs: 1000, ageMs: 1,
            bytes: 1000, packets: 10, rttMs: 20, lossFraction: 0, jitterMs: 1,
            videoOutput: { frames: 30, dimensions: [1280, 720], encoder: { provider: "Hybrid MFT", execution: "hybrid" } },
          },
          {
            flowId: id, publicationId: id, selected: true, direction: "send", media: "video",
            outputId: id, mid: "v2", rid: "q", codec: "video/H264", sampleTimestampMs: 1000, ageMs: 1,
            bytes: 1000, packets: 10, rttMs: 20, lossFraction: 0, jitterMs: 1,
            videoOutput: { frames: 30, dimensions: [1280, 720], encoder: { provider: null, execution: "hybrid" } },
          },
        ],
      }],
    });
    const encoderValues = collectNativeConnectionMetrics(metricReport, new Map() as NativeMetricSamples)
      .map(({ metrics }) => secondaryMetrics(metrics, "send", key => key, "video")
        .flatMap(group => group.values).find(value => value.label === "stats.encoder")?.value);
    expect(encoderValues).toEqual(["Hybrid MFT", undefined]);
    expect(nativeConnectionMetricsSchema.safeParse({
      ...metricReport,
      connections: [{
        ...metricReport.connections[0],
        streams: [{
          ...metricReport.connections[0].streams[0],
          videoOutput: { frames: 30, dimensions: [1280, 720], encoder: { provider: "MFT", execution: "" } },
        }],
      }],
    }).success).toBe(false);

    class ControlSocket {
      static OPEN = 1;
      static current: ControlSocket;
      readyState = 1;
      sent: Array<Record<string, unknown>> = [];
      onopen?: () => void;
      onmessage?: (event: { data: string }) => void;
      onclose?: (() => void) | null;
      constructor() { ControlSocket.current = this; }
      send(value: string) { this.sent.push(JSON.parse(value)); }
      receive(value: unknown) { this.onmessage?.({ data: JSON.stringify(value) }); }
      reply(result: unknown) { this.receive({ id: this.sent.at(-1)!.id, result }); }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    vi.stubGlobal("WebSocket", ControlSocket);
    const onClose = vi.fn();
    const onInputState = vi.fn();
    const app = new ChannelApp(
      { service: "piik-app", ...PRODUCT_VERSION, token: "test-token", port: 8793 },
      "site", "user", "credential", "Me",
      { onClose, onCaptureState: () => {}, onInputState },
    );
    const socket = ControlSocket.current;
    try {
      socket.onopen?.();
      socket.reply({ sessionId: crypto.randomUUID() });
      await app.ready;

      const target = { kind: "display" as const, sourceId: "1", title: "Display 1" };
      const listing = app.sources();
      await vi.waitFor(() => expect(socket.sent.at(-1)?.type).toBe("targets"));
      socket.reply({
        sources: [target], codecs: ["h264", "vp8"], softwareEncodingCodecs: ["h264", "vp8"],
        liveEncoding: true, videoAdaptation: true, processAudio: false, processAudioExclusion: false,
        systemAudio: true, captureBorderControl: false,
      });
      await listing;

      const publicationId = crypto.randomUUID();
      const captureId = crypto.randomUUID();
      const preparing = app.prepareCapture(publicationId, "room", {
        target, audio: false, showCaptureBorder: false, profile: QUALITY_PROFILES["720p30"],
        codecMode: "h264", encodingExecution: "auto",
      });
      await vi.waitFor(() => expect(socket.sent.at(-1)?.type).toBe("prepare_capture"));
      socket.reply({ captureId, sessionId: crypto.randomUUID(), codec: "h264" });
      await preparing;
      const committing = app.commitCapture(publicationId, captureId);
      await vi.waitFor(() => expect(socket.sent.at(-1)?.type).toBe("commit_prepared_capture"));
      socket.reply(null);
      await committing;

      // Unfamiliar input_state mode is ignored without killing the App control WebSocket.
      socket.receive({
        type: "input_state", publicationId,
        state: { mode: "future_policy", platform: "windows", requests: [], canSetStopShortcut: false },
      });
      expect(onClose).not.toHaveBeenCalled();
      expect(onInputState).not.toHaveBeenCalled();
      expect(socket.readyState).toBe(ControlSocket.OPEN);

      // Unfamiliar request state is filtered while preserving known requests.
      socket.receive({
        type: "input_state", publicationId,
        state: { mode: "ask", platform: "windows", requests: [request, unfamiliarRequest], canSetStopShortcut: false },
      });
      expect(onClose).not.toHaveBeenCalled();
      expect(onInputState).toHaveBeenCalledWith(publicationId, expect.objectContaining({
        mode: "ask", platform: "windows",
        requests: [{ ...request, id: `${request.peerId}:${request.id}`, intent: request.id }],
      }));

      // Unfamiliar codec reply from CaptureEncoding reports capture_codec_unsupported cleanly.
      const changing = app.setCaptureEncoding(publicationId, "vp8", "auto", new AbortController().signal);
      await vi.waitFor(() => expect(socket.sent.at(-1)?.type).toBe("capture_encoding"));
      socket.reply({ codec: "av2" });
      await expect(changing).rejects.toThrow("capture_codec_unsupported");
      expect(onClose).not.toHaveBeenCalled();
      expect(socket.readyState).toBe(ControlSocket.OPEN);
    } finally { app.close(); }
  });
});
