import { primaryLanguages, type Lang, type LocaleData } from "./meta";
import { preloadedLocales } from "./preload";

const loaded = new Map<Lang, LocaleData>();
if (preloadedLocales) {
  for (const [lang, data] of Object.entries(preloadedLocales) as [Lang, LocaleData | undefined][]) {
    if (data) loaded.set(lang, data);
  }
}

const pending = new Map<Lang, Promise<LocaleData>>();

const importers: Record<Lang, () => Promise<LocaleData>> = {
  zh: () => import("./zh").then((m) => ({ copy: m.zh, playful: m.zhPlayful })),
  en: () => import("./en").then((m) => ({ copy: m.en, playful: m.enPlayful })),
  "zh-Hant": () => import("./zh-Hant").then((m) => ({ copy: m.zhHant, playful: m.zhHantPlayful })),
  ja: () => import("./ja").then((m) => ({ copy: m.ja, playful: m.jaPlayful })),
  ko: () => import("./ko").then((m) => ({ copy: m.ko, playful: m.koPlayful })),
};

export function getLoadedLocale(lang: Lang): LocaleData | undefined {
  return loaded.get(lang);
}

export function isPrimaryLocale(lang: Lang): boolean {
  return (primaryLanguages as readonly Lang[]).includes(lang);
}

export function isLocaleReady(lang: Lang): boolean {
  if (!loaded.has(lang)) return false;
  return isPrimaryLocale(lang) || loaded.has("en");
}

export function hasAnyLoadedLocale(): boolean {
  return loaded.size > 0;
}

export function getLoadedPrimaryCopy(): Partial<Record<string, string>> | undefined {
  return loaded.get("zh")?.copy ?? loaded.get("en")?.copy;
}

function loadOne(lang: Lang): Promise<LocaleData> {
  const existing = loaded.get(lang);
  if (existing) return Promise.resolve(existing);
  const inflight = pending.get(lang);
  if (inflight) return inflight;
  const promise = importers[lang]().then((data) => {
    loaded.set(lang, data);
    pending.delete(lang);
    return data;
  }, (error) => {
    pending.delete(lang);
    throw error;
  });
  pending.set(lang, promise);
  return promise;
}

/** Loads the active locale chunk (plus English fallback for non-primary languages). */
export async function ensureLocale(lang: Lang): Promise<void> {
  if (isLocaleReady(lang)) return;
  if (isPrimaryLocale(lang)) {
    await loadOne(lang);
  } else {
    await Promise.all([loadOne(lang), loadOne("en")]);
  }
}
