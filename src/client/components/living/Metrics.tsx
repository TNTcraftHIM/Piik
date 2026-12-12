// Connection metrics as living-room meter cells: glyph + value, plus the
// localized label. Secondary metrics expand behind a chevron.
import { useId } from "react";
import { Glyph, type GlyphName } from "../../ui/icons";
import { useCopy, type CopyKey } from "../../ui/copy";
import { Tooltip } from "./Tooltip";
import { Pill } from "./primitives";
import type { ConnectionMetrics } from "../../types";
import { formatPacketLossPercent, summarizeConnectionMetrics, type ConnectionMetricSample } from "../connection-details";
import { METRIC_PRESENTATION, metricDescriptionKey, metricHintText, type MetricLabel } from "./metric-presentation";
import type { ComicKind, HintKind } from "../../ui/visual-kinds";
import type { ComicTone } from "./comic-presentation";

interface MetricValue {
  icon?: GlyphName;
  label: MetricLabel;
  value: string;
  hint?: ComicKind | HintKind;
  note?: string;
  tone?: ComicTone;
}

interface MetricGroup { label: CopyKey; values: MetricValue[]; note?: string }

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
  t: (key: CopyKey, vars?: Record<string, string>) => string,
): string[] {
  const codec = metrics.audioCodec;
  if (!codec || codec.toLowerCase() === "audio/opus") return [];
  return [t("stats.warn.audioCodec", { codec: codec.split("/").at(-1)! })];
}

export function secondaryMetrics(
  metrics: ConnectionMetrics,
  direction: "send" | "receive",
  t: (key: CopyKey, vars?: Record<string, string>) => string,
  media: "video" | "audio",
  presentation?: { metrics: ConnectionMetrics; note?: string },
): MetricGroup[] {
  const groups: MetricGroup[] = [];
  let values: MetricValue[] = [];
  const sampleCaption = (sample: ConnectionMetrics, source?: string) => [source, sample.sampleWindowMs === null ? undefined : t("connection.sampleWindow", { ms: String(Math.round(sample.sampleWindowMs)) })].filter(Boolean).join(" · ");
  const group = (label: CopyKey, note?: string) => { values = []; groups.push({ label, values, note }); };
  const readable = (value: number | null, digits = 0): string =>
    value === null || !Number.isFinite(value) ? t("stats.unknown") : value.toFixed(digits);
  const addNumber = (
    label: MetricLabel,
    value: number | null,
    unit: string,
    digits = 0,
  ) => {
    if (value !== null && Number.isFinite(value)) {
      values.push({ label, value: `${readable(value, digits)} ${unit}` });
    }
  };
  if (media === "audio") {
    group("stats.group.encoding");
    if (metrics.audioCodec) values.push({ label: "voice.details.codec", value: metrics.audioCodec.split("/").at(-1)!.toUpperCase() });
    if (direction === "receive") {
      group("stats.group.playback");
      addNumber("stats.audioBuffer", metrics.audioJitterBufferDelayMs, "ms", 1);
      if (metrics.audioConcealedSamplesPercent !== null) values.push({ label: "stats.audioConcealedRate",
        value: formatPacketLossPercent(metrics.audioConcealedSamplesPercent, t("stats.unknown")) });
      addNumber("stats.audioConcealed", metrics.intervalAudioConcealmentEvents, "", 0);
    }
    return groups.filter(group => group.values.length);
  }
  group("stats.group.network", presentation ? sampleCaption(metrics) : undefined);
  addNumber("stats.rtt", metrics.rttMs, "ms");
  if (direction === "send") addNumber("stats.outgoing", metrics.availableOutgoingKbps, "kbps");
  else addNumber("stats.jitter", metrics.jitterMs, "ms", 1);
  group("stats.group.capture");
  if (metrics.codec) {
    values.push({
      label: "stats.codec",
      value: metrics.codec.split("/").at(-1)!,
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
        captureParts.push(captureResolution);
      }
    }
    if (metrics.captureFramesPerSecond !== null) {
      const captureFps = readable(metrics.captureFramesPerSecond, 1);
      if (
        metrics.framesPerSecond === null ||
        !Number.isFinite(metrics.framesPerSecond) ||
        captureFps !== metrics.framesPerSecond.toFixed(1)
      ) {
        captureParts.push(`${captureFps} fps`);
      }
    }
    if (captureParts.length > 0) {
      values.push({ label: "stats.capture", value: captureParts.join(" · ") });
    }
    addNumber("stats.inputFps", metrics.mediaSourceFramesPerSecond, "fps", 1);
    const execution = metrics.encoderExecution === "hardware" || metrics.encoderExecution === "software"
      ? t(`stats.encoder.${metrics.encoderExecution}`) : null;
    if (metrics.encoderImplementation || execution) {
      const efficiency = metrics.powerEfficientEncoder === true ? "✓" : metrics.powerEfficientEncoder === false ? "✗" : null;
      values.push({
        label: "stats.encoder",
        value: [metrics.encoderImplementation, execution, efficiency].filter(Boolean).join(" · "),
      });
    }
    addNumber("stats.encodeMs", metrics.intervalEncodeMs, "ms", 1);
  } else {
    const playback = presentation?.metrics ?? metrics;
    group("stats.group.playback", presentation && sampleCaption(playback, presentation.note ?? t("connection.localDisplaySample")));
    addNumber("stats.dropped", playback.intervalFramesDropped, "", 0);
    addNumber("stats.decodeMs", playback.intervalDecodeMs, "ms", 1);
    addNumber("stats.freezeCount", playback.intervalFreezeCount, "", 0);
    addNumber("stats.freezeDuration", playback.intervalFreezeDurationMs, "ms", 1);
    addNumber("stats.videoBuffer", playback.videoJitterBufferDelayMs, "ms", 1);
  }

  group("stats.group.sourceAudio");
  addNumber("stats.audio", metrics.audioBitrateKbps, "kbps");
  if (metrics.audioPacketLossPercent !== null) {
    values.push({
      label: "stats.audioLoss",
      value: formatPacketLossPercent(metrics.audioPacketLossPercent, t("stats.unknown")),
    });
  }
  addNumber("stats.audioJitter", metrics.audioJitterMs, "ms", 1);

  if (direction === "receive") {
    const playback = presentation?.metrics ?? metrics;
    if (presentation) group("stats.group.localAudioPlayback", sampleCaption(playback, presentation.note ?? t("connection.localDisplaySample")));
    addNumber("stats.playoutDelta", playback.audioVideoPlayoutDeltaMs, "ms", 1);
    addNumber("stats.audioBuffer", playback.audioJitterBufferDelayMs, "ms", 1);
    if (playback.audioConcealedSamplesPercent !== null) {
      values.push({
        label: "stats.audioConcealedRate",
        value: formatPacketLossPercent(playback.audioConcealedSamplesPercent, t("stats.unknown")),
      });
    }
    addNumber("stats.audioConcealed", playback.intervalAudioConcealmentEvents, "", 0);
  }

  return groups.filter(group => group.values.length);
}

