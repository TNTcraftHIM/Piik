import { Fragment, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { MAX_AUDIO_SEND_BITRATE, MIN_AUDIO_BITRATE } from "../../../shared/core-limits";
import {
  QUALITY_PROFILES, QUALITY_PROFILE_KEYS, QUALITY_RESOLUTIONS, DEGRADATION_PREFERENCE_KEYS, qualityResolutionEqual,
  matchingQualityProfileId, supportsCaptureResolution, MIN_VIDEO_FRAMERATE, MIN_VIDEO_BITRATE,
  MAX_VIDEO_FRAMERATE, MAX_VIDEO_BITRATE, type QualityProfile, type QualityProfileId, type QualityResolution,
  SCREEN_AUDIO_BITRATES, type ScreenAudioPreset, type DegradationPreference,
} from "../../media/quality";
import { useCopy, type CopyKey } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { Btn, Cap, Chip, RangeSlider } from "./primitives";
import { QualityTileGlyph } from "./QualityTileGlyph";
import { NumberControl } from "./NumberControl";
import { Tooltip } from "./Tooltip";
import { floorVideoCodecs, isBetterVideoCodec, VIDEO_CODEC_NAMES, type BrowserVideoCodecMode, type SenderVideoCodec } from "../../webrtc/video-codec";
import type { EncodingExecution } from "../../native/wire";

const PRESET_LABELS: Record<QualityProfileId, CopyKey> = {
  "720p30": "host.quality.light",
  "1080p30": "host.quality.hd",
  "1080p60": "host.quality.highFps",
};

const RESOLUTION_HINTS: Partial<Record<keyof typeof QUALITY_RESOLUTIONS, CopyKey>> = {
  "1440p": "host.video.resolution1440p",
  "2160p": "host.video.resolution2160p",
};

/** `lockedReason` disables the choice and replaces each hint with why it cannot change now. */
/** Auto and the formats every viewer plays stand in the row; More codecs, beside the heading, adds the advanced ones to
    its end. A chosen advanced codec is always in the row. */
export function VideoCodecControl({ value, formats = floorVideoCodecs("h264"), disabled, lockedReason, unavailableReason, advancedUnavailableReason, onChange }: {
  advancedUnavailableReason?: string;
  value: BrowserVideoCodecMode; formats?: readonly SenderVideoCodec[]; disabled?: boolean; lockedReason?: string; unavailableReason?: string; onChange: (mode: BrowserVideoCodecMode) => void;
}) {
  const { t } = useCopy();
  const id = useId();
  const primary = (["auto", "h264", "vp8"] as const).filter(mode => mode === "auto" || mode === value || formats.includes(mode));
  const more = (["av1", "h265"] as const).filter(mode => mode === value || formats.includes(mode));
  const [expanded, setExpanded] = useState(false);
  const chosenMore = isBetterVideoCodec(value);
  const labelFor = (mode: BrowserVideoCodecMode) => mode === "auto" ? t("host.advanced.codec.auto") : VIDEO_CODEC_NAMES[mode];
  const chip = (mode: BrowserVideoCodecMode) => {
    const unavailable = isBetterVideoCodec(mode) && advancedUnavailableReason ? advancedUnavailableReason
      : mode !== "auto" && !formats.includes(mode) ? unavailableReason ?? t("channel.error.videoCodecUnsupported") : undefined;
    const label = labelFor(mode);
    return <Chip key={mode} name={`${id}-codec`} value={mode} selected={mode === value} disabled={disabled || !!lockedReason || !!unavailable}
      title={label} textTooltip hintText={lockedReason ?? unavailable ?? t(`host.advanced.codec.${mode}Hint`)} onClick={() => onChange(mode)}>
      {label}
    </Chip>;
  };
  return <div className="lr-door-group lr-codec-controls">
    <div className="lr-quality-heading">
      <span className="lr-door-glyph"><Glyph name="puzzle" size={19} /><Cap k="host.advanced.codec" /></span>
      {more.length > 0 && !chosenMore && <Btn icon="chevron" cap="host.advanced.codec.more" title="host.advanced.codec.more" size="dense" quiet
        className="lr-codec-more" expanded={expanded} controls={`${id}-row`} onClick={() => setExpanded(value => !value)} />}
    </div>
    <div id={`${id}-row`} className="lr-row-group" role="group" aria-label={t("host.advanced.codec")}>
      {primary.map(chip)}
      {(expanded || chosenMore) && more.map(chip)}
    </div>
  </div>;
}

export function EncodingExecutionControl({ value, disabled, lockedReason, manualUnavailableReason, hardwareUnavailableReason, softwareAvailable, onChange }: {
  hardwareUnavailableReason?: string;
  value: EncodingExecution; disabled?: boolean; lockedReason?: string; manualUnavailableReason?: string; softwareAvailable: boolean; onChange: (mode: EncodingExecution) => void;
}) {
  const { t } = useCopy();
  const id = useId();
  return <div className="lr-door-group">
    <div className="lr-quality-heading"><span className="lr-door-glyph"><Glyph name="sliders" size={19} /><Cap k="host.advanced.execution" /></span></div>
    <div className="lr-row-group" role="group" aria-label={t("host.advanced.execution")}>
      {(["auto", "hardware", "software"] as const).filter(mode => !manualUnavailableReason || mode === "auto" || mode === value).map(mode => {
        const unavailable = mode === "auto" ? undefined : manualUnavailableReason
          ?? (mode === "hardware" ? hardwareUnavailableReason : !softwareAvailable
            ? t(value === mode ? "host.sourcePicker.softwareUnavailable" : "channel.error.captureEncodingUnsupported") : undefined);
        const hint = lockedReason ?? unavailable ?? t(`host.advanced.execution.${mode}Hint`);
        return <Chip key={mode} name={`${id}-execution`} value={mode} selected={mode === value}
          disabled={disabled || !!lockedReason || !!unavailable} title={t(`host.advanced.execution.${mode}`)}
          textTooltip hintText={hint} onClick={() => onChange(mode)}>
          {t(`host.advanced.execution.${mode}`)}
        </Chip>;
      })}
    </div>
  </div>;
}

/** A preset names itself and says the value it stands for. */
function PresetTile({ name, value, hint, align = "center", selected, disabled, onSelect, children }: {
  name: string; value: string; hint: string; align?: "start" | "center"; selected: boolean; disabled: boolean; onSelect(): void; children?: ReactNode;
}) {
  return <Tooltip align={align} text={hint}>
    <button type="button" className={`lr-tile${selected ? " is-selected" : ""}`} aria-pressed={selected}
      aria-label={`${name} · ${value}`} disabled={disabled} onClick={onSelect}>
      {children}
      <strong>{name}</strong>
      <small>{value}</small>
    </button>
  </Tooltip>;
}

/** The value of one's own follows the presets it departs from. */
function CustomValue({ children }: { children: ReactNode }) {
  return <div className="lr-quality-custom">
    <span className="lr-quality-custom-label"><Glyph name="pencil" size={16} /><Cap k="host.video.custom" /></span>
    {children}
  </div>;
}

export function QualityPresets({ selected, disabled = false, busy = false, onSelect }: {
  selected: QualityProfileId | null;
  disabled?: boolean;
  busy?: boolean;
  onSelect: (id: QualityProfileId) => void;
}) {
  const { t } = useCopy();
  return <div className="lr-tiles" aria-busy={busy}>
    {(Object.keys(QUALITY_PROFILES) as QualityProfileId[]).map((id, index) => {
      const profile = QUALITY_PROFILES[id];
      const caption = t(QUALITY_PROFILE_KEYS[id]);
      return <PresetTile key={id} name={t(PRESET_LABELS[id])} value={caption} align={index === 0 ? "start" : "center"}
        hint={t("host.quality.title", { label: caption, mbps: (profile.maxBitrate / 1_000_000).toFixed(0) })}
        selected={selected === id} disabled={disabled} onSelect={() => onSelect(id)}>
        <QualityTileGlyph resolution={`${profile.resolution.height}p`} framerate={profile.maxFramerate} />
      </PresetTile>;
    })}
  </div>;
}

/** A closed row's current value: the matching preset by its name, otherwise the limits themselves. */
export function QualitySummary({ value }: { value: QualityProfile }) {
  const { t } = useCopy();
  const preset = matchingQualityProfileId(value);
  return preset ? <span className="lr-sharing-picture-summary">
    <span>{t(PRESET_LABELS[preset])}</span><span>{t(QUALITY_PROFILE_KEYS[preset])}</span>
  </span> : <PictureSettingsSummary value={value} />;
}

export function PictureSettingsSummary({ value }: { value: QualityProfile }) {
  const { t } = useCopy();
  return <span className="lr-sharing-picture-summary" aria-label={t("host.settings.pictureLimits")}>
    <span>{value.resolution.width} × {value.resolution.height}</span>
    <span>{value.maxFramerate} fps</span>
    <span>{value.maxBitrate / 1_000_000} Mbps</span>
  </span>;
}

export function ResolutionControl({ value, disabled, onChange }: {
  value: QualityResolution;
  disabled: boolean;
  onChange: (resolution: QualityResolution) => void;
}) {
  const { t } = useCopy();
  const controls = useRef<HTMLDivElement>(null);
  const [invalid, setInvalid] = useState(false);
  const errorId = useId();
  const axes = ["width", "height"] as const;
  const reset = (container: HTMLElement) => {
    setInvalid(false);
    for (const axis of axes) container.querySelector<HTMLInputElement>(`input[name="${axis}"]`)!.value = String(value[axis]);
  };
  useEffect(() => { reset(controls.current!); }, [value.width, value.height]);
  const apply = (container: HTMLElement) => {
    const width = container.querySelector<HTMLInputElement>('input[name="width"]')!;
    const height = container.querySelector<HTMLInputElement>('input[name="height"]')!;
    if (![width, height].every(input => input.validity.valid && Number.isFinite(input.valueAsNumber))) {
      setInvalid(true);
      return;
    }
    const next = { width: width.valueAsNumber, height: height.valueAsNumber };
    if (!supportsCaptureResolution(next)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    if (!qualityResolutionEqual(value, next)) onChange(next);
  };
  return <div className="lr-resolution-controls" ref={controls}
    onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) apply(event.currentTarget);
    }}
    onKeyDown={event => {
      if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
          !(event.target instanceof HTMLInputElement) || (event.key !== "Enter" && event.key !== "Escape")) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape" && event.repeat) return;
      if (event.key === "Escape") reset(event.currentTarget);
      event.target.blur();
    }}>
    <div className="lr-quality-heading">
      <span className="lr-door-glyph"><Glyph name="expand" size={19} /><Cap k="host.advanced.resolution" /></span>
    </div>
    <div className="lr-row-group" role="group" aria-label={t("host.advanced.resolution")}>
      {Object.entries(QUALITY_RESOLUTIONS).map(([label, resolution]) => <Chip key={label}
        selected={qualityResolutionEqual(value, resolution)}
        disabled={disabled}
        title={label} textTooltip
        hintText={t(RESOLUTION_HINTS[label as keyof typeof QUALITY_RESOLUTIONS] ?? "host.video.resolutionPreset", {
          width: String(resolution.width), height: String(resolution.height),
        })} onClick={() => {
          // Selecting even the current preset replaces an unsubmitted draft.
          reset(controls.current!);
          onChange(resolution);
        }}>{label}</Chip>)}
    </div>
    <CustomValue>
      <Tooltip text={t("host.video.resolutionHint")}>
        <span className="lr-input lr-video-size"
          role="group" aria-label={t("host.advanced.resolution")}>
          {axes.map((axis, index) => <Fragment key={axis}>
            {index === 1 ? <span aria-hidden="true">×</span> : null}
            <input type="number" inputMode="numeric" name={axis} defaultValue={value[axis]} required
              min={2} step={2} disabled={disabled}
              aria-invalid={invalid || undefined} aria-describedby={invalid ? errorId : undefined}
              onInput={() => setInvalid(false)}
              aria-label={t(axis === "width" ? "host.video.width" : "host.video.height")} />
          </Fragment>)}
          <span aria-hidden="true">px</span>
        </span>
      </Tooltip>
    </CustomValue>
    {invalid && <small id={errorId} className="lr-quality-validation c3-settings-error" role="alert">{t("host.video.resolutionInvalid")}</small>}
  </div>;
}

