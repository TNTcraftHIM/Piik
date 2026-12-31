import { fmtpParameters, h264ModeOne } from "../webrtc/video-codec";
import { EMPTY_METRICS, type ConnectionMetrics } from "../types";
import type { BrowserEncodingOutput } from "./browser-encoding-output";
import type { VideoSenderProfile } from "./quality";

export type Observation = { key?: boolean; width: number; height: number; fps: number; bitrate: number; reason: string | null };
type Output = ReturnType<BrowserEncodingOutput["snapshot"]>;

export const codecIdentity = (codec: RTCRtpCodec) => `${codec.mimeType.toLowerCase()}/${codec.clockRate}/${fmtpParameters(codec.sdpFmtpLine).sort().join(";")}`;

export function videoOutbound(report: RTCStatsReport, activeOnly = true): RTCOutboundRtpStreamStats | undefined {
  const videos: RTCOutboundRtpStreamStats[] = [];
  report.forEach((row) => {
    if (row.type === "outbound-rtp" && row.kind === "video" && (!activeOnly || row.active !== false)) videos.push(row);
  });
  return videos.length === 1 ? videos[0] : undefined;
}

export function supportsPoolCodec(codec: RTCRtpCodec | undefined): boolean {
  const mime = codec?.mimeType?.toLowerCase();
  return mime === "video/vp8" || mime === "video/av1"
    || (mime === "video/h264" && h264ModeOne(codec?.sdpFmtpLine));
}

export function negotiatedCodec(report: RTCStatsReport): RTCRtpCodec | undefined {
  // A paused sender retains its codec. Prefer its active stream, or the only
  // reported stream; multiple inactive histories cannot identify that codec.
  const outbound = videoOutbound(report) ?? videoOutbound(report, false);
  const codec = outbound?.codecId ? report.get(outbound.codecId) : undefined;
  if (!codec || !supportsPoolCodec(codec)) return;
  return RTCRtpSender.getCapabilities("video")?.codecs.find((candidate) => codecIdentity(candidate) === codecIdentity(codec));
}

export function nativeVideoBudget(outbound: RTCOutboundRtpStreamStats | undefined, ceiling: number): number | undefined {
  // The carrier's native payload allocation accounts for audio, repair and
  // post-transform overhead. Do not build a second RTP-overhead estimator.
  const target = outbound?.targetBitrate;
  return target !== undefined && Number.isFinite(target) && target >= 0
    ? Math.floor(Math.min(ceiling, target)) : undefined;
}

/** libwebrtc's fallback size check when the quality scaler starts. An encoder
 * can override these thresholds, so this only informs the bounded startup hold. */
export function lowStartupTarget(report: RTCStatsReport, ceiling: number, video = videoOutbound(report, false)): boolean {
  if (!video?.codecId || video.active === false) return false;
  const mime = report.get(video.codecId)?.mimeType?.toLowerCase();
  if (mime !== "video/h264" && mime !== "video/vp8") return false;
  const { frameWidth: width = 0, frameHeight: height = 0 } = video;
  if (!(width > 0 && height > 0)) return false;
  const pixels = width * height;
  if (!Number.isSafeInteger(pixels)) return false;
  const threshold = pixels > 640 * 480 ? 500_000 : pixels > 320 * 240 ? 300_000 : 0;
  const target = nativeVideoBudget(video, ceiling);
  return ceiling > threshold && target !== undefined && target > 0 && target < threshold;
}

export function observeVideo(video: RTCOutboundRtpStreamStats | undefined,
  previous: RTCOutboundRtpStreamStats | undefined): Observation | undefined {
  if (!video || !previous || video.id !== previous.id || video.ssrc !== previous.ssrc) return;
  // Missing counters cannot establish a zero baseline for a later lifetime total.
  const counter = (value: number | undefined): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
  if (!counter(video.framesEncoded) || !counter(previous.framesEncoded) || video.framesEncoded < previous.framesEncoded ||
    !counter(video.bytesSent) || !counter(previous.bytesSent) || video.bytesSent < previous.bytesSent) return;
  const seconds = (video.timestamp - previous.timestamp) / 1_000;
  if (!Number.isFinite(seconds) || seconds <= 0) return;
  return { width: video.frameWidth ?? 0, height: video.frameHeight ?? 0,
    key: counter(video.keyFramesEncoded) && counter(previous.keyFramesEncoded) && video.keyFramesEncoded >= previous.keyFramesEncoded
      ? video.keyFramesEncoded > previous.keyFramesEncoded : undefined,
    fps: (video.framesEncoded - previous.framesEncoded) / seconds,
    bitrate: (video.bytesSent - previous.bytesSent) * 8 / seconds,
    reason: video.qualityLimitationReason ?? null };
}

export function fits(output: Observation | undefined, budget: number | undefined): boolean {
  return !!output && budget !== undefined && output.bitrate > 0 && output.bitrate <= budget && output.fps > 0;
}

export function noRegression(output: Observation, width: number | null, height: number | null,
  fps: number | null, profile: VideoSenderProfile): boolean {
  return width !== null && height !== null && fps !== null && output.width >= width && output.height >= height &&
    Math.round(output.fps) >= Math.round(Math.min(fps, profile.maxFramerate));
}

/** The caller proves membership and owns both sampling histories. */
export function projectEncodingMetrics(transport: ConnectionMetrics, encoder: ConnectionMetrics,
  sample: Output | undefined, previous: Output | undefined, qualityEligible: boolean): ConnectionMetrics {
  const window = sample && previous ? sample.timestamp - previous.timestamp : null;
  const frames = sample && previous ? Math.max(0, sample.frames - previous.frames) : null;
  const width = sample?.width ?? null, height = sample?.height ?? null;
  const quality = qualityEligible && frames !== null && frames > 0 ? encoder : EMPTY_METRICS;
  return { ...transport,
    sampleTimestampMs: quality.sampleTimestampMs, sampleWindowMs: quality.sampleWindowMs,
    captureWidth: encoder.captureWidth, captureHeight: encoder.captureHeight,
    captureFramesPerSecond: encoder.captureFramesPerSecond, mediaSourceFramesPerSecond: encoder.mediaSourceFramesPerSecond,
    frameWidth: width, frameHeight: height, resolution: width && height ? `${width}x${height}` : null,
    framesPerSecond: frames !== null && window ? frames * 1_000 / window : null,
    rtpStatsId: quality.rtpStatsId, rtpSsrc: quality.rtpSsrc,
    trackIdentifier: quality.trackIdentifier, scalabilityMode: encoder.scalabilityMode,
    encoderImplementation: encoder.encoderImplementation, powerEfficientEncoder: encoder.powerEfficientEncoder,
    intervalFramesEncoded: null, intervalFramesSent: frames,
    intervalEncodeMs: encoder.intervalEncodeMs, qualityLimitationReason: quality.qualityLimitationReason,
    nativeEdgeQualityState: quality.nativeEdgeQualityState,
  };
}
