import { act, createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppConnectionButton } from "../src/client/components/living/AppConnectionButton";
import { AppReleaseNotice } from "../src/client/components/living/AppReleaseNotice";
import { CaptureSourcePicker } from "../src/client/components/living/CaptureSourcePicker";
import { ChannelShareControl } from "../src/client/channel/components/ChannelShareControl";
import { ChannelShareListDisclosure } from "../src/client/channel/components/ShareListDisclosure";
import { DEFAULT_QUALITY_SETTINGS } from "../src/shared/protocol";
import type { ChannelController } from "../src/client/channel/types";
import { setCopy, t } from "../src/client/ui/copy";
import { mountReactDOM } from "./fixtures/react-dom";

const idleStart = { run() {}, clearError() {} };
const adding = { kind: "add", id: "pending" } as const;

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

describe("App connection entry", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function mount(props: ComponentProps<typeof AppConnectionButton>) {
    setCopy({ lang: "en" });
    const { root, container, dispatch } = mountReactDOM();
    const events = new EventTarget();
    const popup = { closed: false, close: vi.fn(() => { popup.closed = true; }) };
    const open = vi.fn(() => popup);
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

  it("offers to open a connected site in the App only outside its Android WebView", async () => {
    const discovery = { health: async () => ({}), connect: async () => null, compatibilityIssue: () => null };
    const props = { discovery, connected: true, targetURL: "https://site.example/", onConnected: async () => undefined };
    const page = await mount(props);
    try {
      expect(page.container.textContent).toContain(t("en", "client.connect.openInClient"));
      Object.assign(window, { top: window, piikAndroidPickerHandoff: {} });
      await page.render(props);
      expect(page.button().getAttribute("aria-label")).toBe(t("en", "client.connect.ready"));
      expect(page.container.textContent).not.toContain(t("en", "client.connect.openInClient"));
    } finally { await page.close(); }
  });

  it("rechecks an already approved App on return after its first control handshake fails", async () => {
    const url = "http://127.0.0.1:39721/app";
    const discovery = { health: vi.fn(async () => ({ managementURL: url })), connect: vi.fn(async () => url), compatibilityIssue: () => null };
    const onConnected = vi.fn().mockRejectedValueOnce(new Error("app_disconnected")).mockResolvedValue(undefined);
    const page = await mount({ connected: false, onConnected, discovery });
    try {
      expect(onConnected).toHaveBeenCalledOnce();
      expect(page.button().getAttribute("aria-description")).toBe(t("en", "client.connect.unavailable"));
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      expect(onConnected).toHaveBeenCalledTimes(2);
      expect(discovery.health).toHaveBeenCalledTimes(2);
      expect(page.open).not.toHaveBeenCalled();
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
      expect(discovery.connect).not.toHaveBeenCalled();
      await page.render({ ...props, available: true });
      expect(page.open).not.toHaveBeenCalled();
      expect(page.button().getAttribute("class")).toContain("is-primary");
      expect(page.button().textContent).toBe(t("en", "client.connect.action"));
      expect(page.button().getAttribute("aria-description")).toBe(t("en", "client.connect.reviewAccess"));
      await page.click(page.button());
      expect(page.open).toHaveBeenCalledWith(url, "_blank");
      expect(page.button().getAttribute("aria-description")).toBe(t("en", "client.connect.approving"));
      await page.render(props);
      expect(page.popup.closed).toBe(false);
      expect(page.button().getAttribute("aria-description")).toBe(t("en", "client.connect.approving"));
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
      expect(page.button().textContent).toBe(t("en", "client.connect.action"));
      expect(page.button().hasAttribute("aria-description")).toBe(false);
      expect(page.button().hasAttribute("popoverTarget")).toBe(false);
      await page.click(page.button());
      expect(connect).toHaveBeenLastCalledWith(expect.objectContaining({ waitForPermission: true }));
      expect(page.open).not.toHaveBeenCalled();
      const approve = Array.from(page.container.getElementsByTagName("button")).find(el => el.textContent === t("en", "client.connect.open"));
      expect(approve).toBeDefined();
      await page.click(approve);
      expect(page.open).toHaveBeenCalledExactlyOnceWith(url, "_blank");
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
      expect(page.button().getAttribute("aria-description")).toBe(t("en", "client.connect.unavailable"));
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
  it("opens the release download and offers a mirror", () => {
    setCopy({ lang: "en" });
    const html = renderToStaticMarkup(createElement(AppReleaseNotice, {
      update: { kind: "update-available", version: "v3.1.0", revision: "b".repeat(40),
        url: "https://github.com/TNTcraftHIM/Piik/releases/tag/v3.1.0",
        releaseURL: "https://github.com/TNTcraftHIM/Piik/releases/tag/v3.1.0" },
    }));
    expect(html).toContain('href="https://github.com/TNTcraftHIM/Piik/releases/tag/v3.1.0"');
    expect(html).toContain("https://atomgit.com/TNTcraftHIM/Piik/releases");
  });

  it("loads release notes asynchronously inside the dialog while keeping the release link", async () => {
    setCopy({ lang: "en" });
    const { root, container, dispatch } = mountReactDOM();
    const body = document.createElement("body");
    container.appendChild(body);
    Object.assign(document, { body });
    const releaseURL = "https://github.com/TNTcraftHIM/Piik/releases/tag/v3.1.0";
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
      expect(link).toBeDefined();
    } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });

  it("preserves the selected SharingSettings tab across popover dismiss and reopen", async () => {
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
    const channel = { quality: DEFAULT_QUALITY_SETTINGS, setQuality: vi.fn(), appConnected: false, pending: new Set(),
      browserCapturePreparation: () => undefined, nativeCaptureRequest: () => undefined,
      nativeCaptureSelection: () => undefined, externalInput: () => undefined, sourceSelectionCommitting: () => false,
    } as unknown as ChannelController;
    const toggleSettings = (newState: "open" | "closed") => {
      const [panel, toggle] = [...toggles].find(([node]) => node.getAttribute("class")?.includes("c3-quality-picker"))!;
      return act(async () => toggle({ type: "toggle", target: panel, newState } as unknown as Event));
    };
    const tab = (label: string) => Array.from(container.getElementsByTagName("button"))
      .find(button => button.getAttribute("role") === "tab" && button.getAttribute("aria-label") === label);
    try {
      await act(() => root.render(createElement(ChannelShareControl, {
        startAction: idleStart, onWatch() {}, channel, roomId: "room", disabled: false,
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
    const channel = { quality: DEFAULT_QUALITY_SETTINGS, setQuality: vi.fn(), appConnected: false, pending: new Set(), browserCapturePreparation: () => undefined, nativeCaptureRequest: () => undefined, nativeCaptureSelection: () => undefined, externalInput: () => undefined } as unknown as ChannelController;
    const html = renderToStaticMarkup(createElement(ChannelShareControl, { startAction: idleStart, onWatch() {}, channel, roomId: "room", disabled: false }));
    const button = html.match(/<button\b[^>]*>/)![0];
    expect(button.includes("disabled")).toBe(false);
    expect(button.toLowerCase().includes("popovertarget=")).toBe(true);
    expect(html.match(/<button\b/g)).toHaveLength(3);
    expect(html).toContain('aria-label="Close"');
    expect(html).toMatch(/aria-label="(?:Share settings|分享设置)"/);
    const picker = renderToStaticMarkup(createElement(CaptureSourcePicker, {
      nativeSources: { kind: "browser" }, initialTab: "browser", browserSupported: entry.display, cameraSupported: entry.camera,
      onBrowser: vi.fn(), onWatch: vi.fn(), onCamera: vi.fn(), onNative: vi.fn(), onPreview: async () => null,
      onRefresh: vi.fn(), onCancel: vi.fn(),
    }));
    expect(picker).toContain('data-source-tab="browser"');
    expect(picker.includes('data-source-tab="camera"')).toBe(entry.camera);
    const capture = picker.match(/<button\b[^>]*aria-label="Share a screen"[^>]*>/)![0];
    expect(capture.includes("disabled")).toBe(!entry.display);
    const watch = picker.match(/<button\b[^>]*aria-label="Watch together"[^>]*>/)![0];
    expect(watch.includes("disabled")).toBe(false);
  });
  it("keeps a focused source switch cancellable while another share can start", async () => {
    setCopy({ lang: "en" });
    const { root, container, dispatch } = mountReactDOM();
    const create = vi.mocked(document.createElement).getMockImplementation()!;
    vi.mocked(document.createElement).mockImplementation(tag => Object.assign(create(tag), { hidePopover() {} }));
    const target = { kind: "screen", id: "mine" } as const;
    let preparing = true;
    const cancelScreenSelection = vi.fn(async () => { preparing = false; render(); });
    const channel = { pending: new Set(), quality: DEFAULT_QUALITY_SETTINGS, ownedScreens: new Set(["mine"]), streams: new Map(),
      state: { channel: { rooms: [] }, publications: [{ ...target, roomId: "room" }], voice: [] },
      screenQuality: vi.fn(), screenCodec: vi.fn(), screenEncodingExecution: vi.fn(), sourceAudio: vi.fn(), sourceMicrophone: vi.fn(),
      nativeCaptureSelection: vi.fn(), externalInput: vi.fn(), nativeCaptureRequest: vi.fn(), sourceSelectionCommitting: vi.fn(),
      browserCapturePreparation: (room: string, source: typeof target) => room === "room" && source.id === target.id && preparing ? "preparing" : undefined,
      cancelScreenSelection,
    } as unknown as ChannelController;
    const props = { channel, roomId: "room", disabled: false, startAction: idleStart, onWatch() {} };
    const render = () => root.render(createElement("section", null,
      createElement(ChannelShareControl, { ...props, target, compact: true }),
      createElement(ChannelShareControl, { ...props, dock: true })));
    try {
      await act(render);
      const buttons = Array.from(container.getElementsByTagName("button"));
      const cancel = buttons.find(button => button.getAttribute("aria-label") === t("en", "host.capture.cancelPreparation"));
      expect(cancel).toBeDefined();
      expect(container.textContent).toContain(t("en", "host.capture.preparingPicture"));
      expect(buttons.find(button => button.getAttribute("id") === "c3-start-sharing")?.hasAttribute("disabled")).toBe(false);
      const trigger = Array.from(container.getElementsByTagName("span")).find(node =>
        node.getAttribute("class") === "c3-share-control" && Array.from(node.getElementsByTagName("button")).includes(cancel!))!;
      const source = trigger.getElementsByTagName("button")[0];
      const focus = vi.fn();
      Object.assign(source, { checkVisibility: () => true, focus });
      Object.assign(trigger, { querySelector: () => source });
      Object.assign(document, { defaultView: { HTMLIFrameElement: window.HTMLIFrameElement, requestAnimationFrame: (callback: () => void) => callback() } });
      await act(() => dispatch("click", cancel));
      expect(cancelScreenSelection).toHaveBeenCalledWith("room", target);
      expect(focus).toHaveBeenCalledOnce();
    } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });

  it("binds live controls to their owned publication without retargeting a retired source", () => {
    setCopy({ lang: "en" });
    vi.stubGlobal("navigator", { mediaDevices: { getDisplayMedia: vi.fn() } });
    const ownedScreens = new Set(["mine", "voice"]);
    const screenQuality = vi.fn(() => ({ applied: DEFAULT_QUALITY_SETTINGS, requested: DEFAULT_QUALITY_SETTINGS }));
    const channel = { quality: DEFAULT_QUALITY_SETTINGS, setQuality: vi.fn(), appConnected: false, pending: new Set(), browserCapturePreparation: () => undefined, nativeCaptureRequest: () => undefined, nativeCaptureSelection: () => undefined, externalInput: () => undefined, sourceSelectionCommitting: () => false,
      screenQuality, screenCodec: () => undefined, screenEncodingExecution: () => undefined,
      sourceAudio: () => undefined, sourceMicrophone: () => undefined,
      ownedScreens, streams: new Map(), state: { channel: { rooms: [{ id: "room", name: "Friday" }] }, publications: [
        { id: "other-endpoint", roomId: "room", kind: "screen", userId: "self" },
        { id: "voice", roomId: "room", kind: "voice", userId: "self" },
        { id: "mine", roomId: "room", kind: "screen", userId: "self" },
      ], voice: [], watchActivities: [], watchSubscriptions: [] },
    } as unknown as ChannelController;
    const row = (roomId: string, id: string) => renderToStaticMarkup(createElement(ChannelShareControl, {
      startAction: idleStart, onWatch() {}, channel, roomId, target: { kind: "screen", id }, compact: true, disabled: false,
    }));
    const html = row("room", "mine");
    expect(html).toMatch(/aria-label="(?:Switch source in Friday|切换Friday的分享源)"/);
    expect(html.match(/<button\b/g)).toHaveLength(3);
    expect(html).toContain('aria-label="Close"');
    expect(html).toMatch(/aria-label="(?:Share settings in Friday|Friday的分享设置)"/);
    const start = () => renderToStaticMarkup(createElement(ChannelShareControl, { startAction: idleStart, onWatch() {}, channel, roomId: "room", disabled: false }));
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

  it("keeps the native cursor default on replacement after disabling it in a new picker", async () => {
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
    const existing = { kind: "screen", id: "existing" } as const;
    const captureOptions = {};
    const startNativeScreen = vi.fn();
    const channel = { pending: new Set(), quality: DEFAULT_QUALITY_SETTINGS, appConnected: true, videoCodecMode: "auto",
      nativeSources: async () => ({ sources: [source], codecs: ["h264"], softwareEncodingCodecs: [], captureCursorControl: true }),
      nativeCaptureSelection: (_room: string, target: typeof existing) => target.id === existing.id ? { target: source, current: true } : undefined,
      captureOptions, setCaptureOptions: (change: object) => Object.assign(captureOptions, change),
      state: { channel: { rooms: [] }, publications: [{ ...existing, roomId: "room" }], voice: [] },
      ownedScreens: new Set([existing.id]), streams: new Map(), screenQuality: vi.fn(), screenCodec: vi.fn(),
      screenEncodingExecution: vi.fn(), sourceAudio: vi.fn(), sourceMicrophone: vi.fn(), screenEncodingExecutionEditable: vi.fn(), startNativeScreen,
      nativeCaptureRequest: vi.fn(), externalInput: vi.fn(), sourceSelectionCommitting: vi.fn(), browserCapturePreparation: vi.fn(),
    } as unknown as ChannelController;
    const buttons = () => Array.from(container.getElementsByTagName("button"));
    async function open(target?: typeof existing) {
      await act(() => root.render(createElement(ChannelShareControl, { key: target?.id ?? "add", target, channel, roomId: "room",
        disabled: false, onWatch() {}, startAction: { ...idleStart, run: (_target, operation) => { void operation(); } } })));
      await act(() => dispatch("click", buttons()[0]));
      const [panel, toggle] = [...toggles].find(([node]) => node.getAttribute("class")?.includes("c3-share-picker") && node.parentNode === container)!;
      await act(async () => toggle({ type: "toggle", target: panel, newState: "open" } as unknown as Event));
    }
    const cursor = () => buttons().find(button => button.getAttribute("aria-label") === t("en", "host.sourcePicker.showCursor"))!;
    try {
      await open();
      await act(() => dispatch("click", cursor()));
      expect(captureOptions).toEqual({ showCursor: false });
      await open(existing);
      // A click only stages the source; the picker's commit switches to it.
      await act(() => dispatch("click", buttons().find(button => button.getAttribute("class") === "lr-source-option")));
      expect(startNativeScreen).not.toHaveBeenCalled();
      await act(() => dispatch("click", buttons().find(button => button.getAttribute("aria-label") === t("en", "host.sourcePicker.switch"))));
      expect(startNativeScreen).toHaveBeenCalledWith("room", existing, expect.objectContaining({ showCursor: undefined }));
    } finally { await act(() => root.unmount()); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });

  it("names the share carrying computer sound and offers no second switch", () => {
    setCopy({ lang: "en" });
    const html = renderToStaticMarkup(createElement(CaptureSourcePicker, {
      nativeSources: { kind: "ready", systemAudio: true, processAudio: true,
        sources: [{ kind: "display", sourceId: "1", title: "Display" }] },
      initialTab: "display", onBrowser() {}, onNative() {}, onCamera() {}, onPreview: async () => null, onRefresh() {}, onCancel() {},
      soundCarrier: () => "Evening film",
    }));
    expect(html).toContain("Evening film is sharing device audio.");
    expect(html).not.toContain('aria-label="Share device audio"');
    expect(html).toContain(`aria-label="${t("en", "host.sourcePicker.display", { title: "Display" })}"`);
  });

  it("leaves an OBS input to the picker until its share starts, then gives that share the ordinary settings", () => {
    setCopy({ lang: "en" });
    let input = { state: "error", error: "external_video_format_unsupported", started: false };
    const channel = { quality: DEFAULT_QUALITY_SETTINGS, pending: new Set(), appConnected: true,
      browserCapturePreparation: () => undefined, nativeCaptureRequest: () => undefined,
      nativeCaptureSelection: () => undefined, externalInput: () => input, sourceSelectionCommitting: () => false,
    } as unknown as ChannelController;
    const render = () => renderToStaticMarkup(createElement(ChannelShareControl, {
      startAction: idleStart, channel, roomId: "room", target: adding, row: true, disabled: false, onWatch() {} }));
    const settingsButton = /<button[^>]*aria-label="Share settings"/;
    expect(render()).not.toMatch(settingsButton);
    input = { ...input, started: true };
    // Where OBS stands shows on the share's own picture, not on its controls.
    expect(render()).toMatch(settingsButton);
    expect(render()).not.toContain(t("en", "screen.obsFailed"));
  });

  it("counts published shares in the compact sharing controls", () => {
    setCopy({ lang: "en" });
    const html = renderToStaticMarkup(createElement(ChannelShareListDisclosure, {
      rowCount: 3, publishedCount: 2, compact: true, children: null,
    }));
    expect(html).toContain('aria-label="Sharing controls (Shares: 2)"');
    expect(html).not.toContain("Shares: 3");
    const single = renderToStaticMarkup(createElement(ChannelShareListDisclosure, {
      rowCount: 1, publishedCount: 1, compact: true, children: "Current share",
    }));
    expect(single).toContain('aria-label="Sharing controls (Shares: 1)"');
    expect(single).toContain('popover="auto"');
    expect(single).toContain('class="c3-share-list-trigger"');
  });

  it("keeps App confirmation reachable before opening a folded share list", () => {
    setCopy({ lang: "en" });
    const confirmation = { request: { publicationId: "share", activationURL: "piik://app" }, compact: false };
    const render = (compact: boolean) => renderToStaticMarkup(createElement(ChannelShareListDisclosure, {
      rowCount: 1, publishedCount: 0, compact, confirmation, children: "Share row",
    }));
    const [outside, inside] = render(true).split(' popover="auto"');
    expect(outside).toContain('aria-label="Confirm in App"');
    expect(outside).toContain('>Confirm in App</span>');
    expect(inside).toContain("Share row");
    expect(render(false)).not.toContain("Confirm in App");
  });

  it("names and announces a folded failed start outside the closed share list", () => {
    setCopy({ lang: "en" });
    const failure = t("en", "host.shareStartFailed");
    const message = t("en", "channel.error.captureFailed");
    const idle = renderToStaticMarkup(createElement(ChannelShareListDisclosure, {
      rowCount: 0, publishedCount: 0, compact: true, children: null,
    }));
    expect(idle).toContain('aria-live="polite"');
    const html = renderToStaticMarkup(createElement(ChannelShareListDisclosure, {
      rowCount: 1, publishedCount: 0, failures: [{ id: "camera", code: "capture_failed" }],
      compact: true, children: message,
    }));
    const [outside, inside] = html.split(' popover="auto"');
    expect(inside).toContain(message);
    expect(outside).toContain(`aria-label="${t("en", "host.shareControlsState", { state: t("en", "host.shareStartFailed") })}"`);
    const announcement = outside.match(/aria-live="polite"[^>]*>(?:<[^>]+>)*([^<]+)/)?.[1];
    expect(announcement).toBe(`${failure} ${message}`);
  });

  it("shows a failed start in the share control's wait slot until the next preparation", () => {
    setCopy({ lang: "en" });
    const channel = { quality: DEFAULT_QUALITY_SETTINGS, pending: new Set(), appConnected: false,
      browserCapturePreparation: (): "picker" | undefined => undefined, sourceSelectionCommitting: () => false,
      nativeCaptureRequest: () => undefined, nativeCaptureSelection: () => undefined, externalInput: () => undefined,
    };
    const startAction = { ...idleStart, error: "capture_failed" };
    const render = (failed: boolean) => renderToStaticMarkup(createElement(ChannelShareControl, { target: adding, row: true, failed, startAction, channel: channel as unknown as ChannelController, roomId: "room", disabled: false, onWatch() {} }));
    const failed = render(true);
    expect(failed.split('class="c3-share-wait c3-share-failure"')[1]).toContain(t("en", "channel.error.captureFailed"));
    expect(failed).toContain(`aria-label="${t("en", "notice.dismiss")}"`);
    channel.browserCapturePreparation = () => "picker";
    const preparing = render(false);
    expect(preparing).not.toContain(t("en", "host.capture.chooseInSystem"));
    expect(preparing).not.toContain(t("en", "channel.error.captureFailed"));
  });

});

it("keeps source enumeration failures distinct from access denial and App recovery", () => {
  setCopy({ lang: "en" });
  const render = (nativeSources: Parameters<typeof CaptureSourcePicker>[0]["nativeSources"]) =>
    renderToStaticMarkup(createElement(CaptureSourcePicker, {
      nativeSources, initialTab: "window", browserSupported: true,
      onBrowser: vi.fn(), onNative: vi.fn(), onCamera: vi.fn(), onPreview: async () => null,
      onRefresh: vi.fn(), onCancel: vi.fn(),
    }));
  expect(render({ kind: "failed", error: "portal_failed" })).toContain(t("en", "host.sourcePicker.failed"));
  expect(render({ kind: "failed", error: "permission_denied" })).toContain(t("en", "channel.error.deviceAccessDenied"));
  expect(render({ kind: "failed", error: "permission_denied" })).toContain("#app-windows-or-screens-are-missing");
  const outdated = render({ kind: "failed", error: "app-update" });
  expect(outdated).toContain(t("en", "client.connect.appUpdateRequired"));
  expect(outdated).toContain("#app-and-page-versions-are-incompatible");
  const failed = render({ kind: "failed", error: "capture_targets_failed" });
  expect(failed).toContain(t("en", "host.sourcePicker.failed"));
  expect(failed).toContain("#app-windows-or-screens-are-missing");
  expect(failed).toMatch(new RegExp(`aria-label="${t("en", "host.sourcePicker.refresh")}"(?![^>]*disabled)`));
  const unavailable = render({ kind: "unavailable" });

  expect(unavailable).not.toContain(t("en", "host.sourcePicker.failed"));
});
