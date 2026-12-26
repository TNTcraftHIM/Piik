import { act, createElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { PIIK_TUNNEL_SERVER, SiteStartControls, type AddressProvider, type PublicSource } from "../src/client/components/living/LauncherForm";
import { SiteManagement } from "../src/client/components/living/SiteManagement";
import { launcherReturn } from "../src/client/native/activation";
import { clientLaunchURL, recentEntry, rememberAndroidVisit } from "../src/client/lib/app-launch";
import { completeSiteAddress, isQuickTunnelAddress, siteEntryError, siteEntryURL } from "../src/client/lib/site-address";
import { say, setCopy, t } from "../src/client/ui/copy";

vi.mock("../src/client/components/living/Tooltip", () => ({ Tooltip: ({ children }: { children: ReactNode }) => children }));
// React detects text-input events when the DOM client loads.
vi.stubGlobal("document", { oninput: null, createElement: () => ({ style: {} }) });
vi.stubGlobal("window", { document });
const { mountReactDOM } = await import("./fixtures/react-dom");
vi.unstubAllGlobals();

const target = "http://127.0.0.1:8787/#piik-app=1";
const saved = { sites: [], startupSite: "", revision: "launcher-test", sitePort: 8787,
  siteAddress: "http://127.0.0.1:8787", lan: { selected: "192.0.2.1", addresses: [{ address: "192.0.2.1", name: "LAN" }] } };
const running = { ...saved, target };
const copy = (key: Parameters<typeof t>[1]) => t("en", key);

function mount(fetcher: typeof fetch, search = "") {
  const dom = mountReactDOM();
  const events = new EventTarget();
  const location = Object.assign(new URL("http://127.0.0.1:39731/app" + search), { replace: vi.fn(), reload: vi.fn() });
  Object.assign(window, { location, clearInterval, dispatchEvent: events.dispatchEvent.bind(events),
    matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events) });
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("location", location);
  vi.stubGlobal("fetch", fetcher);
  setCopy({ lang: "en" });
  return { ...dom, location, render: async () => {
    const { AppLauncherPage } = await import("../src/client/pages/AppLauncherPage");
    await act(() => dom.root.render(createElement(AppLauncherPage)));
  },
    focus: () => act(() => { events.dispatchEvent(new Event("focus")); }),
    close: async () => { await act(() => dom.root.unmount()); vi.unstubAllGlobals(); },
    button: (key: Parameters<typeof t>[1]) => Array.from(dom.container.getElementsByTagName("button"))
      .find(button => button.getAttribute("aria-label") === copy(key) || button.textContent === copy(key))!,
  };
}

it.each(["https://weekend.example", "https://weekend.example/room"])("resolves only a site origin in launcher management links (%s)", async site => {
  const origin = "https://weekend.example";
  const fetcher = vi.fn(async (url: RequestInfo | URL) => url === "/api/app-launcher/bookmarks"
    ? Response.json({ bookmarks: [{ id: "1", origin, name: "Weekend" }] })
    : Response.json({ ...saved, sites: [origin], startupSite: "https://other.example" }));
  const page = mount(fetcher, "?start=1#site=" + encodeURIComponent(site));
  vi.stubGlobal("history", { state: null, replaceState: vi.fn() });
  Object.assign(document, { body: page.container, dispatchEvent() {} });
  try {
    await page.render();
    expect(Boolean(page.button("client.sites.revoke"))).toBe(site === origin);
    if (site === origin) expect(page.button("client.bookmarks.remove")).toBeDefined();
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["/api/app-launcher", "/api/app-launcher/bookmarks"]);
  } finally { await page.close(); }
});

it("shows a loading state until the App reports the running site", async () => {
  let complete!: (response: Response) => void;
  const fetcher = vi.fn(async (url: RequestInfo | URL) => url === "/api/app-launcher/bookmarks" ? Response.json({ bookmarks: [] })
    : new Promise<Response>(resolve => { complete = resolve; }));
  const page = mount(fetcher, "?bookmarks=1#address=http%3A%2F%2F127.0.0.1%3A8787");
  try {
    await page.render();
    expect(page.container.textContent).toContain(copy("common.loading"));
    expect(fetcher).toHaveBeenCalledWith("/api/app-launcher", expect.objectContaining({ cache: "no-store" }));
    await act(() => complete(Response.json(running)));
    expect(page.container.textContent).toContain(copy("client.launch.publicAddress"));
    expect(page.container.textContent).not.toContain(copy("common.loading"));
  } finally { await page.close(); }
});

it("recovers a failed state read when the user returns after the App reconnects", async () => {
  const fetcher = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error("App unavailable")).mockResolvedValueOnce(Response.json(running))
    .mockResolvedValueOnce(Response.json({ bookmarks: [] }));
  const page = mount(fetcher, "?bookmarks=1#address=http%3A%2F%2F127.0.0.1%3A8787");
  try {
    await page.render();
    expect(page.container.textContent).toContain(copy("client.launch.loadFailed"));
    await act(() => page.dispatch("click", page.button("common.refresh")));
    expect(page.location.reload).toHaveBeenCalledOnce();
    await page.focus();
    expect(page.container.textContent).toContain(copy("client.launch.publicAddress"));
    expect(page.container.textContent).not.toContain(copy("client.launch.loadFailed"));
    expect(fetcher.mock.calls.filter(([url]) => url === "/api/app-launcher")).toHaveLength(2);
  } finally { await page.close(); }
});

it.each([
  { committed: false, startup: false },
  { committed: true, startup: false },
  { committed: true, startup: true },
])("reads the App after cancelling approval ($committed committed, $startup open on startup)", async ({ committed, startup }) => {
  const origin = "https://weekend.example";
  const postMessage = vi.fn(), close = vi.fn();
  let approved = false;
  const fetcher = vi.fn<typeof fetch>(async (url, request) => {
    if (url === "/api/app-launcher") return Response.json({ ...saved, sites: approved ? [origin] : [] });
    if (url === "/api/app-launcher/site") {
      approved = committed;
      return new Promise((_, reject) => {
        request!.signal!.addEventListener("abort", () => reject(request!.signal!.reason), { once: true });
      });
    }
    throw new Error("Unexpected request: " + url);
  });
  const page = mount(fetcher, "?site=" + encodeURIComponent(origin));
  Object.assign(window, { opener: { postMessage }, close });
  try {
    await page.render();
    if (startup) {
      const checkbox = page.container.getElementsByTagName("input")[0]!;
      Object.assign(checkbox, { type: "checkbox", checked: true });
      await act(() => page.dispatch("click", checkbox));
    }
    await act(() => page.dispatch("click", page.button("client.connect.approve")));
    expect(page.button("client.connect.approve").getAttribute("aria-disabled")).toBe("true");
    const cancel = page.button("common.cancel");
    expect(cancel.hasAttribute("disabled")).toBe(false);
    expect(postMessage).not.toHaveBeenCalled();
    await act(() => page.dispatch("click", cancel));
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      "/api/app-launcher", "/api/app-launcher/site", "/api/app-launcher",
    ]);
    expect(fetcher.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    expect(close).not.toHaveBeenCalled();
    expect(page.container.textContent).toContain(copy(committed ? "client.connect.approved" : "client.connect.approveTitle"));
    if (!committed) expect(page.button("client.connect.approve").hasAttribute("disabled")).toBe(false);
    if (startup) {
      expect(page.container.textContent).toContain(copy("client.connect.startupSaveFailed"));
      expect(postMessage).not.toHaveBeenCalled();
      await act(() => page.dispatch("click", page.button("client.connect.continue")));
    }
    if (committed) expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: "piik-app-approved", site: origin }, origin);
  } finally { await page.close(); }
});