const AUDIO_QUALITY_CAPTIONS: Record<ScreenAudioPreset, CopyKey> = {
  saver: "host.advanced.audio.saver",
  music: "host.advanced.audio.music",
  "very-high": "host.advanced.audio.veryHigh",
};
const VOICE_QUALITY_CAPTIONS: Record<ScreenAudioPreset, CopyKey> = {
  saver: "voice.quality.saver", music: "voice.quality.standard", "very-high": "voice.quality.clear",
};

export function VideoRateControls({ value, disabled, onChange }: {
  value: QualityProfile;
  disabled: boolean;
  onChange: (value: Partial<Pick<QualityProfile, "maxFramerate" | "maxBitrate">>) => void;
}) {
  const { t } = useCopy();
  const controls = [
    { name: "maxFramerate", label: "host.advanced.framerate", icon: "frames",
      inputHint: "host.video.inputHint",
      value: value.maxFramerate, min: MIN_VIDEO_FRAMERATE, max: MAX_VIDEO_FRAMERATE, step: 1, buttonSteps: 1, unit: "fps",
      sliderMin: 15, sliderMax: 60, sliderStep: 5,
      change: (maxFramerate: number) => onChange({ maxFramerate }) },
    // The rate is a whole number of bits a second. Its least value and its step are that unit seen in Mbps,
    // so the field's sentences give the upper limit alone.
    { name: "maxBitrate", label: "host.advanced.bitrate", icon: "gauge",
      inputHint: "host.video.rateInputHint", invalid: "host.quality.invalidRate",
      value: value.maxBitrate / 1_000_000, min: MIN_VIDEO_BITRATE / 1_000_000,
      max: MAX_VIDEO_BITRATE / 1_000_000, step: 0.000001, buttonSteps: 100_000, unit: "Mbps",
      sliderMin: 2, sliderMax: 12, sliderStep: 0.5,
      change: (mbps: number) => onChange({ maxBitrate: Math.round(mbps * 1_000_000) }) },
  ] as const;
  return <div className="lr-sharing-limits">
    {controls.map(control => {
      // Keep the slider on its own steps; typed values must never be rounded by the DOM.
      const commonValue = Math.min(control.sliderMax, Math.max(control.sliderMin,
        Math.round(control.value / control.sliderStep) * control.sliderStep));
      const custom = control.value !== commonValue;
      const range = { min: String(control.min), max: String(control.max), unit: control.unit };
      return <NumberControl key={control.name} {...control}
        className="lr-quality-rate" label={t(control.label)}
        invalidMessage={"invalid" in control ? t(control.invalid, range) : undefined}
        disabled={disabled} onChange={control.change}>
        {(input, select) => <>
          <div className="lr-quality-heading">
            <span className="lr-door-glyph"><Glyph name={control.icon} size={19} /><Cap k={control.label} /></span>
            <Tooltip text={t(control.inputHint, range)}>
              {input}
            </Tooltip>
          </div>
          {custom ? <CustomValue>
            <Tooltip text={t("host.video.returnCommonHint", {
              value: String(commonValue), unit: control.unit,
            })}>
              <button type="button" className="lr-btn is-dense" disabled={disabled}
                aria-label={`${t(control.label)}\n${t("host.video.returnCommonHint", { value: String(commonValue), unit: control.unit })}`}
                onClick={event => {
                  const group = event.currentTarget.closest(".lr-quality-rate");
                  select(commonValue);
                  // The return button disappears; keep keyboard focus in this field.
                  if (event.detail === 0) requestAnimationFrame(() => group?.querySelector<HTMLInputElement>('input[type="number"]')?.focus());
                }}>
                <Glyph name="sliders" size={17} /><Cap k="host.video.returnCommon" />
              </button>
            </Tooltip>
          </CustomValue> : <>
            <RangeSlider min={control.sliderMin} max={control.sliderMax} step={control.sliderStep}
              value={control.value} disabled={disabled}
              aria-label={`${t(control.label)}\n${t("host.video.commonRange")}`}
              onChange={event => select(event.currentTarget.valueAsNumber)}
              onClick={event => select(event.currentTarget.valueAsNumber)} />
            <div className="lr-quality-range-labels" aria-hidden="true">
              <span>{control.sliderMin}</span>
              <span>{control.sliderMax} {control.unit}</span>
            </div>
          </>}
        </>}
      </NumberControl>;
    })}
  </div>;
}

