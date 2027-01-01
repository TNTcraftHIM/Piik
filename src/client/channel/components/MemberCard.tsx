import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Btn } from "../../components/living/primitives";
import { useAnchoredPopover } from "../../components/living/use-anchored-popover";
import { useCopy } from "../../ui/copy";
import type { ClosedFormOutcome } from "../../ui/use-settings-action";
import { memberName } from "../member-name";
import { onlineUserIds, userProfile } from "../presentation";
import { can, roomOffline, type ChannelUser as User } from "../protocol";
import type { ChannelController } from "../types";
import { useProfileAvatars } from "../use-channel";
import { ChannelIdentityMark } from "./ChannelIdentity";
import { ChannelImageDialog } from "./ChannelImageDialog";
import { ChannelUser } from "./ChannelUser";
import { RoomAccessRevocation, roomMembers } from "./RoomAccessRevocation";
import "./member-card.css";

/**
 * Whose card is open and the control that owns it: the card's source, where focus goes for the larger picture and
 * where it stays when the card closes. An anchor places the card instead when a picture beside the control opened it.
 */
export interface MemberCardTarget { id: string; trigger: HTMLButtonElement; anchor?: HTMLButtonElement }

/**
 * The popover of a person's card, one life wherever people are pressed. A second press of its control closes it, as a
 * press outside and Escape do. It leaves with the person, with its control, and when the control moves into or out of
 * a panel or a window. The picture in it opens the larger picture, which gives the focus back to the control.
 */
export function PersonCard<Person extends { avatar?: string | null }>({ id, target, person, name, label = name, className, side, align, onClose, children }: {
  id?: string; target: MemberCardTarget;
  /** Read from the current state on every render; nothing once the person is gone. */
  person: Person | null | undefined;
  /** Names the larger picture, and the card unless it has a label of its own. */
  name: string; label?: string;
  className: string; side: "above" | "below"; align: "start" | "center"; onClose(): void;
  children(person: Person, openPicture: () => void): ReactNode;
}) {
  const { t } = useCopy();
  const { trigger, anchor = trigger } = target;
  const [previewing, setPreviewing] = useState(false);
  const anchorRef = useMemo(() => ({ current: anchor }), [anchor]);
  const panel = useRef<HTMLDivElement>(null);
  // Following the surface's document also renders the card when its control moves.
  const panelRef = useAnchoredPopover(anchorRef, panel, { side, align, closeWhenAnchorClipped: true });
  const openedIn = useRef<Node>(null);
  useLayoutEffect(() => {
    openedIn.current = surfaceOf(trigger);
    const card = panel.current;
    if (!card) return;
    const own = (popover: HTMLElement | null) => { trigger.popoverTargetElement = anchor.popoverTargetElement = popover; };
    // The opening press ends after this effect and would close a card its control already owns.
    const opened = () => { if (card.matches(":popover-open")) own(card); };
    card.addEventListener("toggle", opened);
    // Another control of the same person takes the open card over.
    if (card.matches(":popover-open")) card.hidePopover();
    card.showPopover({ source: trigger });
    // Focus starts on the trigger, including when the card has no actions.
    const moved = (event: FocusEvent) => {
      if (event.relatedTarget && !card.contains(event.relatedTarget as Node)) card.hidePopover();
    };
    trigger.addEventListener("focusout", moved);
    card.addEventListener("focusout", moved);
    return () => {
      trigger.removeEventListener("focusout", moved);
      card.removeEventListener("focusout", moved);
      card.removeEventListener("toggle", opened);
      own(null);
    };
  }, [trigger, anchor]);
  // A control that leaves the page, or a list that hides it, takes the card and the picture with it.
  useLayoutEffect(() => {
    if (!person || !trigger.getClientRects().length || surfaceOf(trigger) !== openedIn.current || previewing && !person.avatar) onClose();
  });
  if (!person) return null;
  // A modal closes the popover. Keep the image with the control that opened the card.
  if (previewing) return person.avatar ? <ChannelImageDialog src={person.avatar} name={t("channel.user.avatar", { name })} onClose={onClose} /> : null;
  // One card wherever it opens: in the page's body, no list's rules for its own rows restyle the person in it.
  return createPortal(<div id={id} ref={panelRef} popover="auto" role="dialog" aria-label={label} className={`lr-floating-surface ${className}`}
    onToggle={event => { if (event.target === event.currentTarget && !event.currentTarget.matches(":popover-open")) onClose(); }}>
    {children(person, () => { handBack(target); setPreviewing(true); })}
  </div>, trigger.ownerDocument.body);
}

const surfaceOf = (control: HTMLElement): Node => control.closest("[popover]") ?? control.ownerDocument;

