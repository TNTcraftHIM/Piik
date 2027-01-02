import { act, createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppConnectionButton } from "../src/client/components/living/AppConnectionButton";
import * as appLaunch from "../src/client/lib/app-launch";
import { channelAppDiscovery } from "../src/client/channel/app-link";
import { PRODUCT_VERSION } from "../src/client/channel/product-version";
import { AppReleaseNotice } from "../src/client/components/living/AppReleaseNotice";
import { ShareTools, StartShare } from "../src/client/channel/components/ChannelShareControl";
import { FailedShareRow } from "../src/client/channel/components/ShareRow";
import { ShareStatus } from "../src/client/channel/components/ShareWait";
import { ChannelShareListDisclosure } from "../src/client/channel/components/ShareListDisclosure";
import { DEFAULT_QUALITY_SETTINGS } from "../src/shared/protocol";
import type { ChannelController } from "../src/client/channel/types";
import { setCopy, t } from "../src/client/ui/copy";
import { mountReactDOM } from "./fixtures/react-dom";
import { renderSourcePicker } from "./fixtures/source-picker";

const idle = { run() {}, clearError() {} };

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

describe("App connection entry", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  async function mount(props: ComponentProps<typeof AppConnectionButton>) {
    setCopy({ lang: "en" });
    const { root, container, dispatch } = mountReactDOM();
    const events = new EventTarget();
    const popup = { closed: false, close: vi.fn(() => { popup.closed = true; }) };
    const open = vi.fn((): typeof popup | null => popup);
    Object.assign(window, { location: new URL("https://site.example"), open, setTimeout, clearTimeout,
      addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
      dispatchEvent: events.dispatchEvent.bind(events) });
    const create = vi.mocked(document.createElement).getMockImplementation()!;
    vi.spyOn(document, "createElement").mockImplementation(tag => Object.assign(create(tag), {
      showPopover() {}, hidePopover() {},
    }));
    const render = (next: typeof props) => act(async () => { root.render(createElement(AppConnectionButton, next)); });
    const button = () => container.getElementsByTagName("button")[0]!;
    const click = (element: unknown) => act(async () => { dispatch("click", element); });
    await render(props);
    return { render, container, button, click, popup, open, close: () => act(async () => root.unmount()) };
  }

  function twoApps(firstApproved = false) {
    const second = deferred<Response>();
    const ports: number[] = [];
    let other: AbortSignal | undefined;
    const identity = (port: number) => ({ service: "piik-app", ...PRODUCT_VERSION, port });
    const approved = (port: number) => Response.json({ ...identity(port), token: "fixture-token" });
    vi.stubGlobal("navigator", { userAgent: "Windows NT", permissions: { query: async () => ({ state: "granted" }) } });
    vi.stubGlobal("fetch", vi.fn(async (input: string, { signal }: RequestInit) => {
      const url = new URL(input), port = Number(url.port);
      if (port !== 39721 && port !== 39722) throw new TypeError("No listener");
      if (url.pathname === "/connect-discovery") return Response.json({ ...identity(port), connectURL: `http://127.0.0.1:${port}/app` });
      ports.push(port);
      if (port === 39721) return firstApproved ? approved(port) : new Response(null, { status: 403 });
      other = signal!;
      return second.promise;
    }));
    return { ports, other: () => other, respond: () => second.resolve(approved(39722)) };
  }

  it("offers the first approval while a slower already approved App can still connect", async () => {
    const apps = twoApps(), onConnected = vi.fn();
    const page = await mount({ connected: false, onConnected, discovery: channelAppDiscovery });
    try {
      expect(page.button().getAttribute("aria-description")).toBe(t("en", "client.connect.approvalHint"));
      expect(apps.ports).toEqual([39721, 39722]);
      expect(page.container.textContent).not.toContain(t("en", "client.connect.approvalHint"));
      await act(async () => apps.respond());
      expect(onConnected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ port: 39722 }), expect.anything());
      expect(page.open).not.toHaveBeenCalled();
    } finally { await page.close(); }
  });

  it.each(["approved", "launched", "selected"] as const)("does not check a second App when the first is %s", async mode => {
    const apps = twoApps(mode === "approved"), onConnected = vi.fn();
    if (mode === "launched") vi.spyOn(appLaunch, "clientRuntimePort").mockReturnValue(39721);
    const page = await mount({ connected: false, connectedPort: mode === "selected" ? 39721 : undefined,
      onConnected, discovery: channelAppDiscovery });
    try {
      expect(apps.ports).toEqual([39721]);
      expect(page.container.textContent.includes(t("en", "client.connect.approvalHint"))).toBe(mode !== "approved");
      expect(onConnected).toHaveBeenCalledTimes(mode === "approved" ? 1 : 0);
    } finally { await page.close(); }
  });

  it.each(["open", "blocked", "connected", "selected", "replaced", "unmount"] as const)("retires a slow alternative on %s", async action => {
    const apps = twoApps(), onConnected = vi.fn();
    const props = { connected: false, onConnected, discovery: channelAppDiscovery };
    const page = await mount(props);
    try {
      expect(apps.other()?.aborted).toBe(false);
      if (action === "unmount") await page.close();
      else if (action === "connected") await page.render({ ...props, connected: true, connectedPort: 39721 });
      else if (action === "selected") await page.render({ ...props, connectedPort: 39721 });
      else if (action === "replaced") await page.render({ ...props, discovery: { ...channelAppDiscovery, connect: async () => null } });
      else {
        if (action === "blocked") page.open.mockReturnValueOnce(null);
        await page.click(page.button());
        expect(page.open).toHaveBeenCalledWith(expect.stringContaining(":39721/app"), "_blank");
      }
      expect(apps.other()?.aborted).toBe(true);
      await act(async () => apps.respond());
      expect(onConnected).not.toHaveBeenCalled();
    } finally { if (action !== "unmount") await page.close(); }
  });

  it("ignores an alternative that finishes after the tab acquired a launch port", async () => {
    const apps = twoApps(), onConnected = vi.fn();
    const page = await mount({ connected: false, onConnected, discovery: channelAppDiscovery });
    try {
      expect(apps.ports).toEqual([39721, 39722]);
      vi.spyOn(appLaunch, "clientRuntimePort").mockReturnValue(39721);
      await act(async () => apps.respond());
      expect(onConnected).not.toHaveBeenCalled();
    } finally { await page.close(); }
  });

  it("does not resume an obsolete search when another flow connected before the first health check finished", async () => {
    const first = deferred<null>(), onConnected = vi.fn();
    const discovery = { health: vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue({ managementURL: "http://127.0.0.1:39722/app" }),
      connect: async () => "http://127.0.0.1:39721/app", compatibilityIssue: () => null };
    const page = await mount({ connected: false, onConnected, discovery });
    try {
      await page.render({ connected: true, connectedPort: 39723, onConnected, discovery });
      await act(async () => first.resolve(null));
      expect(onConnected).not.toHaveBeenCalled();
      expect(discovery.health).toHaveBeenLastCalledWith(expect.objectContaining({ port: 39723 }));
    } finally { await page.close(); }
  });

  it("offers a window handoff only when the connected App reports that capability outside its WebView", async () => {
    const discovery = { health: async () => ({ windowNavigation: true }), connect: async () => null, compatibilityIssue: () => null };
    const props = { discovery, connected: true, targetURL: "https://site.example/", onConnected: async () => undefined };
    const page = await mount(props);
    try {
      expect(page.container.textContent).toContain(t("en", "client.connect.openInClient"));
      const handoff = Array.from(page.container.getElementsByTagName("button")).find(el => el.textContent === t("en", "client.connect.openInClient"))!;
      expect(handoff.getElementsByTagName("img")).toHaveLength(0);
      for (const windowNavigation of [false, undefined]) {
        await page.render({ ...props, discovery: { ...discovery, health: async () => ({ windowNavigation }) } });
        expect(page.container.textContent).not.toContain(t("en", "client.connect.openInClient"));
      }
      Object.assign(window, { top: window, piikAndroidPickerHandoff: {} });
      await page.render(props);
      expect(page.button().getAttribute("aria-label")).toBe(t("en", "client.connect.ready"));
      expect(page.container.textContent).not.toContain(t("en", "client.connect.openInClient"));
    } finally { await page.close(); }
  });

  it("refreshes the available actions when a connection finishes with the panel open", async () => {
    const discovery = { health: vi.fn(async () => ({ windowNavigation: true, managementURL: "http://127.0.0.1:39721/app" })),
      connect: async () => null, compatibilityIssue: () => null };
    const props = { discovery, connected: false, controlConnected: true, targetURL: "https://site.example/" };
    const page = await mount(props);
    try {
      const panel = Array.from(page.container.getElementsByTagName("div")).find(el => el.getAttribute("role") === "dialog")!;
      Object.assign(panel, { matches: (selector: string) => selector === ":popover-open" });
      expect(discovery.health).not.toHaveBeenCalled();
      await page.render({ ...props, connected: true, connectedPort: 39721 });
      expect(discovery.health).toHaveBeenCalledWith(expect.objectContaining({ port: 39721 }));
      expect(page.container.textContent).toContain(t("en", "client.connect.openInClient"));
      const next = deferred<{ windowNavigation: boolean; managementURL: string }>();
      discovery.health.mockReturnValueOnce(next.promise);
      await page.render({ ...props, connected: true, connectedPort: 39723 });
      expect(page.container.textContent).not.toContain(t("en", "client.connect.openInClient"));
      expect(page.container.textContent).not.toContain(t("en", "client.connect.reviewAccess"));
      await act(async () => next.resolve({ managementURL: "http://127.0.0.1:39723/app", windowNavigation: false }));
      expect(page.container.textContent).not.toContain(t("en", "client.connect.openInClient"));
      const access = Array.from(page.container.getElementsByTagName("a")).find(el => el.textContent === t("en", "client.connect.reviewAccess"));
      expect(new URL(access!.getAttribute("href")!).port).toBe("39723");
    } finally { await page.close(); }
  });

  it("rechecks an already approved App on return after its first control handshake fails", async () => {
    const url = "http://127.0.0.1:39721/app";
    const discovery = { health: vi.fn(async () => ({ managementURL: url })), connect: vi.fn(async () => url), compatibilityIssue: () => null };
    const onConnected = vi.fn().mockRejectedValueOnce(new Error("app_disconnected")).mockResolvedValue(undefined);
    const page = await mount({ connected: false, onConnected, discovery });
    try {
      expect(onConnected).toHaveBeenCalledOnce();
      expect(page.button().getAttribute("aria-description")).toBe(t("en", "client.connect.recover"));
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      expect(onConnected).toHaveBeenCalledTimes(2);
      expect(discovery.health).toHaveBeenCalledTimes(2);
      expect(page.open).not.toHaveBeenCalled();
    } finally { await page.close(); }
  });
  it.each([
    ["app_channel_unreachable", "client.connect.channelUnreachable"],
    ["owner_mismatch", "channel.error.ownerMismatch"],
  ] as const)("keeps the App handshake reason %s and retries the same App on return", async (code, message) => {
    const url = "http://127.0.0.1:39721/app";
    const discovery = { health: vi.fn(async () => ({ managementURL: url })), connect: vi.fn(async () => url), compatibilityIssue: () => null };
    const onConnected = vi.fn().mockRejectedValueOnce(new Error(code)).mockResolvedValue(undefined);
    const page = await mount({ connected: false, connectedPort: 39721, onConnected, discovery });
    try {
      const reason = t("en", message);
      expect(page.button().getAttribute("aria-description")).toBe(reason);
      expect(page.container.textContent).toContain(reason);
      expect(page.container.textContent).not.toContain(t("en", "client.connect.unavailable"));
      expect(page.container.textContent).not.toContain(t("en", "client.connect.download"));
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      expect(onConnected).toHaveBeenCalledTimes(2);
      expect(discovery.connect).toHaveBeenLastCalledWith(expect.objectContaining({ port: 39721 }));
      expect(page.container.textContent).not.toContain(reason);
      expect(page.open).not.toHaveBeenCalled();
    } finally { await page.close(); }
  });
  it("says that a linked App has lost the channel once its return takes long, without a press that could not help", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const discovery = { health: vi.fn(async () => null), connect: vi.fn(async () => null), compatibilityIssue: () => null };
    const props = { discovery, connected: false, controlConnected: true, connectedPort: 39721 };
    const page = await mount(props);
    const says = (key: Parameters<typeof t>[1]) => page.container.textContent!.includes(t("en", key));
    try {
      Object.assign(window, { setTimeout, clearTimeout });
      await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
      expect(says("client.connect.channelLost")).toBe(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(says("client.connect.channelLost")).toBe(true);
      expect(says("common.retry")).toBe(false);
      await page.render({ ...props, connected: true });
      expect(says("client.connect.channelLost")).toBe(false);
      expect(page.button().getAttribute("aria-label")).toBe(t("en", "client.connect.ready"));
      // Each loss has its own ordinary time.
      await page.render(props);
      expect(says("client.connect.channelLost")).toBe(false);
      expect(discovery.connect).not.toHaveBeenCalled();
    } finally { await page.close(); vi.useRealTimers(); }
  });

  it("gives a different linked App its own wait without restarting the same App on render", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const discovery = { health: vi.fn(async () => null), connect: vi.fn(async () => null), compatibilityIssue: () => null };
    const props = { discovery, connected: false, controlConnected: true, connectedPort: 39721 };
    const page = await mount(props);
    const lost = () => page.container.textContent!.includes(t("en", "client.connect.channelLost"));
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    try {
      await advance(9_999);
      await page.render({ ...props });
      expect(lost()).toBe(false);
      await advance(1);
      expect(lost()).toBe(true);
      await page.render({ ...props, connectedPort: 39722 });
      expect(lost()).toBe(false);
      await advance(9_999);
      expect(lost()).toBe(false);
      await advance(1);
      expect(lost()).toBe(true);
      expect(discovery.connect).not.toHaveBeenCalled();
    } finally { await page.close(); vi.useRealTimers(); }
  });


  it("offers a newer App the page that matches it", async () => {
    const reload = vi.fn(), failure = new Error("site-update");
    const discovery = { health: vi.fn(async () => null), connect: vi.fn(async () => { throw failure; }), compatibilityIssue: (error: unknown) => error === failure ? "site-update" as const : null };
    const page = await mount({ connected: false, discovery });
    try {
      Object.assign(window, { location: Object.assign(new URL("https://site.example"), { reload }) });
      await page.click(page.button());
      const refresh = Array.from(page.container.getElementsByTagName("button")).find(element => element.textContent === t("en", "common.refresh"))!;
      await page.click(refresh);
      expect(reload).toHaveBeenCalledOnce();
    } finally { await page.close(); }
  });

  it("requires site admission, then verifies approval from the opened App before the owner reports ready", async () => {
    const site = "https://site.example", url = "http://127.0.0.1:39721/app";
    const health = vi.fn<() => Promise<{ managementURL: string } | null>>().mockResolvedValue(null);
    const discovery = { health, connect: vi.fn(async () => url), compatibilityIssue: () => null };
    const handshake = deferred<void>();
    const onConnected = vi.fn(() => handshake.promise);
    const props = { available: false, connected: false, discovery, onConnected };
    const page = await mount(props);
    try {
      expect(page.button().hasAttribute("disabled")).toBe(true);
      expect(page.button().getAttribute("aria-description")).toBe(t("en", "client.connect.needsChannel"));
      expect(discovery.connect).not.toHaveBeenCalled();
      await page.render({ ...props, available: true });
      expect(page.open).not.toHaveBeenCalled();
      expect(page.button().getAttribute("class")).toContain("is-primary");
      expect(page.button().hasAttribute("aria-haspopup")).toBe(false);
      expect(page.button().getAttribute("aria-label")).toBe(t("en", "client.connect.action"));
      expect(page.button().getAttribute("aria-description")).toBe(t("en", "client.connect.approvalHint"));
      await page.click(page.button());
      expect(page.open).toHaveBeenCalledWith(url, "_blank");
      expect(page.button().getAttribute("aria-description")).toBe(t("en", "client.connect.approving"));
      await page.render(props);
      expect(page.popup.closed).toBe(false);
      expect(page.button().getAttribute("aria-description")).toBe(t("en", "client.connect.needsChannel"));
      await page.render({ ...props, available: true });
      expect(discovery.connect).toHaveBeenCalledOnce();
      const message = (origin: string, source: unknown) => window.dispatchEvent(Object.assign(new Event("message"), {
        origin, source, data: { type: "piik-app-approved", site },
      }));
      health.mockResolvedValue({ managementURL: url });
      await act(async () => { message("https://other.example", page.popup); message(new URL(url).origin, {}); });
      expect(onConnected).not.toHaveBeenCalled();
      await act(async () => { message(new URL(url).origin, page.popup); });
      expect(onConnected).toHaveBeenCalledOnce();
      expect(page.button().getAttribute("aria-busy")).toBe("true");
      await act(async () => { handshake.resolve(); });
      await page.render({ ...props, available: true, connected: true });
      expect(page.button().getAttribute("aria-label")).toBe(t("en", "client.connect.ready"));
      const access = Array.from(page.container.getElementsByTagName("a")).find(el => el.textContent === t("en", "client.connect.reviewAccess"));
      const destination = new URL(access!.getAttribute("href")!);
      expect(new URLSearchParams(destination.hash.slice(1)).get("site")).toBe(site);
      destination.hash = "";
      expect(destination.href).toBe(url);
      await page.render({ ...props, connected: true });
      expect(page.button().getAttribute("aria-label")).toBe(t("en", "client.connect.ready"));
    } finally { await page.close(); }
  });

  it("keeps an automatic miss quiet and offers approval after permission is requested", async () => {
    const url = "http://127.0.0.1:39721/app";
    const connect = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(url);
    const discovery = { health: vi.fn(async () => null), connect, compatibilityIssue: () => null };
    const page = await mount({ connected: false, discovery });
    try {
      expect(page.button().getAttribute("aria-label")).toBe(t("en", "client.connect.action"));
      expect(page.button().getAttribute("aria-description")).toBe(t("en", "client.connect.purpose"));
      expect(page.button().hasAttribute("popoverTarget")).toBe(false);
      expect(page.button().getAttribute("aria-haspopup")).toBe("dialog");
      await page.click(page.button());
      expect(connect).toHaveBeenLastCalledWith(expect.objectContaining({ waitForPermission: true }));
      expect(page.open).not.toHaveBeenCalled();
      const approve = Array.from(page.container.getElementsByTagName("button")).find(el => el.textContent === t("en", "client.connect.open"));
      expect(approve).toBeDefined();
      await page.click(approve);
      expect(page.open).toHaveBeenCalledExactlyOnceWith(url, "_blank");
    } finally { await page.close(); }
  });

  it("keeps the approved destination available for a direct retry when the browser blocks the popup", async () => {
    vi.stubGlobal("navigator", { userAgent: "Windows NT" });
    const url = "http://127.0.0.1:39721/app?site=https%3A%2F%2Fsite.example";
    const discovery = { connect: vi.fn(async () => url), health: vi.fn(async () => null), compatibilityIssue: () => null };
    const page = await mount({ connected: false, targetURL: "https://site.example/", discovery });
    try {
      page.open.mockReturnValueOnce(null);
      await page.click(page.button());
      expect(page.container.textContent).toContain(t("en", "client.connect.navigationPopupBlocked"));
      expect(page.container.textContent).not.toContain(t("en", "client.connect.download"));
      expect(page.container.textContent).not.toContain(t("en", "client.connect.openInClient"));
      const button = Array.from(page.container.getElementsByTagName("button")).find(el => el.textContent === t("en", "client.connect.open"));
      await page.click(button);
      expect(page.open).toHaveBeenLastCalledWith(url, "_blank");
      expect(page.open).toHaveBeenCalledTimes(2);
      expect(discovery.connect).toHaveBeenCalledOnce();
      expect(page.container.textContent).not.toContain(t("en", "client.connect.navigationPopupBlocked"));
    } finally { await page.close(); }
  });

  it.each(["Windows NT", "Android"])("offers the official download page without sending the invitation on %s", async userAgent => {
    vi.stubGlobal("navigator", { userAgent });
    vi.spyOn(appLaunch, "isClientActivated").mockReturnValue(false);
    const discovery = { connect: async () => null, health: async () => null, compatibilityIssue: () => null };
    const page = await mount({ connected: false, targetURL: "https://site.example/#room=hidden&invite=sample", discovery });
    try {
      await page.click(page.button());
      const links = Array.from(page.container.getElementsByTagName("a"));
      const install = links.find(link => link.textContent === t("en", "client.connect.download"));
      expect(install?.getAttribute("href")).toBe("https://piik.tv/?lang=en#download");
      expect(install?.getAttribute("rel")).toContain("noreferrer");
      expect(install?.getAttribute("class")).toContain("is-primary");
      const mark = page.button().getElementsByTagName("svg")[0]!;
      expect(mark.getAttribute("class")).toContain("lr-app-icon");
      expect(mark.getAttribute("fill")).toBe("none");
      expect(mark.getAttribute("aria-hidden")).toBe("true");
      const actions = Array.from(page.container.getElementsByTagName("div")).find(el => el.getAttribute("class") === "lr-app-connect-actions")!;
      expect(actions.getElementsByTagName("img")).toHaveLength(0);
      expect(actions.getElementsByTagName("svg")).toHaveLength(0);
      expect(page.container.textContent).toContain(userAgent === "Android"
        ? t("en", "client.connect.androidHint") : t("en", "client.connect.hint", { retry: t("en", "common.retry") }));
      expect(page.container.textContent).not.toContain(t("en", "client.connect.openInClient"));
      expect(links.some(link => link.textContent === t("en", "client.connect.wakeApp"))).toBe(userAgent === "Android");
    } finally { await page.close(); }
  });

  it.each(["Windows NT", "Android"])("prioritizes reconnecting a remembered App on %s", async userAgent => {
    vi.stubGlobal("navigator", { userAgent });
    vi.spyOn(appLaunch, "isClientActivated").mockReturnValue(true);
    const discovery = { connect: async () => null, health: async () => null, compatibilityIssue: () => null };
    const page = await mount({ connected: false, discovery });
    try {
      await page.click(page.button());
      expect(page.container.textContent).not.toContain(t("en", "client.connect.download"));
      const primary = Array.from(page.container.getElementsByTagName("*")).find(el => el.getAttribute("class")?.includes("is-primary"));
      expect(primary?.textContent).toBe(t("en", userAgent === "Android" ? "client.connect.wakeApp" : "common.retry"));
    } finally { await page.close(); }
  });

  it("wakes the Android App in the original tab and verifies approval on focus without a popup message", async () => {
    const url = "http://127.0.0.1:39721/app", wakeURL = "intent://app#Intent;scheme=piik;package=tv.piik.android;end";
    const connect = vi.fn().mockResolvedValue(null);
    const health = vi.fn().mockResolvedValue(null), onConnected = vi.fn().mockResolvedValue(undefined);
    const page = await mount({ connected: false, wakeURL, onConnected, discovery: { connect, health, compatibilityIssue: () => null } });
    try {
      await page.click(page.button());
      const wake = Array.from(page.container.getElementsByTagName("a")).find(el => el.getAttribute("href") === wakeURL);
      expect(wake).toBeDefined();
      const assign = vi.fn();
      Object.assign(window.location, { assign });
      connect.mockClear().mockResolvedValue(url);
      await page.click(wake);
      expect(assign).toHaveBeenCalledWith(wakeURL);
      expect(connect).not.toHaveBeenCalled();
      expect(page.open).not.toHaveBeenCalled();
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      expect(connect).toHaveBeenCalledOnce();
      const approve = Array.from(page.container.getElementsByTagName("button")).find(el => el.textContent === t("en", "client.connect.open"));
      expect(approve).toBeDefined();
      await page.click(approve);
      expect(page.open).toHaveBeenCalledWith(url, "_blank");
      expect(onConnected).not.toHaveBeenCalled();
      health.mockResolvedValue({ managementURL: url });
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      expect(onConnected).toHaveBeenCalledOnce();
    } finally { await page.close(); }
  });

  it("a failed automatic control handshake offers a retry without claiming an App connection", async () => {
    const url = "http://127.0.0.1:39721/app";
    const health = { managementURL: url };
    const discovery = { health: vi.fn(async () => health), connect: vi.fn(async () => url), compatibilityIssue: () => null };
    const first = deferred<void>();
    const onConnected = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(undefined);
    const page = await mount({ connected: false, onConnected, discovery });
    try {
      expect(page.button().getAttribute("aria-busy")).toBe("true");
      await act(async () => { first.reject(new Error("control disconnected")); });
      expect(page.button().getAttribute("aria-description")).toBe(t("en", "client.connect.recover"));
      const retry = Array.from(page.container.getElementsByTagName("button")).find(el => el.textContent === t("en", "common.retry"));
      expect(retry).toBeDefined();
      await page.click(retry);
      expect(onConnected).toHaveBeenCalledTimes(2);
      expect(page.open).not.toHaveBeenCalled();
      expect(page.button().getAttribute("aria-label")).toBe(t("en", "client.connect.action"));
    } finally { await page.close(); }
  });

  it("shows a version mismatch found during automatic discovery", async () => {
    const mismatch = new Error("incompatible App");
    const connect = vi.fn().mockRejectedValue(mismatch);
    const discovery = { connect, health: vi.fn(async () => null),
      compatibilityIssue: (error: unknown) => error === mismatch ? "app-update" as const : null };
    const page = await mount({ connected: false, discovery });
    try {
      expect(page.button().getAttribute("aria-description")).toBe(t("en", "client.connect.appUpdateRequired"));
      expect(page.button().hasAttribute("popoverTarget")).toBe(true);
      expect(page.open).not.toHaveBeenCalled();
    } finally { await page.close(); }
  });

  it("recovers a remembered App on return after a transient automatic handshake failure", async () => {
    const url = "http://127.0.0.1:39721/app";
    const discovery = { health: vi.fn(async () => ({ managementURL: url })), connect: vi.fn(async () => url), compatibilityIssue: () => null };
    const onConnected = vi.fn().mockImplementationOnce(async () => {
      Object.assign(window, { localStorage: { getItem: () => "1", setItem() {} } });
      throw new Error("app_disconnected");
    }).mockResolvedValue(undefined);
    const page = await mount({ connected: false, onConnected, discovery });
    try {
      expect(onConnected).toHaveBeenCalledOnce();
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      expect(onConnected).toHaveBeenCalledTimes(2);
      expect(page.open).not.toHaveBeenCalled();
      await page.render({ connected: true, onConnected, discovery });
      expect(page.button().getAttribute("aria-label")).toBe(t("en", "client.connect.ready"));
    } finally { await page.close(); }
  });

  it("a primary click takes over passive discovery and unmount cancels the outstanding permission request", async () => {
    const pending = deferred<string | null>();
    const connect = vi.fn((_options?: { signal?: AbortSignal; waitForPermission?: boolean }) => pending.promise);
    const page = await mount({ connected: false, discovery: { connect, health: vi.fn(async () => null), compatibilityIssue: () => null } });
    try {
      const first = connect.mock.calls[0][0]!;
      expect(first.waitForPermission).toBe(false);
      await page.click(page.button());
      expect(first.signal?.aborted).toBe(true);
      expect(connect.mock.calls.at(-1)?.[0]?.waitForPermission).toBe(true);
      expect(page.open).not.toHaveBeenCalled();
    } finally { await page.close(); }
    expect(connect.mock.calls.at(-1)?.[0]?.signal?.aborted).toBe(true);
    pending.resolve("http://127.0.0.1:39721/app");
    await pending.promise;
    expect(page.open).not.toHaveBeenCalled();
  });
});

