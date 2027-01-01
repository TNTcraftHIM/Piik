import { act, createElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { PIIK_TUNNEL_SERVER, SiteStartControls, type AddressProvider, type PublicSource } from "../src/client/components/living/LauncherForm";
import { SiteManagement } from "../src/client/components/living/SiteManagement";
import { recentEntry, rememberAndroidVisit } from "../src/client/lib/app-launch";
import { launcherReturn } from "../src/client/native/activation";
import { completeSiteAddress, isQuickTunnelAddress, openLauncherSite, siteEntryError, siteEntryURL } from "../src/client/lib/site-address";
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
const running = { ...saved, target, launchId: "running" };
const copy = (key: Parameters<typeof t>[1]) => t("en", key);

function mount(fetcher: typeof fetch, search = "", motion: Record<string, string> = {}) {
  const dom = mountReactDOM();
  vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: (name: string) => motion[name] ?? "0ms" }));
  const events = new EventTarget();
  const location = Object.assign(new URL("http://127.0.0.1:39731/app" + search), { replace: vi.fn(), reload: vi.fn() });
  Object.assign(window, { location, clearInterval,
    matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events), dispatchEvent: events.dispatchEvent.bind(events) });
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("location", location);
  vi.stubGlobal("history", { state: null, replaceState(_state: unknown, _title: string, url: URL) { location.href = url.href; } });
  vi.stubGlobal("fetch", fetcher);
  setCopy({ lang: "en" });
  return { ...dom, location, render: async () => {
    const { AppLauncherPage } = await import("../src/client/pages/AppLauncherPage");
    await act(() => dom.root.render(createElement(AppLauncherPage)));
  },
    focus: () => act(() => { events.dispatchEvent(new Event("focus")); }),
    show: () => act(() => { events.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false })); }),
    restore: () => act(() => { events.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true })); }),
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
    expect(page.container.textContent).toContain(copy("client.launch.link"));
    expect(page.container.textContent).not.toContain(copy("common.loading"));
  } finally { await page.close(); }
});

it("keeps the saved external host but retires its invitation when the App stops", async () => {
  const publicOrigin = "https://channel.example";
  const external = { ...saved, startupMode: "external", publicOrigin, publication: { mode: "external", publicOrigin } };
  let state: object = { ...external, target };
  const page = mount(vi.fn(async url => Response.json(url === "/api/app-launcher/bookmarks" ? { bookmarks: [] } : state)));
  try {
    await page.render();
    expect(page.button("common.copy")).toBeDefined();
    state = external;
    await page.focus();
    expect(page.container.textContent).toContain("channel.example");
    expect(Boolean(page.button("common.copy"))).toBe(false);
    expect(Array.from(page.container.getElementsByTagName("a")).some(a => a.getAttribute("href") === publicOrigin)).toBe(false);
  } finally { await page.close(); }
});

it.each([
  { address: "https://192.0.2.1:8787", state: { publication: { mode: "local" }, localCertificate: { origin: "https://192.0.2.1:8787" } } },
  { address: "https://channel.example", state: { publication: { mode: "external" }, publicOrigin: "https://channel.example" } },
] as const)("offers the address in use for copying before a fixed address that does not open ($address)", async ({ address, state }) => {
  const fixed = "https://k7qmvxrw3nfpld5s.tunnel.example";
  const page = mount(vi.fn(async url => Response.json(url === "/api/app-launcher/bookmarks" ? { bookmarks: [] }
    : { ...running, ...state, tunnel: { server: "https://tunnel.example", state: "offline", url: fixed } })));
  try {
    await page.render();
    const row = page.container.textContent!.indexOf(copy("client.connect.siteAddress") + " " + address + copy("common.copy"));
    expect(row).toBeGreaterThan(-1);
    expect(row).toBeLessThan(page.container.textContent!.indexOf(copy("client.connect.siteAddress") + " " + fixed));
  } finally { await page.close(); }
});

it("asks the person's own address when the launcher opens, and again only while it has not opened", async () => {
  const publicOrigin = "https://channel.example";
  let reply: object = { origin: publicOrigin, check: "unverified" };
  const fetcher = vi.fn(async (url: RequestInfo | URL) => Response.json(url === "/api/app-launcher/bookmarks" ? { bookmarks: [] }
    : url === "/api/app-launcher/address/check" ? reply : { ...running, publication: { mode: "external", publicOrigin }, publicOrigin }));
  const page = mount(fetcher);
  const says = (key: Parameters<typeof t>[1]) => page.container.textContent!.includes(copy(key));
  try {
    await page.render();
    expect(says("client.launch.address.check.unverified")).toBe(true);
    reply = { origin: publicOrigin, check: "different_channel" };
    await page.focus();
    expect([says("client.launch.address.check.unverified"), says("client.launch.address.check.differentChannel")]).toEqual([false, true]);
    reply = { origin: publicOrigin, check: "verified" };
    await page.focus();
    expect(says("client.launch.address.check.differentChannel")).toBe(false);
    await page.focus();
    expect(fetcher.mock.calls.filter(([url]) => url === "/api/app-launcher/address/check")).toHaveLength(3);
  } finally { await page.close(); }
});

