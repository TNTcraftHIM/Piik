import type { CopyKey } from "../../ui/copy";
import type { GlyphName } from "../../ui/icons";
import type { HintKind } from "../../ui/visual-kinds";

const totalBitrate = { icon: "gauge", hint: "hint-metric-bitrate", description: "stats.totalBitrateHint" } as const;
const decodedFps = { icon: "frames", hint: "hint-metric-fps", description: "stats.receiveFpsHint" } as const;
const outputFps = { icon: "frames", hint: "hint-metric-fps", description: "stats.sendFpsHint" } as const;

// The same metric keeps its icon and explanation in detail cells and headings.
export const METRIC_PRESENTATION = {
  "stats.resolution": { icon: "expand", hint: "hint-metric-resolution" },
  "stats.resolutionRange": { icon: "expand", hint: "hint-metric-resolution" },
  "stats.fps": { icon: "frames", hint: "hint-metric-fps" },
  "stats.decodeFps": decodedFps,
  "stats.decodeFpsRange": decodedFps,
  "stats.outputFps": outputFps,
  "stats.outputFpsRange": outputFps,
  "stats.bitrate": { icon: "gauge", hint: "hint-metric-bitrate" },
  "stats.totalVideoBitrate": totalBitrate,
  "stats.totalVoiceBitrate": totalBitrate,
  "stats.loss": { icon: "packetLoss", hint: "hint-metric-loss" },
  "stats.avgLoss": { icon: "packetLoss", hint: "hint-metric-loss", description: "stats.avgLossHint" },
  "stats.rtt": { icon: "clock", hint: "hint-metric-rtt", description: "stats.rttHint" },
  "stats.avgRtt": { icon: "clock", hint: "hint-metric-rtt", description: "stats.avgRttHint" },
  "stats.avgJitter": { icon: "jitter", hint: "hint-metric-jitter" },
  "stats.codec": { icon: "puzzle", hint: "hint-codec" },
  "voice.details.codec": { icon: "puzzle", hint: "hint-codec" },
  "stats.outgoing": { icon: "gauge", hint: "hint-metric-outgoing", description: "stats.outgoingHint" },
  "stats.qualityState": { icon: "sliders", hint: "hint-metric-quality", wrap: true },
  "stats.capture": { icon: "share", hint: "hint-metric-capture", wrap: true },
  "stats.inputFps": { icon: "frames", hint: "hint-metric-input-fps", description: "stats.inputFpsHint" },
  "stats.encoder": { icon: "cpu", hint: "hint-metric-encoder", wrap: true },
  "stats.encodeMs": { icon: "clock", hint: "hint-metric-encode-time" },
  "stats.jitter": { icon: "jitter", hint: "hint-metric-jitter" },
  "stats.dropped": { icon: "frameDrop", hint: "hint-metric-dropped", description: "stats.droppedHint" },
  "stats.decodeMs": { icon: "clock", hint: "hint-metric-decode-time" },
  "stats.freezeCount": { icon: "pause", hint: "hint-metric-freezes" },
  "stats.freezeDuration": { icon: "clock", hint: "hint-metric-freeze-time", description: "stats.freezeDurationHint" },
  "stats.audio": { icon: "speaker", hint: "hint-metric-audio-bitrate" },
  "stats.group.sourceAudio": { icon: "speaker", hint: "hint-source-audio" },
  "stats.audioLoss": { icon: "packetLoss", hint: "hint-metric-audio-loss" },
  "stats.audioJitter": { icon: "jitter", hint: "hint-metric-audio-jitter" },
  "stats.playoutDelta": { icon: "clock", hint: "hint-metric-playout" },
  "stats.videoBuffer": { icon: "clock", hint: "hint-metric-video-buffer" },
  "stats.audioBuffer": { icon: "clock", hint: "hint-metric-audio-buffer" },
  "stats.audioConcealedRate": { icon: "audioRepair", hint: "hint-metric-concealment-rate" },
  "stats.audioConcealed": { icon: "audioRepair", hint: "hint-metric-concealments" },
} satisfies Partial<Record<CopyKey, { icon: GlyphName; hint: HintKind; description?: CopyKey; wrap?: boolean }>>;

export type MetricLabel = keyof typeof METRIC_PRESENTATION;

export function metricHintText(label: MetricLabel, t: (key: CopyKey) => string, value?: string, description?: CopyKey): string {
  const presentation = METRIC_PRESENTATION[label];
  const heading = value === undefined ? t(label) : `${t(label)} · ${value}`;
  const detail = description ?? ("description" in presentation ? presentation.description : undefined);
  return detail ? `${heading}\n${t(detail)}` : heading;
}