describe("sharing and release controls", () => {
  afterEach(() => vi.unstubAllGlobals());
  const github = "https://github.com/TNTcraftHIM/Piik/releases/tag/v3.1.0";
  const mirror = "https://atomgit.com/TNTcraftHIM/Piik/releases";
  it.each([
    [github, github, "View v3.1.0 release"],
    [mirror, mirror, "Find v3.1.0 on AtomGit"],
    [github, "https://github.com/TNTcraftHIM/Piik/releases/download/v3.1.0/piik-app-windows-amd64.zip", "Download v3.1.0 (GitHub)"],
    [mirror, mirror + "/download/v3.1.0/piik-app-windows-amd64.zip", "Download v3.1.0 (AtomGit)"],
  ])("names the actual update source and offers AtomGit only once (%s, %s)", (releaseURL, url, caption) => {
    setCopy({ lang: "en" });
    const html = renderToStaticMarkup(createElement(AppReleaseNotice, {
      update: { kind: "update-available", version: "v3.1.0", revision: "b".repeat(40), url, releaseURL },
    }));
    expect(html).toContain('href="' + url + '"');
    expect(html).toContain(caption);
    expect(html.split('href="' + mirror + '"')).toHaveLength(releaseURL === mirror && url !== mirror ? 1 : 2);
    expect(html.includes("China mirror (AtomGit)")).toBe(releaseURL !== mirror);
    if (url === releaseURL) expect(html).not.toContain("Download v3.1.0");
  });

  it.each([
    [github, "View v3.1.0 release"],
    [mirror, "Find v3.1.0 on AtomGit"],
  ])("keeps the source link in the release notes dialog (%s)", async (releaseURL, caption) => {
    setCopy({ lang: "en" });
    const { root, container, dispatch } = mountReactDOM();
    const body = document.createElement("body");
    container.appendChild(body);
    Object.assign(document, { body });
    try {
      await act(() => root.render(createElement(AppReleaseNotice, {
        update: { kind: "update-available", version: "v3.1.0", revision: "b".repeat(40),
          url: releaseURL, releaseURL, body: "## Highlights\n\n- **Faster** sharing" },
      })));
      const notesButton = Array.from(container.getElementsByTagName("button"))
        .find(button => button.textContent?.includes(t("en", "client.update.notes")))!;
      await act(async () => {
        dispatch("click", notesButton);
        await import("../src/client/lib/release-notes");
        await Promise.resolve();
      });
      const article = Array.from(body.getElementsByTagName("article")).find(node => node.getAttribute("class") === "lr-release-notes")!;
      expect(article).toBeDefined();
      expect((article as unknown as { innerHTML?: string }).innerHTML).toContain("Highlights");
      expect((article as unknown as { innerHTML?: string }).innerHTML).toContain("<strong>Faster</strong>");
      const link = Array.from(body.getElementsByTagName("a")).find(node => node.getAttribute("href") === releaseURL);
      expect(link?.textContent).toContain(caption);
    } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });

  it("preserves the selected settings tab across popover dismiss and reopen", async () => {
    setCopy({ lang: "en" });
    const { root, container, dispatch } = mountReactDOM();
    const create = vi.mocked(document.createElement).getMockImplementation()!;
    const toggles = new Map<Element, EventListener>();
    vi.mocked(document.createElement).mockImplementation(tag => {
      const node = create(tag);
      return Object.assign(node, { hidePopover() {},
        querySelector(selector: string) {
          const match = selector.match(/^input\[name="([^"]+)"\]$/);
          return match ? Array.from(node.getElementsByTagName("input")).find(input =>
            (input.getAttribute("name") || (input as unknown as { name?: string }).name) === match[1]) ?? null : null;
        },
        addEventListener(type: string, listener: EventListener) { if (type === "toggle" && !toggles.has(node)) toggles.set(node, listener); },
      });
    });
    const channel = { quality: DEFAULT_QUALITY_SETTINGS, setQuality: vi.fn(), appConnected: false, pending: new Set(), remoteControls: new Map(),
      browserCapturePreparation: () => undefined, nativeCaptureRequest: () => undefined,
      nativeCaptureSelection: () => undefined, externalInput: () => undefined, sourceSelectionCommitting: () => false,
      state: { channel: { rooms: [] }, publications: [{ kind: "screen", id: "mine", roomId: "room", source: { kind: "screen", name: "Mine" } }], voice: [] }, ownedScreens: new Set(["mine"]),
      streams: new Map(), screenQuality: vi.fn(), screenCodec: vi.fn(), screenEncodingExecution: vi.fn(), sourceAudio: vi.fn(), sourceMicrophone: vi.fn(),
    } as unknown as ChannelController;
    const toggleSettings = (newState: "open" | "closed") => {
      const [panel, toggle] = [...toggles].find(([node]) => node.getAttribute("class")?.includes("c3-quality-picker"))!;
      return act(async () => toggle({ type: "toggle", target: panel, newState } as unknown as Event));
    };
    const tab = (label: string) => Array.from(container.getElementsByTagName("button"))
      .find(button => button.getAttribute("role") === "tab" && button.getAttribute("aria-label") === label);
    try {
      await act(() => root.render(createElement(ShareTools, {
        action: idle, onWatch() {}, channel, roomId: "room", target: { kind: "screen", id: "mine" }, title: "Mine", disabled: false,
      })));
      expect(tab(t("en", "host.settings.sound"))).toBeUndefined();
      await toggleSettings("open");
      expect(tab(t("en", "host.settings.picture"))?.getAttribute("aria-selected")).toBe("true");
      expect(tab(t("en", "host.settings.sound"))?.getAttribute("aria-selected")).toBe("false");
      await act(() => dispatch("click", tab(t("en", "host.settings.sound"))!));
      expect(tab(t("en", "host.settings.sound"))?.getAttribute("aria-selected")).toBe("true");
      await toggleSettings("closed");
      expect(tab(t("en", "host.settings.sound"))).toBeUndefined();
      await toggleSettings("open");
      expect(tab(t("en", "host.settings.sound"))?.getAttribute("aria-selected")).toBe("true");
      expect(tab(t("en", "host.settings.picture"))?.getAttribute("aria-selected")).toBe("false");
    } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });

  it.each([
    { camera: true, display: false },
    { camera: true, display: true },
    { camera: false, display: true },
    { camera: false, display: false },
  ])("keeps watch together available while camera/display sources follow their capabilities ($camera/$display)", entry => {
    setCopy({ lang: "en" });
    vi.stubGlobal("navigator", { mediaDevices: {
      ...(entry.camera ? { getUserMedia: vi.fn() } : {}),
      ...(entry.display ? { getDisplayMedia: vi.fn() } : {}),
    } });
    const channel = { quality: DEFAULT_QUALITY_SETTINGS, setQuality: vi.fn(), appConnected: false, pending: new Set(), remoteControls: new Map(), browserCapturePreparation: () => undefined, nativeCaptureRequest: () => undefined, nativeCaptureSelection: () => undefined, externalInput: () => undefined } as unknown as ChannelController;
    const html = renderToStaticMarkup(createElement(StartShare, { action: idle, onWatch() {}, channel, roomId: "room", disabled: false }));
    const button = html.match(/<button\b[^>]*>/)![0];
    expect(button.includes("disabled")).toBe(false);
    expect(button.toLowerCase().includes("popovertarget=")).toBe(true);
    expect(html.match(/<button\b/g)).toHaveLength(1);
    const picker = renderSourcePicker({
      nativeSources: { kind: "browser" }, initialTab: "browser", browserSupported: entry.display, cameraSupported: entry.camera,
    });
    expect(picker).toContain('data-source-tab="browser"');
    expect(picker.includes('data-source-tab="camera"')).toBe(entry.camera);
    const capture = picker.match(/<button\b[^>]*aria-label="Share a screen"[^>]*>/)![0];
    expect(capture.includes("disabled")).toBe(!entry.display);
    // Where the App can share the screen instead, the entry says so and leads there.
    const viaApp = renderSourcePicker({ nativeSources: { kind: "browser" }, initialTab: "browser", browserSupported: entry.display, onConnectApp() {} });
    expect(viaApp.match(/<button\b[^>]*aria-label="Share a screen"[^>]*>/)![0]).not.toContain("disabled");
    expect(viaApp.includes(t("en", "client.connect.androidHint"))).toBe(!entry.display);
    const watch = picker.match(/<button\b[^>]*aria-label="Watch together"[^>]*>/)![0];
    expect(watch.includes("disabled")).toBe(false);
  });
  it("keeps a source switch cancellable while another share can start", async () => {
    setCopy({ lang: "en" });
    const { root, container, dispatch } = mountReactDOM();
    const create = vi.mocked(document.createElement).getMockImplementation()!;
    vi.mocked(document.createElement).mockImplementation(tag => Object.assign(create(tag), { hidePopover() {} }));
    const target = { kind: "screen", id: "mine" } as const;
    let preparing = true;
    const cancelScreenSelection = vi.fn(async () => { preparing = false; render(); });
    const channel = { pending: new Set(), remoteControls: new Map(), quality: DEFAULT_QUALITY_SETTINGS, ownedScreens: new Set(["mine"]), streams: new Map(),
      state: { channel: { rooms: [] }, publications: [{ ...target, roomId: "room" }], voice: [] },
      screenQuality: vi.fn(), screenCodec: vi.fn(), screenEncodingExecution: vi.fn(), sourceAudio: vi.fn(), sourceMicrophone: vi.fn(),
      nativeCaptureSelection: vi.fn(), externalInput: vi.fn(), nativeCaptureRequest: vi.fn(), sourceSelectionCommitting: vi.fn(),
      browserCapturePreparation: (room: string, source: typeof target) => room === "room" && source.id === target.id && preparing ? "preparing" : undefined,
      cancelScreenSelection,
    } as unknown as ChannelController;
    const props = { channel, roomId: "room", disabled: false, action: idle, onWatch() {} };
    const render = () => root.render(createElement("section", null,
      createElement(ShareTools, { ...props, target, title: "Mine" }),
      createElement(ShareStatus, { channel, roomId: "room", target, action: idle }),
      createElement(StartShare, props)));
    try {
      await act(render);
      const buttons = Array.from(container.getElementsByTagName("button"));
      const cancel = buttons.find(button => button.getAttribute("aria-label") === t("en", "host.capture.cancelPreparation"));
      expect(cancel).toBeDefined();
      expect(container.textContent).toContain(t("en", "host.capture.preparingPicture"));
      expect(buttons.find(button => button.getAttribute("id") === "c3-start-sharing")?.hasAttribute("disabled")).toBe(false);
      await act(() => dispatch("click", cancel));
      expect(cancelScreenSelection).toHaveBeenCalledWith("room", target);
      expect(container.textContent).not.toContain(t("en", "host.capture.preparingPicture"));
    } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });

  it("binds live controls to their owned publication without retargeting a retired source", () => {
    setCopy({ lang: "en" });
    vi.stubGlobal("navigator", { mediaDevices: { getDisplayMedia: vi.fn() } });
    const ownedScreens = new Set(["mine", "voice"]);
    const screenQuality = vi.fn(() => ({ applied: DEFAULT_QUALITY_SETTINGS, requested: DEFAULT_QUALITY_SETTINGS }));
    const channel = { quality: DEFAULT_QUALITY_SETTINGS, setQuality: vi.fn(), appConnected: false, pending: new Set(), remoteControls: new Map(), browserCapturePreparation: () => undefined, nativeCaptureRequest: () => undefined, nativeCaptureSelection: () => undefined, externalInput: () => undefined, sourceSelectionCommitting: () => false,
      screenQuality, screenCodec: () => undefined, screenEncodingExecution: () => undefined,
      sourceAudio: () => undefined, sourceMicrophone: () => undefined,
      ownedScreens, streams: new Map(), state: { channel: { rooms: [{ id: "room", name: "Friday" }] }, publications: [
        { id: "other-endpoint", roomId: "room", kind: "screen", userId: "self" },
        { id: "voice", roomId: "room", kind: "voice", userId: "self" },
        { id: "mine", roomId: "room", kind: "screen", userId: "self" },
      ], voice: [], watchActivities: [], watchSubscriptions: [] },
    } as unknown as ChannelController;
    const row = (roomId: string, id: string) => renderToStaticMarkup(createElement(ShareTools, {
      action: idle, onWatch() {}, channel, roomId, target: { kind: "screen", id }, title: "Evening film", disabled: false,
    }));
    const html = row("room", "mine");
    expect(html).toContain(`aria-label="${t("en", "screen.namedShareSettings", { title: "Evening film" })}"`);
    const start = () => renderToStaticMarkup(createElement(StartShare, { action: idle, onWatch() {}, channel, roomId: "room", disabled: false }));
    expect(start()).toContain('aria-label="Start sharing"');
    expect(screenQuality.mock.calls).toEqual([["mine"]]);
    expect(row("room", "retired")).toBe("");
    expect(row("other", "mine")).toBe("");
    ownedScreens.clear();
    expect(row("room", "mine")).toBe("");
    expect(start()).toContain(`aria-label="${t("en", "host.start")}"`);
  });
});

