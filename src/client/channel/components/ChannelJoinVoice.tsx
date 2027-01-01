import { joinItems, useCopy } from "../../ui/copy";
import { channelErrorCopy } from "../../ui/error-presentation";
import { Btn } from "../../components/living/primitives";
import { VoiceFailure } from "./VoiceNotice";

/** The join result is owned by the page, so moving this control between slots keeps a shown failure. An unavailable
 *  join says when it becomes available, as Start sharing does. */
export function ChannelJoinVoice({ disabled, unavailable, busy, error, room, onJoin, onJoinListenOnly, onDismiss }: {
  disabled: boolean; unavailable?: "screen.actionWhenRoomOnline" | "screen.actionAfterReconnect"; busy: boolean;
  /** The room it joins, named for someone who is already in another room's voice. */
  room?: string;
  error: string | null; onJoin: () => void; onJoinListenOnly?: () => void; onDismiss: () => void;
}) {
  const { t, lang } = useCopy();
  const joinTitle = (action: "voice.join" | "voice.joinListenOnly") => unavailable ? { text: t(unavailable, { action: t(action) }) }
    : { text: joinItems(lang, [t(action), ...room ? [room] : []]) };
  const failure = channelErrorCopy(error);
  const inputUnavailable = failure?.diagnosis?.topic === "permissions" || failure?.message === "channel.error.deviceUnavailable";
  return <>
    <Btn movesAway icon="headphones" title={joinTitle("voice.join")} cap="voice.join"
      capOverflowTooltip textTooltip={Boolean(unavailable)} size="compact" className="is-tonal" disabled={disabled || busy} busy={busy} onClick={onJoin} />
    <VoiceFailure error={error} onDismiss={onDismiss}
      action={inputUnavailable && onJoinListenOnly && <Btn icon="headphones" title={joinTitle("voice.joinListenOnly")} cap="voice.joinListenOnly"
        textTooltip={Boolean(unavailable)} size="dense" quiet disabled={disabled || busy} onClick={onJoinListenOnly} />} />
  </>;
}
