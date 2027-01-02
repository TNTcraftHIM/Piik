import { intervalMeanQp } from "../webrtc/video-qp";
import { sampleRtcStats } from "../webrtc/connection-operation";
import { currentCandidateGeneration, linearCandidateTuple } from "../webrtc/linear-ice-candidate";
import { candidateSignalOrigin, type NatTraversalPath } from "../../shared/nat-candidate";
import { boundedDiagnosticSample, debugError, debugEvent, debugSample, registerDebugCollector } from "./debug";

// Keep only scalar observations from the existing screen-copy reads, including
// after retirement. Report clocks and counter resets stay visible; gaps are not zero.
const SCREEN_SAMPLE_LIMIT = 120;
const recentScreenSamples: Record<string, number | boolean | string | null>[] = [];
const screenLimitations = new Set(["none", "cpu", "bandwidth", "other"]);
// Implementation names stay in this comparison state, outside exported samples.
interface ScreenReading {
  implementation?: string;
  readAt: number | null;
  frame: ReturnType<typeof screenFrame> & { series: number };
}
const screenSeries = new WeakMap<RTCRtpSender, { slot: number; rows: Map<string, ScreenReading>; latest?: number }>();
let nextSeries = 0;

// The encoder watch and panel can see a sender in either order. Its slot
// survives interruptions, but its counters only compare within one run.
function screenHistory(sender: RTCRtpSender) {
  let history = screenSeries.get(sender);
  if (!history) {
    history = { slot: ++nextSeries, rows: new Map() };
    screenSeries.set(sender, history);
  }
  return history;
}

export function interruptScreenProgress(sender: RTCRtpSender) {
  const history = screenSeries.get(sender);
  if (!history) return;
  // A replacement can keep the RTP row and its last receiver report.
  history.rows.clear();
}

const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
const nonNegative = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

function pixels(value?: number): number | null {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : null;
}

// A panel can stay open across stream changes. Keep only its current row
// identities, separate from those of the first-frame proof.
export function videoProgressProbe(...[event, sender]:
  ["decode-progress" | "viewer-progress"] | ["sender-progress", RTCRtpSender]) {
  let series = new Map<string, number>();
  return (report: RTCStatsReport, samples: ReadonlyArray<{ id: string }>) => {
    const current = event === "decode-progress" ? series : new Map<string, number>();
    for (const { id } of samples) debugSample("webrtc", event, () => {
      const row = report.get(id);
      const key = JSON.stringify([id, row.ssrc, row.codecId, row.trackIdentifier, row.rid, row.mediaSourceId]);
      const sequence = series.get(key) ?? ++nextSeries;
      current.set(key, sequence);
      if (event === "sender-progress") return { slot: screenHistory(sender).slot, series: sequence, timestamp: row.timestamp,
        framesSent: count(row.framesSent), packetsSent: count(row.packetsSent), bytesSent: count(row.bytesSent),
        totalPacketSendDelay: nonNegative(row.totalPacketSendDelay) };
      const { timestamp, framesReceived, framesDropped, framesDecoded, keyFramesDecoded,
        decoderImplementation, packetsLost, jitterBufferEmittedCount, lastPacketReceivedTimestamp } = row;
      return { series: sequence, timestamp, codec: report.get(row.codecId)?.mimeType,
        ...(event === "viewer-progress" && {
          totalAssemblyTime: nonNegative(row.totalAssemblyTime), framesAssembledFromMultiplePackets: count(row.framesAssembledFromMultiplePackets),
          jitterBufferDelay: nonNegative(row.jitterBufferDelay), totalDecodeTime: nonNegative(row.totalDecodeTime),
        }),
        framesReceived: count(framesReceived), framesDropped: count(framesDropped), framesDecoded: count(framesDecoded),
        keyFramesDecoded: count(keyFramesDecoded), decoderImplementation,
        packetsReceived: count(row.packetsReceived), bytesReceived: count(row.bytesReceived),
        retransmittedPacketsReceived: count(row.retransmittedPacketsReceived),
        nackCount: count(row.nackCount), pliCount: count(row.pliCount), firCount: count(row.firCount),
        packetsLost, jitterBufferEmittedCount: count(jitterBufferEmittedCount), lastPacketReceivedTimestamp };
    });
    series = current;
  };
}

