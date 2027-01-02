import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PageNotFound, StartupFailure } from "../src/client/components/living/StartupFailure";
import { launcherReturn } from "../src/client/native/activation";
import { startupCopy } from "../src/client/locales/startup";
import { mountApp, startupErrorDetail } from "../src/client/mount";
import { diagnosisGuide } from "../src/client/ui/diagnosis";
import { setCopy } from "../src/client/ui/copy";
import { LONG_WAIT_MS } from "../src/client/ui/long-wait";

describe("startup failure fallback and diagnostics", () => {
  afterEach(() => vi.unstubAllGlobals());

  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const fallback = html.split('id="entry-failure"')[1]!.match(/<script>([\s\S]*?)<\/script>/)![1]!;

  it("fetches one optional game for a slow entry without coupling recovery to that download", () => {
    const node = entryPart(), appendChild = vi.fn();
    const panel = { querySelector: () => node };
    const window: Partial<Window> & { HTMLElement: object } = { HTMLElement: { prototype: { showPopover() {} } } };
    runInNewContext(fallback, { window, navigator: { language: "en" }, location: { hostname: "channel.example" },
      document: { getElementById: () => panel, addEventListener: vi.fn(), createElement: () => ({}), head: { appendChild } },
      performance: { now: () => LONG_WAIT_MS + 1 }, setTimeout: vi.fn() });
    window.__piikShowEntryFailure?.("slow");
    expect(appendChild).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: "module", fetchPriority: "low", referrerPolicy: "no-referrer",
    }));
    window.__piikShowEntryFailure?.();
    expect(node.role).toBe("alert");
  });

  function entryPart() {
    return {
      hidden: true, style: {} as { display?: string }, role: "", textContent: "", href: "", onclick: undefined as undefined | (() => void),
      setAttribute(key: string, value: string) {
        expect(key).toBe("role");
        this.role = value;
      },
    };
  }

  it("offers help without JavaScript and skips the brief wait if the HTML itself arrives late", () => {
    expect(html).toMatch(/<noscript>[\s\S]*JavaScript[\s\S]*<\/noscript>/);
    const message = entryPart(), controls = entryPart(), setTimeout = vi.fn();
    const window: Partial<Window> = {};
    const reload = vi.fn();
    const panel = { querySelector: (key: string) => key === "p" ? message : controls };
    runInNewContext(fallback, { window, navigator: { language: "en" }, location: { hostname: "channel.example", reload },
      document: { getElementById: () => panel, addEventListener: vi.fn() },
      performance: { now: () => LONG_WAIT_MS + 1 }, setTimeout });
    expect(message.textContent).toBe(startupCopy.en["common.waitingLong"]);
    expect(controls.style.display).toBe("");
    expect(setTimeout).not.toHaveBeenCalled();
    // A streamed page can show this button before the external loader starts.
    window.__piikRetryEntry = vi.fn();
    controls.onclick!();
    expect(window.__piikRetryEntry).toHaveBeenCalledOnce();
    expect(reload).not.toHaveBeenCalled();
    delete window.__piikRetryEntry;
    controls.onclick!();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("says that a slow entry is loading, then offers a reload, until the entry renders or fails", () => {
    for (const [lang, copy] of Object.entries(startupCopy)) {
      const parts = new Map<string, ReturnType<typeof entryPart>>();
      const part = (key: string) => parts.get(key) ?? parts.set(key, entryPart()).get(key)!;
      const timers: { show(): void; at: number }[] = [];
      let ready = () => {}, panel: object | null = { querySelector: part };
      const window = { __piikShowEntryFailure: (_wait?: string) => {} };
      runInNewContext(fallback, { window, navigator: { language: lang }, location: { hostname: "channel.example", pathname: "/" },
        document: { getElementById: () => panel, addEventListener: (_event: string, run: () => void) => { ready = run; } },
        performance: { now: () => 400 },
        setTimeout: (run: (wait: string) => void, delay: number, wait: string) => { timers.push({ show: () => run(wait), at: 400 + delay }); } });
      expect(timers.map(timer => timer.at)).toEqual([1000, LONG_WAIT_MS]);
      const shown = () => [part("p").textContent, part("p").role, part("div").style.display];
      timers[0]!.show();
      expect(shown()).toEqual([copy["common.loading"], "status", "none"]);
      timers[1]!.show();
      expect(shown()).toEqual([copy["common.waitingLong"], "status", ""]);
      ready();
      expect(shown()).toEqual([copy["startup.failed"], "alert", ""]);
      timers[1]!.show();
      expect(shown()[0]).toBe(copy["startup.failed"]);
      panel = null;
      expect(() => window.__piikShowEntryFailure("slow")).not.toThrow();
    }
  });

  it("routes a throwing WebView 114 popover to the update page and lets a working WebView enter", async () => {
    vi.resetModules();
    const mount = vi.fn<typeof mountApp>();
    const AppLauncherPage = () => null;
    vi.doMock("../src/client/mount", () => ({ mountApp: mount }));
    vi.doMock("../src/client/pages/AppLauncherPage", () => ({ AppLauncherPage }));
    const location = new URL("http://127.0.0.1/app");
    const win = Object.assign(new EventTarget(), { location, piikAndroidPickerHandoff: {} });
    vi.stubGlobal("window", Object.assign(win, { top: win }));
    vi.stubGlobal("location", location);
    vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "" }));
    const hidePopover = vi.fn().mockImplementationOnce(() => { throw new DOMException("Not showing", "InvalidStateError"); });
    class Probe {
      showPopover() {}
      hidePopover() { hidePopover(); }
    }
    vi.stubGlobal("HTMLElement", Probe);
    vi.stubGlobal("document", Object.assign(new EventTarget(), {
      documentElement: { dataset: { theme: "light" } },
      querySelector: () => null, querySelectorAll: () => [],
      createElement: () => new Probe(),
    }));
    try {
      await import("../src/client/main");
      const [loadPage] = mount.mock.calls[0]!;
      expect(loadPage()).toBe("updateAndroidWebView");
      await expect(loadPage()).resolves.toBe(AppLauncherPage);
      expect(hidePopover).toHaveBeenCalledTimes(2);
    } finally {
      vi.doUnmock("../src/client/pages/AppLauncherPage");
      vi.doUnmock("../src/client/mount");
      vi.resetModules();
    }
  });

  it("keeps the module-free entry's actions aligned with the launcher and channel across languages", () => {
    const postMessage = vi.fn(), assign = vi.fn();
    const windows = { piikNativeWindow: "integrated", piikReturnToLauncher: true, ipc: { postMessage } };
    const android = { piikAndroidPickerHandoff: {}, piikAndroidLauncher: {} };
    const show = (language: string, host: object, hostname: string, framed = false) => {
      const controls = new Map<string, ReturnType<typeof entryPart>>();
      const select = (key: string) => {
        if (!controls.has(key)) controls.set(key, entryPart());
        return controls.get(key)!;
      };
      const window = { ...host, get top(): object { return framed ? {} : this; } };
      const document = { getElementById: () => ({ querySelector: select }),
        addEventListener: (_event: string, ready: () => void) => ready() };
      runInNewContext(fallback, { window, document, navigator: { language }, location: { hostname, pathname: "/app", assign },
        setTimeout: () => {}, performance });
      return { title: select("p"), retry: select("button"), home: select("#entry-home"), browser: select("#entry-browser"), guide: select("#entry-guide") };
    };
    for (const [lang, copy] of Object.entries(startupCopy)) {
      for (const host of [windows, android]) {
        const local = show(lang, host, "127.0.0.1");
        expect(local.title.textContent).toBe(copy["startup.failed"]);
        expect(local.retry.textContent).toBe(copy["common.refresh"]);
        expect(local.guide).toMatchObject({ href: diagnosisGuide("appStartup", lang), textContent: copy["help.troubleshooting"] });
        expect(local.home.hidden).toBe(true);
        expect(local.browser).toMatchObject({ hidden: false, href: "piik://open-browser", textContent: copy["startup.openInBrowser"] });
        const channel = show(lang, host, "channel.example");
        expect(channel.guide).toMatchObject({ href: diagnosisGuide("site", lang), textContent: copy["help.troubleshooting"] });
        expect(channel.browser.hidden).toBe(true);
        expect(channel.home).toMatchObject({ hidden: false, textContent: copy["client.bookmarks.returnLauncher"] });
        channel.home.onclick!();
        const opening = show(lang, { ...host, piikOpenInBrowser: true }, "channel.example");
        expect(opening.browser).toMatchObject({ hidden: false, href: "piik://open-browser" });
        expect(opening.home.hidden).toBe(false);
      }
    }
    expect(postMessage).toHaveBeenCalledWith(JSON.stringify({ kind: "launcher" }));
    expect(assign).toHaveBeenCalledWith("piik://launcher");
    for (const hostname of ["127.0.0.1", "channel.example"]) {
      for (const page of [show("en", {}, hostname), show("en", windows, hostname, true)]) {
        expect(page.home.hidden && page.browser.hidden).toBe(true);
      }
    }
  });

  it("keeps the HTML reload action and does not start the page without the entry styles", async () => {
    const remove = vi.fn(), loadPage = vi.fn();
    const root = {};
    vi.stubGlobal("document", { getElementById: (id: string) => id === "root" ? root : { remove } });
    vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "" }));
    vi.stubGlobal("window", new EventTarget());
    await mountApp(loadPage);
    expect(loadPage).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("renders StartupFailure offline when the active locale chunk cannot be loaded", async () => {
    vi.resetModules();
    vi.doMock("../src/client/locales/preload-all", () => ({ preloadedLocales: undefined }));
    vi.doMock("../src/client/locales/loader", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../src/client/locales/loader")>()),
      ensureLocale: () => Promise.reject(new TypeError("Failed to fetch dynamically imported module: zh.js")),
    }));
    const rendered: unknown[] = [];
    const remove = vi.fn();
    vi.doMock("react-dom/client", () => ({ createRoot: () => ({ render: (node: unknown) => rendered.push(node) }) }));
    vi.stubGlobal("navigator", { language: "zh-CN" });
    vi.stubGlobal("document", {
      documentElement: { lang: "zh-CN" },
      getElementById: (id: string) => id === "root" ? {} : { remove },
    });
    vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "ready" }));
    const location = { hostname: "demo.piik.tv", pathname: "/r/abc" };
    vi.stubGlobal("location", location);
    vi.stubGlobal("window", Object.assign(new EventTarget(), { location, top: {} }));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const [{ renderToStaticMarkup }, { mountApp: mountFresh }] = await Promise.all([
        import("react-dom/server"),
        import("../src/client/mount"),
      ]);
      await mountFresh(async () => () => null);
      expect(remove).toHaveBeenCalledTimes(1);
      const html = renderToStaticMarkup(rendered.at(-1) as never);
      expect(html).toContain("页面加载失败");
      expect(html).toContain("刷新页面");
      expect(html).toContain("问题排查");
      expect(html).toContain('href="https://piik.tv/docs/zh/troubleshooting.html"');
      expect(html).toContain("Failed to fetch dynamically imported module");
    } finally {
      errSpy.mockRestore();
      vi.doUnmock("../src/client/locales/preload-all");
      vi.doUnmock("../src/client/locales/loader");
      vi.doUnmock("react-dom/client");
    }
  });

  it("renders PageNotFound immediately without being blocked by the full locale chunk", async () => {
    vi.resetModules();
    vi.doMock("../src/client/locales/preload-all", () => ({ preloadedLocales: undefined }));
    const ensureLocale = vi.fn(() => new Promise<void>(() => {}));
    vi.doMock("../src/client/locales/loader", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../src/client/locales/loader")>()),
      ensureLocale,
    }));
    const rendered: unknown[] = [];
    const remove = vi.fn();
    vi.doMock("react-dom/client", () => ({ createRoot: () => ({ render: (node: unknown) => rendered.push(node) }) }));
    vi.stubGlobal("navigator", { language: "ja-JP" });
    vi.stubGlobal("document", {
      documentElement: { lang: "ja" },
      getElementById: (id: string) => id === "root" ? {} : { remove },
    });
    vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "ready" }));
    const location = { hostname: "demo.piik.tv", pathname: "/missing" };
    vi.stubGlobal("location", location);
    vi.stubGlobal("window", Object.assign(new EventTarget(), { location, top: {} }));
    try {
      const [{ renderToStaticMarkup }, { PageNotFound }, { mountApp: mountFresh }] = await Promise.all([
        import("react-dom/server"),
        import("../src/client/components/living/StartupFailure"),
        import("../src/client/mount"),
      ]);
      // Synchronous PageNotFound does not even start a locale fetch.
      await mountFresh(() => PageNotFound);
      expect(ensureLocale).not.toHaveBeenCalled();
      const html = renderToStaticMarkup(rendered.at(-1) as never);
      expect(html).toContain("リンクを利用できません");
      expect(html).toContain("チャンネルを開く");
    } finally {
      vi.doUnmock("../src/client/locales/preload-all");
      vi.doUnmock("../src/client/locales/loader");
      vi.doUnmock("react-dom/client");
    }
  });

  it("handles a fast locale failure while the page module is still loading without unhandledrejection", async () => {
    vi.resetModules();
    vi.doMock("../src/client/locales/preload-all", () => ({ preloadedLocales: undefined }));
    vi.doMock("../src/client/locales/loader", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../src/client/locales/loader")>()),
      ensureLocale: () => Promise.reject(new TypeError("locale chunk offline")),
    }));
    const rendered: unknown[] = [];
    vi.doMock("react-dom/client", () => ({ createRoot: () => ({ render: (node: unknown) => rendered.push(node) }) }));
    vi.stubGlobal("navigator", { language: "zh-CN" });
    vi.stubGlobal("document", {
      documentElement: { lang: "zh-CN" },
      getElementById: (id: string) => id === "root" ? {} : { remove: vi.fn() },
    });
    vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "ready" }));
    const location = { hostname: "demo.piik.tv", pathname: "/r/abc" };
    vi.stubGlobal("location", location);
    vi.stubGlobal("window", Object.assign(new EventTarget(), { location, top: {} }));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const [{ renderToStaticMarkup }, { mountApp: mountFresh }] = await Promise.all([
        import("react-dom/server"),
        import("../src/client/mount"),
      ]);
      await mountFresh(async () => {
        await new Promise(resolve => setTimeout(resolve, 25));
        return () => null;
      });
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
      const html = renderToStaticMarkup(rendered.at(-1) as never);
      expect(html).toContain("页面加载失败");
      expect(html).toContain("locale chunk offline");
    } finally {
      process.off("unhandledRejection", onUnhandled);
      errSpy.mockRestore();
      vi.doUnmock("../src/client/locales/preload-all");
      vi.doUnmock("../src/client/locales/loader");
      vi.doUnmock("react-dom/client");
    }
  });

  it("summarizes startup errors without leaking query or hash parameters", () => {
    const error = new TypeError("Failed to fetch dynamically imported module: https://127.0.0.1:8788/assets/AppLauncherPage.js?token=secret#invite=abc");
    expect(startupErrorDetail(error)).toBe("TypeError: Failed to fetch dynamically imported module: https://127.0.0.1:8788/assets/AppLauncherPage.js?…");
    expect(startupErrorDetail("  plain   failure  ")).toBe("plain failure");
    expect(startupErrorDetail(null)).toBeUndefined();
  });

  it("offers Open in browser and technical details on loopback /app in Windows App", () => {
    setCopy({ lang: "en" });
    const location = { hostname: "127.0.0.1", pathname: "/app" };
    const win = { piikNativeWindow: "integrated", piikReturnToLauncher: true, ipc: { postMessage: vi.fn() }, location, get top() { return this; } };
    vi.stubGlobal("window", win);
    vi.stubGlobal("location", location);
    const html = renderToStaticMarkup(createElement(StartupFailure, { detail: "TypeError: chunk failed" }));
    expect(html).toContain('href="piik://open-browser"');
    expect(html).toContain("Open in browser");
    expect(html).not.toContain("Return to launcher");
    expect(html).toContain("Reload");
    expect(html).toContain("Technical details");
    expect(html).toContain("TypeError: chunk failed");
  });

  it("offers Return to launcher instead of piik://open-browser on external channel failure in Windows App", () => {
    setCopy({ lang: "zh" });
    const postMessage = vi.fn();
    const location = { hostname: "demo.piik.tv", pathname: "/r/abc" };
    const win = {
      piikNativeWindow: "integrated",
      piikReturnToLauncher: true,
      ipc: { postMessage },
      location,
      get top() { return this; },
    };
    vi.stubGlobal("window", win);
    vi.stubGlobal("location", location);

    const failureHtml = renderToStaticMarkup(createElement(StartupFailure, { detail: "TypeError: chunk failed" }));
    expect(failureHtml).not.toContain('href="piik://open-browser"');
    expect(failureHtml).toContain("刷新页面");
    expect(failureHtml).toContain("返回启动页");

    const requirementHtml = renderToStaticMarkup(createElement(StartupFailure, { requirement: "updateWindowsWebView" }));
    expect(requirementHtml).not.toContain('href="piik://open-browser"');
    expect(requirementHtml).toContain("返回启动页");

    const missingHtml = renderToStaticMarkup(createElement(PageNotFound));
    expect(missingHtml).not.toContain('href="piik://open-browser"');
    expect(missingHtml).toContain("打开频道");
    expect(missingHtml).toContain("返回启动页");

    // An App that says it can open any page there offers it beside the way home.
    Object.assign(win, { piikOpenInBrowser: true });
    const openingHtml = renderToStaticMarkup(createElement(StartupFailure, { detail: "TypeError: chunk failed" }));
    expect(openingHtml).toContain('href="piik://open-browser"');
    expect(openingHtml).toContain("返回启动页");

    const action = launcherReturn();
    expect(action).toBeTypeOf("function");
    action?.();
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(JSON.parse(postMessage.mock.calls[0][0])).toEqual({ kind: "launcher" });
  });

  it("only opens the system browser from the Android launcher and can return there from a failed channel", () => {
    setCopy({ lang: "zh" });
    const location = { hostname: "127.0.0.1", pathname: "/app/", assign: vi.fn() };
    const shell = { piikAndroidPickerHandoff: {}, piikAndroidLauncher: {}, location, get top() { return this; } };
    vi.stubGlobal("window", shell);
    vi.stubGlobal("location", location);
    const html = renderToStaticMarkup(createElement(StartupFailure, { detail: "ReferenceError: x is not defined" }));
    expect(html).toContain('href="piik://open-browser"');
    expect(html).toContain("在浏览器中打开");
    expect(html).toContain("技术详情");

    location.hostname = "channel.example";
    const channel = renderToStaticMarkup(createElement(StartupFailure, { requirement: "updateAndroidWebView" }));
    expect(channel).not.toContain("piik://open-browser");
    expect(channel).toContain("返回启动页");
    launcherReturn()?.();
    expect(location.assign).toHaveBeenCalledWith("piik://launcher");
  });

  it("does not show piik://open-browser or Return to launcher in an ordinary external browser tab", () => {
    setCopy({ lang: "en" });
    const location = { hostname: "demo.piik.tv", pathname: "/r/abc" };
    vi.stubGlobal("window", { top: {}, location });
    vi.stubGlobal("location", location);
    const html = renderToStaticMarkup(createElement(StartupFailure, { detail: "SyntaxError: unexpected token" }));
    expect(html).not.toContain('href="piik://open-browser"');
    expect(html).not.toContain("Return to launcher");
    expect(html).toContain("Reload");
    expect(html).toContain("SyntaxError: unexpected token");
  });
});