it("leaves a failed App entry available for manual retry", async () => {
  const fresh = target + "&launch=fresh";
  const fetcher = vi.fn<typeof fetch>(async url => {
    if (url === "/api/app-launcher") return Response.json(running);
    if (url === "/api/app-launcher/owner-entry") return Response.json({ target: fresh, futureField: "ignored" });
    throw new Error("Unexpected request: " + url);
  });
  fetcher.mockResolvedValueOnce(Response.json(running)).mockResolvedValueOnce(Response.json({}, { status: 503 }));
  const page = mount(fetcher, "?enter=1");
  try {
    await page.render();
    expect(page.container.textContent).toContain(copy("client.launch.error"));
    expect(page.location.replace).not.toHaveBeenCalled();
    const enter = Array.from(page.container.getElementsByTagName("a")).find(link => link.getAttribute("href") === "/app?enter=1");
    expect(enter).toBeDefined();
    await act(() => page.dispatch("click", enter));
    expect(page.location.replace).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("launch=fresh"));
    expect(fetcher.mock.calls.filter(([url]) => url === "/api/app-launcher/owner-entry")).toHaveLength(2);
  } finally { await page.close(); }
});

it.each(["stopped", "lost reply", "stale", "failed"] as const)("stops only the confirmed local start and rereads the App (%s)", async outcome => {
  const publication = { mode: "tunnel", tunnelServer: "https://tunnel.example" };
  const address = { server: publication.tunnelServer, url: "https://k7qmvxrw3nfpld5s.tunnel.example" };
  const launchId = "first-start";
  let asked = false;
  const fetcher = vi.fn<typeof fetch>(async url => {
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    if (url === "/api/app-launcher/stop") {
      asked = true;
      if (outcome === "lost reply") throw new Error("reply lost");
      return outcome === "stopped" ? Response.json({ stopped: true })
        : Response.json({}, { status: outcome === "stale" ? 409 : 503 });
    }
    if (url !== "/api/app-launcher") throw new Error("Unexpected request: " + url);
    if (asked && (outcome === "stopped" || outcome === "lost reply"))
      return Response.json({ ...saved, publication, tunnel: { ...address, state: "offline" } });
    return Response.json({ ...running, launchId: asked && outcome === "stale" ? "second-start" : launchId,
      publication, tunnel: { ...address, state: "active" } });
  });
  const page = mount(fetcher);
  Object.assign(document, { body: page.container });
  const stop = () => act(() => page.dispatch("click", page.button("client.launch.stop")));
  try {
    await page.render();
    await stop();
    expect(page.container.textContent).toContain(copy("client.launch.stopNote"));
    await act(() => page.dispatch("click", page.button("common.cancel")));
    expect(asked).toBe(false);
    await stop();
    await stop();
    const writes = fetcher.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(writes).toHaveLength(1);
    expect(writes[0]![0]).toBe("/api/app-launcher/stop");
    expect(JSON.parse(String(writes[0]![1]?.body))).toEqual({ launchId });
    expect(fetcher.mock.calls.filter(([url]) => url === "/api/app-launcher")).toHaveLength(2);
    expect(page.location.replace).not.toHaveBeenCalled();
    expect(page.container.textContent).toContain(address.url);
    expect(page.container.textContent?.includes(copy("client.launch.stopFailed"))).toBe(outcome === "failed");
    if (outcome === "stale" || outcome === "failed") {
      expect(page.button("client.launch.stop")).toBeDefined();
      expect(page.button("client.launch.change")).toBeDefined();
    } else {
      expect(page.button("client.launch.stop")).toBeUndefined();
      await act(() => page.dispatch("click", page.button("client.launch.change")));
      const field = Array.from(page.container.getElementsByTagName("label"))
        .find(label => label.firstChild?.textContent === copy("client.launch.tunnel.server"))!;
      expect(field.getElementsByTagName("input")[0]!.value).toBe(publication.tunnelServer);
    }
  } finally { await page.close(); }
});

it("drops an open stop confirmation when a new launch replaces it and hides stop on older Apps", async () => {
  let launchId: string | undefined = "original";
  const page = mount(async url => url === "/api/app-launcher/bookmarks" ? Response.json({ bookmarks: [] })
    : Response.json({ ...running, launchId }));
  try {
    await page.render();
    await act(() => page.dispatch("click", page.button("client.launch.stop")));
    expect(page.container.textContent).toContain(copy("client.launch.stopNote"));
    launchId = "replacement";
    await page.focus();
    expect(page.container.textContent).not.toContain(copy("client.launch.stopNote"));
    expect(page.button("client.launch.stop")).toBeDefined();
    launchId = undefined;
    await page.focus();
    expect(page.button("client.launch.stop")).toBeUndefined();
  } finally { await page.close(); }
});

it("starts a first site through Piik's tunnel node, as the form offers, and enters it", async () => {
  const fetcher = vi.fn<typeof fetch>(async url => {
    if (url === "/api/app-launcher") return Response.json(saved);
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    if (url === "/api/app-launcher/launch" || url === "/api/app-launcher/owner-entry") return Response.json({ target });
    throw new Error("Unexpected request: " + url);
  });
  const page = mount(fetcher);
  try {
    await page.render();
    const start = page.button("client.launch.startAgain");
    expect(start.getAttribute("class")).toContain("is-primary");
    expect(page.button("client.connect.openSite").getAttribute("class")).not.toContain("is-primary");
    await act(() => page.dispatch("click", start));
    const launches = fetcher.mock.calls.filter(([url]) => url === "/api/app-launcher/launch");
    expect(launches).toHaveLength(1);
    expect(JSON.parse(String(launches[0]![1]?.body))).toEqual({ mode: "tunnel", tunnelServer: PIIK_TUNNEL_SERVER, port: saved.sitePort, language: "en" });
    expect(page.location.replace).toHaveBeenCalledOnce();
  } finally { await page.close(); }
});

it("starts through an edited tunnel node without asking for a join key", async () => {
  const fetcher = vi.fn<typeof fetch>(async url => {
    if (url === "/api/app-launcher") return Response.json({ ...saved, startupMode: "tunnel",
      publication: { mode: "tunnel", tunnelServer: "https://tunnel.example" } });
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    if (url === "/api/app-launcher/launch" || url === "/api/app-launcher/owner-entry") return Response.json({ target });
    throw new Error("Unexpected request: " + url);
  });
  const page = mount(fetcher);
  // The start form is a dialog in the page's body.
  Object.assign(document, { body: page.container });
  const field = (key: Parameters<typeof t>[1]) => Array.from(page.container.getElementsByTagName("label"))
    .find(label => label.firstChild?.textContent === copy(key))!.getElementsByTagName("input")[0]!;
  const type = (key: Parameters<typeof t>[1], value: string) => {
    const input = field(key);
    return act(() => page.dispatch("change", Object.assign(input, { type: input.type || "text", value })));
  };
  const launches = () => fetcher.mock.calls.filter(([url]) => url === "/api/app-launcher/launch");
  try {
    await page.render();
    expect(page.container.textContent).toContain(t("en", "client.launcher.publishedTunnel", { address: "tunnel.example" }));
    await act(() => page.dispatch("click", page.button("client.launch.change")));
    const form = Array.from(page.container.getElementsByTagName("form")).find(node => node.getAttribute("class")?.includes("lr-client-launch-panel"))!;
    // The form opens on the node the channel was last published through.
    expect(field("client.launch.tunnel.server").value).toBe("https://tunnel.example");
    await type("client.launch.tunnel.server", "https://tunnel.example/r/1");
    await act(() => page.dispatch("submit", form));
    expect(launches()).toHaveLength(0);
    expect(page.container.textContent).toContain(copy("client.launch.invalidPublicAddress"));
    await type("client.launch.tunnel.server", "tunnel2.example");
    expect(Array.from(form.getElementsByTagName("input")).some(input => input.type === "password")).toBe(false);
    await act(() => page.dispatch("submit", form));
    expect(launches()).toHaveLength(1);
    expect(JSON.parse(String(launches()[0]![1]?.body))).toEqual({ mode: "tunnel", tunnelServer: "https://tunnel2.example",
      port: saved.sitePort, language: "en" });
  } finally { await page.close(); }
});

