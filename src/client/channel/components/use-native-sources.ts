import { useCallback, useEffect, useRef, useState } from "react";
import type { NativeSourceList } from "../../components/living/NativeSourceList";
import type { NativeCaptureSources } from "../app-link";
import type { ChannelController } from "../types";

export type NativeSources = Exclude<NativeSourceList, { kind: "ready" }> | ({ kind: "ready" } & NativeCaptureSources);

const loading: NativeSources = { kind: "loading", appDetected: true };

/**
 * The App's capture sources for one share, asked for while its source picker is open, or its settings card is open on an
 * App capture or on a share not yet running. Only the current request's answer is kept, loading while it runs: a new
 * request, a change of which surface needs them, an App disconnect or unmounting aborts the request and drops its answer,
 * so no answer outlives the App connection that gave it. Without one, loading, unavailable and browser are read at render
 * from the connection and the surfaces. The picker reports the App connection unavailable only once it has lost one,
 * until it closes; a picker opened without the App offers the browser's own sources. A refresh asks even while the App
 * is disconnected, which links it, and its loading is read first so the retry shows it is working until the linked App
 * lists its sources.
 */
export function useNativeSources({ appConnected, nativeSources }: Pick<ChannelController, "appConnected" | "nativeSources">,
  picker: boolean, settings: boolean): { sources: NativeSources; refresh(): void } {
  const request = useRef<AbortController | null>(null);
  const [answer, setAnswer] = useState<NativeSources | null>(null);
  const [lost, setLost] = useState(false);
  const refresh = useCallback(() => {
    request.current?.abort();
    const current = request.current = new AbortController();
    setAnswer(loading);
    void nativeSources(current.signal).then(result => {
      if (!current.signal.aborted) setAnswer({ kind: "ready", ...result });
    }, error => {
      if (current.signal.aborted) return;
      if (error instanceof DOMException && error.name === "AbortError") {
        setAnswer({ kind: "unavailable" });
        return;
      }
      const code = error instanceof Error ? error.message : "";
      setAnswer(code === "app_disconnected" || code === "app_context_changed" ? { kind: "unavailable" } : { kind: "failed", error: code });
    });
  }, [nativeSources]);
  useEffect(() => {
    if (appConnected && (picker || settings)) refresh();
    if (!picker) setLost(false);
    return () => {
      request.current?.abort();
      setAnswer(null);
      if (appConnected && picker) setLost(true);
    };
  }, [appConnected, picker, settings, refresh]);
  // Without the App, an answer still held means this picker asked one: the connection that just dropped, until the effect
  // drops its answer, or a retry.
  const sources: NativeSources = answer?.kind === "loading" ? answer
    : appConnected && (picker || settings) ? answer ?? loading
    : !appConnected && picker && (lost || answer) ? { kind: "unavailable" } : { kind: "browser" };
  return { sources, refresh };
}
