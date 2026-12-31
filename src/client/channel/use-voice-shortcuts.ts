import { isDocumentActive, onDocumentInactive } from "../ui/document-active";
import { useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { readRoomPreferences, saveRoomPreferences } from "../lib/room-preferences";
import { panelWindowAPI, useSurfaceDocument } from "../ui/panel-window";
import { isComposingOrAltGraph } from "../ui/shortcut-key";
import type { BackgroundVoiceShortcuts } from "./app-link";
import type { ChannelController } from "./types";
import { useBackgroundVoiceShortcuts } from "./use-background-voice-shortcuts";
import {
  matchesVoiceShortcut, releasesVoiceShortcut, voiceShortcutDefaults, voiceShortcutFromEvent, voiceShortcutsWithDefaults,
  voiceShortcutActions, voiceToggleActions, worksOutsidePiik, type VoiceShortcutAction, type VoiceShortcutBinding, type VoiceShortcuts, type VoiceToggleAction,
} from "./voice-shortcut-binding";

function ownsKeyboard(target: EventTarget): boolean {
  // The tool window has its own DOM realm.
  const element = target as HTMLElement;
  return element.nodeType === 1 && (element.isContentEditable
    || Boolean(element.closest("input:not([type=range]), textarea, select, .lr-remote-input-surface, .lr-remote-keyboard, [data-voice-shortcut-recording]")));
}

function focusedInputOwnsKeyboard() {
  return [document, panelWindowAPI(window)?.window?.document].some(owner =>
    owner && isDocumentActive(owner) && owner.activeElement && ownsKeyboard(owner.activeElement));
}

// RegisterHotKey intercepts the chord before the focused editor or remote picture sees it.
function observeInputFocus(changed: () => void) {
  const api = panelWindowAPI(window);
  let panel: Window | null = null;
  const observe = (view: Window) => {
    view.addEventListener("piik-window-activity", changed);
    view.addEventListener("focus", changed, true);
    view.addEventListener("blur", changed, true);
  };
  const forget = (view: Window) => {
    view.removeEventListener("piik-window-activity", changed);
    view.removeEventListener("focus", changed, true);
    view.removeEventListener("blur", changed, true);
  };
  const close = () => {
    if (panel) { forget(panel); panel.removeEventListener("pagehide", close); panel = null; }
    changed();
  };
  const attach = () => {
    close();
    panel = api?.window ?? null;
    if (panel) { observe(panel); panel.addEventListener("pagehide", close); }
    changed();
  };
  observe(window);
  api?.addEventListener("enter", attach);
  attach();
  return () => { forget(window); api?.removeEventListener("enter", attach); close(); };
}

const idle = () => () => {};

const touchInput = "(hover: none) and (pointer: coarse) and (not (any-pointer: fine))";
function observeTouchInput(changed: () => void) {
  const query = window.matchMedia?.(touchInput);
  query?.addEventListener("change", changed);
  return () => query?.removeEventListener("change", changed);
}
const touchOnly = () => window.matchMedia?.(touchInput).matches ?? false;
/** A phone or tablet without a mouse or trackpad: a setting for keys has no use there. */
export const useTouchOnly = () => useSyncExternalStore(observeTouchInput, touchOnly, () => false);

/** Room composition owns one set of handlers; docks and settings share these bindings. */
export function useChannelVoiceShortcuts(channel: ChannelController, ownerDocument?: Document) {
  const joined = channel.state?.voice.some(member => member.sessionId === channel.sessionId) ?? false;
  const sessionId = joined && channel.connection === "connected" ? channel.sessionId ?? undefined : undefined;
  // A focused page can still mute a pending microphone request before joining.
  const pageActive = !!channel.sessionId && (joined || channel.voiceMicrophonePending());
  return useVoiceShortcuts(sessionId, channel.toggleVoiceShortcut, channel.backgroundVoiceShortcuts,
    joined && channel.voiceTransmission.mode === "push" ? channel.talk : undefined, ownerDocument, pageActive);
}

/**
 * Page shortcuts for the voice dock. `talk` is given only in push-to-talk mode: the talk chord then
 * holds it while down, and any key-up of the chord, lost focus, a hidden or frozen page releases it.
 */
export function useVoiceShortcuts(sessionId: string | undefined, toggle: (action: VoiceToggleAction) => boolean,
  native?: BackgroundVoiceShortcuts, talk?: (pressed: boolean) => void, shortcutDocument?: Document,
  pageActive = Boolean(sessionId)) {
  const displayed = useSurfaceDocument();
  const surface = shortcutDocument ?? displayed;
  const mac = typeof navigator !== "undefined" && navigator.platform.startsWith("Mac");
  const [bindings, setBindings] = useState<VoiceShortcuts>(() => voiceShortcutsWithDefaults(mac, readRoomPreferences("voiceShortcuts")));
  const [recording, setRecording] = useState<VoiceShortcutAction | null>(null);
  const [talking, setTalking] = useState(false);
  const held = useRef<{ binding: VoiceShortcutBinding; code: string; talk: (pressed: boolean) => void } | null>(null);
  const pushToTalk = Boolean(talk);
  const [keyboardSeen, setKeyboardSeen] = useState(false);
  const touch = useTouchOnly();
  const hideShortcuts = touch && !keyboardSeen && !native;
  const owned = useSyncExternalStore(native && sessionId ? observeInputFocus : idle, focusedInputOwnsKeyboard, () => false);
  // The App registers only the toggles, so a talk change does not re-register them.
  const toggles = useMemo(() => {
    const registrable = (binding: VoiceShortcutBinding | null) => binding && worksOutsidePiik(binding) ? binding : null;
    return { microphone: registrable(bindings.microphone), listening: registrable(bindings.listening) };
  }, [bindings.microphone, bindings.listening]);
  const background = useBackgroundVoiceShortcuts(native, toggles, sessionId, Boolean(recording) || owned, action => {
    if (!focusedInputOwnsKeyboard()) toggle(action);
  });
  const save = (next: Partial<VoiceShortcuts>) => {
    const stored = { ...readRoomPreferences("voiceShortcuts"), ...next };
    const local = { ...bindings, ...next };
    // A chord must be free both on this page and in the choices another page has saved.
    for (const action of voiceShortcutActions) {
      const chord = next[action];
      if (!chord) continue;
      const duplicate = voiceShortcutActions.find(other => other !== action &&
        (matchesVoiceShortcut(local[other], chord) || matchesVoiceShortcut(stored[other] ?? null, chord)));
      if (duplicate) return duplicate;
    }
    saveRoomPreferences({ voiceShortcuts: stored });
    setBindings(local);
    return undefined;
  };
  const onShortcut = useEffectEvent((event: KeyboardEvent, owner: Document) => {
    if (recording || event.defaultPrevented || isComposingOrAltGraph(event)) return;
    // Tab can leave a focused form control. That navigation reveals a keyboard without taking over its keys.
    if (hideShortcuts && event.isTrusted && event.key === "Tab") setKeyboardSeen(true);
    if (event.composedPath().some(ownsKeyboard)) return;
    const binding = voiceShortcutFromEvent(event);
    if (!binding || (!worksOutsidePiik(binding) && !isDocumentActive(owner))) return;
    if (hideShortcuts && event.isTrusted) setKeyboardSeen(true);
    if (talk && matchesVoiceShortcut(bindings.talk, binding)) {
      event.preventDefault();
      if (!held.current && !event.repeat) {
        held.current = { binding, code: event.code, talk };
        setTalking(true);
        talk(true);
      }
      return;
    }
    const action = voiceToggleActions.find(action => matchesVoiceShortcut(bindings[action], binding));
    if (!action || !pageActive) return;
    // Windows can start delivering a chord before its registration reply reaches the page.
    const appOwned = worksOutsidePiik(binding) && (background.pending || background.report?.[action] === "registered");
    if (event.repeat || appOwned || toggle(action)) event.preventDefault();
  });
  // Key-ups count wherever focus moved, editors included: nothing may keep the microphone open.
  const onRelease = useEffectEvent((event?: KeyboardEvent) => {
    const press = held.current;
    if (!press || event && !releasesVoiceShortcut(press, event)) return;
    held.current = null;
    setTalking(false);
    press.talk(false);
  });
  useEffect(() => {
    if ((!pageActive && !pushToTalk && !hideShortcuts) || !surface) return;
    const owners = new Set([document, surface]);
    function keydown(this: Document, event: KeyboardEvent) { onShortcut(event, this); }
    owners.forEach(owner => owner.addEventListener("keydown", keydown));
    return () => owners.forEach(owner => owner.removeEventListener("keydown", keydown));
  }, [pageActive, surface, pushToTalk, hideShortcuts]);
  useEffect(() => {
    if (!surface || !talk) return;
    const owners = [...new Set([document, surface])];
    const keyup = (event: KeyboardEvent) => onRelease(event.key === "Meta" ? undefined : event);
    const release = () => onRelease();
    // macOS sends no key-up for a key released while Command is down.
    const command = (event: KeyboardEvent) => { if (event.key === "Meta") release(); };
    const inactive = owners.map(owner => onDocumentInactive(owner, release));
    owners.forEach(owner => { owner.addEventListener("keyup", keyup, true); owner.addEventListener("keydown", command, true); owner.addEventListener("freeze", release); });
    return () => {
      owners.forEach(owner => { owner.removeEventListener("keyup", keyup, true); owner.removeEventListener("keydown", command, true); owner.removeEventListener("freeze", release); });
      inactive.forEach(stop => stop());
      release();
    };
  }, [surface, talk]);
  return { bindings, mac, hideShortcuts, save, reset: () => save(voiceShortcutDefaults(mac)), recording, setRecording, background,
    talking: pushToTalk && talking };
}