export function MetricGroups({ groups, id }: { groups: readonly MetricGroup[]; id?: string }) {
  const { t } = useCopy();
  if (!groups.length) return null;
  return <div id={id} className="lr-metric-groups" role="group" aria-label={t("stats.more")}>
    {groups.map(group => <section className="lr-metric-group" key={group.label} aria-label={t(group.label)}>
      <h4 className="lr-metric-group-label">{t(group.label)}{group.note && <small> · {group.note}</small>}</h4>
      <div className="lr-meter">{group.values.map(value => <MetricCell key={value.label} {...value} />)}</div>
    </section>)}
  </div>;
}

export function MetricCell({ icon, label, value, hint, note, tone = "off" }: MetricValue) {
  const { t } = useCopy();
  const presentation = METRIC_PRESENTATION[label];
  const resolvedKind = hint ?? ("hint" in presentation ? presentation.hint : undefined);
  const descriptionKey = metricDescriptionKey(label);
  const description = descriptionKey ? t(descriptionKey) : undefined;
  const resolvedIcon = icon ?? presentation.icon;
  const guidance = resolvedKind ? { kind: resolvedKind, text: metricHintText(label, t, value, note) } : {
    content: <span className="lr-tip-metric">
      <span className="lr-tip-metric-head">
        <Glyph name={resolvedIcon} size={14} />
        <strong>{t(label)}</strong>
        <span className="lr-tip-metric-val">{value}</span>
      </span>
      {description && <span className="lr-tip-metric-desc">{description}</span>}
      {note && <span className="lr-tip-metric-note">{note}</span>}
    </span>,
  };
  return (
    <Tooltip toggleOnClick {...guidance} tone={tone} motion={tone === "warn" ? "still" : "demo"}>
    <button type="button" className="lr-meter-cell" data-metric={label}
      data-wrap-value={"wrap" in presentation && presentation.wrap ? "" : undefined} aria-label={`${t(label)} · ${value}`}
      style={{ border: 0, color: "inherit", font: "inherit", textAlign: "start" }}>
      <Glyph name={resolvedIcon} size={16} />
      <span className="lr-meter-text">
        <b>{value}</b>
        <small>{t(label)}</small>
      </span>
    </button>
    </Tooltip>
  );
}

export function MetricDetailsToggle({ expanded, onToggle, controls }: {
  expanded: boolean; onToggle: (expanded: boolean) => void; controls: string;
}) {
  const { t } = useCopy();
  const moreTitle = t(expanded ? "stats.less" : "stats.more");
  return (
    <button
      type="button"
      className={`lr-btn lr-metrics-more${expanded ? " is-open" : ""}`}
      aria-label={moreTitle}
      aria-expanded={expanded}
      aria-controls={controls}
      onClick={() => onToggle(!expanded)}
    >
      <Glyph name="chevron" size={15} />
      <span className="lr-cap">{t("stats.more")}</span>
    </button>
  );
}

function connectionFpsLabel(direction: "send" | "receive", range = false): MetricLabel {
  if (direction === "receive") return range ? "stats.decodeFpsRange" : "stats.decodeFps";
  return range ? "stats.outputFpsRange" : "stats.outputFps";
}