describe("Native sharing capabilities", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps a share's own source options on replacement after changing them for a new share", async () => {
    setCopy({ lang: "en" });
    const { root, container, dispatch } = mountReactDOM();
    const create = vi.mocked(document.createElement).getMockImplementation()!;
    vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
    const toggles = new Map<Element, EventListener>();
    vi.mocked(document.createElement).mockImplementation(tag => {
      const node = create(tag);
      return Object.assign(node, { hidePopover() {}, scrollTo() {}, focus() {},
        addEventListener(type: string, listener: EventListener) { if (type === "toggle" && !toggles.has(node)) toggles.set(node, listener); },
      });
    });
    const source = { kind: "window", sourceId: "1", title: "Movie" } as const;
    const replacement = { kind: "window", sourceId: "2", title: "Game" } as const;
    const existing = { kind: "screen", id: "existing" } as const;
    const captureOptions = { audio: true, showCursor: false };
    const startNativeScreen = vi.fn();
    const channel = { pending: new Set(), remoteControls: new Map(), quality: DEFAULT_QUALITY_SETTINGS, appConnected: true, videoCodecMode: "auto",
      nativeSources: async () => ({ sources: [source, replacement], codecs: ["h264"], softwareEncodingCodecs: [], processAudio: true, captureCursorControl: true }),
      nativeCaptureSelection: (_room: string, target: typeof existing) => target.id === existing.id ? { target: source, audio: true, current: true } : undefined,
      soundCarrier: vi.fn(),
      captureOptions, setCaptureOptions: (change: object) => Object.assign(captureOptions, change),
      state: { channel: { rooms: [] }, publications: [{ ...existing, roomId: "room" }], voice: [] },
      ownedScreens: new Set([existing.id]), streams: new Map(), screenQuality: vi.fn(), screenCodec: vi.fn(),
      screenEncodingExecution: vi.fn(), sourceAudio: vi.fn(), sourceMicrophone: vi.fn(), screenEncodingExecutionEditable: vi.fn(), startNativeScreen,
      nativeCaptureRequest: vi.fn(), externalInput: vi.fn(), sourceSelectionCommitting: vi.fn(), browserCapturePreparation: vi.fn(),
    } as unknown as ChannelController;
    const buttons = () => Array.from(container.getElementsByTagName("button"));
    async function open(target?: typeof existing) {
      const props = { channel, roomId: "room", disabled: false, onWatch() {},
        action: { ...idle, run: (_target: unknown, operation: () => Promise<void>) => { void operation(); } } };
      await act(() => root.render(target ? createElement(ShareTools, { key: target.id, target, title: "Movie", ...props })
        : createElement(StartShare, { key: "add", ...props })));
      await act(() => dispatch("click", buttons()[0]));
      const [panel, toggle] = [...toggles].find(([node]) => node.getAttribute("class")?.includes("c3-share-picker") && node.parentNode === container)!;
      await act(async () => toggle({ type: "toggle", target: panel, newState: "open" } as unknown as Event));
    }
    try {
      await open();
      await act(() => dispatch("click", buttons().find(button => button.getAttribute("role") === "switch")));
      expect(captureOptions).toEqual({ audio: false, showCursor: false });
      await open(existing);
      // A click only stages the source; the picker's commit switches to it.
      await act(() => dispatch("click", buttons().find(button => button.getAttribute("class") === "lr-source-option" && !button.hasAttribute("data-current-source"))));
      expect(startNativeScreen).not.toHaveBeenCalled();
      await act(() => dispatch("click", buttons().find(button => button.getAttribute("aria-label") === t("en", "host.sourcePicker.switch"))));
      expect(startNativeScreen).toHaveBeenCalledWith("room", existing, expect.objectContaining({ target: replacement, audio: true, showCursor: undefined }));
    } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });

  it("distinguishes occupied window audio from unsupported audio", () => {
    setCopy({ lang: "en" });
    const sources = [1, 2].map(pid => ({ kind: "window" as const, sourceId: String(pid), pid, creationTime: "123456", title: `App ${pid}` }));
    const render = (processAudio: boolean, occupied: number) => renderSourcePicker({
      nativeSources: { kind: "ready", systemAudio: true, processAudio, sources },
      initialTab: "window",
      soundCarrier: target => target.kind === "window" && target.pid <= occupied ? `Share ${target.pid}` : undefined,
    });
    const occupied = render(true, 2);
    for (const title of ["Share 1", "Share 2"]) expect(occupied).toContain(t("en", "host.sourcePicker.applicationSoundInUse", { title }));
    expect(occupied).not.toContain(t("en", "host.sourcePicker.audioUnavailable"));
    expect(occupied).not.toContain(t("en", "host.sourcePicker.shareApplicationSound"));
    expect(render(true, 1)).toContain(t("en", "host.sourcePicker.shareApplicationSound"));
    expect(render(false, 0)).toContain(t("en", "host.sourcePicker.audioUnavailable"));
  });

  it("names the share carrying computer sound and offers no second switch", () => {
    setCopy({ lang: "en" });
    const html = renderSourcePicker({
      nativeSources: { kind: "ready", systemAudio: true, processAudio: true,
        sources: [{ kind: "display", sourceId: "1", title: "Display" }] },
      initialTab: "display",
      soundCarrier: () => "Evening film",
    });
    expect(html).toContain("Evening film is sharing device audio.");
    expect(html).not.toContain('aria-label="Share device audio"');
    expect(html).toContain(`aria-label="${t("en", "host.sourcePicker.display", { title: "Display" })}"`);
  });

  it("leaves an OBS input to the picker until its share starts, then gives that share the ordinary settings", () => {
    setCopy({ lang: "en" });
    let input = { state: "error", error: "external_video_format_unsupported", started: false };
    const channel = { quality: DEFAULT_QUALITY_SETTINGS, pending: new Set(), remoteControls: new Map(), appConnected: true,
      browserCapturePreparation: () => undefined, nativeCaptureRequest: () => undefined,
      nativeCaptureSelection: () => undefined, externalInput: () => input, sourceSelectionCommitting: () => false,
    } as unknown as ChannelController;
    const render = () => renderToStaticMarkup(createElement(ShareTools, {
      action: idle, channel, roomId: "room", target: { kind: "screen", id: "obs" }, title: "OBS", disabled: false, onWatch() {} }));
    const settingsButton = new RegExp(`<button[^>]*aria-label="${t("en", "screen.namedShareSettings", { title: "OBS" })}"`);
    expect(render()).not.toMatch(settingsButton);
    input = { ...input, started: true };
    // Where OBS stands shows on the share's own picture, not on its controls.
    expect(render()).toMatch(settingsButton);
    expect(render()).not.toContain(t("en", "screen.obsFailed"));
  });

  it("counts published shares in the compact sharing controls", () => {
    setCopy({ lang: "en" });
    const html = renderToStaticMarkup(createElement(ChannelShareListDisclosure, {
      rowCount: 3, publishedCount: 2, children: null,
    }));
    expect(html).toContain('aria-label="Sharing controls (Shares: 2)"');
    expect(html).not.toContain("Shares: 3");
    const single = renderToStaticMarkup(createElement(ChannelShareListDisclosure, {
      rowCount: 1, publishedCount: 1, children: "Current share",
    }));
    expect(single).toContain('aria-label="Sharing controls (Shares: 1)"');
    expect(single).toContain('popover="auto"');
    expect(single).toContain('class="c3-share-list-trigger"');
  });

  it.each([
    ["screen", "native.confirmInApp"],
    ["microphone", "native.confirmMicrophoneInApp"],
  ] as const)("names the pending %s confirmation on the folded share list's own button", (kind, key) => {
    setCopy({ lang: "en" });
    const label = t("en", key);
    const html = renderToStaticMarkup(createElement(ChannelShareListDisclosure, {
      rowCount: 1, publishedCount: 0, showLabel: true,
      confirmation: { kind, publicationId: "share", activationURL: "piik://app" }, children: "Share row",
    }));
    const [outside, inside] = html.split(' popover="auto"');
    expect(outside).toContain(`aria-label="${t("en", "host.shareControlsState", { state: label })}"`);
    expect(outside).toContain(`aria-live="polite">${label}</span>`);
    expect(outside).toContain(`data-captions="${t("en", "host.start")}">${label}</span>`);
    expect(outside.split("<button")).toHaveLength(2);
    expect(inside).toContain("Share row");
  });

  it("names and announces a folded failed start outside the closed share list", () => {
    setCopy({ lang: "en" });
    const failure = t("en", "host.shareStartFailed");
    const message = t("en", "channel.error.captureFailed");
    const idle = renderToStaticMarkup(createElement(ChannelShareListDisclosure, {
      rowCount: 0, publishedCount: 0, children: null,
    }));
    expect(idle).toContain('aria-live="polite"');
    const html = renderToStaticMarkup(createElement(ChannelShareListDisclosure, {
      rowCount: 2, publishedCount: 1, failures: [{ id: "camera", code: "capture_failed" }],
      showLabel: true, children: message,
    }));
    const [outside, inside] = html.split(' popover="auto"');
    expect(inside).toContain(message);
    expect(outside).toContain(`aria-label="${t("en", "host.shareControlsState", { state: t("en", "host.shareStartFailed") })}"`);
    expect(outside).toContain(`data-captions="${t("en", "host.start")}">${failure}</span>`);
    const announcement = outside.match(/aria-live="polite"[^>]*>(?:<[^>]+>)*([^<]+)/)?.[1];
    expect(announcement).toBe(`${failure} ${message}`);
  });

  it("says what a share waits for, else what came of its last operation, until the person puts it away", () => {
    setCopy({ lang: "en" });
    const target = { kind: "screen", id: "mine" } as const;
    const channel = { pending: new Set(), nativeCaptureRequest: () => undefined, sourceSelectionCommitting: () => false,
      browserCapturePreparation: (): "picker" | undefined => undefined };
    const action = { ...idle, error: "capture_failed" };
    const status = () => renderToStaticMarkup(createElement(ShareStatus, { channel: channel as unknown as ChannelController, roomId: "room", target, action }));
    const start = renderToStaticMarkup(createElement(FailedShareRow, { id: "new", title: "Movie", error: "capture_failed", onDismiss() {} }));
    for (const failed of [status(), start]) {
      expect(failed.split('class="c3-share-wait c3-share-failure"')[1]).toContain(t("en", "channel.error.captureFailed"));
      expect(failed).toContain(`aria-label="${t("en", "notice.dismiss")}"`);
    }
    channel.browserCapturePreparation = () => "picker";
    expect(status()).toContain(t("en", "host.capture.chooseInSystem"));
    expect(status()).not.toContain(t("en", "channel.error.captureFailed"));
  });

});

