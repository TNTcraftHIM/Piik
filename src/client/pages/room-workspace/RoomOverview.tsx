import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { flushSync } from "react-dom";
import { StageTv } from "../../components/living/Stage";
import { Btn } from "../../components/living/primitives";
import { Tooltip } from "../../components/living/Tooltip";
import { ChannelIdentityMark } from "../../channel/components/ChannelIdentity";
import { ChannelLayoutChoice } from "../../channel/components/ChannelLayoutChoice";
import { defaultRoomName } from "../../channel/components/ChannelRoomControls";
import { RoomLinkForm } from "../../channel/components/ChannelRoomEntry";
import { ChannelRoomListItem } from "../../channel/components/ChannelRoomListItem";
import { ChannelSettingsError } from "../../channel/components/ChannelSettingsDialog";
import { can, roomOffline, type ChannelRoom } from "../../channel/protocol";
import { RoomCreationInterrupted, recentRoom, roomDraft, roomSettings, type roomCreationPolicyFor } from "../../channel/room-creation";
import type { ChannelController } from "../../channel/types";
import { readLastRoom, type RoomLayout } from "../../lib/room-preferences";
import { whenStill } from "../../ui/animation";
import { useCopy } from "../../ui/copy";
import { useLayer } from "../../ui/layer-history";
import { useSurfaceDocument } from "../../ui/panel-window";
import { useSettingsAction } from "../../ui/use-settings-action";
import type { WorkspaceLayout } from "./use-workspace-layout";
import "./room-overview.css";

/** What the page opens in a room it brings the person to: its invitation or its share picker. */
export type AfterRoomCreation = "invite" | "share";

/** The same television action before and after entering a room. With no recent room it creates one. */
export function StageShareButton({ connected, available, busy, size, onClick }: {
  connected: boolean; available?: boolean;
} & Pick<ComponentProps<typeof Btn>, "busy" | "size" | "onClick">) {
  const { t } = useCopy();
  const unavailable = !connected ? "screen.actionAfterReconnect" : available === false ? "screen.actionWhenRoomOnline" : undefined;
  return <Btn icon="cast" size={size} tone="primary" cap="host.start" capOverflowTooltip textTooltip
    title={unavailable ? { text: t(unavailable, { action: t("host.start") }) } : "host.start"}
    disabled={!!unavailable || busy} busy={busy} onClick={onClick} />;
}

/** The site's overview before a room is open: the last room, the quick start, creating a room and joining by code.
    A creation belongs to the overview it started from and to the person in this channel. Entering any room closes the
    overview, and another person or site takes the overview over; either retires the creation's follow-up, so a room
    that finishes later does not pull the viewer away. */
