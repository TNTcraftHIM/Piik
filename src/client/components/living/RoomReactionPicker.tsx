import { isThrow, type ReactionId } from "../../../shared/room-interactions";
import { useCopy } from "../../ui/copy";
import { ReactionIcon } from "./RoomReaction";
import { Tooltip } from "./Tooltip";
import "./room-interactions.css";

export interface InteractionParticipant { peerId: string; displayName: string }

export function personReactionIds(reactionIds: readonly ReactionId[], person: InteractionParticipant, selfPeerId: string | null) {
  return reactionIds.filter(reaction => !isThrow(reaction) || person.peerId !== selfPeerId);
}

export function RoomReactionGrid({ reactionIds, canSend, onSend, compact = false }: {
  reactionIds: readonly ReactionId[];
  canSend: boolean;
  onSend: (reaction: ReactionId) => void;
  compact?: boolean;
}) {
  const { t } = useCopy();
  return <div className={`lr-reaction-grid${compact ? " is-compact" : ""}`} data-tooltip-controls>
    {reactionIds.map(reaction => <Tooltip key={reaction} text={t(`interaction.reaction.${reaction}`)}><button type="button"
      className={`lr-btn is-compact is-quiet lr-reaction-option${isThrow(reaction) ? " is-prop" : ""}`}
      aria-label={t(`interaction.reaction.${reaction}`)} aria-disabled={!canSend}
      onClick={() => { if (canSend) onSend(reaction); }}>
      <ReactionIcon reaction={reaction} />
    </button></Tooltip>)}
  </div>;
}
