// Locale selection and persistence. Catalog content lives in ../locales.
import { useSyncExternalStore } from "react";
import {
  ensureLocale,
  getLoadedLocale,
  getLoadedPrimaryCopy,
  hasAnyLoadedLocale,
  isLocaleReady,
} from "../locales/loader";
import {
  extraLanguages,
  isLang,
  localeMeta,
  resolveLang,
  type CopyKey,
  type Lang,
  type PlayfulCatalog,
} from "../locales/meta";
import { startupCopy } from "../locales/startup";

export type { CopyKey, Lang, PlayfulCatalog, WelcomeEntry } from "../locales/meta";

export const LANG_STORAGE_KEY = "piik:ui-lang";

const emptyPlayful: PlayfulCatalog = { welcome: [], waiting: [], chat: [] };

interface CopyPrefs {
  lang: Lang;
}

export function readStoredCopy(): Partial<CopyPrefs> {
  try {
    const lang = window.localStorage.getItem(LANG_STORAGE_KEY);
    return {
      ...(isLang(lang) ? { lang } : {}),
    };
  } catch {
    return {};
  }
}

type ApplyMode =
  | { kind: "commit" }
  | { kind: "follow" }
  | { kind: "storage"; explicit: boolean }
  | { kind: "launchDefault" };

export type LangSwitchResult = "applied" | "failed" | "superseded";

const stored = readStoredCopy();
let explicit = Object.keys(stored).length > 0;
let windowCopy: "following" | "chosen" | undefined;
const state: CopyPrefs = {
  lang: resolveLang(typeof navigator === "undefined" ? undefined : navigator.language),
  ...stored,
};
let desiredLang: Lang = state.lang;
let pendingInitialMode: ApplyMode | null = null;
let pinnedLanguage: Lang | null = extraLanguages.includes(state.lang) ? state.lang : null;
let catalogVersion = 0;
let switchSeq = 0;

function syncDocumentLanguage(): void {
  if (typeof document !== "undefined") {
    document.documentElement.lang = localeMeta[state.lang].tag;
  }
}

syncDocumentLanguage();

const listeners = new Set<() => void>();

function notify(): void {
  listeners.forEach((listener) => listener());
}

function persistLang(lang: Lang): void {
  try {
    window.localStorage.setItem(LANG_STORAGE_KEY, lang);
  } catch {
    // Restricted storage only disables persistence.
  }
}

function canApplyMode(mode: ApplyMode): boolean {
  if (mode.kind === "follow" && (windowCopy === "chosen" || pendingInitialMode?.kind === "commit")) {
    return false;
  }
  if (mode.kind === "storage" && (windowCopy === "following" || pendingInitialMode?.kind === "follow")) {
    return false;
  }
  if (mode.kind === "launchDefault" && (explicit || pendingInitialMode?.kind === "commit")) {
    return false;
  }
  return true;
}

function applyLoaded(lang: Lang, mode: ApplyMode | null, bumpCatalog = false): boolean {
  if (mode && !canApplyMode(mode)) return false;
  if (mode) {
    switch (mode.kind) {
      case "commit":
        explicit = true;
        windowCopy = "chosen";
        break;
      case "follow":
        windowCopy = "following";
        break;
      case "storage":
        explicit = mode.explicit;
        break;
      case "launchDefault":
        break;
    }
  }
  state.lang = lang;
  if (extraLanguages.includes(lang)) pinnedLanguage = lang;
  if (bumpCatalog) catalogVersion++;
  syncDocumentLanguage();
  if (mode?.kind === "commit") persistLang(lang);
  notify();
  return true;
}