// A screen without picture RTP can still return a metric for source audio.
export function panelVideoRows(report: RTCStatsReport, readings: ReadonlyArray<{ rtpStatsId: string | null }>) {
  return readings.flatMap(({ rtpStatsId: id }) => {
    const row = id && report.get(id);
    return id && row?.kind === "video" && row.active !== false ? [{ id }] : [];
  });
}

function videoFrameStats(track: MediaStreamTrack) {
  return track.kind === "video" ? (track as MediaStreamTrack & {
    stats?: { deliveredFrames: number; discardedFrames: number; totalFrames: number } | null;
  }).stats : null;
}

function screenFrame(row?: RTCOutboundRtpStreamStats) {
  return {
    timestamp: row && Number.isFinite(row.timestamp) ? row.timestamp : null,
    framesEncoded: count(row?.framesEncoded), width: pixels(row?.frameWidth), height: pixels(row?.frameHeight),
    targetBps: nonNegative(row?.targetBitrate),
  };
}

// A deadline has no fresh measurement. Do not reuse an earlier sample.
export function screenStartupSample(sender: RTCRtpSender, reason: "low-target" | "release" | "deadline",
  row?: RTCOutboundRtpStreamStats, ceiling?: number) {
  return { slot: screenHistory(sender).slot, observedMs: performance.now(), reason,
    ...screenFrame(row), ceilingBps: nonNegative(ceiling) };
}

