import { useCopy } from "../../ui/copy";
import { ChannelFeedbackSounds } from "./ChannelFeedbackSounds";
import { PlaybackDeviceSelect } from "./PlaybackDeviceSelect";
import "./channel-voice-settings.css";

export function ChannelSoundSettingsForm({ channel }: {
  channel: Parameters<typeof ChannelFeedbackSounds>[0]["channel"];
}) {
  const { t } = useCopy();
  return <>
    <section className="lr-audio-settings" aria-label={t("voice.output.device")}><PlaybackDeviceSelect /></section>
    <ChannelFeedbackSounds channel={channel} />
  </>;
}
