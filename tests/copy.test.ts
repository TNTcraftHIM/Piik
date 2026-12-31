import { afterEach, describe, expect, it, vi } from "vitest";
import { initialLanguage, rememberLanguage } from "../site/assets/language.js";
import { locales, primaryLanguages, resolveLang } from "../src/client/locales";
import { startupCopy } from "../src/client/locales/startup";

import {
  isCopyKey,
  setCopy,
  t,
  tParts,
  type CopyKey,
} from "../src/client/ui/copy.ts";

describe("copy catalog", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    setCopy({ lang: "zh" });
  });

  it.each([
    ["zh-CN", "zh"],
    ["zh-TW", "zh-Hant"],
    ["zh-HK", "zh-Hant"],
    ["zh-SG", "zh"],
    ["zh-Hans", "zh"],
    ["zh-Hant", "zh-Hant"],
    ["zh-Hant-HK", "zh-Hant"],
    ["en-US", "en"],
    ["ja-JP", "ja"],
    [undefined, "en"],
  ])("uses the primary system language on first use: %s", async (language, expected) => {
    vi.resetModules();
    vi.stubGlobal("navigator", { language });
    const [{ useCopy }, { createElement }, { renderToStaticMarkup }] = await Promise.all([
      import("../src/client/ui/copy.ts"),
      import("react"),
      import("react-dom/server"),
    ]);
    function Selection() {
      const { lang } = useCopy();
      return lang;
    }
    expect(renderToStaticMarkup(createElement(Selection))).toBe(expected);
  });

  it.each([
    ["zh", "zh"],
    ["en", "en"],
    ["zh-Hant", "zh-Hant"],
    ["ko", "ko"],
  ])("keeps an explicit %s choice over the system default", async (lang, expected) => {
    vi.resetModules();
    vi.stubGlobal("navigator", { language: "ja-JP" });
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => key === "piik:ui-lang" ? lang : null,
      },
      addEventListener: () => {},
    });
    const [{ useCopy }, { createElement }, { renderToStaticMarkup }] = await Promise.all([
      import("../src/client/ui/copy.ts"),
      import("react"),
      import("react-dom/server"),
    ]);
    function Selection() {
      const { lang } = useCopy();
      return lang;
    }
    expect(renderToStaticMarkup(createElement(Selection))).toBe(expected);
  });

  it("distinguishes automatic video codecs from manual choices in every language", () => {
    for (const { copy } of Object.values(locales)) {
      expect(copy["host.advanced.codec.autoHint"].match(/H\.264|VP8|AV1|HEVC/g)).toEqual(["H.264", "VP8", "AV1", "HEVC"]);
    }
  });

  it("renders zh and en for every key", () => {
    const zh = t("zh", "room.entry.haveInvite");
    expect(zh).toBe("加入房间");
    expect(t("en", "room.entry.haveInvite")).toBe("Join a room");
    expect(t("zh", "host.paused")).toBe("已暂停");
    expect(t("en", "host.paused")).toBe("Paused");
    expect(isCopyKey("channel.siteEntry.reconnect")).toBe(true);
    expect(isCopyKey("Reconnect media")).toBe(false);
  });

  it("interpolates variables", () => {
    expect(t("zh", "channel.user.avatar", { name: "阿舟" })).toBe("阿舟 的头像");
    expect(t("zh", "screen.stage.connecting", { name: "$&" })).toBe("正在连接 $&");
  });

  it("splits templates into literal text and placeholder parts matching t()", () => {
    const zhVars = { name: "Bo", room: "周五小聚", share: "游戏窗口" };
    const zhParts = tParts("zh", "remote.requestTitleRoomShare", zhVars);
    expect(zhParts).toEqual([
      { kind: "var", name: "name", value: "Bo" },
      { kind: "text", text: " 请求控制“" },
      { kind: "var", name: "room", value: "周五小聚" },
      { kind: "text", text: "”中的“" },
      { kind: "var", name: "share", value: "游戏窗口" },
      { kind: "text", text: "”" },
    ]);
    expect(zhParts.map(part => part.kind === "var" ? part.value : part.text).join(""))
      .toBe(t("zh", "remote.requestTitleRoomShare", zhVars));

    const enParts = tParts("en", "remote.requestTitleRoomShare", { name: "Bo", room: "Friday", share: "Game" });
    expect(enParts.map(part => part.kind === "var" ? part.value : part.text).join(""))
      .toBe(t("en", "remote.requestTitleRoomShare", { name: "Bo", room: "Friday", share: "Game" }));

    // Unprovided placeholders stay as literal text so callers keep exact output.
    const partial = tParts("zh", "remote.requestTitleRoomShare", { name: "Bo" });
    expect(partial.map(part => part.kind === "var" ? part.value : part.text).join(""))
      .toBe(t("zh", "remote.requestTitleRoomShare", { name: "Bo" }));
  });

  it.each(["zh-Hant", "ja", "ko"] as const)("uses English for a missing %s message", lang => {
    const key = "common.copied";
    const translated = locales[lang].copy[key];
    try {
      Reflect.deleteProperty(locales[lang].copy, key);
      expect(t(lang, key)).toBe(locales.en.copy[key]);
    } finally {
      locales[lang].copy[key] = translated;
    }
  });

  it("keeps primary catalogs complete and supplied translations valid", () => {
    const keys = Object.keys(locales.zh.copy) as CopyKey[];
    const placeholders = (value: string) => (value.match(/\{\w+\}/g) ?? []).sort();
    for (const lang of primaryLanguages) {
      expect(Object.keys(locales[lang].copy).sort(), lang).toEqual([...keys].sort());
    }
    for (const [lang, locale] of Object.entries(locales)) {
      for (const [key, value] of Object.entries(startupCopy[lang as keyof typeof startupCopy])) {
        expect(locale.copy[key as CopyKey], `${lang}: startupCopy drift for ${key}`).toBe(value);
      }
      for (const [key, value] of Object.entries(locale.copy)) {
        expect(isCopyKey(key), `${lang}: obsolete ${key}`).toBe(true);
        expect(value.trim(), `${lang}: ${key}`).not.toBe("");
        expect(placeholders(value), `${lang}: ${key}`)
          .toEqual(placeholders(locales.zh.copy[key as CopyKey]));
      }
      for (const pool of [locale.playful.welcome.map(entry => entry.text), locale.playful.waiting, locale.playful.chat]) {
        expect(pool.every(text => text.trim().length > 0), lang).toBe(true);
        expect(new Set(pool).size, lang).toBe(pool.length);
      }
    }
  });

  it("resolves scripts before regions and rejects invalid tags", () => {
    expect(resolveLang("zh-Hans-TW")).toBe("zh");
    expect(resolveLang("zh-Hant-CN")).toBe("zh-Hant");
    expect(resolveLang("ko-KR")).toBe("ko");
    expect(resolveLang("not_a_tag")).toBe("en");
    expect(resolveLang("fr-CA")).toBe("en");
  });

  it("synchronizes another tab's language without writing it back", async () => {
    vi.resetModules();
    let saved = "en";
    let onStorage: (event: { key: string }) => void = () => {};
    const setItem = vi.fn();
    vi.stubGlobal("document", { documentElement: { lang: "en" } });
    vi.stubGlobal("window", {
      localStorage: { getItem: () => saved, setItem },
      addEventListener: (_name: string, listener: typeof onStorage) => { onStorage = listener; },
    });
    const copy = await import("../src/client/ui/copy");
    saved = "zh-Hant";
    onStorage({ key: "piik:ui-lang" });
    expect(copy.say("common.copied")).toBe(copy.t("zh-Hant", "common.copied"));
    expect(document.documentElement.lang).toBe("zh-Hant");
    expect(setItem).not.toHaveBeenCalled();
  });

  it("follows the App window without copying its language as a preference", async () => {
    vi.resetModules();
    const setItem = vi.fn();
    vi.stubGlobal("window", {
      localStorage: { getItem: () => "ja", setItem },
      addEventListener: () => {},
    });
    const copy = await import("../src/client/ui/copy");
    expect(copy.say("common.copied")).toBe(copy.t("ja", "common.copied"));
    copy.applyWindowCopy("en");
    expect(copy.say("common.copied")).toBe(copy.t("en", "common.copied"));
    expect(copy.hasCopyPreference()).toBe(false);
    expect(setItem).not.toHaveBeenCalled();
    copy.setCopy({ lang: "zh" });
    copy.applyWindowCopy("en");
    expect(copy.say("common.copied")).toBe(copy.t("zh", "common.copied"));
    expect(copy.hasCopyPreference()).toBe(true);
    expect(setItem).toHaveBeenCalledExactlyOnceWith("piik:ui-lang", "zh");
  });

  it.each(["zh-Hant", "ja", "ko"] as const)("persists and hands off %s", async (lang) => {
    vi.resetModules();
    const stored = new Map<string, string>([["piik:ui-lang", lang]]);
    const registry = await import("../src/client/locales");
    vi.stubGlobal("navigator", { language: "en-US" });
    vi.stubGlobal("document", { documentElement: { lang: "en" } });
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => stored.set(key, value),
      },
      addEventListener: () => {},
      location: new URL("https://site.example/"),
      history: { state: null, replaceState: vi.fn() },
    });
    const copy = await import("../src/client/ui/copy");
    const { clientLaunchURL, takeClientLaunchBootstrap } = await import("../src/client/lib/app-launch");
    expect(copy.say("common.copied")).toBe(copy.t(lang, "common.copied"));
    expect(document.documentElement.lang).toBe(registry.locales[lang].tag);
    const presentation = { lang, theme: null };
    window.location.hash = new URL(clientLaunchURL("https://site.example/#piik-app=1", presentation)).hash;
    expect(takeClientLaunchBootstrap()).toEqual({ ...presentation, explicit: [] });
    expect(registry.chineseOrEnglish(lang)).toBe(lang === "zh-Hant" ? "zh" : "en");
    const keysBeforeSelection = [...stored.keys()];
    copy.setCopy({ lang });
    expect(stored.get("piik:ui-lang")).toBe(lang);
    expect([...stored.keys()]).toEqual(keysBeforeSelection);
  });

  it("keeps the document language aligned with the selected catalog", () => {
    const documentElement = { lang: "zh-CN" };
    vi.stubGlobal("document", { documentElement });

    setCopy({ lang: "en" });
    expect(documentElement.lang).toBe("en");
    setCopy({ lang: "zh" });
    expect(documentElement.lang).toBe("zh-CN");
  });

  it("keeps useCopy translator and setter referentially stable across re-renders", async () => {
    const [{ mountReactDOM }, { act, createElement }, { useCopy }] = await Promise.all([
      import("./fixtures/react-dom"),
      import("react"),
      import("../src/client/ui/copy.ts"),
    ]);
    setCopy({ lang: "en" });
    const { root } = mountReactDOM();
    const seen: ReturnType<typeof useCopy>[] = [];
    function Probe({ tick }: { tick: number }) {
      seen.push(useCopy());
      return createElement("span", null, tick);
    }
    try {
      await act(() => root.render(createElement(Probe, { tick: 1 })));
      await act(() => root.render(createElement(Probe, { tick: 2 })));
      expect(seen).toHaveLength(2);
      expect(seen[1]).toBe(seen[0]);
      expect(seen[1].t).toBe(seen[0].t);
      expect(seen[1].setLang).toBe(seen[0].setLang);

      await act(() => seen[0].setLang("zh"));
      expect(seen.at(-1)!.lang).toBe("zh");
      expect(seen.at(-1)!.t).not.toBe(seen[0].t);
      expect(seen.at(-1)!.setLang).toBe(seen[0].setLang);
    } finally {
      await act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});

describe("website language", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["zh-CN", null, "", "zh-CN"],
    ["zh-TW", null, "", "zh-CN"],
    ["zh-HK", null, "", "zh-CN"],
    ["zh-SG", null, "", "zh-CN"],
    ["zh-Hans", null, "", "zh-CN"],
    ["zh-Hant", null, "", "zh-CN"],
    ["zh-Hant-HK", null, "", "zh-CN"],
    ["en-US", null, "", "en"],
    ["ja-JP", null, "", "en"],
    ["ja-JP", "zh-CN", "", "zh-CN"],
    ["zh-CN", "zh-CN", "?lang=en", "en"],
  ])("resolves system, saved and linked language: %s/%s/%s", (language, saved, search, expected) => {
    vi.stubGlobal("navigator", { language });
    vi.stubGlobal("location", { search });
    vi.stubGlobal("localStorage", { getItem: () => saved });
    expect(initialLanguage()).toBe(expected);
  });

  it("uses the system default when storage is unavailable", () => {
    vi.stubGlobal("navigator", { language: "zh-CN" });
    vi.stubGlobal("location", new URL("https://example.test/?preview=1#download"));
    const replaceState = vi.fn();
    vi.stubGlobal("history", { state: null, replaceState });
    vi.stubGlobal("localStorage", {
      getItem: () => { throw new Error("blocked"); },
      setItem: () => { throw new Error("blocked"); },
    });
    expect(initialLanguage()).toBe("zh-CN");
    expect(() => rememberLanguage("en")).not.toThrow();
    expect(String(replaceState.mock.calls[0]?.[2])).toBe("https://example.test/?preview=1&lang=en#download");
  });
});