export function AudioBitrateControl({ value, disabled, onChange, purpose = "screen" }: {
  value: number;
  disabled: boolean;
  onChange: (bitrate: number) => void;
  purpose?: "screen" | "voice";
}) {
  const { t } = useCopy();
  const title = purpose === "voice" ? "voice.bitrate" : "host.advanced.audio";
  const presets = purpose === "voice" ? { saver: 32_000, music: 64_000, "very-high": 96_000 } : SCREEN_AUDIO_BITRATES;
  const captions = purpose === "voice" ? VOICE_QUALITY_CAPTIONS : AUDIO_QUALITY_CAPTIONS;
  return <NumberControl value={value / 1_000} min={MIN_AUDIO_BITRATE / 1_000} max={MAX_AUDIO_SEND_BITRATE / 1_000} step={1}
    name="audioBitrate" unit="kbps" label={t(purpose === "voice" ? "voice.bitrate" : "host.advanced.audioBitrate")} className="lr-door-group lr-audio-quality"
    disabled={disabled} onChange={kbps => onChange(kbps * 1_000)}>
    {(input, select) => <>
      <div className="lr-quality-heading">
        <span className="lr-door-glyph"><Glyph name={purpose === "voice" ? "microphone" : "speaker"} size={19} /><Cap k={title} /></span>
      </div>
      <div className="lr-tiles" role="group" aria-label={t(title)}>
        {(Object.keys(SCREEN_AUDIO_BITRATES) as ScreenAudioPreset[]).map((preset, index) => {
          const kbps = presets[preset] / 1_000, name = t(captions[preset]);
          return <PresetTile key={preset} name={name} value={`${kbps} kbps`} align={index === 0 ? "start" : "center"}
            hint={t("host.audio.title", { label: name, kbps: String(kbps) })}
            selected={value === presets[preset]} disabled={disabled} onSelect={() => select(kbps)} />;
        })}
      </div>
      <CustomValue>
        <Tooltip text={t(purpose === "voice" ? "voice.bitrateHint" : "host.audio.bitrateHint", {
          min: String(MIN_AUDIO_BITRATE / 1_000), max: String(MAX_AUDIO_SEND_BITRATE / 1_000),
        })}>{input}</Tooltip>
      </CustomValue>
    </>}
  </NumberControl>;
}

