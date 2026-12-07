import {
  EMPTY_METRICS,
  type ConnectionMetrics,
} from "../types";
import { packetLossPercentFromDeltas } from "../../shared/packet-loss";
import { debugRtcFailure, debugRtcStats } from "../lib/debug-webrtc";
import { senderCaptureTrack } from "../media/sender-video-track";

export const RTC_STATS_SAMPLE_MS = 1_000;

type StatsRecord = Record<string, unknown> & {
  id: string;
  type: string;
  timestamp: number;
};

type QualityLimitationDurations = Record<
  "none" | "bandwidth" | "cpu" | "other",
  number
>;

export interface StatsAccumulator {
  mediaId: string | null;
  codecId: string | null;
  ssrc: number | null;
  trackIdentifier: string | null;
  lossSourceId: string | null;
  bytes: number | null;
  frames: number | null;
  timestamp: number | null;
  previousTotalEncodeTime: number | null;
  previousTotalDecodeTime: number | null;
  previousPacketsReceived: number | null;
  previousPacketsLost: number | null;
  previousFramesDropped: number | null;
  previousFreezeCount: number | null;
  previousTotalFreezesDuration: number | null;
  previousPauseCount: number | null;
  previousTotalPausesDuration: number | null;
  previousVideoJitterBufferDelay: number | null;
  previousVideoJitterBufferEmittedCount: number | null;
  previousQualityLimitationDurations: QualityLimitationDurations | null;
  audioMediaId: string | null;
  audioCodecId: string | null;
  audioSsrc: number | null;
  audioTrackIdentifier: string | null;
  audioLossSourceId: string | null;
  audioBytes: number | null;
  audioTimestamp: number | null;
  previousAudioPacketsReceived: number | null;
  previousAudioPacketsLost: number | null;
  previousAudioJitterBufferDelay: number | null;
  previousAudioJitterBufferEmittedCount: number | null;
  previousAudioTotalSamplesReceived: number | null;
  previousAudioConcealedSamples: number | null;
  previousAudioConcealmentEvents: number | null;
}

export interface StatsMediaSelector {
  kind?: "audio" | "video";
  trackIdentifier: string | null;
  rtpStatsId?: string;
  rid?: string | null;
  audioTrackIdentifier?: string | null;
}

export function captureMetrics(
  track: MediaStreamTrack,
): Pick<
  ConnectionMetrics,
  "captureWidth" | "captureHeight" | "captureFramesPerSecond"
> {
  const settings = senderCaptureTrack(track).getSettings();
  const finite = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) ? value : null;
  return {
    captureWidth: finite(settings.width),
    captureHeight: finite(settings.height),
    captureFramesPerSecond: finite(settings.frameRate),
  };
}

export function createStatsAccumulator(): StatsAccumulator {
  return {
    mediaId: null,
    codecId: null,
    ssrc: null,
    trackIdentifier: null,
    lossSourceId: null,
    bytes: null,
    frames: null,
    timestamp: null,
    previousTotalEncodeTime: null,
    previousTotalDecodeTime: null,
    previousPacketsReceived: null,
    previousPacketsLost: null,
    previousFramesDropped: null,
    previousFreezeCount: null,
    previousTotalFreezesDuration: null,
    previousPauseCount: null,
    previousTotalPausesDuration: null,
    previousVideoJitterBufferDelay: null,
    previousVideoJitterBufferEmittedCount: null,
    previousQualityLimitationDurations: null,
    audioMediaId: null,
    audioCodecId: null,
    audioSsrc: null,
    audioTrackIdentifier: null,
    audioLossSourceId: null,
    audioBytes: null,
    audioTimestamp: null,
    previousAudioPacketsReceived: null,
    previousAudioPacketsLost: null,
    previousAudioJitterBufferDelay: null,
    previousAudioJitterBufferEmittedCount: null,
    previousAudioTotalSamplesReceived: null,
    previousAudioConcealedSamples: null,
    previousAudioConcealmentEvents: null,
  };
}

// RTCP defines fractionLost over the receiver's own report interval, which is
// longer than a local sample. What the receiver last reported stands until its
// next report, like the jitter and round-trip time read from the same record.
function remotePacketLossPercent(
  report: StatsRecord | null,
  sameSource: boolean,
): number | null {
  const fraction = numberValue(report, "fractionLost");
  return sameSource && fraction !== null && fraction >= 0 && fraction <= 1
    ? fraction * 100 : null;
}

function intervalDelta(
  current: number | null,
  previous: number | null,
  hasInterval: boolean,
): number | null {
  if (
    !hasInterval ||
    current === null ||
    previous === null ||
    current < previous
  ) {
    return null;
  }
  return current - previous;
}

