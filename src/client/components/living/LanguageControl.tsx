import { useCallback, useId, useRef } from "react";
import { locales, primaryLanguages, extraLanguages } from "../../locales";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { ChoiceMenu } from "./ChoiceMenu";
import { useAnchoredPopover } from "./use-anchored-popover";

// The registry owns languages; the native popover owns visibility and dismissal.
// This control adds Piik's presentation, viewport placement and menu navigation.
export function LanguageControl() {
  const { lang, pinnedLanguage, t, setLang } = useCopy();
  const menuId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const pinned = pinnedLanguage ? locales[pinnedLanguage] : null;
  const selected = lang === pinnedLanguage;
  const opensMenu = selected || !pinned;
  const returnFocus = useCallback(() => openerRef.current, []);
  const attachMenu = useAnchoredPopover(triggerRef, menuRef, { maxHeight: 360, returnFocus });

  function dismiss() {
    // Nested native popovers do not restore focus to their own invoker.
    openerRef.current?.focus();
    menuRef.current?.hidePopover();
  }

  return <>
    <span className="lr-lang" role="group" aria-label={t("mode.language")}>
      {primaryLanguages.map((key) => (
        <button
          key={key} type="button" lang={locales[key].tag}
          className={lang === key ? "is-selected" : ""}
          aria-label={locales[key].name} aria-pressed={lang === key}
          onClick={() => setLang(key)}
        >{locales[key].short}</button>
      ))}
      <span className="lr-lang-extra">
        <button type="button" lang={pinned?.tag} className={`lr-lang-marker${selected ? " is-selected" : ""}`}
          aria-label={pinned?.name ?? t("mode.more")} aria-pressed={pinned ? selected : undefined}
          aria-haspopup={opensMenu ? "menu" : undefined} popoverTarget={opensMenu ? menuId : undefined}
          onClick={event => {
            if (opensMenu) openerRef.current = event.currentTarget;
            else if (pinnedLanguage) { event.preventDefault(); setLang(pinnedLanguage); }
          }}
          onKeyDown={event => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              triggerRef.current?.click();
              openerRef.current = event.currentTarget;
            }
          }}>
          {pinned ? pinned.short : <Glyph name="globe" size={14} />}
        </button>
        <button ref={triggerRef} type="button" className="lr-lang-more" popoverTarget={menuId}
          aria-haspopup="menu" aria-label={t("mode.more")}
          onClick={event => { openerRef.current = event.currentTarget; }}
          onKeyDown={event => {
            if (event.key === "ArrowDown") { event.preventDefault(); event.currentTarget.click(); }
          }}>
          <Glyph name="chevron" size={10} />
        </button>
      </span>
    </span>
    <ChoiceMenu ref={attachMenu} id={menuId} label={t("mode.more")} className="lr-language-menu"
      value={lang} options={extraLanguages.map(key => {
        const locale = locales[key];
        return { value: key, label: locale.name, lang: locale.tag,
          leading: <span className="lr-language-mark" aria-hidden="true">{locale.short}</span> };
      })}
      onChoose={key => { dismiss(); setLang(key); }}
      onTab={dismiss}
      onBlur={event => {
        // Either part of the language shortcut can toggle the native menu.
        if (!triggerRef.current?.parentElement?.contains(event.relatedTarget) &&
            !event.currentTarget.contains(event.relatedTarget)) {
          event.currentTarget.hidePopover();
        }
      }} />
  </>;
}