export function debugScreenProgress(sender: RTCRtpSender, capture: MediaStreamTrack, report: RTCStatsReport | null,
  output?: { frames: number; timestamp: number; lastProducerId: string | null }): void {
  try {
    const history = screenHistory(sender);
    const current = new Map<string, ScreenReading>();
    let latest: number | undefined;
    // The original track can stop delivering before a sender has an RTP row.
    let captureDelivered: number | null = null, captureDiscarded: number | null = null;
    try {
      const stats = videoFrameStats(capture);
      captureDelivered = count(stats?.deliveredFrames);
      captureDiscarded = count(stats?.discardedFrames);
    } catch { /* Optional track counters must not hide RTP progress. */ }
    const sample = (row?: RTCOutboundRtpStreamStats & { encoderImplementation?: string }) => {
      // The key only links matching rows in memory. Never export sender or source identifiers.
      const key = JSON.stringify([capture.id, sender.track?.id, !!output, output?.lastProducerId, row?.id, row?.ssrc,
        row?.rid, row?.codecId, row?.mediaSourceId]);
      const prior = history.rows.get(key), previous = prior?.frame;
      // The browser can switch encoders as it resizes the same RTP layer.
      // Split the counter series, but keep the previous picture for comparison.
      const implementation = row?.encoderImplementation;
      const series = prior && prior.implementation === implementation ? prior.frame.series : ++nextSeries;
      const frame = { series, ...screenFrame(row) };
      // Reads can finish out of order, even across a change of active layers.
      // A still picture advances the report clock but keeps its last encoded size.
      if (frame.timestamp !== null) latest = Math.max(latest ?? frame.timestamp, frame.timestamp);
      const late = prior && prior.readAt !== null && frame.timestamp !== null && frame.timestamp <= prior.readAt;
      const sameFrame = previous?.width && previous.height && previous.series === series
        && frame.framesEncoded !== null && frame.framesEncoded === previous.framesEncoded;
      current.set(key, late ? prior : { implementation, readAt: frame.timestamp, frame: sameFrame ? previous : frame });
      const input = row?.mediaSourceId && report?.get(row.mediaSourceId);
      const source = input?.type === "media-source" && input.kind === "video" ? input : undefined;
      const reason = row?.qualityLimitationReason;
      const sample = {
        ...frame, slot: history.slot, observedMs: performance.now(), pooled: !!output,
        sourceWidth: pixels(source?.width), sourceHeight: pixels(source?.height),
        limitation: reason && screenLimitations.has(reason) ? reason : null,
      };
      // Retain changes beyond the rolling samples, only within one advancing
      // source, codec and RTP layer. A resize is not evidence of congestion.
      if (!late && previous?.width && previous.height && frame.width && frame.height
        && (frame.width !== previous.width || frame.height !== previous.height)
        && previous.timestamp !== null && frame.timestamp !== null && frame.timestamp > previous.timestamp
        && previous.framesEncoded !== null && frame.framesEncoded !== null && frame.framesEncoded > previous.framesEncoded) {
        debugEvent("webrtc", "screen-size", { ...sample, previousSeries: previous.series,
          previousWidth: previous.width, previousHeight: previous.height,
          previousTimestamp: previous.timestamp, previousFramesEncoded: previous.framesEncoded });
      }
      // Only use receiver reports for this interval and layer. A repeated report can
      // still describe a prior send even when the local sample clock advances.
      const remote = !output && !late && row?.remoteId ? report?.get(row.remoteId) : undefined;
      const after = prior?.readAt ?? history.latest;
      const feedback = row?.id && Number.isInteger(row.ssrc) && remote?.type === "remote-inbound-rtp" && remote.kind === "video"
        && remote.id === row.remoteId && remote.localId === row.id && remote.ssrc === row.ssrc
        && frame.timestamp !== null && nonNegative(remote.timestamp) !== null && remote.timestamp <= frame.timestamp
        && (after === undefined || remote.timestamp > after) ? remote : undefined;
      const rtt = nonNegative(feedback?.roundTripTime);
      recentScreenSamples.push({
        ...sample, hidden: globalThis.document?.hidden ?? null,
        focused: globalThis.document?.hasFocus?.() ?? null,
        captureEnabled: capture.enabled, captureMuted: capture.muted, captureDelivered, captureDiscarded,
        sourceFrames: count(source?.frames),
        // A shared producer's loopback is not the viewer's outgoing transport.
        framesSent: output ? null : count(row?.framesSent), bytesSent: output ? null : count(row?.bytesSent),
        rtcpRttMeasurements: count(feedback?.roundTripTimeMeasurements), rtcpRttMs: rtt === null ? null : rtt * 1000,
        framesWritten: count(output?.frames), writerSampleMs: output?.timestamp ?? null,
      });
      if (recentScreenSamples.length > SCREEN_SAMPLE_LIMIT) recentScreenSamples.shift();
    };
    if (report) for (const row of report.values()) {
      if (row.type === "outbound-rtp" && row.kind === "video" && row.active !== false) sample(row);
    }
    if (!current.size) sample();
    // One layer may advance while another keeps the report's newest clock.
    // A late report can update a known layer but cannot retire its siblings.
    if (latest === undefined || history.latest === undefined || latest > history.latest) {
      if (latest !== undefined) history.latest = latest;
      history.rows = current;
    } else {
      for (const [key, reading] of current) if (history.rows.has(key)) history.rows.set(key, reading);
    }
  } catch { /* Diagnostics must not affect sender admission. */ }
}

registerDebugCollector("screen-progress", () => {
  if (recentScreenSamples.length) debugSample("webrtc", "screen-progress", () => ({ samples: recentScreenSamples }));
});

const connections = new WeakMap<RTCPeerConnection, object>();
// The path each connection last said it was on, so that the history records it when it changes.
const paths = new WeakMap<RTCPeerConnection, string>();
const linearCandidates = new WeakMap<RTCPeerConnection, RTCIceCandidateInit[]>();

