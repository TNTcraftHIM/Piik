import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ReactionId } from "../../../shared/room-interactions";
import { useCopy } from "../../ui/copy";
import { BackButton, Btn } from "./primitives";
import { RoomReactionGrid, personReactionIds, type InteractionParticipant } from "./RoomReactionPicker";
import { useAnchoredPopover } from "./use-anchored-popover";

const QUICK_REACTIONS: readonly ReactionId[] = ["thumbsup", "thumbsdown", "tomato", "poop"];
const SELF_QUICK_REACTIONS: readonly ReactionId[] = ["thumbsup", "thumbsdown", "laugh", "heart"];

/** Participant reactions stay open for repeated sends. */
export function RoomQuickReactions({ id, trigger, person, identity, detail, selfPeerId, reactionIds, canSend, onSend, onClose }: {
  id: string; trigger: HTMLElement; person: InteractionParticipant; selfPeerId: string | null;
  reactionIds: readonly ReactionId[]; canSend: boolean;
  onSend: (reaction: ReactionId, targetPeerId?: string) => void; onClose: () => void;
  identity: ReactNode;
  /** What belongs to the person beyond reactions, under their name. */
  detail?: ReactNode;
}) {
  const { t } = useCopy();
  const [expanded, setExpanded] = useState(false);
  const anchor = useMemo(() => ({ current: trigger }), [trigger]);
  const panel = useRef<HTMLDivElement>(null);
  const panelRef = useAnchoredPopover(anchor, panel, { side: "above", align: "center" });
  useLayoutEffect(() => {
    const menu = panel.current!;
    if (menu.matches(":popover-open")) menu.hidePopover();
    menu.showPopover({ source: trigger });
  }, [trigger]);
  const quick = person.peerId === selfPeerId ? SELF_QUICK_REACTIONS : QUICK_REACTIONS;
  const choices = expanded ? reactionIds : quick.filter(id => reactionIds.includes(id));
  return <div id={id} ref={panelRef} popover="auto" role="dialog"
    aria-label={t("interaction.withPerson", { name: person.displayName })}
    className={`lr-floating-surface lr-quick-reactions${expanded ? " is-expanded" : ""}`}
    onToggle={event => {
      if (event.target === event.currentTarget && !event.currentTarget.matches(":popover-open")) onClose();
    }}>
    <div className="lr-quick-reactions-heading">
      {expanded ? <BackButton onClick={() => setExpanded(false)} />
        : <Btn icon="smile" title="interaction.moreReactions" size="dense" quiet textTooltip
          onClick={() => setExpanded(true)} />}
      {identity}
    </div>
    {detail}
    <RoomReactionGrid reactionIds={personReactionIds(choices, person, selfPeerId)} canSend={canSend}
      onSend={reaction => onSend(reaction, person.peerId === selfPeerId ? undefined : person.peerId)} compact={!expanded} />
  </div>;
}
