// Connection metrics as living-room meter cells: glyph + value, plus the
// localized label. Secondary metrics expand behind a chevron.
import { Glyph, type GlyphName } from "../../ui/icons";
import { useCopy, type CopyKey } from "../../ui/copy";
import { Tooltip } from "./Tooltip";
import { Pill } from "./primitives";
import type { ConnectionMetrics } from "../../types";
import { VIDEO_CODEC_NAMES, type SenderVideoCodec } from "../../webrtc/video-codec";
import { summarizeConnectionMetrics, type ConnectionMetricSample } from "../connection-details";
import { METRIC_PRESENTATION, metricDescriptionKey, metricHintText, type MetricLabel } from "./metric-presentation";
import type { ComicKind, HintKind } from "../../ui/visual-kinds";
import type { ComicTone } from "./comic-presentation";

interface MetricValue {
  icon?: GlyphName;
  label: MetricLabel;
  value: string;
  hint?: ComicKind | HintKind;
  /** The explanation, where the label's own does not fit this reading. */
  description?: CopyKey;
  note?: string;
  reference?: string;
  tone?: ComicTone;
}

interface MetricGroup { label: CopyKey; values: MetricValue[]; note?: string }

type Translate = (key: CopyKey, vars?: Record<string, string>) => string;

/** A measured value with its unit, or the one text that says there is none. */
export function reading(t: Translate, value: number | null, unit: string, digits = 0): string {
  return value === null || !Number.isFinite(value) ? t("connection.noSample") : value.toFixed(digits) + unit;
}

type PictureSummary = ReturnType<typeof summarizeConnectionMetrics>;

const pictureSize = (resolution: string) => resolution.replace("x", " × ");

/** Pictures of several sizes show the smallest and the largest. */
export function resolutionReading(t: Translate, resolution: PictureSummary["resolution"]): Pick<MetricValue, "label" | "value"> {
  const sizes = [...new Set(resolution?.map(pictureSize))];
  return { label: sizes.length > 1 ? "stats.resolutionRange" : "stats.resolution", value: sizes.join(" – ") || t("connection.noSample") };
}

/** Pictures at several rates show the slowest and the fastest. Sent and decoded frames are different measurements, which
 *  the explanation says beside the group's direction. */
export function frameRateReading(t: Translate, rates: readonly number[] | null, direction: "send" | "receive"): Pick<MetricValue, "label" | "value" | "description"> {
  const values = [...new Set(rates?.map(rate => rate.toFixed(1)))];
  return { label: values.length > 1 ? "stats.frameRateRange" : "stats.frameRate", value: values.length ? `${values.join("–")} fps` : t("connection.noSample"),
    description: direction === "send" ? "stats.sendFpsHint" : undefined };
}

// One value for each observed sender reason. Unknown reasons remain explicit;
// none describes this field, not a verdict about the whole connection.
const QUALITY_REASONS = {
  none: { valueKey: "stats.quality.normal", icon: "check", tone: "off" },
  bandwidth: { valueKey: "stats.quality.bandwidth", icon: "gauge", hint: "bandwidth-limited", tone: "warn" },
  cpu: { valueKey: "stats.quality.cpu", icon: "cpu", hint: "encoder-limited", tone: "warn" },
  other: { valueKey: "stats.quality.other", icon: "alert", tone: "warn" },
  unclassified: { valueKey: "stats.quality.unclassified", icon: "alert", tone: "warn" },
} satisfies Record<string, { valueKey: CopyKey; icon: GlyphName; hint?: ComicKind | HintKind; tone: ComicTone }>;

function audioCodecWarnings(
  metrics: ConnectionMetrics,
  t: Translate,
): string[] {
  const codec = metrics.audioCodec;
  if (!codec || codec.toLowerCase() === "audio/opus") return [];
  return [t("stats.warn.audioCodec", { codec: codec.split("/").at(-1)! })];
}