function trickleCounts() {
  return { received: 0, ignoredGlare: 0, declinedLinear: 0, submitted: 0, resolved: 0, rejected: 0 };
}

function descriptionCounts() {
  return { descriptions: 0, candidateLines: 0, endMarkers: 0 };
}

function iceProgress() {
  return {
    local: {
      candidates: 0, endMarkers: 0, gatheringCompletions: 0,
      candidateAddressShapes: { ipv4: 0, ipv6: 0, mdns: 0, other: 0, unavailable: 0 },
    },
    remoteDescription: {
      received: descriptionCounts(), submitted: descriptionCounts(), resolved: descriptionCounts(), rejected: descriptionCounts(),
    },
    remoteTrickle: { ordinary: trickleCounts(), linear: trickleCounts(), end: trickleCounts() },
  };
}

const iceProgressByConnection = new WeakMap<RTCPeerConnection, ReturnType<typeof iceProgress>>();

// Channel ingress and browser API outcomes describe different stages. A resolved
// API call does not guarantee that a candidate is present in the ICE checklist.
export function debugRemoteTrickle(connection: RTCPeerConnection, candidate: RTCIceCandidateInit | null,
  origin: "linear" | undefined, stage: keyof ReturnType<typeof trickleCounts>): void {
  const counts = iceProgressByConnection.get(connection)?.remoteTrickle;
  if (counts) counts[origin ?? candidateSignalOrigin(candidate?.candidate ?? null)][stage]++;
}

export function receiveRemoteDescription(connection: RTCPeerConnection, description: RTCSessionDescriptionInit) {
  const candidateLines = description.sdp?.match(/^a=candidate:/gm)?.length ?? 0;
  const endMarkers = description.sdp?.match(/^a=end-of-candidates\r?$/gm)?.length ?? 0;
  const count = (stage: keyof ReturnType<typeof iceProgress>["remoteDescription"]) => {
    const counts = iceProgressByConnection.get(connection)?.remoteDescription[stage];
    if (!counts) return;
    counts.descriptions++;
    counts.candidateLines += candidateLines;
    counts.endMarkers += endMarkers;
  };
  count("received");
  return async (submitted = description) => {
    count("submitted");
    try { await connection.setRemoteDescription(submitted); }
    catch (error) {
      count("rejected");
      throw error;
    }
    count("resolved");
  };
}

export function recordLinearCandidate(connection: RTCPeerConnection, candidate: RTCIceCandidateInit): void {
  const known = linearCandidates.get(connection) ?? [];
  known.push(candidate); linearCandidates.set(connection, known);
}

/** Match actual selected stats to admitted hypotheses, never rewrite ICE foundations. */
export function remoteCandidateTraversalPath(connection: RTCPeerConnection | undefined,
  remote: Record<string, unknown> | null | undefined): NatTraversalPath {
  const known = connection && linearCandidates.get(connection);
  return candidateTraversalPath(known, candidate => currentCandidateGeneration(connection!, candidate), remote);
}
function candidateTraversalPath(known: RTCIceCandidateInit[] | undefined, current: (candidate: RTCIceCandidateInit) => boolean,
  remote: Record<string, unknown> | null | undefined): NatTraversalPath {
  if (known?.length) {
    const address = remote?.address ?? remote?.ip;
    if (typeof address !== "string" || typeof remote?.port !== "number" || typeof remote.protocol !== "string") return "unknown";
    const tuple = JSON.stringify([remote.protocol.toLowerCase(), address, remote.port]);
    const matching = known.filter(candidate => linearCandidateTuple(candidate) === tuple);
    if (matching.length) return matching.some(candidate => current(candidate)
      && (remote.usernameFragment == null || remote.usernameFragment === candidate.usernameFragment)) ? "predicted" : "unknown";
  }
  return typeof remote?.foundation !== "string" ? "unknown" : "ordinary";
}
function addressFamily(address: unknown): string | null {
  if (typeof address !== "string" || !address) return null;
  return address.includes(":") ? "IPv6" : /^\d+(?:\.\d+){3}$/.test(address) ? "IPv4" : "hostname";
}

