import { memberName, duplicateMemberNames } from "../member-name";
import { useId, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { CouchBench } from "../../components/living/CouchBench";
import { PawnSvg, type PawnState } from "../../components/living/Pawn";
import { participantColor } from "../../components/living/participant-color";
import { RoomReactionEffects } from "../../components/living/RoomReaction";
import { Tooltip } from "../../components/living/Tooltip";
import type { RoomInteractionSession } from "../../lib/room-interactions";
import { REACTION_IDS } from "../../../shared/room-interactions";
import { useElementWidth } from "../../lib/use-element-size";
import { joinSentences, useCopy } from "../../ui/copy";
import { Glyph } from "../../ui/icons";
import { useSurfaceDocument } from "../../ui/panel-window";
import { ChannelAction } from "./ChannelAction";
import { ActivityTooltipContent, personActivityBadges, type VoicePlaybackControls } from "./ChannelUser";
import type { ParticipantActivity } from "../presentation";
import { PersonCard, type MemberCardTarget } from "./MemberCard";
import { ReactionPalette } from "./ReactionPalette";
import "./channel-couch.css";

export interface ChannelCouchPerson extends Partial<ParticipantActivity> {
  userId: string;
  name: string;
  avatar?: string;
  owner?: boolean;
  channelOwner?: boolean;
  online?: boolean;
  voice?: PawnState["voice"];
}

const SEAT_WIDTH = 64;
const MIN_SEAT_WIDTH = 56;
const SEAT_GUTTER = 24;
const noSubscription = () => () => {};
const noSnapshot = () => null;

/** Presence supplies people; the existing interaction session owns every effect and send. */
export function ChannelCouch({ people, selfUserId, session, listening, className = "", compact = false }: {
  people: readonly ChannelCouchPerson[]; selfUserId: string | null;
  session: RoomInteractionSession | null; className?: string; compact?: boolean;
  /** The people whose voice this session hears, with the controls of that local playback. */
  listening?: { users: ReadonlySet<string>; controls: VoicePlaybackControls };
}) {
  const copy = useCopy();
  const { t } = copy;
  const state = useSyncExternalStore(session?.subscribe ?? noSubscription, session?.getReactionSnapshot ?? noSnapshot, noSnapshot);
  const surfaceDocument = useSurfaceDocument();
  const [container, availableWidth] = useElementWidth();
  const guests = useRef<HTMLDivElement>(null);
  const [offset, setOffset] = useState(0);
  const area = useRef<HTMLDivElement>(null);
  const [target, setTarget] = useState<MemberCardTarget | null>(null);
  const cardId = useId();
  const self = people.find(person => person.userId === selfUserId);
  const others = people.filter(person => person.userId !== selfUserId);
  // During a sidebar transition the measured box can be narrower than the seat gutters.
  const width = Math.max(144, Math.min(availableWidth, people.length * SEAT_WIDTH + 2 * SEAT_GUTTER));
  const seatingWidth = width - 2 * SEAT_GUTTER;
  const minimumSeats = self && others.length > 0 ? 2 : 1;
  const seats = Math.max(minimumSeats, Math.min(people.length, Math.floor(seatingWidth / MIN_SEAT_WIDTH)));
  const seatWidth = Math.min(SEAT_WIDTH, seatingWidth / seats);
  const guestSeats = Math.max(1, seats - Number(Boolean(self)));
  const guestWidth = Math.min(others.length, guestSeats) * seatWidth;
  const overflow = others.length * seatWidth > guestWidth;
  const visiblePeople = others.filter((_, seat) =>
    seat * seatWidth >= offset - 1 && (seat + 1) * seatWidth <= offset + guestWidth + 1
  ).map(person => ({ peerId: person.userId }));
  if (self) visiblePeople.push({ peerId: self.userId });
  function browse(direction: number) {
    setTarget(null);
    guests.current?.scrollBy({ left: direction * guestWidth });
  }
  const duplicates = duplicateMemberNames(people);
  function seat(person: ChannelCouchPerson, clipped = false) {
    const name = memberName(person.userId, person.name, duplicates.has(person.name));
    const active = target?.id === person.userId;
    const action = t(person.userId === selfUserId ? "interaction.express" : "interaction.withPerson", { name });
    // The seat says why a friend is not heard, as long as this session would otherwise hear them.
    const unheard = listening?.users.has(person.userId) && listening.controls.voicePlaybackByUser.get(person.userId)?.muted;
    const badges = personActivityBadges({ ...person, unheard }, copy);
    const [primary, ...more] = person.voice ? badges.slice(1) : badges;
    // A friend whose connection is lost keeps the seat, which says so.
    const offline = person.online === false ? t("channel.people.offline") : undefined;
    const labels = [...offline ? [offline] : [], ...badges.map(badge => badge.label)];
    const details = labels.length ? joinSentences(copy.lang, labels) : undefined;
    const overflow = { text: name, selector: ".lr-pawn-name" };
    const structuredContent = badges.length ? <>{offline && <span>{offline}</span>}<ActivityTooltipContent badges={badges} /></> : undefined;
    return <span key={person.userId} className="c3-couch-seat" data-room-peer={person.userId} data-offline={!!offline || undefined} data-pawn-clipped={clipped || undefined}>
      <Tooltip content={structuredContent} text={structuredContent ? undefined : offline ?? action} overflow={overflow} disabled={active}>
        <button type="button" className={`lr-pawn${person.userId === selfUserId ? " is-you" : ""}`} aria-label={action} aria-description={details}
          aria-expanded={active} aria-controls={cardId} onClick={event => setTarget({ id: person.userId, trigger: event.currentTarget })}>
          <PawnSvg color={participantColor(person.userId)} identity={person.userId} host={person.owner}
            avatar={person.avatar} voice={person.voice} activity={primary?.status ?? primary?.icon}
            additionalActivity={more.some(badge => badge.viewing === "failed") ? "alert" : more.length ? "plus" : undefined} />
          <span className="lr-pawn-name">{unheard && <Glyph name="speakerOff" size={12} />}{name}</span>
        </button>
      </Tooltip>
    </span>;
  }
  function card(target: MemberCardTarget) {
    const person = people.find(person => person.userId === target.id);
    const name = memberName(target.id, person?.name), self = target.id === selfUserId;
    return <PersonCard key={target.id} id={cardId} target={target} person={person} name={name} label={t("interaction.withPerson", { name })}
      className="lr-quick-reactions" side="above" align="center" onClose={() => setTarget(null)}>
      {(person, openPicture) => <ReactionPalette person={person} self={self}
        voicePlayback={listening?.users.has(target.id) ? listening.controls : undefined}
        reactionIds={state?.reactionIds ?? REACTION_IDS} canSend={!!state?.canSend}
        onSend={reaction => session?.send({ kind: "reaction", reaction, ...(self ? {} : { targetPeerId: target.id }) })}
        onPreviewAvatar={openPicture} />}
    </PersonCard>;
  }
  return <section className={`c3-couch ${className}`} data-compact={compact || undefined} aria-label={t("channel.couch.friendsInThisRoom")}
    style={{ "--c3-couch-seat": `${seatWidth}px`, "--c3-couch-gutter": `${SEAT_GUTTER}px` } as CSSProperties}>
    <div ref={container} className="c3-couch-width">
      <div ref={area} className="c3-couch-scene" style={{ width }}>
        <div className="c3-couch-bench"><CouchBench width={width / 0.75} compact={compact} /></div>
        <div className="c3-couch-people">
          <div ref={guests} className="c3-couch-guests" style={{ width: guestWidth }} onScroll={event => setOffset(event.currentTarget.scrollLeft)}>
            {others.map((person, index) => seat(person, overflow
            && ((index + 1) * seatWidth <= offset || index * seatWidth >= offset + guestWidth)))}</div>
          {self && seat(self)}
        </div>
        {overflow && <>
          <span className="c3-couch-browse is-previous">
            <ChannelAction icon="arrowLeft" iconOnly label={t("channel.couch.seeFriendsToTheLeft")} textTooltip
              disabled={offset < 1} onClick={() => browse(-1)} />
          </span>
          <span className="c3-couch-browse is-next">
            <ChannelAction icon="arrowRight" iconOnly label={t("channel.couch.seeFriendsToTheRight")} textTooltip
              disabled={offset >= others.length * seatWidth - guestWidth - 1} onClick={() => browse(1)} />
          </span>
        </>}
      </div>
    </div>
    {area.current && state && session && createPortal(
      <RoomReactionEffects reactions={state.reactions} participants={visiblePeople} area={area} now={session.now} />,
      area.current.closest(".lr-floating-panel") ?? surfaceDocument?.body ?? area.current.ownerDocument.body,
    )}
    {target && card(target)}
  </section>;
}
