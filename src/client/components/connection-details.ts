import type { ConnectionMetrics } from "../types";
import { packetLossPercentFromDeltas } from "../../shared/packet-loss";

export interface ConnectionMetricSample {
  connectionId: string;
  metrics: ConnectionMetrics;
  /** Null means another encoding already supplies this flow's presentation. */
  presentation?: ConnectionMetrics | null;
}

// Presentation-only totals. Receive loss uses packet counts; send loss retains
// RTCP's report interval instead of weighting it with unrelated local counters.
export function summarizeConnectionMetrics(samples: readonly ConnectionMetricSample[], direction: "send" | "receive") {
  const metrics = samples.map(sample => sample.metrics);
  const numbers = (values: (number | null)[]) => values.filter((value): value is number => value !== null);
  const sum = (values: number[]) => values.length ? values.reduce((total, value) => total + value, 0) : null;
  const mean = (values: number[]) => values.length ? sum(values)! / values.length : null;
  // Stream-level RTCP readings can differ even on the same connection.
  const rtts = new Map<string, { total: number; count: number }>();
  for (const { connectionId, metrics: { rttMs } } of samples) {
    if (rttMs === null) continue;
    const group = rtts.get(connectionId) ?? { total: 0, count: 0 };
    group.total += rttMs;
    group.count++;
    rtts.set(connectionId, group);
  }
  const packetSamples = metrics.filter(metric => metric.intervalPacketsReceived !== null && metric.intervalPacketsLost !== null);
  const pictures = samples.flatMap(sample => sample.presentation === null ? [] : [sample.presentation ?? sample.metrics]);
  const measuredResolutions = pictures.map(metric => metric.resolution).filter((value): value is string => value !== null);
  const resolutions = [...new Set(measuredResolutions)]
    .sort((a, b) => a.split("x").reduce((area, value) => area * Number(value), 1) - b.split("x").reduce((area, value) => area * Number(value), 1));
  const bitrates = numbers(metrics.map(metric => metric.bitrateKbps));
  const frames = numbers(pictures.map(metric => metric.framesPerSecond));
  return {
    bitrateKbps: bitrates.length === metrics.length ? sum(bitrates) : null,
    rttMs: mean(Array.from(rtts.values(), ({ total, count }) => total / count)),
    jitterMs: mean(numbers(metrics.map(metric => metric.jitterMs))),
    packetLossPercent: metrics.length === 1 ? metrics[0]!.packetLossPercent
      : direction === "send" ? mean(numbers(metrics.map(metric => metric.packetLossPercent)))
      : packetSamples.length !== metrics.length ? null
      : packetLossPercentFromDeltas(sum(packetSamples.map(metric => metric.intervalPacketsReceived!)), sum(packetSamples.map(metric => metric.intervalPacketsLost!))),
    resolution: resolutions.length ? [resolutions[0]!, resolutions.at(-1)!] as const : null,
    pictureCount: pictures.length,
    resolutionCount: measuredResolutions.length,
    framesPerSecond: frames.length ? [Math.min(...frames), Math.max(...frames)] as const : null,
    fpsCount: frames.length,
  };
}
