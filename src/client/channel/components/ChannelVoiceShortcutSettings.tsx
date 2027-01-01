import { useEffect, useId, useState, type KeyboardEvent } from "react";
import { DisclosureSummary, Btn, SwitchItem } from "../../components/living/primitives";
import { Tooltip } from "../../components/living/Tooltip";
import { useCopy } from "../../ui/copy";
import { useSurfaceDocument } from "../../ui/panel-window";
import { isComposingOrAltGraph } from "../../ui/shortcut-key";
import "./channel-settings-dialog.css";
import type { useVoiceShortcuts } from "../use-voice-shortcuts";
import {
  voiceShortcutActions, voiceShortcutFromEvent, voiceShortcutLabel,
  type VoiceShortcutAction,
} from "../voice-shortcut-binding";

const modifiers = new Set(["Control", "Alt", "Shift", "Meta"]);

export function ChannelVoiceShortcutSettings({ pushToTalk, bindings, mac, save, reset, recording, setRecording, background }:
  { pushToTalk: boolean } & ReturnType<typeof useVoiceShortcuts>) {
  const { t } = useCopy();
  const surface = useSurfaceDocument();
  const id = useId();
  const [feedback, setFeedback] = useState<{ duplicate: VoiceShortcutAction } | "unsupported" | null>(null);
  const actionName = (action: VoiceShortcutAction) =>
    t(action === "microphone" ? "host.device.microphone" : action === "listening" ? "voice.listening" : "voice.mode.push");
  const finish = () => { setRecording(null); setFeedback(null); };
  useEffect(() => {
    const view = surface?.defaultView;
    view?.addEventListener("blur", finish);
    return () => {
      view?.removeEventListener("blur", finish);
      setRecording(null);
    };
  }, [surface, setRecording]);

  const record = (event: KeyboardEvent<HTMLSpanElement>, action: VoiceShortcutAction) => {
    if (event.defaultPrevented || recording !== action || event.key === "Tab" || isComposingOrAltGraph(event.nativeEvent)) return;
    event.preventDefault();
    if (event.repeat || modifiers.has(event.key)) return;
    if (event.key === "Escape") { finish(); return; }
    if (!background.recordReady) return;
    const binding = voiceShortcutFromEvent(event.nativeEvent);
    if (!binding) { setFeedback("unsupported"); return; }
    // A hidden talk binding still owns its chord, so the message names it.
    const duplicate = save({ [action]: binding });
    if (duplicate) { setFeedback({ duplicate }); return; }
    finish();
  };

  const backgroundStatus = background.error === "in_use" ? "voice.shortcuts.backgroundInUse"
    : background.error ? "voice.shortcuts.backgroundFailed"
      : background.pending && !recording ? "voice.shortcuts.backgroundPending"
        : background.idle && !recording ? "voice.shortcuts.backgroundIdle" : undefined;
  const hasBackgroundBinding = background.report?.microphone === "registered" || background.report?.listening === "registered";

  return <details className="c3-voice-shortcuts c3-settings-details" open={pushToTalk || undefined}
    onToggle={event => { if (event.target === event.currentTarget && !event.currentTarget.open) finish(); }}>
    <DisclosureSummary id={id}>{t("voice.shortcuts.title")}</DisclosureSummary>
    <div className="c3-voice-shortcuts-body">
    {background.available && <SwitchItem checked={background.enabled} onChange={background.enable} label={t("voice.shortcuts.background")} />}
    <header>
      <p role="status" className={background.error ? "c3-settings-error" : undefined}>{backgroundStatus ? t(backgroundStatus) : hasBackgroundBinding || recording ? "" : t("voice.shortcuts.scope")}</p>
      <Btn icon="refresh" title="voice.shortcuts.reset" textTooltip quiet size="compact" onClick={reset} />
    </header>
    {voiceShortcutActions.filter(action => action !== "talk" || pushToTalk).map(action => {
      const name = actionName(action);
      const binding = bindings[action];
      const native = action === "talk" ? undefined : background.report?.[action];
      const editing = recording === action;
      const current = binding ? voiceShortcutLabel(binding, mac) : t("voice.shortcuts.unbound");
      const editLabel = t("voice.shortcuts.edit", { action: name, shortcut: current });
      const buttonId = `${id}-${action}`;
      return <div className="lr-capture-device c3-voice-shortcut-row" key={action}>
        <span>{name}</span>
        <div className="lr-capture-device-controls">
          {binding ? <kbd>{current}</kbd> : <small>{current}</small>}
          <span onKeyDown={event => record(event, action)} onBlur={finish} data-voice-shortcut-recording={editing || undefined}>
            <Tooltip text={editLabel} disabled={editing}>
              <Btn id={buttonId} icon="keyboard" title={{ text: editLabel }} quiet size="compact"
                pressed={editing} onClick={() => {
                  surface?.getElementById(buttonId)?.focus(); setFeedback(null); setRecording(action);
                }} />
            </Tooltip>
          </span>
          <Btn icon="x" title={{ text: t("voice.shortcuts.clear", { action: name }) }} textTooltip quiet size="compact"
            disabled={!binding} onClick={() => save({ [action]: null })} />
        </div>
        <p role="status" className={editing && (background.recordReady ? feedback : background.error) ? "c3-settings-error" : undefined}>{editing ? !background.recordReady
          ? t(background.error ? "voice.shortcuts.backgroundPauseFailed" : "voice.shortcuts.backgroundPausing")
          : feedback === "unsupported" ? t("voice.shortcuts.unsupported")
            : feedback && feedback.duplicate === "talk" && !pushToTalk ? t("voice.shortcuts.talkInUse")
            : feedback ? t("voice.shortcuts.duplicate", { action: actionName(feedback.duplicate) }) : t("voice.shortcuts.record")
          : recording ? ""
            : native === "registered" ? t("voice.shortcuts.backgroundBindingRegistered")
              : native && native !== "unbound" ? t("voice.shortcuts.backgroundBindingUnavailable")
                // The App takes no key pressed alone and no held one; both stay with the focused page.
                : binding && hasBackgroundBinding ? t("voice.shortcuts.scope") : ""}</p>
      </div>;
    })}
    </div>
  </details>;
}
