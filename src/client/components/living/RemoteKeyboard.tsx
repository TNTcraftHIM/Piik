import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useTouchOnly } from "../../channel/use-voice-shortcuts";
import type { RemoteInputEvent } from "../../remote-control/input-session";
import { remoteTextFits, type RemoteInputState } from "../../remote-control/protocol";
import { RemoteKeyboardPresses } from "../../remote-control/keyboard";
import { readRoomPreferences, saveRoomPreferences, REMOTE_KEYBOARD_PAGES, type RoomPreferences } from "../../lib/room-preferences";
import { onDocumentInactive } from "../../ui/document-active";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { useLayer } from "../../ui/layer-history";
import { isDismissKey } from "../../ui/shortcut-key";
import { panelWindowAPI, SurfaceDocument, usePanelWindow } from "../../ui/panel-window";
import { navigateTabs } from "../../ui/tab-navigation";
import { DisclosureSummary, Btn, Chip, SwitchItem } from "./primitives";
import { ARROW_KEYS, NAVIGATION_KEYS, useRemoteKeys, type RemoteKey } from "./remote-keys";
import { RemoteShortcutSelect } from "./RemoteShortcutSelect";
import "./floating-panel.css";

type Page = RoomPreferences["keyboardPage"];
const PAGES = REMOTE_KEYBOARD_PAGES;

