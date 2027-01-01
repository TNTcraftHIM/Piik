import type { NativeConnectionMetrics } from "./app-link";
import { EMPTY_METRICS, type ConnectionMetrics } from "../types";
import type { ChannelConnectionSample } from "./types";

export type NativeMetricSamples = Map<string, { timestamp: number; bytes: number; codec: string | null; bitrate: number | null; frames?: number; fps: number | null; lossFraction?: number | null }>;

/** RTCStats timestamps use the page's time origin. Pre-aged samples keep their supplied age. */
export function browserSampleAgeMs(sample: Pick<ChannelConnectionSample, "metrics" | "sampleAgeMs">): number | undefined {
  const timestamp = sample.metrics.sampleTimestampMs;
  return sample.sampleAgeMs ?? (timestamp === null || !Number.isFinite(timestamp) ? undefined
    : Math.max(0, performance.timeOrigin + performance.now() - timestamp));
}

/** Native SDK samples retain their own physical-connection clock and counters. */
export function collectNativeConnectionMetrics(report: NativeConnectionMetrics, previous: NativeMetricSamples): ChannelConnectionSample[] {
  const retained = new Set<string>();
  const samples = report.connections.flatMap(connection => connection.streams.map(stream => {
    const key = JSON.stringify([report.sessionId, connection.connectionId, stream.flowId, stream.direction, stream.media, stream.outputId, stream.mid, stream.rid]);
    retained.add(key);
    const prior = previous.get(key);
    const sameCounters = prior && prior.codec === stream.codec && stream.bytes >= prior.bytes;
    // The SDK's egress event has no loss value when this tick received no new
    // RTCP report. The details retain the last report for this exact output.
    const lossFraction = stream.lossFraction ?? (stream.direction === "send" && sameCounters ? prior.lossFraction ?? null : null);
    const windowMs = sameCounters && stream.sampleTimestampMs > prior.timestamp
      ? stream.sampleTimestampMs - prior.timestamp : null;
    let bitrate: number | null = null;
    if (prior && windowMs !== null) bitrate = (stream.bytes - prior.bytes) * 8 / windowMs;
    else if (sameCounters && stream.sampleTimestampMs === prior.timestamp && stream.bytes === prior.bytes) bitrate = prior.bitrate;
    const output = stream.direction === "send" && stream.media === "video" ? stream.videoOutput : undefined;
    const frames = output?.frames;
    let fps: number | null = null;
    if (frames !== undefined && prior?.frames !== undefined && frames >= prior.frames) {
      if (windowMs !== null) fps = (frames - prior.frames) * 1000 / windowMs;
      else if (sameCounters && stream.sampleTimestampMs === prior.timestamp && frames === prior.frames) fps = prior.fps;
    }
    const [width, height] = output?.dimensions ?? [null, null];
    const metrics: ConnectionMetrics = {
      ...EMPTY_METRICS, sampleTimestampMs: stream.sampleTimestampMs, sampleWindowMs: windowMs,
      rtpStatsId: key,
      frameWidth: width, frameHeight: height, resolution: width && height ? `${width}x${height}` : null,
      framesPerSecond: fps, bitrateKbps: bitrate, rttMs: stream.rttMs ?? connection.rttMs,
      availableOutgoingKbps: connection.bweBps === null ? null : connection.bweBps / 1000,
      packetLossPercent: lossFraction === null ? null : lossFraction * 100,
      jitterMs: stream.jitterMs,
      relayed: connection.relayed ?? null,
      encoderImplementation: output?.encoder?.provider ?? null,
      encoderExecution: output?.encoder?.execution ?? null,
      ...(stream.media === "audio" ? { audioBitrateKbps: bitrate, audioCodec: stream.codec,
        audioPacketLossPercent: lossFraction === null ? null : lossFraction * 100,
        audioJitterMs: stream.jitterMs } : { codec: stream.codec }),
    };
    previous.set(key, { timestamp: stream.sampleTimestampMs, bytes: stream.bytes, codec: stream.codec, bitrate, frames, fps, lossFraction });
    return { sampleAgeMs: stream.ageMs, ownerSessionId: report.sessionId, connectionId: connection.connectionId, selected: stream.selected,
      pairId: connection.pairId, peerId: connection.peerId, flowId: stream.flowId, publicationId: stream.publicationId,
      direction: stream.direction, media: stream.media, metrics };
  }));
  for (const key of previous.keys()) if (!retained.has(key)) previous.delete(key);
  return samples;
}