describe("on-demand locale chunks", () => {
  afterEach(() => {
    vi.doUnmock("../src/client/locales/preload-all");
    vi.doUnmock("../src/client/locales/zh");
    vi.doUnmock("../src/client/locales/en");
    vi.doUnmock("../src/client/locales/ja");
    vi.doUnmock("../src/client/locales/ko");
    vi.unstubAllGlobals();
  });

  it("renders startup failure and loading copy in every language without loading any locale chunk", async () => {
    vi.resetModules();
    vi.doMock("../src/client/locales/preload-all", () => ({ preloadedLocales: undefined }));
    const [{ createElement }, { renderToStaticMarkup }, { StartupFailure, PageNotFound }, { PageLoading }, copy] =
      await Promise.all([
        import("react"),
        import("react-dom/server"),
        import("../src/client/components/living/StartupFailure"),
        import("../src/client/components/living/WaitingStatus"),
        import("../src/client/ui/copy"),
      ]);
    const location = { hostname: "demo.piik.tv", pathname: "/r/abc" };
    vi.stubGlobal("window", { top: {}, location });
    vi.stubGlobal("location", location);
    for (const [lang, expectedFailed, expectedHelp, expectedLoading] of [
      ["zh", "页面加载失败", "问题排查", "正在加载"],
      ["en", "Page couldn’t load", "Troubleshooting", "Loading"],
      ["zh-Hant", "頁面無法載入", "疑難排解", "正在載入"],
      ["ja", "ページを読み込めませんでした", "トラブルシューティング", "読み込み中"],
      ["ko", "페이지를 불러오지 못했어요", "문제 해결", "불러오는 중"],
    ] as const) {
      copy.setCopy({ lang });
      const failureHtml = renderToStaticMarkup(createElement(StartupFailure, { detail: "ChunkLoadError" }));
      expect(failureHtml).toContain(expectedFailed);
      expect(failureHtml).toContain(expectedHelp);
      const notFoundHtml = renderToStaticMarkup(createElement(PageNotFound));
      expect(notFoundHtml).toContain(expectedHelp);
      const loadingHtml = renderToStaticMarkup(createElement(PageLoading, { label: "common.loading" }));
      expect(loadingHtml).toContain(expectedLoading);
    }
  });

  it("loads only the active primary chunk, applies last-write-wins on rapid switches, and recovers after offline failure", async () => {
    vi.resetModules();
    vi.doMock("../src/client/locales/preload-all", () => ({ preloadedLocales: undefined }));
    const actualZh = await vi.importActual<typeof import("../src/client/locales/zh")>("../src/client/locales/zh");
    const actualEn = await vi.importActual<typeof import("../src/client/locales/en")>("../src/client/locales/en");
    const actualJa = await vi.importActual<typeof import("../src/client/locales/ja")>("../src/client/locales/ja");
    const actualKo = await vi.importActual<typeof import("../src/client/locales/ko")>("../src/client/locales/ko");

    let resolveJa!: () => void;
    let failKo = true;
    const loadedChunks: string[] = [];
    vi.doMock("../src/client/locales/zh", () => { loadedChunks.push("zh"); return actualZh; });
    vi.doMock("../src/client/locales/en", () => { loadedChunks.push("en"); return actualEn; });
    vi.doMock("../src/client/locales/ja", async () => {
      loadedChunks.push("ja");
      await new Promise<void>(resolve => { resolveJa = resolve; });
      return actualJa;
    });
    vi.doMock("../src/client/locales/ko", async () => {
      loadedChunks.push("ko");
      if (failKo) throw new Error("offline");
      return actualKo;
    });

    const saved = new Map<string, string>();
    vi.stubGlobal("navigator", { language: "zh-CN" });
    vi.stubGlobal("document", { documentElement: { lang: "zh-CN" } });
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => saved.get(k) ?? null,
        setItem: (k: string, v: string) => saved.set(k, v),
      },
      addEventListener: () => {},
    });

    const copy = await import("../src/client/ui/copy");
    await copy.ensureCurrentLocale();
    // Primary zh loads ONLY zh, never en/ja/ko/zh-Hant.
    expect(loadedChunks).toEqual(["zh"]);
    expect(copy.say("room.entry.haveInvite")).toBe("加入房间");
    expect(copy.isCopyKey("channel.siteEntry.reconnect")).toBe(true);

    // Offline failure on ko keeps zh active and does not overwrite persisted language.
    copy.setCopy({ lang: "ko" });
    await vi.waitFor(() => expect(loadedChunks).toContain("ko"));
    await Promise.resolve();
    expect(copy.say("room.entry.haveInvite")).toBe("加入房间");
    expect(saved.get("piik:ui-lang")).toBeUndefined();

    // Retry ko once back online, while racing a slow ja switch: last switch (ko) wins.
    failKo = false;
    const late = copy.setCopy({ lang: "ja" });
    await vi.waitFor(() => expect(loadedChunks).toContain("ja"));
    expect(await copy.setCopy({ lang: "ko" })).toBe("applied");
    expect(saved.get("piik:ui-lang")).toBe("ko");
    expect(copy.say("room.entry.haveInvite")).toBe(actualKo.ko["room.entry.haveInvite"]);
    expect(document.documentElement.lang).toBe("ko");

    // Late ja completion must NOT overwrite ko.
    resolveJa();
    expect(await late).toBe("superseded");
    expect(copy.say("room.entry.haveInvite")).toBe(actualKo.ko["room.entry.haveInvite"]);
    expect(saved.get("piik:ui-lang")).toBe("ko");
  });

  it("defers explicit preference, window-follow mode, and persistence until the winning locale load succeeds", async () => {
    vi.resetModules();
    vi.doMock("../src/client/locales/preload-all", () => ({ preloadedLocales: undefined }));
    const actualZh = await vi.importActual<typeof import("../src/client/locales/zh")>("../src/client/locales/zh");
    const actualEn = await vi.importActual<typeof import("../src/client/locales/en")>("../src/client/locales/en");
    const actualJa = await vi.importActual<typeof import("../src/client/locales/ja")>("../src/client/locales/ja");
    const actualKo = await vi.importActual<typeof import("../src/client/locales/ko")>("../src/client/locales/ko");

    let failJa = true;
    let failKo = true;
    vi.doMock("../src/client/locales/zh", () => actualZh);
    vi.doMock("../src/client/locales/en", () => actualEn);
    vi.doMock("../src/client/locales/ja", async () => {
      if (failJa) throw new Error("offline ja");
      return actualJa;
    });
    vi.doMock("../src/client/locales/ko", async () => {
      if (failKo) throw new Error("offline ko");
      return actualKo;
    });

    const saved = new Map<string, string>();
    vi.stubGlobal("navigator", { language: "en-US" });
    vi.stubGlobal("document", { documentElement: { lang: "en" } });
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => saved.get(k) ?? null,
        setItem: (k: string, v: string) => saved.set(k, v),
      },
      addEventListener: () => {},
    });

    const copy = await import("../src/client/ui/copy");
    await copy.ensureCurrentLocale();
    expect(copy.hasCopyPreference()).toBe(false);

    // Switching from automatic English to Japanese fails: explicit preference and
    // windowCopy="chosen" must NOT be set, and storage stays empty.
    expect(await copy.setCopy({ lang: "ja" })).toBe("failed");
    expect(copy.hasCopyPreference()).toBe(false);
    expect(saved.get("piik:ui-lang")).toBeUndefined();
    expect(copy.say("room.entry.haveInvite")).toBe(actualEn.en["room.entry.haveInvite"]);

    // Because failed setCopy did not lock windowCopy="chosen", following the App window still works.
    copy.applyWindowCopy("zh");
    await vi.waitFor(() => expect(copy.say("room.entry.haveInvite")).toBe(actualZh.zh["room.entry.haveInvite"]));
    expect(copy.hasCopyPreference()).toBe(false);

    // Now make a real explicit choice (ja back online): explicit & storage commit on success.
    failJa = false;
    expect(await copy.setCopy({ lang: "ja" })).toBe("applied");
    expect(copy.hasCopyPreference()).toBe(true);
    expect(saved.get("piik:ui-lang")).toBe("ja");

    // Failed applyWindowCopy in a fresh window must not flip windowCopy to "following".
    vi.resetModules();
    vi.doMock("../src/client/locales/preload-all", () => ({ preloadedLocales: undefined }));
    vi.doMock("../src/client/locales/en", () => actualEn);
    vi.doMock("../src/client/locales/ko", async () => {
      if (failKo) throw new Error("offline ko");
      return actualKo;
    });
    saved.set("piik:ui-lang", "en");
    const copy2 = await import("../src/client/ui/copy");
    await copy2.ensureCurrentLocale();
    expect(copy2.hasCopyPreference()).toBe(true);
    copy2.applyWindowCopy("ko");
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(copy2.hasCopyPreference()).toBe(true);
    expect(copy2.say("room.entry.haveInvite")).toBe(actualEn.en["room.entry.haveInvite"]);
  });

  it("keeps Japanese startup copy when the ja chunk fails after en has already loaded", async () => {
    vi.resetModules();
    vi.doMock("../src/client/locales/preload-all", () => ({ preloadedLocales: undefined }));
    const actualEn = await vi.importActual<typeof import("../src/client/locales/en")>("../src/client/locales/en");
    vi.doMock("../src/client/locales/en", () => actualEn);
    vi.doMock("../src/client/locales/ja", async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      throw new Error("ja chunk failed");
    });

    vi.stubGlobal("navigator", { language: "ja-JP" });
    vi.stubGlobal("document", { documentElement: { lang: "ja" } });
    const location = { hostname: "demo.piik.tv", pathname: "/r/abc" };
    vi.stubGlobal("location", location);
    vi.stubGlobal("window", {
      top: {},
      location,
      localStorage: { getItem: () => null, setItem: vi.fn() },
      addEventListener: () => {},
    });

    const [{ createElement }, { renderToStaticMarkup }, { StartupFailure }, copy] = await Promise.all([
      import("react"),
      import("react-dom/server"),
      import("../src/client/components/living/StartupFailure"),
      import("../src/client/ui/copy"),
    ]);

    await expect(copy.ensureCurrentLocale()).rejects.toThrow();
    expect(copy.t("ja", "startup.failed")).toBe("ページを読み込めませんでした");
    const html = renderToStaticMarkup(createElement(StartupFailure, { detail: "ja chunk failed" }));
    expect(html).toContain("ページを読み込めませんでした");
    expect(html).toContain("トラブルシューティング");
    expect(html).not.toContain("Page couldn’t load");
  });
});
