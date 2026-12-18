import { useEffect, useState, type ReactNode } from "react";
import { SidebarHeading, WorkspaceSidebar } from "../../components/living/SidebarHeading";
import { Btn } from "../../components/living/primitives";
import { ChannelRemovableRoom, type RemovableRoom } from "../../channel/components/ChannelRemovableRoom";
import { ChannelRoomListItem } from "../../channel/components/ChannelRoomListItem";
import type { ChannelRoom } from "../../channel/protocol";
import type { useRoomOrder } from "../../channel/room-order";
import type { ChannelController } from "../../channel/types";
import { useCopy } from "../../ui/copy";
import type { WorkspaceLayout } from "./use-workspace-layout";
import "./room-sidebar.css";

/** The room list: the person's rooms in their own order, then the rooms the site only lets them remove. Ordering is
    the list's own mode, so its state lives here and ends with the person's identity in this channel. */
export function RoomSidebar({ channel, rooms, moveRoom, removableRooms, roomId, identity, toggle, form: { phone, minimal }, list,
  managedRoomId, creating, canCreateRoom, connected, signedIn, removal, onOpenRoom, onManage, onCloseSettings, onCreate, onRemove }: {
  channel: ChannelController;
  rooms: ChannelRoom[];
  moveRoom: ReturnType<typeof useRoomOrder>["move"];
  removableRooms: readonly RemovableRoom[];
  /** The room on screen, or "" on the overview. */
  roomId: string;
  /** The lifetime key of the person in this channel. */
  identity: string;
  /** The list's toggle. The phone's room heading shows it too, so the page builds it once. */
  toggle: ReactNode;
  form: WorkspaceLayout["form"];
  list: WorkspaceLayout["roomList"];
  managedRoomId: string | undefined;
  /** The new-room form is open. */
  creating: boolean;
  canCreateRoom: boolean;
  connected: boolean;
  signedIn: boolean;
  removal: { pending: boolean; roomId: string | undefined; error: string | null };
  onOpenRoom(id: string): void;
  onManage(id: string): void;
  onCloseSettings(): void;
  onCreate(): void;
  onRemove(room: { id: string; name: string }, deleteData: boolean): Promise<void>;
}) {
  const { t } = useCopy();
  const canOrderRooms = rooms.length > 1;
  const [orderingRooms, setOrderingRooms] = useState(false);
  const [draggedRoom, setDraggedRoom] = useState<string | null>(null);
  const [orderAnnouncement, setOrderAnnouncement] = useState("");
  useEffect(() => { setOrderingRooms(false); setDraggedRoom(null); setOrderAnnouncement(""); }, [identity]);
  const activeDrag = draggedRoom && rooms.some(room => room.id === draggedRoom) ? draggedRoom : null;
  useEffect(() => { if (!activeDrag && draggedRoom) setDraggedRoom(null); }, [activeDrag, draggedRoom]);
  const reorderRoom = (source: string, target: string) => {
    const moved = moveRoom(source, target);
    const name = rooms.find(value => value.id === source)?.name;
    if (moved && name) setOrderAnnouncement(t("room.order.moved", { name, position: String(moved.position), total: String(moved.total) }));
  };
  const listOrdering = !list.compact && orderingRooms;
  const toggleRoomOrdering = () => {
    setOrderingRooms(!orderingRooms);
    setDraggedRoom(null);
    setOrderAnnouncement("");
  };
  return <WorkspaceSidebar ref={list.sidebar} id="c3-room-list" {...list.glimpse} className="c3-sidebar" aria-label={t("channel.previewPage.rooms")}
    hidden={phone && !list.open} inert={phone && !list.open || undefined}>
    {minimal && !phone && <div className="c3-minimal-nav-entry lr-embedded-actions">{toggle}</div>}
    <div className="c3-room-list-surface" inert={list.hidden || undefined}>
    <SidebarHeading className="is-rail-heading c3-room-list-heading lr-embedded-actions">
      {!phone && !minimal && toggle}
      <h2 id="c3-room-list-heading" tabIndex={-1} className={list.compact || listOrdering ? "visually-hidden" : "lr-sidebar-heading-title"}>{t("channel.previewPage.rooms")}</h2>
      {/* Ordering changes the heading in place, as a list's Edit becomes Done: its note takes the title's place and
          the same button finishes, so the rooms below and the keyboard focus stay where they are. */}
      {listOrdering && <p className="c3-room-order-scope">{t("room.order.scope")}<span id="c3-room-order-help" className="visually-hidden">{t("room.order.help")}</span></p>}
      {!list.compact && <div className="c3-room-list-actions">
          {signedIn && <Btn icon={listOrdering ? "check" : "grip"} cap={listOrdering ? "room.action.done" : undefined} size={phone ? "compact" : "dense"} quiet textTooltip
            title={listOrdering ? "room.order.done" : "room.order.edit"} disabled={!listOrdering && !canOrderRooms}
            hintText={listOrdering || canOrderRooms ? undefined : "room.order.needTwo"} onClick={toggleRoomOrdering} />}
          {canCreateRoom && !listOrdering && <Btn icon="plus" size={phone ? "compact" : "dense"} quiet textTooltip
          title={{ text: t("channel.previewPage.createRoom") }} hasPopup="dialog"
          expanded={creating} disabled={!connected} onClick={onCreate} />}
      </div>}
    </SidebarHeading>
    <div className="c3-sidebar-browse">
    <div className="c3-room-navigation">
      <span className="visually-hidden" role="status">{orderAnnouncement}</span>
      <nav className="c3-rooms" aria-label={t("channel.previewPage.rooms")}>
        {rooms.map((value, index) => <ChannelRoomListItem key={`room-${value.id}`} channel={channel} room={value}
            selected={roomId === value.id} settingsOpen={managedRoomId === value.id} unopened={channel.roomOpenFailures.has(value.id)}
            compact={list.compact} ordering={listOrdering && canOrderRooms ? { index, total: rooms.length,
              active: !!activeDrag && activeDrag !== value.id,
              onDrag: () => setDraggedRoom(value.id), onEnd: () => setDraggedRoom(null),
              onDrop: () => { if (activeDrag) reorderRoom(activeDrag, value.id); setDraggedRoom(null); },
              onMove: direction => { const target = rooms[index + direction]; if (target) reorderRoom(value.id, target.id); } } : undefined}
            onOpenRoom={onOpenRoom} onManage={() => onManage(value.id)} />)}
        {removableRooms.length > 0 && <h3 className={list.compact ? "visually-hidden" : "c3-section-label c3-room-group-heading"}>
          {t("room.list.notJoined")}<span>{removableRooms.length}</span>
        </h3>}
        {removableRooms.map(value => <ChannelRemovableRoom key={`removable-${value.id}`} channel={channel} room={value} compact={list.compact}
          open={managedRoomId === value.id} onOpen={() => onManage(value.id)} onClose={onCloseSettings} deleting={removal.pending}
          error={removal.roomId === value.id ? removal.error : null}
          onDelete={(name, deleteData) => onRemove({ id: value.id, name }, deleteData)} />)}
      </nav>
      {!list.compact && !rooms.length && !removableRooms.length && <p className="c3-room-list-empty">{t(canCreateRoom ? "channel.roomStart.noRoomsYet" : "channel.previewPage.noRoomsAvailableYet")}</p>}
    </div>
    </div>
    </div>
  </WorkspaceSidebar>;
}