function intervalAverageMs(
  totalTime: number | null,
  previousTotalTime: number | null,
  frames: number | null,
  previousFrames: number | null,
): number | null {
  if (
    totalTime === null ||
    previousTotalTime === null ||
    frames === null ||
    previousFrames === null
  ) {
    return null;
  }

  const frameDelta = frames - previousFrames;
  const timeDelta = totalTime - previousTotalTime;
  return frameDelta > 0 && timeDelta >= 0
    ? (timeDelta / frameDelta) * 1_000
    : null;
}

function percentOfInterval(
  partDelta: number | null,
  totalDelta: number | null,
): number | null {
  if (
    partDelta === null ||
    totalDelta === null ||
    totalDelta <= 0 ||
    partDelta > totalDelta
  ) {
    return null;
  }
  return (partDelta / totalDelta) * 100;
}

function numberValue(record: StatsRecord | null, key: string): number | null {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringValue(record: StatsRecord | null, key: string): string | null {
  const value = record?.[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function qualityLimitationDurationsValue(
  record: StatsRecord | null,
): QualityLimitationDurations | null {
  const value = record?.qualityLimitationDurations;
  if (!value || typeof value !== "object") {
    return null;
  }
  const durations = value as Record<string, unknown>;
  const result = {} as QualityLimitationDurations;
  for (const reason of ["none", "bandwidth", "cpu", "other"] as const) {
    const duration = durations[reason];
    if (typeof duration !== "number" || !Number.isFinite(duration) || duration < 0) {
      return null;
    }
    result[reason] = duration;
  }
  return result;
}

/** A sender's outbound video at one reading, kept to measure the next window from. */
export type OutboundDurations = {
  timestamp: number;
  rows: ReadonlyMap<string, { durations: QualityLimitationDurations; timestamp: number }>;
};

/**
 * What a sender vouches for the time between two of its readings, in whole
 * milliseconds: through all of it the network held the picture below what the
 * encoder had to send, or through all of it did not.
 */
export type LimitedWindow = [from: number, to: number, limited: boolean];

/** A reading that also closes a limited window. */
export type OutboundLimitation = OutboundDurations & {
  /** Whether the sender's allocation was under its ceiling at this reading. */
  held: boolean | null;
  /** The window this reading closed. */
  window: LimitedWindow | null;
};

/**
 * What the encoder says reduced a sender's picture through the whole time
 * between two of its readings, by the durations its report accumulates.
 * `told` is false where the readings cannot tell, as at a first reading, a
 * reason that changed within the window, or a Browser that does not report the
 * limitation. `target` sums what the report gives its encodings.
 */
function outboundWindow(report: RTCStatsReport, previous: OutboundDurations | undefined) {
  const rows = new Map<string, { durations: QualityLimitationDurations; timestamp: number }>();
  const reduced = new Set<string>();
  let senders = 0;
  let told = true;
  let target = 0;
  let timestamp = 0;
  report.forEach((row: StatsRecord) => {
    if (row.type !== "outbound-rtp" || row.kind !== "video" || row.active === false) {
      return;
    }
    senders += 1;
    timestamp = Math.max(timestamp, row.timestamp);
    const durations = qualityLimitationDurationsValue(row);
    if (durations) {
      rows.set(row.id, { durations, timestamp: row.timestamp });
    }
    const before = previous?.rows.get(row.id);
    const reason = stringValue(row, "qualityLimitationReason");
    const state = nativeEdgeQualityState(
      reason,
      durations,
      before?.durations ?? null,
      !!before && row.timestamp > before.timestamp,
    );
    if (state === "unknown") {
      told = false;
    } else if (state === "degraded") {
      reduced.add(reason!);
    }
    target += typeof row.targetBitrate === "number" ? row.targetBitrate : Number.NaN;
  });
  return { senders, told, reduced, target, reading: { timestamp, rows } };
}

/**
 * The window between two readings of a sender. It is limited where the encoder
 * reduced the picture for bandwidth through the whole of it and the sender's
 * allocation was under its ceiling at both ends: `under` says so from the
 * target the report gives. A reduction at the ceiling is the sharer's own
 * setting, and one for CPU is the encoder's: both are clear. There is no
 * window where the readings cannot tell, or the allocation crossed the ceiling.
 */
export function bandwidthLimited(
  report: RTCStatsReport,
  previous: OutboundLimitation | undefined,
  under: (target: number) => boolean | null,
): { window: LimitedWindow | null; sample: OutboundLimitation | undefined } {
  const { senders, told, reduced, target, reading } = outboundWindow(report, previous);
  if (!senders) {
    return { window: null, sample: undefined };
  }
  // The same report read again closes no other window.
  if (reading.timestamp === previous?.timestamp) {
    return { window: previous.window, sample: previous };
  }
  const held = under(target);
  const limited =
    !previous || !told ? null : !reduced.has("bandwidth") ? false : held === null || held !== previous.held ? null : held;
  const window: LimitedWindow | null =
    previous && limited !== null ? [Math.round(previous.timestamp), Math.round(reading.timestamp), limited] : null;
  return { window, sample: { ...reading, held, window } };
}

/**
 * Whether the encoder held the picture down for its own load through the whole
 * time between two readings of a sender. Null where the readings cannot tell.
 */
export function encoderLoaded(
  report: RTCStatsReport,
  previous: OutboundDurations | undefined,
): { loaded: boolean | null; reading: OutboundDurations | undefined } {
  const { told, reduced, reading } = outboundWindow(report, previous);
  return reading.rows.size
    ? { loaded: told ? reduced.has("cpu") : null, reading }
    : { loaded: null, reading: undefined };
}

function nativeEdgeQualityState(
  reason: string | null,
  current: QualityLimitationDurations | null,
  previous: QualityLimitationDurations | null,
  hasInterval: boolean,
): ConnectionMetrics["nativeEdgeQualityState"] {
  if (!hasInterval || !current || !previous) {
    return "unknown";
  }
  const deltas = {} as QualityLimitationDurations;
  for (const key of ["none", "bandwidth", "cpu", "other"] as const) {
    if (current[key] < previous[key]) {
      return "unknown";
    }
    deltas[key] = current[key] - previous[key];
  }
  if (
    reason === "none" &&
    deltas.none > 0 &&
    deltas.bandwidth === 0 &&
    deltas.cpu === 0 &&
    deltas.other === 0
  ) {
    return "healthy";
  }
  if (
    (reason === "bandwidth" || reason === "cpu") &&
    deltas[reason] > 0 &&
    deltas.none === 0 &&
    deltas.other === 0 &&
    deltas[reason === "bandwidth" ? "cpu" : "bandwidth"] === 0
  ) {
    return "degraded";
  }
  return "unknown";
}

function booleanValue(record: StatsRecord | null, key: string): boolean | null {
  const value = record?.[key];
  return typeof value === "boolean" ? value : null;
}

function getRecord(report: RTCStatsReport, id: string | null): StatsRecord | null {
  if (!id) {
    return null;
  }
  return (report.get(id) as StatsRecord | undefined) ?? null;
}

function mediaTrackIdentifier(
  report: RTCStatsReport,
  media: StatsRecord,
  direction: "send" | "receive",
): string | null {
  if (direction === "receive") {
    return stringValue(media, "trackIdentifier");
  }
  const source = mediaSourceRecord(report, media);
  return stringValue(source, "trackIdentifier");
}

export function mediaSourceRecord(
  report: RTCStatsReport,
  media: StatsRecord | null,
): StatsRecord | null {
  if (!media || media.type !== "outbound-rtp" || media.isRemote === true) return null;
  if (media.mediaSourceId !== undefined) {
    const source = getRecord(report, stringValue(media, "mediaSourceId"));
    return source?.type === "media-source" ? source : null;
  }
  if (media.kind !== "video" && media.kind !== "audio") return null;
  // Some browsers omit the link. Infer it only for one sender and one source
  // of the same kind; stale/multiple senders or sources remain ambiguous.
  const senders: StatsRecord[] = [];
  const sources: StatsRecord[] = [];
  report.forEach((raw) => {
    const record = raw as StatsRecord;
    if (record.kind !== media.kind) return;
    if (record.type === "outbound-rtp" && record.isRemote !== true) senders.push(record);
    if (record.type === "media-source") sources.push(record);
  });
  return senders.length === 1 && senders[0]!.id === media.id && sources.length === 1
    ? sources[0]!
    : null;
}

function mediaRecords(
  report: RTCStatsReport,
  direction: "send" | "receive",
  selector: StatsMediaSelector | null,
  kind: "audio" | "video" = "video",
): StatsRecord[] {
  const expectedType = direction === "send" ? "outbound-rtp" : "inbound-rtp";
  const isExpectedMedia = (record: StatsRecord): boolean =>
    record.type === expectedType &&
    record.kind === kind &&
    record.isRemote !== true;

  const candidates: StatsRecord[] = [];
  report.forEach((raw) => {
    const record = raw as StatsRecord;
    if (isExpectedMedia(record)) {
      candidates.push(record);
    }
  });
  const selectedTrackIdentifier = selector?.trackIdentifier ?? null;
  const selectedRid = selector?.rid ?? null;
  return candidates.filter(
    (candidate) =>
      (!selector?.rtpStatsId || candidate.id === selector.rtpStatsId) &&
      (selectedTrackIdentifier === null ||
        mediaTrackIdentifier(report, candidate, direction) ===
          selectedTrackIdentifier) &&
      (selectedRid === null || stringValue(candidate, "rid") === selectedRid),
  );
}

function mediaRecord(
  report: RTCStatsReport,
  direction: "send" | "receive",
  selector: StatsMediaSelector | null,
  kind: "audio" | "video" = "video",
): StatsRecord | null {
  const candidates = mediaRecords(report, direction, selector, kind);
  return candidates.length === 1 ? candidates[0]! : null;
}

export function decodedVideoFrameSamples(
  report: RTCStatsReport,
  selector: StatsMediaSelector | null = null,
  expected?: { mid: string; formats: ReadonlyArray<{ mimeType: string; payloadType: number }> },
): Array<{ id: string; framesDecoded: number | null }> {
  const samples = mediaRecords(report, "receive", selector);
  // The format a section receives is one of those it negotiated, and which one is the sender's choice.
  const accepted = expected ? samples.filter(record => {
    const codec = linkedMediaCodec(report, record, transportRecord(report, record), "video");
    const mimeType = stringValue(codec, "mimeType")?.toLowerCase(), payloadType = numberValue(codec, "payloadType");
    return stringValue(record, "mid") === expected.mid
      && expected.formats.some(format => format.mimeType.toLowerCase() === mimeType && format.payloadType === payloadType);
  }) : samples;
  return accepted.map(record => ({
    id: record.id, framesDecoded: numberValue(record, "framesDecoded"),
  }));
}

function transportRecord(
  report: RTCStatsReport,
  media: StatsRecord | null,
): StatsRecord | null {
  const referenced = getRecord(report, stringValue(media, "transportId"));
  return referenced?.type === "transport" ? referenced : null;
}

function selectedCandidatePair(
  report: RTCStatsReport,
  transport: StatsRecord | null,
): StatsRecord | null {
  if (!transport) {
    return null;
  }
  const candidatePairs: StatsRecord[] = [];
  report.forEach((raw) => {
    const record = raw as StatsRecord;
    if (record.type === "candidate-pair") {
      candidatePairs.push(record);
    }
  });

  const pairId = stringValue(transport, "selectedCandidatePairId");
  if (pairId) {
    const referenced = getRecord(report, pairId);
    return referenced?.type === "candidate-pair" &&
      stringValue(referenced, "transportId") === transport.id
      ? referenced
      : null;
  }
  const selected = candidatePairs.filter(
    (pair) =>
      stringValue(pair, "transportId") === transport.id &&
      pair.state === "succeeded" &&
      (pair.nominated === true || pair.selected === true),
  );
  return selected.length === 1 ? selected[0]! : null;
}

function linkedRemoteInbound(
  report: RTCStatsReport,
  outbound: StatsRecord | null,
  kind: "audio" | "video" = "video",
): StatsRecord | null {
  const remote = getRecord(report, stringValue(outbound, "remoteId"));
  return remote?.type === "remote-inbound-rtp" && remote.kind === kind
    ? remote
    : null;
}

function linkedMediaCodec(
  report: RTCStatsReport,
  media: StatsRecord | null,
  transport: StatsRecord | null,
  kind: "audio" | "video",
): StatsRecord | null {
  const codec = getRecord(report, stringValue(media, "codecId"));
  const mimeType = stringValue(codec, "mimeType");
  return codec?.type === "codec" &&
    transport !== null &&
    stringValue(codec, "transportId") === transport.id &&
    mimeType !== null &&
    new RegExp(`^${kind}\\/[A-Za-z0-9.+-]+$`, "i").test(mimeType)
    ? codec
    : null;
}

function scalabilityModeValue(media: StatsRecord | null): string | null {
  const value = stringValue(media, "scalabilityMode");
  return value && /^[A-Za-z0-9_-]+$/.test(value) ? value : null;
}

export async function collectConnectionMetrics(
  connection: RTCPeerConnection,
  direction: "send" | "receive",
  previous: StatsAccumulator,
  selector: StatsMediaSelector | null = null,
): Promise<ConnectionMetrics> {
  try {
    const report = await connection.getStats();
    debugRtcStats(connection, report);
    return collectConnectionMetricsFromReport(report, direction, previous, selector);
  } catch (error) {
    debugRtcFailure(connection, error);
    throw error;
  }
}

/** One track can have several RTP layers on a connection carrying other media. */
export function collectTrackConnectionMetrics(
  report: RTCStatsReport,
  direction: "send" | "receive",
  previous: Map<string, StatsAccumulator>,
  selector: StatsMediaSelector,
): ConnectionMetrics[] {
  const kind = selector.kind ?? "video";
  const records = mediaRecords(report, direction, selector, kind);
  const audio = companionAudioRecord(report, direction, selector.audioTrackIdentifier ?? null);
  const current = new Set(records.map(record => record.id));
  if (audio) current.add(audio.id);
  for (const id of previous.keys()) if (!current.has(id)) previous.delete(id);

  // Sample the source sound once even when no video RTP row can display it.
  const audioMetrics = audio ? collectAudioMetrics(report, direction,
    rtpAccumulator(previous, audio), audio, kind === "video" ? records[0] ?? null : null) : undefined;
  if (kind === "video" && !records.length && audio && audioMetrics) {
    // Source sound can arrive before the first picture. Keep that measured
    // stream visible without presenting its bytes or loss as video evidence.
    const sound = collectMediaMetrics(report, direction, rtpAccumulator(previous, audio), "audio", audio);
    return [{ ...EMPTY_METRICS, ...audioMetrics, sampleTimestampMs: sound.sampleTimestampMs,
      sampleWindowMs: sound.sampleWindowMs, rtpStatsId: sound.rtpStatsId,
      rttMs: sound.rttMs, availableOutgoingKbps: sound.availableOutgoingKbps }];
  }
  return records.map((record, index) => collectMediaMetrics(report, direction,
    rtpAccumulator(previous, record), kind, record, index === 0 ? audioMetrics : undefined));
}

function rtpAccumulator(previous: Map<string, StatsAccumulator>, record: StatsRecord): StatsAccumulator {
  let accumulator = previous.get(record.id);
  if (!accumulator) previous.set(record.id, accumulator = createStatsAccumulator());
  return accumulator;
}

export function collectConnectionMetricsFromReport(
  report: RTCStatsReport,
  direction: "send" | "receive",
  previous: StatsAccumulator,
  selector: StatsMediaSelector | null = null,
): ConnectionMetrics {
  const kind = selector?.kind ?? "video";
  const media = mediaRecord(report, direction, selector, kind);
  const audio = companionAudioRecord(report, direction, selector?.audioTrackIdentifier);
  const audioMetrics = collectAudioMetrics(report, direction, previous, audio, kind === "video" ? media : null);
  return collectMediaMetrics(report, direction, previous, kind, media, audioMetrics);
}

function collectMediaMetrics(
  report: RTCStatsReport,
  direction: "send" | "receive",
  previous: StatsAccumulator,
  kind: "audio" | "video",
  media: StatsRecord | null,
  audioMetrics?: ReturnType<typeof collectAudioMetrics>,
): ConnectionMetrics {
  const transport = transportRecord(report, media);
  let pair = selectedCandidatePair(report, transport);
  const localCandidate = getRecord(
    report,
    stringValue(pair, "localCandidateId"),
  );
  const remoteCandidate = getRecord(
    report,
    stringValue(pair, "remoteCandidateId"),
  );
  if (
    localCandidate?.type !== "local-candidate" ||
    remoteCandidate?.type !== "remote-candidate"
  ) {
    pair = null;
  }
  const mediaId = media?.id ?? null;
  const codecId = stringValue(media, "codecId");
  const ssrc = numberValue(media, "ssrc");
  const trackIdentifier = media
    ? mediaTrackIdentifier(report, media, direction)
    : null;
  const remoteInbound =
    direction === "send" ? linkedRemoteInbound(report, media, kind) : null;
  const lossSource = direction === "send" ? remoteInbound : media;
  const lossSourceId = lossSource?.id ?? null;
  const sameMedia =
    mediaId !== null &&
    mediaId === previous.mediaId &&
    codecId === previous.codecId &&
    ssrc === previous.ssrc &&
    trackIdentifier === previous.trackIdentifier;
  const sameLossSource =
    sameMedia &&
    lossSourceId !== null &&
    lossSourceId === previous.lossSourceId;
  const bytesKey = direction === "send" ? "bytesSent" : "bytesReceived";
  const bytes = numberValue(media, bytesKey);
  const framesKey = direction === "send" ? "framesEncoded" : "framesDecoded";
  const frames = numberValue(media, framesKey);
  const timestamp = numberValue(media, "timestamp");
  const framesEncoded = numberValue(media, "framesEncoded");
  const framesDecoded = numberValue(media, "framesDecoded");
  const packetsReceived = numberValue(lossSource, "packetsReceived");
  const packetsLost = numberValue(lossSource, "packetsLost");
  const totalEncodeTime = numberValue(media, "totalEncodeTime");
  const totalDecodeTime = numberValue(media, "totalDecodeTime");
  const framesDropped = numberValue(media, "framesDropped");
  const freezeCount = numberValue(media, "freezeCount");
  const totalFreezesDuration = numberValue(media, "totalFreezesDuration");
  const pauseCount = numberValue(media, "pauseCount");
  const totalPausesDuration = numberValue(media, "totalPausesDuration");
  const videoJitterBufferDelay = numberValue(media, "jitterBufferDelay");
  const videoJitterBufferEmittedCount = numberValue(
    media,
    "jitterBufferEmittedCount",
  );
  const qualityLimitationReason = stringValue(
    media,
    "qualityLimitationReason",
  );
  const qualityLimitationDurations = qualityLimitationDurationsValue(media);
  let bitrateKbps: number | null = null;
  let derivedFps: number | null = null;
  const sampleWindowMs =
    sameMedia &&
    timestamp !== null &&
    previous.timestamp !== null &&
    timestamp > previous.timestamp
      ? timestamp - previous.timestamp
      : null;

  if (sampleWindowMs !== null) {
    const elapsedSeconds = sampleWindowMs / 1_000;
    if (bytes !== null && previous.bytes !== null && bytes >= previous.bytes) {
      bitrateKbps = ((bytes - previous.bytes) * 8) / elapsedSeconds / 1_000;
    }
    if (
      frames !== null &&
      previous.frames !== null &&
      frames >= previous.frames
    ) {
      derivedFps = (frames - previous.frames) / elapsedSeconds;
    }
  }
  const intervalEncodeMs =
    direction === "send"
      ? intervalAverageMs(
          totalEncodeTime,
          sampleWindowMs !== null ? previous.previousTotalEncodeTime : null,
          framesEncoded,
          sampleWindowMs !== null ? previous.frames : null,
        )
      : null;
  const intervalFramesEncoded =
    direction === "send"
      ? intervalDelta(framesEncoded, previous.frames, sampleWindowMs !== null)
      : null;
  const intervalDecodeMs =
    direction === "receive"
      ? intervalAverageMs(
          totalDecodeTime,
          sampleWindowMs !== null ? previous.previousTotalDecodeTime : null,
          framesDecoded,
          sampleWindowMs !== null ? previous.frames : null,
        )
      : null;
  const lossPacketsReceivedDelta = intervalDelta(
    packetsReceived,
    previous.previousPacketsReceived,
    sampleWindowMs !== null && sameLossSource,
  );
  const intervalPacketsReceived =
    direction === "receive" ? lossPacketsReceivedDelta : null;
  const intervalPacketsLost = intervalDelta(
    packetsLost,
    previous.previousPacketsLost,
    sampleWindowMs !== null && sameLossSource,
  );
  const senderPacketLossPercent = direction === "send"
    ? remotePacketLossPercent(remoteInbound, sameLossSource)
    : null;
  const intervalFramesDecoded =
    direction === "receive"
      ? intervalDelta(
          framesDecoded,
          previous.frames,
          sampleWindowMs !== null,
        )
      : null;
  const intervalFramesDropped = intervalDelta(
    framesDropped,
    previous.previousFramesDropped,
    sampleWindowMs !== null,
  );
  const intervalFreezeCount = intervalDelta(
    freezeCount,
    previous.previousFreezeCount,
    sampleWindowMs !== null,
  );
  const freezeDurationDelta = intervalDelta(
    totalFreezesDuration,
    previous.previousTotalFreezesDuration,
    sampleWindowMs !== null,
  );
  const intervalPauseCount =
    direction === "receive"
      ? intervalDelta(
          pauseCount,
          previous.previousPauseCount,
          sampleWindowMs !== null,
        )
      : null;
  const pauseDurationDelta =
    direction === "receive"
      ? intervalDelta(
          totalPausesDuration,
          previous.previousTotalPausesDuration,
          sampleWindowMs !== null,
        )
      : null;
  const videoJitterBufferDelayMs =
    kind === "video" && direction === "receive" && sampleWindowMs !== null
      ? intervalAverageMs(
          videoJitterBufferDelay,
          previous.previousVideoJitterBufferDelay,
          videoJitterBufferEmittedCount,
          previous.previousVideoJitterBufferEmittedCount,
        )
      : null;
  const currentNativeEdgeQualityState = nativeEdgeQualityState(
    qualityLimitationReason,
    qualityLimitationDurations,
    previous.previousQualityLimitationDurations,
    sampleWindowMs !== null,
  );
  previous.mediaId = mediaId;
  previous.codecId = codecId;
  previous.ssrc = ssrc;
  previous.trackIdentifier = trackIdentifier;
  previous.lossSourceId = lossSourceId;
  previous.bytes = bytes;
  previous.frames = frames;
  previous.timestamp = timestamp;
  previous.previousTotalEncodeTime = totalEncodeTime;
  previous.previousTotalDecodeTime = totalDecodeTime;
  previous.previousPacketsReceived = packetsReceived;
  previous.previousPacketsLost = packetsLost;
  previous.previousFramesDropped = framesDropped;
  previous.previousFreezeCount = freezeCount;
  previous.previousTotalFreezesDuration = totalFreezesDuration;
  previous.previousPauseCount = pauseCount;
  previous.previousTotalPausesDuration = totalPausesDuration;
  previous.previousVideoJitterBufferDelay = videoJitterBufferDelay;
  previous.previousVideoJitterBufferEmittedCount =
    videoJitterBufferEmittedCount;
  previous.previousQualityLimitationDurations = qualityLimitationDurations;

  const linkedCodec = linkedMediaCodec(report, media, transport, "video");
  const mediaSource =
    direction === "send" ? mediaSourceRecord(report, media) : null;
  const width = numberValue(media, "frameWidth");
  const height = numberValue(media, "frameHeight");
  return {
    ...EMPTY_METRICS,
    sampleTimestampMs: timestamp,
    sampleWindowMs,
    rtpStatsId: mediaId,
    rtpSsrc: ssrc,
    trackIdentifier,
    rttMs:
      numberValue(pair, "currentRoundTripTime") !== null
        ? numberValue(pair, "currentRoundTripTime")! * 1_000
        : numberValue(remoteInbound, "roundTripTime") !== null
          ? numberValue(remoteInbound, "roundTripTime")! * 1_000
          : null,
    bitrateKbps,
    availableOutgoingKbps:
      numberValue(pair, "availableOutgoingBitrate") !== null
        ? numberValue(pair, "availableOutgoingBitrate")! / 1_000
        : null,
    mediaSourceFramesPerSecond: numberValue(mediaSource, "framesPerSecond"),
    framesPerSecond: numberValue(media, "framesPerSecond") ?? derivedFps,
    frameWidth: width,
    frameHeight: height,
    resolution: width !== null && height !== null ? `${width}x${height}` : null,
    intervalPacketsReceived,
    intervalPacketsLost,
    packetLossPercent:
      direction === "send"
        ? senderPacketLossPercent
        : packetLossPercentFromDeltas(
            lossPacketsReceivedDelta,
            intervalPacketsLost,
          ),
    jitterMs:
      numberValue(direction === "send" ? remoteInbound : media, "jitter") !== null
        ? numberValue(direction === "send" ? remoteInbound : media, "jitter")! *
          1_000
        : null,
    intervalFramesDecoded,
    intervalFramesDropped,
    intervalFreezeCount,
    intervalFreezeDurationMs:
      freezeDurationDelta === null ? null : freezeDurationDelta * 1_000,
    intervalPauseCount,
    intervalPauseDurationMs:
      pauseDurationDelta === null ? null : pauseDurationDelta * 1_000,
    codec: stringValue(linkedCodec, "mimeType"),
    videoJitterBufferDelayMs,
    ...audioMetrics,
    scalabilityMode:
      direction === "send" ? scalabilityModeValue(media) : null,
    encoderImplementation: stringValue(media, "encoderImplementation"),
    powerEfficientEncoder: booleanValue(media, "powerEfficientEncoder"),
    intervalFramesEncoded,
    intervalEncodeMs,
    intervalDecodeMs,
    qualityLimitationReason,
    nativeEdgeQualityState: currentNativeEdgeQualityState,
  };
}

function companionAudioRecord(
  report: RTCStatsReport,
  direction: "send" | "receive",
  trackIdentifier: string | null | undefined,
): StatsRecord | null {
  return trackIdentifier === null ? null : mediaRecord(report, direction,
    trackIdentifier === undefined ? null : { trackIdentifier }, "audio");
}

function collectAudioMetrics(
  report: RTCStatsReport,
  direction: "send" | "receive",
  previous: StatsAccumulator,
  audio: StatsRecord | null,
  video: StatsRecord | null,
) {
  const audioTransport = transportRecord(report, audio);
  const audioRemoteInbound =
    direction === "send"
      ? linkedRemoteInbound(report, audio, "audio")
      : null;
  const audioLossSource = direction === "send" ? audioRemoteInbound : audio;
  const audioMediaId = audio?.id ?? null;
  const audioCodecId = stringValue(audio, "codecId");
  const audioSsrc = numberValue(audio, "ssrc");
  const audioTrackIdentifier = audio
    ? mediaTrackIdentifier(report, audio, direction)
    : null;
  const audioLossSourceId = audioLossSource?.id ?? null;
  const sameAudio =
    audioMediaId !== null &&
    audioMediaId === previous.audioMediaId &&
    audioCodecId === previous.audioCodecId &&
    audioSsrc === previous.audioSsrc &&
    audioTrackIdentifier === previous.audioTrackIdentifier;
  const sameAudioLossSource =
    sameAudio &&
    audioLossSourceId !== null &&
    audioLossSourceId === previous.audioLossSourceId;
  const audioBytes = numberValue(
    audio,
    direction === "send" ? "bytesSent" : "bytesReceived",
  );
  const audioTimestamp = numberValue(audio, "timestamp");
  const audioSampleWindowMs =
    sameAudio &&
    audioTimestamp !== null &&
    previous.audioTimestamp !== null &&
    audioTimestamp > previous.audioTimestamp
      ? audioTimestamp - previous.audioTimestamp
      : null;
  const audioSenderPacketLossPercent = direction === "send"
    ? remotePacketLossPercent(audioRemoteInbound, sameAudioLossSource)
    : null;
  const audioPacketsReceived = numberValue(audioLossSource, "packetsReceived");
  const audioPacketsLost = numberValue(audioLossSource, "packetsLost");
  const audioJitterBufferDelay = numberValue(audio, "jitterBufferDelay");
  const audioJitterBufferEmittedCount = numberValue(
    audio,
    "jitterBufferEmittedCount",
  );
  const audioTotalSamplesReceived = numberValue(audio, "totalSamplesReceived");
  const audioConcealedSamples = numberValue(audio, "concealedSamples");
  const audioConcealmentEvents = numberValue(audio, "concealmentEvents");
  const audioPacketsReceivedDelta = intervalDelta(
    audioPacketsReceived,
    previous.previousAudioPacketsReceived,
    audioSampleWindowMs !== null && sameAudioLossSource,
  );
  const audioPacketsLostDelta = intervalDelta(
    audioPacketsLost,
    previous.previousAudioPacketsLost,
    audioSampleWindowMs !== null && sameAudioLossSource,
  );
  const audioBitrateKbps =
    audioSampleWindowMs !== null &&
    audioBytes !== null &&
    previous.audioBytes !== null &&
    audioBytes >= previous.audioBytes
      ? ((audioBytes - previous.audioBytes) * 8) / audioSampleWindowMs
      : null;
  const audioJitterBufferDelayMs =
    direction === "receive" && audioSampleWindowMs !== null
      ? intervalAverageMs(
          audioJitterBufferDelay,
          previous.previousAudioJitterBufferDelay,
          audioJitterBufferEmittedCount,
          previous.previousAudioJitterBufferEmittedCount,
        )
      : null;
  const intervalAudioTotalSamplesReceived = intervalDelta(
    audioTotalSamplesReceived,
    previous.previousAudioTotalSamplesReceived,
    direction === "receive" && audioSampleWindowMs !== null,
  );
  const intervalAudioConcealedSamples = intervalDelta(
    audioConcealedSamples,
    previous.previousAudioConcealedSamples,
    direction === "receive" && audioSampleWindowMs !== null,
  );
  const intervalAudioConcealmentEvents = intervalDelta(
    audioConcealmentEvents,
    previous.previousAudioConcealmentEvents,
    direction === "receive" && audioSampleWindowMs !== null,
  );
  const videoEstimatedPlayoutTimestamp = numberValue(
    video,
    "estimatedPlayoutTimestamp",
  );
  const audioEstimatedPlayoutTimestamp = numberValue(
    audio,
    "estimatedPlayoutTimestamp",
  );
  const audioVideoPlayoutDeltaMs =
    direction === "receive" &&
    videoEstimatedPlayoutTimestamp !== null &&
    audioEstimatedPlayoutTimestamp !== null
      ? audioEstimatedPlayoutTimestamp - videoEstimatedPlayoutTimestamp
      : null;
  previous.audioMediaId = audioMediaId;
  previous.audioCodecId = audioCodecId;
  previous.audioSsrc = audioSsrc;
  previous.audioTrackIdentifier = audioTrackIdentifier;
  previous.audioLossSourceId = audioLossSourceId;
  previous.audioBytes = audioBytes;
  previous.audioTimestamp = audioTimestamp;
  previous.previousAudioPacketsReceived = audioPacketsReceived;
  previous.previousAudioPacketsLost = audioPacketsLost;
  previous.previousAudioJitterBufferDelay = audioJitterBufferDelay;
  previous.previousAudioJitterBufferEmittedCount =
    audioJitterBufferEmittedCount;
  previous.previousAudioTotalSamplesReceived = audioTotalSamplesReceived;
  previous.previousAudioConcealedSamples = audioConcealedSamples;
  previous.previousAudioConcealmentEvents = audioConcealmentEvents;
  const linkedAudioCodec = linkedMediaCodec(
    report,
    audio,
    audioTransport,
    "audio",
  );
  return {
    audioBitrateKbps,
    audioPacketLossPercent: direction === "send" ? audioSenderPacketLossPercent
      : packetLossPercentFromDeltas(audioPacketsReceivedDelta, audioPacketsLostDelta),
    audioJitterMs:
      numberValue(audioLossSource, "jitter") !== null
        ? numberValue(audioLossSource, "jitter")! * 1_000
        : null,
    audioVideoPlayoutDeltaMs,
    audioJitterBufferDelayMs,
    audioConcealedSamplesPercent: percentOfInterval(
      intervalAudioConcealedSamples,
      intervalAudioTotalSamplesReceived,
    ),
    intervalAudioConcealmentEvents,
    audioCodec: stringValue(linkedAudioCodec, "mimeType"),
  };
}
