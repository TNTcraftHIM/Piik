import {
  EMPTY_METRICS,
  type ConnectionMetrics,
} from "../types";
import { packetLossPercentFromDeltas } from "../../shared/packet-loss";
import { debugRtcFailure, debugRtcStats, readRtcSample } from "../lib/debug-webrtc";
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

/** One stream as a report described it. */
interface StreamReading {
  row: StatsRecord;
  /** A sent stream's track is named by its source's row. */
  trackIdentifier: string | null;
  /** The row that counts its loss: the receiver's report for a sent stream, its own for a received one. */
  lossRow: StatsRecord | null;
}

/** The last readings, where the next intervals start. An audio row can be read as sound without being read as media, so each keeps its own. */
export interface StatsAccumulator {
  media: StreamReading | null;
  sound: StreamReading | null;
}

export interface StatsMediaSelector {
  trackIdentifier: string | null;
  rtpStatsId?: string;
  rid?: string | null;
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
  return { media: null, sound: null };
}

/** When a received picture was last read, and the frames it had decoded by then. */
export function lastPicture({ media }: StatsAccumulator) {
  const row = media?.row ?? null;
  return { timestamp: numberValue(row, "timestamp"), framesDecoded: numberValue(row, "framesDecoded") };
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

/** How far a counter advanced between two rows. One that is missing or went backwards tells nothing. */
function advanced(row: StatsRecord | null, since: StatsRecord | null, key: string): number | null {
  const value = numberValue(row, key), before = numberValue(since, key);
  return value === null || before === null || value < before ? null : value - before;
}

function milliseconds(seconds: number | null): number | null {
  return seconds === null ? null : seconds * 1_000;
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
type OutboundDurations = {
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
  let repeated = true;
  report.forEach((row: StatsRecord) => {
    if (row.type !== "outbound-rtp" || row.kind !== "video" || row.active === false) {
      return;
    }
    senders += 1;
    const durations = qualityLimitationDurationsValue(row);
    if (!durations || !Number.isFinite(row.timestamp)) return;
    timestamp = Math.max(timestamp, row.timestamp);
    // A sender can keep its stats id across a codec or source change. Follow
    // the linked format even if the browser gives it a new codec stats id.
    const codec = linkedMediaCodec(report, row, "video");
    const key = JSON.stringify([row.id, row.ssrc, row.rid, row.mediaSourceId,
      stringValue(codec, "mimeType")?.toLowerCase() ?? row.codecId, codec?.sdpFmtpLine]);
    const before = previous?.rows.get(key);
    // A late layer invalidates the whole reading, including its use as the next baseline.
    if (before && row.timestamp < before.timestamp) return;
    rows.set(key, { durations, timestamp: row.timestamp });
    if (!before || before.timestamp !== row.timestamp ||
      (Object.keys(durations) as (keyof QualityLimitationDurations)[]).some(k => durations[k] !== before.durations[k])) {
      repeated = false;
    }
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
  return { senders, told, repeated, reduced, target, reading: { timestamp, rows } };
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
  const { senders, told, repeated, reduced, target, reading } = outboundWindow(report, previous);
  if (!senders || reading.rows.size !== senders) {
    return { window: null, sample: undefined };
  }
  // The same report read again closes no other window.
  const sameLayers = previous?.rows.size === senders;
  if (previous && sameLayers && repeated) {
    return { window: previous.window, sample: previous };
  }
  const held = under(target);
  const limited =
    !previous || !sameLayers || !told ? null : !reduced.has("bandwidth") ? false : held === null || held !== previous.held ? null : held;
  const window: LimitedWindow | null =
    previous && limited !== null ? [Math.round(previous.timestamp), Math.round(reading.timestamp), limited] : null;
  return { window, sample: { ...reading, held, window } };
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

/** Resolve only the codec linked to the inbound row that made decoding progress. */
export function decodedVideoMimeType(report: RTCStatsReport, id: string): string | null {
  const codec = linkedMediaCodec(report, getRecord(report, id), "video");
  return stringValue(codec, "mimeType")?.toLowerCase() ?? null;
}

export function decodedVideoFrameSamples(
  report: RTCStatsReport,
  selector: StatsMediaSelector | null = null,
  expected?: { mid: string; formats: ReadonlyArray<{ mimeType: string; payloadType: number }> },
): Array<{ id: string; framesDecoded: number | null }> {
  const samples = mediaRecords(report, "receive", selector);
  // The format a section receives is one of those it negotiated, and which one is the sender's choice.
  const accepted = expected ? samples.filter(record => {
    const codec = linkedMediaCodec(report, record, "video");
    const mimeType = stringValue(codec, "mimeType")?.toLowerCase(), payloadType = numberValue(codec, "payloadType");
    return stringValue(record, "mid") === expected.mid
      && expected.formats.some(format => format.mimeType.toLowerCase() === mimeType && format.payloadType === payloadType);
  }) : samples;
  return accepted.map(record => ({
    id: record.id, framesDecoded: numberValue(record, "framesDecoded"),
  }));
}

function selectedCandidatePair(
  report: RTCStatsReport,
  media: StatsRecord | null,
  codec: StatsRecord | null,
): StatsRecord | null {
  const mediaTransportId = stringValue(media, "transportId");
  const transport = getRecord(report, mediaTransportId);
  const pairId = transport?.type === "transport" ? stringValue(transport, "selectedCandidatePairId") : null;
  if (pairId) {
    const referenced = getRecord(report, pairId);
    return referenced?.type === "candidate-pair" &&
      stringValue(referenced, "transportId") === mediaTransportId
      ? referenced
      : null;
  }
  const codecTransportId = stringValue(codec, "transportId");
  if (mediaTransportId && codecTransportId && mediaTransportId !== codecTransportId) return null;
  const transportId = mediaTransportId ?? codecTransportId;
  if (!transportId) return null;
  const selected: StatsRecord[] = [];
  report.forEach((pair: StatsRecord) => {
    if (pair.type === "candidate-pair" && pair.selected === true && pair.state === "succeeded" &&
      stringValue(pair, "transportId") === transportId) selected.push(pair);
  });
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
  kind: "audio" | "video",
): StatsRecord | null {
  const codec = getRecord(report, stringValue(media, "codecId"));
  const mimeType = stringValue(codec, "mimeType");
  return codec?.type === "codec" &&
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
    const report = await readRtcSample(connection);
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
  selector: StatsMediaSelector & { kind: "audio" | "video"; audioTrackIdentifier: string | null },
): ConnectionMetrics[] {
  const { kind, audioTrackIdentifier } = selector;
  const records = mediaRecords(report, direction, selector, kind);
  const audio = audioTrackIdentifier === null ? null
    : mediaRecord(report, direction, { trackIdentifier: audioTrackIdentifier }, "audio");
  const current = new Set(records.map(record => record.id));
  if (audio) current.add(audio.id);
  for (const id of previous.keys()) if (!current.has(id)) previous.delete(id);

  // Sample source sound once. Report order cannot identify the playing video
  // when several RTP rows match the same track.
  const picture = kind === "video" && records.length === 1 ? records[0]! : null;
  const audioMetrics = audio ? collectAudioMetrics(report, direction,
    rtpAccumulator(previous, audio), audio, picture) : undefined;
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

/** The one picture the selector names. Its sound is measured by collectTrackConnectionMetrics. */
export function collectConnectionMetricsFromReport(
  report: RTCStatsReport,
  direction: "send" | "receive",
  previous: StatsAccumulator,
  selector: StatsMediaSelector | null = null,
): ConnectionMetrics {
  const media = mediaRecord(report, direction, selector);
  if (!media) {
    previous.media = null;
    return { ...EMPTY_METRICS };
  }
  return collectMediaMetrics(report, direction, previous, "video", media);
}

/** Measure one stream from its previous reading, and leave this one for the next. */
function measureStream(
  report: RTCStatsReport,
  direction: "send" | "receive",
  kind: "audio" | "video",
  row: StatsRecord,
  accumulator: StatsAccumulator,
  part: keyof StatsAccumulator,
) {
  const previous = accumulator[part];
  const trackIdentifier = mediaTrackIdentifier(report, row, direction);
  const lossRow = direction === "send" ? linkedRemoteInbound(report, row, kind) : row;
  // A copy, because a browser may write its next reading into the same rows.
  accumulator[part] = structuredClone({ row, trackIdentifier, lossRow });

  const sameStream = previous !== null &&
    previous.row.id === row.id &&
    stringValue(previous.row, "codecId") === stringValue(row, "codecId") &&
    numberValue(previous.row, "ssrc") === numberValue(row, "ssrc") &&
    previous.trackIdentifier === trackIdentifier;
  const before = sameStream ? previous.row : null;
  const lossBefore = sameStream && lossRow !== null && previous.lossRow?.id === lossRow.id
    ? previous.lossRow : null;
  // The same report read again closes no window.
  const windowMs = advanced(row, before, "timestamp") || null;
  const delta = (key: string) => windowMs === null ? null : advanced(row, before, key);
  const lossDelta = (key: string) => windowMs === null ? null : advanced(lossRow, lossBefore, key);
  return {
    trackIdentifier,
    lossRow,
    before,
    windowMs,
    delta,
    lossDelta,
    /** Mean time per counted item within the window. */
    averageMs(totalTime: string, count: string): number | null {
      const time = delta(totalTime), items = delta(count);
      return time === null || items === null || items === 0 ? null : (time / items) * 1_000;
    },
    lossPercent: direction === "send"
      ? remotePacketLossPercent(lossRow, lossBefore !== null)
      : packetLossPercentFromDeltas(lossDelta("packetsReceived"), lossDelta("packetsLost")),
  };
}

function collectMediaMetrics(
  report: RTCStatsReport,
  direction: "send" | "receive",
  previous: StatsAccumulator,
  kind: "audio" | "video",
  media: StatsRecord,
  audioMetrics?: ReturnType<typeof collectAudioMetrics>,
): ConnectionMetrics {
  const sending = direction === "send";
  const linkedCodec = linkedMediaCodec(report, media, kind);
  let pair = selectedCandidatePair(report, media, linkedCodec);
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
  const { trackIdentifier, lossRow, before, windowMs, delta, lossDelta, averageMs, lossPercent } =
    measureStream(report, direction, kind, media, previous, "media");
  const seconds = windowMs === null ? null : windowMs / 1_000;
  const bytes = delta(sending ? "bytesSent" : "bytesReceived");
  const frames = delta(sending ? "framesEncoded" : "framesDecoded");
  const availableOutgoingBitrate = numberValue(pair, "availableOutgoingBitrate");
  const width = numberValue(media, "frameWidth");
  const height = numberValue(media, "frameHeight");
  const qualityLimitationReason = stringValue(media, "qualityLimitationReason");
  return {
    ...EMPTY_METRICS,
    sampleTimestampMs: numberValue(media, "timestamp"),
    sampleWindowMs: windowMs,
    rtpStatsId: media.id,
    rtpSsrc: numberValue(media, "ssrc"),
    trackIdentifier,
    rttMs: milliseconds(numberValue(pair, "currentRoundTripTime") ??
      (sending ? numberValue(lossRow, "roundTripTime") : null)),
    bitrateKbps: bytes === null || seconds === null ? null : (bytes * 8) / seconds / 1_000,
    availableOutgoingKbps: availableOutgoingBitrate === null ? null : availableOutgoingBitrate / 1_000,
    relayed: pair && [localCandidate, remoteCandidate].some(candidate => stringValue(candidate, "candidateType") === "relay"),
    mediaSourceFramesPerSecond: sending
      ? numberValue(mediaSourceRecord(report, media), "framesPerSecond") : null,
    framesPerSecond: numberValue(media, "framesPerSecond") ??
      (frames === null || seconds === null ? null : frames / seconds),
    frameWidth: width,
    frameHeight: height,
    resolution: width !== null && height !== null ? `${width}x${height}` : null,
    intervalPacketsReceived: sending ? null : lossDelta("packetsReceived"),
    intervalPacketsLost: lossDelta("packetsLost"),
    packetLossPercent: lossPercent,
    jitterMs: milliseconds(numberValue(lossRow, "jitter")),
    intervalFramesDecoded: sending ? null : frames,
    intervalFramesDropped: delta("framesDropped"),
    intervalFreezeCount: delta("freezeCount"),
    intervalFreezeDurationMs: milliseconds(delta("totalFreezesDuration")),
    intervalPauseCount: sending ? null : delta("pauseCount"),
    intervalPauseDurationMs: sending ? null : milliseconds(delta("totalPausesDuration")),
    codec: kind === "video" ? stringValue(linkedCodec, "mimeType") : null,
    videoJitterBufferDelayMs: kind === "video" && !sending
      ? averageMs("jitterBufferDelay", "jitterBufferEmittedCount") : null,
    ...audioMetrics,
    scalabilityMode: sending ? scalabilityModeValue(media) : null,
    encoderImplementation: stringValue(media, "encoderImplementation"),
    powerEfficientEncoder: booleanValue(media, "powerEfficientEncoder"),
    intervalFramesEncoded: sending ? frames : null,
    intervalEncodeMs: sending ? averageMs("totalEncodeTime", "framesEncoded") : null,
    intervalDecodeMs: sending ? null : averageMs("totalDecodeTime", "framesDecoded"),
    qualityLimitationReason,
    nativeEdgeQualityState: nativeEdgeQualityState(
      qualityLimitationReason,
      qualityLimitationDurationsValue(media),
      qualityLimitationDurationsValue(before),
      windowMs !== null,
    ),
  };
}

function collectAudioMetrics(
  report: RTCStatsReport,
  direction: "send" | "receive",
  previous: StatsAccumulator,
  audio: StatsRecord,
  video: StatsRecord | null,
) {
  const sending = direction === "send";
  const { lossRow, windowMs, delta, averageMs, lossPercent } =
    measureStream(report, direction, "audio", audio, previous, "sound");
  const bytes = delta(sending ? "bytesSent" : "bytesReceived");
  const videoPlayout = numberValue(video, "estimatedPlayoutTimestamp");
  const audioPlayout = numberValue(audio, "estimatedPlayoutTimestamp");
  return {
    audioBitrateKbps: bytes === null || windowMs === null ? null : (bytes * 8) / windowMs,
    audioPacketLossPercent: lossPercent,
    audioJitterMs: milliseconds(numberValue(lossRow, "jitter")),
    audioVideoPlayoutDeltaMs: sending || videoPlayout === null || audioPlayout === null
      ? null : audioPlayout - videoPlayout,
    audioJitterBufferDelayMs: sending ? null : averageMs("jitterBufferDelay", "jitterBufferEmittedCount"),
    audioConcealedSamplesPercent: sending ? null
      : percentOfInterval(delta("concealedSamples"), delta("totalSamplesReceived")),
    intervalAudioConcealmentEvents: sending ? null : delta("concealmentEvents"),
    audioCodec: stringValue(linkedMediaCodec(report, audio, "audio"), "mimeType"),
  };
}