// Applies a language choice once its catalog is ready. Explicit preference,
// window-follow state, and persistence commit only when the winning load succeeds.
function apply(next: Partial<CopyPrefs>, mode: ApplyMode): Promise<LangSwitchResult> {
  if (!canApplyMode(mode)) return Promise.resolve("superseded");
  const target = next.lang;
  if (!target) {
    if (mode.kind === "storage") explicit = mode.explicit;
    syncDocumentLanguage();
    notify();
    return Promise.resolve("applied");
  }
  const seq = ++switchSeq;
  desiredLang = target;
  if (isLocaleReady(target)) {
    pendingInitialMode = null;
    return Promise.resolve(applyLoaded(target, mode) ? "applied" : "superseded");
  }
  // Before the initial catalog mounts, record the target language so startup
  // screens speak it and mountApp loads its chunk, but defer preference and
  // persistence commits until ensureCurrentLocale() succeeds.
  if (!hasAnyLoadedLocale()) {
    pendingInitialMode = mode;
    state.lang = target;
    if (extraLanguages.includes(target)) pinnedLanguage = target;
    syncDocumentLanguage();
    notify();
    return Promise.resolve("applied");
  }
  pendingInitialMode = null;
  return ensureLocale(target).then<LangSwitchResult, LangSwitchResult>(() => {
    if (seq !== switchSeq) return "superseded";
    return applyLoaded(target, mode, true) ? "applied" : "superseded";
  }, () => {
    // Offline or failed chunk load keeps the current loaded catalog, explicit
    // preference, window follow state, and persisted storage intact; the loader
    // clears its pending entry so a later attempt retries cleanly.
    if (seq !== switchSeq) return "superseded";
    desiredLang = state.lang;
    return "failed";
  });
}

function commit(next: Partial<CopyPrefs>): Promise<LangSwitchResult> {
  return apply(next, { kind: "commit" });
}

/** Loads the active locale chunk before the full page mounts. */
export async function ensureCurrentLocale(): Promise<void> {
  for (;;) {
    const target = desiredLang;
    const mode = pendingInitialMode;
    const seq = switchSeq;
    const wasReady = isLocaleReady(target);
    await ensureLocale(target);
    if (desiredLang === target && switchSeq === seq) {
      pendingInitialMode = null;
      if (!wasReady || state.lang !== target || mode !== null) {
        applyLoaded(target, mode, !wasReady);
      }
      return;
    }
  }
}

// Cross-tab sync: a commit in another tab re-applies the persisted values
// here. Identical-value writes fire no storage event, so tabs converge
// without re-notify loops.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === LANG_STORAGE_KEY && windowCopy !== "following" && pendingInitialMode?.kind !== "follow") {
      const next = readStoredCopy();
      void apply(next, { kind: "storage", explicit: Object.keys(next).length > 0 });
    }
  });
}

// Non-React setter for local choices and product previews.
export const setCopy = commit;

/** The native utility window follows the main window until a local choice. */
export function applyWindowCopy(lang: Lang): void {
  void apply({ lang }, { kind: "follow" });
}

export function hasCopyPreference(): boolean {
  return explicit && windowCopy !== "following";
}

// Explicit launcher choices replace and persist the destination preference.
// System defaults only fill an unset preference, without being saved.
export function applyLaunchCopy(next: Partial<CopyPrefs>, explicitChoice: boolean): void {
  if (explicitChoice) void apply(next, { kind: "commit" });
  else void apply(next, { kind: "launchDefault" });
}

export function isCopyKey(value: string): value is CopyKey {
  const primary = getLoadedPrimaryCopy();
  if (primary) return Object.prototype.hasOwnProperty.call(primary, value);
  const active = getLoadedLocale(state.lang)?.copy;
  if (active && Object.prototype.hasOwnProperty.call(active, value)) return true;
  return Object.prototype.hasOwnProperty.call(startupCopy.zh, value);
}

function rawCopy(lang: Lang, key: CopyKey): string {
  const catalog = getLoadedLocale(lang)?.copy;
  const fallback = getLoadedLocale("en")?.copy;
  const startup = startupCopy[lang] as Partial<Record<CopyKey, string>>;
  const startupEn = startupCopy.en as Partial<Record<CopyKey, string>>;
  return catalog?.[key] ?? startup[key] ?? fallback?.[key] ?? startupEn[key] ?? key;
}

