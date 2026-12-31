import { useEffect, useState } from "react";

// Nielsen Norman Group's response-time limits put the limit of attention at ten seconds.
export const LONG_WAIT_MS = 10_000;
/** A lost connection usually mends within the first two attempts, and the second starts within three seconds. Until then
 *  the page keeps its shape: only the controls that need the connection say that it is gone. */
export const BRIEF_LOSS_MS = 3_000;

/** Whether the wait that began at `since` has outlasted that limit. Undefined means nothing is waited for. */
export function useLongWait(since: number | undefined, limit = LONG_WAIT_MS): boolean {
  const [reached, setReached] = useState<number>();
  useEffect(() => {
    if (since === undefined) return;
    const timer = setTimeout(() => setReached(since), Math.max(0, Math.ceil(since + limit - performance.now())));
    return () => clearTimeout(timer);
  }, [since, limit]);
  return since !== undefined && (reached === since || performance.now() - since >= limit);
}
