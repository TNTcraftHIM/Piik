import type { Copy } from "../ui/copy";

/** Shared playback and source pickers use the same display name for a language tag. */
export function mediaLanguageLabel(language: string | undefined, locale: string): string {
  if (!language || language === "und") return "";
  try { return new Intl.DisplayNames([locale], { type: "language" }).of(language) ?? language; }
  catch { return language; }
}

export function audioChannelLabel(count: string | number | undefined, t: Copy["t"]): string | undefined {
  if (!count) return;
  return String(count) === "1" ? t("watch.forward.oneChannel") : t("watch.forward.channels", { count: String(count) });
}
