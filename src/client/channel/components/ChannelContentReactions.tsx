import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject, type ReactNode } from "react";
import { REACTION_IDS, type ReactionId } from "../../../shared/room-interactions";
import { ReactionBurst, ReactionIcon } from "../../components/living/RoomReaction";
import { RoomReactionGrid } from "../../components/living/RoomReactionPicker";
import { Tooltip } from "../../components/living/Tooltip";
import { useAnchoredPopover } from "../../components/living/use-anchored-popover";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { contentReactionKey, type ContentReactionTarget, type RoomInteractionSession } from "../../lib/room-interactions";
import type { MessageReactions } from "../protocol";
import "./channel-message-reactions.css";

const noSubscription = () => () => {};
const cannotSend = () => false;
const allReactions = () => REACTION_IDS;
const useCanSend = (session: RoomInteractionSession | null) =>
  useSyncExternalStore(session?.subscribe ?? noSubscription, session?.canSendReaction ?? cannotSend, cannotSend);

/** Chips keep their places while they are shown, and a new one joins at the end. */
function useSteadyOrder(active: readonly ReactionId[]) {
  const [order, setOrder] = useState(active);
  const next = [...order.filter(reaction => active.includes(reaction)), ...active.filter(reaction => !order.includes(reaction))];
  if (next.length !== order.length || next.some((reaction, index) => reaction !== order[index])) setOrder(next);
  return next;
}

function ReactionCounts({ counts, reactions, session, target, disabled }: {
  counts: MessageReactions["counts"]; reactions: readonly ReactionId[];
  session: RoomInteractionSession | null; target: ContentReactionTarget; disabled: boolean;
}) {
  const { t } = useCopy();
  const canSend = useCanSend(session) && !disabled;
  return reactions.map(reaction => {
    const count = counts[reaction]!;
    return <button key={reaction} className="lr-chip c3-message-reaction" type="button"
      aria-label={`${t(`interaction.reaction.${reaction}`)} ${count}`} disabled={!canSend} onClick={() => session?.send({ kind: "reaction", reaction }, target)}>
      <ReactionIcon reaction={reaction} /><span>{"source" in target && count > 999 ? "999+" : count}</span>
    </button>;
  });
}

function ReactionChoices({ session, disabled, onSend }: {
  session: RoomInteractionSession | null; disabled: boolean; onSend: (reaction: ReactionId) => void;
}) {
  const reactionIds = useSyncExternalStore(session?.subscribe ?? noSubscription, session?.getReactionIds ?? allReactions, allReactions);
  const canSend = useCanSend(session) && !disabled;
  return <RoomReactionGrid reactionIds={reactionIds} canSend={canSend} onSend={onSend} />;
}

/** Plays what arrives while its target is shown. Mounting history or returning to a view does not replay earlier events. */
function ReactionEffects({ session, targetKey, anchor, origin }: {
  session: RoomInteractionSession; targetKey: string; anchor?: () => Element | null; origin: () => Element | null;
}) {
  const events = useSyncExternalStore(session.subscribe, () => session.getReactionsTo(targetKey), () => session.getReactionsTo(targetKey));
  const [earlier] = useState(() => new Set(events.map(event => event.id)));
  return events.map(event => !earlier.has(event.id) && event.payload.kind === "reaction" && <ReactionBurst key={event.id}
    reaction={event.payload.reaction} id={event.id} expiresAt={event.expiresAt} onImpact={event.onImpact} now={session.now} anchor={anchor} origin={origin} />);
}

/** Counts come from committed snapshots; live events alone play one shared effect. A long history mounts one of these
 *  for every message, so only the parts that show the session's live state follow it. */
