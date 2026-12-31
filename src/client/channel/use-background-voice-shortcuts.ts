import { useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { readRoomPreferences, saveRoomPreferences } from "../lib/room-preferences";
import type { NativeVoiceShortcutsReport } from "../native/wire";
import type { BackgroundVoiceShortcuts } from "./app-link";
import type { VoiceToggleAction, VoiceToggleShortcuts } from "./voice-shortcut-binding";

const unbound: VoiceToggleShortcuts = { microphone: null, listening: null };

export function useBackgroundVoiceShortcuts(native: BackgroundVoiceShortcuts | undefined, bindings: VoiceToggleShortcuts,
  sessionId: string | undefined, recording: boolean, onShortcut: (action: VoiceToggleAction) => void) {
  const [enabled, setEnabled] = useState(() => readRoomPreferences("backgroundVoiceShortcuts"));
  // The choice belongs to this site. Only a joined voice session with a chord to register can own the Windows keys.
  const wanted = enabled && Boolean(bindings.microphone || bindings.listening);
  const port = wanted && sessionId ? native : undefined;
  const [lifecycle, setLifecycle] = useState({ frozen: false });
  const awaitingResume = useRef(false);
  // A new voice session waits for an ordered App reply before accepting actions.
  const request = useMemo(() => ({ port, bindings: recording ? unbound : bindings, lifecycle, sessionId }),
    [port, bindings, recording, lifecycle, sessionId]);
  const [response, setResponse] = useState<{ request: typeof request; report?: NativeVoiceShortcutsReport; error?: "in_use" | "failed" }>();
  const current = port && response?.request === request ? response : undefined;
  const report = current?.report;
  const onNativeShortcut = useEffectEvent((action: VoiceToggleAction) => {
    if (!awaitingResume.current && !recording && report?.[action] === "registered") onShortcut(action);
  });

  useLayoutEffect(() => {
    // A page can leave voice while frozen. Keep listening for its resume
    // even if the App connection disappears before the page wakes up.
    if (!enabled) return;
    const suspend = () => {
      awaitingResume.current = true;
      setLifecycle({ frozen: true });
      void port?.configure(null).catch(() => {});
    };
    const resume = () => setLifecycle({ frozen: false });
    const unsubscribe = port?.subscribe(action => onNativeShortcut(action));
    document.addEventListener("freeze", suspend);
    document.addEventListener("resume", resume);
    return () => {
      unsubscribe?.();
      document.removeEventListener("freeze", suspend);
      document.removeEventListener("resume", resume);
      void port?.configure(null).catch(() => {});
    };
  }, [enabled, port]);

  useLayoutEffect(() => {
    if (!request.port || request.lifecycle.frozen) return;
    let live = true;
    void request.port.configure(request.bindings).then(result => {
      if (!live) return;
      awaitingResume.current = false;
      setResponse({ request, report: result });
    }, error => {
      if (!live) return;
      setResponse({ request, error: error instanceof Error && error.message === "voice_shortcuts_in_use" ? "in_use" : "failed" });
    });
    return () => { live = false; };
  }, [request]);

  const enable = (value: boolean) => {
    if (value) setLifecycle({ frozen: false });
    setEnabled(value);
    saveRoomPreferences({ backgroundVoiceShortcuts: value });
  };
  return { available: Boolean(native), enabled, enable, idle: Boolean(native && wanted && !sessionId),
    report, error: current?.error, pending: Boolean(port && !current), recordReady: !port || Boolean(report) || current?.error === "in_use" };
}
