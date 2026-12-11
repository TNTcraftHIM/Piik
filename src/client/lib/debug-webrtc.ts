import { currentCandidateGeneration, linearCandidateTuple } from "../webrtc/linear-ice-candidate";
import { candidateSignalOrigin, type NatTraversalPath } from "../../shared/nat-candidate";
import { debugError, debugEvent, debugSample, registerDebugCollector } from "./debug";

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

export function receiveRemoteDescription(connection: RTCPeerConnection, description: RTCSessionDescriptionInit): () => Promise<void> {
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
  return async () => {
    count("submitted");
    try { await connection.setRemoteDescription(description); }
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
    const report = await connection.getStats();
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
      const sample = connection.getStats();
      onRetiring?.(sample);
      terminal = sample.then(report => {
        debugEvent("webrtc", "retired-stats", { ...context,
          ice: rtcConnectivity(report, remote => candidateTraversalPath(known, candidate => current.has(candidate), remote)),
          stats: rtcRecords(report) });
      }).catch(error => {
        debugError("webrtc", "collector-failed", error, { ...context, collector: "getStats", statsState: "unavailable" });
      }).finally(release);
    } catch (error) {
      debugError("webrtc", "collector-failed", error, { ...context, collector: "getStats", statsState: "unavailable" });
      release();
    }
    linearCandidates.delete(connection); connections.delete(connection); paths.delete(connection);
  };
}

const PLAYBACK_FRAME_SAMPLE_WAIT_MS = 250;

export function observeDebugPlayback(video: HTMLVideoElement, context: () => { source: "screen" | "watch"; flowId?: string; activityId?: string; selected: boolean; presentedFrame: boolean }): () => void {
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
    const quality = video.getVideoPlaybackQuality?.();
    const decoded = (video as HTMLVideoElement & { webkitDecodedFrameCount?: number }).webkitDecodedFrameCount;
    debugSample("playback", "snapshot", () => ({ ...context(),
      displayWidth: box.width, displayHeight: box.height, presentedFrames,
      width: video.videoWidth, height: video.videoHeight, readyState: video.readyState,
      paused: video.paused, ended: video.ended, visibility: video.ownerDocument.visibilityState,
      decodedVideoFrames: decoded ?? null,
      totalVideoFrames: quality?.totalVideoFrames ?? null,
      droppedVideoFrames: quality?.droppedVideoFrames ?? null,
    }));
  });
  return () => { lifetime.abort(); unregister(); };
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

function rtcRecords(report: RTCStatsReport): object[] {
  const stats: object[] = [];
  report.forEach(record => {
    if (!statsTypes.has(record.type)) return;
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
  debugSample("webrtc", "stats", () => ({ ...identity, lifecycle: "live", ice, stats: rtcRecords(report) }));
}

export function debugRtcFailure(connection: RTCPeerConnection, error: unknown): void {
  debugError("webrtc", "collector-failed", error,
    { ...connections.get(connection), collector: "getStats" });
}

function trackDetails(track: MediaStreamTrack, details: object): object {
  const stats = track.kind === "video" ? (track as MediaStreamTrack & {
    stats?: { deliveredFrames: number; discardedFrames: number; totalFrames: number } | null;
  }).stats : null;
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