export function secondaryMetrics(
  metrics: ConnectionMetrics,
  direction: "send" | "receive",
  t: Translate,
  media: "video" | "audio",
  presentation?: { metrics: ConnectionMetrics; note?: string },
): MetricGroup[] {
  const groups: MetricGroup[] = [];
  let values: MetricValue[] = [];
  const sampleCaption = (sample: ConnectionMetrics, source?: string) => [source, sample.sampleWindowMs === null ? undefined : t("connection.sampleWindow", { ms: String(Math.round(sample.sampleWindowMs)) })].filter(Boolean).join(" · ");
  const group = (label: CopyKey, note?: string) => { values = []; groups.push({ label, values, note }); };
  const addNumber = (
    label: MetricLabel,
    value: number | null,
    unit: string,
    digits = 0,
  ) => {
    if (value !== null && Number.isFinite(value)) {
      values.push({ label, value: reading(t, value, unit, digits) });
    }
  };
  if (media === "audio") {
    group("stats.group.encoding");
    if (metrics.audioCodec) values.push({ label: "voice.details.codec", value: metrics.audioCodec.split("/").at(-1)!.toUpperCase() });
    if (direction === "receive") {
      group("stats.group.playback");
      addNumber("stats.audioBuffer", metrics.audioJitterBufferDelayMs, " ms", 1);
      addNumber("stats.audioConcealedRate", metrics.audioConcealedSamplesPercent, "%", 1);
      addNumber("stats.audioConcealed", metrics.intervalAudioConcealmentEvents, "", 0);
    }
    return groups.filter(group => group.values.length);
  }
  group("stats.group.network", presentation ? sampleCaption(metrics) : undefined);
  addNumber("stats.rtt", metrics.rttMs, " ms");
  if (direction === "send") addNumber("stats.outgoing", metrics.availableOutgoingKbps, " kbps");
  else addNumber("stats.jitter", metrics.jitterMs, " ms", 1);
  group("stats.group.capture");
  if (metrics.codec) {
    const format = metrics.codec.split("/").at(-1)!;
    values.push({
      label: "stats.codec",
      value: VIDEO_CODEC_NAMES[format.toLowerCase() as SenderVideoCodec] ?? format,
    });
  }

  if (direction === "send") {
    if (metrics.qualityLimitationReason) {
      const { valueKey, ...presentation } = Object.hasOwn(QUALITY_REASONS, metrics.qualityLimitationReason)
        ? QUALITY_REASONS[metrics.qualityLimitationReason as keyof typeof QUALITY_REASONS]
        : QUALITY_REASONS.unclassified;
      values.push({
        ...presentation,
        label: "stats.qualityState",
        value: t(valueKey),
      });
    }
    const captureParts: string[] = [];
    if (metrics.captureWidth !== null && metrics.captureHeight !== null) {
      const captureResolution = `${metrics.captureWidth}x${metrics.captureHeight}`;
      if (captureResolution !== metrics.resolution) {
        captureParts.push(pictureSize(captureResolution));
      }
    }
    if (metrics.captureFramesPerSecond !== null) {
      const captureFps = reading(t, metrics.captureFramesPerSecond, " fps", 1);
      if (captureFps !== reading(t, metrics.framesPerSecond, " fps", 1)) captureParts.push(captureFps);
    }
    if (captureParts.length > 0) {
      values.push({ label: "stats.capture", value: captureParts.join(" · ") });
    }
    addNumber("stats.inputFps", metrics.mediaSourceFramesPerSecond, " fps", 1);
    const execution = metrics.encoderExecution === "hardware" || metrics.encoderExecution === "software"
      ? t(`stats.encoder.${metrics.encoderExecution}`) : null;
    if (metrics.encoderImplementation || execution) {
      const efficiency = metrics.powerEfficientEncoder === true ? "✓" : metrics.powerEfficientEncoder === false ? "✗" : null;
      values.push({
        label: "stats.encoder",
        value: [metrics.encoderImplementation, execution, efficiency].filter(Boolean).join(" · "),
      });
    }
    addNumber("stats.encodeMs", metrics.intervalEncodeMs, " ms", 1);
  } else {
    const playback = presentation?.metrics ?? metrics;
    group("stats.group.playback", presentation && sampleCaption(playback, presentation.note ?? t("connection.localDisplaySample")));
    addNumber("stats.dropped", playback.intervalFramesDropped, "", 0);
    addNumber("stats.decodeMs", playback.intervalDecodeMs, " ms", 1);
    addNumber("stats.freezeCount", playback.intervalFreezeCount, "", 0);
    addNumber("stats.freezeDuration", playback.intervalFreezeDurationMs, " ms", 1);
    addNumber("stats.videoBuffer", playback.videoJitterBufferDelayMs, " ms", 1);
  }

  group("stats.group.sourceAudio");
  addNumber("stats.audio", metrics.audioBitrateKbps, " kbps");
  addNumber("stats.audioLoss", metrics.audioPacketLossPercent, "%", 1);
  addNumber("stats.audioJitter", metrics.audioJitterMs, " ms", 1);

  if (direction === "receive") {
    const playback = presentation?.metrics ?? metrics;
    if (presentation) group("stats.group.localAudioPlayback", sampleCaption(playback, presentation.note ?? t("connection.localDisplaySample")));
    addNumber("stats.playoutDelta", playback.audioVideoPlayoutDeltaMs, " ms", 1);
    addNumber("stats.audioBuffer", playback.audioJitterBufferDelayMs, " ms", 1);
    addNumber("stats.audioConcealedRate", playback.audioConcealedSamplesPercent, "%", 1);
    addNumber("stats.audioConcealed", playback.intervalAudioConcealmentEvents, "", 0);
  }

  return groups.filter(group => group.values.length);
}