it("keeps Cloudflare for a channel last published through it, and offers Piik's node when a tunnel is chosen", async () => {
  const fetcher = vi.fn<typeof fetch>(async url => {
    if (url === "/api/app-launcher") return Response.json({ ...saved, startupMode: "link", publication: { mode: "link" } });
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    throw new Error("Unexpected request: " + url);
  });
  const page = mount(fetcher);
  // The form is a dialog in the page's body, and React looks a radio's group up from the document.
  Object.assign(document, { body: page.container, querySelectorAll: () => [] });
  const labelled =(key: Parameters<typeof t>[1]) => Array.from(page.container.getElementsByTagName("label"))
    .find(label => label.textContent?.endsWith(copy(key)) || label.firstChild?.textContent === copy(key))!.getElementsByTagName("input")[0]!;
  try {
    await page.render();
    await act(() => page.dispatch("click", page.button("client.launch.change")));
    expect(labelled("client.launch.temporaryTunnel").checked).toBe(true);
    expect(Array.from(page.container.getElementsByTagName("label")).some(label => label.firstChild?.textContent === copy("client.launch.tunnel.server"))).toBe(false);
    await act(() => page.dispatch("click", Object.assign(labelled("client.launch.tunnel"), { type: "radio", checked: true })));
    expect(labelled("client.launch.tunnel.server").value).toBe(PIIK_TUNNEL_SERVER);
  } finally { await page.close(); }
});

it.each([
  { automatic: false, reason: "local-port" },
  { automatic: true, reason: "local-port" },
  { automatic: false, reason: "local-server" },
] as const)("returns to the start form and expands only the failed port ($automatic, $reason)", async ({ automatic, reason }) => {
  const failure = { reason, detail: "Start failed" };
  const page = mount(async url => {
    if (url === "/api/app-launcher") return Response.json(automatic ? { ...saved, startupMode: "tunnel", ...failure } : saved);
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    if (url === "/api/app-launcher/launch") return Response.json(failure, { status: 503 });
    throw new Error("Unexpected request: " + url);
  }, automatic ? "?start=1" : "");
  Object.assign(document, { body: page.container });
  try {
    await page.render();
    if (!automatic) await act(() => page.dispatch("click", page.button("client.launch.startAgain")));
    expect(page.container.textContent).toContain(copy(`client.launch.failure.${reason}`));
    const port = Array.from(page.container.getElementsByTagName("details"))
      .find(row => row.getAttribute("class")?.includes("lr-client-port-options"))!;
    expect(port).toBeDefined();
    expect("open" in port && port.open === true).toBe(reason === "local-port");
    expect(page.location.replace).not.toHaveBeenCalled();
  } finally { await page.close(); }
});

it("leaves the browser launcher interactive when the App takes the navigation", async () => {
  let started = false;
  const page = mount(async url => {
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    if (url === "/api/app-launcher") return Response.json({ ...(started ? running : saved), windowNavigation: true });
    if (url === "/api/app-launcher/launch") { started = true; return Response.json({ target }); }
    if (url === "/api/app-launcher/owner-entry") return Response.json({ target });
    if (url === "/api/app-launcher/open") return Response.json({ opened: true });
    throw new Error("Unexpected request: " + url);
  });
  try {
    await page.render();
    await act(() => page.dispatch("click", page.button("client.launch.startAgain")));
    expect(page.location.replace).not.toHaveBeenCalled();
    expect(page.container.textContent).toContain(copy("client.connect.continue"));
    expect(page.container.textContent).not.toContain(copy("client.launch.starting"));
  } finally { await page.close(); }
});

it("leaves the saved port unmarked after a failed attempt on another port", async () => {
  const page = mount(async url => url === "/api/app-launcher/bookmarks" ? Response.json({ bookmarks: [] })
    : Response.json({ ...saved, reason: "local-port", failedPort: 8788, detail: "Occupied" }));
  Object.assign(document, { body: page.container });
  try {
    await page.render();
    await act(() => page.dispatch("click", page.button("client.launch.change")));
    expect(page.container.textContent).not.toContain(copy("client.launch.failure.local-port"));
    expect(page.button("client.launch.go")).toBeDefined();
  } finally { await page.close(); }
});

it("keeps mode choices and the submit action available after a failed room start", () => {
  const html = renderToStaticMarkup(createElement(SiteStartControls, {
    mode: "link",
    onModeChange() {},
    retry: true,
  }));
  expect(html).toContain('role="radiogroup"');
  expect(html).not.toContain('type="password"');
  expect(html).toMatch(/type="submit"[^>]*aria-label="(?:Retry|重试)"/);
});

it.each(["en", "zh", "zh-Hant", "ja", "ko"] as const)("links the official frp guide only from your own address (%s)", lang => {
  setCopy({ lang });
  const render = (source: PublicSource, provider: AddressProvider = "tunnel") => renderToStaticMarkup(createElement(SiteStartControls, {
    mode: "link", onModeChange() {},
    publicEntry: { source, provider, origin: "", tunnelServer: "", localAddress: saved.siteAddress, onChange() {} },
  }));
  try {
    const docs = lang === "zh" || lang === "zh-Hant" ? "https://piik.tv/docs/zh/" : "https://piik.tv/docs/";
    // Your own address leads to the domain and DDNS steps first, then to frp.
    const own = render("existing");
    expect(own.indexOf(`href="${docs}network.html#use-an-existing-public-address"`)).toBeGreaterThan(-1);
    expect(own.indexOf(`href="${docs}network.html#use-an-existing-public-address"`)).toBeLessThan(own.indexOf(`href="${docs}frp.html"`));
    for (const provider of ["tunnel", "temporary"] as const) {
      expect(render("automatic", provider)).not.toContain("frp.html");
      expect(render("automatic", provider)).not.toContain("use-an-existing-public-address");
    }
  } finally { setCopy({ lang: "en" }); }
});