/** Focus returns to the control that opened the card before another surface takes it, so a dialog that closes returns it there. */
const handBack = ({ trigger }: MemberCardTarget) => trigger.focus({ preventScroll: true });

/** What the page offers a person's card, each only while it can be done there. */
export interface PersonActions {
  /** Shows a room's chat. */
  openRoom?(id: string): void;
  /** Puts the person's mention in the composer of the room the page shows, which can send. */
  mention?(user: Pick<User, "id" | "name">): void;
  /** Opens this viewer's profile editor. */
  editProfile?(): void;
  /** Says how an action ended once the card that started it is closed. */
  report?: ClosedFormOutcome;
}

export const MemberCardActions = createContext<PersonActions>({});

/**
 * A person's card wherever they are named: in the people list, a room's roster and chat, as an author or a mention.
 * It reads the person from the current state, so a rename, a departure or a room they
 * can no longer be seen in shows at once.
 */
export function MemberCardHost({ channel, roomId, target, onClose }: {
  channel: ChannelController; roomId: string; target: MemberCardTarget; onClose(): void;
}) {
  const { state, profiles } = channel;
  const person = state && userProfile(state, profiles, target.id);
  useProfileAvatars(person && channel.connection === "connected" ? [target.id] : undefined, profiles, channel.loadProfiles);
  // The card identifies the person with their tag; its actions call them by name, as a mention does.
  const name = memberName(target.id, person?.name, true);
  // The card opens below the person and lines up with where they begin, from the list and the chat alike.
  return <PersonCard key={target.id} target={target} person={person} name={name} className="c3-member-card" side="below" align="start" onClose={onClose}>
    {(user, openPicture) => <MemberCard user={user} name={name} channel={channel} roomId={roomId} onPreviewAvatar={openPicture} onClose={onClose}
      onLeave={() => { handBack(target); onClose(); }} />}
  </PersonCard>;
}

/**
 * Its actions follow whose card it is: editing a profile on one's own card, on anyone else's a mention and, for
 * whoever manages the private room it is opened in, removing their access to it.
 */
function MemberCard({ user, name, channel, roomId, onPreviewAvatar, onClose, onLeave }: {
  user: User; name: string; channel: ChannelController; roomId: string; onPreviewAvatar(): void; onClose(): void;
  /** Closes the card for a surface that takes the focus from its control. */
  onLeave(): void;
}) {
  const { t } = useCopy();
  const { openRoom, mention, editProfile, report } = useContext(MemberCardActions);
  const { state, self } = channel;
  if (!state) return null;
  const own = self?.id === user.id, online = onlineUserIds(state).has(user.id);
  // Only rooms this viewer reads now: a private room's name never comes from history.
  const sessions = new Set(state.sessions.filter(session => session.userId === user.id && session.online).map(session => session.id));
  const rooms = state.channel.rooms.filter(room => can(room, "read") && !roomOffline(room)
    && room.participantSessionIds.some(id => sessions.has(id)));
  const shown = state.channel.rooms.find(room => room.id === roomId);
  return <>
    <ChannelUser id={user.id} name={name} avatar={user.avatar ?? undefined} online={online} self={own}
      owner={shown?.creatorId === user.id} channelOwner={state.channel.ownerId === user.id}
      onPreviewAvatar={onPreviewAvatar}
      description={t(online ? "channel.people.online" : "channel.people.offline")} />
    {rooms.map(room => {
      const label = <><ChannelIdentityMark icon={room.icon} size={18} /><span>{room.name}</span></>;
      return openRoom
        ? <button key={room.id} type="button" className="lr-btn is-compact is-quiet" onClick={() => { onClose(); openRoom(room.id); }}>{label}</button>
        : <span key={room.id}>{label}</span>;
    })}
    {/* The at sign marks a mention here as it does beside a message. */}
    {!own && mention && <button type="button" className="lr-btn is-compact is-quiet c3-member-card-action c3-member-card-mention" onClick={() => { onLeave(); mention(user); }}>
      <span aria-hidden="true">@</span><span className="lr-cap">{t("conversation.mention", { name: memberName(user.id, user.name) })}</span>
    </button>}
    {shown && roomMembers(shown).includes(user.id)
      && <RoomAccessRevocation onLeave={onLeave} channel={channel} room={shown} userId={user.id} disabled={!shown.available || channel.connection !== "connected"} report={report} />}
    {own && editProfile && <Btn className="c3-member-card-action" icon="pencil" size="compact" quiet hasPopup="dialog" title="channel.profileEditor.editProfile"
      cap="channel.profileEditor.editProfile" onClick={() => { onLeave(); editProfile(); }} />}
  </>;
}