export function PicturePreferenceControl({ value, disabled, onChange }: {
  value: DegradationPreference; disabled: boolean; onChange: (value: DegradationPreference) => void;
}) {
  const { t } = useCopy();
  const choices = [
    { value: "maintain-resolution", icon: "mountain", hint: "host.advanced.preference.resolutionHint" },
    { value: "balanced", icon: "balance", hint: "host.advanced.preference.balancedHint" },
    { value: "maintain-framerate", icon: "frames", hint: "host.advanced.preference.framerateHint" },
  ] as const;
  return <div className="lr-door-group lr-picture-preference">
    <div className="lr-quality-heading"><span className="lr-door-glyph"><Glyph name="mountain" size={19} /><Cap k="host.advanced.preference" /></span></div>
    <div className="lr-row-group" role="group" aria-label={t("host.advanced.preference")}>
      {choices.map(choice => <Chip key={choice.value} name="degradationPreference" value={choice.value}
        selected={value === choice.value} disabled={disabled} onClick={() => onChange(choice.value)}
        title={`${t(DEGRADATION_PREFERENCE_KEYS[choice.value])}\n${t(choice.hint)}`} textTooltip hintText={t(choice.hint)}>
        <Glyph name={choice.icon} size={18} /><Cap k={DEGRADATION_PREFERENCE_KEYS[choice.value]} />
      </Chip>)}
    </div>
  </div>;
}
