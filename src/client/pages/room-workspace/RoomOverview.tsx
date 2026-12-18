import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { StageTv } from "../../components/living/Stage";
import { Btn } from "../../components/living/primitives";
import { ChannelIdentityMark } from "../../channel/components/ChannelIdentity";
import { ChannelLayoutChoice } from "../../channel/components/ChannelLayoutChoice";
import { defaultRoomName } from "../../channel/components/ChannelRoomControls";
import { RoomLinkForm } from "../../channel/components/ChannelRoomEntry";
import { ChannelRoomListItem } from "../../channel/components/ChannelRoomListItem";
import { ChannelSettingsError } from "../../channel/components/ChannelSettingsDialog";
import { can, type ChannelRoom } from "../../channel/protocol";
import { RoomCreationInterrupted, recentRoom, roomDraft, roomSettings, type roomCreationPolicyFor } from "../../channel/room-creation";
import type { ChannelController } from "../../channel/types";
import { readLastRoom, type RoomLayout } from "../../lib/room-preferences";
import { useCopy } from "../../ui/copy";
import { useLayer } from "../../ui/layer-history";
import { useSurfaceDocument } from "../../ui/panel-window";
import { useSettingsAction } from "../../ui/use-settings-action";
import type { WorkspaceLayout } from "./use-workspace-layout";
import "./room-overview.css";

/** What the page opens in a room it has just created for the person: its invitation or its share picker. */
export type AfterRoomCreation = "invite" | "share";

/** The site's overview before a room is open: the last room, the quick start, creating a room and joining by code.
    A creation belongs to the overview it started from and to the person in this channel. Entering any room closes the
    overview, and another person or site takes the overview over; either retires the creation's follow-up, so a room
    that finishes later does not pull the viewer away. */