it("keeps source enumeration failures distinct from access denial and App recovery", () => {
  setCopy({ lang: "en" });
  const render = (nativeSources: Parameters<typeof renderSourcePicker>[0]["nativeSources"]) =>
    renderSourcePicker({
      nativeSources, initialTab: "window", browserSupported: true,
    });
  expect(render({ kind: "failed", error: "portal_failed" })).toContain(t("en", "host.sourcePicker.failed"));
  expect(render({ kind: "failed", error: "permission_denied" })).toContain(t("en", "channel.error.deviceAccessDenied"));
  expect(render({ kind: "failed", error: "permission_denied" })).toContain("#app-windows-or-screens-are-missing");
  const outdated = render({ kind: "failed", error: "app-update" });
  expect(outdated).toContain(t("en", "client.connect.appUpdateRequired"));
  expect(outdated).toContain("#app-and-page-versions-are-incompatible");
  const missing = t("en", "channel.error.captureWorkerExecutableMissing");
  expect(render({ kind: "failed", error: "capture_worker_executable_missing" })).toContain(missing);
  expect(renderToStaticMarkup(createElement(FailedShareRow, {
    id: "new", title: "Screen", error: "capture_worker_executable_missing", onDismiss() {},
  }))).toContain(missing);
  const failed = render({ kind: "failed", error: "capture_targets_failed" });
  expect(failed).toContain(t("en", "host.sourcePicker.failed"));
  expect(failed).toContain("#app-windows-or-screens-are-missing");
  expect(failed).toMatch(new RegExp(`aria-label="${t("en", "host.sourcePicker.refresh")}"(?![^>]*disabled)`));
  const unavailable = render({ kind: "unavailable" });

  expect(unavailable).not.toContain(t("en", "host.sourcePicker.failed"));
});
