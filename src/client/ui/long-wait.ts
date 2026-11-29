import { useEffect, useState } from "react";

// Nielsen Norman Group's response-time limits put the limit of attention at ten seconds.
export const LONG_WAIT_MS = 10_000;

/** Whether the wait that began at `since` has outlasted that limit. Undefined means nothing is waited for. */
export function useLongWait(since: number | undefined): boolean {
  const [reached, setReached] = useState<number>();
  useEffect(() => {
    if (since === undefined) return;
    const timer = setTimeout(() => setReached(since), Math.max(0, Math.ceil(since + LONG_WAIT_MS - performance.now())));
    return () => clearTimeout(timer);
  }, [since]);
  return since !== undefined && (reached === since || performance.now() - since >= LONG_WAIT_MS);
}
