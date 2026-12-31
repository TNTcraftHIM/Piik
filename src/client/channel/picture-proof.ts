import { videoProgressProbe } from "../lib/debug-webrtc";
import { SCREEN_PREPARE_MS } from "../../shared/core-limits";
import { observeDecodedFrameProof } from "../media/decoded-frame-proof";
import { sampleRtcStats } from "../webrtc/connection-operation";
import { collectConnectionMetricsFromReport, createStatsAccumulator, decodedVideoFrameSamples, lastPicture, RTC_STATS_SAMPLE_MS } from "../webrtc/stats";

export interface PictureAttempt {
  flowId: string;
  streamId: string;
  exchangeId: string;
}

// The pair is supplied by the authenticated Signal envelope. The current Output
// supplies the expected tuple and checks its live source instance before commit.
export function samePictureAttempt(expected: PictureAttempt, receipt: PictureAttempt): boolean {
  return expected.flowId === receipt.flowId && expected.streamId === receipt.streamId
    && expected.exchangeId === receipt.exchangeId;
}

interface PictureComparison {
  floorTrack: string;
  maxFramerate: number;
  read(): Promise<RTCStatsReport>;
}

// Compare the same two inbound rows over a full stats window after first decode.
// Missing evidence leaves the ordinary decode + composition proof in charge.
function comparePictures(floorTrack: string, maxFramerate: number) {
  let floor = createStatsAccumulator(), trial = createStatsAccumulator();
  let started: number | undefined;
  // After opening a comparison, retain the baseline through a gap in the
  // closing sample. Allow the following window to supply a usable report.
  return (pair: RTCStatsReport | undefined, received: RTCStatsReport, id: string, trackIdentifier: string): boolean | "wait-for-progress" => {
    const now = performance.now();
    const elapsed = started === undefined ? undefined : now - started;
    if (elapsed !== undefined && elapsed < RTC_STATS_SAMPLE_MS) return false;
    const fallback = elapsed === undefined || elapsed >= 2 * RTC_STATS_SAMPLE_MS;
    if (!pair) return fallback;
    const nextFloor = { ...floor }, nextTrial = { ...trial };
    const original = collectConnectionMetricsFromReport(pair, "receive", nextFloor, { trackIdentifier: floorTrack });
    const candidate = collectConnectionMetricsFromReport(received, "receive", nextTrial, { trackIdentifier, rtpStatsId: id });
    const floorMs = original.sampleWindowMs, trialMs = candidate.sampleWindowMs;
    const before = original.intervalFramesDecoded, after = candidate.intervalFramesDecoded;
    const floorWas = lastPicture(floor), trialWas = lastPicture(trial);
    const floorNow = lastPicture(nextFloor), trialNow = lastPicture(nextTrial);
    // A counter reset invalidates the trial even if the original changed SSRC.
    if (trialMs !== null && trialNow.framesDecoded !== null && after === null) {
      floor = nextFloor;
      trial = nextTrial;
      started = now;
      return "wait-for-progress";
    }
    if (floorNow.timestamp === null || trialNow.timestamp === null
      || floorNow.framesDecoded === null || trialNow.framesDecoded === null) return fallback;
    if (floorWas.timestamp !== null && trialWas.timestamp !== null) {
      if (floorNow.timestamp <= floorWas.timestamp || trialNow.timestamp <= trialWas.timestamp) return fallback;
      if (floorMs === null || trialMs === null
        || Math.max(floorWas.timestamp, trialWas.timestamp) >= Math.min(floorNow.timestamp, trialNow.timestamp)) return true;
      if (Math.min(floorMs, trialMs) < RTC_STATS_SAMPLE_MS) return fallback;
    }
    started = now;
    floor = nextFloor;
    trial = nextTrial;
    if (floorMs === null || trialMs === null) return false;
    // A first frame alone can prove a static picture only if the floor was static too.
    if (after === null || (before !== 0 && after === 0)) return "wait-for-progress";
    if (!before || original.intervalFramesDropped || original.intervalFreezeCount) return true;
    const target = Math.min(before * 1000 / floorMs, maxFramerate);
    if (Math.round(after * 1000 / trialMs) < Math.round(target)
      || (original.intervalFramesDropped === 0 && candidate.intervalFramesDropped)
      || (original.intervalFreezeCount === 0 && candidate.intervalFreezeCount)) return "wait-for-progress";
    return true;
  };
}

