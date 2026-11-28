import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ReactionId } from "../../../shared/room-interactions";
import { useLayerHistory } from "../../ui/layer-history";
import { useCopy } from "../../ui/copy";
import { BackButton, Btn } from "./primitives";
import { RoomReactionGrid, RoomReactionTarget, personReactionIds, type InteractionParticipant } from "./RoomReactionPicker";
import { useAnchoredPopover } from "./use-anchored-popover";

const QUICK_REACTIONS: readonly ReactionId[] = ["thumbsup", "thumbsdown", "tomato", "poop"];
const SELF_QUICK_REACTIONS: readonly ReactionId[] = ["thumbsup", "thumbsdown", "laugh", "heart"];

/**
 * A person's reactions, attached to wherever that person was pressed: a seat, a message, a voice
 * row. It is a choice made and left, so it is a card and not a window to move about; it stays open
 * through a send, because the next reaction is the likeliest next act, and a press elsewhere takes
 * it away and still lands where it was aimed.
 */
export function RoomQuickReactions({ id, trigger, person, identity, selfPeerId, hostPeerId, reactionIds, canSend, onSend, onClose, side = "above" }: {
  id: string; trigger: HTMLElement; person: InteractionParticipant; selfPeerId: string | null; hostPeerId?: string;
  reactionIds: readonly ReactionId[]; canSend: boolean;
  onSend: (reaction: ReactionId, targetPeerId?: string) => void; onClose: () => void;
  side?: "above" | "below";
  identity?: ReactNode;
}) {
  const { t } = useCopy();
  const [expanded, setExpanded] = useState(false);
  const anchor = useMemo(() => ({ current: trigger }), [trigger]);
  const panel = useRef<HTMLDivElement>(null);
  useAnchoredPopover(anchor, panel, { side, align: "center" });
  useLayoutEffect(() => {
    const menu = panel.current!;
    if (menu.matches(":popover-open")) menu.hidePopover();
    menu.showPopover({ source: trigger });
  }, [trigger]);
  useLayerHistory(panel, true);
  const quick = person.peerId === selfPeerId ? SELF_QUICK_REACTIONS : QUICK_REACTIONS;
  const choices = expanded ? reactionIds : quick.filter(id => reactionIds.includes(id));
  return <div id={id} ref={panel} popover="auto" role="dialog"
    aria-label={t("interaction.withPerson", { name: person.displayName })}
    className={`lr-floating-surface lr-quick-reactions${expanded ? " is-expanded" : ""}`}
    onToggle={event => {
      if (event.target === event.currentTarget && !event.currentTarget.matches(":popover-open")) onClose();
    }}>
    <div className="lr-quick-reactions-heading">
      {expanded ? <BackButton onClick={() => setExpanded(false)} />
        : <Btn icon="smile" title="interaction.moreReactions" size="dense" quiet hint="hint-reaction-picker"
          onClick={() => setExpanded(true)} />}
      {identity ?? <RoomReactionTarget person={person} selfPeerId={selfPeerId} hostPeerId={hostPeerId} />}
    </div>
    <RoomReactionGrid reactionIds={personReactionIds(choices, person, selfPeerId)} canSend={canSend}
      onSend={reaction => onSend(reaction, person.peerId === selfPeerId ? undefined : person.peerId)} compact={!expanded} />
  </div>;
}
