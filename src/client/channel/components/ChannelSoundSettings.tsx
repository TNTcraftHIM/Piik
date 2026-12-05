import { useState } from "react";
import { Btn } from "../../components/living/primitives";
import { useCopy } from "../../ui/copy";
import { ChannelFeedbackSounds } from "./ChannelFeedbackSounds";
import { ChannelSettingsDialog } from "./ChannelSettingsDialog";
import { PlaybackDeviceSelect } from "./PlaybackDeviceSelect";
import "./channel-voice-settings.css";

export function ChannelSoundSettings({ channel }: {
  channel: Parameters<typeof ChannelFeedbackSounds>[0]["channel"];
}) {
  const { t } = useCopy();
  const [open, setOpen] = useState(false);
  return <>
    <Btn icon="speaker" title="sound.settings" textTooltip quiet size="dense"
      hasPopup="dialog" expanded={open} onClick={() => setOpen(true)} />
    {open && <ChannelSettingsDialog title={t("sound.settings")} compact dismissOnBackdrop onClose={() => setOpen(false)}>
      <div className="c3-settings-panels c3-audio-settings">
        <section className="lr-audio-settings" aria-label={t("voice.output.device")}><PlaybackDeviceSelect /></section>
        <ChannelFeedbackSounds channel={channel} />
      </div>
    </ChannelSettingsDialog>}
  </>;
}
