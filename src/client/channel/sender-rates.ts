import { sampleRtcStats, waitForConnectionOperation } from "../webrtc/connection-operation";
import type { ChannelPair, ChannelPublication } from "./protocol";

/** Only uninterrupted delivery to another participant can establish an uplink limit. */
export function externalScreenCopies(publications: readonly ChannelPublication[], local: ReadonlySet<string>) {
  const active = new Set(publications.filter(p => p.kind === "screen" && !p.paused).map(p => p.id));
  return (flow: ChannelPair["outgoing"][number]) => flow.selected && !flow.presentation &&
    !local.has(flow.id) && active.has(flow.publicationId);
}

export interface SenderRates {
  paths: Record<string, { availableBps?: number; sentBps?: number }>;
  outputs: Record<string, number>;
  copyCosts: Record<string, number>;
  /** Live output generations with RTP already sent on this counter generation. */
  sentOutputs: string[];
}

export interface RateSender {
  readonly sender: RTCRtpSender;
  readonly source: MediaStreamTrack;
  readonly track: MediaStreamTrack | null;
  readonly lifetime: AbortSignal;
}

type FlowSenders = ReadonlyMap<string, readonly RateSender[]>;
type Counter = { timestamp: number; bytes: number | undefined };
type Counters = Map<string, Counter>;

export interface SenderRateSample {
  path: { id: string; availableBps: number | undefined; counters: Counters };
  outputs: Map<string, { senders: readonly RateSender[]; counters: Counters; video: Counters; continued?: boolean }>;
}

function rate(value: unknown): number | undefined {
  if (typeof value !== "number" || value < 0) return;
  const rounded = Math.round(value);
  return Number.isSafeInteger(rounded) ? rounded : undefined;
}

function bytes(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function counterRate(current: Counters, previous: Counters | undefined): number | undefined {
  if (!previous || !current.size || current.size !== previous.size) return;
  let total = 0;
  for (const [id, now] of current) {
    const before = previous.get(id);
    const bps = deltaRate(now, before);
    if (bps === undefined) return;
    total += bps;
  }
  return rate(total);
}

function deltaRate(now: Counter, before: Counter | undefined): number | undefined {
  if (before?.bytes === undefined || now.bytes === undefined || now.bytes < before.bytes
    || !(now.timestamp > before.timestamp) || !Number.isFinite(before.timestamp) || !Number.isFinite(now.timestamp)) return;
  return (now.bytes - before.bytes) * 8_000 / (now.timestamp - before.timestamp);
}

function sameSenders(before: readonly RateSender[], current: readonly RateSender[]): boolean {
  return before.length === current.length && before.every(value => !value.lifetime.aborted && value.track?.readyState === "live"
    && current.some(sender => value.sender === sender.sender && value.source === sender.source
      && value.track === sender.track && value.lifetime === sender.lifetime));
}

export async function sampleSenderRates(pc: RTCPeerConnection, flows: FlowSenders): Promise<SenderRateSample | undefined | null> {
  const [report, scoped] = await Promise.all([
    sampleRtcStats(pc).catch(() => null),
    Promise.all([...flows].map(async ([flowId, senders]) => {
      const reports = await Promise.all(senders.map(async ({ sender, track, lifetime }) => {
        if (track?.readyState !== "live") return;
        return waitForConnectionOperation(lifetime, () => sampleRtcStats(sender)).catch(() => undefined);
      }));
      return { flowId, senders, reports };
    })),
  ]);
  if (report === null) return null;

  let path: SenderRateSample["path"] | undefined;
  let transportId: string | undefined;
  for (const row of report.values()) {
    if (row.type !== "transport" || row.dtlsState === "closed" || row.dtlsState === "failed") continue;
    const candidate = report.get(row.selectedCandidatePairId);
    if (candidate?.type !== "candidate-pair" || candidate.state !== "succeeded") continue;
    // Each Piik connection uses max-bundle. Multiple active paths yield no estimate.
    if (path) return;
    transportId = row.id;
    path = {
      id: JSON.stringify([row.id, candidate.id, row.selectedCandidatePairChanges]),
      availableBps: rate(candidate.availableOutgoingBitrate),
      counters: new Map(),
    };
  }
  if (!path) return;

  // The estimate covers RTP. Include every outbound RTP stream on this
  // transport, with retransmissions already included in bytesSent.
  const outbound = new Map<string, { key: string; counter: Counter }>();
  for (const row of report.values()) {
    if (row.type !== "outbound-rtp" || row.transportId !== transportId) continue;
    const payload = bytes(row.bytesSent);
    const header = row.headerBytesSent === undefined ? 0 : bytes(row.headerBytesSent);
    const key = JSON.stringify([row.id, row.ssrc, row.rid, row.codecId, row.headerBytesSent !== undefined]);
    const counter = { timestamp: row.timestamp, bytes: payload === undefined || header === undefined ? undefined : bytes(payload + header) };
    outbound.set(row.id, { key, counter });
    path.counters.set(key, counter);
  }

  const outputs: SenderRateSample["outputs"] = new Map();
  for (const { flowId, senders, reports } of scoped) {
    const counters: Counters = new Map();
    const video: Counters = new Map();
    // Sender stats select the actual RTP streams, including simulcast and source audio.
    // Read those same rows in the full report so outputs and path load use one interval.
    const complete = reports.every((senderReport, index) => {
      if (!senderReport) return false;
      let hasRtp = false;
      for (const selected of senderReport.values()) {
        if (selected.type !== "outbound-rtp") continue;
        const row = outbound.get(selected.id);
        if (!row) return false;
        hasRtp = true;
        counters.set(row.key, row.counter);
        if (senders[index].source.kind === "video") video.set(row.key, row.counter);
      }
      return hasRtp;
    });
    if (complete && counters.size) outputs.set(flowId, { senders, counters, video });
  }
  return { path, outputs };
}

export function appendSenderRates(rates: SenderRates, pairId: string, current: SenderRateSample,
  previous: SenderRateSample | undefined, flows: FlowSenders): void {
  const sentBps = current.path.id === previous?.path.id ? counterRate(current.path.counters, previous.path.counters) : undefined;
  const path: SenderRates["paths"][string] = {};
  if (current.path.availableBps !== undefined) path.availableBps = current.path.availableBps;
  if (sentBps !== undefined) path.sentBps = sentBps;
  rates.paths[pairId] = path;
  for (const [id, next] of current.outputs) {
    const senders = flows.get(id);
    if (!senders || !sameSenders(next.senders, senders)) {
      current.outputs.delete(id);
      continue;
    }
    const before = previous?.outputs.get(id);
    if (!before || !sameSenders(before.senders, senders)) continue;
    // The same flow can have new senders even if its video track or RTP counters survive.
    next.continued = true;
    if (sentBps === undefined) continue;
    const bps = counterRate(next.counters, before.counters);
    if (bps === undefined) continue;
    const videoBps = counterRate(next.video, before.video);
    if (videoBps === undefined) continue;
    if (videoBps > 0) rates.outputs[id] = bps;
    if ([...next.video.values()].some(counter => (counter.bytes ?? 0) > 0)) rates.sentOutputs.push(id);
  }
}