function emittedAddressShape(candidate: RTCIceCandidate): keyof ReturnType<typeof iceProgress>["local"]["candidateAddressShapes"] {
  const address = candidate.candidate.split(/\s+/, 5)[4] ?? candidate.address;
  const family = addressFamily(address);
  if (family === "IPv4") return "ipv4";
  if (family === "IPv6") return "ipv6";
  if (family === "hostname") return /\.local\.?$/i.test(address ?? "") ? "mdns" : "other";
  return "unavailable";
}

const statsTypes = new Set([
  "codec", "inbound-rtp", "outbound-rtp", "remote-inbound-rtp", "remote-outbound-rtp",
  "media-source", "transport", "candidate-pair", "local-candidate", "remote-candidate",
]);

// Observe existing connection owners and their existing statistics samples.
// These listeners add no polling or transport actions.
export function observeDebugConnection(connection: RTCPeerConnection, identity: object, onRetiring?: (sample: Promise<RTCStatsReport>) => void): () => void {
  connections.set(connection, identity);
  const progress = iceProgress();
  iceProgressByConnection.set(connection, progress);
  const lifetime = new AbortController();
  let terminal: Promise<void> | undefined;
  const live = () => connection.connectionState !== "closed";
  const states = () => ({
    connectionState: connection.connectionState, iceConnectionState: connection.iceConnectionState,
    iceGatheringState: connection.iceGatheringState, signalingState: connection.signalingState,
  });
  const release = registerDebugCollector("webrtc", async current => {
    if (terminal) { await terminal; return; }
    if (lifetime.signal.aborted || !live()) return;
    debugSample("webrtc", "ice-progress", () => ({ ...identity, ...states(), lifecycle: "live", progress }));
    const report = await readRtcSample(connection);
    if (current() && !lifetime.signal.aborted && live()) debugRtcStats(connection, report);
    else if (terminal) await terminal;
  });
  const transports = new Set<RTCDtlsTransport>();
  const snapshot = (event: string) => {
    try {
      debugEvent("webrtc", event, { ...identity, ...states() });
      for (const endpoint of [...connection.getSenders(), ...connection.getReceivers()]) {
        const transport = endpoint.transport;
        if (!transport || transports.has(transport)) continue;
        transports.add(transport);
        const state = () => debugEvent("webrtc", "dtls-state", { ...identity, state: transport.state });
        transport.addEventListener("statechange", state, { signal: lifetime.signal });
        state();
      }
    } catch (error) { debugError("webrtc", "collector-failed", error, { ...identity, collector: "connection-state" }); }
  };
  // Observation never interrupts the connection it observes.
  try {
    for (const event of ["connectionstatechange", "iceconnectionstatechange", "icegatheringstatechange", "signalingstatechange", "track"]) {
      connection.addEventListener(event, () => snapshot(event), { signal: lifetime.signal });
    }
    connection.addEventListener("icecandidate", ({ candidate }) => {
      if (!candidate) progress.local.gatheringCompletions++;
      else if (candidate.candidate === "") progress.local.endMarkers++;
      else {
        progress.local.candidates++;
        progress.local.candidateAddressShapes[emittedAddressShape(candidate)]++;
      }
    }, { signal: lifetime.signal });
    connection.addEventListener("icecandidateerror", (event) => {
      // The shared recorder sanitizes the cause; endpoint fields follow export detail.
      debugEvent("webrtc", "ice-candidate-error", { ...identity,
        errorCode: event.errorCode, errorText: event.errorText,
        url: event.url, address: event.address, port: event.port });
    }, { signal: lifetime.signal });
  } catch (error) { debugError("webrtc", "collector-failed", error, { ...identity, collector: "connection-events" }); }
  snapshot("created");
  return () => {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    iceProgressByConnection.delete(connection);
    let context: object = { lifecycle: "retired" };
    try {
      // Snapshot getters before the business owner clears its tracks; do not await its close.
      context = { ...identity, lifecycle: "retired", requestedAt: new Date().toISOString(),
        ...states() };
      debugEvent("webrtc", "ice-progress", { ...context, progress });
      const known = linearCandidates.get(connection);
      const current = new Set(known?.filter(candidate => currentCandidateGeneration(connection, candidate)));
      const previous = qpSamples.get(connection);
      const sample = boundedDiagnosticSample(connection.getStats());
      onRetiring?.(sample);
      terminal = sample.then(report => {
        debugEvent("webrtc", "retired-stats", { ...context,
          ice: rtcConnectivity(report, remote => candidateTraversalPath(known, candidate => current.has(candidate), remote)),
          stats: rtcRecords(report, previous) });
      }).catch(error => {
        debugError("webrtc", "collector-failed", error, { ...context, collector: "getStats", statsState: "unavailable" });
      }).finally(release);
    } catch (error) {
      debugError("webrtc", "collector-failed", error, { ...context, collector: "getStats", statsState: "unavailable" });
      release();
    }
    qpSamples.delete(connection);
    linearCandidates.delete(connection); connections.delete(connection); paths.delete(connection);
  };
}