export function RoomOverview({ channel, rooms, layout, onLayoutChange, connected, phone, list, onToggleList, greeting,
  creationPolicy, creating, managedRoomId, sharesIn, onOpenRoom, onEnterRoom, onManage, onCreate, onCreationInterrupted }: {
  channel: ChannelController;
  rooms: ChannelRoom[];
  layout: RoomLayout;
  onLayoutChange(value: RoomLayout): void;
  connected: boolean;
  phone: boolean;
  list: WorkspaceLayout["roomList"];
  onToggleList(): void;
  /** The welcome line drawn for this channel, which the empty stage shows too. */
  greeting: string;
  creationPolicy: ReturnType<typeof roomCreationPolicyFor>;
  /** The new-room form is open. */
  creating: boolean;
  managedRoomId: string | undefined;
  /** This viewer already shares a source in the room. */
  sharesIn(roomId: string): boolean;
  onOpenRoom(id: string): void;
  onEnterRoom(id: string, open?: AfterRoomCreation): void;
  onManage(id: string): void;
  onCreate(): void;
  onCreationInterrupted(after: AfterRoomCreation, interruption: RoomCreationInterrupted): void;
}) {
  const { t } = useCopy();
  const ownerDocument = useSurfaceDocument();
  const { state, self, pending } = channel;
  const canCreateRoom = can(state?.channel, "create_room");
  const lastRoom = recentRoom(rooms, readLastRoom(state?.channel.id, self?.id));
  // While the connection is down everything keeps its place, and what needs it says so.
  const offerCreateRoom = !lastRoom && canCreateRoom && !!self;
  const firstRoom = offerCreateRoom && !rooms.some(value => value.creatorId === self.id);
  // Someone who can only join learns why nothing else is offered.
  const joinOnly = !lastRoom && !canCreateRoom && !!self && creationPolicy === "owner_only";
  // An offline room, or one this viewer already shares in, is only opened.
  const openOnly = lastRoom && (roomOffline(lastRoom) || sharesIn(lastRoom.id));
  const quickShare = !openOnly && (!!lastRoom || canCreateRoom && !!self);
  // A creation with the form's defaults shows its failure at its button; another site retires it.
  const quickStart = useSettingsAction();
  const creatingRoom = useRef<object | null>(null);
  useEffect(() => () => { creatingRoom.current = null; }, []);
  const createDefaultRoom = async (after: AfterRoomCreation) => {
    if (!self || creatingRoom.current || pending.has("create-room")) return;
    const operation = creatingRoom.current = {};
    await quickStart.run(async () => {
      try {
        const draft = { ...roomDraft(), name: defaultRoomName(self, t) };
        const id = await channel.createRoom(roomSettings(draft, creationPolicy === "invite_only"),
          () => creatingRoom.current === operation);
        if (creatingRoom.current === operation) onEnterRoom(id, after);
      } catch (error) {
        if (creatingRoom.current !== operation) return;
        if (!(error instanceof RoomCreationInterrupted)) throw error;
        onCreationInterrupted(after, error);
      }
    });
    if (creatingRoom.current === operation) creatingRoom.current = null;
  };
  const prepareShare = () => {
    if (!lastRoom) return createDefaultRoom("share");
    quickStart.clearError();
    onEnterRoom(lastRoom.id, "share");
  };
  const createPending = pending.has("create-room");
  // The two layouts mount separate forms. Keep a submitted code in its original
  // form so that its reply can open the room or ask for the password after a layout change.
  const [join, setJoin] = useState<{ layout: RoomLayout; id: number; closing: boolean }>();
  const joinPanel = useRef<HTMLDivElement>(null);
  const joining = pending.has("enter-room-code");
  // Another layout closes the form unless a submitted code still waits for its reply.
  const [shownLayout, setShownLayout] = useState(layout);
  if (shownLayout !== layout) {
    setShownLayout(layout);
    if (!joining) setJoin(undefined);
  }
  const joinClosing = !!join?.closing;
  const joinOpen = !!join && !joinClosing;
  // Another press while a form leaves mounts a fresh one.
  const openJoin = () => {
    if (state) setJoin(leaving => ({ layout, id: (leaving?.id ?? 0) + 1, closing: false }));
  };
  // The form stands in the place of the entry's actions, so closing it brings Join a room back to take the focus. A form
  // kept from the other layout has no place to leave in, so it goes at once.
  const closeJoin = () => {
    flushSync(() => setJoin(join?.layout === layout ? { ...join, closing: true } : undefined));
    ownerDocument?.getElementById("c3-join-room")?.focus();
  };
  useLayoutEffect(() => {
    if (!joinClosing) return;
    return whenStill(joinPanel.current, () => setJoin(undefined));
  }, [joinClosing]);
  useLayer(joinOpen && !joining, closeJoin, "join");
  const joinRoom = <Btn id="c3-join-room" icon="door" size="compact" title="channel.previewPage.joinRoom"
    cap="channel.previewPage.joinRoom" onClick={openJoin} />;
  // The form takes the place of the last room and the actions until Back returns them. A phone's focus waits on Back
  // so that no keyboard opens before the field is tapped.
  const joinForm = join && <div ref={joinPanel} key={join.id}
    className="c3-room-join-step"
    data-entry-state={joinClosing ? "closing" : "open"}
    inert={joinClosing || undefined}
    aria-hidden={joinClosing || undefined}>
    <div className="c3-room-join-heading">
      <h2 className="c3-room-join-title">{t("channel.previewPage.joinRoom")}</h2>
      {rooms.length > 0 && !list.expanded && <Btn icon="sidebar" size="compact" quiet title="room.entry.chooseFromList"
        cap="room.entry.chooseFromList" controls="c3-room-list" disabled={joining || joinClosing} onClick={() => {
          flushSync(onToggleList);
          ownerDocument?.defaultView?.requestAnimationFrame(() => ownerDocument.defaultView?.requestAnimationFrame(() => ownerDocument.getElementById("c3-room-list-heading")?.focus({ preventScroll: true })));
        }} />}
    </div>
    <div id={joinOpen ? "c3-room-join" : undefined} className="c3-room-join">
      <Btn icon="arrowLeft" quiet size="compact" title="common.back" textTooltip autoFocus={phone && joinOpen} disabled={joining || joinClosing} onClick={closeJoin} />
      <RoomLinkForm channel={channel} autoFocus={!phone && joinOpen}
        onJoinedRoom={state?.channel.roomInviteCodes ? onOpenRoom : undefined} />
    </div>
  </div>;
  return <section className="c3-site-overview">
    {/* Whether a last room exists decides the entry's least height, the same fact in either layout. */}
    <div className="c3-room-home" data-last-room={lastRoom ? "" : undefined}>
      <div className="c3-room-entry">
        {(join?.layout ?? layout) === "minimal" ? <div className="c3-living-tv">
          <StageTv label={t(openOnly ? "channel.previewPage.openRoom" : quickShare ? "host.start" : "channel.previewPage.joinRoom")}><div className="c3-quick-start c3-entry-swap">
            <div className="c3-entry-panel c3-quick-start-body" data-entry-hidden={joinOpen ? "" : undefined}
              inert={joinOpen || undefined} aria-hidden={joinOpen || undefined}>
              {/* Minimal starts sharing at once: the last room is one quiet line, which also opens it. */}
              {lastRoom ? <Tooltip className="c3-quick-start-last-room" text={t("channel.previewPage.openRoom")} overflow={{ text: lastRoom.name, selector: "strong" }}>
                <button type="button" className="lr-btn is-dense is-quiet" onClick={() => onOpenRoom(lastRoom.id)}><small>{t("channel.previewPage.lastRoom")}</small>{" "}<strong>{lastRoom.name}</strong></button>
              </Tooltip> : (quickShare || joinOnly) && <p className="c3-tv-greeting">{joinOnly ? t("channel.previewPage.ownerCreatesRooms") : greeting}</p>}
              <div className="c3-quick-start-action">
                {openOnly && <Btn icon="couch" size="compact" tone="primary" title="channel.previewPage.openRoom" cap="channel.previewPage.openRoom"
                  onClick={() => onOpenRoom(lastRoom.id)} />}
                {quickShare && <StageShareButton size="compact" connected={connected} available={lastRoom?.available}
                  busy={createPending} onClick={() => { void prepareShare(); }} />}
                {joinRoom}
                <ChannelSettingsError error={quickStart.error} />
              </div>
            </div>
            {joinForm}
          </div></StageTv>
        </div> : <div className="c3-living-couch">
          <ChannelIdentityMark icon={state?.channel.icon ?? "couch"} size={48} />
          <div className="c3-entry-swap">
            <div className="c3-entry-panel c3-living-couch-body" data-entry-hidden={joinOpen ? "" : undefined}
              inert={joinOpen || undefined} aria-hidden={joinOpen || undefined}>
              {(lastRoom || offerCreateRoom) && <h2>{greeting}</h2>}
              {joinOnly && <p>{t("channel.previewPage.ownerCreatesRooms")}</p>}
              {lastRoom && <div className="c3-overview-rooms">
                <small>{t("channel.previewPage.lastRoom")}</small>
                <ChannelRoomListItem key={lastRoom.id} overview channel={channel} room={lastRoom} selected={false}
                  settingsOpen={managedRoomId === lastRoom.id} unopened={channel.roomOpenFailures.has(lastRoom.id)}
                  onOpenRoom={onOpenRoom} onManage={() => onManage(lastRoom.id)} />
              </div>}
              <div className="c3-living-couch-actions">
                {offerCreateRoom && <Btn icon="plus" size="compact" tone="primary" cap="channel.previewPage.createRoom"
                  title={connected ? "channel.previewPage.createRoom" : { text: t("screen.actionAfterReconnect", { action: t("channel.previewPage.createRoom") }) }}
                  hasPopup={firstRoom ? undefined : "dialog"} expanded={firstRoom ? undefined : creating} disabled={!connected || createPending} busy={createPending}
                  onClick={firstRoom ? () => { void createDefaultRoom("invite"); } : onCreate} />}
                {joinRoom}
                <ChannelSettingsError error={quickStart.error} />
              </div>
            </div>
            {joinForm}
          </div>
        </div>}
      </div>
      {state && <ChannelLayoutChoice value={layout} onChange={onLayoutChange} />}
    </div>
  </section>;
}