export function MetricGroups({ groups }: { groups: readonly MetricGroup[] }) {
  const { t } = useCopy();
  if (!groups.length) return null;
  return <div className="lr-metric-groups" role="group" aria-label={t("stats.more")}>
    {groups.map(group => <section className="lr-metric-group" key={group.label} aria-label={t(group.label)}>
      <h4 className="lr-metric-group-label">{t(group.label)}{group.note && <small>{group.note}</small>}</h4>
      <div className="lr-meter">{group.values.map(value => <MetricCell key={value.label} {...value} />)}</div>
    </section>)}
  </div>;
}

export function MetricCell({ icon, label, value, hint, description: ownDescription, note, reference, tone = "off" }: MetricValue) {
  const { t } = useCopy();
  const presentation = METRIC_PRESENTATION[label];
  const resolvedKind = hint ?? ("hint" in presentation ? presentation.hint : undefined);
  const descriptionKey = ownDescription ?? metricDescriptionKey(label);
  const description = descriptionKey ? t(descriptionKey) : undefined;
  const resolvedIcon = icon ?? presentation.icon;
  const tooltipNote = [note, reference].filter(Boolean).join("\n") || undefined;
  const guidance = resolvedKind ? { kind: resolvedKind, text: metricHintText(label, t, value, tooltipNote) } : {
    content: <span className="lr-tip-metric">
      <span className="lr-tip-metric-head">
        <Glyph name={resolvedIcon} size={14} />
        <strong>{t(label)}</strong>
        <span className="lr-tip-metric-val">{value}</span>
      </span>
      {description && <span className="lr-tip-metric-desc">{description}</span>}
      {note && <span className="lr-tip-metric-note">{note}</span>}
      {reference && <span className="lr-tip-metric-note">{reference}</span>}
    </span>,
  };
  return (
    <Tooltip className={"wide" in presentation ? "is-wide" : undefined} toggleOnClick {...guidance} tone={tone} motion={tone === "warn" ? "still" : "demo"}>
    <button type="button" className="lr-meter-cell" data-metric={label}
      data-wrap-value={"wrap" in presentation && presentation.wrap ? "" : undefined} aria-label={`${t(label)} · ${value}`}
      style={{ border: 0, color: "inherit", font: "inherit", textAlign: "start" }}>
      <Glyph name={resolvedIcon} size={16} />
      <span className="lr-meter-text">
        <b>{value}</b>
        <small>{t(label)}</small>
        {reference && <small className="lr-meter-ref">{reference}</small>}
      </span>
    </button>
    </Tooltip>
  );
}

