import { useEffect, useState } from "react";

/** Show only whole seconds remaining on a monotonic deadline. Wake on the next visible change. */
export function useCountdown(deadline?: number, now = performance.now()): number {
  const seconds = deadline === undefined ? 0 : Math.max(0, Math.ceil((deadline - now) / 1000));
  const [tick, refresh] = useState(0);
  useEffect(() => {
    if (!seconds || deadline === undefined) return;
    const next = deadline - (seconds - 1) * 1000;
    const timer = setTimeout(() => refresh(n => n + 1), Math.max(1, Math.ceil(next - performance.now())));
    return () => clearTimeout(timer);
  }, [deadline, seconds, tick]);
  return seconds;
}