it.each([
  { mode: "link", invitation: { state: "published", origin: "https://channel.example", reachable: true } },
  { mode: "link", invitation: { state: "unavailable", reason: "tunnel-exited", status: 1 } },
  { mode: "tunnel", tunnel: { state: "unavailable", server: PIIK_TUNNEL_SERVER, reason: "transport" } },
  { mode: "tunnel", tunnel: { state: "active", server: PIIK_TUNNEL_SERVER, url: "https://channel.example" } },
  { mode: "local" },
  { mode: "external" },
])("opens the current settings without stopping a running $mode channel", async ({ mode, ...address }) => {
  const publication = mode === "external" ? { mode, publicOrigin: "https://channel.example" } : { mode };
  const fetcher = vi.fn<typeof fetch>(async url => url === "/api/app-launcher/bookmarks" ? Response.json({ bookmarks: [] })
    : Response.json({ ...running, launchId: "first", publication, ...address }));
  const page = mount(fetcher);
  Object.assign(document, { body: page.container, querySelectorAll: () => [] });
  try {
    await page.render();
    await act(() => page.dispatch("click", page.button("client.launch.change")));
    expect(page.button("client.launch.restart")).toBeDefined();
    if (mode === "link" || mode === "tunnel") {
      const current = copy(mode === "link" ? "client.launch.temporaryTunnel" : "client.launch.tunnel");
      const provider = Array.from(page.container.getElementsByTagName("label"))
        .find(label => label.textContent?.endsWith(current))!.getElementsByTagName("input")[0]!;
      expect(provider.checked).toBe(true);
    }
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  } finally { await page.close(); }
});

it.each(["restart", "cancel", "failed", "lost reply", "lost success", "replaced", "external stop", "port conflict", "conflict", "edited"] as const)(
  "applies a draft only after confirming the current launch and its retirement (%s)", async scenario => {
    const publication = { mode: "tunnel", tunnelServer: "https://tunnel.example" };
    let state: object = { ...running, launchId: "original", publication };
    const fetcher = vi.fn<typeof fetch>(async url => {
      if (url === "/api/app-launcher") return Response.json(state);
      if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
      if (url === "/api/app-launcher/restart") {
        if (scenario === "failed") return Response.json({ detail: "Not stopped" }, { status: 503 });
        if (scenario === "conflict") {
          state = { ...running, launchId: "other", publication };
          return Response.json({ reason: "launch_changed" }, { status: 409 });
        }
        state = { ...saved, publication };
        if (scenario === "lost reply") throw new Error("reply lost");
        if (scenario === "port conflict")
          return Response.json({ reason: "local-port", detail: "Port in use" }, { status: 503 });
        state = { ...running, launchId: "new", publication: { mode: "link" } };
        if (scenario === "lost success") throw new Error("reply lost");
        return Response.json({ target });
      }
      if (url === "/api/app-launcher/owner-entry") return Response.json({ target });
      throw new Error("Unexpected request: " + url);
    });
    const page = mount(fetcher);
    Object.assign(document, { body: page.container, querySelectorAll: () => [] });
    const form = () => Array.from(page.container.getElementsByTagName("form")).find(node => node.getAttribute("class")?.includes("lr-client-launch-panel"))!;
    const provider = (key: Parameters<typeof t>[1]) => Array.from(page.container.getElementsByTagName("label"))
      .find(label => label.textContent?.endsWith(copy(key)))!.getElementsByTagName("input")[0]!;
    const posts = () => fetcher.mock.calls.filter(([, init]) => init?.method === "POST");
    const lastAction = (key: Parameters<typeof t>[1]) => Array.from(page.container.getElementsByTagName("button"))
      .findLast(button => button.getAttribute("aria-label") === copy(key) || button.textContent === copy(key))!;
    try {
      await page.render();
      await act(() => page.dispatch("click", page.button("client.launch.change")));
      await act(() => page.dispatch("click", Object.assign(provider("client.launch.temporaryTunnel"), { type: "radio", checked: true })));
      await act(() => page.dispatch("submit", form()));
      expect(page.container.textContent).toContain(copy("client.launch.restartNote"));
      expect(page.container.getElementsByTagName("dialog")).toHaveLength(1);
      if (scenario === "edited") {
        await act(() => page.dispatch("click", Object.assign(provider("client.launch.tunnel"), { type: "radio", checked: true })));
        expect(page.container.textContent).not.toContain(copy("client.launch.restartNote"));
        expect(posts()).toHaveLength(0);
        return;
      }
      expect(posts()).toHaveLength(0);
      if (scenario === "replaced" || scenario === "external stop" || scenario === "cancel") {
        if (scenario === "cancel") await act(() => page.dispatch("click", lastAction("common.cancel")));
        else {
          state = scenario === "external stop" ? { ...saved, publication } : { ...running, launchId: "other", publication };
          await page.focus();
        }
        expect(page.container.textContent).not.toContain(copy("client.launch.restartNote"));
        expect(provider("client.launch.temporaryTunnel").checked).toBe(true);
        expect(posts()).toHaveLength(0);
        return;
      }
      await act(() => page.dispatch("click", lastAction("client.launch.restart")));
      expect(posts()[0]?.[0]).toBe("/api/app-launcher/restart");
      expect(JSON.parse(String(posts()[0]?.[1]?.body))).toEqual({
        launchId: "original", request: { mode: "link", port: saved.sitePort, language: "en" },
      });
      if (scenario === "restart") {
        expect(posts().map(([url]) => url)).toEqual(["/api/app-launcher/restart", "/api/app-launcher/owner-entry"]);
        expect(page.location.replace).toHaveBeenCalledOnce();
      } else {
        expect(posts()).toHaveLength(1);
        expect(provider("client.launch.temporaryTunnel").checked).toBe(true);
        if (scenario === "conflict" || scenario === "lost success") {
          expect(page.container.textContent).not.toContain(copy("client.launch.error"));
          expect(page.container.textContent).toContain(copy("client.launch.failure.launch_changed"));
          expect(page.container.getElementsByTagName("dialog")).toHaveLength(1);
        }
        const stillRunning = scenario === "failed" || scenario === "conflict" || scenario === "lost success";
        expect(page.button(stillRunning ? "client.launch.restart" : "common.retry")).toBeDefined();
        expect(page.location.replace).not.toHaveBeenCalled();
      }
    } finally { await page.close(); }
  },
);

it("reopens a healthy room without offering another mode or password", () => {
  const html = renderToStaticMarkup(createElement(SiteStartControls, {
    mode: "local", target: "http://127.0.0.1:8787/#piik-app=1",
    onModeChange() {},
  }));
  expect(html).toContain('href="http://127.0.0.1:8787/#piik-app=1"');
  expect(html).not.toContain('role="radiogroup"');
  expect(html).not.toContain('type="password"');
});

it("renders the complete App entry for the existing room before any click", () => {
  const html = renderToStaticMarkup(createElement(SiteStartControls, {
    mode: "local",
    target: "http://127.0.0.1:8787/#piik-app=1",
    entryURL: target => clientLaunchURL(target, { lang: "en", theme: "light", explicit: ["theme"] }, 39729),
    onModeChange() {},
  }));
  const entries = [...html.matchAll(/href="([^"]+)"/g)]
    .map(match => new URL(match[1]!.replaceAll("&amp;", "&")));
  expect(entries).toHaveLength(1);
  for (const entry of entries) {
    expect(entry.searchParams.get("piik-app-port")).toBe("39729");
    expect(entry.searchParams.get("piik-preferences")).toBe("theme");
    const fragment = new URLSearchParams(entry.hash.slice(1));
    expect(fragment.get("piik-app")).toBe("1");
    expect(fragment.get("piik-lang")).toBe("en");
    expect(fragment.get("piik-theme")).toBe("light");
  }
  expect(entries.map(entry => entry.origin)).toEqual(["http://127.0.0.1:8787"]);
});

it("keeps room codes and incomplete numbers out of site address completion", () => {
  for (const input of ["234567", " 001234 ", "234 567", "234-567", "23456"]) {
    expect(siteEntryURL(input)).toBeNull();
    expect(completeSiteAddress(input)).toBe(input);
  }
  for (const host of ["234567.piik.cc", "studio", "studio:8787", "192.168.1.1:8787", "[::1]:8787"]) {
    expect(completeSiteAddress(host)).toBe(`https://${host}/`);
  }
  expect(siteEntryURL("http://234-567/")?.hostname).toBe("234-567");
});

