import { Glyph } from "../../ui/icons";
import { useCopy } from "../../ui/copy";
import { channelErrorCopy } from "../../ui/error-presentation";
import { Btn } from "../../components/living/primitives";
import { ChannelSettingsError } from "./ChannelSettingsDialog";

/** The join result is owned by the page, so moving this control between slots keeps a shown failure. An unavailable
 *  join says when it becomes available, as Start sharing does. */
export function ChannelJoinVoice({ joined, disabled, unavailable, busy, error, onJoin, onJoinListenOnly }: {
  joined: boolean; disabled: boolean; unavailable?: "screen.actionWhenRoomOnline" | "screen.actionAfterReconnect"; busy: boolean;
  error: string | null; onJoin: () => void; onJoinListenOnly?: () => void;
}) {
  const { t } = useCopy();
  const joinTitle = (action: "voice.join" | "voice.joinListenOnly") => unavailable ? { text: t(unavailable, { action: t(action) }) } : action;
  const failure = channelErrorCopy(error);
  const inputUnavailable = failure?.diagnosis?.topic === "permissions" || failure?.message === "channel.error.deviceUnavailable";
  return <>
    {joined ? <span className="c3-voice-joined"><Glyph name="headphones" size={18} />
      <span>{t("channel.joinVoice.voiceJoined")}</span></span>
      : <Btn icon="headphones" title={joinTitle("voice.join")} cap="voice.join"
        textTooltip={Boolean(unavailable)} size="compact" className="is-tonal" disabled={disabled || busy} busy={busy} onClick={onJoin} />}
    <ChannelSettingsError error={failure} />
    {!joined && inputUnavailable && onJoinListenOnly && <Btn icon="headphones" title={joinTitle("voice.joinListenOnly")} cap="voice.joinListenOnly"
      textTooltip={Boolean(unavailable)} size="dense" quiet disabled={disabled || busy} onClick={onJoinListenOnly} />}
  </>;
}
