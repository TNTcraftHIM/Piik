import type { CopyKey, PlayfulCatalog, WelcomeEntry } from "./zh";

export type { CopyKey, PlayfulCatalog, WelcomeEntry };

export interface LocaleMeta {
  readonly name: string;
  readonly short: string;
  readonly tag: string;
}

export interface LocaleData {
  readonly copy: Partial<Record<CopyKey, string>>;
  readonly playful: PlayfulCatalog;
}

// One registration supplies the menu, browser-language matching and metadata
// without bundling every translation catalog into the startup chunk.
export const localeMeta = {
  zh: { name: "简体中文", short: "中", tag: "zh-CN" },
  en: { name: "English", short: "EN", tag: "en" },
  "zh-Hant": { name: "繁體中文", short: "繁", tag: "zh-Hant" },
  ja: { name: "日本語", short: "日", tag: "ja" },
  ko: { name: "한국어", short: "한", tag: "ko" },
} as const satisfies Record<string, LocaleMeta>;

export type Lang = keyof typeof localeMeta;

export const primaryLanguages = ["zh", "en"] as const;
export const extraLanguages = (Object.keys(localeMeta) as Lang[])
  .filter(key => !primaryLanguages.some(primary => primary === key));

export function isLang(value: unknown): value is Lang {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(localeMeta, value);
}

export function resolveLang(language?: string): Lang {
  if (!language) return "en";
  try {
    const requested = new Intl.Locale(language);
    const keys = Object.keys(localeMeta) as Lang[];
    const exact = keys.find((key) => key.toLowerCase() === requested.baseName.toLowerCase()
      || localeMeta[key].tag.toLowerCase() === requested.baseName.toLowerCase());
    if (exact) return exact;
    const candidates = keys.filter((key) => new Intl.Locale(localeMeta[key].tag).language === requested.language);
    const script = requested.maximize().script;
    return candidates.find((key) => new Intl.Locale(localeMeta[key].tag).maximize().script === script)
      ?? candidates[0] ?? "en";
  } catch {
    return "en";
  }
}

// Shared fallback for content available only in Chinese and English.
export function chineseOrEnglish(lang: Lang): "zh" | "en" {
  return lang === "zh" || lang === "zh-Hant" ? "zh" : "en";
}
