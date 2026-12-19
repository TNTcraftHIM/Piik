import { memberName } from "../channel/member-name";
import { useRoomOrder } from "../channel/room-order";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { HeaderControls, LedStrip } from "../components/living/Header";
import { DiagnosticScope } from "../components/living/ReportProblem";
import { StageTv } from "../components/living/Stage";
import { SidebarToggle } from "../components/living/SidebarHeading";
import { WrappingSegmentedControl } from "../components/living/WrappingSegmentedControl";
import { Btn, Notice } from "../components/living/primitives";
import { useRotatingText } from "../ui/use-text-rotation";
import { playful, useCopy, type WelcomeEntry } from "../ui/copy";
import { useChannel } from "../channel/use-channel";
import { channelErrorPresentation } from "../ui/error-presentation";
import { selectedRoom } from "../channel/navigation";
import { navigateTabs } from "../ui/tab-navigation";
import { useRoomPane } from "../channel/use-room-pane";
import { openLayers } from "../ui/layer-history";
import { isDismissKey } from "../ui/shortcut-key";
import { useSurfaceDocument } from "../ui/panel-window";
import { composeDocumentTitle, usePageTitle } from "../ui/document-title";
import { ChannelAudio } from "../channel/components/ChannelMedia";
import { useTheaterMode } from "../components/living/use-theater-mode";
import { ChannelSettingsDialog } from "../channel/components/ChannelSettingsDialog";
import { can, type ChannelUser } from "../channel/protocol";
import { WatchEmbedPreview } from "../channel/components/WatchEmbedPreview";
import { focusAfterShareAction } from "../channel/components/ChannelShareControl";
import { useWatchSourceDialog, WatchSourceDialog } from "../channel/components/WatchSourceDialog";
import { ChannelPeople } from "../channel/components/ChannelPeople";
import { ChannelPersonalSettings, type PersonalSettingsEntry } from "../channel/components/ChannelPersonalSettings";
import { useChannelVoiceShortcuts } from "../channel/use-voice-shortcuts";
import { ChannelRoomCreateDialog, ChannelRoomSettingsDialog } from "../channel/components/ChannelRoomControls";
import { ChannelUnlistedRoomEntry } from "../channel/components/ChannelRoomEntry";
import { ChannelSiteSettings } from "../channel/components/ChannelSiteSettings";
import { useLongWait } from "../ui/long-wait";
import { ChannelSiteEntry, SiteConnectionHelp } from "../channel/components/ChannelSiteEntry";
import { isRoomToolPinned, isSpeakerOverlay } from "../channel/components/voice-overlay";
import { ChannelRoomTool, type RoomToolSurface } from "../channel/components/ChannelRoomTool";
import { ChannelConnections } from "../channel/components/ChannelConnections";
import { connectionPresentation, roomHasUnread, roomName, shareTitles } from "../channel/presentation";
import { AppConnectionButton, canSuggestApp } from "../components/living/AppConnectionButton";
import { channelAppDiscovery } from "../channel/app-link";
import { useClientNavigationTarget } from "../channel/client-navigation";
import { DEFAULT_ROOM_LAYOUT, readRoomPreferences, saveRoomPreferences, type RoomLayout } from "../lib/room-preferences";
import { useWorkspaceLayout } from "./room-workspace/use-workspace-layout";
import { useRoomSources, type SourceFocus } from "./room-workspace/use-room-sources";
import { RoomSidebar } from "./room-workspace/RoomSidebar";
import { RoomOverview, type AfterRoomCreation } from "./room-workspace/RoomOverview";
import { useStatusDismissals } from "./room-workspace/RoomStatusNotices";
import { RoomHeading } from "./room-workspace/RoomHeading";
import { WorkspaceNotices } from "./room-workspace/WorkspaceNotices";
import { useRoomManagement } from "./room-workspace/use-room-management";
import { RoomStage } from "./room-workspace/RoomStage";
import { RoomShareDock } from "./room-workspace/RoomShareDock";
import { canSendIn, RoomConversation, RoomCouch, RoomVoiceDock } from "./room-workspace/RoomPresence";
import { MemberCardActions, type PersonActions } from "../channel/components/MemberCard";
import { useRoomVoice } from "./room-workspace/use-room-voice";
import { PersonalDock } from "./room-workspace/PersonalDock";
import { OtherActivities } from "./room-workspace/OtherActivities";
import { useSourceActions } from "./room-workspace/use-source-actions";
import { sourceActionKey, type ChannelController } from "../channel/types";
import "../channel/bootstrap";
import "./channel-living.css";

