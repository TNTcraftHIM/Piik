import { memberName, duplicateMemberNames } from "../member-name";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Glyph } from "../../ui/icons";
import { PawnSvg } from "../../components/living/Pawn";
import { Tooltip } from "../../components/living/Tooltip";
import { participantColor } from "../../components/living/participant-color";
import { useCopy } from "../../ui/copy";
import type { ChannelController } from "../types";
import type { ChannelRoom } from "../protocol";
import { ChannelRoomItem } from "./ChannelRoomItem";
import { ChannelUser } from "./ChannelUser";
import { MemberCardHost, type MemberCardTarget } from "./MemberCard";
import { listeningUserIds, roomHasUnread, roomPeople, roomSessionViewing } from "../presentation";
import { can, roomOffline } from "../protocol";

const MAX_FACES = 3;

/** Room presence shares its identity projection with the couch. */
export function ChannelRoomListItem({ channel, room, selected, overview, settingsOpen, unopened, onOpenRoom, onManage, ordering, compact = false }: {
  channel: ChannelController; room: ChannelRoom; selected: boolean; overview?: boolean; settingsOpen: boolean; unopened?: boolean; compact?: boolean;
  onOpenRoom(id: string): void; onManage(): void;
  ordering?: { index: number; total: number; onMove(direction: -1 | 1): void; onDrag(): void; onDrop(): void; onEnd(): void; active: boolean };
}) {
  const { t } = useCopy();
  const [peopleOpen, setPeopleOpen] = useState(false);
  const [member, setMember] = useState<MemberCardTarget | null>(null);
  const openMember = useCallback((id: string, trigger: HTMLButtonElement) => setMember({ id, trigger }), []);
  const id = useId();
  const state = channel.state;
  const voices = state?.voice.filter(voice => voice.roomId === room.id) ?? [];
  const canListPeople = can(room, "read") && !roomOffline(room);
  const present = state && canListPeople
    ? roomPeople(state, room.id, channel.profiles, channel) : [];
  const duplicates = peopleOpen && !overview ? duplicateMemberNames(present) : undefined;
  // This viewer's face comes first, so its headset says which room holds their voice.
  const faces = [...present.filter(person => person.userId === channel.self?.id), ...present.filter(person => person.userId !== channel.self?.id)].slice(0, MAX_FACES);
  // While the list is being ordered the handle takes the disclosure's place; the faces stay, so no row changes height.
  const showPeople = !ordering && !overview && !compact && (present.length > 0 || (peopleOpen && !!state && canListPeople));
  const listening = showPeople && peopleOpen && voices.length ? listeningUserIds(state, channel.sessionId, channel.streams, room.id) : undefined;
  const screens = state?.publications.filter(source => source.roomId === room.id && source.kind === "screen") ?? [];
  const watches = state?.watchActivities.filter(source => source.roomId === room.id) ?? [];
  const [over, setOver] = useState(false);
  useEffect(() => { if (!ordering?.active) setOver(false); }, [ordering?.active]);
  const handle = useRef<HTMLButtonElement>(null);
  const moveFocus = useRef<HTMLButtonElement | null>(null);
  const orderIndex = ordering?.index;
  useLayoutEffect(() => {
    const button = moveFocus.current;
    moveFocus.current = null;
    if (!button?.isConnected) return;
    // Moving the row or disabling its step at the boundary can drop native focus.
    const { activeElement, body } = button.ownerDocument;
    if (activeElement !== button && activeElement !== body) return;
    (button.disabled ? handle.current : button)?.focus({ preventScroll: true });
  }, [orderIndex]);

  const step = (direction: -1 | 1, button: HTMLButtonElement) => {
    if (!ordering) return;
    const destination = ordering.index + direction;
    if (destination < 0 || destination >= ordering.total) return;
    if (button.ownerDocument.activeElement === button) moveFocus.current = button;
    ordering.onMove(direction);
  };
  return <div className="c3-room-list-item" data-ordering={!!ordering || undefined} data-drop={over && ordering?.active || undefined}
    draggable={ordering ? true : undefined}
    onDragStart={ordering && (event => {
      event.dataTransfer.setData("application/x-piik-room-order", String(ordering.index));
      event.dataTransfer.effectAllowed = "move";
      event.currentTarget.dataset.dragging = "true";
      handle.current?.focus({ preventScroll: true });
      moveFocus.current = handle.current;
      ordering.onDrag();
    })}
    onDragEnd={event => { delete event.currentTarget.dataset.dragging; ordering?.onEnd(); }}
    onDragOver={event => { if (ordering?.active) { event.preventDefault(); event.dataTransfer.dropEffect = "move"; setOver(true); } }}
    onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false); }}
    onDrop={event => { if (ordering?.active) { event.preventDefault(); ordering.onDrop(); setOver(false); } }}>
      <ChannelRoomItem room={room} overview={overview} selected={selected} settingsOpen={settingsOpen}
        orderHandle={ordering && <Tooltip text={t("room.order.move", { name: room.name, position: String(ordering.index + 1), total: String(ordering.total) })}><button ref={handle} type="button" className="lr-btn is-dense is-quiet c3-room-order-handle" aria-keyshortcuts="ArrowUp ArrowDown" aria-describedby="c3-room-order-help"
          aria-label={t("room.order.move", { name: room.name, position: String(ordering.index + 1), total: String(ordering.total) })}
          onKeyDown={event => { if (event.key === "ArrowUp" || event.key === "ArrowDown") { event.preventDefault(); step(event.key === "ArrowUp" ? -1 : 1, event.currentTarget); } }}><Glyph name="grip" size={16} /></button></Tooltip>}
        orderSteps={ordering && <><Tooltip text={t("room.order.up", { name: room.name })}><button type="button" className="lr-btn is-dense is-quiet" disabled={ordering.index === 0} aria-label={t("room.order.up", { name: room.name })}
          onClick={event => step(-1, event.currentTarget)}><Glyph name="arrowUp" size={16} /></button></Tooltip>
        <Tooltip text={t("room.order.down", { name: room.name })}><button type="button" className="lr-btn is-dense is-quiet" disabled={ordering.index === ordering.total - 1} aria-label={t("room.order.down", { name: room.name })}
          onClick={event => step(1, event.currentTarget)}><Glyph name="arrowDown" size={16} /></button></Tooltip></>}
        unread={roomHasUnread(room, channel.readByRoom[room.id])} unopened={unopened}
        compact={compact} participantCount={(compact || overview) && state && canListPeople ? present.length : undefined}
        participantDisclosure={showPeople ? { open: peopleOpen, count: present.length, controls: id, onToggle: () => setPeopleOpen(value => !value) } : undefined}
        peopleFaces={present.length > 0 || showPeople ? <span className="c3-room-faces" aria-hidden="true">
          {faces.map(person => <PawnSvg key={person.userId} centered color={participantColor(person.userId)}
            identity={person.userId} avatar={person.avatar} voice={person.voice && { microphone: person.voice.microphone }} />)}
          {!overview && present.length > faces.length && <span>+{present.length - faces.length}</span>}
        </span> : undefined}
        voice={voices.some(voice => voice.sessionId === channel.sessionId)} sourceCount={screens.length + watches.length}
        sharing={screens.some(source => channel.ownedScreens.has(source.id)) || watches.some(source => source.sessionId === channel.sessionId)}
        viewing={state && canListPeople ? roomSessionViewing(screens, watches, state.subscriptions, channel) : undefined}
        onSelect={() => onOpenRoom(room.id)} onManage={onManage} />
    {showPeople && <div id={id} className="c3-room-people" role="group" aria-label={room.name} hidden={!peopleOpen}>
      {duplicates && present.map(person => <ChannelUser key={person.userId} id={person.userId} name={memberName(person.userId, person.name, duplicates.has(person.name))} avatar={person.avatar}
        self={person.userId === channel.self?.id} owner={person.owner} channelOwner={person.channelOwner} online={person.online} roomActivity={person}
        voicePlayback={person.voice && listening?.has(person.userId) ? channel : undefined} onOpenMember={openMember} />)}
    </div>}
    {member && <MemberCardHost channel={channel} roomId={room.id} target={member} onClose={() => setMember(null)} />}
  </div>;
}