export function RoomOverview({ channel, rooms, layout, onLayoutChange, connected, phone, list, onToggleList, greeting,
  creationPolicy, creating, managedRoomId, sharesIn, onOpenRoom, onEnterRoom, onRequestPicker, onManage, onCreate, onCreated,
  onCreationInterrupted }: {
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
  onEnterRoom(id: string): void;
  onRequestPicker(roomId: string): void;
  onManage(id: string): void;
  onCreate(): void;
  onCreated(id: string, after: AfterRoomCreation): void;
  onCreationInterrupted(after: AfterRoomCreation, interruption: RoomCreationInterrupted): void;
}) {
  const { t } = useCopy();
  const ownerDocument = useSurfaceDocument();
  const { state, self, pending } = channel;
  const canCreateRoom = can(state?.channel, "create_room");
  const recentId = connected ? readLastRoom(state?.channel.id, self?.id) : undefined;
  const lastRoom = recentRoom(rooms, recentId);
  const offerCreateRoom = !lastRoom && connected && canCreateRoom && !!self;
  const firstRoom = offerCreateRoom && !rooms.some(value => value.creatorId === self.id);
  const quickShare = !!lastRoom || (canCreateRoom && !!self);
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
        if (creatingRoom.current === operation) onCreated(id, after);
      } catch (error) {
        if (creatingRoom.current !== operation) return;
        if (!(error instanceof RoomCreationInterrupted)) throw error;
        onCreationInterrupted(after, error);
      }
    });
    if (creatingRoom.current === operation) creatingRoom.current = null;
  };
  const openOnly = lastRoom && (!lastRoom.available || sharesIn(lastRoom.id));
  const quickStartLabel = openOnly ? "channel.previewPage.openRoom" : "host.start";
  const prepareShare = () => {
    if (!lastRoom) return createDefaultRoom("share");
    quickStart.clearError();
    onEnterRoom(lastRoom.id);
    if (!openOnly) onRequestPicker(lastRoom.id);
  };
  const createPending = pending.has("create-room");
  // The two layouts mount separate forms. Keep a submitted code in its original
  // form so that its reply can open the room or ask for the password after a layout change.
  const [joinEntry, setJoinEntry] = useState<{ layout: RoomLayout }>();
  const [joinExiting, setJoinExiting] = useState<{ layout: RoomLayout }>();
  const joinSession = useRef(0);
  const joinPanel = useRef<HTMLDivElement>(null);
  const joining = pending.has("enter-room-code");
  // Another layout closes the form unless a submitted code still waits for its reply.
  const [shownLayout, setShownLayout] = useState(layout);
  if (shownLayout !== layout) {
    setShownLayout(layout);
    if (!joining) {
      setJoinEntry(undefined);
      setJoinExiting(undefined);
    }
  }
  const joinOpen = joinEntry !== undefined;
  if (joinExiting && joinExiting.layout !== layout) setJoinExiting(undefined);
  const activeJoin = joinEntry ?? joinExiting;
  const joinClosing = !joinOpen && joinExiting !== undefined;
  const openJoin = () => {
    if (!state) return;
    joinSession.current += 1;
    setJoinExiting(undefined);
    setJoinEntry({ layout });
  };
  // The form stands in the place of the entry's actions, so closing it brings Join a room back to take the focus.
  const closeJoin = () => {
    flushSync(() => {
      setJoinExiting(joinEntry);
      setJoinEntry(undefined);
    });
    ownerDocument?.getElementById("c3-join-room")?.focus();
  };
  useLayoutEffect(() => {
    const panel = joinPanel.current;
    if (!joinClosing || !panel) return;
    let current = true;
    const finish = () => { if (current) setJoinExiting(undefined); };
    const exits = panel.getAnimations?.() ?? [];
    if (!exits.length) finish();
    else void Promise.allSettled(exits.map(animation => animation.finished)).then(finish);
    return () => { current = false; };
  }, [joinClosing]);
  useLayer(joinOpen && !joining && !list.coversRoom, closeJoin);
  const joinRoom = <Btn id="c3-join-room" icon="door" size="compact" title="channel.previewPage.joinRoom"
    cap="channel.previewPage.joinRoom" onClick={openJoin} />;
  // The form takes the place of the last room and the actions until Back returns them. A phone's focus waits on Back
  // so that no keyboard opens before the field is tapped.
  const joinForm = activeJoin && <div ref={joinPanel} key={joinSession.current}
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
        {(joinEntry?.layout ?? layout) === "minimal" ? <div className="c3-living-tv">
          <StageTv hasEntry label={t(quickShare ? quickStartLabel : "channel.previewPage.joinRoom")}><div className="c3-quick-start c3-entry-swap">
            <div className="c3-entry-panel c3-quick-start-body" data-entry-hidden={joinOpen ? "" : undefined}
              inert={joinOpen || undefined} aria-hidden={joinOpen || undefined}>
              {lastRoom && <div className="c3-quick-start-last-room">
                <small>{t("channel.previewPage.lastRoom")}</small>
                <p>{lastRoom.name}</p>
              </div>}
              {!lastRoom && quickShare && <p className="c3-tv-greeting">{greeting}</p>}
              <div className="c3-quick-start-action">
                {quickShare && <Btn icon={openOnly ? "couch" : "cast"} size="compact" tone="primary" title={quickStartLabel} cap={quickStartLabel}
                  disabled={!connected || createPending} busy={createPending} onClick={() => { void prepareShare(); }} />}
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
              {lastRoom && <div className="c3-overview-rooms">
                <small>{t("channel.previewPage.lastRoom")}</small>
                <ChannelRoomListItem key={lastRoom.id} overview channel={channel} room={lastRoom} selected={false}
                  settingsOpen={managedRoomId === lastRoom.id} unopened={channel.roomOpenFailures.has(lastRoom.id)}
                  onOpenRoom={onOpenRoom} onManage={() => onManage(lastRoom.id)} />
              </div>}
              <div className="c3-living-couch-actions">
                {firstRoom ? <Btn icon="plus" size="compact" tone="primary" title="channel.previewPage.createYourFirstRoom" cap="channel.previewPage.createYourFirstRoom"
                  disabled={createPending} busy={createPending}
                  onClick={() => { void createDefaultRoom("invite"); }} />
                : offerCreateRoom && <Btn icon="plus" size="compact" tone="primary" title="channel.previewPage.createRoom" cap="channel.previewPage.createRoom"
                  hasPopup="dialog" expanded={creating} disabled={createPending} busy={createPending}
                  onClick={onCreate} />}
                {joinRoom}
              </div>
              <ChannelSettingsError error={quickStart.error} />
            </div>
            {joinForm}
          </div>
        </div>}
      </div>
      {connected && <ChannelLayoutChoice value={layout} onChange={onLayoutChange} />}
    </div>
  </section>;
}