export function ChannelContentReactions({ reactions, session, target, disabled = false, effectAnchor, effectsEnabled = true, row, actions }: {
  reactions?: MessageReactions; session: RoomInteractionSession | null; target: ContentReactionTarget;
  disabled?: boolean;
  effectAnchor?: () => Element | null; effectsEnabled?: boolean;
  row?: RefObject<HTMLElement | null>;
  actions?: (sheet: boolean, close: () => boolean) => ReactNode;
}) {
  const { t } = useCopy();
  const label = t("messageSeq" in target ? "channel.contentReactions.reactToThisMessage" : "channel.contentReactions.reactToThisPicture");
  const trigger = useRef<HTMLButtonElement>(null), menu = useRef<HTMLDivElement>(null), id = useId();
  const [open, setOpen] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const panelRef = useAnchoredPopover(row ?? trigger, panel, { enabled: sheetOpen, phoneSheet: true, align: "start" });
  function closeActions() {
    if (!panel.current?.matches(":popover-open")) return false;
    panel.current.hidePopover();
    return true;
  }
  const targetKey = contentReactionKey(target);
  useLayoutEffect(() => {
    closeActions();
    if (menu.current?.matches(":popover-open")) menu.current.hidePopover();
  }, [session, targetKey]);
  const menuRef = useAnchoredPopover(trigger, menu, { side: "above", align: "center", enabled: open, closeWhenAnchorClipped: "messageSeq" in target });
  const active = REACTION_IDS.filter(reaction => (reactions?.counts[reaction] ?? 0) > 0);
  const shortcuts = useSteadyOrder("source" in target
    ? active.sort((a, b) => reactions!.counts[b]! - reactions!.counts[a]!).slice(0, 3)
    : active);
  const grid = (open || sheetOpen) && <ReactionChoices session={session} disabled={disabled} onSend={reaction => {
    if (!closeActions()) menu.current?.hidePopover();
    session?.send({ kind: "reaction", reaction }, target);
  }} />;
  return <div className="c3-message-reactions">
    <span className="c3-message-reaction-counts lr-embedded-actions">{shortcuts.length > 0
      && <ReactionCounts counts={reactions!.counts} reactions={shortcuts} session={session} target={target} disabled={disabled} />}</span>
    {/* In a log, which speaks what is added, these buttons, their hints and the reactions to choose are not messages. */}
    <div className="c3-message-actions-rail" aria-live="off"><div ref={row ? panelRef : undefined} popover={row ? "auto" : undefined} tabIndex={row ? -1 : undefined}
      role={sheetOpen ? "dialog" : undefined} aria-label={sheetOpen ? t("conversation.messageActions") : undefined}
      className={`c3-content-actions lr-embedded-actions${row ? " lr-floating-surface" : ""}${sheetOpen ? " c3-message-reaction-menu" : ""}`}
      onToggle={event => {
        if (event.target !== event.currentTarget) return;
        if (event.newState === "closed") event.currentTarget.removeAttribute("style");
        setSheetOpen(event.newState === "open");
      }}>
      {sheetOpen ? grid : <Tooltip className="c3-message-action" disabled={open} text={label}>
      <button ref={trigger} popoverTarget={id} className={`lr-btn is-dense is-quiet c3-add-reaction${open ? " is-on" : ""}`} type="button" aria-label={label}
        aria-haspopup="dialog" aria-expanded={open} aria-controls={id} disabled={disabled || !session}>
        <Glyph name="smile" size={16} /><Glyph name="plus" size={10} />
      </button>
    </Tooltip>}{actions?.(sheetOpen, closeActions)}</div></div>
    <div ref={menuRef} id={id} popover="auto" role="dialog" aria-live="off" className="lr-floating-surface c3-message-reaction-menu"
      onToggle={event => { if (event.target === event.currentTarget) setOpen(event.newState === "open"); }} aria-label={label}>
      {open && grid}
    </div>
    {session && effectsEnabled && <ReactionEffects key={`${session.key} ${targetKey}`} session={session} targetKey={targetKey}
      anchor={effectAnchor} origin={() => trigger.current?.getClientRects().length ? trigger.current : row?.current ?? null} />}
  </div>;
}
