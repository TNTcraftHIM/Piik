import { useId } from "react";
import { RangeSlider } from "./primitives";
import { useCopy, type CopyKey } from "../../ui/copy";

export function AudioVolumeControl({ volume, onVolume, disabled, label, max = 2, compact = false }: {
  volume: number; onVolume: (volume: number) => void; disabled?: boolean;
  label: CopyKey;
  max?: number;
  compact?: boolean;
}) {
  const { t } = useCopy();
  const id = useId(), percent = Math.round(volume * 100);
  const slider = <RangeSlider id={id} min={0} max={max * 100} step={1} value={percent} rest={100} bubble={compact ? `${percent}%` : undefined} disabled={disabled}
    aria-label={t(label)} aria-valuetext={`${percent}%`}
    onChange={event => onVolume(Number(event.target.value) / 100)} />;
  return <>
    {!compact && <label htmlFor={id}>
      <span>{t(label)}</span>
      <span className="lr-volume-value" aria-hidden="true">{percent}%</span>
    </label>}
    {slider}
  </>;
}