it("keeps what an own address check found with the launch it was made for", async () => {
  const publicOrigin = "https://channel.example", external = { publication: { mode: "external", publicOrigin }, publicOrigin };
  let state: object = { ...running, ...external };
  const asked: { body: unknown; signal: AbortSignal; answer(check: string): Promise<void>; refuse(): Promise<void> }[] = [];
  const page = mount(vi.fn((url, init) => {
    if (url !== "/api/app-launcher/address/check") return Promise.resolve(Response.json(url === "/api/app-launcher/bookmarks" ? { bookmarks: [] } : state));
    return new Promise<Response>(resolve => asked.push({
      body: JSON.parse(init!.body as string), signal: init!.signal!,
      // It answers even once nobody waits for it.
      answer: check => act(async () => resolve(Response.json({ origin: publicOrigin, check }))),
      refuse: () => act(async () => resolve(Response.json({ detail: "No public address to check" }, { status: 409 }))),
    }));
  }));
  const says = () => (["unverified", "differentChannel"] as const).filter(found => page.container.textContent!.includes(copy(`client.launch.address.check.${found}`)));
  try {
    await page.render();
    // Coming back and an ordinary show meet the question under way. Only a page kept for Back asks anew.
    await page.focus(); await page.focus(); await page.show();
    expect(asked.map(({ body, signal }) => [body, signal.aborted])).toEqual([[{ launchId: "running" }, false]]);
    await page.restore(); await page.focus();
    expect(asked.map(({ signal }) => signal.aborted)).toEqual([true, false]);
    await asked[0].answer("different_channel");
    expect(says()).toEqual([]);
    await asked[1].answer("unverified");
    expect(says()).toEqual(["unverified"]);

    // The request stays with the finding until its answer comes.
    await act(() => page.dispatch("click", page.button("common.retry")));
    expect(page.button("common.retry").getAttribute("aria-busy")).toBe("true");
    await asked[2].answer("verified");
    expect([says(), page.button("common.retry")]).toEqual([[], undefined]);
    await page.focus();
    expect(asked).toHaveLength(3);

    // Another window restarted the channel with the same address.
    state = { ...running, ...external, launchId: "second" };
    await page.focus();
    expect(asked[3].body).toEqual({ launchId: "second" });
    state = { ...running, ...external, launchId: "third" };
    await page.focus();
    await asked[3].answer("different_channel");
    expect([says(), asked[3].signal.aborted, asked[4].body]).toEqual([[], true, { launchId: "third" }]);
    // The App knows of a later launch than this window does.
    state = { ...running, ...external, launchId: "fourth" };
    await asked[4].refuse();
    expect(asked[5].body).toEqual({ launchId: "fourth" });
    state = { ...running, launchId: "fifth", invitation: { state: "published", origin: "https://quiet-river.trycloudflare.com" }, publication: { mode: "link" } };
    await page.focus();
    await asked[5].answer("unverified");
    expect([says(), asked.length]).toEqual([[], 6]);
  } finally { await page.close(); }
});

it("supersedes a focus read sampled before the address check rejected its launch", async () => {
  const publicOrigin = "https://channel.example";
  const old = { ...running, publicOrigin, publication: { mode: "external", publicOrigin } };
  const checks: string[] = [];
  let reads = 0, release!: () => void;
  const page = mount(vi.fn(async (url, init) => {
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    if (url === "/api/app-launcher/address/check") {
      checks.push(JSON.parse(init!.body as string).launchId);
      if (checks.length === 2) return Response.json({ detail: "No public address to check" }, { status: 409 });
      return Response.json({ origin: publicOrigin, check: checks.length === 1 ? "unverified" : "verified" });
    }
    const sampled = ++reads > 2 ? { ...old, launchId: "new" } : old;
    if (reads === 2) await new Promise<void>(resolve => { release = resolve; });
    return Response.json(sampled);
  }));
  try {
    await page.render();
    await page.focus();
    await act(() => release());
    expect(checks).toEqual(["running", "running", "new"]);
    expect(reads).toBe(3);
    expect(page.container.textContent).not.toContain(copy("client.launch.address.check.unverified"));
  } finally { await page.close(); }
});

it("does not repeat a refused address check when the refreshed launch is unchanged", async () => {
  const publicOrigin = "https://channel.example";
  let checks = 0, reads = 0;
  const page = mount(vi.fn(async url => {
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    if (url === "/api/app-launcher/address/check") {
      checks++;
      return Response.json({}, { status: 409 });
    }
    reads++;
    return Response.json({ ...running, publicOrigin, publication: { mode: "external", publicOrigin } });
  }));
  try {
    await page.render();
    expect([checks, reads]).toEqual([1, 2]);
  } finally { await page.close(); }
});

it("ignores a delayed failure after a restored launcher has verified the same address", async () => {
  const publicOrigin = "https://channel.example";
  const answers: ((response: Response) => void)[] = [];
  const page = mount(vi.fn<typeof fetch>(async url => {
    if (url === "/api/app-launcher/address/check")
      return new Promise<Response>(resolve => answers.push(resolve));
    return Response.json(url === "/api/app-launcher/bookmarks" ? { bookmarks: [] }
      : { ...running, publication: { mode: "external", publicOrigin }, publicOrigin });
  }));
  try {
    await page.render();
    await page.restore();
    expect(answers).toHaveLength(2);
    await act(async () => answers[1](Response.json({ origin: publicOrigin, check: "verified" })));
    await act(async () => answers[0](Response.json({ origin: publicOrigin, check: "different_channel" })));
    expect(page.container.textContent).not.toContain(copy("client.launch.address.check.differentChannel"));
    expect(page.button("common.retry")).toBeUndefined();
    await page.focus();
    expect(answers).toHaveLength(2);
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
    expect(page.container.textContent).toContain(copy("client.launch.link"));
    expect(page.container.textContent).not.toContain(copy("client.launch.loadFailed"));
    expect(fetcher.mock.calls.filter(([url]) => url === "/api/app-launcher")).toHaveLength(2);
  } finally { await page.close(); }
});

it("a stationary approval follows remote changes at the slow rate while a tunnel connects", async () => {
  const origin = "https://weekend.example";
  const postMessage = vi.fn();
  let sites: string[] = [];
  const fetcher = vi.fn(async () => Response.json({ ...running, sites,
    tunnel: { server: "https://tunnel.example", state: "connecting" } }));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const page = mount(fetcher, "?site=" + encodeURIComponent(origin));
  Object.assign(window, { opener: { postMessage } });
  try {
    await page.render();
    sites = [origin];
    await act(() => vi.advanceTimersByTimeAsync(4_999));
    expect(fetcher).toHaveBeenCalledOnce();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: "piik-app-approved", site: origin }, origin);
    sites = [];
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(page.button("client.connect.approve")).toBeDefined();
    expect(fetcher).toHaveBeenCalledTimes(3);
    sites = [origin];
    await page.focus();
    expect(postMessage).toHaveBeenCalledTimes(2);
    sites = [];
    await page.restore();
    expect(page.button("client.connect.approve")).toBeDefined();
  } finally { await page.close(); vi.useRealTimers(); }
});