it("selects only an HTTP(S) origin for explicit approval, including pasted full URLs", () => {
  const invitation = siteEntryURL("https://friendly-site.trycloudflare.com/r/1234#invite");
  expect(isQuickTunnelAddress(invitation)).toBe(true);
  expect(siteEntryError("site_unavailable", invitation)).toBe("client.bookmarks.temporaryUnavailable");
  for (const stable of ["piik.example", "trycloudflare.com", "nested.site.trycloudflare.com", "site.trycloudflare.com.example", "site.trycloudflare.com:8443"]) {
    expect(isQuickTunnelAddress(siteEntryURL(stable))).toBe(false);
  }
  expect(siteEntryURL(" PIIK.example:443 ")?.origin).toBe("https://piik.example");
  expect(siteEntryURL("https://piik.example/r/1234?lang=en#v=private-invitation")?.origin).toBe("https://piik.example");
  expect(siteEntryURL("https://example.com/my room?q=hello world")?.origin).toBe("https://example.com");
  expect(siteEntryURL("http://127.0.0.1:8787/")?.origin).toBe("http://127.0.0.1:8787");
  expect(siteEntryURL(" HTTPS://piik.example/r/1234?lang=en#v=private-invitation ")?.href)
    .toBe("https://piik.example/r/1234?lang=en#v=private-invitation");
  expect(siteEntryURL(" PIIK.example:443 ")?.href).toBe("https://piik.example/");
  for (const invalid of ["", "https://user:password@piik.example", "javascript:alert(1)", "mailto:person@example.com", "file:///local", "https://", "not a site"]) {
    expect(siteEntryURL(invalid)).toBeNull();
  }
});

it("lists automatic local access independently from persistent approvals and public invitations", () => {
const localSite = "http://127.0.0.1:8787";
const invitation = "https://public.example";
const html = renderToStaticMarkup(createElement(SiteManagement, {
  bookmarks: [{ id: "public", name: "Public", origin: invitation }], sites: saved.sites,
  startupSite: "", ownedSites: [localSite, invitation], localSite, busy: false,
  async onSave() {}, async onRemove() {}, async onApprove() {}, async onRevoke() {}, onOpen() {},
}));
expect(html).toContain(localSite);
expect(html).toContain(say("client.sites.automatic"));
const publicRow = html.slice(html.indexOf('<strong>Public</strong>'), html.indexOf('</li>'));
expect(publicRow).not.toContain(say("client.sites.automatic"));
expect(publicRow).not.toContain(say("client.sites.allowed"));
});

function mountStartup(fetcher: typeof fetch) {
  const page = mount((url, init) => url === "/api/app-launcher/redirects"
    ? Promise.resolve(Response.json({ enabled: false, hosts: {} })) : fetcher(url, init), "?settings=1");
  vi.stubGlobal("history", { state: null, replaceState: vi.fn() });
  Object.assign(document, { body: page.container });
  const select = () => Array.from(page.container.getElementsByTagName("select"))
    .find(node => node.getAttribute("aria-label") === copy("client.startup.open"))!;
  const option = (value: string) => Array.from(select().getElementsByTagName("option"))
    .find(node => node.getAttribute("value") === value) as HTMLOptionElement | undefined;
  const choose = (value: string) => act(() => page.dispatch("change", Object.assign(select(), { value })));
  return { ...page, select, option, choose };
}

it.each([
  { legacy: false, expected: { owned: true } },
  { legacy: true, expected: { site: saved.siteAddress } },
])("chooses the last local publication, an approved site and the launcher (legacy: $legacy)", async ({ legacy, expected }) => {
  const origin = "https://weekend.example";
  const initial = { ...saved, sites: [origin], ...(legacy
    ? { localSite: saved.siteAddress, ownedSites: [saved.siteAddress] }
    : { canStartOwned: true, publication: { mode: "external", publicOrigin: "https://host.example" } }) };
  const writes: unknown[] = [];
  const page = mountStartup(async (url, request) => {
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [{ id: "weekend", origin, name: legacy ? "" : "Weekend" }] });
    if (url !== "/api/app-launcher/startup-site") return Response.json(initial);
    writes.push(JSON.parse(String(request?.body)));
    return Response.json({ ...initial, startupMode: writes.length === 1 ? "external" : null, startupSite: writes.length === 2 ? origin : "" });
  });
  try {
    await page.render();
    expect(page.option("")?.selected).toBe(true);
    expect(page.option(origin)?.textContent).toBe(legacy ? origin : "Weekend");
    for (const value of ["owned", origin, ""]) {
      expect(page.option(value)).toBeDefined();
      await page.choose(value);
      expect(page.option(value)?.selected).toBe(true);
    }
    expect(writes).toEqual([expected, { site: origin }, { site: "" }]);
  } finally { await page.close(); }
});

it("adopts the App's current choices when approval disappears before startup is saved", async () => {
  const origin = "https://weekend.example";
  const page = mountStartup(async url => {
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    if (url === "/api/app-launcher/startup-site") return Response.json({ ...saved, canStartOwned: false }, { status: 409 });
    return Response.json({ ...saved, sites: [origin], canStartOwned: false });
  });
  try {
    await page.render();
    expect(page.option("owned")?.disabled ?? true).toBe(true);
    await page.choose(origin);
    expect(page.option(origin)).toBeUndefined();
    expect(page.option("")?.selected).toBe(true);
    expect(page.container.textContent).toContain(copy("client.connect.changed"));
  } finally { await page.close(); }
});

it.each(["saved", "unchanged", "offline"])("reconciles a lost startup reply without closing App settings (%s)", async result => {
  const origin = "https://weekend.example";
  let reads = 0, writes = 0;
  const page = mountStartup(async url => {
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    if (url === "/api/app-launcher/startup-site") {
      writes++;
      throw new Error("lost reply");
    }
    reads++;
    if (reads > 1 && result === "offline") throw new Error("offline");
    return Response.json({ ...saved, sites: [origin], startupSite: writes && result === "saved" ? origin : "" });
  });
  try {
    await page.render();
    const toggle = page.select();
    await page.choose(origin);
    expect(writes).toBe(1);
    expect(reads).toBe(2);
    expect(page.select()).toBe(toggle);
    expect(page.option(result === "saved" ? origin : "")?.selected).toBe(true);
    expect(page.container.textContent?.includes(copy("client.startup.failed"))).toBe(result !== "saved");
  } finally { await page.close(); }
});

it("ignores a late management read after a successful retry", async () => {
  const origin = "https://weekend.example";
  const initial = { ...saved, sites: [origin] };
  let stale!: (response: Response) => void;
  let writes = 0;
  const page = mountStartup(async url => {
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    if (url === "/api/app-launcher/startup-site") {
      if (++writes === 1) throw new Error("lost reply");
      return Response.json({ ...initial, startupSite: origin });
    }
    if (!writes) return Response.json(initial);
    return new Promise<Response>(resolve => { stale = resolve; });
  });
  try {
    await page.render();
    const toggle = page.select();
    await page.choose(origin);
    await page.choose(origin);
    await act(() => stale(Response.json(initial)));
    expect(writes).toBe(2);
    expect(page.select()).toBe(toggle);
    expect(page.option(origin)?.selected).toBe(true);
    expect(page.container.textContent).not.toContain(copy("client.startup.failed"));
  } finally { await page.close(); }
});

