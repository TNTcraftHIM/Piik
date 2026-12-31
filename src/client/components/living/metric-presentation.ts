import type { CopyKey } from "../../ui/copy";
import type { GlyphName } from "../../ui/icons";
import type { HintKind } from "../../ui/visual-kinds";

const totalBitrate = { icon: "gauge", description: "stats.totalBitrateHint" } as const;
const decodedFps = { icon: "frames", description: "stats.receiveFpsHint" } as const;

// The same metric keeps its icon and concise explanation in detail cells and headings.
export const METRIC_PRESENTATION = {
  "stats.resolution": { icon: "expand", description: "stats.resolutionHint" },
  "stats.resolutionRange": { icon: "expand", description: "stats.resolutionHint", wide: true },
  "stats.frameRate": decodedFps,
  "stats.frameRateRange": { ...decodedFps, wide: true },
  "stats.bitrate": { icon: "gauge", description: "stats.bitrateHint" },
  "stats.totalVideoBitrate": totalBitrate,
  "stats.totalVoiceBitrate": totalBitrate,
  "stats.loss": { icon: "packetLoss", description: "stats.lossHint" },
  "stats.avgLoss": { icon: "packetLoss", description: "stats.avgLossHint" },
  "stats.rtt": { icon: "clock", description: "stats.rttHint" },
  "stats.roundTripTime": { icon: "clock", description: "stats.roundTripTimeHint" },
  "stats.avgRtt": { icon: "clock", description: "stats.avgRttHint" },
  "stats.avgJitter": { icon: "jitter", description: "stats.jitterHint" },
  "stats.codec": { icon: "puzzle", hint: "hint-codec" },
  "voice.details.codec": { icon: "puzzle", hint: "hint-codec" },
  "stats.outgoing": { icon: "gauge", description: "stats.outgoingHint" },
  "stats.qualityState": { icon: "sliders", wrap: true },
  "stats.capture": { icon: "share", wrap: true, wide: true },
  "stats.inputFps": { icon: "frames", description: "stats.inputFpsHint" },
  "stats.encoder": { icon: "cpu", wrap: true, wide: true },
  "stats.encodeMs": { icon: "clock", description: "stats.encodeMsHint" },
  "stats.jitter": { icon: "jitter", description: "stats.jitterHint" },
  "stats.dropped": { icon: "frameDrop", description: "stats.droppedHint" },
  "stats.decodeMs": { icon: "clock", description: "stats.decodeMsHint" },
  "stats.freezeCount": { icon: "pause", description: "stats.freezeCountHint" },
  "stats.freezeDuration": { icon: "clock", description: "stats.freezeDurationHint" },
  "stats.audio": { icon: "speaker", description: "stats.bitrateHint" },
  "stats.audioLoss": { icon: "packetLoss", description: "stats.lossHint" },
  "stats.audioJitter": { icon: "jitter", description: "stats.jitterHint" },
  "stats.playoutDelta": { icon: "clock", description: "stats.playoutHint" },
  "stats.videoBuffer": { icon: "clock", description: "stats.bufferHint" },
  "stats.audioBuffer": { icon: "clock", description: "stats.bufferHint" },
  "stats.audioConcealedRate": { icon: "audioRepair", description: "stats.concealmentHint" },
  "stats.audioConcealed": { icon: "audioRepair", description: "stats.concealmentHint" },
} satisfies Partial<Record<CopyKey, { icon: GlyphName; hint?: HintKind; description?: CopyKey; wrap?: boolean; wide?: boolean }>>;

export type MetricLabel = keyof typeof METRIC_PRESENTATION;

export function metricDescriptionKey(label: MetricLabel): CopyKey | undefined {
  const presentation = METRIC_PRESENTATION[label];
  return "description" in presentation ? presentation.description : undefined;
}

export function metricHintText(label: MetricLabel, t: (key: CopyKey) => string, value?: string, note?: string): string {
  const description = metricDescriptionKey(label);
  const heading = value === undefined ? t(label) : `${t(label)} (${value})`;
  return [heading, description && t(description), note].filter(Boolean).join("\n");
}
