import { useSyncExternalStore } from "react";
import { useCopy } from "../../ui/copy";
import { applyTheme, currentThemePreference, subscribeTheme } from "../../ui/theme";
import { LanguageControl } from "./LanguageControl";
import { SegmentedChoice } from "./primitives";

export function AppearanceSettings() {
  const { t } = useCopy();
  const theme = useSyncExternalStore(subscribeTheme, currentThemePreference) ?? "system";
  return <>
    <section className="c3-setting-row"><h3>{t("mode.language")}</h3><LanguageControl /></section>
    <section className="c3-setting-row"><h3>{t("personal.theme")}</h3>
      <SegmentedChoice label={t("personal.theme")} value={theme} onChange={choice => applyTheme(choice === "system" ? null : choice)}
        options={[{ value: "light", label: t("theme.light.short"), icon: "sun" }, { value: "dark", label: t("theme.dark.short"), icon: "moon" },
          { value: "system", label: t("theme.system.short"), icon: "display" }]} />
    </section>
  </>;
}