export function MetricCells({
  metrics, presentation,
  direction,
  expanded,
  onToggle,
  media = "video",
  primary = true,
}: {
  metrics: ConnectionMetrics;
  presentation?: { metrics: ConnectionMetrics; note?: string };
  direction: "send" | "receive";
  expanded: boolean;
  onToggle?: (expanded: boolean) => void;
  media?: "video" | "audio";
  primary?: boolean;
}) {
  const { t } = useCopy();
  const picture = presentation?.metrics ?? metrics;
  const primaryValues: MetricValue[] = media === "audio" ? [
    { label: "stats.audio", value: metrics.bitrateKbps === null ? t("stats.unknown") : `${metrics.bitrateKbps.toFixed(0)} kbps` },
    { label: "stats.rtt", value: metrics.rttMs === null ? t("stats.unknown") : `${metrics.rttMs.toFixed(0)} ms` },
    { label: "stats.audioLoss", value: formatPacketLossPercent(metrics.packetLossPercent, t("stats.unknown")) },
    { label: "stats.audioJitter", value: metrics.jitterMs === null ? t("stats.unknown") : `${metrics.jitterMs.toFixed(1)} ms` },
  ] : [
    { label: "stats.resolution", value: picture.resolution ?? t("stats.unknown") },
    {
      label: connectionFpsLabel(direction),
      value: picture.framesPerSecond === null || !Number.isFinite(picture.framesPerSecond)
        ? t("stats.unknown")
        : `${picture.framesPerSecond.toFixed(1)} fps`,
    },
    {
      label: "stats.bitrate",
      value: metrics.bitrateKbps === null || !Number.isFinite(metrics.bitrateKbps)
        ? t("stats.unknown")
        : `${metrics.bitrateKbps.toFixed(0)} kbps`,
    },
    { label: "stats.loss", value: formatPacketLossPercent(metrics.packetLossPercent, t("stats.unknown")) },
  ];
  const secondary = secondaryMetrics(metrics, direction, t, media, presentation);
  const warnings = audioCodecWarnings(metrics, t);
  const secondaryId = useId();

  return (
    <>
      {primary && <div className="lr-meter" role="group" aria-label={t("stats.title")}>
        {primaryValues.map((value) => <MetricCell key={value.label} {...value} />)}
      </div>}
      {secondary.length > 0 && onToggle && <MetricDetailsToggle expanded={expanded} onToggle={onToggle} controls={secondaryId} />}
      {expanded && <MetricGroups groups={secondary} id={secondaryId} />}
      {primary && warnings.map((warning) => (
        <Pill icon="alert" label={warning} comic="warning" key={warning} />
      ))}
    </>
  );
}

export function ConnectionSummaryCells({ samples, direction, media }: {
  samples: readonly ConnectionMetricSample[]; direction: "send" | "receive"; media: "video" | "audio";
}) {
  const { t } = useCopy();
  const summary = summarizeConnectionMetrics(samples, direction);
  const warnings = [...new Set(samples.flatMap(sample => audioCodecWarnings(sample.metrics, t)))];
  const number = (value: number | null, unit: string, digits = 0) => value === null ? t("stats.unknown") : `${value.toFixed(digits)} ${unit}`;
  const resolutionRange = summary.resolution && summary.resolution[0] !== summary.resolution[1];
  const fpsRange = summary.framesPerSecond && summary.framesPerSecond[0] !== summary.framesPerSecond[1];
  const coverageNote = (count: number) => count > 0 && count < samples.length
    ? t("stats.measuredStreams", { count: String(count), total: String(samples.length) }) : undefined;
  const values: MetricValue[] = media === "video" ? [
    { label: resolutionRange ? "stats.resolutionRange" : "stats.resolution", note: coverageNote(summary.resolutionCount), value: summary.resolution
      ? resolutionRange ? summary.resolution.join(" – ") : summary.resolution[0] : t("stats.unknown") },
    { label: connectionFpsLabel(direction, !!fpsRange), note: coverageNote(summary.fpsCount), value: summary.framesPerSecond
      ? `${fpsRange ? summary.framesPerSecond.map(value => value.toFixed(1)).join("–") : summary.framesPerSecond[0].toFixed(1)} fps` : t("stats.unknown") },
  ] : [{ label: "stats.avgRtt", value: number(summary.rttMs, "ms") }];
  values.splice(media === "video" ? 2 : 0, 0, {
    label: media === "video" ? "stats.totalVideoBitrate" : "stats.totalVoiceBitrate", value: number(summary.bitrateKbps, "kbps"),
  });
  values.push({ label: direction === "send" ? "stats.avgLoss" : "stats.loss", value: formatPacketLossPercent(summary.packetLossPercent, t("stats.unknown")) });
  if (media === "audio") values.push({ label: "stats.avgJitter", value: number(summary.jitterMs, "ms", 1) });
  return <><div className="lr-meter" role="group" aria-label={t("stats.title")}>
    {values.map(value => <MetricCell key={value.label} {...value} />)}
  </div>{warnings.map(warning => <Pill icon="alert" label={warning} comic="warning" key={warning} />)}</>;
}
