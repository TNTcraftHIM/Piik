import { Glyph } from "../../ui/icons";
import { useCopy } from "../../ui/copy";
import { Btn } from "../../components/living/primitives";
import { ChannelSettingsError } from "./ChannelSettingsDialog";

const MICROPHONE_FALLBACK_RE = /microphone|permission|denied|notallowed|notfound|notreadable/i;

/** The join result is owned by the page, so moving this control between slots keeps a shown failure. */
export function ChannelJoinVoice({ joined, disabled, busy, error, onJoin, onJoinListenOnly }: {
  joined: boolean; disabled: boolean; busy: boolean; error: string | null; onJoin: () => void; onJoinListenOnly?: () => void;
}) {
  const { t } = useCopy();
  const canFallbackListenOnly = Boolean(!joined && onJoinListenOnly && error && MICROPHONE_FALLBACK_RE.test(error));
  return <>
    {joined ? <span className="c3-voice-joined"><Glyph name="headphones" size={18} />
      <span>{t("channel.joinVoice.voiceJoined")}</span></span>
      : <Btn icon="headphones" title="voice.join" cap="voice.join" size="compact"
        className="is-tonal" disabled={disabled || busy} busy={busy} onClick={onJoin} />}
    <ChannelSettingsError error={error} />
    {canFallbackListenOnly && <Btn icon="headphones" title="voice.joinListenOnly" cap="voice.joinListenOnly" size="dense"
      quiet disabled={disabled || busy} onClick={onJoinListenOnly} />}
  </>;
}
