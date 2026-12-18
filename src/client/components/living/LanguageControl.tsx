import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { isLocaleReady } from "../../locales/loader";
import { localeMeta, primaryLanguages, extraLanguages, type Lang } from "../../locales/meta";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { ChoiceMenu } from "./ChoiceMenu";
import { Btn } from "./primitives";
import { useAnchoredPopover } from "./use-anchored-popover";

function containsNode(parent: Node | null | undefined, child: Node | null | undefined): boolean {
  if (!parent || !child) return false;
  if (typeof parent.contains === "function") return parent.contains(child);
  for (let node: Node | null = child; node; node = node.parentNode) {
    if (node === parent) return true;
  }
  return false;
}

// The registry owns languages; the native popover owns visibility and dismissal.
// This control adds Piik's presentation, viewport placement and menu navigation.
export function LanguageControl() {
  const { lang, pinnedLanguage, t, setLang } = useCopy();
  const menuId = useId();
  const groupRef = useRef<HTMLSpanElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const markerRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<{ lang: Lang; request: number } | null>(null);
  const requestSeq = useRef(0);
  const prevLang = useRef(lang);
  // The native menu's toggle says when it is open; the opener it was opened from reads as on until it closes.
  const [openedBy, setOpenedBy] = useState<"marker" | "more" | null>(null);
  const [failedLang, setFailedLang] = useState<Lang | null>(null);
  const [loadingLang, setLoadingLang] = useState<Lang | null>(null);
  const open = openedBy !== null;
  const pinned = pinnedLanguage ? localeMeta[pinnedLanguage] : null;
  const selected = lang === pinnedLanguage;
  const opensMenu = selected || !pinned;
  const resolveOpener = useCallback(
    () => (openerRef.current?.isConnected ? openerRef.current : markerRef.current ?? triggerRef.current),
    [],
  );
  const attachMenu = useAnchoredPopover(triggerRef, menuRef, { maxHeight: 360, returnFocus: resolveOpener });

  useEffect(() => () => {
    requestSeq.current++;
    pendingFocus.current = null;
  }, []);

  useLayoutEffect(() => {
    if (prevLang.current !== lang) {
      prevLang.current = lang;
      setFailedLang(null);
    }
  }, [lang]);

  useLayoutEffect(() => {
    const intent = pendingFocus.current;
    if (!intent || pinnedLanguage !== intent.lang) return;
    pendingFocus.current = null;
    const doc = groupRef.current?.ownerDocument;
    const active = doc?.activeElement as Node | null | undefined;
    if (active && active !== doc?.body && active !== doc?.documentElement
        && !containsNode(groupRef.current, active)
        && !containsNode(menuRef.current, active)
        && !containsNode(errorRef.current, active)) {
      return;
    }
    const target = markerRef.current ?? triggerRef.current;
    openerRef.current = target;
    target?.focus();
  }, [pinnedLanguage]);

  function dismiss() {
    // Nested native popovers do not restore focus to their own invoker.
    resolveOpener()?.focus();
    menuRef.current?.hidePopover();
  }

  function clearPendingFocusOnExternalBlur(relatedTarget: Node | null) {
    if (!containsNode(groupRef.current, relatedTarget)
        && !containsNode(menuRef.current, relatedTarget)
        && !containsNode(errorRef.current, relatedTarget)) {
      pendingFocus.current = null;
    }
  }

  function choose(key: Lang, focusPinned = false) {
    const request = ++requestSeq.current;
    pendingFocus.current = focusPinned ? { lang: key, request } : null;
    if (failedLang && failedLang !== key) setFailedLang(null);
    if (!isLocaleReady(key)) setLoadingLang(key);
    void setLang(key).then((result) => {
      if (request !== requestSeq.current) return;
      setLoadingLang(null);
      if (result === "applied") {
        setFailedLang(null);
        return;
      }
      if (pendingFocus.current?.request === request) pendingFocus.current = null;
      if (result === "failed") setFailedLang(key);
      else setFailedLang(null);
    });
  }

  function retry(key: Lang) {
    // Retry loses focus as soon as it is disabled. Move it to the language
    // control now so a later Tab still cancels the focus return.
    const extra = extraLanguages.includes(key);
    const target = extra ? markerRef.current ?? triggerRef.current
      : groupRef.current?.querySelector<HTMLButtonElement>(`button[lang="${localeMeta[key].tag}"]`);
    target?.focus();
    choose(key, extra && !pinned);
  }

  return <>
    <span ref={groupRef} className="lr-lang" role="group" aria-label={t("mode.language")}
      aria-busy={loadingLang !== null || undefined}
      onBlur={event => clearPendingFocusOnExternalBlur(event.relatedTarget)}>
      {primaryLanguages.map((key) => (
        <button
          key={key} type="button" lang={localeMeta[key].tag}
          className={lang === key ? "is-selected" : ""}
          aria-label={localeMeta[key].name} aria-pressed={lang === key}
          aria-busy={loadingLang === key || undefined}
          onClick={() => choose(key)}
        >{localeMeta[key].short}</button>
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
              else if (pinnedLanguage) { event.preventDefault(); choose(pinnedLanguage); }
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
    {failedLang && <div ref={errorRef} className="c3-settings-error lr-lang-error"
      onBlur={event => clearPendingFocusOnExternalBlur(event.relatedTarget)}>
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
        choose(key, !pinned);
      }}
      onToggle={event => setOpenedBy(event.newState !== "open" ? null
        : openerRef.current === triggerRef.current ? "more" : "marker")}
      onTab={dismiss}
      onBlur={event => {
        clearPendingFocusOnExternalBlur(event.relatedTarget);
        // Either part of the language shortcut can toggle the native menu.
        if (!containsNode(triggerRef.current?.parentElement, event.relatedTarget) &&
            !containsNode(event.currentTarget, event.relatedTarget)) {
          event.currentTarget.hidePopover();
        }
      }} />
  </>;
}