it("shows the App access consequences before revoking the selected site", async () => {
  const origin = "https://weekend.example";
  const fetcher = vi.fn<typeof fetch>(async (url, request) => {
    if (url === "/api/app-launcher") return Response.json({ ...saved, sites: [origin], startupSite: origin, websitePermissionReset: true });
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [{ id: "saved", name: "Weekend", origin }] });
    if (url === "/api/app-launcher/site") {
      expect(JSON.parse(String(request?.body))).toEqual({ site: origin, allowed: false });
      return Response.json(saved);
    }
    throw new Error("Unexpected request: " + url);
  });
  const page = mount(fetcher, "?bookmarks=1");
  Object.assign(document, { dispatchEvent() {} });
  const create = vi.mocked(document.createElement).getMockImplementation()!;
  vi.spyOn(document, "createElement").mockImplementation(name => Object.assign(create(name), { scrollIntoView() {}, focus() {} }));
  const revocations = () => fetcher.mock.calls.filter(([url]) => url === "/api/app-launcher/site");
  const clickRevoke = () => act(() => page.dispatch("click", page.button("client.sites.revoke")));
  try {
    await page.render();
    const manage = Array.from(page.container.getElementsByTagName("button")).find(button =>
      button.getAttribute("aria-label") === `${copy("client.sites.manage")} Weekend`);
    await act(() => page.dispatch("click", manage));
    await clickRevoke();
    expect(page.container.textContent).toContain(copy("client.sites.revokeNote"));
    expect(revocations()).toHaveLength(0);
    await act(() => page.dispatch("click", page.button("common.cancel")));
    expect(page.container.textContent).not.toContain(copy("client.sites.revokeNote"));
    expect(revocations()).toHaveLength(0);
    await clickRevoke();
    await clickRevoke();
    expect(revocations()).toHaveLength(1);
    expect(page.container.textContent).toContain(copy("client.sites.notAllowed"));
    expect(Array.from(page.container.getElementsByTagName("h4")).filter(heading => heading.textContent === copy("client.sites.appAccess"))).toHaveLength(1);
  } finally { await page.close(); }
});

it("identifies local channels without hiding a saved name or the address", () => {
  const owned = "https://friends.example";
  const html = renderToStaticMarkup(createElement(SiteManagement, {
    bookmarks: [{ id: "friends", name: "Weekend", origin: owned }], sites: [], startupSite: "",
    localSite: saved.siteAddress, ownedSites: [owned], busy: false,
    async onSave() {}, async onRemove() {}, async onApprove() {}, async onRevoke() {}, onOpen() {},
  }));
  expect(html).toContain("<strong>Local channel</strong>");
  expect(html).toContain("<strong>Weekend</strong>");
  expect(html).toContain('dir="ltr">' + saved.siteAddress + '</span>');
  expect(html).toContain('dir="ltr">' + owned + '</span>');
  expect(html).not.toContain('aria-hidden="true">1</span>');
});

it("keeps the owned startup status in the list without a startup switch", () => {
  const html = renderToStaticMarkup(createElement(SiteManagement, {
    bookmarks: [], sites: [], startupSite: "", ownedStartup: "local", localSite: saved.siteAddress, ownedSites: [saved.siteAddress], busy: false,
    async onSave() {}, async onRemove() {}, async onApprove() {}, async onRevoke() {}, onOpen() {},
  }));
  expect(html).toContain(copy("client.sites.startup"));
  expect(html).not.toContain('role="switch"');
});

it("aborts an in-flight state read and retires focus when the launcher closes", async () => {
  let complete!: (response: Response) => void;
  const fetcher = vi.fn<typeof fetch>(() => new Promise(resolve => { complete = resolve; }));
  const page = mount(fetcher);
  try {
    await page.render();
    const signal = fetcher.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    await act(() => page.root.unmount());
    expect(signal?.aborted).toBe(true);
    await act(() => complete(Response.json(running)));
    await page.focus();
    expect(fetcher).toHaveBeenCalledOnce();
    expect(page.location.replace).not.toHaveBeenCalled();
  } finally { await page.close(); }
});

it("keeps public startup available when LAN discovery returns no addresses", async () => {
  const page = mount(vi.fn());
  const lan = { addresses: [], selected: "", onChange: vi.fn() };
  try {
    for (const mode of ["local", "link"] as const) {
      await act(() => page.root.render(createElement(SiteStartControls, { mode, lan, onModeChange: vi.fn() })));
      expect(page.button("client.launch.go").hasAttribute("disabled")).toBe(mode === "local");
      expect(page.container.textContent?.includes(copy("client.launch.lanUnavailable"))).toBe(mode === "local");
    }
  } finally { await page.close(); }
});

it("requests the settings destination only for a native settings return", () => {
  const postMessage = vi.fn();
  const host = { piikReturnToLauncher: true, ipc: { postMessage } };
  vi.stubGlobal("window", Object.assign(host, { top: host }));
  try {
    launcherReturn()?.();
    launcherReturn("settings")?.();
    expect(postMessage.mock.calls.map(([data]) => JSON.parse(data))).toEqual([
      { kind: "launcher" }, { kind: "launcher", settings: true },
    ]);
  } finally { vi.unstubAllGlobals(); }
});

it("returns to settings in supported Android windows and to the launcher on older hosts", () => {
  const assign = vi.fn();
  const host = { piikAndroidLauncher: {}, location: { assign } };
  vi.stubGlobal("window", Object.assign(host, { top: host }));
  try {
    launcherReturn("settings")?.();
    Object.assign(host, { piikAndroidLauncherSettings: {} });
    launcherReturn("settings")?.();
    launcherReturn()?.();
    expect(assign.mock.calls.flat()).toEqual(["piik://launcher", "piik://launcher/settings", "piik://launcher"]);
  } finally { vi.unstubAllGlobals(); }
});

it("opens App settings once over the launcher and preserves other URL state on refresh", async () => {
  const page = mount(async url => Response.json(url === "/api/app-launcher/bookmarks" ? { bookmarks: [] } : saved), "?settings=1&foo=1#section");
  const replaceState = vi.fn();
  vi.stubGlobal("history", { state: { tab: 2 }, replaceState });
  try {
    Object.assign(document, { body: page.container, dispatchEvent() {} });
    await page.render();
    expect(page.container.getElementsByTagName("dialog")[0]?.textContent).toContain(copy("client.appSettings"));
    expect(replaceState).toHaveBeenCalledWith({ tab: 2 }, "", new URL("http://127.0.0.1:39731/app?foo=1#section"));
    expect(page.button("client.sites.title")).toBeDefined();
  } finally { await page.close(); }
});

it("removes only the selected redirect rule and keeps the profile switch independent", async () => {
  const entry = "https://entry.example:9443";
  const hosts: Record<string, string> = { "https://other.example": "home.example", [entry]: "home.example" };
  let enabled = true;
  const changes: unknown[] = [];
  const page = mount(async (url, init) => {
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    if (url !== "/api/app-launcher/redirects") return Response.json(saved);
    if (init?.method === "POST") {
      const change = JSON.parse(String(init.body));
      changes.push(change);
      if ("enabled" in change) enabled = change.enabled;
      else delete hosts[change.entry];
    }
    return Response.json({ enabled, hosts });
  }, "?settings=1");
  vi.stubGlobal("history", { state: null, replaceState: vi.fn() });
  Object.assign(document, { body: page.container });
  try {
    await page.render();
    const toggle = page.button("client.redirect.allow");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(page.container.textContent).toContain(copy("client.redirect.rules"));
    const remove = Array.from(page.container.getElementsByTagName("button")).find(button =>
      button.getAttribute("aria-label") === t("en", "client.redirect.forget", { entry: "entry.example:9443" }));
    expect(remove).toBeDefined();
    await act(async () => page.dispatch("click", remove!));
    expect(changes).toEqual([{ entry, host: "home.example" }]);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(page.container.textContent).not.toContain("entry.example:9443");
    expect(page.container.textContent).toContain("other.example");
    await act(async () => page.dispatch("click", toggle));
    expect(changes).toEqual([{ entry, host: "home.example" }, { enabled: false }]);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(page.container.textContent).not.toContain(copy("client.redirect.rules"));
    expect(page.container.textContent).not.toContain("other.example");
  } finally { await page.close(); }
});

