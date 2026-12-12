import { useId, useLayoutEffect, useRef, useState } from "react";
import { DisclosureSummary, Btn, RangeSlider, SwitchItem } from "../../components/living/primitives";
import { Tooltip } from "../../components/living/Tooltip";
import { useCopy, type CopyKey } from "../../ui/copy";
import type { ChannelController } from "../types";
import { FEEDBACK_CUES, type FeedbackCue } from "../feedback-audio";
import "./channel-feedback-sounds.css";
import "./channel-settings-dialog.css";

const FEEDBACK_CUE_LABELS = {
  message: "interaction.feedbackMessageCue",
  reaction: "interaction.feedbackReactionCue",
  throw: "interaction.feedbackThrowCue",
  voice: "interaction.feedbackVoiceCue",
} as const satisfies Record<FeedbackCue, CopyKey>;

/** Personal playback preferences; event selection and audio lifetime belong to Session. */
export function ChannelFeedbackSounds({ channel, active = true }: { active?: boolean; channel: Pick<ChannelController, "feedbackSound" | "setFeedbackSound" | "setFeedbackClip" | "previewFeedbackSound"> }) {
  const { t } = useCopy();
  const id = useId(), { enabled, volume } = channel.feedbackSound;
  const label = t("interaction.feedbackSounds");
  const volumeLabel = t("interaction.feedbackVolume");
  const percent = Math.round(volume * 100);
  const stopPreview = useRef<() => void>(undefined);
  useLayoutEffect(() => () => stopPreview.current?.(), [active]);
  const chooser = useRef<HTMLInputElement>(null), selection = useRef<FeedbackCue>("message");
  const [busy, setBusy] = useState<FeedbackCue | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function replace(cue: FeedbackCue, file: File | null) {
    if (busy) return;
    setBusy(cue); setError(null);
    try { await channel.setFeedbackClip(cue, file); }
    catch (error) { setError(error instanceof Error ? error.message : ""); }
    finally { setBusy(null); }
  }
  return <section className="c3-feedback-sounds" aria-labelledby={`${id}-heading`}>
    <h3 id={`${id}-heading`}>{label}</h3>
    <SwitchItem checked={enabled} label={t("common.enable", { name: label })} onChange={enabled => channel.setFeedbackSound({ enabled })} />
    {enabled && <>
      <p>{t("interaction.feedbackSoundsHint")}</p>
      <div className="c3-setting-row c3-setting-wide lr-audio-settings">
        <label htmlFor={id}><span>{volumeLabel}</span><output htmlFor={id}>{percent}%</output></label>
        <RangeSlider id={id} min={0} max={100} step={1} value={percent} aria-label={volumeLabel} aria-valuetext={`${percent}%`}
          onChange={event => channel.setFeedbackSound({ volume: Number(event.target.value) / 100 })} />
      </div>
      <details className="c3-settings-details c3-feedback-customize">
      <DisclosureSummary>{t("interaction.feedbackCustomize")}</DisclosureSummary>
      {FEEDBACK_CUES.map(cue => {
        const title = t(FEEDBACK_CUE_LABELS[cue]);
        const muted = channel.feedbackSound.muted?.[cue] ?? false;
        const clip = channel.feedbackSound.clips?.[cue];
        const name = clip?.name ?? t("interaction.feedbackBuiltIn");
        return <div key={cue} className="c3-feedback-clip">
          <SwitchItem checked={!muted} label={title} onChange={on => channel.setFeedbackSound({
            muted: { [cue]: !on },
          })} />
          <div className="c3-feedback-clip-name">
            <Tooltip overflow={{ text: name, selector: "span" }}><span>{name}</span></Tooltip></div>
          <div className="c3-feedback-clip-actions">
            <Btn icon="arrowUp" quiet size="compact" cap={{ text: t("interaction.feedbackChooseClip") }}
              title={{ text: t("interaction.feedbackChooseClipHint", { cue: title }) }} busy={busy === cue} disabled={busy !== null}
              onClick={() => { selection.current = cue; chooser.current?.click(); }} />
            <Btn icon="play" quiet size="compact" textTooltip title={{ text: t(volume === 0 ? "interaction.feedbackMutedHint" : "interaction.feedbackTryCue", { cue: title }) }}
              disabled={muted || volume === 0 || busy === cue} onClick={() => { stopPreview.current = channel.previewFeedbackSound(cue); }} />
            {clip && <Btn icon="refresh" quiet size="compact" textTooltip title={{ text: t("interaction.feedbackResetCue", { cue: title }) }}
              disabled={busy !== null} onClick={() => { void replace(cue, null); }} />}
          </div>
        </div>;
      })}
      <input ref={chooser} hidden type="file" accept="audio/*" onChange={event => {
        const file = event.currentTarget.files?.[0]; event.currentTarget.value = "";
        if (file) void replace(selection.current, file);
      }} />
      <p>{t("interaction.feedbackLocalClips")}</p>
      </details>
      {error !== null && <p className="c3-feedback-error" role="status">
        {t(error === "feedback_clip_invalid" ? "interaction.feedbackClipInvalid" : "interaction.feedbackClipSaveFailed")}
      </p>}
    </>}
  </section>;
}
