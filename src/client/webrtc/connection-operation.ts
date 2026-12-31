import { boundedDiagnosticSample } from "../lib/debug";

// Closing a PeerConnection may leave its operations-chain promises pending.
// The connection owner cancels its waits; late results cannot resume its work.
// https://www.w3.org/TR/webrtc/#dfn-chain-an-asynchronous-operation
export async function waitForConnectionOperation<T>(
  signal: AbortSignal,
  operation: () => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    const result = await Promise.race([operation(), stopped]);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

type StatsSource = RTCPeerConnection | RTCRtpSender | RTCRtpReceiver;
const overdue = new WeakMap<StatsSource, number>();

// getStats cannot be cancelled. Allow one fresh attempt after a missed
// deadline. Count overdue reads only, since healthy observers can overlap.
export async function sampleRtcStats(source: StatsSource): Promise<RTCStatsReport> {
  if ((overdue.get(source) ?? 0) >= 2) throw new Error("RTC statistics still pending");
  const request = source.getStats();
  return boundedDiagnosticSample(request, () => {
    overdue.set(source, (overdue.get(source) ?? 0) + 1);
    const release = () => {
      const remaining = overdue.get(source)! - 1;
      if (remaining) overdue.set(source, remaining);
      else overdue.delete(source);
    };
    void request.then(release, release);
  });
}