it("retries unreadable redirect settings and refreshes the rules on focus", async () => {
  let reads = 0;
  const page = mount(async url => {
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    if (url !== "/api/app-launcher/redirects") return Response.json(saved);
    if (++reads === 1) return new Response(null, { status: 503 });
    return Response.json({ enabled: true, hosts: reads === 2 ? { "https://entry.example": "home.example" } : {} });
  }, "?settings=1");
  vi.stubGlobal("history", { state: null, replaceState: vi.fn() });
  Object.assign(document, { body: page.container });
  try {
    await page.render();
    expect(page.button("client.redirect.allow")).toBeUndefined();
    expect(page.container.textContent).toContain(copy("client.redirect.settingsError"));
    await act(async () => page.dispatch("click", page.button("common.retry")));
    expect(page.button("client.redirect.allow").getAttribute("aria-checked")).toBe("true");
    expect(page.container.textContent).not.toContain(copy("client.redirect.settingsError"));
    expect(page.container.textContent).toContain("entry.example");
    await page.focus();
    expect(page.container.textContent).not.toContain("entry.example");
    expect(page.button("client.redirect.allow").getAttribute("aria-checked")).toBe("true");
    window.piikNativeActive = false;
    await act(() => { window.dispatchEvent(new Event("piik-window-activity")); });
    expect(reads).toBe(3);
    window.piikNativeActive = true;
    await act(() => { window.dispatchEvent(new Event("piik-window-activity")); });
    expect(reads).toBe(4);
    await page.focus();
    expect(reads).toBe(4);
  } finally { await page.close(); }
});

it("clears open and bookmark warnings after a lost settings reply without repeating either action", async () => {
  let enabled = false, writes = 0, opens = 0, saves = 0;
  const page = mount(async (url, init) => {
    if (url === "/api/app-launcher/bookmarks" && init?.method !== "POST") return Response.json({ bookmarks: [] });
    if (url === "/api/app-launcher/open" || url === "/api/app-launcher/bookmarks") {
      if (url.endsWith("/open")) opens++;
      else saves++;
      return Response.json({ detail: "redirect_disabled" }, { status: 503 });
    }
    if (url !== "/api/app-launcher/redirects") return Response.json(saved);
    if (init?.method === "POST") {
      writes++;
      enabled = JSON.parse(String(init.body)).enabled;
      throw new Error("lost reply");
    }
    return Response.json({ enabled, hosts: {} });
  }, "#recent=https%3A%2F%2Fentry.example");
  vi.stubGlobal("history", { state: null, replaceState: vi.fn() });
  Object.assign(document, { body: page.container });
  try {
    await page.render();
    const buttons = Array.from(page.container.getElementsByTagName("button"));
    const open = buttons.find(button => button.getAttribute("class") === "lr-site-row-open")!;
    const star = buttons.find(button => button.getAttribute("aria-label") === `${copy("client.bookmarks.add")} entry.example`)!;
    await act(async () => page.dispatch("click", open));
    await act(async () => page.dispatch("click", star));
    const warnings = Array.from(page.container.getElementsByTagName("p")).filter(p => p.textContent === copy("client.redirect.disabled"));
    expect(warnings).toHaveLength(2);
    await act(async () => page.dispatch("click", page.button("client.appSettings")));
    await act(async () => page.dispatch("click", page.button("client.redirect.allow")));
    expect(page.button("client.redirect.allow").getAttribute("aria-checked")).toBe("true");
    expect(page.container.textContent).not.toContain(copy("client.redirect.disabled"));
    expect(page.container.textContent).not.toContain(copy("client.redirect.settingsError"));
    expect([writes, opens, saves]).toEqual([1, 1, 1]);
  } finally { await page.close(); }
});

it("rechecks a disabled redirect warning when another window has enabled redirects", async () => {
  let enabled = false, reads = 0, opens = 0;
  const page = mount(async url => {
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [{ id: "1", name: "Home", origin: "https://entry.example" }] });
    if (url === "/api/app-launcher/open") {
      opens++;
      return Response.json({ detail: "redirect_disabled" }, { status: 503 });
    }
    if (url !== "/api/app-launcher/redirects") return Response.json(saved);
    reads++;
    return Response.json({ enabled, hosts: {} });
  });
  try {
    await page.render();
    const open = Array.from(page.container.getElementsByTagName("button")).find(button => button.getAttribute("class") === "lr-site-row-open")!;
    await act(async () => page.dispatch("click", open));
    await page.focus();
    expect(page.container.textContent).toContain(copy("client.redirect.disabled"));
    enabled = true;
    window.piikNativeActive = true;
    await act(() => { window.dispatchEvent(new Event("piik-window-activity")); });
    expect(page.container.textContent).not.toContain(copy("client.redirect.disabled"));
    await act(() => { window.dispatchEvent(new Event("piik-window-activity")); });
    expect([reads, opens]).toEqual([2, 1]);
  } finally { await page.close(); }
});

it("offers a manual open when an automatic startup encounters a redirect", async () => {
  const origin = "https://entry.example";
  const posts: unknown[] = [];
  const page = mount(async (url, init) => {
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    if (url === "/api/app-launcher/open") {
      posts.push(JSON.parse(String(init?.body)));
      return posts.length === 1 ? Response.json({ detail: "redirect_manual" }, { status: 503 }) : Response.json({ opened: true });
    }
    return Response.json({ ...saved, windowNavigation: true, sites: [origin], startupSite: origin });
  }, "?start=1");
  vi.stubGlobal("history", { state: null, replaceState: vi.fn() });
  try {
    await page.render();
    expect(page.container.textContent).toContain(copy("client.redirect.manual"));
    expect(page.container.textContent).not.toContain(copy("client.redirect.disabled"));
    const form = Array.from(page.container.getElementsByTagName("form")).find(node => node.getAttribute("class") === "lr-site-bookmark-open")!;
    await act(async () => page.dispatch("submit", form));
    expect(posts).toEqual([{ url: expect.stringContaining(origin) }, { url: expect.stringContaining(origin), via: [] }]);
  } finally { await page.close(); }
});

it("Android returns to the entry for this redirected visit only", () => {
  const session = new Map<string, string>();
  vi.stubGlobal("window", { piikAndroidLauncher: {}, sessionStorage: {
    getItem: session.get.bind(session), setItem: session.set.bind(session),
  } });
  try {
    const site = "https://home.example:9443";
    rememberAndroidVisit("https://entry.example/#private", site);
    expect(recentEntry(site)).toBe("https://entry.example");
    expect(recentEntry("https://other.example")).toBe("https://other.example");
    expect([...session.values()].join("")).not.toContain("private");
    rememberAndroidVisit(site, site);
    expect(recentEntry(site)).toBe(site);
  } finally { vi.unstubAllGlobals(); }
});