export type CopyPart =
  | { kind: "text"; text: string }
  | { kind: "var"; name: string; value: string };

/** Splits a copy template into literal text and named placeholder segments so callers can style or truncate values without truncating the sentence. */
export function tParts(lang: Lang, key: CopyKey, vars: Record<string, string>): CopyPart[] {
  const template = rawCopy(lang, key);
  const parts: CopyPart[] = [];
  const pattern = /\{([a-zA-Z0-9_]+)\}/g;
  let lastIndex = 0;
  for (const match of template.matchAll(pattern)) {
    const index = match.index ?? 0;
    const name = match[1];
    if (!Object.prototype.hasOwnProperty.call(vars, name)) continue;
    if (index > lastIndex) parts.push({ kind: "text", text: template.slice(lastIndex, index) });
    parts.push({ kind: "var", name, value: vars[name] });
    lastIndex = index + match[0].length;
  }
  if (lastIndex < template.length) parts.push({ kind: "text", text: template.slice(lastIndex) });
  return parts;
}

export function t(lang: Lang, key: CopyKey, vars?: Record<string, string>): string {
  let value = rawCopy(lang, key);
  if (vars) {
    for (const [name, replacement] of Object.entries(vars)) {
      value = value.replace(`{${name}}`, () => replacement);
    }
  }
  return value;
}

export function playful(lang: Lang): PlayfulCatalog {
  return getLoadedLocale(lang)?.playful ?? emptyPlayful;
}

// Non-hook accessor for transient notices composed outside React render
// (pages keep resolved strings in state; a language switch leaves an already
// shown notice in its original language until replaced).
export function say(key: CopyKey, vars?: Record<string, string>): string {
  return t(state.lang, key, vars);
}

// Locale-aware joins for composed notices.
export function joinSentences(lang: Lang, parts: string[]): string {
  return parts.join(lang === "zh" || lang === "zh-Hant" ? "；" : "; ");
}
// Whole sentences follow one another with a space, except in Chinese and Japanese, where a full stop's square cell
// already parts them (W3C clreq 1.2: Hanzi and punctuation "are seamlessly arranged with one another").
export function joinCompleteSentences(lang: Lang, parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(lang === "zh" || lang === "zh-Hant" || lang === "ja" ? "" : " ");
}
export function joinItems(lang: Lang, parts: string[]): string {
  return parts.join(lang === "zh" || lang === "zh-Hant" || lang === "ja" ? "、" : ", ");
}

export interface Copy {
  lang: Lang;
  pinnedLanguage: Lang | null;
  t: (key: CopyKey, vars?: Record<string, string>) => string;
  setLang: (lang: Lang) => Promise<LangSwitchResult>;
}

function subscribeCopy(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function getLangSnapshot(): string {
  return `${state.lang}:${catalogVersion}`;
}

function setLang(next: Lang): Promise<LangSwitchResult> {
  return commit({ lang: next });
}

const boundT = new Map<string, Copy["t"]>();
function translatorFor(lang: Lang, version: number): Copy["t"] {
  const key = `${lang}:${version}`;
  let fn = boundT.get(key);
  if (!fn) {
    fn = (copyKey, vars) => t(lang, copyKey, vars);
    boundT.set(key, fn);
  }
  return fn;
}

let cachedCopy: Copy | null = null;
let cachedVersion = -1;

export function useCopy(): Copy {
  useSyncExternalStore(subscribeCopy, getLangSnapshot, getLangSnapshot);
  const { lang } = state;
  if (cachedCopy && cachedCopy.lang === lang && cachedCopy.pinnedLanguage === pinnedLanguage && cachedVersion === catalogVersion) {
    return cachedCopy;
  }
  cachedVersion = catalogVersion;
  cachedCopy = { lang, pinnedLanguage, t: translatorFor(lang, catalogVersion), setLang };
  return cachedCopy;
}