/** Page state lasts for one of three lifetimes. The person in this channel: what they chose survives a reconnection.
    One session of theirs: an operation's result ends when the session is replaced. One room within that session. */
function lifetimeKeys({ state, self, sessionId }: ChannelController) {
  const site = state?.channel.id, person = self?.id;
  return {
    identity: JSON.stringify([site, person]),
    session: JSON.stringify([site, person, sessionId]),
    room: (roomId: string) => JSON.stringify([site, person, sessionId, roomId]),
  };
}

export function ChannelPage() {
  const [selected, setSelected] = useState(selectedRoom);
  // Capture incoming hashes before the session's admission listener can consume them.
  const { targetURL, retireInvitation } = useClientNavigationTarget(selected);
  const [layout, setLayout] = useState(() => readRoomPreferences("roomLayout"));
  const changeLayout = useCallback((value: RoomLayout) => {
    setLayout(value); saveRoomPreferences({ roomLayout: value });
  }, []);
  useEffect(() => {
    const restore = () => setSelected(selectedRoom());
    window.addEventListener("hashchange", restore);
    return () => window.removeEventListener("hashchange", restore);
  }, []);
  const channel = useChannel(undefined, retireInvitation);
  const sharing = channel.browserScreenActive || !!channel.state?.watchActivities.some(w => w.sessionId === channel.sessionId);
  useEffect(() => {
    if (window.piikNativeWindow === "integrated") window.ipc?.postMessage(JSON.stringify({ kind: "sharing", active: sharing }));
  }, [sharing]);
  return <ChannelRoomPage channel={channel} selected={selected} onSelect={setSelected} restoreRoom={setSelected} incomingURL={targetURL} layout={layout ?? DEFAULT_ROOM_LAYOUT} onLayoutChange={changeLayout}
    appControl={<AppConnectionButton key={lifetimeKeys(channel).session} discovery={channelAppDiscovery} available={channel.connection === 'connected'} connected={channel.appConnected} controlConnected={channel.appControlConnected} connectedPort={channel.appPort}
      targetURL={targetURL}
      onConnected={(health, signal) => channel.activateApp(health, signal)} />} />;
}

type RoomPageProps = {
  channel: ChannelController; selected: string; onSelect(id: string): void; appControl: ReactNode;
  restoreRoom?: (id: string) => void;
  incomingURL?: string;
  layout: RoomLayout;
  onLayoutChange(value: RoomLayout): void;
  previewOptions?: ReactNode;
};

/** Keep the room's source memory above the workspace: it updates while rendering, and the workspace renders once per snapshot. */
export function ChannelRoomPage(props: RoomPageProps) {
  const sources = useRoomSources(props.channel, props.selected, props.layout);
  return <RoomWorkspace {...props} sources={sources} />;
}

