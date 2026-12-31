import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { actionFailureCode } from "../lib/action-failure";

export type ClosedFormSuccess = "common.saved" | "room.chat.historyPurged" | "room.create.createdUncached" | "channel.backupControls.siteRestored" | "channel.backupControls.roomRestored" | "channel.backupControls.roomRestoredWithoutFiles";
export type ClosedFormOutcome = (target: string, error: unknown, success?: ClosedFormSuccess) => void;

/** `closed` names what the action changes: its failure, and the success it words, then reach the page once the surface has closed. */
export type SettingsAction = <T>(work: (signal: AbortSignal) => Promise<T>, onSuccess?: (value: T) => void,
  closed?: { target: string; success?(value: T): ClosedFormSuccess | undefined }) => Promise<void>;

/** Pending stays in Session; only this open surface, for its current owner, receives its action result. `report` is the
    page's as it was when the action started, so a late result never reaches the next person's page. */
export function useSettingsAction(open = true, owner?: unknown, report?: ClosedFormOutcome): { error: string | null; run: SettingsAction; clearError(): void } {
  const [error, setError] = useState<string | null>(null);
  const lifetime = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    lifetime.current = open ? new AbortController() : null;
    setError(null);
    return () => { lifetime.current?.abort(); lifetime.current = null; };
  }, [open, owner]);
  const run: SettingsAction = useCallback(async (work, onSuccess, closed) => {
    const current = lifetime.current;
    if (!current) return;
    setError(null);
    try {
      const result = await work(current.signal);
      if (lifetime.current === current) onSuccess?.(result);
      else {
        const success = closed?.success?.(result);
        if (success) report?.(closed!.target, undefined, success);
      }
    } catch (error) {
      if (lifetime.current === current) {
        const failure = actionFailureCode(error);
        if (failure) setError(failure);
      } else if (closed) report?.(closed.target, error);
    }
  }, [report]);
  return { error, run, clearError: () => setError(null) };
}

type ActionFailure = { code: string; label?: string; group?: string; retry(): Promise<void> };

/** A surface owns keyed results; optional rows limit them to entities still present. */
export function useKeyedSettingsAction(owner: string, rows?: readonly { id: string }[]): {
  errors: ReadonlyMap<string, ActionFailure>;
  run(key: string, work: () => Promise<unknown>, label?: string, group?: string): Promise<void>;
  clearError(key: string): void;
} {
  const [errors, setErrors] = useState<ReadonlyMap<string, ActionFailure>>(new Map());
  const lifetime = useRef<object | null>(null);
  useLayoutEffect(() => {
    lifetime.current = {};
    setErrors(new Map());
    return () => { lifetime.current = null; };
  }, [owner]);
  const visible = useRef({ rows, errors });
  useLayoutEffect(() => {
    visible.current = { rows, errors };
    if (!rows || !errors.size) return;
    setErrors(previous => {
      const retained = Array.from(previous).filter(([key]) => rows.some(row => row.id === key));
      return retained.length === previous.size ? previous : new Map(retained);
    });
  }, [rows, errors]);
  const clearError = useCallback((key: string) => setErrors(previous => {
    if (!previous.has(key)) return previous;
    const next = new Map(previous);
    next.delete(key);
    return next;
  }), []);
  const run = useCallback(async function attempt(key: string, work: () => Promise<unknown>, label?: string, group?: string): Promise<void> {
    const current = lifetime.current;
    if (!current) return;
    // A retry can have a new operation ID. It supersedes only failures the
    // user had already seen, never results from concurrent attempts.
    const earlier = group ? [...visible.current.errors].filter(([, failure]) => failure.group === group) : [];
    if (!group) clearError(key);
    const isCurrent = () => lifetime.current === current && (visible.current.rows?.some(row => row.id === key) ?? true);
    let failure: string | null = null;
    try { await work(); }
    catch (error) {
      failure = actionFailureCode(error);
      if (!failure) return;
    }
    if (!isCurrent() || (!failure && !earlier.length)) return;
    setErrors(previous => {
      const next = new Map(previous);
      for (const [id, item] of earlier) if (next.get(id) === item) next.delete(id);
      if (failure) next.set(key, { code: failure, label, group, retry: async () => {
        if (isCurrent()) await attempt(key, work, label, group);
      } });
      return next;
    });
  }, [clearError]);
  return { errors, run, clearError };
}
