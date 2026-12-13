import { memberName, duplicateMemberNames } from "../member-name";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Glyph } from "../../ui/icons";
import { CouchBench } from "../../components/living/CouchBench";
import { PawnSvg } from "../../components/living/Pawn";
import { Tooltip } from "../../components/living/Tooltip";
import { participantColor } from "../../components/living/participant-color";
import { useCopy } from "../../ui/copy";
import type { ChannelController } from "../types";
import type { ChannelRoom } from "../protocol";
import { ChannelRoomItem } from "./ChannelRoomItem";
import { ChannelUser } from "./ChannelUser";
import { roomHasUnread, roomPeople, roomSessionViewing } from "../presentation";
import { can } from "../protocol";

const MAX_FACES = 3;

/** Room presence shares its identity projection with the couch. */
export function ChannelRoomListItem({ channel, room, selected, overview, settingsOpen, unopened, onSelect, onManage, ordering, compact = false }: {
  channel: ChannelController; room: ChannelRoom; selected: boolean; overview?: "scene" | "compact"; settingsOpen: boolean; unopened?: boolean; compact?: boolean;
  onSelect(): void; onManage(): void;
  ordering?: { index: number; total: number; onMove(direction: -1 | 1): void; onDrag(): void; onDrop(): void; onEnd(): void; active: boolean };
}) {
  const { t } = useCopy();
  const [peopleOpen, setPeopleOpen] = useState(false);
  const id = useId();
  const state = channel.state;
  const voices = state?.voice.filter(voice => voice.roomId === room.id) ?? [];
  const canListPeople = !ordering && can(room, "read") && room.available;
  const present = state && canListPeople
    ? roomPeople(state, room.id, channel.profiles, channel) : [];
  const duplicates = peopleOpen && !overview ? duplicateMemberNames(present) : undefined;
  const showPeople = !overview && !compact && (present.length > 0 || (peopleOpen && !!state && canListPeople));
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
  const faces = present.length > 0 || showPeople ? <span className="c3-room-faces" aria-hidden="true">
    {present.slice(0, MAX_FACES).map(person => <PawnSvg key={person.userId} centered color={participantColor(person.userId)}
      identity={person.userId} avatar={person.avatar} voice={person.voice && { microphone: person.voice.microphone }} />)}
    {!overview && present.length > MAX_FACES && <span>+{present.length - MAX_FACES}</span>}
  </span> : undefined;
  return <div className="c3-room-list-item" data-ordering={!!ordering || undefined} data-drop={over && ordering?.active || undefined}
    onDragOver={event => { if (ordering?.active) { event.preventDefault(); event.dataTransfer.dropEffect = "move"; setOver(true); } }}
    onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false); }}
    onDrop={event => { if (ordering?.active) { event.preventDefault(); ordering.onDrop(); setOver(false); } }}>
      <ChannelRoomItem room={room} overview={!!overview} selected={selected} settingsOpen={settingsOpen}
        orderHandle={ordering && <Tooltip text={t("room.order.move", { name: room.name, position: String(ordering.index + 1), total: String(ordering.total) })}><button ref={handle} type="button" className="lr-btn is-dense is-quiet c3-room-order-handle" draggable aria-keyshortcuts="ArrowUp ArrowDown" aria-describedby="c3-room-order-help"
          aria-label={t("room.order.move", { name: room.name, position: String(ordering.index + 1), total: String(ordering.total) })}
          onDragStart={event => { event.dataTransfer.setData("text/plain", room.id); event.dataTransfer.effectAllowed = "move"; ordering.onDrag(); }}
          onDragEnd={() => { setOver(false); ordering.onEnd(); }}
          onKeyDown={event => { if (event.key === "ArrowUp" || event.key === "ArrowDown") { event.preventDefault(); step(event.key === "ArrowUp" ? -1 : 1, event.currentTarget); } }}><Glyph name="grip" size={16} /></button></Tooltip>}
        orderSteps={ordering && <><Tooltip text={t("room.order.up", { name: room.name })}><button type="button" className="lr-btn is-dense is-quiet" disabled={ordering.index === 0} aria-label={t("room.order.up", { name: room.name })}
          onClick={event => step(-1, event.currentTarget)}><Glyph name="arrowUp" size={16} /></button></Tooltip>
        <Tooltip text={t("room.order.down", { name: room.name })}><button type="button" className="lr-btn is-dense is-quiet" disabled={ordering.index === ordering.total - 1} aria-label={t("room.order.down", { name: room.name })}
          onClick={event => step(1, event.currentTarget)}><Glyph name="arrowDown" size={16} /></button></Tooltip></>}
        unread={roomHasUnread(room, channel.readByRoom[room.id])} unopened={unopened}
        compact={compact} participantCount={(compact || overview) && state && canListPeople ? present.length : undefined}
        participantDisclosure={showPeople ? { open: peopleOpen, count: present.length, controls: id, onToggle: () => setPeopleOpen(value => !value) } : undefined}
        peopleFaces={overview === "scene" ? <span className="c3-overview-scene">
          {canListPeople ? <span className="c3-couch-bench"><CouchBench width={260} /></span>
            : <Glyph name={room.available ? "lock" : "moon"} size={48} />}
          {faces}
        </span> : faces}
        voice={voices.some(voice => voice.sessionId === channel.sessionId)} sourceCount={screens.length + watches.length}
        sharing={screens.some(source => channel.ownedScreens.has(source.id)) || watches.some(source => source.sessionId === channel.sessionId)}
        viewing={state && can(room, "read") && room.available ? roomSessionViewing(screens, watches, state.subscriptions, channel) : undefined}
        onSelect={onSelect} onManage={onManage} />
    {showPeople && <div id={id} className="c3-room-people" role="group" aria-label={room.name} hidden={!peopleOpen}>
      {!present.length && <span>{t("room.item.presentCount", { count: "0" })}</span>}
      {duplicates && present.map(person => <ChannelUser key={person.userId} id={person.userId} name={memberName(person.userId, person.name, duplicates.has(person.name))} avatar={person.avatar}
        self={person.userId === channel.self?.id} owner={person.owner} online={person.online} roomActivity={person} />)}
    </div>}
  </div>;
}