it("saves the just visited origin once from the launcher without granting App access", async () => {
  const origin = "https://weekend.example:9443";
  const posts: unknown[] = [];
  const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    if (url === "/api/app-launcher/bookmarks") {
      if (init?.method === "POST") posts.push(JSON.parse(String(init.body)));
      return Response.json({ bookmarks: posts.length ? [{ id: "1", origin, name: "" }] : [] });
    }
    return Response.json({ ...saved, windowNavigation: true });
  });
  const page = mount(fetcher, "#recent=" + encodeURIComponent(origin));
  const replaceState = vi.fn();
  vi.stubGlobal("history", { state: null, replaceState });
  try {
    await page.render();
    expect(replaceState).toHaveBeenCalledWith(null, "", new URL(page.location.origin + "/app"));
    const row = () => Array.from(page.container.getElementsByTagName("button"))
      .filter(button => button.getAttribute("class") === "lr-site-row-open");
    expect(row()).toHaveLength(1);
    expect(row()[0].textContent).toContain(copy("client.sites.recent"));
    expect(page.container.getElementsByTagName("dialog")).toHaveLength(0);
    expect(posts).toHaveLength(0);
    const star = Array.from(page.container.getElementsByTagName("button"))
      .find(button => button.getAttribute("aria-label") === `${copy("client.bookmarks.add")} weekend.example:9443`)!;
    await act(() => page.dispatch("click", star));
    expect(posts).toEqual([{ origin, name: "", via: [] }]);
    expect(row()).toHaveLength(1);
    expect(row()[0].textContent).toContain(copy("client.sites.saved"));
    expect(row()[0].textContent).not.toContain(copy("client.sites.allowed"));
    expect(fetcher.mock.calls.every(([url]) => url === "/api/app-launcher" || url === "/api/app-launcher/bookmarks")).toBe(true);
  } finally { await page.close(); }
});

it.each(["https://weekend.example/#room=private", "https://guest@weekend.example", "not-an-origin", "http://127.0.0.1:39731"])(
  "drops a recent entry that is not an external channel origin (%s)", async recent => {
    const page = mount(async url => Response.json(url === "/api/app-launcher/bookmarks" ? { bookmarks: [] } : saved),
      "#recent=" + encodeURIComponent(recent));
    vi.stubGlobal("history", { state: null, replaceState: vi.fn() });
    try {
      await page.render();
      expect(page.container.textContent).not.toContain(copy("client.sites.recent"));
      expect(page.container.textContent).not.toContain("weekend.example");
    } finally { await page.close(); }
  },
);

it("opens the bookmark editor directly from the empty launcher sidebar", async () => {
  const page = mount(async url => Response.json(url === "/api/app-launcher/bookmarks" ? { bookmarks: [] } : saved));
  try {
    await page.render();
    Object.assign(document, { body: page.container, dispatchEvent() {} });
    const add = page.button("client.bookmarks.add");
    expect(add).toBeDefined();
    await act(() => page.dispatch("click", add));
    expect(page.button("client.bookmarks.save")).toBeDefined();
  } finally { await page.close(); }
});

it("shows the channel check and redirect error when opening a bookmark from the phone drawer", async () => {
  const origin = "https://entry.example";
  let finish!: (response: Response) => void;
  const page = mount(async url => {
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [{ id: "1", name: "", origin }] });
    if (url === "/api/app-launcher/open") return new Promise<Response>(resolve => { finish = resolve; });
    return Response.json(saved);
  });
  Object.assign(window, { innerWidth: 390, innerHeight: 844 });
  try {
    await page.render();
    const toggle = page.button("client.sites.title");
    await act(() => page.dispatch("click", toggle));
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const open = Array.from(page.container.getElementsByTagName("button")).find(button =>
      button.getAttribute("aria-label") === `${copy("client.bookmarks.open")} ${origin}`)!;
    await act(() => page.dispatch("click", open));
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    const main = Array.from(page.container.getElementsByTagName("div")).find(el => el.getAttribute("class") === "lr-launcher-main")!;
    expect(main.hasAttribute("inert")).toBe(false);
    expect(main.textContent).toContain(copy("channel.siteEntry.checkingSite"));
    await act(() => finish(Response.json({ detail: "redirect_disabled" }, { status: 503 })));
    expect(main.textContent).toContain(copy("client.redirect.disabled"));
    expect(page.button("common.retry")).toBeDefined();
  } finally { await page.close(); }
});

it("returns from the saved-sites drawer to the start of the launcher and focuses its heading", async () => {
  const page = mount(async url => Response.json(url === "/api/app-launcher/bookmarks" ? { bookmarks: [] } : saved));
  Object.assign(window, { innerWidth: 390 });
  try {
    await page.render();
    const toggle = page.button("client.sites.title");
    await act(() => page.dispatch("click", toggle));
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const main = Array.from(page.container.getElementsByTagName("div")).find(el => el.getAttribute("class") === "lr-launcher-main")!;
    const heading = page.container.getElementsByTagName("h1")[0]!;
    const scrollIntoView = vi.fn(), focus = vi.fn(() => expect(main.hasAttribute("inert")).toBe(false));
    Object.assign(main, { scrollTo() {}, scrollIntoView });
    Object.assign(heading, { focus });
    const home = page.button("brand.home");
    expect(home).toBeDefined();
    await act(() => page.dispatch("click", home));
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "start" });
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  } finally { await page.close(); }
});

it("renders cleanly when the App reports unfamiliar launcher states and modes", async () => {
  const futureState = {
    ...saved,
    startupMode: "future_startup_mode",
    publication: { mode: "future_publication_mode", publicOrigin: "https://future.example" },
    invitation: { state: "future_invitation_state", detail: "new field" },
    quitPreference: "future_quit_preference",
    quitBackgroundSupported: true,
  };
  const fetcher = vi.fn<typeof fetch>(async url => {
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    if (url === "/api/app-launcher") return Response.json(futureState);
    throw new Error("Unexpected request: " + url);
  });
  const page = mount(fetcher);
  try {
    await page.render();
    expect(page.container.textContent).not.toContain(copy("client.launch.loadFailed"));
    expect(page.button("client.launch.startAgain")).toBeDefined();
    expect(page.container.textContent).not.toContain(copy("client.launcher.publishedLink"));
    expect(page.container.textContent).not.toContain(copy("client.launcher.publishedLocal"));

    const { AppQuitSettings } = await import("../src/client/pages/AppQuitSettings");
    Object.assign(document, { body: page.container, dispatchEvent() {} });
    await act(() => page.root.render(createElement(AppQuitSettings, { available: true, onClose: vi.fn() })));
    expect(page.container.textContent).not.toContain(copy("client.launch.loadFailed"));
    const select = page.container.getElementsByTagName("select")[0];
    expect(select).toBeDefined();
    expect(Array.from(select!.getElementsByTagName("option"), option => option.getAttribute("value")))
      .toEqual(["", "ask", "background", "quit"]);
    expect((select!.getElementsByTagName("option")[0] as HTMLOptionElement).selected).toBe(true);
  } finally { await page.close(); }

  const malformed = mount(async url => url === "/api/app-launcher/bookmarks"
    ? Response.json({ bookmarks: [] })
    : Response.json({ ...saved, invitation: { state: "published", origin: "not-a-url", reachable: true } }));
  try {
    await malformed.render();
    expect(malformed.container.textContent).toContain(copy("client.launch.loadFailed"));
  } finally { await malformed.close(); }
});
