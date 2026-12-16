import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StartupFailure } from "../src/client/components/living/StartupFailure";
import { startupErrorDetail } from "../src/client/mount";
import { setCopy } from "../src/client/ui/copy";

describe("startup failure fallback and diagnostics", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("summarizes startup errors without leaking query or hash parameters", () => {
    const error = new TypeError("Failed to fetch dynamically imported module: https://127.0.0.1:8788/assets/AppLauncherPage.js?token=secret#invite=abc");
    expect(startupErrorDetail(error)).toBe("TypeError: Failed to fetch dynamically imported module: https://127.0.0.1:8788/assets/AppLauncherPage.js?…");
    expect(startupErrorDetail("  plain   failure  ")).toBe("plain failure");
    expect(startupErrorDetail(null)).toBeUndefined();
  });

  it("offers Open in browser and technical details on loopback /app in Windows App", () => {
    setCopy({ lang: "en" });
    const location = { hostname: "127.0.0.1", pathname: "/app" };
    vi.stubGlobal("window", { piikNativeWindow: "integrated", top: {}, location });
    vi.stubGlobal("location", location);
    const html = renderToStaticMarkup(createElement(StartupFailure, { detail: "TypeError: chunk failed" }));
    expect(html).toContain('href="piik://open-browser"');
    expect(html).toContain("Open in browser");
    expect(html).toContain("Refresh");
    expect(html).toContain("Technical details");
    expect(html).toContain("TypeError: chunk failed");
  });

  it("offers Open in browser on runtime failure inside Android WebView", () => {
    setCopy({ lang: "zh" });
    const location = { hostname: "demo.piik.tv", pathname: "/r/abc" };
    const shell = { piikAndroidPickerHandoff: {}, location, get top() { return this; } };
    vi.stubGlobal("window", shell);
    vi.stubGlobal("location", location);
    const html = renderToStaticMarkup(createElement(StartupFailure, { detail: "ReferenceError: x is not defined" }));
    expect(html).toContain('href="piik://open-browser"');
    expect(html).toContain("在浏览器中打开");
    expect(html).toContain("技术详情");
  });

  it("does not show piik://open-browser in an ordinary external browser tab", () => {
    setCopy({ lang: "en" });
    const location = { hostname: "demo.piik.tv", pathname: "/r/abc" };
    vi.stubGlobal("window", { top: {}, location });
    vi.stubGlobal("location", location);
    const html = renderToStaticMarkup(createElement(StartupFailure, { detail: "SyntaxError: unexpected token" }));
    expect(html).not.toContain('href="piik://open-browser"');
    expect(html).toContain("Refresh");
    expect(html).toContain("SyntaxError: unexpected token");
  });
});
