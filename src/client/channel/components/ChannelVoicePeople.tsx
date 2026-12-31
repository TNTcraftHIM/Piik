import { useCallback } from "react";
import { AudioVolumeMenu } from "../../components/living/AudioVolumeMenu";
import { PawnSvg } from "../../components/living/Pawn";
import { participantColor } from "../../components/living/participant-color";
import { SPEAKING_LEVEL } from "../../media/voice-gate";
import { PersonListeningButton } from "../../room-voice/VoiceAudioButtons";
import { useVoiceLevels } from "../../room-voice/use-voice-levels";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { duplicateMemberNames, memberName } from "../member-name";
import { profileAvatar, roomName, roomVoicePeople } from "../presentation";
import type { ChannelController } from "../types";
import { resolveVoiceDockControls } from "../voice-dock-controls";

/** Everyone in the voice room this viewer talks in, for the room's own window: who speaks shows in place, and while
    the window takes presses each friend's volume can be set. */
export function ChannelVoicePeople({ channel, directRoomId, editing }: {
  channel: ChannelController; directRoomId: string; editing: boolean;
}) {
  const { t } = useCopy();
  const { state } = channel;
  const { activity } = resolveVoiceDockControls(channel, directRoomId);
  const roomId = activity?.roomId ?? "";
  const readRemote = !activity?.deafened;
  const readLevels = useCallback(() => channel.voiceActivity(roomId, !readRemote), [channel.voiceActivity, roomId, readRemote]);
  const levels = useVoiceLevels(readLevels, !!activity && (!activity.muted || readRemote));
  if (!state || !activity) return null;
  const appearances = roomVoicePeople(state, roomId, levels);
  const participants = state.users.filter(user => appearances.has(user.id));
  const duplicates = duplicateMemberNames(participants);
  return <div className="c3-speaking-people" aria-label={roomName(roomId, state)}>
    {!participants.length && <p>{t("channel.roomTool.silent")}</p>}
    {participants.map(user => {
      const voice = appearances.get(user.id)!;
      const name = memberName(user.id, user.name, duplicates.has(user.name));
      const listen = editing && channel.self && user.id !== channel.self.id;
      const playback = listen ? channel.voicePlaybackByUser.get(user.id) : undefined;
      return <div key={user.id} data-speaking={(voice.level ?? 0) > SPEAKING_LEVEL || undefined}>
        <PawnSvg centered color={participantColor(user.id)} identity={user.id}
          avatar={profileAvatar(user, channel.profiles.get(user.id)) ?? undefined} voice={voice} />
        <span className="c3-speaking-name">{name}</span>
        <span className="c3-speaking-mic" data-muted={!voice.microphone || undefined} role="img"
          aria-label={t(voice.microphone ? "voice.microphoneActive" : "voice.microphoneInactive")}>
          <Glyph name={voice.microphone ? "microphone" : "microphoneOff"} size={18} />
        </span>
        {listen && <AudioVolumeMenu volume={playback?.volume ?? 1} heading={name} label="voice.personVolume"
          onVolume={value => channel.setVoiceVolume(user.id, value)}>
          <PersonListeningButton muted={!!playback?.muted} size="compact" title={{ text: t("voice.listenTo", { name }) }}
            onClick={() => channel.setVoiceMuted(user.id, !playback?.muted)} />
        </AudioVolumeMenu>}
      </div>;
    })}
  </div>;
}