// The local input owns IME composition. Committed text and physical keys use
// their existing input operations, without clipboard access or another channel.
export function RemoteKeyboard({ input, close, inputSurface, touch, platform, onSurfaceChange, releaseKey, onReleaseKeyChange, allowText = true }: {
  input: (event: RemoteInputEvent) => void; close: () => void;
  touch: boolean;
  inputSurface?: RefObject<HTMLElement | null>;
  platform: RemoteInputState["platform"];
  onSurfaceChange?: (owner: Document) => void;
  releaseKey: number; onReleaseKeyChange: (key: number) => void;
  allowText?: boolean;
}) {
  const { t } = useCopy();
  const id = useId();
  const touchOnly = useTouchOnly();
  const mac = platform === "darwin";
  const command = mac ? "MetaLeft" : "ControlLeft";
  const { modifiers: modifiersKeys, rows: keyRows, editing, named, keyName } = useRemoteKeys(platform);
  const shortcuts = [
    [`${mac ? "Cmd" : "Ctrl"}+A`, "ControlA", [command, "KeyA"]],
    [`${mac ? "Cmd" : "Ctrl"}+C`, "ControlC", [command, "KeyC"]],
    [`${mac ? "Cmd" : "Ctrl"}+V`, "ControlV", [command, "KeyV"]],
    ...(platform === "windows" ? [["Win", "MetaLeft", ["MetaLeft"]], ["Win+Space", "InputLanguage", ["MetaLeft", "Space"]]] as const
      : mac ? [["Ctrl+Space", "InputLanguage", ["ControlLeft", "Space"]], ["Cmd+`", "SwitchWindow", ["MetaLeft", "Backquote"]]] as const : []),
    [`${mac ? "Cmd" : "Alt"}+Tab`, mac ? "SwitchApp" : "SwitchWindow", [mac ? "MetaLeft" : "AltLeft", "Tab"]],
  ] as const;
  const [page, setPage] = useState<Page>(() => readRoomPreferences("keyboardPage"));
  const pages = PAGES;
  const pageLabels = { letters: "ABC", symbols: "123", functions: "Fn", text: t("remote.keys.text") };
  const [text, setText] = useState("");
  const [modifiers, setModifiers] = useState<string[]>([]);
  const [combineKeys, setCombineKeys] = useState(() => readRoomPreferences("combineKeys"));
  const composing = useRef(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const textTooLong = !remoteTextFits(text);
  const panel = useRef<HTMLElement>(null);
  const panelWindow = usePanelWindow(true, onSurfaceChange);
  const owner = panelWindow.surfaceDocument ?? document;
  const dismiss = () => { if (panelWindow.detached) owner.defaultView?.close(); else close(); };
  useLayer(true, dismiss, false, owner);
  const presses = useMemo(() => new RemoteKeyboardPresses(input), [input]);
  const reset = useCallback(() => { presses.reset(); setModifiers([]); }, [presses]);
  useEffect(() => {
    panel.current?.focus({ preventScroll: true });
    const picture = inputSurface?.current;
    const stopListening = onDocumentInactive(owner, reset);
    reset();
    if (picture?.ownerDocument === owner) picture.addEventListener("focusout", reset);
    return () => {
      stopListening();
      picture?.removeEventListener("focusout", reset);
      presses.reset();
    };
  }, [presses, owner, inputSurface, reset]);
  useEffect(() => {
    if (owner !== document) owner.title = t("remote.keyboard");
  }, [owner, t]);
  const rows = page === "text" ? [] : keyRows[page];

  const releaseModifiers = () => {
    modifiersKeys.forEach((_, index) => presses.up(-2 - index));
    setModifiers([]);
  };

  const key = ([label, code, shifted]: RemoteKey) => {
    const caption = shifted && modifiers.includes("ShiftLeft") ? shifted : label;
    return <button key={code} type="button" className="lr-chip"
      data-key={code} aria-label={keyName(caption, code)}
      onPointerDown={event => {
        if (event.button !== 0) return;
        event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId);
        presses.down(event.pointerId, [...modifiers, code], !modifiersKeys.some(([, value]) => value === code));
      }}
      onPointerUp={event => { presses.up(event.pointerId); releaseModifiers(); }}
      onPointerCancel={reset}
      onLostPointerCapture={event => { presses.up(event.pointerId); releaseModifiers(); }}
      onClick={event => {
        if (event.detail === 0) { presses.tap([...modifiers, code]); releaseModifiers(); }
      }}>
      {caption}
    </button>;
  };

  const modifier = ([label, code]: RemoteKey, index: number) => <span className="lr-remote-modifier-key" key={code}>
    {combineKeys ? <Chip title={keyName(label, code)} selected={modifiers.includes(code)} onClick={() => {
      const selected = modifiers.includes(code);
      if (selected) presses.up(-2 - index);
      else presses.down(-2 - index, [code], false);
      setModifiers(current => selected ? current.filter(item => item !== code) : [...current, code]);
    }}>{label}</Chip> : key([label, code])}
  </span>;

  const navigation = <div className="lr-remote-navigation">
    <div className={`lr-remote-key-row lr-remote-navigation-actions${page === "functions" ? " is-editing" : page === "text" ? " is-text" : ""}`}>
      {(page === "functions" ? editing
        : [...NAVIGATION_KEYS, ...(page === "text" ? [["⌫", "Backspace"], ["↵", "Enter"]] : [])]).map(item => key(item as RemoteKey))}
    </div>
    <div className="lr-remote-key-row lr-remote-arrows">{ARROW_KEYS.map(key)}</div>
  </div>;

  const keyboard = <SurfaceDocument.Provider value={owner}><section ref={panel} tabIndex={-1} className="lr-remote-keyboard" aria-label={t("remote.keyboard")}
    onBlur={event => {
      if (event.currentTarget.contains(event.relatedTarget) || inputSurface?.current?.contains(event.relatedTarget)) return;
      reset();
    }}
    onContextMenu={event => { if ((event.target as Element).closest("button")) event.preventDefault(); }}
    onKeyDown={event => {
      event.stopPropagation();
      if (isDismissKey(event.nativeEvent)) {
        event.preventDefault(); dismiss();
      }
    }} onKeyUp={event => event.stopPropagation()}>
    <div className="lr-remote-panel-header">
      <strong><Glyph name="keyboard" size={18} />{t("remote.keyboard")}</strong>
      {!panelWindow.detached && <>
        {panelWindowAPI(window) && <Btn icon="pip" size="compact" quiet className="lr-popover-close"
          title="floating.detach" textTooltip hintPlace="below" disabled={panelWindow.opening}
          onClick={() => { reset(); void panelWindow.open(); }} />}
        <Btn icon="x" size="compact" quiet textTooltip className="lr-popover-close" title="common.close" onClick={close} />
      </>}
    </div>
    {panelWindow.failed && <p className="lr-floating-note c3-settings-error" role="alert">{t("floating.detachFailed")}</p>}
    <div className="lr-toggle lr-remote-key-pages" role="tablist" aria-label={t("remote.keyPages")}
      style={{ "--lr-segments": pages.length, "--lr-selected-index": pages.indexOf(page) } as CSSProperties}
      onKeyDown={navigateTabs}>
      {pages.map(value => <button key={value} type="button" role="tab" id={`${id}-${value}`}
        className={page === value ? "is-selected" : undefined} aria-selected={page === value}
        aria-controls={`${id}-panel`} tabIndex={page === value ? 0 : -1}
        aria-label={named(pageLabels[value], t(`remote.keys.${value}`))} onClick={() => {
          reset(); setPage(value); saveRoomPreferences({ keyboardPage: value });
        }}>
        {pageLabels[value]}
      </button>)}
    </div>
    <div id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${page}`}>
    {page !== "text" ? <>
      <div className={`lr-remote-key-layout is-${page}`}>
        {rows.map((row, index) => <div className="lr-remote-key-row" key={index}>
          {index === 2 && page !== "functions" && modifier(modifiersKeys[3], 3)}{row.map(key)}{index === 2 && page !== "functions" && key(["⌫", "Backspace"])}
        </div>)}
      </div>
      {page === "functions" && <div className="lr-remote-key-row">{NAVIGATION_KEYS.map(key)}{mac && key(["Caps", "CapsLock"])}{modifier(modifiersKeys[3], 3)}{key(["⌫", "Backspace"])}</div>}
      <div className="lr-remote-key-row lr-remote-bottom-row">
        {modifiersKeys.slice(0, 3).map(modifier)}{key(["␣", "Space"])}{key(["↵", "Enter"])}
      </div>
      {navigation}
      <SwitchItem label={t("remote.combinationMode")} checked={combineKeys}
        description={t(combineKeys ? "remote.combinationHelp" : "remote.keyboardHelp")} onChange={checked => {
          reset(); setCombineKeys(checked);
          saveRoomPreferences({ combineKeys: checked });
        }} />
    </> : <>
      <form className="lr-remote-text-entry" onSubmit={event => {
        event.preventDefault();
        if (composing.current) return;
        input({ type: "text", text }); setText(""); editor.current?.focus();
      }}>
        <div className="lr-input lr-remote-text-field">
          <textarea ref={editor} rows={4} value={text}
            aria-label={t("remote.text")} placeholder={t("remote.text")} autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false}
            aria-invalid={textTooLong || undefined}
            aria-describedby={`${id}-text-help`}
            enterKeyHint="enter" onChange={event => setText(event.target.value)}
            onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={() => { composing.current = false; }}
          />
          <div className="lr-remote-text-actions">
            <Btn icon="send" cap="remote.typeText" title="remote.sendText" size="compact" tone="primary" type="submit" disabled={!allowText || !text || textTooLong} />
          </div>
        </div>
        {textTooLong ? <p id={`${id}-text-help`} className="c3-settings-error" role="alert">{t("remote.textTooLong")}</p> : <p id={`${id}-text-help`}>{t(allowText ? "remote.textHelp" : "remote.textShared")}</p>}
      </form>
      {navigation}
      <div className="lr-remote-keys lr-remote-shortcuts">
        {shortcuts.map(([label, name, codes]) => <button key={name} type="button" className="lr-chip"
          aria-label={named(label, t(`remote.key.${name}`))} onClick={() => presses.tap(codes)}>{label}</button>)}
      </div>
    </>}
    </div>
    {!touchOnly && <details className="lr-remote-keyboard-settings" onFocusCapture={reset}>
      <DisclosureSummary aria-label={t("remote.localSettings")}>
        {t("remote.localSettings")}
      </DisclosureSummary>
      <div className="lr-remote-settings-fields">
        <RemoteShortcutSelect value={releaseKey} onChange={onReleaseKeyChange} mac={navigator.platform.startsWith("Mac")} />
      </div>
    </details>}
    {touch && <p>{t("remote.touchHelp")}</p>}
  </section></SurfaceDocument.Provider>;
  return <span ref={panelWindow.slot} style={{ display: "contents" }}>
    {panelWindow.container && createPortal(keyboard, panelWindow.container)}
  </span>;
}