// An expired offer alone cannot tell which stream the sender retained. Its
// withdrawal or promotion SDP may have been lost with the signaling socket.
export function watchPictureWithdrawal(
  pc: RTCPeerConnection, floorTrack: string, trialTrack: string,
  current: () => boolean, withdraw: () => void,
): () => void {
  let floor = createStatsAccumulator(), trial = createStatsAccumulator();
  let shortFloorFrames: number | undefined;
  let timer = setTimeout(sample, SCREEN_PREPARE_MS);
  let stopped = false;
  async function sample() {
    const report = current() ? await sampleRtcStats(pc).catch(() => undefined) : undefined;
    if (stopped) return;
    if (report && current()) {
      const nextFloor = { ...floor }, nextTrial = { ...trial };
      const original = collectConnectionMetricsFromReport(report, "receive", nextFloor, { trackIdentifier: floorTrack });
      const candidate = collectConnectionMetricsFromReport(report, "receive", nextTrial, { trackIdentifier: trialTrack });
      const floorNow = lastPicture(nextFloor);
      const start = Math.max(lastPicture(floor).timestamp ?? Infinity, lastPicture(trial).timestamp ?? Infinity);
      const end = Math.min(floorNow.timestamp ?? -Infinity, lastPicture(nextTrial).timestamp ?? -Infinity);
      if (original.intervalFramesDecoded && candidate.intervalFramesDecoded === 0 && candidate.intervalPacketsReceived === 0
        && floorNow.framesDecoded !== null && floorNow.framesDecoded >= (shortFloorFrames ?? 0) && end > start) {
        if (end - start >= RTC_STATS_SAMPLE_MS) {
          withdraw();
          return;
        }
        // Keep the original baseline if the one early read returns cached stats.
        const delay = shortFloorFrames === undefined ? Math.ceil(RTC_STATS_SAMPLE_MS - (end - start)) : RTC_STATS_SAMPLE_MS;
        shortFloorFrames = floorNow.framesDecoded;
        timer = setTimeout(sample, delay);
        return;
      }
      floor = nextFloor;
      trial = nextTrial;
    }
    shortFloorFrames = undefined;
    timer = setTimeout(sample, RTC_STATS_SAMPLE_MS);
  }
  return () => { stopped = true; clearTimeout(timer); };
}

// ChannelMedia owns the receiver and ChannelVideo owns the composited-frame
// callback. Both callbacks must belong to this exact MediaStream until cleanup.
export function observePicture(
  receiver: RTCRtpReceiver, mid: string, formats: ReadonlyArray<{ mimeType: string; payloadType: number }>,
  owns: () => boolean, presented: () => void, comparison?: PictureComparison,
  afterTracks: (check: () => void) => void = check => check(),
) {
  const compare = comparison && comparePictures(comparison.floorTrack, comparison.maxFramerate);
  let paired: RTCStatsReport | undefined;
  let received: RTCStatsReport;
  let stopped = false;
  let decoded = false;
  let composited = false;
  let pending = false;
  function finish() {
    if (stopped || pending || !decoded || !composited) return;
    pending = true;
    afterTracks(() => {
      pending = false;
      // Fullscreen or PiP can withdraw composition while tracks change.
      if (stopped || !composited || !owns()) return;
      stopped = true;
      presented();
    });
  }
  const progress = videoProgressProbe("decode-progress");
  const stopStats = observeDecodedFrameProof({
    // Let the caller install the pending binding before the first async poll.
    owns: () => !stopped && owns(),
    requireProgress: true,
    readFramesDecoded: async () => {
      const read = (report: RTCStatsReport) => decodedVideoFrameSamples(report, { trackIdentifier: receiver.track.id }, { mid, formats });
      paired = await comparison?.read().catch(() => undefined);
      if (stopped || !owns()) return [];
      if (paired) {
        const samples = read(paired);
        if (samples.length) {
          progress(paired, samples);
          received = paired;
          return samples;
        }
      }
      // The connection can omit the trial while still reporting the original.
      received = await sampleRtcStats(receiver);
      const samples = read(received);
      if (!stopped && owns()) progress(received, samples);
      return samples;
    },
    onProof: id => {
      if (compare) {
        const ready = compare(paired, received, id, receiver.track.id);
        if (ready !== true) return ready;
      }
      decoded = true;
      finish();
      return true;
    },
  });
  return {
    setComposited(ready: boolean) {
      composited = ready;
      finish();
    },
    stop() {
      stopped = true;
      stopStats();
    },
  };
}
