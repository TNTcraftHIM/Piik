import { useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject, type ReactNode } from "react";
import { REACTION_IDS } from "../../../shared/room-interactions";
import { ReactionBurst, ReactionIcon } from "../../components/living/RoomReaction";
import { RoomReactionGrid } from "../../components/living/RoomReactionPicker";
import { Tooltip } from "../../components/living/Tooltip";
import { useAnchoredPopover } from "../../components/living/use-anchored-popover";
import { useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import type { ContentReactionTarget, RoomInteractionSession } from "../../lib/room-interactions";
import { viewSourceKey, type MessageReactions } from "../protocol";
import "./channel-message-reactions.css";

const noSubscription = () => () => {};
const noSnapshot = () => null;

function reactionKey(target: ContentReactionTarget): string {
  if ("messageSeq" in target) return `message:${target.messageSeq}:${target.messageId}`;
  return viewSourceKey(target.source);
}

/** Counts come from committed snapshots; live events alone play one shared effect. */
export function ChannelContentReactions({ reactions, session, target, disabled = false, effectAnchor, effectsEnabled = true, row, actions }: {
  reactions?: MessageReactions; session: RoomInteractionSession | null; target: ContentReactionTarget;
  disabled?: boolean;
  effectAnchor?: () => Element | null; effectsEnabled?: boolean;
  row?: RefObject<HTMLElement | null>;
  actions?: (sheet: boolean, close: () => boolean) => ReactNode;
}) {
  const { t } = useCopy();
  const state = useSyncExternalStore(session?.subscribe ?? noSubscription, session?.getReactionSnapshot ?? noSnapshot, noSnapshot);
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
  const targetKey = reactionKey(target);
  // Mounting history or returning to a view must not replay already received events.
  const existingEvents = useMemo(() => new Set(state?.reactions.map(event => event.id)), [session, targetKey, effectsEnabled]);
  useLayoutEffect(() => {
    closeActions();
    if (menu.current?.matches(":popover-open")) menu.current.hidePopover();
  }, [session, targetKey]);
  const menuRef = useAnchoredPopover(trigger, menu, { side: "above", align: "center", enabled: open, closeWhenAnchorClipped: "messageSeq" in target });
  const canSend = !!state?.canSend && !disabled;
  const send = (reaction: typeof REACTION_IDS[number]) => { if (canSend) session?.send({ kind: "reaction", reaction }, target); };
  const active = REACTION_IDS.filter(reaction => (reactions?.counts[reaction] ?? 0) > 0);
  const shortcuts = "source" in target
    ? active.sort((a, b) => reactions!.counts[b]! - reactions!.counts[a]!).slice(0, 3)
    : active;
  const counts = shortcuts.map(reaction => {
    const count = reactions!.counts[reaction]!;
    return <button key={reaction} className="lr-chip c3-message-reaction" type="button"
      aria-label={`${t(`interaction.reaction.${reaction}`)} ${count}`} disabled={!canSend} onClick={() => send(reaction)}>
      <ReactionIcon reaction={reaction} /><span>{"source" in target && count > 999 ? "999+" : count}</span>
    </button>;
  });
  const effects = effectsEnabled && state?.reactions.filter(event => !existingEvents.has(event.id)
    && event.contentTarget && reactionKey(event.contentTarget) === targetKey);
  const grid = (open || sheetOpen) && <RoomReactionGrid reactionIds={state?.reactionIds ?? REACTION_IDS} canSend={canSend} onSend={reaction => {
    if (!closeActions()) menu.current?.hidePopover();
    send(reaction);
  }} />;
  return <div className="c3-message-reactions" data-has-counts={counts.length > 0 || undefined}>
    <span className="c3-message-reaction-counts lr-embedded-actions">{counts}</span>
    <div ref={row ? panelRef : undefined} popover={row ? "auto" : undefined} tabIndex={row ? -1 : undefined}
      role={sheetOpen ? "dialog" : undefined} aria-label={sheetOpen ? t("conversation.messageActions") : undefined}
      className={`c3-content-actions lr-embedded-actions${sheetOpen ? " lr-floating-surface c3-message-reaction-menu" : ""}`}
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
    </Tooltip>}{actions?.(sheetOpen, closeActions)}</div>
    <div ref={menuRef} id={id} popover="auto" role="dialog" className="lr-floating-surface c3-message-reaction-menu"
      onToggle={event => { if (event.target === event.currentTarget) setOpen(event.newState === "open"); }} aria-label={label}>
      {open && grid}
    </div>
    {session && effects && effects.map(event => event.payload.kind === "reaction" && <ReactionBurst key={event.id}
      reaction={event.payload.reaction} id={event.id} expiresAt={event.expiresAt} onImpact={event.onImpact} now={session.now} anchor={effectAnchor} origin={() => trigger.current?.getClientRects().length ? trigger.current : row?.current ?? null} />)}
  </div>;
}
