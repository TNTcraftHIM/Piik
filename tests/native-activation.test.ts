import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { activateNativePicker, androidAppIntent } from "../src/client/native/activation";

describe("Android App foreground actions", () => {
  afterEach(() => vi.unstubAllGlobals());
  const applicationId = /^\s*applicationId\s+['"]([^'"]+)['"]/m.exec(
    readFileSync(new URL("../mobile/android/app/build.gradle", import.meta.url), "utf8"),
  )?.[1];
  if (!applicationId) throw new Error("Android applicationId is missing");
  const android = "Mozilla/5.0 (Linux; Android 16) Chrome/150 Mobile";
  const media = "intent://media#Intent;scheme=piik;package=tv.piik.android.test;end";
  it.each([true, false, undefined])("hands off only while the original gesture is active: %s", isActive => {
    const assign = vi.fn();
    vi.stubGlobal("navigator", { userAgent: android, userActivation: isActive === undefined ? undefined : { isActive } });
    vi.stubGlobal("window", { location: { assign } });
    activateNativePicker(undefined);
    expect(assign).not.toHaveBeenCalled();
    activateNativePicker(media);
    expect(assign).toHaveBeenCalledTimes(isActive ? 1 : 0);
    if (isActive) {
      expect(assign).toHaveBeenCalledWith(media);
      assign.mockImplementation(() => { throw new DOMException("Blocked", "SecurityError"); });
      expect(() => activateNativePicker(media)).not.toThrow();
    }
  });
  it("allows only fixed Piik actions in its explicit Android package", () => {
    expect(androidAppIntent("piik://app", android)).toBe(`intent://app#Intent;scheme=piik;package=${applicationId};end`);
    for (const action of [undefined, null, "https://piik.tv", "piik://media", "piik://media?approve=true", "piik://media#token=secret",
      "piik://user@media", "piik://media/start", "intent://media#Intent;package=other;end"]) {
      expect(androidAppIntent(action, android)).toBeNull();
    }
    expect(androidAppIntent("piik://app", "Mozilla/5.0 (Windows NT 10.0)")).toBeNull();
    expect(androidAppIntent("piik://app", "Mozilla/5.0 (iPhone)")).toBeNull();
  });

  it("allows a pending picker after the gesture expires in Piik's Android WebView", () => {
    const assign = vi.fn();
    const shell = { location: { assign }, piikAndroidPickerHandoff: {}, get top() { return this; } };
    const pending = media.replace("media#", "media/aa357fc2-8c4e-445a-9310-08adbd256c43#");
    vi.stubGlobal("navigator", { userAgent: android, userActivation: { isActive: false } });
    vi.stubGlobal("window", shell);
    activateNativePicker("piik://app");
    activateNativePicker(media);
    expect(assign).not.toHaveBeenCalled();
    activateNativePicker(pending);
    expect(assign).toHaveBeenCalledExactlyOnceWith(pending);
    vi.stubGlobal("window", { ...shell, top: shell });
    activateNativePicker(pending);
    expect(assign).toHaveBeenCalledTimes(1);
  });

  it("uses the connected App's media action in Android desktop mode", () => {
    const desktop = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/150.0.0.0 Safari/537.36";
    const assign = vi.fn();
    vi.stubGlobal("navigator", { userAgent: desktop, userActivation: { isActive: true } });
    vi.stubGlobal("window", { location: { assign } });
    activateNativePicker(media);
    expect(assign).toHaveBeenCalledWith(media);
    expect(androidAppIntent("piik://app", desktop)).toBeNull();
    expect(androidAppIntent(media.replace(";end", ";S.extra=value;end"))).toBeNull();
  });
});