function RoomWorkspace({ channel, selected, onSelect, restoreRoom, incomingURL, appControl, layout, onLayoutChange, previewOptions,
  sources }: RoomPageProps & { sources: ReturnType<typeof useRoomSources> }) {
  const { t, lang } = useCopy();
  const lifetime = lifetimeKeys(channel);
  const { screens, activeScreens, watches, activeWatches, stageWatches, activeSources, visibleScreens, activeFocus, focusedScreen,
    setSourceView } = sources;
  const [lastAppPort, setLastAppPort] = useState(channel.appPort);
  if (channel.appPort !== undefined && channel.appPort !== lastAppPort) setLastAppPort(channel.appPort);
  const diagnosticAppPort = channel.diagnosticAppPort ?? lastAppPort;
  const diagnosticScope = useMemo(() => ({
    appPort: diagnosticAppPort, appConnected: channel.appConnected, appControlConnected: channel.appControlConnected,
    channelConnection: channel.connection, channelError: channel.error, iceServers: channel.state?.iceServers,
  }), [diagnosticAppPort, channel.appConnected, channel.appControlConnected, channel.connection, channel.error, channel.state?.iceServers]);
  const [pickerRoom, setPickerRoom] = useState<string | null>(null);
  const [invitationRoom, setInvitationRoom] = useState<string | null>(null);
  if (invitationRoom !== null && invitationRoom !== selected) setInvitationRoom(null);
  const stageShareButton = useRef<HTMLButtonElement>(null);
  const [appWatchId, setAppWatchId] = useState<string | null>(null);
  const roomPane = useRoomPane(restoreRoom);
  const { pane: mobilePane, navigate: setMobilePane } = roomPane;
  // Every way into a room comes through here. A requested share picker belongs to its room: selecting another room drops it.
  const selectRoom = useCallback((id: string, { focus = null }: { focus?: SourceFocus } = {}) => {
    onSelect(id); setSourceView(focus); setMobilePane("room", id);
    void channel.reopenRoom(id).catch(() => {});
  }, [onSelect, setSourceView, setMobilePane, channel.reopenRoom]);
  const showSource = (sourceRoom: string, focusedId: string | null) =>
    selectRoom(sourceRoom, { focus: { roomId: sourceRoom, focusedId } });
  const { watchSource, setWatchSource, openWatchSource } = useWatchSourceDialog(channel.cancelScreenSelection, selectRoom);
  const watchRoomId = watchSource?.roomId;
  const watchTarget = watchSource?.target;
  const watchCommitting = !!watchRoomId && !!watchTarget && channel.sourceSelectionCommitting(watchRoomId, watchTarget);
  useEffect(() => { if (pickerRoom && pickerRoom !== selected) setPickerRoom(null); }, [selected, pickerRoom]);
  useLayoutEffect(() => { setWatchSource(null); }, [lifetime.identity]);
  useEffect(() => {
    if (watchRoomId && watchTarget && watchRoomId !== selected && !watchCommitting) {
      void channel.cancelScreenSelection(watchRoomId, watchTarget).catch(() => {});
      setWatchSource(null);
    }
  }, [selected, watchRoomId, watchTarget, watchCommitting, channel.cancelScreenSelection]);
  const { state, self, sessionId, connection, pending, streams } = channel;
  const titles = shareTitles(state, t);
  const ownerDocument = useSurfaceDocument();
  const minimal = layout === "minimal";
  const [toolTriggerHome, setToolTriggerHome] = useState<HTMLDivElement | null>(null);
  const [returnHome, setReturnHome] = useState<HTMLDivElement | null>(null);
  const [companionTools, setCompanionTools] = useState<HTMLDivElement | null>(null);
  const [toolSurface, setToolSurface] = useState<RoomToolSurface>({ open: false, document: null });
  const [personalSettings, setPersonalSettings] = useState<PersonalSettingsEntry | null>(null);
  // What a person's card asked for: their mention in the room it was asked in, or this viewer's profile editor.
  const [mentionRequest, setMentionRequest] = useState<{ roomId: string; user: Pick<ChannelUser, "id" | "name"> } | null>(null);
  const [profileRequested, setProfileRequested] = useState(false);
  const closePersonalSettings = useCallback(() => setPersonalSettings(null), []);
  const openPersonalSettings = (entry: PersonalSettingsEntry) => {
    if (entry.trigger.ownerDocument !== ownerDocument) {
      const view = ownerDocument?.defaultView;
      if (view?.piikNativeWindow === "integrated" && view.ipc) view.ipc.postMessage(JSON.stringify({ kind: "present" }));
      else view?.focus();
    }
    setPersonalSettings(entry);
  };
  const voiceShortcuts = useChannelVoiceShortcuts(channel, toolSurface.open ? toolSurface.document ?? undefined : undefined);
  // The room tool rebuilds its panel for each session, so the surface that panel reported ends with the session.
  useLayoutEffect(() => { setToolSurface({ open: false, document: null }); }, [lifetime.session]);
  const couchSlot = useRef<HTMLDivElement>(null), voiceSlot = useRef<HTMLDivElement>(null);
  const entrySlot = useRef<HTMLDivElement>(null), chatSlot = useRef<HTMLDivElement>(null), sideChatSlot = useRef<HTMLDivElement>(null);
  const { rooms, move: moveRoom } = useRoomOrder(state?.channel.rooms ?? [], state?.channel.id, self?.id);
  // What the site lets this viewer remove and shows no row for; availability is not a fact these have.
  const removableRooms = state?.channel.removableRooms ?? [];
  const room = rooms.find(value => value.id === selected);
  const siteName = state?.channel.name;
  usePageTitle(composeDocumentTitle(room?.name ?? siteName));
  const roomId = room?.id ?? "";
  if (mentionRequest && mentionRequest.roomId !== roomId) setMentionRequest(null);
  // One welcome line for the channel: the overview and an empty stage that offers a start both show it.
  const greeting = useRotatingText<WelcomeEntry>(
    playful(lang).welcome,
    `${lang}:${state?.channel.id ?? ""}`,
    { rotate: false },
  )?.text ?? t("channel.previewPage.startWithARoom");
  const voice = useRoomVoice(channel, roomId, lifetime.room(roomId));
  const { roomName: voiceRoomName, intent: hasVoiceIntent } = voice;
  const overview = !room;
  const unlistedRoom = Boolean(state && selected && !room);
  const management = useRoomManagement(channel, { session: lifetime.session, rooms, removableRooms, room, selected, selectRoom });
  const { managedRoom, newRoom } = management;
  const connected = connection === "connected";
  const offerApp = connected && !channel.appConnected && !channel.appControlConnected && canSuggestApp();
  const openCreatedRoom = (id: string, after: AfterRoomCreation) => {
    selectRoom(id);
    if (after === "share") setPickerRoom(id);
    else setInvitationRoom(id);
  };
  const theaterMode = useTheaterMode();
  const theaterVisible = theaterMode[0] && visibleScreens.some(source => source.id === focusedScreen);
  function openRoomChat(id: string) {
    const hasStage = activeSources.some(source => source.roomId === id);
    const returning = id === roomId && !roomToolOpen && hasStage;
    selectRoom(id, { focus: returning ? minimal ? activeFocus : { roomId, chat: true } : null });
    theaterMode[1](false);
    setCompanion(returning || (minimal && hasStage) ? "auto" : "chat");
  }
  const shareTargets = channel.shareTargets(roomId);
  const preparations = shareTargets.flatMap(target => {
    if (target.kind !== "add") return [];
    const phase = channel.browserCapturePreparation(roomId, target);
    return phase ? [{ key: sourceActionKey(roomId, target), phase,
      onCancel: (button?: HTMLButtonElement) => {
        const restoreFocus = focusAfterShareAction(button, () => button?.ownerDocument.querySelector<HTMLButtonElement>("#c3-start-sharing"));
        void channel.cancelScreenSelection(roomId, target).catch(() => {}).finally(restoreFocus);
      } }] : [];
  });
  const pictureCount = visibleScreens.length + preparations.length + sources.obsWaits.length;
  const hasPictures = pictureCount > 0;
  const roomToolOpen = toolSurface.open && !isSpeakerOverlay(toolSurface.mode);
  const voiceInTool = toolSurface.open && !isRoomToolPinned(toolSurface.mode);
  const workspace = useWorkspaceLayout({ layout, onLayoutChange, identity: lifetime.identity, roomId, overview, loaded: !!state,
    readable: can(room, "read"), pictureCount, roomToolOpen, theaterVisible, sessionId, pane: roomPane });
  const {
    form: { phone, bar },
    roomList: { open: roomListOpen, coversRoom: roomListCoversRoom, scrim: roomListScrim, expanded: roomListExpanded,
      compact: roomListCompact },
    companion: { displayed: visibleCompanion, shown: companionShown, tabs: panelTabs, drawer, mainChatOpen, chatInPanel, connectionsAvailable,
      connectionsOpen, coversRoom: panelCoversRoom, conversationHidden, panel: chatPanel },
    actions: { toggleRoomList, switchLayout, openPanel, closePanel, togglePanel, setCompanion },
  } = workspace;
  const setConversationPopout = channel.setConversationPopout;
  useLayoutEffect(() => {
    const popout = roomToolOpen && !conversationHidden && toolSurface.document !== document ? toolSurface.document : null;
    setConversationPopout(roomId, popout);
    return () => setConversationPopout(roomId, null);
  }, [roomId, conversationHidden, roomToolOpen, toolSurface.document, setConversationPopout]);
  const conversationSlot = !connectionsAvailable ? entrySlot : mainChatOpen ? chatSlot : sideChatSlot;
  const nameOfRoom = (id: string) => roomName(id, state, channel.recoveringRooms);
  const nameOfUser = (id: string) => memberName(id, state?.users.find(value => value.id === id)?.name);
  useEffect(() => {
    if (!state) return;
    channel.browse(roomId);
  }, [state?.channel.id, roomId, can(room, "read"), room?.available]);
  const actions = useSourceActions(channel, sources, { session: lifetime.session, connected, titles, nameOfRoom });
  const { shareStart, stopped } = actions;
  const reconnectingInRoom = !!state && connection === "reconnecting";
  const slowReconnect = useLongWait(useMemo(() => reconnectingInRoom ? performance.now() : undefined, [reconnectingInRoom]));
  const connectionState = connection === "connected" ? null : connectionPresentation(connection);
  const connectionNotice = state && connectionState && <Notice bar tone={connectionState.tone} icon="signal">
    <div className="lr-notice-message">
      {slowReconnect ? <><strong>{t(connectionState.label)}</strong><p>{t("common.waitingLong")}</p></> : t(connectionState.label)}
      {slowReconnect && <SiteConnectionHelp checkSite />}
    </div>
  </Notice>;
  const statusDismissals = useStatusDismissals(channel.hostingRestoreFailure);

  const panelLabel = t("channel.previewPage.roomPanel");
  const unreadChat = chatInPanel && conversationHidden && room && roomHasUnread(room, channel.readByRoom[room.id]);
  const listUnread = !roomListExpanded && rooms.some(value => value.id !== roomId && roomHasUnread(value, channel.readByRoom[value.id]));
  const roomListToggle = <SidebarToggle id="c3-rooms-trigger" size={phone ? "compact" : "dense"}
    className={listUnread ? "c3-room-list-unread" : undefined}
    title={{ text: listUnread ? `${t("channel.previewPage.roomList")} (${t("room.item.unread")})` : t("channel.previewPage.roomList") }} controls="c3-room-list"
    expanded={roomListExpanded} onClick={toggleRoomList} />;
  const emptyStage = minimal && !!room && can(room, "read") && room.available && !hasPictures
    && !screens.some(source => source.roomId === roomId) && !watches.some(source => source.roomId === roomId);
  const stageOffersStart = emptyStage && can(room, "manage");
  const railDock = !bar && roomListCompact;
  const shareActions = room && can(room, "read") && <RoomShareDock channel={channel} sources={sources} actions={actions} roomId={roomId}
    available={room.available} titles={titles} connected={connected} phone={phone} density={railDock ? "rail" : bar ? "bar" : "rows"}
    startOnStage={stageOffersStart && !panelCoversRoom} pickerRequested={pickerRoom === roomId} pickerSource={stageShareButton}
    onPickerRequestHandled={() => { stageShareButton.current = null; setPickerRoom(null); }} onWatchSource={openWatchSource} />;
  const personal = <PersonalDock channel={channel} identityKey={lifetime.identity}
    triggerStyle={!bar && roomListCompact ? "pawn" : "name"} minimal={minimal}
    askName={Boolean(state?.channel.askUnnamedMemberName) && !unlistedRoom && (!room || can(room, "read")) && !pending.has(`enter:${selected}`)}
    identityOnly={phone && overview && !hasVoiceIntent} voice={voice} voiceInTool={voiceInTool} voiceSlot={voiceSlot}
    onPersonalSettings={openPersonalSettings}
    profileRequested={profileRequested} onProfileRequestHandled={() => setProfileRequested(false)}>
    {phone && can(room, "read") && <div ref={setToolTriggerHome} className="c3-standing-room-tools" data-tooltip-controls />}
    {shareActions && <div className="c3-dock-end">{shareActions}</div>}
  </PersonalDock>;
  if (!state) {
    return <DiagnosticScope.Provider value={diagnosticScope}><div className="lr-app c3-app">
      {ownerDocument?.defaultView?.piikNativeWindow === "integrated" && <div className="lr-top" aria-hidden="true" />}
      <ChannelSiteEntry channel={channel} restoring={pending.has("domain-backup") || pending.has("room-backup")}
        failure={channelErrorPresentation(channel.error, t)} fromRoom={!!selected} />
    </div></DiagnosticScope.Provider>;
  }
  const roomNotices = <WorkspaceNotices channel={channel} rooms={rooms} room={room} connected={connected} connection={connectionNotice}
    dismissals={statusDismissals} stopped={stopped} management={management} />;
  // A person's card leads where the page shows each thing: a room's chat, the selected room's composer, which the chat
  // is opened to when it is out of view, and the profile editor in this viewer's dock.
  const personActions: PersonActions = {
    openRoom: openRoomChat,
    mention: canSendIn(room, connected) ? user => {
      if (conversationHidden) openRoomChat(roomId);
      setMentionRequest({ roomId, user });
    } : undefined,
    editProfile: connected && self ? () => setProfileRequested(true) : undefined,
  };
  return <DiagnosticScope.Provider value={diagnosticScope}><MemberCardActions.Provider value={personActions}>
  <div className="lr-app c3-app c3-living-app-frame">
    {personalSettings && <ChannelPersonalSettings channel={channel} layout={layout} onLayout={switchLayout}
      shortcuts={voiceShortcuts} entry={personalSettings} onClose={closePersonalSettings} />}
    {stageWatches.map(activity => {
      const media = channel.watchEmbedPreparation(activity.id);
      if (!media) return null;
      const cancel = () => channel.cancelWatchPage(activity.id);
      return <ChannelSettingsDialog key={activity.id} compact title={t("watch.forward.direct")} onClose={cancel}>
        <WatchEmbedPreview media={media} busy={false} onCancel={cancel} />
      </ChannelSettingsDialog>;
    })}
    {watchSource && <WatchSourceDialog key={sourceActionKey(watchSource.roomId, watchSource.target)}
      channel={channel} roomId={watchSource.roomId} target={watchSource.target} operationOwner={watchSource}
      onOtherSources={watchSource.onOtherSources}
      onAddInterrupted={error => {
        const key = sourceActionKey(watchSource.roomId, watchSource.target);
        if (watchSource.target.kind !== "add" || key !== sourceActionKey(watchSource.roomId, error.target)) return;
        void shareStart.run(key, () => Promise.reject(error), t("watch.start"));
        setWatchSource(current => current === watchSource ? null : current);
      }}
      onClose={() => {
        setWatchSource(current => current === watchSource ? null : current);
        watchSource.restoreFocus?.();
      }} />}
    {watches.filter(activity => activity.id === appWatchId).map(activity => <WatchSourceDialog key={activity.id} channel={channel}
      roomId={activity.roomId} target={activity.id} initialURL={activity.source.url} onClose={() => setAppWatchId(null)} />)}
    {managedRoom && <ChannelRoomSettingsDialog key={managedRoom.id} channel={channel} room={managedRoom} initialSection={management.managedSettings?.section}
      onClosedOutcome={management.reportClosedOutcome} onOpenRoom={managedRoom.id === roomId ? undefined : () => openRoomChat(managedRoom.id)}
      removalError={managedRoom.id === management.removal.roomId ? management.removal.error : null} removing={management.removal.pending}
      onDelete={deleteData => management.removeRoom(managedRoom, deleteData)} onLeave={() => management.removeRoom(managedRoom, "leave")}
      onClose={management.closeRoomSettings} />}
    {newRoom !== null && <ChannelRoomCreateDialog channel={channel} creationPolicy={management.creationPolicy} onClosedOutcome={management.reportClosedOutcome}
      initialInterruption={newRoom.interruption}
      onCreated={id => openCreatedRoom(id, newRoom.after)} onClose={management.closeCreation} />}
    <main className="c3-shell lr-workspace-shell" data-app-shell data-layout="living" {...workspace.shell}>
      <header className="c3-site-bar" data-tooltip-controls>
        <div className="lr-sidebar-identity c3-site-identity lr-embedded-actions">
          <ChannelSiteSettings ref={management.siteHome} compact={phone} brief={roomListCompact} channel={channel} onClosedOutcome={management.reportClosedOutcome}
            layout={layout} onLayoutChange={switchLayout} onOverview={() => selectRoom("")}
            confirmLeave={hasVoiceIntent || activeScreens.length > 0 || activeWatches.length > 0
              || rooms.some(room => room.delivery?.hostSessionId === sessionId)} />
          {/* The room's edge, or the entry page before any room, states the connection; only the phone's open room list covers both. */}
          {connectionState && phone && roomListOpen && <LedStrip state={connectionState.tone} label={t(connectionState.label)} comic={connectionState.comic} />}
        </div>
        <RoomHeading channel={channel} room={room} unlisted={unlistedRoom} incomingURL={incomingURL} form={workspace.form}
          list={workspace.roomList} listToggle={roomListToggle} toolHome={setToolTriggerHome}
          invitationRequested={invitationRoom === roomId && newRoom === null && mobilePane === "room"}
          onInvitationOpened={() => setInvitationRoom(null)} onManageAccess={management.manage} />
        <div className="lr-top c3-global-tools" inert={roomListScrim || undefined}>
          {!overview && !(phone && roomListOpen) && <SidebarToggle id="c3-companion-trigger" size="compact"
            className={unreadChat ? "c3-room-list-unread" : undefined} controls="c3-companion"
            title={{ text: unreadChat ? panelLabel + " (" + t("room.item.unread") + ")" : panelLabel }}
            expanded={companionShown} onClick={togglePanel} />}
          <HeaderControls appControl={appControl} previewControls={previewOptions} />
        </div>
      </header>
      {roomListScrim && <div className="c3-room-list-scrim" aria-hidden="true" onClick={toggleRoomList} />}
      <div className="c3-room-sidebar">
      <RoomSidebar channel={channel} rooms={rooms} moveRoom={moveRoom} removableRooms={removableRooms} roomId={roomId} identity={lifetime.identity}
        toggle={roomListToggle} form={workspace.form} list={workspace.roomList} managedRoomId={management.managedSettings?.id}
        creating={newRoom !== null} canCreateRoom={management.canCreateRoom} connected={connected} signedIn={!!self}
        removal={management.removal} onOpenRoom={openRoomChat} onManage={management.manage} onCloseSettings={management.closeRoomSettings}
        onCreate={() => management.requestCreation("invite")} onRemove={management.removeRoom} />
      {personal}
      </div>
      <section className="c3-main" aria-label={room?.name ?? t("channel.previewPage.room")} inert={roomListCoversRoom || panelCoversRoom || undefined}>
        <div className="c3-main-body">
        {!panelCoversRoom && roomNotices}
        <OtherActivities channel={channel} sources={sources} actions={actions} roomId={roomId} titles={titles} nameOfRoom={nameOfRoom}
          onShowSource={showSource} />
          {unlistedRoom
            ? <ChannelUnlistedRoomEntry key={selected} channel={channel} roomId={selected} onBack={() => selectRoom("")} />
            : overview && <RoomOverview key={lifetime.identity} channel={channel} rooms={rooms} layout={layout} onLayoutChange={switchLayout}
              connected={connected} phone={phone} list={workspace.roomList} onToggleList={toggleRoomList} greeting={greeting}
              creationPolicy={management.creationPolicy} creating={newRoom !== null} managedRoomId={management.managedSettings?.id}
              sharesIn={sources.sharesIn} onOpenRoom={openRoomChat} onEnterRoom={selectRoom} onRequestPicker={setPickerRoom}
              onManage={management.manage} onCreate={() => management.requestCreation("invite")} onCreated={openCreatedRoom}
              onCreationInterrupted={management.requestCreation} />}
        <div className={`c3-workspace${hasPictures ? " has-screens" : ""}`} hidden={overview}>
          {emptyStage && <div className="c3-living-tv">
            <StageTv hasEntry label={t("channel.previewPage.shareAScreen")}><div className="c3-quick-start">
              {stageOffersStart && <p className="c3-tv-greeting">{greeting}</p>}
              {stageOffersStart ? <Btn icon="cast" tone="primary" title="host.start" cap="host.start"
                disabled={!connected} onClick={event => { stageShareButton.current = event?.currentTarget ?? null; setPickerRoom(roomId); }} />
                : <p>{t("channel.previewPage.waitingForShare")}</p>}
            </div></StageTv>
          </div>}
          <RoomStage channel={channel} sources={sources} actions={actions} roomId={roomId} rooms={rooms} titles={titles} nameOfRoom={nameOfRoom}
            nameOfUser={nameOfUser} connected={connected} offerApp={offerApp} published={sources.publishedCount > 0} preparations={preparations}
            companion={visibleCompanion} theaterMode={theaterMode}
            onOpenConnections={connectionsAvailable ? () => { theaterMode[1](false); openPanel("connections"); } : undefined}
            onPlaybackSettings={trigger => openPersonalSettings({ section: "playback", trigger })} onShowSource={showSource}
            onWatchSource={openWatchSource} onManageRelay={id => management.manage(id, "relay")} onAppWatch={setAppWatchId} />
          {roomToolOpen && room && <div ref={setReturnHome} className="c3-room-return" />}
          <div ref={entrySlot} className="c3-room-slot" />
        </div>
        </div>
        {voice.playing.map(publication => <ChannelAudio key={publication.sessionId} publicationId={publication.id} stream={streams.get(publication.id)!}
          onRendering={voice.reportRendering} onPlaybackObservation={channel.voicePlaybackObservation}
          volume={channel.listeningVolume * (channel.voicePlaybackByUser.get(publication.userId)?.volume ?? 1)} voiceContext={voice.context}
          muted={(voice.mine.find(value => value.roomId === publication.roomId)?.deafened ?? true) || (channel.voicePlaybackByUser.get(publication.userId)?.muted ?? false)}
          label={`${nameOfUser(publication.userId)} — ${nameOfRoom(publication.roomId)}`} />)}
      </section>
      <div ref={chatPanel} className="c3-chat-panel" hidden={!mainChatOpen} inert={panelCoversRoom || roomListCoversRoom || undefined}>
        <div ref={chatSlot} className="c3-room-slot" />
      </div>
      <aside id="c3-companion" className="c3-companion" aria-label={panelLabel} hidden={!companionShown}
        inert={!companionShown || theaterVisible || roomListCoversRoom || undefined}
        onKeyDown={event => {
          if (!drawer && isDismissKey(event.nativeEvent) && !openLayers(event.currentTarget.ownerDocument).next().value) {
            event.preventDefault(); closePanel();
          }
        }}>
        <div className="c3-companion-head">
          <WrappingSegmentedControl className="c3-companion-tabs" role="tablist" aria-label={panelLabel} onKeyDown={navigateTabs}>
            {panelTabs.map(tab => <button key={tab} type="button" id={`c3-${tab}-tab`} role="tab"
              aria-selected={visibleCompanion === tab} tabIndex={visibleCompanion === tab ? 0 : -1}
              aria-controls={tab === "people" ? "c3-people" : `c3-${tab}-panel`}
              className={visibleCompanion === tab ? "is-selected" : undefined}
              onClick={() => { if (tab !== visibleCompanion) openPanel(tab); }}>
              {tab === "chat" ? <span className={unreadChat ? "c3-room-list-unread" : undefined}>{t("conversation.chat")}
                {unreadChat && <span className="visually-hidden"> {t("room.item.unread")}</span>}</span>
                : tab === "people" ? <>{t("channel.people.users")}<small>{state?.channel.userCount}</small></> : t("connection.short")}
            </button>)}
          </WrappingSegmentedControl>
          {/* The open page's own tools. */}
          <div ref={setCompanionTools} className="c3-companion-tools" />
        </div>
        {panelCoversRoom && roomNotices}
        <div id="c3-chat-panel" role="tabpanel" aria-labelledby="c3-chat-tab" className="c3-chat-panel" hidden={visibleCompanion !== "chat"}>
          <div ref={sideChatSlot} className="c3-room-slot" />
        </div>
        <ChannelPeople channel={channel} roomId={roomId} active={visibleCompanion === "people"}
          inert={roomListCoversRoom} tools={companionTools} />
        {connectionsAvailable && <div id="c3-connections-panel" className="c3-connections-panel" role="tabpanel"
          aria-labelledby="c3-connections-tab" hidden={!connectionsOpen} tabIndex={0}>
          <ChannelConnections channel={channel} roomId={roomId} active={connectionsOpen && !theaterVisible && !roomListCoversRoom} />
        </div>}
      </aside>
      {/* The companion's place, where a settings sheet opened in the room docks. */}
      <div className="c3-sheet-slot" data-sheet-slot aria-hidden="true" />
      <div className="c3-room-presence" data-empty={!can(room, "read") || undefined} inert={roomListCoversRoom || panelCoversRoom || undefined}>
        <ChannelRoomTool key={lifetime.identity} sessionId={sessionId} title={room?.name ?? t("channel.previewPage.room")} voiceRoomName={voiceRoomName}
          returnHome={returnHome} triggerHome={toolTriggerHome} allowInlineTrigger={!phone} surface={toolSurface} onSurfaceChange={setToolSurface}
          home={{ couch: couchSlot, conversation: conversationSlot, voice: voiceSlot }}
          couch={can(room, "read") && <RoomCouch channel={channel} roomId={roomId} compact={phone && visibleScreens.length >= 2} floating={roomToolOpen} />}
          conversation={<RoomConversation channel={channel} room={room} roomKey={lifetime.room(roomId)} connected={connected} floating={roomToolOpen}
            hidden={conversationHidden} mentionRequest={mentionRequest?.user} onMentionRequestHandled={() => setMentionRequest(null)} />}
          voice={(!overview || hasVoiceIntent) && <RoomVoiceDock channel={channel} voice={voice} room={room} connected={connected}
            density={voiceInTool || bar ? "bar" : roomListCompact ? "rail" : "rows"} showRoomName={!bar} shortcuts={voiceShortcuts}
            onSettings={trigger => openPersonalSettings({ section: "audio", microphone: true, trigger })} onBrowse={openRoomChat} />} />
        <div ref={couchSlot} className="c3-room-slot" />
      </div>
    </main>
  </div></MemberCardActions.Provider></DiagnosticScope.Provider>;
}