export function MetricDetailsToggle({ expanded, onToggle, controls }: {
  expanded: boolean; onToggle: (expanded: boolean) => void; controls: string;
}) {
  const { t } = useCopy();
  return <button type="button" className="lr-disclosure-summary lr-metrics-more" aria-expanded={expanded} aria-controls={controls}
    onClick={() => onToggle(!expanded)}>
    <Glyph name="chevron" size={16} />
    <span>{t("stats.more")}</span>
  </button>;
}

export function MetricCells({
  metrics, presentation,
  direction,
  media = "video",
  primary = true,
}: {
  metrics: ConnectionMetrics;
  presentation?: { metrics: ConnectionMetrics; note?: string };
  direction: "send" | "receive";
  media?: "video" | "audio";
  primary?: boolean;
}) {
  const { t } = useCopy();
  const picture = presentation?.metrics ?? metrics;
  const primaryValues: MetricValue[] = media === "audio" ? [
    { label: "stats.audio", value: reading(t, metrics.bitrateKbps, " kbps") },
    { label: "stats.rtt", value: reading(t, metrics.rttMs, " ms") },
    { label: "stats.loss", value: reading(t, metrics.packetLossPercent, "%", 1) },
    { label: "stats.audioJitter", value: reading(t, metrics.jitterMs, " ms", 1) },
  ] : [
    { label: "stats.resolution", value: picture.resolution ? pictureSize(picture.resolution) : t("connection.noSample") },
    frameRateReading(t, picture.framesPerSecond === null ? null : [picture.framesPerSecond], direction),
    { label: "stats.bitrate", value: reading(t, metrics.bitrateKbps, " kbps") },
    { label: "stats.loss", value: reading(t, metrics.packetLossPercent, "%", 1) },
  ];
  const secondary = secondaryMetrics(metrics, direction, t, media, presentation);
  const warnings = audioCodecWarnings(metrics, t);

  return (
    <>
      {primary && <div className="lr-meter" role="group" aria-label={t("stats.title")}>
        {primaryValues.map((value) => <MetricCell key={value.label} {...value} />)}
      </div>}
      <MetricGroups groups={secondary} />
      {primary && warnings.map((warning) => (
        <Pill icon="alert" label={warning} key={warning} />
      ))}
    </>
  );
}

export function ConnectionSummaryCells({ samples, direction, media, excludePictureSummary }: {
  samples: readonly ConnectionMetricSample[]; direction: "send" | "receive"; media: "video" | "audio";
  excludePictureSummary?: boolean;
}) {
  const { t } = useCopy();
  const summary = summarizeConnectionMetrics(samples, direction);
  // One link reads as itself; only several are added up or averaged, and say so.
  const several = samples.length > 1;
  const warnings = [...new Set(samples.flatMap(sample => audioCodecWarnings(sample.metrics, t)))];
  const coverageNote = (count: number) => count > 0 && count < summary.pictureCount
    ? t("stats.measuredStreams", { count: String(count), total: String(summary.pictureCount) }) : undefined;
  const values: MetricValue[] = media === "audio" ? [{ label: several ? "stats.avgRtt" : "stats.rtt", value: reading(t, summary.rttMs, " ms") }]
    : excludePictureSummary ? [] : [
    { ...resolutionReading(t, summary.resolution), note: coverageNote(summary.resolutionCount) },
    { ...frameRateReading(t, summary.framesPerSecond, direction), note: coverageNote(summary.fpsCount) },
  ];
  values.splice(media === "video" ? values.length : 0, 0, {
    label: media === "video" ? several ? "stats.totalVideoBitrate" : "stats.bitrate" : several ? "stats.totalVoiceBitrate" : "stats.audio", value: reading(t, summary.bitrateKbps, " kbps"),
  });
  values.push({ label: direction === "send" && several ? "stats.avgLoss" : "stats.loss", value: reading(t, summary.packetLossPercent, "%", 1) });
  if (media === "audio") values.push({ label: several ? "stats.avgJitter" : "stats.audioJitter", value: reading(t, summary.jitterMs, " ms", 1) });
  return <><div className="lr-meter" role="group" aria-label={t("stats.title")}>
    {values.map(value => <MetricCell key={value.label} {...value} />)}
  </div>{warnings.map(warning => <Pill icon="alert" label={warning} key={warning} />)}</>;
}
