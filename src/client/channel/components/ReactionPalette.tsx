import { useState } from "react";
import { useCopy } from "../../ui/copy";
import { isThrow, type ReactionId } from "../../../shared/room-interactions";
import { AudioVolumeControl } from "../../components/living/AudioVolumeControl";
import { BackButton, Btn } from "../../components/living/primitives";
import { RoomReactionGrid } from "../../components/living/RoomReactionPicker";
import { PersonListeningButton } from "../../room-voice/VoiceAudioButtons";
import { memberName } from "../member-name";
import type { ChannelCouchPerson } from "./ChannelCouch";
import { ChannelUser, type VoicePlaybackControls } from "./ChannelUser";

const QUICK_REACTIONS: readonly ReactionId[] = ["thumbsup", "thumbsdown", "tomato", "poop"];
const SELF_QUICK_REACTIONS: readonly ReactionId[] = ["thumbsup", "thumbsdown", "laugh", "heart"];

/** What the couch offers on a person's card: their voice as heard here, and reactions that stay open for repeated sends. */
export function ReactionPalette({ person, self, voicePlayback, reactionIds, canSend, onSend, onPreviewAvatar }: {
  person: ChannelCouchPerson; self: boolean;
  /** Only while this session hears the person. */
  voicePlayback?: VoicePlaybackControls;
  reactionIds: readonly ReactionId[]; canSend: boolean;
  onSend(reaction: ReactionId): void; onPreviewAvatar(): void;
}) {
  const { t } = useCopy();
  const online = person.online !== false;
  // Undefined until one is pressed: the way back and the way to more take each other's place, and the focus with it.
  const [expanded, setExpanded] = useState<boolean>();
  const { volume, muted } = voicePlayback?.voicePlaybackByUser.get(person.userId) ?? { volume: 1, muted: false };
  const choices = expanded ? reactionIds.filter(reaction => !self || !isThrow(reaction))
    : (self ? SELF_QUICK_REACTIONS : QUICK_REACTIONS).filter(reaction => reactionIds.includes(reaction));
  return <>
    <div className="lr-quick-reactions-heading">
      {expanded ? <BackButton autoFocus onClick={() => setExpanded(false)} />
        : <Btn icon="smile" title="interaction.moreReactions" size="dense" quiet textTooltip autoFocus={expanded === false}
          onClick={() => setExpanded(true)} />}
      <div className="lr-person-menu-target">
        <ChannelUser id={person.userId} name={memberName(person.userId, person.name, true)} avatar={person.avatar}
          self={self} owner={!!person.owner} channelOwner={person.channelOwner} online={online} roomActivity={person}
          description={online ? undefined : t("channel.people.offline")} onPreviewAvatar={onPreviewAvatar} />
      </div>
    </div>
    {voicePlayback && !self && <div className="lr-person-listening">
      <PersonListeningButton muted={muted} size="dense" title="voice.listenPerson" textTooltip
        onClick={() => voicePlayback.setVoiceMuted(person.userId, !muted)} />
      <AudioVolumeControl volume={volume} onVolume={value => voicePlayback.setVoiceVolume(person.userId, value)} label="voice.personVolume" compact />
    </div>}
    <RoomReactionGrid reactionIds={choices} canSend={canSend && online} onSend={onSend} compact={!expanded} />
  </>;
}