function playbackCounters(video: HTMLVideoElement) {
  let quality: VideoPlaybackQuality | undefined;
  try { quality = video.getVideoPlaybackQuality?.(); } catch { /* Keep the picture size if frame counts are unavailable. */ }
  const decoded = (video as HTMLVideoElement & { webkitDecodedFrameCount?: number }).webkitDecodedFrameCount;
  return {
    width: pixels(video.videoWidth), height: pixels(video.videoHeight), readyState: video.readyState,
    paused: video.paused, ended: video.ended, visibility: video.ownerDocument.visibilityState,
    decodedVideoFrames: decoded ?? null,
    totalVideoFrames: quality?.totalVideoFrames ?? null,
    droppedVideoFrames: quality?.droppedVideoFrames ?? null,
  };
}

const PLAYBACK_FRAME_SAMPLE_WAIT_MS = 250;

export function observeDebugPlayback(video: HTMLVideoElement, context: () => { source: "screen" | "watch"; role?: "remote-presentation" | "local-preview"; flowId?: string; activityId?: string; selected: boolean; presentedFrame: boolean }): () => void {
  const lifetime = new AbortController();
  const unregister = registerDebugCollector("playback", async current => {
    if (lifetime.signal.aborted) return;
    const stream = video.srcObject, url = video.currentSrc;
    let presentedFrames: number | null = null;
    if (video.requestVideoFrameCallback && video.ownerDocument.visibilityState === "visible") {
      presentedFrames = await new Promise<number | null>(resolve => {
        const handle = video.requestVideoFrameCallback((_now, metadata) => {
          lifetime.signal.removeEventListener("abort", cancel);
          clearTimeout(timer);
          resolve(metadata.presentedFrames ?? null);
        });
        function cancel() {
          lifetime.signal.removeEventListener("abort", cancel);
          clearTimeout(timer);
          video.cancelVideoFrameCallback(handle);
          resolve(null);
        }
        const timer = setTimeout(cancel, PLAYBACK_FRAME_SAMPLE_WAIT_MS);
        lifetime.signal.addEventListener("abort", cancel);
      });
    }
    if (!current() || lifetime.signal.aborted || video.srcObject !== stream || video.currentSrc !== url) return;
    const box = video.getBoundingClientRect();
    debugSample("playback", "snapshot", () => ({ ...context(),
      displayWidth: box.width, displayHeight: box.height, presentedFrames,
      ...playbackCounters(video),
    }));
  });
  return () => {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    unregister();
    try {
      const { source, role, selected, presentedFrame } = context();
      if (source === "screen" && role === "remote-presentation" && selected) {
        debugEvent("playback", "retired-screen", { presentedFrame, ...playbackCounters(video) });
      }
    } catch { /* Optional playback counters must never block detaching the stream. */ }
  };
}

