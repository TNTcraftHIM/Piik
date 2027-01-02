import { afterEach, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LoadingStatus, PageLoading, StartupLoading } from "../src/client/components/living/WaitingStatus";
import { WelcomeLine } from "../src/client/components/living/WelcomeLine";
import { locales } from "../src/client/locales";
import { setCopy, t } from "../src/client/ui/copy";

afterEach(() => {
  setCopy({ lang: "zh" });
  vi.restoreAllMocks();
});

it.each(["zh", "en"] as const)("keeps %s waiting copy secondary to the actual operation", lang => {
  setCopy({ lang });
  vi.spyOn(Math, "random").mockReturnValue(0);
  const html = renderToStaticMarkup(createElement(LoadingStatus, { label: "client.launch.starting", waitingCaption: true }));
  expect(html).toContain(`aria-label="${t(lang, "client.launch.starting")}"`);
  expect(html).toContain('class="lr-brand-loader"');
  expect(html).not.toContain("data-comic-motion");
  expect(html).toContain('class="lr-waiting-caption" aria-hidden="true"');
  expect(html).toContain(locales[lang].playful.waiting[0]);
});

it.each(["common.loading", "channel.siteEntry.connecting"] as const)("keeps routine %s feedback literal", label => {
  setCopy({ lang: "en" });
  const html = renderToStaticMarkup(createElement(LoadingStatus, { label }));
  expect(html).toContain('class="lr-brand-loader"');
  expect(html).toContain(t("en", label));
  expect(html).not.toContain('class="lr-waiting-caption"');
  expect(html).not.toContain('data-comic-motion="progress"');
});

it("keeps the full-page caption out of the channel connection", () => {
  const page = (label: "common.loading" | "channel.siteEntry.connecting") => renderToStaticMarkup(createElement(PageLoading, { label }));
  expect(page("common.loading")).toContain('class="lr-waiting-caption" aria-hidden="true"');
  expect(page("channel.siteEntry.connecting")).not.toContain("lr-waiting-caption");
});

it("keeps the way back to the launcher while the App's window waits for the page's own files", () => {
  setCopy({ lang: "en" });
  const now = vi.spyOn(performance, "now").mockReturnValue(20_000), location = new URL("https://friday.example/");
  const render = (host: object) => {
    const view = { location, ...host, get top(): object { return this; } };
    vi.stubGlobal("window", view);
    return renderToStaticMarkup(createElement(StartupLoading));
  };
  try {
    expect(render({ piikReturnToLauncher: true, ipc: { postMessage() {} } })).toContain('aria-label="Return to launcher"');
    expect(render({})).not.toContain("Return to launcher");
  } finally { now.mockRestore(); vi.unstubAllGlobals(); }
});

it("keeps an informative static mascot in the reduced-motion preview", () => {
  const html = renderToStaticMarkup(createElement(LoadingStatus, { label: "common.loading", still: true }));
  expect(html).toContain('class="lr-brand-mark"');
  expect(html).not.toContain("is-loop-");
  expect(html).toContain('aria-label="');
});

it.each(["zh", "en"] as const)("shows the selected %s welcome entry as text", lang => {
  vi.spyOn(Math, "random").mockReturnValue(0);
  setCopy({ lang });
  const html = renderToStaticMarkup(createElement(WelcomeLine));
  expect(html).toContain(locales[lang].playful.welcome[0]!.text);
  expect(html).toContain('class="lr-welcome-text"');
});

it("omits an empty language pool without hiding the real status or filling from another language", () => {
  const original = locales.zh.playful;
  locales.zh.playful = { welcome: [], waiting: [], chat: [] };
  try {
    setCopy({ lang: "zh" });
    expect(renderToStaticMarkup(createElement(WelcomeLine))).toBe("");
    const loading = renderToStaticMarkup(createElement(LoadingStatus, { label: "common.loading", waitingCaption: true }));
    expect(loading).toContain(t("zh", "common.loading"));
    expect(loading).not.toContain("lr-waiting-caption");
  } finally {
    locales.zh.playful = original;
  }
});
