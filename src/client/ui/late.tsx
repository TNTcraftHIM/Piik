import { useEffect, useSyncExternalStore, type ComponentType } from "react";
import { debugError } from "../lib/debug";

interface LateState { failed: boolean; retry(): void }

/** Own the import once per module. Its views can open during a background
 *  download, between render and subscription, or after another view closed. */
export function lateModule<T extends object>(load: () => Promise<T>) {
  let value: T | "failed" | undefined;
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
  function view<P extends object>(select: (module: T) => ComponentType<P>, Waiting: ComponentType<P & LateState>) {
    return function Late(props: P) {
      const module = useSyncExternalStore(subscribe, read, read);
      useEffect(() => { void preload(); }, []);
      if (!module || module === "failed") return <Waiting {...props} failed={module === "failed"} retry={preload} />;
      const Surface = select(module);
      return <Surface {...props} />;
    };
  }
  return { view, preload };
}

export function late<P extends object>(load: () => Promise<ComponentType<P>>, Waiting: ComponentType<P & LateState>) {
  const module = lateModule(load);
  return Object.assign(module.view(surface => surface, Waiting), { preload: module.preload });
}

/** Stop scheduling new work when the page loses its session. */
export async function loadLateSurfaces(surfaces: readonly { preload(): Promise<void> }[], signal?: AbortSignal) {
  for (const surface of surfaces) {
    if (signal?.aborted) break;
    await surface.preload();
  }
}