function rtcConnectivity(report: RTCStatsReport, traversal: (remote: Record<string, unknown> | undefined) => NatTraversalPath) {
  const pairs = { total: 0, waiting: 0, "in-progress": 0, succeeded: 0, failed: 0, frozen: 0, unknown: 0 };
  const transportSelections = new Map<string, string | null>();
  const firefoxSelections = new Map<string, null>();
  report.forEach((record, id) => {
    if (record.type === "candidate-pair") {
      pairs.total++;
      const state = record.state as keyof typeof pairs;
      pairs[Object.hasOwn(pairs, state) && state !== "total" ? state : "unknown"]++;
      if (record.selected === true) firefoxSelections.set(id, null);
    }
    if (record.type === "transport" && typeof record.selectedCandidatePairId === "string") {
      const pairId = record.selectedCandidatePairId;
      if (report.get(pairId)?.type === "candidate-pair") {
        transportSelections.set(pairId, record.dtlsState ?? null);
      }
    }
  });
  const selections = transportSelections.size ? transportSelections : firefoxSelections;
  const selected = Array.from(selections, ([pairId, dtlsState]) => {
    const pair = report.get(pairId);
    const local = report.get(pair.localCandidateId), remote = report.get(pair.remoteCandidateId);
    return {
      state: pair.state ?? null, dtlsState,
      localType: local?.candidateType ?? null, remoteType: remote?.candidateType ?? null,
      protocol: local?.protocol ?? null,
      localFamily: addressFamily(local?.address ?? local?.ip), remoteFamily: addressFamily(remote?.address ?? remote?.ip),
      natTraversalPath: traversal(remote),
      requestsSent: pair.requestsSent ?? null, responsesReceived: pair.responsesReceived ?? null,
      currentRoundTripTime: pair.currentRoundTripTime ?? null,
    };
  });
  return { pairs, selected };
}

type QpSample = {
  ssrc: number; codecId: string; mediaSourceId: string; rid?: string; encoderImplementation: string;
  frameWidth?: number; frameHeight?: number; qualityLimitationResolutionChanges?: number;
  timestamp: number; qpSum?: number; framesEncoded?: number;
};
const qpSamples = new WeakMap<RTCPeerConnection, Map<string, QpSample>>();

// Keep one outbound counter sample per active encoding, never the full report.
function videoQp(report: RTCStatsReport, previous?: Map<string, QpSample>) {
  const next = new Map<string, QpSample>();
  report.forEach(row => {
    if (row.type !== "outbound-rtp" || row.kind !== "video" || row.active === false) return;
    const { id, ssrc, codecId, mediaSourceId, rid, encoderImplementation, timestamp, qpSum, framesEncoded } = row;
    if (timestamp < (previous?.get(id)?.timestamp ?? -Infinity)) return;
    if (id && Number.isSafeInteger(ssrc) && codecId && mediaSourceId && encoderImplementation && Number.isFinite(timestamp)) {
      const { frameWidth, frameHeight, qualityLimitationResolutionChanges } = row;
      next.set(id, { ssrc, codecId, mediaSourceId, rid, encoderImplementation, timestamp,
        frameWidth, frameHeight, qualityLimitationResolutionChanges, qpSum, framesEncoded });
    }
  });
  return next;
}

// Export and live collection can overlap. A failed read breaks only the
// interval it started in, never the newer sample from another collector.
export async function readRtcSample(connection: RTCPeerConnection): Promise<RTCStatsReport> {
  const baseline = qpSamples.get(connection);
  try { return await sampleRtcStats(connection); }
  catch (error) {
    if (baseline && qpSamples.get(connection) === baseline) qpSamples.delete(connection);
    throw error;
  }
}

