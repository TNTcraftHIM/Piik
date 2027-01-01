import { useEffect, useSyncExternalStore, type ComponentType } from "react";
import { debugError } from "../lib/debug";

/** What stands in for a surface whose code has not arrived. */
export interface LateState { failed: boolean; retry(): void }

/** One in-flight import serves both a background load and an explicit open.
 *  A surface can finish between render and subscription, or after dismissal. */
export function late<P extends object>(load: () => Promise<ComponentType<P>>, Waiting: ComponentType<P & LateState>) {
  let value: ComponentType<P> | "failed" | undefined;
  let pending: Promise<void> | undefined;
  const listeners = new Set<() => void>();
  const subscribe = (notify: () => void) => {
    listeners.add(notify);
    return () => { listeners.delete(notify); };
  };
  const read = () => value;
  const publish = (next: typeof value) => {
    value = next;
    for (const notify of listeners) notify();
  };
  const preload = () => {
    if (pending) return pending;
    pending = load().then(publish, error => {
      pending = undefined;
      debugError("page", "late-surface-failed", error);
      publish("failed");
    });
    if (value === "failed") publish(undefined);
    return pending;
  };
  function Late(props: P) {
    const Surface = useSyncExternalStore(subscribe, read, read);
    useEffect(() => { void preload(); }, []);
    return Surface && Surface !== "failed"
      ? <Surface {...props} />
      : <Waiting {...props} failed={Surface === "failed"} retry={preload} />;
  }
  return Object.assign(Late, { preload });
}

/** Stop scheduling new work when the page loses its session. */
export async function loadLateSurfaces(surfaces: readonly { preload(): Promise<void> }[], signal?: AbortSignal) {
  for (const surface of surfaces) {
    if (signal?.aborted) break;
    await surface.preload();
  }
}
