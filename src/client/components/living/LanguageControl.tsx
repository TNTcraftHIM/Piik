import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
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
  const markerRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const focusPinnedAfterChoose = useRef(false);
  // The native menu's toggle says when it is open; the opener it was opened from reads as on until it closes.
  const [openedBy, setOpenedBy] = useState<"marker" | "more" | null>(null);
  const open = openedBy !== null;
  const pinned = pinnedLanguage ? locales[pinnedLanguage] : null;
  const selected = lang === pinnedLanguage;
  const opensMenu = selected || !pinned;
  const resolveOpener = useCallback(
    () => (openerRef.current?.isConnected ? openerRef.current : markerRef.current ?? triggerRef.current),
    [],
  );
  const attachMenu = useAnchoredPopover(triggerRef, menuRef, { maxHeight: 360, returnFocus: resolveOpener });

  useLayoutEffect(() => {
    if (!focusPinnedAfterChoose.current || !pinnedLanguage) return;
    focusPinnedAfterChoose.current = false;
    const target = markerRef.current ?? triggerRef.current;
    openerRef.current = target;
    target?.focus();
  }, [pinnedLanguage]);

  function dismiss() {
    // Nested native popovers do not restore focus to their own invoker.
    resolveOpener()?.focus();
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
        {pinned ? <>
          <button ref={markerRef} type="button" lang={pinned.tag}
            className={`lr-lang-marker${selected ? " is-selected" : ""}${openedBy === "marker" ? " is-on" : ""}`}
            aria-label={pinned.name} aria-pressed={selected}
            aria-haspopup={opensMenu || openedBy === "marker" ? "menu" : undefined}
            aria-expanded={opensMenu || openedBy === "marker" ? open : undefined}
            popoverTarget={opensMenu ? menuId : undefined}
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
            {pinned.short}
          </button>
          <button ref={triggerRef} type="button" className={`lr-lang-more${openedBy === "more" ? " is-on" : ""}`}
            popoverTarget={menuId} aria-haspopup="menu" aria-expanded={open} aria-label={t("mode.more")}
            onClick={event => { openerRef.current = event.currentTarget; }}
            onKeyDown={event => {
              if (event.key === "ArrowDown") { event.preventDefault(); event.currentTarget.click(); }
            }}>
            <Glyph name="chevron" size={10} />
          </button>
        </> : <button ref={triggerRef} type="button" className={`lr-lang-more is-combined${open ? " is-on" : ""}`}
          popoverTarget={menuId} aria-haspopup="menu" aria-expanded={open} aria-label={t("mode.more")}
          onClick={event => { openerRef.current = event.currentTarget; }}
          onKeyDown={event => {
            if (event.key === "ArrowDown") { event.preventDefault(); event.currentTarget.click(); }
          }}>
          <Glyph name="globe" size={14} /><Glyph name="chevron" size={10} />
        </button>}
      </span>
    </span>
    <ChoiceMenu ref={attachMenu} id={menuId} label={t("mode.more")} className="lr-language-menu"
      value={lang} options={extraLanguages.map(key => {
        const locale = locales[key];
        return { value: key, label: locale.name, lang: locale.tag,
          leading: <span className="lr-language-mark" aria-hidden="true">{locale.short}</span> };
      })}
      onChoose={key => {
        if (!pinned) {
          focusPinnedAfterChoose.current = true;
          menuRef.current?.hidePopover();
          setLang(key);
        } else {
          dismiss();
          setLang(key);
        }
      }}
      onToggle={event => setOpenedBy(event.newState !== "open" ? null
        : openerRef.current === triggerRef.current ? "more" : "marker")}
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