export function rememberVideoQp(connection: RTCPeerConnection, report: RTCStatsReport) {
  if (connections.has(connection)) qpSamples.set(connection, videoQp(report, qpSamples.get(connection)));
}

function rtcRecords(report: RTCStatsReport, previous?: Map<string, QpSample>, current = videoQp(report, previous)): object[] {
  const stats: object[] = [];
  report.forEach(record => {
    if (!statsTypes.has(record.type)) return;
    const row = current.get(record.id), before = previous?.get(record.id);
    if (row && before && row.ssrc === before.ssrc && row.codecId === before.codecId && row.rid === before.rid &&
        row.mediaSourceId === before.mediaSourceId && row.encoderImplementation === before.encoderImplementation &&
        row.timestamp > before.timestamp) {
      const mean = intervalMeanQp(before, row);
      if (mean !== null) {
        stats.push({ ...record, intervalMeanQp: mean, qpWindowMs: row.timestamp - before.timestamp });
        return;
      }
    }
    stats.push(record.type === "local-candidate" || record.type === "remote-candidate"
      ? { ...record, addressFamily: addressFamily(record.address ?? record.ip) } : record);
  });
  return stats;
}

function icePathSignature(ice: ReturnType<typeof rtcConnectivity>): string {
  const { pairs, selected } = ice;
  let signature = `${pairs.total},${pairs.waiting},${pairs["in-progress"]},${pairs.succeeded},${pairs.failed},${pairs.frozen},${pairs.unknown}`;
  for (const candidate of selected) {
    signature += `|${candidate.state ?? ""},${candidate.dtlsState ?? ""},${candidate.localType ?? ""},${candidate.remoteType ?? ""},${candidate.protocol ?? ""},${candidate.localFamily ?? ""},${candidate.remoteFamily ?? ""},${candidate.natTraversalPath}`;
  }
  return signature;
}

/** Existing live samples enter history only when their path changes; retirement keeps its final sample. */
export function debugRtcStats(connection: RTCPeerConnection, report: RTCStatsReport): void {
  const identity = connections.get(connection);
  if (!identity) return;
  const ice = rtcConnectivity(report, remote => remoteCandidateTraversalPath(connection, remote));
  // Counters and the round-trip time move with every sample; the path is the rest.
  const path = icePathSignature(ice);
  if (paths.get(connection) !== path) {
    paths.set(connection, path);
    debugEvent("webrtc", "path", { ...identity, ice });
  }
  const previous = qpSamples.get(connection), current = videoQp(report, previous);
  qpSamples.set(connection, current);
  debugSample("webrtc", "stats", () => ({ ...identity, lifecycle: "live", ice, stats: rtcRecords(report, previous, current) }));
}

export function debugRtcFailure(connection: RTCPeerConnection, error: unknown): void {
  debugError("webrtc", "collector-failed", error,
    { ...connections.get(connection), collector: "getStats" });
}

function trackDetails(track: MediaStreamTrack, details: object): object {
  const stats = videoFrameStats(track);
  return { ...details, trackId: track.id, kind: track.kind,
    state: track.readyState, enabled: track.enabled, muted: track.muted, contentHint: track.contentHint,
    settings: track.getSettings(), constraints: track.getConstraints(),
    ...(stats ? { videoFrameStats: { deliveredFrames: stats.deliveredFrames,
      discardedFrames: stats.discardedFrames, totalFrames: stats.totalFrames } } : {}) };
}

/** Something happened to a track: it started, ended, was muted, took a profile. */
export function debugTrack(track: MediaStreamTrack, details: object = {}): void {
  try { debugEvent("capture", "track", trackDetails(track, details)); }
  catch (error) { debugError("capture", "collector-failed", error, { collector: "track", trackId: track.id }); }
}

/** How a track stands now, for a report or beside a statistics sample: a sample, not an event. */
export function debugTrackSample(track: MediaStreamTrack, details: object = {}): void {
  debugSample("capture", "track", () => trackDetails(track, details));
}