it("approval sees the local channel as soon as its launch finishes", async () => {
  const origin = saved.siteAddress, postMessage = vi.fn();
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ ...saved, starting: true }))
    .mockResolvedValueOnce(Response.json({ ...running, localSite: origin }));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const page = mount(fetcher, "?site=" + encodeURIComponent(origin));
  Object.assign(window, { opener: { postMessage } });
  try {
    await page.render();
    await act(() => vi.advanceTimersByTimeAsync(750));
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: "piik-app-approved", site: origin }, origin);
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(fetcher).toHaveBeenCalledTimes(2);
  } finally { await page.close(); vi.useRealTimers(); }
});

it.each([{ committed: false }, { committed: true }])("reads the App after cancelling approval ($committed committed)", async ({ committed }) => {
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
    if (committed) expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: "piik-app-approved", site: origin }, origin);
  } finally { await page.close(); }
});

it.each(["?start=1", "?enter=1"])("enters a running pre-3.2 App once when the launcher outlives it (%s)", async search => {
  const entry = vi.fn();
  const page = mount(async path => {
    if (path === "/api/app-launcher") return Response.json({ ...saved, target, startupMode: "link" });
    if (path === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    if (path === "/api/app-launcher/owner-entry") {
      entry();
      return Response.json({ target });
    }
    throw new Error("unexpected command");
  }, search);
  try {
    await page.render();
    expect(entry).toHaveBeenCalledOnce();
    await page.focus();
    expect(entry).toHaveBeenCalledOnce();
    expect(page.button("client.launch.stop")).toBeUndefined();
    expect(page.button("client.launch.change")).toBeUndefined();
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

it("keeps a failed entry on screen while the channel runs", async () => {
  let state: object = { ...running, launchId: "first", invitation: { state: "published", origin: "https://channel.example", reachable: null } };
  const page = mount(async url => {
    if (url === "/api/app-launcher") return Response.json(state);
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    return Response.json({}, { status: 503 });
  });
  const failed = () => page.container.textContent!.includes(copy("client.launch.error"));
  try {
    await page.render();
    await act(() => page.dispatch("click", Array.from(page.container.getElementsByTagName("a")).find(link => link.getAttribute("href") === "/app?enter=1")));
    expect(failed()).toBe(true);
    await page.focus();
    expect(failed()).toBe(true);
    state = { ...state, invitation: { state: "unavailable", reason: "transport" } };
    await page.focus();
    expect(failed()).toBe(true);
    state = saved;
    await page.focus();
    expect(failed()).toBe(false);
  } finally { await page.close(); }
});

it("enters once for the opening instruction, whatever the person does on the launcher afterwards", async () => {
  const entries = vi.fn();
  const page = mount(async url => {
    if (url === "/api/app-launcher") return Response.json({ ...running, invitation: { state: "unavailable", reason: "transport" } });
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    if (url === "/api/app-launcher/address/replace") return Response.json({ asked: true });
    entries();
    return Response.json({}, { status: 503 });
  }, "?enter=1&foo=1");
  try {
    await page.render();
    await act(() => page.dispatch("click", page.button("client.launch.address.acquire")));
    expect(entries).toHaveBeenCalledOnce();
    expect(page.location.search).toBe("?foo=1");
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

it("drops an open stop confirmation when a new launch replaces it", async () => {
  let launchId = "original";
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
  } finally { await page.close(); }
});

it("discards a tunnel key draft when the same node asks again for a different registration or launch", async () => {
  const server = "https://tunnel.example";
  let launchId = "first", url: string | undefined = "https://old.tunnel.example";
  const page = mount(async path => {
    if (path === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    if (path === "/api/app-launcher") return Response.json({ ...running, launchId,
      publication: { mode: "tunnel", tunnelServer: server }, tunnel: { server, url, state: "unavailable", reason: "join_key" } });
    throw new Error("Unexpected request: " + path);
  });
  const field = () => Array.from(page.container.getElementsByTagName("input")).find(input => input.type === "password")!;
  try {
    await page.render();
    field().value = "draft";
    await page.focus();
    expect(field().value).toBe("draft");
    url = undefined;
    await page.focus();
    expect(field().value).not.toBe("draft");
    field().value = "second draft";
    launchId = "second";
    await page.focus();
    expect(field().value).not.toBe("second draft");
  } finally { await page.close(); }
});

it("does not fall back to revocation after an unsupported replacement and keeps explicit offline revocation", async () => {
  const server = "https://tunnel.example", url = "https://old.tunnel.example";
  const publication = { mode: "tunnel", tunnelServer: server };
  let state: object = { ...running, launchId: "a", publication, tunnel: { server, url, state: "active" } };
  const requests: unknown[] = [];
  const page = mount(async (path, init) => {
    if (path === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    if (path === "/api/app-launcher") return Response.json(state);
    if (path === "/api/app-launcher/tunnel") {
      requests.push(JSON.parse(String(init?.body)));
      return Response.json({ detail: "unsupported" }, { status: 400 });
    }
    throw new Error("Unexpected request: " + path);
  });
  const press = (key: Parameters<typeof copy>[0]) => act(() => page.dispatch("click", page.button(key)));
  try {
    await page.render();
    await press("client.launch.address.replace");
    await press("client.launch.address.replace");
    expect(requests).toEqual([{ action: "replace", tunnelServer: server, url }]);
    expect(page.button("client.launch.tunnel.retire")).toBeUndefined();
    state = { ...saved, publication, tunnel: { server, url, state: "offline" } };
    await page.focus();
    expect(page.button("client.launch.address.replace")).toBeUndefined();
    await press("client.launch.tunnel.retire");
    expect(page.container.textContent).toContain(copy("client.launch.tunnel.retireNote"));
    await press("client.launch.tunnel.retire");
    expect(requests.slice(1)).toEqual([{ action: "retire", tunnelServer: server, url }]);
    state = { ...running, launchId: "b", publication: { mode: "local" }, tunnel: { server, url, state: "offline", reason: "different_channel" } };
    await page.focus();
    expect(page.button("client.launch.tunnel.retire")).toBeDefined();
    expect(page.button("client.launch.address.replace")).toBeUndefined();
    expect(page.container.textContent).toContain(copy("client.launch.tunnel.otherChannel"));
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
    const start = page.button("client.launcher.start");
    expect(start.getAttribute("class")).toContain("is-primary");
    expect(page.button("client.connect.openSite").getAttribute("class")).not.toContain("is-primary");
    await act(() => page.dispatch("click", start));
    const launches = fetcher.mock.calls.filter(([url]) => url === "/api/app-launcher/launch");
    expect(launches).toHaveLength(1);
    expect(JSON.parse(String(launches[0]![1]?.body))).toEqual({ mode: "tunnel", tunnelServer: PIIK_TUNNEL_SERVER, port: saved.sitePort, language: "en" });
    expect(page.location.replace).toHaveBeenCalledOnce();
  } finally { await page.close(); }
});

it.each([
  { answer: 60, opens: 1_200, draw: "760ms", show: "440ms" },
  { answer: 60, opens: 1_200, draw: ".76s", show: ".44s" },
  { answer: 4_000, opens: 4_440, draw: "760ms", show: " .44s " },
])("opens the channel after drawing $draw and showing ready $show (answer after $answer ms)", async ({ answer, opens, draw, show }) => {
  const page = mount(async url => {
    if (url === "/api/app-launcher") return Response.json(saved);
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    if (url === "/api/app-launcher/launch") {
      await new Promise(resolve => setTimeout(resolve, answer));
      return Response.json({ target });
    }
    if (url === "/api/app-launcher/owner-entry") return Response.json({ target });
    throw new Error("Unexpected request: " + url);
  }, "", { "--motion-launch-draw": draw, "--motion-launch-show": show });
  try {
    await page.render();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const pass = (time: number) => act(() => vi.advanceTimersByTimeAsync(time));
    await act(() => page.dispatch("click", page.button("client.launcher.start")));
    expect(page.button("client.launch.starting").getAttribute("aria-disabled")).toBe("true");
    await pass(opens - 440 - 1);
    expect(page.button("client.launch.starting")).toBeDefined();
    await pass(1);
    expect(page.button("client.launcher.started")).toBeDefined();
    await pass(439);
    expect(page.location.replace).not.toHaveBeenCalled();
    await pass(1);
    expect(page.location.replace).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); await page.close(); }
});

it("shows the running channel again when Back restores the launcher during a state read", async () => {
  let started = false, reads = 0;
  const page = mount(async url => {
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    // The read never answers: the channel's page took the window meanwhile.
    if (url === "/api/app-launcher") return started && ++reads === 1 ? new Promise<Response>(() => {})
      : Response.json({ ...(started ? running : saved), windowNavigation: true });
    if (url === "/api/app-launcher/launch") { started = true; return Response.json({ target }); }
    if (url === "/api/app-launcher/owner-entry") return Response.json({ target });
    if (url === "/api/app-launcher/open") return Response.json({ opened: true });
    throw new Error("Unexpected request: " + url);
  });
  Object.assign(window, { piikNativeWindow: "integrated" });
  try {
    await page.render();
    await act(() => page.dispatch("click", page.button("client.launcher.start")));
    expect(page.button("client.launcher.started")).toBeDefined();
    expect(reads).toBe(0);
    await page.focus();
    expect(page.button("client.launcher.started")).toBeDefined();
    expect(reads).toBe(1);
    await page.restore();
    expect(page.button("client.launcher.started")).toBeUndefined();
    expect(page.container.textContent).toContain(copy("client.connect.continue"));
  } finally { Reflect.deleteProperty(window, "piikNativeWindow"); await page.close(); }
});

it.each(["owner-entry", "open"])("Back retires Continue while %s is pending", async pending => {
  let finish!: (response: Response) => void;
  let signal: AbortSignal | null | undefined;
  const page = mount(async (url, init) => {
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    if (url === "/api/app-launcher") return Response.json({ ...running, windowNavigation: true });
    if (url === `/api/app-launcher/${pending}`) {
      signal = init?.signal;
      return new Promise<Response>(resolve => { finish = resolve; });
    }
    if (url === "/api/app-launcher/owner-entry") return Response.json({ target });
    return Response.json({ opened: false });
  });
  const assign = vi.fn();
  Object.assign(location, { assign });
  Object.assign(window, { piikNativeWindow: "integrated" });
  try {
    await page.render();
    const link = () => Array.from(page.container.getElementsByTagName("a")).find(a => a.getAttribute("href") === "/app?enter=1")!;
    await act(() => page.dispatch("click", link()));
    expect(link().getAttribute("aria-busy")).toBe("true");
    await page.restore();
    await act(() => finish(Response.json(pending === "open" ? { opened: false } : { target })));
    expect(assign).not.toHaveBeenCalled();
    expect(signal?.aborted).toBe(true);
    expect(link().getAttribute("aria-busy")).not.toBe("true");
  } finally { Reflect.deleteProperty(window, "piikNativeWindow"); await page.close(); }
});

it.each(["owner-entry", "open"])("a late %s cannot unlock Continue on the next visit", async pending => {
  const requests: { finish(response: Response): void }[] = [];
  const page = mount(async url => {
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    if (url === "/api/app-launcher") return Response.json({ ...running, windowNavigation: true });
    if (url === `/api/app-launcher/${pending}`) return new Promise<Response>(finish => { requests.push({ finish }); });
    if (url === "/api/app-launcher/owner-entry") return Response.json({ target });
    return Response.json({ opened: true });
  });
  Object.assign(window, { piikNativeWindow: "integrated" });
  const link = () => Array.from(page.container.getElementsByTagName("a")).find(a => a.getAttribute("href") === "/app?enter=1")!;
  const press = () => act(() => page.dispatch("click", link()));
  try {
    await page.render();
    await press();
    await page.restore();
    await press();
    expect(requests).toHaveLength(2);
    await act(() => requests[0]!.finish(Response.json({}, { status: 503 })));
    expect(link().getAttribute("aria-busy")).toBe("true");
    expect(page.container.textContent).not.toContain(copy("client.launch.error"));
    await press();
    expect(requests).toHaveLength(2);
    await act(() => requests[1]!.finish(Response.json(pending === "open" ? { opened: true } : { target })));
    await page.restore();
    expect(link().getAttribute("aria-busy")).not.toBe("true");
  } finally { Reflect.deleteProperty(window, "piikNativeWindow"); await page.close(); }
});

it("enters the running channel once however often Continue is pressed", async () => {
  const requests: string[] = [];
  let answer!: (response: Response) => void;
  const page = mount(async url => {
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    if (url === "/api/app-launcher") return Response.json({ ...running, windowNavigation: true });
    requests.push(String(url));
    if (url === "/api/app-launcher/owner-entry") return new Promise<Response>(resolve => { answer = resolve; });
    if (url === "/api/app-launcher/open") return Response.json({ opened: true });
    throw new Error("Unexpected request: " + url);
  });
  Object.assign(window, { piikNativeWindow: "integrated" });
  const press = () => act(() => page.dispatch("click", Array.from(page.container.getElementsByTagName("a"))
    .find(link => link.getAttribute("href") === "/app?enter=1")));
  const once = ["/api/app-launcher/owner-entry", "/api/app-launcher/open"];
  try {
    await page.render();
    await press();
    await press();
    expect(requests).toEqual(once.slice(0, 1));
    await act(() => answer(Response.json({ target })));
    await press();
    expect(requests).toEqual(once);
    expect(page.container.textContent).not.toContain(copy("client.launch.error"));
    await page.restore();
    await press();
    expect(requests).toEqual([...once, once[0]]);
  } finally { Reflect.deleteProperty(window, "piikNativeWindow"); await page.close(); }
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

it("shows the saved reverse proxy even when a tunnel node is remembered", async () => {
  const publication = { mode: "external", publicOrigin: "https://channel.example:8443", tunnelServer: PIIK_TUNNEL_SERVER };
  const page = mount(async url => Response.json(url === "/api/app-launcher/bookmarks" ? { bookmarks: [] } : { ...saved, publication }));
  try {
    await page.render();
    expect(page.container.textContent).toContain(t("en", "client.launcher.publishedExternal", { address: "channel.example:8443" }));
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
    expect(page.container.textContent).toContain(copy("client.launcher.publishedLink"));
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
    if (!automatic) await act(() => page.dispatch("click", page.button("client.launcher.start")));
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
    await act(() => page.dispatch("click", page.button("client.launcher.start")));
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
    const labels = Array.from(page.container.getElementsByTagName("dialog")[0]!.getElementsByTagName("button"), button => button.getAttribute("aria-label"));
    expect(labels).toContain(copy("client.launcher.start"));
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
  { mode: "link", invitation: { state: "published", origin: "https://channel.example" } },
  { mode: "link", invitation: { state: "acquiring", attempt: 1 } },
  { mode: "link", invitation: { state: "acquiring", attempt: 2, lastFailure: { reason: "tunnel-exited" } } },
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
    const temporary = address.invitation?.state === "published";
    await act(() => page.dispatch("click", page.button("client.launch.stop")));
    expect(page.container.textContent).toContain(copy(temporary ? "client.launch.stopTemporaryNote" : "client.launch.stopNote"));
    await act(() => page.dispatch("click", page.button("common.cancel")));
    await act(() => page.dispatch("click", page.button("client.launch.change")));
    expect(page.button("client.launch.restart")).toBeDefined();
    if (mode === "link" || mode === "tunnel") {
      const current = copy(mode === "link" ? "client.launch.temporaryTunnel" : "client.launch.tunnel");
      const provider = Array.from(page.container.getElementsByTagName("label"))
        .find(label => label.textContent?.endsWith(current))!.getElementsByTagName("input")[0]!;
      expect(provider.checked).toBe(true);
    }
    const form = Array.from(page.container.getElementsByTagName("form")).find(node => node.getAttribute("class")?.includes("lr-client-launch-panel"))!;
    await act(() => page.dispatch("submit", form));
    expect(page.container.textContent).toContain(copy(temporary ? "client.launch.restartTemporaryNote" : "client.launch.restartNote"));
    expect(page.container.textContent).not.toContain(copy("client.launch.restartMovesNote"));
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  } finally { await page.close(); }
});

it.each(["restart", "cancel", "failed", "lost reply", "lost success", "replaced", "external stop", "port conflict", "conflict", "edited"] as const)(
  "applies a draft only after confirming the current launch and its retirement (%s)", async scenario => {
    const publication = { mode: "tunnel", tunnelServer: "https://tunnel.example" };
    // A tunnel that never gave an address leaves friends with nothing to lose.
    const tunnel = { server: publication.tunnelServer, ...(scenario === "cancel" ? { state: "unavailable", reason: "transport" }
      : { state: "active", url: "https://k7qmvxrw3nfpld5s.tunnel.example" }) };
    let state: object = { ...running, launchId: "original", publication, tunnel };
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
      expect(page.container.textContent!.includes(copy("client.launch.restartMovesNote"))).toBe(scenario !== "cancel");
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

it("gives automatic App access to the local address alone, not to its public invitation", () => {
  const localSite = "http://127.0.0.1:8787", invitation = "https://public.example";
  const details = (initialOrigin: string) => renderToStaticMarkup(createElement(SiteManagement, {
    initialOrigin, bookmarks: [{ id: "public", name: "Public", origin: invitation }], sites: saved.sites,
    startup: "", ownedSites: [localSite, invitation], localSite, busy: false,
    async onSave() {}, async onRemove() {}, async onApprove() {}, async onRevoke() {}, onOpen() {},
  }));
  expect(details(localSite)).toContain(say("client.sites.automatic"));
  expect(details(invitation)).toContain(say("client.sites.notAllowed"));
});

it("offers no bookmark for this device's own channel, and keeps one saved earlier removable", () => {
  const localSite = "http://127.0.0.1:8787";
  const details = (saved: boolean) => renderToStaticMarkup(createElement(SiteManagement, {
    initialOrigin: localSite, bookmarks: saved ? [{ id: "own", name: "", origin: localSite }] : [], sites: [],
    startup: "", ownedSites: [localSite], localSite, busy: false,
    async onSave() {}, async onRemove() {}, async onApprove() {}, async onRevoke() {}, onOpen() {},
  }));
  expect(details(false)).not.toContain(say("client.bookmarks.add"));
  expect(details(true)).toContain(say("client.bookmarks.remove"));
});

function mountStartup(fetcher: typeof fetch) {
  const page = mount(fetcher, "?settings=1");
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
  let state: object = { ...saved, sites: [origin], ...(legacy
    ? { localSite: saved.siteAddress, ownedSites: [saved.siteAddress] }
    : { canStartOwned: true, publication: { mode: "external", publicOrigin: "https://host.example" } }) };
  const writes: unknown[] = [];
  const page = mountStartup(async (url, request) => {
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [{ id: "weekend", origin, name: "Weekend" }] });
    if (url !== "/api/app-launcher/startup-site") return Response.json(state);
    writes.push(JSON.parse(String(request?.body)));
    state = { ...state, startupMode: writes.length === 1 ? "external" : null, startupSite: writes.length === 2 ? origin : "" };
    return Response.json(state);
  });
  try {
    await page.render();
    expect(page.option("")?.selected).toBe(true);
    expect(page.option(origin)?.textContent).toBe("Weekend");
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
  let sites = [origin];
  const page = mountStartup(async url => {
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    const refused = url === "/api/app-launcher/startup-site";
    if (refused) sites = [];
    return Response.json({ ...saved, sites, canStartOwned: false }, { status: refused ? 409 : 200 });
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
    if (url === "/api/app-launcher/redirects") return Response.json({ enabled: false, hosts: {} });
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
  let state: object = { ...saved, sites: [origin], startupSite: origin, websitePermissionReset: true };
  const fetcher = vi.fn<typeof fetch>(async (url, request) => {
    if (url === "/api/app-launcher") return Response.json(state);
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [{ id: "saved", name: "Weekend", origin }] });
    if (url === "/api/app-launcher/site") {
      expect(JSON.parse(String(request?.body))).toEqual({ site: origin, allowed: false });
      return Response.json(state = saved);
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

it("revokes any address from App settings, a temporary one included", async () => {
  const origin = "https://amber-couch-lantern.trycloudflare.com";
  let state: object = { ...saved, sites: [origin] };
  const fetcher = vi.fn<typeof fetch>(async (url, request) => {
    if (url === "/api/app-launcher") return Response.json(state);
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    if (url === "/api/app-launcher/site") {
      expect(JSON.parse(String(request?.body))).toEqual({ site: origin, allowed: false });
      return Response.json(state = saved);
    }
    throw new Error("Unexpected request: " + url);
  });
  const page = mount(fetcher, "?settings=1");
  vi.stubGlobal("history", { state: null, replaceState: vi.fn() });
  Object.assign(document, { body: page.container, dispatchEvent() {} });
  const create = vi.mocked(document.createElement).getMockImplementation()!;
  vi.spyOn(document, "createElement").mockImplementation(name => Object.assign(create(name), { scrollIntoView() {}, focus() {} }));
  const address = "amber-couch-lantern.trycloudflare.com";
  try {
    await page.render();
    expect(page.container.textContent!.split(address)).toHaveLength(2);
    await act(() => page.dispatch("click", page.button("client.sites.revokeAction")));
    expect(page.container.textContent).toContain(copy("client.sites.revokeNote"));
    await act(() => page.dispatch("click", page.button("client.sites.revoke")));
    expect(page.container.textContent).not.toContain(address);
  } finally { await page.close(); }
});

it("identifies local channels without hiding a saved name or the address", () => {
  const owned = "https://friends.example";
  const html = renderToStaticMarkup(createElement(SiteManagement, {
    bookmarks: [{ id: "friends", name: "Weekend", origin: owned }], sites: [], startup: "",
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
    bookmarks: [], sites: [], startup: "owned", localSite: saved.siteAddress, ownedSites: [saved.siteAddress], busy: false,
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
      expect(page.button("client.launcher.start").hasAttribute("disabled")).toBe(mode === "local");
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
    expect(page.button("client.sites.collapseList")).toBeDefined();
  } finally { await page.close(); }
});

it("opens App settings complete, then takes the App's current close behaviour", async () => {
  const origin = "https://weekend.example";
  let answer: ((response: Response) => void) | undefined, opened = false;
  const state = { ...saved, sites: [origin], quitPreference: "ask", quitBackgroundSupported: true };
  const page = mount(async url => url === "/api/app-launcher/redirects" ? Response.json({ enabled: false, hosts: {} })
    : opened ? new Promise<Response>(resolve => { answer = resolve; })
    : Response.json(url === "/api/app-launcher/bookmarks" ? { bookmarks: [{ id: "1", origin, name: "Weekend" }] } : state));
  Object.assign(document, { body: page.container });
  const chosen = (choice: string) => (Array.from(page.container.getElementsByTagName("option"))
    .find(option => option.getAttribute("value") === choice) as HTMLOptionElement | undefined)?.selected;
  try {
    await page.render();
    opened = true;
    await act(() => page.dispatch("click", page.button("client.appSettings")));
    expect(chosen("ask")).toBe(true);
    expect(page.container.textContent).toContain(copy("client.quit.askHint"));
    expect(chosen("background")).toBeFalsy();
    expect(page.container.getElementsByTagName("dialog")[0]!.textContent).toContain("Weekend");
    expect(page.container.textContent).not.toContain(copy("common.loading"));
    await act(() => answer!(Response.json({ ...state, quitPreference: "background" })));
    expect(chosen("background")).toBe(true);
    expect(page.container.textContent).not.toContain(copy("client.quit.askHint"));
  } finally { await page.close(); }
});

it("lists visits apart from saved channels and forgets a temporary address that is not in use", async () => {
  const temporary = "https://amber-couch-lantern.trycloudflare.com";
  for (const [hash, visits] of [["", ["https://friends.example"]], ["#recent=" + encodeURIComponent(temporary), [temporary, "https://friends.example"]]] as const) {
    const page = mount(async url => Response.json(url === "/api/app-launcher/bookmarks"
      ? { bookmarks: [{ id: "1", origin: "https://weekend.example", name: "Weekend" }] }
      : { ...running, launchId: "launch", localSite: saved.siteAddress, ownedSites: [saved.siteAddress], sites: ["https://friends.example", temporary, "https://weekend.example"] }), hash);
    vi.stubGlobal("history", { state: null, replaceState: vi.fn() });
    try {
      await page.render();
      const listed = (name: string) => Array.from(page.container.getElementsByTagName("section"))
        .filter(section => section.getAttribute("aria-label") === name)
        .flatMap(section => Array.from(section.getElementsByTagName("button")))
        .filter(button => button.getAttribute("class") === "lr-site-row-open").map(button => button.getAttribute("aria-label")!.match(/https?:\S+/)![0]);
      expect(listed(copy("client.sites.title"))).toEqual([saved.siteAddress, "https://weekend.example"]);
      expect(listed(copy("client.sites.visited"))).toEqual(visits);
    } finally { await page.close(); }
  }
});

it("saves the just visited origin from the launcher without granting App access, and gives it up again", async () => {
  const origin = "https://weekend.example:9443";
  const posts: unknown[] = [];
  let removed = false;
  const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    if (url === "/api/app-launcher/bookmarks") {
      if (init?.method === "POST") posts.push(JSON.parse(String(init.body)));
      return Response.json({ bookmarks: posts.length && !removed ? [{ id: "1", origin, name: "" }] : [] });
    }
    if (url === "/api/app-launcher/bookmarks/1") {
      expect(init?.method).toBe("DELETE");
      removed = true;
      return Response.json({ bookmarks: [] });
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
    expect(page.container.textContent).toContain(copy("client.sites.visited"));
    expect(page.container.getElementsByTagName("dialog")).toHaveLength(0);
    expect(posts).toHaveLength(0);
    const star = (key: Parameters<typeof t>[1]) => Array.from(page.container.getElementsByTagName("button"))
      .find(button => button.getAttribute("aria-label") === `${copy(key)} weekend.example:9443`)!;
    await act(() => page.dispatch("click", star("client.bookmarks.add")));
    expect(posts).toEqual([{ origin, name: "", via: [] }]);
    // The channel joins the saved ones, and its visit stays under the pointer with a star that gives it up.
    expect(row()).toHaveLength(2);
    await act(() => page.dispatch("click", star("client.bookmarks.remove")));
    expect(row()).toHaveLength(1);
    expect(star("client.bookmarks.add")).toBeDefined();
    expect(fetcher.mock.calls.every(([url]) => url === "/api/app-launcher" || String(url).startsWith("/api/app-launcher/bookmarks"))).toBe(true);
  } finally { await page.close(); }
});

it.each(["https://weekend.example/#room=private", "https://guest@weekend.example", "not-an-origin", "http://127.0.0.1:39731"])(
  "drops a recent entry that is not an external channel origin (%s)", async recent => {
    const page = mount(async url => Response.json(url === "/api/app-launcher/bookmarks" ? { bookmarks: [] } : saved),
      "#recent=" + encodeURIComponent(recent));
    vi.stubGlobal("history", { state: null, replaceState: vi.fn() });
    try {
      await page.render();
      expect(page.container.textContent).not.toContain(copy("client.sites.visited"));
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

it("names the next channel list action when the desktop rail folds and opens", async () => {
  const page = mount(async url => Response.json(url === "/api/app-launcher/bookmarks" ? { bookmarks: [] } : saved));
  Object.assign(window, { innerWidth: 1120 });
  try {
    await page.render();
    await act(() => page.dispatch("click", page.button("client.sites.collapseList")));
    expect(page.button("client.sites.openList").getAttribute("aria-expanded")).toBe("false");
    await act(() => page.dispatch("click", page.button("client.sites.openList")));
    expect(page.button("client.sites.collapseList").getAttribute("aria-expanded")).toBe("true");
  } finally { await page.close(); }
});

it("returns from the saved-sites drawer to the start of the launcher and focuses its heading", async () => {
  const page = mount(async url => Response.json(url === "/api/app-launcher/bookmarks" ? { bookmarks: [] } : saved));
  Object.assign(window, { innerWidth: 390 });
  try {
    await page.render();
    const toggle = page.button("client.sites.openList");
    await act(() => page.dispatch("click", toggle));
    expect(page.button("client.sites.closeList")).toBe(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const main = Array.from(page.container.getElementsByTagName("div")).find(el => el.getAttribute("class") === "lr-launcher-main")!;
    const heading = page.container.getElementsByTagName("h1")[0]!;
    const scrollIntoView = vi.fn(), focus = vi.fn(() => expect(main.hasAttribute("inert")).toBe(false));
    Object.assign(main, { scrollTo() {}, scrollIntoView });
    Object.assign(heading, { focus });
    const home = page.button("brand.home");
    expect(home).toBeDefined();
    await act(() => page.dispatch("click", home));
    expect(page.button("client.sites.openList")).toBe(toggle);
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
  const page = mount(fetcher, "?settings=1");
  Object.assign(document, { body: page.container });
  try {
    await page.render();
    expect(page.container.textContent).not.toContain(copy("client.launch.loadFailed"));
    expect(page.button("client.launcher.start")).toBeDefined();
    expect(page.container.textContent).not.toContain(copy("client.launcher.publishedLink"));
    expect(page.container.textContent).not.toContain(copy("client.launcher.publishedLocal"));

    const select = Array.from(page.container.getElementsByTagName("label"))
      .find(label => label.firstChild?.textContent === copy("client.quit.action"))?.getElementsByTagName("select")[0];
    expect(select).toBeDefined();
    expect(page.container.textContent).not.toContain(copy("client.quit.askHint"));
    expect(Array.from(select!.getElementsByTagName("option"), option => option.getAttribute("value")))
      .toEqual(["", "ask", "background", "quit"]);
    expect((select!.getElementsByTagName("option")[0] as HTMLOptionElement).selected).toBe(true);
  } finally { await page.close(); }

  const malformed = mount(async url => url === "/api/app-launcher/bookmarks"
    ? Response.json({ bookmarks: [] })
    : Response.json({ ...saved, invitation: { state: "published", origin: "not-a-url" } }));
  try {
    await malformed.render();
    expect(malformed.container.textContent).toContain(copy("client.launch.loadFailed"));
  } finally { await malformed.close(); }
});

it("keeps an export opened from the loading App header when the home replaces it", async () => {
  const diagnostics = await import("../src/client/lib/diagnostic-export");
  const exporting = vi.spyOn(diagnostics, "exportDiagnostics").mockImplementation(async (_port, _launcher, _signal, update) => update("started"));
  let ready!: (value: Response) => void;
  const page = mount(vi.fn(async (url: RequestInfo | URL) => url === "/api/app-launcher"
    ? new Promise<Response>(resolve => { ready = resolve; }) : Response.json({ bookmarks: [] })));
  vi.stubGlobal("history", { state: null, replaceState: vi.fn() });
  Object.assign(document, { body: page.container });
  try {
    await page.render();
    const entry = Array.from(page.container.getElementsByTagName("button"))
      .find(node => node.getAttribute("role") === "menuitem" && node.textContent?.startsWith(copy("report.title")))!;
    Object.assign(entry.parentNode!.parentNode!, { hidePopover() {} });
    await act(() => page.dispatch("click", entry));
    const dialog = page.container.getElementsByTagName("dialog")[0]!;
    await act(() => page.dispatch("click", page.button("debug.exportAction")));
    const [, launcher, signal, update] = exporting.mock.calls[0];
    expect(launcher).toBe(true);
    await act(() => ready(Response.json(running)));
    expect(page.container.textContent).not.toContain(copy("common.loading"));
    expect(Array.from(page.container.getElementsByTagName("button")).includes(entry)).toBe(false);
    expect(page.container.getElementsByTagName("dialog")[0] === dialog).toBe(true);
    expect(signal.aborted).toBe(false);
    await act(() => update("saved"));
    expect(dialog.textContent).toContain(copy("debug.saved"));
    expect(page.button("report.copy")).toBeDefined();
    expect(exporting).toHaveBeenCalledOnce();
  } finally { await page.close(); exporting.mockRestore(); }
});

it("distinguishes a delayed App reply from a channel verification timeout", async () => {
  vi.useFakeTimers();
  const url = "https://slow.example";
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(
    Response.json({ detail: "site_unavailable", reason: "timeout" }, { status: 503 }),
  ).mockImplementationOnce(async (_, init) => new Response(new ReadableStream({
    start(controller) {
      init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
    },
  })));
  vi.stubGlobal("fetch", fetcher);
  try {
    const open = () => openLauncherSite(url).catch(error => siteEntryError(error.message, new URL(url)));
    expect(await open()).toBe("client.bookmarks.timeout");
    const delayed = open();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await delayed).toBe("channel.error.requestTimeout");
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("times out an App open request and preserves caller cancellation", async () => {
  vi.useFakeTimers();
  const fetcher = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
  }));
  vi.stubGlobal("fetch", fetcher);
  const cancel = new AbortController();
  try {
    const opening = expect(openLauncherSite("https://slow.example", cancel.signal)).rejects.toThrow("request_timeout");
    await Promise.all([opening, vi.advanceTimersByTimeAsync(20_000)]);
    const cancelled = openLauncherSite("https://cancel.example", cancel.signal);
    cancel.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("refreshes the LAN choice after a failed reopen without starting on another network", async () => {
  const replacement = "192.0.2.2";
  const publication = { mode: "local", lanAddress: saved.lan.selected };
  let lan = saved.lan;
  const launches: unknown[] = [];
  const page = mount(async (url, request) => {
    if (url === "/api/app-launcher") return Response.json({ ...saved, publication, lan });
    if (url === "/api/app-launcher/bookmarks") return Response.json({ bookmarks: [] });
    if (url === "/api/app-launcher/reopen") {
      lan = { selected: replacement, addresses: [{ address: replacement, name: "Wi-Fi" }] };
      return Response.json({ reason: "local-network", detail: "Address unavailable" }, { status: 503 });
    }
    if (url === "/api/app-launcher/launch") {
      launches.push(JSON.parse(String(request?.body)));
      return Response.json({ target });
    }
    if (url === "/api/app-launcher/owner-entry") return Response.json({ target });
    throw new Error("Unexpected request: " + url);
  });
  Object.assign(document, { body: page.container });
  try {
    await page.render();
    expect(page.container.textContent).toContain(copy("client.launcher.publishedLocal"));
    await act(() => page.dispatch("click", page.button("client.launcher.start")));
    expect(launches).toHaveLength(0);
    const form = Array.from(page.container.getElementsByTagName("form")).find(node => node.getAttribute("class")?.includes("lr-client-launch-panel"))!;
    expect(form.textContent).toContain(replacement);
    await act(() => page.dispatch("submit", form));
    expect(launches).toEqual([expect.objectContaining({ mode: "local", lanAddress: replacement })]);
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
    const toggle = page.button("client.sites.openList");
    await act(() => page.dispatch("click", toggle));
    expect(page.button("client.sites.closeList").getAttribute("aria-expanded")).toBe("true");
    const open = Array.from(page.container.getElementsByTagName("button")).find(button =>
      button.getAttribute("aria-label") === `${copy("client.bookmarks.allowAndOpen")} ${origin}`)!;
    await act(() => page.dispatch("click", open));
    expect(page.button("client.sites.openList").getAttribute("aria-expanded")).toBe("false");
    const main = Array.from(page.container.getElementsByTagName("div")).find(el => el.getAttribute("class") === "lr-launcher-main")!;
    expect(main.hasAttribute("inert")).toBe(false);
    expect(main.textContent).toContain(copy("channel.siteEntry.checkingSite"));
    await act(() => finish(Response.json({ detail: "redirect_disabled" }, { status: 503 })));
    expect(main.textContent).toContain(copy("client.redirect.disabled"));
    expect(page.button("common.retry")).toBeDefined();
  } finally { await page.close(); }
});
