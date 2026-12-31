import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { SidebarHeading, WorkspaceSidebar } from "../../components/living/SidebarHeading";
import { Btn } from "../../components/living/primitives";
import { ChannelRemovableRoom, type RemovableRoom, type RoomRemoval } from "../../channel/components/ChannelRemovableRoom";
import { ChannelRoomListItem } from "../../channel/components/ChannelRoomListItem";
import type { ChannelRoom } from "../../channel/protocol";
import type { useRoomOrder } from "../../channel/room-order";
import type { ChannelController } from "../../channel/types";
import { useCopy } from "../../ui/copy";
import type { RemovableDirectory } from "./use-removable-directory";
import type { WorkspaceLayout } from "./use-workspace-layout";
import "./room-sidebar.css";

/** The room list: the person's rooms in their own order, then the rooms the site only lets them remove. Ordering is
    the list's own mode, so its state lives here and ends with the person's identity in this channel. */
export function RoomSidebar({ channel, rooms, moveRoom, removableRooms, directory, roomId, identity, form: { phone, minimal, bar }, list,
  notices, managedRoomId, creating, canCreateRoom, connected, signedIn, removal, onOpenRoom, onManage, onCloseSettings, onCreate, onRemove }: {
  channel: ChannelController;
  rooms: ChannelRoom[];
  moveRoom: ReturnType<typeof useRoomOrder>["move"];
  removableRooms: readonly RemovableRoom[];
  directory: RemovableDirectory | undefined;
  /** The room on screen, or "" on the overview. */
  roomId: string;
  /** The lifetime key of the person in this channel. */
  identity: string;
  form: WorkspaceLayout["form"];
  list: WorkspaceLayout["roomList"];
  /** The page's notices, while the list covers the room that shows them. */
  notices?: ReactNode;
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
  onRemove(room: { id: string; name: string }, action: RoomRemoval): Promise<void>;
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
  const total = directory?.total ?? removableRooms.length;
  const showDirectory = total > 0 && (!directory || directory.open);
  const heading = { text: `${t("room.list.notJoined")} (${total})` };
  const pageAction = directory?.error ? "common.retry" : "room.list.more";
  const group = useRef<HTMLDivElement>(null);
  const focusAfter = useRef<number | null>(null);
  const browse = useRef<HTMLDivElement>(null);
  const previousTop = useRef(0);
  const refreshing = directory?.loading && !removableRooms.length;
  useLayoutEffect(() => {
    const list = browse.current;
    if (!list) return;
    focusAfter.current = null;
    list.style.setProperty("--directory-height", "");
    previousTop.current = 0;
    list.scrollTop = 0;
  }, [identity]);
  useLayoutEffect(() => {
    if (refreshing || !directory?.open) focusAfter.current = null;
    if (focusAfter.current === null || directory?.loading) return;
    const index = focusAfter.current;
    focusAfter.current = null;
    const active = group.current?.ownerDocument.activeElement;
    if (active && active !== active.ownerDocument.body && !group.current?.contains(active)) return;
    if (showDirectory && !directory?.error && index < removableRooms.length) {
      group.current?.querySelectorAll<HTMLButtonElement>(".c3-room-link")[index]?.focus();
    }
  }, [showDirectory, directory?.open, directory?.loading, directory?.error, refreshing, removableRooms]);
  const detachedBar = bar && !phone;
  return <WorkspaceSidebar ref={list.sidebar} id="c3-room-list" {...(detachedBar ? list.glimpse : undefined)} className="c3-sidebar" aria-label={t("channel.previewPage.rooms")}
    hidden={phone && !list.open} inert={phone && !list.open || undefined}>
    {minimal && !phone && list.hidden && <div className="c3-minimal-edge-reveal" {...list.triggerGlimpse} aria-hidden="true" />}
    <div className="c3-room-list-surface" inert={list.hidden || undefined}>
    <SidebarHeading className="is-rail-heading c3-room-list-heading lr-embedded-actions">
      <div className="c3-room-list-title-group">
        <h2 id="c3-room-list-heading" tabIndex={-1} className={list.compact || listOrdering ? "visually-hidden" : "lr-sidebar-heading-title"}>{t("channel.previewPage.rooms")}</h2>
        {canCreateRoom && !listOrdering && <Btn icon="plus" size={phone ? "compact" : "dense"} quiet textTooltip
          title={{ text: t("channel.previewPage.createRoom") }} hasPopup="dialog"
          expanded={creating} disabled={!connected} onClick={onCreate} />}
        {/* Ordering changes the heading in place, as a list's Edit becomes Done: its note takes the title's place and
            the same button finishes, so the rooms below and the keyboard focus stay where they are. */}
        {listOrdering && <p className="c3-room-order-scope">{t("room.order.scope")}<span id="c3-room-order-help" className="visually-hidden">{t("room.order.help")}</span></p>}
      </div>
      {!list.compact && signedIn && <Btn className="c3-room-order-toggle" icon={listOrdering ? "check" : "grip"} cap={listOrdering ? "room.action.done" : undefined} size={phone ? "compact" : "dense"} quiet textTooltip
        title={listOrdering ? "room.order.done" : "room.order.edit"} disabled={!listOrdering && !canOrderRooms}
        hintText={listOrdering || canOrderRooms ? undefined : "room.order.needTwo"} onClick={toggleRoomOrdering} />}
    </SidebarHeading>
    {notices}
    <div ref={browse} className="c3-sidebar-browse" data-refreshing={refreshing || undefined} onScroll={event => {
      const { scrollTop, scrollHeight, clientHeight } = event.currentTarget;
      // Preserve only the extent, never stale directory entries or a saved scroll position.
      const down = scrollTop > previousTop.current;
      previousTop.current = scrollTop;
      if (directory?.open && !refreshing) event.currentTarget.style.setProperty("--directory-height", `${scrollHeight}px`);
      if (down && showDirectory && connected && directory?.more && !directory.loading && !directory.error &&
          scrollTop > 0 && scrollHeight - clientHeight - scrollTop <= 1 &&
          !group.current?.querySelector(".c3-room-directory-page :focus-visible")) directory.loadMore();
    }}>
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
        {directory && total > 0 && <h3 className="c3-room-directory-heading">
          <Btn controls="c3-removable-rooms" icon="chevron" quiet size="compact" title={heading}
            cap={list.compact ? undefined : heading} expanded={directory.open} onClick={() => directory.setOpen(!directory.open)} />
        </h3>}
        {total > 0 && <div ref={group} id="c3-removable-rooms" hidden={!showDirectory}>
        {!directory && total > 0 && <h3 className={list.compact ? "visually-hidden" : "c3-section-label c3-room-group-heading"}>
          {t("room.list.notJoined")}<span>{removableRooms.length}</span>
        </h3>}
        {showDirectory && removableRooms.map(value => <ChannelRemovableRoom key={`removable-${value.id}`} channel={channel} room={value} compact={list.compact}
          open={managedRoomId === value.id} onOpen={() => onManage(value.id)} onClose={onCloseSettings} deleting={removal.pending}
          error={removal.roomId === value.id ? removal.error : null}
          onDelete={(name, action) => onRemove({ id: value.id, name }, action)} />)}
        {directory && showDirectory && <>
          <span role="status" className={list.compact ? "visually-hidden" : "c3-room-directory-status"}>
            {directory.loading ? t("room.list.loading") : directory.error ? t("room.list.loadFailed") : null}
          </span>
          {(directory.more || directory.error || directory.loading) && <div className="c3-room-directory-page">
            <Btn icon={directory.error ? "refresh" : "arrowDown"} quiet size="compact" busy={directory.loading} disabled={!connected || directory.loading}
              title={directory.loading ? "room.list.loading" : pageAction} cap={list.compact || directory.loading ? undefined : pageAction}
              onClick={event => {
                if (event?.detail === 0) focusAfter.current = removableRooms.length;
                if (directory.error) directory.retry();
                else directory.loadMore();
              }} />
          </div>}
        </>}
        </div>}
      </nav>
      {!list.compact && !rooms.length && !total && <p className="c3-room-list-empty">{t(canCreateRoom ? "channel.roomStart.noRoomsYet" : "channel.previewPage.noRoomsAvailableYet")}</p>}
    </div>
    </div>
    </div>
  </WorkspaceSidebar>;
}
