import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { isLocaleReady } from "../../locales/loader";
import { localeMeta, primaryLanguages, extraLanguages, type Lang } from "../../locales/meta";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { ChoiceMenu } from "./ChoiceMenu";
import { Btn } from "./primitives";
import { useAnchoredPopover } from "./use-anchored-popover";

// The registry owns languages; the native popover owns visibility and dismissal.
// This control adds Piik's presentation, viewport placement and menu navigation.
export function LanguageControl() {
  const { lang, pinnedLanguage, t, setLang } = useCopy();
  const menuId = useId();
  const groupRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const requestSeq = useRef(0);
  const [open, setOpen] = useState(false);
  const [failedLang, setFailedLang] = useState<Lang | null>(null);
  const [loadingLang, setLoadingLang] = useState<Lang | null>(null);
  const pinned = pinnedLanguage ? localeMeta[pinnedLanguage] : null;
  const shortcut = pinnedLanguage && pinnedLanguage !== lang ? pinnedLanguage : null;
  const selected = lang === pinnedLanguage;
  const returnFocus = useCallback(() => triggerRef.current, []);
  const attachMenu = useAnchoredPopover(triggerRef, menuRef, { maxHeight: 360, returnFocus });

  useEffect(() => () => { requestSeq.current++; }, []);

  useLayoutEffect(() => { setFailedLang(null); }, [lang]);

  function dismiss() {
    triggerRef.current?.focus();
    menuRef.current?.hidePopover();
  }

  function choose(key: Lang) {
    const request = ++requestSeq.current;
    if (failedLang && failedLang !== key) setFailedLang(null);
    if (!isLocaleReady(key)) setLoadingLang(key);
    void setLang(key).then((result) => {
      if (request !== requestSeq.current) return;
      setLoadingLang(null);
      setFailedLang(result === "failed" ? key : null);
    });
  }

  function retry(key: Lang) {
    // Retry becomes disabled before the locale loads.
    const target = extraLanguages.includes(key) ? triggerRef.current
      : groupRef.current?.querySelector<HTMLButtonElement>(`button[lang="${localeMeta[key].tag}"]`);
    target?.focus();
    choose(key);
  }

  return <>
    <span ref={groupRef} className="lr-lang" role="group" aria-label={t("mode.language")}
      aria-busy={loadingLang !== null || undefined}>
      {primaryLanguages.map((key) => (
        <button
          key={key} type="button" lang={localeMeta[key].tag}
          className={lang === key ? "is-selected" : ""}
          aria-label={localeMeta[key].name} aria-pressed={lang === key}
          aria-busy={loadingLang === key || undefined}
          onClick={() => choose(key)}
        >{localeMeta[key].short}</button>
      ))}
      <span className="lr-lang-extra" onKeyDown={event => {
        if (event.key !== "ArrowDown" || event.repeat || event.nativeEvent.isComposing) return;
        event.preventDefault();
        triggerRef.current?.focus();
        triggerRef.current?.click();
      }}>
        {shortcut && <button type="button" className="lr-lang-marker" lang={localeMeta[shortcut].tag}
          aria-label={localeMeta[shortcut].name} aria-pressed={false}
          onClick={() => {
            triggerRef.current?.focus();
            choose(shortcut);
          }}>{localeMeta[shortcut].short}</button>}
        <button ref={triggerRef} type="button" lang={selected ? pinned?.tag : undefined}
          className={`lr-lang-more${shortcut ? "" : " is-combined"}${selected ? " is-selected" : ""}${open ? " is-on" : ""}`}
          popoverTarget={menuId} aria-haspopup="menu" aria-expanded={open}
          aria-label={selected && pinned ? `${pinned.name} · ${t("mode.more")}` : t("mode.more")}>
          {!pinned ? <Glyph name="globe" size={14} /> : selected && <span>{pinned.short}</span>}
          <Glyph name="chevron" size={10} />
        </button>
      </span>
    </span>
    {failedLang && <div className="c3-settings-error lr-lang-error">
      <p role="alert">{t("mode.languageLoadFailed", { language: localeMeta[failedLang].name })}</p>
      <Btn icon="refresh" size="compact" title="common.retry" cap="common.retry"
        busy={loadingLang === failedLang} disabled={loadingLang === failedLang}
        onClick={() => retry(failedLang)} />
    </div>}
    <ChoiceMenu ref={attachMenu} id={menuId} label={t("mode.more")} className="lr-language-menu"
      value={lang} options={extraLanguages.map(key => {
        const locale = localeMeta[key];
        return { value: key, label: locale.name, lang: locale.tag,
          leading: <span className="lr-language-mark" aria-hidden="true">{locale.short}</span> };
      })}
      onChoose={key => {
        dismiss();
        choose(key);
      }}
      onToggle={event => setOpen(event.newState === "open")}
      onTab={dismiss}
      onBlur={event => {
        if (event.relatedTarget !== triggerRef.current && !event.currentTarget.contains(event.relatedTarget)) {
          event.currentTarget.hidePopover();
        }
      }} />
  </>;
}
