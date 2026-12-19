import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Btn } from "../../components/living/primitives";
import { useAnchoredPopover } from "../../components/living/use-anchored-popover";
import { useCopy } from "../../ui/copy";
import { memberName } from "../member-name";
import { onlineUserIds, userProfile } from "../presentation";
import { can, type ChannelUser as User } from "../protocol";
import type { ChannelController } from "../types";
import { ChannelIdentityMark } from "./ChannelIdentity";
import { ChannelImageDialog } from "./ChannelImageDialog";
import { ChannelUser } from "./ChannelUser";
import "./member-card.css";

/**
 * Whose card is open and the control that owns it: the card's source, where focus goes for the larger picture and
 * where it stays when the card closes. An anchor places the card instead when a picture beside the control opened it.
 */
export interface MemberCardTarget { id: string; trigger: HTMLElement; anchor?: HTMLElement }

/** What the page offers a person's card, each only while it can be done there. */
export interface PersonActions {
  /** Shows a room's chat. */
  openRoom?(id: string): void;
  /** Puts the person's mention in the composer of the room the page shows, which can send. */
  mention?(user: Pick<User, "id" | "name">): void;
  /** Opens this viewer's profile editor. */
  editProfile?(): void;
}

export const MemberCardActions = createContext<PersonActions>({});

/**
 * A person's card wherever they are named: in the people list, a room's roster and chat, as an author or a mention.
 * It reads the person from the current state, so a rename, a departure or a room they
 * can no longer be seen in shows at once. The picture in the card opens the larger picture.
 * Its actions follow whose card it is: editing a profile on one's own card, a mention on anyone else's.
 */
export function MemberCardHost({ channel, roomId, target, onClose }: {
  channel: ChannelController; roomId: string; target: MemberCardTarget; onClose(): void;
}) {
  const { t } = useCopy();
  const actions = useContext(MemberCardActions);
  const { state, self } = channel;
  const user = userProfile(state, channel.profiles, target.id);
  const [preview, setPreview] = useState<MemberCardTarget | null>(null);
  const previewing = preview === target;
  // A control that leaves the page, or a list that hides it, takes the card and the picture with it.
  useLayoutEffect(() => {
    if (!state || !user || !target.trigger.getClientRects().length || previewing && !user.avatar) onClose();
  });
  if (!state || !user) return null;
  // The card identifies the person with their tag; its actions call them by name, as a mention does.
  const name = memberName(user.id, user.name, true), called = memberName(user.id, user.name);
  // A modal closes the popover. Keep the image with the control that opened the card.
  if (previewing) return user.avatar ? <ChannelImageDialog src={user.avatar} name={t("channel.user.avatar", { name })} onClose={onClose} /> : null;
  const room = state.channel.rooms.find(room => room.id === roomId);
  const own = self?.id === user.id;
  // Focus returns to the control that opened the card before another surface takes it, so a dialog that closes
  // returns it there.
  const handBack = () => target.trigger.focus({ preventScroll: true });
  const { mention, editProfile } = actions;
  // One card wherever it opens: in the page's body, no list's rules for its own rows restyle the person in it.
  return createPortal(<MemberCard key={user.id} user={user} name={name} called={called} trigger={target.trigger} anchor={target.anchor ?? target.trigger} state={state}
    self={own} online={onlineUserIds(state).has(user.id)} owner={room?.creatorId === user.id} channelOwner={state.channel.ownerId === user.id}
    onPreviewAvatar={() => { handBack(); setPreview(target); }}
    onOpenRoom={actions.openRoom} onClose={onClose}
    onMention={!own && mention ? () => { handBack(); onClose(); mention(user); } : undefined}
    onEditProfile={own && editProfile ? () => { handBack(); onClose(); editProfile(); } : undefined} />, target.trigger.ownerDocument.body);
}

function MemberCard({ user, name, called, trigger, anchor, state, self, online, owner, channelOwner, onPreviewAvatar, onClose, onOpenRoom, onMention, onEditProfile }: {
  user: User; name: string; called: string; trigger: HTMLElement; anchor: HTMLElement; state: NonNullable<ChannelController["state"]>;
  self: boolean; online: boolean; owner: boolean; channelOwner: boolean; onPreviewAvatar(): void; onClose(): void; onOpenRoom?(id: string): void;
  onMention?(): void; onEditProfile?(): void;
}) {
  const { t } = useCopy();
  const anchorRef = useMemo(() => ({ current: anchor }), [anchor]);
  const panel = useRef<HTMLDivElement>(null);
  // The card opens below the person and lines up with where they begin, from the list and the chat alike.
  const panelRef = useAnchoredPopover(anchorRef, panel, { side: "below", align: "start", closeWhenAnchorClipped: true });
  useLayoutEffect(() => { panel.current!.showPopover({ source: trigger }); }, [trigger, anchor]);
  // Only rooms this viewer reads now: a private room's name never comes from history.
  const sessions = new Set(state.sessions.filter(session => session.userId === user.id && session.online).map(session => session.id));
  const rooms = state.channel.rooms.filter(room => can(room, "read") && room.available
    && room.participantSessionIds.some(id => sessions.has(id)));
  return <div ref={panelRef} popover="auto" role="dialog" aria-label={name} className="lr-floating-surface c3-member-card"
    onToggle={event => { if (event.target === event.currentTarget && !event.currentTarget.matches(":popover-open")) onClose(); }}>
    <ChannelUser id={user.id} name={name} avatar={user.avatar ?? undefined} online={online} self={self} owner={owner} channelOwner={channelOwner}
      onPreviewAvatar={onPreviewAvatar}
      description={t(online ? "channel.people.online" : "channel.people.offline")} />
    {rooms.map(room => {
      const label = <><ChannelIdentityMark icon={room.icon} size={18} /><span>{room.name}</span></>;
      return onOpenRoom
        ? <button key={room.id} type="button" className="lr-btn is-compact is-quiet" onClick={() => { onClose(); onOpenRoom(room.id); }}>{label}</button>
        : <span key={room.id}>{label}</span>;
    })}
    {/* The at sign marks a mention here as it does beside a message. */}
    {onMention && <button type="button" className="lr-btn is-compact is-quiet c3-member-card-action c3-member-card-mention" onClick={onMention}>
      <span aria-hidden="true">@</span><span className="lr-cap">{t("conversation.mention", { name: called })}</span>
    </button>}
    {onEditProfile && <Btn className="c3-member-card-action" icon="pencil" size="compact" quiet hasPopup="dialog" title="channel.profileEditor.editProfile"
      cap="channel.profileEditor.editProfile" onClick={onEditProfile} />}
  </div>;
}
