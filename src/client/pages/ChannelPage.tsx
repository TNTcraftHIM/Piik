import { memberName } from "../channel/member-name";
import { useRoomOrder } from "../channel/room-order";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type KeyboardEvent, type ReactNode } from "react";
import { HeaderControls } from "../components/living/Header";
import { DiagnosticScope } from "../components/living/ReportProblem";
import { StageTv } from "../components/living/Stage";
import { Comic } from "../components/living/Comic";
import { SidebarToggle } from "../components/living/SidebarHeading";
import { WrappingSegmentedControl } from "../components/living/WrappingSegmentedControl";
import { Notice } from "../components/living/primitives";
import { useRotatingText } from "../ui/use-text-rotation";
import { playful, useCopy, type WelcomeEntry } from "../ui/copy";
import { useChannel } from "../channel/use-channel";
import { channelErrorPresentation } from "../ui/error-presentation";
import { selectedRoom } from "../channel/navigation";
import { navigateTabs } from "../ui/tab-navigation";
import { useRoomHistory } from "../channel/use-room-history";
import { openLayers } from "../ui/layer-history";
import { isDismissKey } from "../ui/shortcut-key";
import { useSurfaceDocument } from "../ui/panel-window";
import { composeDocumentTitle, usePageTitle } from "../ui/document-title";
import { voiceOutput } from "../channel/use-voice-playback";
import { ChannelAudio } from "../channel/components/ChannelMedia";
import { useTheaterMode } from "../components/living/use-theater-mode";
import { ChannelCallControls } from "../channel/components/ChannelVoiceRooms";
import { ChannelSettingsDialog, ChannelSettingsError } from "../channel/components/ChannelSettingsDialog";
import { can, readableRoom, roomOffline, type ChannelUser } from "../channel/protocol";
import { WatchEmbedPreview } from "../channel/components/WatchEmbedPreview";
import { ChannelVoicePeople } from "../channel/components/ChannelVoicePeople";
import { OriginalPageDialog } from "../channel/components/OriginalPageDialog";
import { dismissWatchSource, useWatchSourceDialog } from "../channel/components/use-watch-source-dialog";
import "../channel/components/channel-share-control.css";
import { ChannelPeople } from "../channel/components/ChannelPeople";
import type { PersonalSettingsEntry } from "../channel/components/ChannelPersonalSettings";
import { restoreSettingsFocus } from "../channel/components/settings-focus";
import "../channel/components/channel-feedback-sounds.css";
import "../channel/components/channel-voice-settings.css";
import "../channel/components/channel-personal-settings.css";
import { useChannelVoiceShortcuts } from "../channel/use-voice-shortcuts";
import "../channel/components/channel-room-controls.css";
import { ChannelUnlistedRoomEntry } from "../channel/components/ChannelRoomEntry";
import { ChannelSiteSettings } from "../channel/components/ChannelSiteSettings";
import { BRIEF_LOSS_MS, useLongWait } from "../ui/long-wait";
import { ChannelSiteEntry, ReconnectButton, SiteConnectionHelp } from "../channel/components/ChannelSiteEntry";
import { isSpeakerOverlay } from "../channel/components/voice-overlay";
import { RoomComposersProvider } from "../channel/components/ChannelConversation";
import { ChannelRoomTool, type RoomToolSurface } from "../channel/components/ChannelRoomTool";
import { ChatTabLabel } from "../channel/components/ChatTabLabel";
import { FloatingPanel, type PanelWindowControl } from "../components/living/FloatingPanel";
import { connectionPresentation, roomHasUnread, roomName, shareTitles } from "../channel/presentation";
import { AppConnectionButton } from "../components/living/AppConnectionButton";
import { channelAppDiscovery } from "../channel/app-link";
import { useClientNavigationTarget } from "../channel/client-navigation";
import { useConnectApp } from "../channel/use-connect-app";
import { DEFAULT_ROOM_LAYOUT, readRoomPreferences, saveRoomPreferences, type RoomLayout } from "../lib/room-preferences";
import { useWorkspaceClickGuard, useWorkspaceLayout } from "./room-workspace/use-workspace-layout";
import { useSourceFocus } from "./room-workspace/use-source-focus";
import { useRoomSources, type SourceFocus } from "./room-workspace/use-room-sources";
import { RoomSidebar } from "./room-workspace/RoomSidebar";
import { RoomOverview, StageShareButton, type AfterRoomCreation } from "./room-workspace/RoomOverview";
import { useStatusDismissals } from "./room-workspace/RoomStatusNotices";
import { RoomHeading } from "./room-workspace/RoomHeading";
import { WorkspaceNotices } from "./room-workspace/WorkspaceNotices";
import { useRoomManagement } from "./room-workspace/use-room-management";
import { RoomStage } from "./room-workspace/RoomStage";
import { RoomShareDock } from "./room-workspace/RoomShareDock";
import { MovingContent } from "./room-workspace/MovingContent";
import { canSendIn, RoomConversation, RoomCouch, RoomVoiceDock, RoomVoiceJoin } from "./room-workspace/RoomPresence";
import { MemberCardActions, type PersonActions } from "../channel/components/MemberCard";
import { useRoomVoice } from "./room-workspace/use-room-voice";
import { useTurnedTheater } from "./room-workspace/use-turned-theater";
import { PersonalDock } from "./room-workspace/PersonalDock";
import { OtherActivities } from "./room-workspace/OtherActivities";
import { useSourceActions } from "./room-workspace/use-source-actions";
import { useRemoteDecisions } from "./room-workspace/use-remote-decisions";
import { sourceActionKey, type ChannelController } from "../channel/types";
import { late, lateModule, loadLateSurfaces } from "../ui/late";
import { LateStatus } from "../components/living/LateStatus";
import { LoadingStatus } from "../components/living/WaitingStatus";
import { loadRoomHosting } from "../channel/hosting";
import "../channel/bootstrap";
import "./channel-living.css";

// Their stylesheets stay in the page's own, in the order it had them, so arriving late changes no rule's precedence.
const ChannelPersonalSettings = late(() => import("../channel/components/ChannelPersonalSettings").then(module => module.ChannelPersonalSettings),
  function PersonalWait({ entry, onClose, failed }) {
    const owner = useSurfaceDocument();
    return <LateStatus title="personal.settings" sheet failed={failed} onClose={left => {
      onClose();
      if (!left) restoreSettingsFocus(owner, entry.trigger);
    }} />;
  });
const roomTools = lateModule(() => import("../channel/components/ChannelRoomControls"));
const ChannelRoomCreateDialog = roomTools.view(module => module.ChannelRoomCreateDialog,
  ({ failed, onClose }) => <LateStatus title="room.action.create" failed={failed} onClose={onClose} />);
const ChannelRoomSettingsDialog = roomTools.view(module => module.ChannelRoomSettingsDialog,
  ({ failed, onClose }) => <LateStatus title="room.settings.title" sheet failed={failed} onClose={onClose} />);
const WatchSourceDialog = late(() => import("../channel/components/WatchSourceDialog").then(module => module.WatchSourceDialog),
  props => <LateStatus title={props.target.kind === "add" ? "watch.start" : "watch.switchVideo"} failed={props.failed}
    closeDisabled={props.channel.sourceSelectionCommitting(props.roomId, props.target)} onClose={() => dismissWatchSource(props)} />);
const ChannelConnections = late(() => import("../channel/components/ChannelConnections").then(module => module.ChannelConnections),
  ({ failed }) => failed ? <ChannelSettingsError error="deferred_module_load_failed" /> : <LoadingStatus label="connection.loading" />);

export function prepareChannelTools(signal?: AbortSignal) {
  return loadLateSurfaces([ChannelPersonalSettings, roomTools, WatchSourceDialog, ChannelConnections], signal);
}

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
};

/** Keep the room's source memory above the workspace: it updates while rendering, and the workspace renders once per snapshot. */
export function ChannelRoomPage(props: RoomPageProps) {
  const sources = useRoomSources(props.channel, props.selected, props.layout);
  return <RoomWorkspace {...props} sources={sources} />;
}

function RoomWorkspace({ channel, selected, onSelect, restoreRoom, incomingURL, appControl, layout, onLayoutChange,
  sources }: RoomPageProps & { sources: ReturnType<typeof useRoomSources> }) {
  const { t, lang } = useCopy();
  const lifetime = lifetimeKeys(channel);
  const { screens, activeScreens, watches, activeWatches, stageWatches, activeSources, visibleScreens, activeFocus, theaterId,
    setSourceView, setTheater } = sources;
  const { diagnosticApp } = channel;
  const diagnosticScope = useMemo(() => ({
    diagnosticApp, appConnected: channel.appConnected, appControlConnected: channel.appControlConnected,
    channelConnection: channel.connection, channelError: channel.error, iceServers: channel.state?.iceServers,
  }), [diagnosticApp, channel.appConnected, channel.appControlConnected, channel.connection, channel.error, channel.state?.iceServers]);
  // The invitation or share picker asked for in a room opens once the room shows. Selecting another room drops the request.
  const [openRequest, setOpenRequest] = useState<{ roomId: string; open: AfterRoomCreation } | null>(null);
  if (openRequest && openRequest.roomId !== selected) setOpenRequest(null);
  const stageShareButton = useRef<HTMLButtonElement>(null);
  const [appWatchId, setAppWatchId] = useState<string | null>(null);
  const selectInHistory = useRoomHistory(restoreRoom);
  // Every way into a room comes through here.
  const selectRoom = useCallback((id: string, { focus = null }: { focus?: SourceFocus } = {}) => {
    onSelect(id); setSourceView(focus); selectInHistory(id);
    void channel.reopenRoom(id).catch(() => {});
  }, [onSelect, setSourceView, selectInHistory, channel.reopenRoom]);
  const showSource = (sourceRoom: string, focusedId: string | null) =>
    selectRoom(sourceRoom, { focus: { roomId: sourceRoom, focusedId } });
  const { watchSource, setWatchSource, openWatchSource, keepAddress } = useWatchSourceDialog(channel.cancelScreenSelection, selectRoom);
  const watchRoomId = watchSource?.roomId;
  const watchTarget = watchSource?.target;
  const watchCommitting = !!watchRoomId && !!watchTarget && channel.sourceSelectionCommitting(watchRoomId, watchTarget);
  useLayoutEffect(() => { setWatchSource(null); }, [lifetime.identity]);
  useEffect(() => {
    if (watchRoomId && watchTarget && watchRoomId !== selected && !watchCommitting) {
      void channel.cancelScreenSelection(watchRoomId, watchTarget).catch(() => {});
      setWatchSource(null);
    }
  }, [selected, watchRoomId, watchTarget, watchCommitting, channel.cancelScreenSelection]);
  const { state, self, sessionId, connection, pending, streams } = channel;
  // What this page keeps for a room that went away keeps its title too.
  const keptScreens = channel.recoveringShares?.filter(share => !screens.some(screen => screen.id === share.id)) ?? [];
  const titles = shareTitles({ publications: [...screens, ...keptScreens], watchActivities: watches, users: state?.users ?? [] }, t);
  const ownerDocument = useSurfaceDocument();
  const minimal = layout === "minimal";
  const [toolTriggerHome, setToolTriggerHome] = useState<HTMLDivElement | null>(null);
  const [offersHome, setOffersHome] = useState<HTMLDivElement | null>(null);
  const [companionBarSlot, setCompanionBarSlot] = useState<HTMLDivElement | null>(null);
  const [toolSurface, setToolSurface] = useState<RoomToolSurface>({ open: false, document: null });
  // The window's voice controls keep the keyboard there, as the page's own do on the page.
  const [windowVoice, setWindowVoice] = useState<HTMLElement | null>(null);
  useSourceFocus(windowVoice);
  const [personalSettings, setPersonalSettings] = useState<PersonalSettingsEntry | null>(null);
  // What a person's card asked for: their mention in the room it was asked in, or this viewer's profile editor.
  const [mentionRequest, setMentionRequest] = useState<{ roomId: string; user: Pick<ChannelUser, "id" | "name">; floating: boolean } | null>(null);
  const [profileRequested, setProfileRequested] = useState(false);
  const [connectionsDialog, setConnectionsDialog] = useState<{ roomId: string; selection: string; request: number } | null>(null);
  const connectionsTrigger = useRef<HTMLElement | null>(null);
  const connectionsWindow = useRef<PanelWindowControl | null>(null);
  const lastClicked = useRef<HTMLElement | null>(null);
  const guardClick = useWorkspaceClickGuard();
  const openConnections = (targetRoomId: string, selection: string, trigger?: HTMLElement | null) => {
    connectionsTrigger.current = trigger === undefined ? lastClicked.current : trigger;
    // An explicit trigger overrides any selection made in the panel, including a repeat click.
    setConnectionsDialog(previous => ({ roomId: targetRoomId, selection, request: (previous?.request ?? 0) + 1 }));
    connectionsWindow.current?.focus?.();
  };
  const closePersonalSettings = useCallback(() => setPersonalSettings(null), []);
  const openPersonalSettings = (entry: PersonalSettingsEntry) => {
    if (entry.trigger.ownerDocument !== ownerDocument) {
      const view = ownerDocument?.defaultView;
      if (view?.piikNativeWindow === "integrated" && view.ipc) view.ipc.postMessage(JSON.stringify({ kind: "present" }));
      else view?.focus();
    }
    setPersonalSettings(entry);
  };
  const roomDocument = toolSurface.open ? toolSurface.document ?? undefined : undefined;
  const voiceShortcuts = useChannelVoiceShortcuts(channel, roomDocument);
  // The room tool rebuilds its panel for each session, so the surface that panel reported ends with the session.
  useLayoutEffect(() => { setToolSurface({ open: false, document: null }); }, [lifetime.session]);
  const entrySlot = useRef<HTMLDivElement>(null), chatSlot = useRef<HTMLDivElement>(null), sideChatSlot = useRef<HTMLDivElement>(null);
  const { rooms, move: moveRoom } = useRoomOrder(state?.channel.rooms ?? [], state?.channel.id, self?.id);
  // What the site lets this viewer remove and shows no row for; availability is not a fact these have.
  const removableRooms = state?.channel.removableRooms ?? [];
  const room = rooms.find(value => value.id === selected);
  const siteName = state?.channel.name;
  const unlistedRoom = Boolean(state && selected && !room);
  usePageTitle(composeDocumentTitle(room?.name ?? siteName,
    rooms.some(value => roomHasUnread(value, channel.readByRoom[value.id]))));
  const roomId = room?.id ?? "";
  if (mentionRequest && mentionRequest.roomId !== roomId) setMentionRequest(null);
  // One welcome line for the channel: the overview and an empty stage that offers a start both show it.
  const greeting = useRotatingText<WelcomeEntry>(
    playful(lang).welcome,
    `${lang}:${state?.channel.id ?? ""}`,
    { rotate: false },
  )?.text ?? t("channel.previewPage.startWithARoom");
  const voice = useRoomVoice(channel, roomId, lifetime.session, roomDocument);
  const { roomName: voiceRoomName, roomId: voiceRoomId, intent: hasVoiceIntent } = voice;
  // What ends with this page, so every way back to the launcher asks first.
  const confirmLeave = hasVoiceIntent || activeScreens.length > 0 || activeWatches.length > 0
    || rooms.some(room => room.delivery?.hostSessionId === sessionId);
  const overview = !room;
  const management = useRoomManagement(channel, { session: lifetime.session, rooms, removableRooms, room, selected, selectRoom });
  const { managedRoom, newRoom } = management;
  const connected = connection === "connected";
  // A failed Join or a page that has already left needs no background downloads.
  useEffect(() => {
    if (!connected) return;
    const page = new AbortController();
    void loadRoomHosting().then(module => {
      if (!page.signal.aborted) return module.initializeRuntime();
    }).then(() => prepareChannelTools(page.signal), () => { /* The session reports runtime failures. */ });
    return () => page.abort();
  }, [connected]);
  const connectApp = useConnectApp(channel);
  const enterRoom = (id: string, open?: AfterRoomCreation) => {
    selectRoom(id);
    if (open) setOpenRequest({ roomId: id, open });
  };
  useTheaterMode(theaterId !== null, () => setTheater(null));
  useTurnedTheater(sources.turnedPictureId, setTheater);
  const theaterVisible = visibleScreens.some(source => source.id === theaterId);
  /** Shows a room. Full opens it at its chat. Minimal leaves the panel as the person left it, except on a phone, where it
      would cover the room. */
  function openRoom(id: string) {
    const hasStage = activeSources.some(source => source.roomId === id);
    const returning = id === roomId && hasStage;
    selectRoom(id, { focus: returning ? minimal ? activeFocus : { roomId, chat: true } : null });
    setTheater(null);
    if (phone) setCompanion("auto");
    else if (!minimal) {
      setCompanion(returning ? "auto" : "chat");
      write();
    }
  }
  const shareTargets = channel.shareTargets(roomId);
  const preparations = shareTargets.flatMap(target => {
    if (target.kind !== "add") return [];
    const phase = channel.browserCapturePreparation(roomId, target);
    return phase ? [{ id: sourceActionKey(roomId, target), phase,
      onCancel: () => void channel.cancelScreenSelection(roomId, target).catch(() => {}) }] : [];
  });
  const pictureCount = visibleScreens.length + preparations.length + sources.obsWaits.length;
  const hasPictures = pictureCount > 0;
  const roomToolOpen = toolSurface.open && !isSpeakerOverlay(toolSurface.mode);
  const unread = !!room && roomHasUnread(room, channel.readByRoom[room.id]);
  const workspace = useWorkspaceLayout({ layout, onLayoutChange, identity: lifetime.identity, roomId, overview, loaded: !!state, joining: unlistedRoom,
    readable: can(room, "read"), unread, pictureCount,
    theaterVisible, sessionId });
  const {
    form: { phone, bar },
    roomList: { coversRoom: roomListCoversRoom, scrim: roomListScrim, expanded: roomListExpanded,
      compact: roomListCompact },
    companion: { displayed: visibleCompanion, page: panelPage, shown: companionShown, expanded: companionExpanded, tabs: panelTabs, mainChatOpen, chatInPanel, connectionsAvailable,
      coversRoom: panelCoversRoom, conversationHidden, panel: chatPanel },
    actions: { toggleRoomList, switchLayout, openPanel, closePanel, togglePanel, setCompanion, write },
  } = workspace;
  const dialogRoom = connectionsDialog ? rooms.find(value => value.id === connectionsDialog.roomId) : undefined;
  const connectionsDialogReadable = Boolean(dialogRoom && can(dialogRoom, "read"));
  if (connectionsDialog && !connectionsDialogReadable) setConnectionsDialog(null);
  const voiceConnectionRoom = readableRoom(rooms, voiceRoomId);
  const setConversationPopout = channel.setConversationPopout;
  useLayoutEffect(() => {
    const popout = roomToolOpen && toolSurface.document !== document ? toolSurface.document : null;
    setConversationPopout(roomId, popout);
    return () => setConversationPopout(roomId, null);
  }, [roomId, roomToolOpen, toolSurface.document, setConversationPopout]);
  const conversationSlot = !connectionsAvailable ? entrySlot : mainChatOpen ? chatSlot : sideChatSlot;
  const nameOfRoom = (id: string) => roomName(id, state);
  const nameOfUser = (id: string) => memberName(id, state?.users.find(value => value.id === id)?.name);
  useLayoutEffect(() => {
    if (!state) return;
    channel.browse(roomId);
  }, [state?.channel.id, roomId, can(room, "read"), room?.available]);
  const actions = useSourceActions(channel, sources, { session: lifetime.session, connected, titles, nameOfRoom });
  const remoteDecisions = useRemoteDecisions(channel);
  const { shareActions, stopped } = actions;
  const reconnectingInRoom = !!state && connection === "reconnecting";
  const lostAt = useMemo(() => reconnectingInRoom ? performance.now() : undefined, [reconnectingInRoom]);
  const lastingLoss = useLongWait(lostAt, BRIEF_LOSS_MS), slowReconnect = useLongWait(lostAt);
  const connectionState = connection === "connected" || reconnectingInRoom && !lastingLoss ? null : connectionPresentation(connection);
  const connectionNotice = state && connectionState && <Notice bar tone={connectionState.tone} icon="bars"
    action={slowReconnect ? <ReconnectButton channel={channel} /> : undefined}>
    <div className="lr-notice-message">
      {slowReconnect ? <><strong>{t(connectionState.label)}</strong><p>{t("common.waitingLong")}</p></> : t(connectionState.label)}
      {slowReconnect && <SiteConnectionHelp checkSite />}
    </div>
  </Notice>;
  const statusDismissals = useStatusDismissals(channel.hostingRestoreFailure);

  const panelLabel = t(overview ? "channel.people.users" : "channel.previewPage.roomPanel");
  const unreadChat = chatInPanel && conversationHidden && unread;
  const listUnread = !roomListExpanded && rooms.some(value => value.id !== roomId && roomHasUnread(value, channel.readByRoom[value.id]));
  const listAction = t(roomListExpanded ? "channel.previewPage.closeRoomList" : "channel.previewPage.openRoomList");
  const panelAction = !companionExpanded
    ? t(workspace.companion.restorePanel === "chat" ? "channel.previewPage.openChat" : "channel.previewPage.openPeople")
    : t(visibleCompanion === "chat" ? "channel.previewPage.closeChat" : "channel.previewPage.closePeople");
  const roomListToggle = <SidebarToggle id="c3-rooms-trigger" side="left" size="compact"
    className={listUnread ? "c3-room-list-unread" : undefined}
    title={{ text: listUnread ? `${listAction} (${t("room.item.unread")})` : listAction }} controls="c3-room-list"
    expanded={roomListExpanded} onClick={toggleRoomList} />;
  const panelToggle = <SidebarToggle id="c3-companion-trigger" side="right" size="compact"
    className={unreadChat ? "c3-room-list-unread" : undefined} controls="c3-companion"
    title={{ text: unreadChat ? `${panelAction} (${t("room.item.unread")})` : panelAction }}
    expanded={companionExpanded} onClick={togglePanel} />;
  const call = voice.mine.find(value => value.roomId === voice.roomId);
  const emptyStage = minimal && !!room && can(room, "read") && !hasPictures
    && !activeSources.some(source => source.roomId === roomId);
  // Minimal's television stays while friends share and shows what there is to watch.
  const televisionOffers = emptyStage && !roomOffline(room) && [...screens, ...watches].some(source => source.roomId === roomId);
  const stageOffersStart = emptyStage && !roomOffline(room) && !televisionOffers && can(room, "manage");
  const railDock = !bar && roomListCompact;
  const shareDock = room && can(room, "read") && <RoomShareDock channel={channel} sources={sources} actions={actions} roomId={roomId}
    available={room.available} titles={titles} connected={connected} phone={phone} density={railDock ? "rail" : bar ? "bar" : "rows"}
    startOnStage={stageOffersStart && !panelCoversRoom} pickerRequested={openRequest?.open === "share"} pickerSource={stageShareButton}
    onPickerRequestHandled={() => { stageShareButton.current = null; setOpenRequest(null); }} onWatchSource={openWatchSource}
    onFocusShare={id => showSource(roomId, id)} />;
  const toolInHeading = shareDock ? !phone : toolSurface.open;
  const voiceControls = (density: ComponentProps<typeof RoomVoiceDock>["density"], joinApart = false) => (!overview || hasVoiceIntent) &&
    <RoomVoiceDock key={sessionId} channel={channel} voice={voice} room={room} connected={connected} density={density} joinApart={joinApart} shortcuts={voiceShortcuts}
      onOpenConnections={id => {
        const target = rooms.find(value => value.id === id);
        if (target && can(target, "read")) openConnections(target.id, "voice");
      }}
      onSettings={trigger => openPersonalSettings({ section: "audio", microphone: true, trigger })} onBrowse={openRoom} />;
  // In a desktop's bar a call stands on one side of the middle and what starts in the open room on the other, also when that
  // side is empty. Beside another room's call, joining this room's voice is such a start.
  const middle = bar && !phone, joinApart = middle && voice.elsewhere;
  const personal = <PersonalDock channel={channel} identityKey={lifetime.identity}
    rail={railDock} bar={middle}
    askName={Boolean(state?.channel.askUnnamedMemberName) && !unlistedRoom && (!room || can(room, "read")) && !pending.has(`enter:${selected}`)} roomName={room?.name}
    identityOnly={phone && overview && !hasVoiceIntent} voiceDock={voiceControls(bar ? "bar" : roomListCompact ? "rail" : "rows", joinApart)}
    onPersonalSettings={openPersonalSettings}
    profileRequested={profileRequested} onProfileRequestHandled={() => setProfileRequested(false)}>
    {(shareDock || middle) && <div className="c3-dock-end">
      {phone && <div ref={setToolTriggerHome} className="c3-standing-room-tools" data-tooltip-controls />}
      {shareDock}
      {joinApart && <RoomVoiceJoin key={sessionId} channel={channel} voice={voice} room={room} connected={connected} />}
    </div>}
  </PersonalDock>;
  const [companionSlotFits, setCompanionSlotFits] = useState(() => ownerDocument?.documentElement?.dataset?.piikNativeWindow !== "integrated");
  const companionHeadInBar = !theaterVisible && workspace.companion.canDockHead && panelPage !== "none" && companionSlotFits;
  useLayoutEffect(() => {
    const view = companionBarSlot?.ownerDocument.defaultView;
    if (phone || !companionShown || !view || !companionBarSlot) return;
    const tabs = companionBarSlot.ownerDocument.querySelector(".c3-companion-tabs");
    if (!tabs) return;
    const measure = () => setCompanionSlotFits(companionBarSlot.getBoundingClientRect().width >= tabs.getBoundingClientRect().width);
    measure();
    const observer = new view.ResizeObserver(measure);
    for (const element of [companionBarSlot, tabs]) observer.observe(element);
    return () => observer.disconnect();
  }, [companionBarSlot, companionHeadInBar, phone, companionShown]);
  // Restoring a room's backup can sign this page in as its creator. The dialog that asked stays through that, to say how it went.
  const creation = newRoom !== null && <ChannelRoomCreateDialog key="create-room" channel={channel} creationPolicy={management.creationPolicy}
    onClosedOutcome={management.reportClosedOutcome} initialInterruption={newRoom.interruption}
    onCreated={id => enterRoom(id, newRoom.after)} onClose={management.closeCreation} />;
  // A person's card leads where the page shows each thing: a room, the selected room's composer, which the chat
  // is opened to when it is out of view, and the profile editor in this viewer's dock. Every message stands below these
  // actions, so they change only with what can be done and with the session; a press takes the page as it is then.
  const personPress = {
    openRoom,
    mention(user: Pick<ChannelUser, "id" | "name">) {
      // The room's window answers for a card opened there, and its panel where it is all of the chat that shows.
      const floating = roomToolOpen && (toolSurface.document === document ? conversationHidden : !!toolSurface.document?.hasFocus());
      if (!floating && conversationHidden) {
        openRoom(roomId);
        openPanel("chat");
      }
      setMentionRequest({ roomId, user, floating });
    },
  };
  const latestPersonPress = useRef(personPress);
  useLayoutEffect(() => { latestPersonPress.current = personPress; });
  const canMention = canSendIn(room, connected), canEditProfile = connected && !!self, report = management.reportClosedOutcome;
  const personActions = useMemo<PersonActions>(() => ({
    openRoom: id => latestPersonPress.current.openRoom(id),
    mention: canMention ? user => latestPersonPress.current.mention(user) : undefined,
    editProfile: canEditProfile ? () => setProfileRequested(true) : undefined,
    report,
  }), [canMention, canEditProfile, report]);
  if (!state) {
    return <DiagnosticScope value={diagnosticScope}>{creation}<div key="entry" className="lr-app c3-app">
      {ownerDocument?.defaultView?.piikNativeWindow === "integrated" && <div className="lr-top" aria-hidden="true" />}
      <ChannelSiteEntry channel={channel} restoring={pending.has("domain-backup") || pending.has("room-backup")}
        failure={channelErrorPresentation(channel.error, t)} fromRoom={!!selected} />
    </div></DiagnosticScope>;
  }
  const dismissCompanion = (event: KeyboardEvent<HTMLElement>) => {
    if (isDismissKey(event.nativeEvent) && !openLayers(event.currentTarget.ownerDocument).next().value) {
      event.preventDefault(); closePanel();
    }
  };
  const companionHead = panelPage !== "none" && <div ref={workspace.companion.head} className="c3-companion-head">
    <WrappingSegmentedControl className="c3-companion-tabs" role="tablist" aria-label={panelLabel} onKeyDown={navigateTabs}>
      {panelTabs.map(tab => <button key={tab} type="button" id={`c3-${tab}-tab`} role="tab"
        aria-selected={panelPage === tab} tabIndex={panelPage === tab ? 0 : -1}
        aria-controls={tab === "people" ? "c3-people" : `c3-${tab}-panel`}
        className={panelPage === tab ? "is-selected" : undefined}
        onClick={() => { if (tab !== visibleCompanion) openPanel(tab); }}>
        {tab === "chat" ? <ChatTabLabel unread={unreadChat} />
          : state.channel.userCount > 0 ? `${t("channel.people.users")} ${state.channel.userCount}` : t("channel.people.users")}
      </button>)}
    </WrappingSegmentedControl>
  </div>;
  const roomNotices = <WorkspaceNotices channel={channel} room={room} overview={overview} connected={connected}
    connection={connectionNotice} titles={titles} nameOfRoom={nameOfRoom} nameOfUser={nameOfUser}
    dismissals={statusDismissals} stopped={stopped} management={management} remoteDecisions={remoteDecisions} />;
  const couch = (compact: boolean) => can(room, "read") && <RoomCouch key={lifetime.room(roomId)} channel={channel} roomId={roomId} compact={compact} />;
  const conversation = (floating: boolean, hidden: boolean) => <RoomConversation channel={channel} room={room} roomKey={lifetime.room(roomId)}
    covered={roomListCoversRoom && (!floating || toolSurface.document === document)}
    connected={connected} floating={floating} pinned={floating && toolSurface.open && toolSurface.mode === "panel-pinned"} hidden={hidden}
    mentionRequest={mentionRequest?.floating === floating ? mentionRequest.user : undefined}
    onMentionRequestHandled={() => setMentionRequest(null)} />;
  // Keep the same controls in reading order when the phone shows the channel beside the list toggle.
  const siteIdentity = <div key="site" className="lr-sidebar-identity c3-site-identity lr-embedded-actions">
    <ChannelSiteSettings ref={management.siteHome} compact={phone} brief={workspace.roomList.brief} channel={channel} onClosedOutcome={management.reportClosedOutcome}
      layout={layout} onLayoutChange={switchLayout} onOverview={() => selectRoom("")}
      onOpenConnections={connectionsAvailable ? () => openConnections(roomId, "", management.siteHome.current) : undefined}
      confirmLeave={confirmLeave} />
  </div>;
  const roomHeading = <RoomHeading key="room" channel={channel} room={room} unlisted={unlistedRoom} incomingURL={incomingURL} form={workspace.form}
    list={workspace.roomList} listToggle={roomListToggle} toolHome={toolInHeading ? setToolTriggerHome : undefined} companionShown={companionShown}
    invitationRequested={openRequest?.open === "invite" && newRoom === null && !roomListCoversRoom && !panelCoversRoom}
    onInvitationOpened={() => setOpenRequest(null)} onManageAccess={id => management.manage(id, "access")} />;
  // On a phone the room list and the panel each cover the room, so the notices show on whichever is on top.
  const listOnTop = phone && roomListCoversRoom;
  return <DiagnosticScope value={diagnosticScope}>
  {creation}
  {/* The room has a frame of its own. A frame once matched by a `:has()` rule, as the waiting page's is, has every
      element below it looked through at each change, and a long chat has tens of thousands. */}
  <div key="room" className="lr-app c3-app c3-living-app-frame"
    onMouseDownCapture={guardClick} onMouseUpCapture={guardClick} onDoubleClickCapture={guardClick}
    onClickCapture={event => {
      if (guardClick(event)) return;
      const hit = (event.target as Element).closest<HTMLElement>("button, [role='button'], [role='menuitem']");
      if (hit) lastClicked.current = hit;
    }}>
    <MemberCardActions.Provider value={personActions}>
    {personalSettings && <ChannelPersonalSettings key={personalSettings.section ?? ""} channel={channel} layout={layout} onLayout={switchLayout}
      shortcuts={voiceShortcuts} entry={personalSettings} confirmLeave={confirmLeave} onClose={closePersonalSettings} onEditProfile={() => setProfileRequested(true)}
      onOpenVoiceConnections={voiceConnectionRoom ? () => { closePersonalSettings(); openConnections(voiceConnectionRoom.id, "voice", null); } : undefined} />}
    {stageWatches.map(activity => {
      const media = channel.watchEmbedPreparation(activity.id);
      if (!media) return null;
      const cancel = () => channel.cancelWatchPage(activity.id);
      return <ChannelSettingsDialog key={activity.id} compact title={t("watch.forward.direct")} onClose={cancel}>
        <WatchEmbedPreview media={media} onCancel={cancel} />
      </ChannelSettingsDialog>;
    })}
    {watchSource && <WatchSourceDialog key={sourceActionKey(watchSource.roomId, watchSource.target)}
      channel={channel} roomId={watchSource.roomId} target={watchSource.target} address={watchSource.address} operationOwner={watchSource}
      onConnectApp={connectApp && (address => { keepAddress(address); connectApp(); })}
      onOtherSources={watchSource.onOtherSources}
      onAddInterrupted={error => {
        const key = sourceActionKey(watchSource.roomId, watchSource.target);
        if (watchSource.target.kind !== "add" || key !== sourceActionKey(watchSource.roomId, error.target)) return;
        void shareActions.run(key, () => Promise.reject(error), t("watch.start"));
        setWatchSource(current => current === watchSource ? null : current);
      }}
      onClose={() => setWatchSource(current => current === watchSource ? null : current)} />}
    {watches.filter(activity => activity.id === appWatchId).map(activity => <OriginalPageDialog key={activity.id} channel={channel}
      activity={activity} onClose={() => setAppWatchId(null)} />)}
    {managedRoom && <ChannelRoomSettingsDialog key={`${managedRoom.id} ${management.managedSettings?.section ?? ""}`} channel={channel} room={managedRoom} initialSection={management.managedSettings?.section}
      onClosedOutcome={management.reportClosedOutcome} onOpenRoom={managedRoom.id === roomId ? undefined : () => openRoom(managedRoom.id)}
      removalError={managedRoom.id === management.removal.roomId ? management.removal.error : null} removing={management.removal.pending}
      onDelete={deleteData => management.removeRoom(managedRoom, deleteData ? "delete" : "remove")} onLeave={() => management.removeRoom(managedRoom, "leave")}
      onClose={left => {
        // The invitation leads here to change who its link lets in. Saving or closing goes back to it, going on beside the settings does not.
        if (management.managedSettings?.section === "access" && !left && can(managedRoom, "manage")) setOpenRequest({ roomId: managedRoom.id, open: "invite" });
        management.closeRoomSettings();
      }} />}
    {connectionsDialog && connectionsDialogReadable && <FloatingPanel id="c3-connections-panel"
      className="c3-connections-floating" trigger={connectionsTrigger} windowControl={connectionsWindow}
      title={dialogRoom && connectionsDialog.roomId !== roomId ? `${t("host.details")} · ${dialogRoom.name}` : t("host.details")}
      detachable autoOpen
      onOpenChange={opened => { if (!opened) setConnectionsDialog(null); }}>
      <div className="c3-connections-floating-body">
        <ChannelConnections key={connectionsDialog.request} channel={channel} roomId={connectionsDialog.roomId}
          playback={voice} pictureFailure={actions.pictureFailure} initialSelection={connectionsDialog.selection} />
      </div>
    </FloatingPanel>}
    <main className="c3-shell lr-workspace-shell" data-app-shell {...workspace.shell}>
      <header className="c3-site-bar" data-workspace-header data-tooltip-controls>
        {phone ? [roomHeading, siteIdentity] : [siteIdentity, roomHeading]}
        <div className="lr-top c3-global-tools" inert={roomListScrim || undefined}>
          <HeaderControls appControl={appControl} />
        </div>
        <div className="c3-companion-bar" inert={roomListScrim || undefined}>
          {!phone && <div ref={setCompanionBarSlot} className="c3-companion-bar-slot" hidden={panelPage === "none"}
            inert={!companionShown || roomListCoversRoom || undefined} onKeyDown={dismissCompanion}>
            {companionHeadInBar && companionHead}
          </div>}
          <div className="c3-companion-triggers" role="group" aria-label={panelLabel}>
            {!theaterVisible && panelToggle}
          </div>
        </div>
      </header>
      {roomListScrim && <div className="c3-room-list-scrim" aria-hidden="true" onClick={toggleRoomList} />}
      <div className="c3-room-sidebar" {...(!bar ? workspace.roomList.glimpse : undefined)}>
      <RoomSidebar channel={channel} rooms={rooms} moveRoom={moveRoom} removableRooms={management.removableRooms} directory={management.directory}
        roomId={roomId} identity={lifetime.identity} notices={listOnTop && roomNotices}
        form={workspace.form} list={workspace.roomList} managedRoomId={management.managedSettings?.id}
        creating={newRoom !== null} canCreateRoom={management.canCreateRoom} connected={connected} signedIn={!!self}
        removal={management.removal} onOpenRoom={id => { workspace.actions.closeRoomListPeek(); openRoom(id); }} onManage={management.manage} onCloseSettings={management.closeRoomSettings}
        onCreate={() => management.requestCreation("invite")} onRemove={management.removeRoom} />
      {personal}
      </div>
      <section className="c3-main" aria-label={room?.name ?? t("channel.previewPage.room")} inert={roomListCoversRoom || panelCoversRoom || undefined}>
        <div className="c3-main-body" data-stage-pane="" tabIndex={-1}>
        {!listOnTop && !panelCoversRoom && roomNotices}
        <OtherActivities channel={channel} dockTargets={shareDock ? shareTargets : undefined} sources={sources} actions={actions} roomId={roomId} titles={titles} nameOfRoom={nameOfRoom}
          onShowSource={showSource} />
          {unlistedRoom
            ? <ChannelUnlistedRoomEntry key={selected} channel={channel} roomId={selected} onBack={() => selectRoom("")} />
            : overview && <RoomOverview key={lifetime.identity} channel={channel} rooms={rooms} layout={layout} onLayoutChange={switchLayout}
              connected={connected} phone={phone} list={workspace.roomList} onToggleList={toggleRoomList} greeting={greeting}
              creationPolicy={management.creationPolicy} creating={newRoom !== null} managedRoomId={management.managedSettings?.id}
              sharesIn={sources.sharesIn} onOpenRoom={openRoom} onEnterRoom={enterRoom}
              onManage={management.manage} onCreate={() => management.requestCreation("invite")}
              onCreationInterrupted={management.requestCreation} />}
        <div className={`c3-workspace${hasPictures ? " has-screens" : ""}`} hidden={overview}>
          {emptyStage && <div className="c3-living-tv">
            <StageTv label={t(roomOffline(room) ? "room.item.offline" : televisionOffers ? "screen.sharedScreens" : "channel.previewPage.shareAScreen")}>{roomOffline(room) ? <div className="c3-quick-start"><Comic kind="signal-offline" theme="stage" size={220} /></div> : televisionOffers ? <div ref={panelCoversRoom ? undefined : setOffersHome} className="c3-quick-start c3-tv-offers" /> : <div className="c3-quick-start">
              {stageOffersStart && <p className="c3-tv-greeting">{greeting}</p>}
              {stageOffersStart ? <StageShareButton connected={connected} available={room.available}
                onClick={event => { stageShareButton.current = event?.currentTarget ?? null; setOpenRequest({ roomId, open: "share" }); }} />
                : <p>{t("channel.previewPage.waitingForShare")}</p>}
            </div>}</StageTv>
          </div>}
          <RoomStage channel={channel} sources={sources} actions={actions} remoteDecisions={remoteDecisions} roomId={roomId} rooms={rooms} titles={titles} nameOfRoom={nameOfRoom}
            nameOfUser={nameOfUser} connected={connected} preparations={preparations}
            companion={visibleCompanion} offersHome={televisionOffers || panelCoversRoom ? offersHome : undefined}
            theaterControls={<>
              {call && <ChannelCallControls channel={channel} activity={call} joined={voice.mine} browsingRoomId={roomId}
                renderingBySpeaker={voice.renderingBySpeaker} onSettings={trigger => openPersonalSettings({ section: "audio", microphone: true, trigger })}
                shortcuts={voiceShortcuts.hideShortcuts || voice.mine.length > 1 ? undefined : voiceShortcuts} />}
              {panelToggle}
            </>}
            onOpenConnections={connectionsAvailable ? selection => openConnections(roomId, selection) : undefined}
            onPlaybackSettings={trigger => openPersonalSettings({ section: "playback", trigger })} onShowSource={showSource}
            onWatchSource={openWatchSource} onManageRelay={id => management.manage(id, "relay")} onAppWatch={setAppWatchId} />
          <div ref={entrySlot} className="c3-room-slot" />
        </div>
        </div>
        {voice.playing.map(publication => <ChannelAudio key={publication.sessionId} publicationId={publication.id} stream={streams.get(publication.id)!}
          onRendering={voice.reportRendering} onPlaybackObservation={channel.voicePlaybackObservation}
          {...voiceOutput(channel, publication)} voiceContext={voice.context}
          label={`${nameOfUser(publication.userId)} — ${nameOfRoom(publication.roomId)}`} />)}
      </section>
      <div ref={chatPanel} className="c3-chat-panel" hidden={!mainChatOpen} inert={panelCoversRoom || roomListCoversRoom || undefined}>
        <div ref={chatSlot} className="c3-room-slot" />
      </div>
      <aside id="c3-companion" className="c3-companion" tabIndex={-1} aria-label={panelLabel} hidden={!companionShown}
        inert={!companionShown || roomListCoversRoom || undefined}
        onKeyDown={dismissCompanion}>
        {!companionHeadInBar && companionHead}
        {panelCoversRoom && <>{roomNotices}<div ref={setOffersHome} className="c3-panel-offers" /></>}
        <div id="c3-chat-panel" role="tabpanel" aria-labelledby="c3-chat-tab" className="c3-chat-panel" hidden={panelPage !== "chat"}>
          <div ref={sideChatSlot} className="c3-room-slot" />
        </div>
        <ChannelPeople channel={channel} roomId={roomId} active={panelPage === "people"}
          inert={roomListCoversRoom} />
      </aside>
      {/* The companion's place, where a settings sheet opened in the room docks. */}
      <div className="c3-sheet-slot" data-sheet-slot="column" aria-hidden="true" />
      <div className="c3-room-presence" data-empty={!can(room, "read") || undefined} inert={roomListCoversRoom || panelCoversRoom || undefined}>
        <RoomComposersProvider key={lifetime.identity} rooms={state?.channel.rooms} onSend={channel.sendMessage} onDiscardSend={channel.discardMessageRetry}>
        <ChannelRoomTool sessionId={sessionId} title={room?.name ?? t("channel.previewPage.room")} voiceRoomName={voiceRoomName} unread={unread}
          triggerHome={toolTriggerHome} allowInlineTrigger={!phone} surface={toolSurface} onSurfaceChange={setToolSurface}
          voicePeople={<ChannelVoicePeople channel={channel} directRoomId={voice.focus} editing={toolSurface.mode === "editing"} />}
          voiceControls={<div ref={setWindowVoice} className="c3-room-slot">{voiceControls("bar")}</div>}>
          {shown => <>{shown && couch(true)}{(shown || can(room, "read")) && conversation(true, !shown || !overview && !can(room, "read"))}</>}
        </ChannelRoomTool>
        <div className="c3-room-slot">{couch(phone && visibleScreens.length >= 2)}</div>
        <MovingContent home={conversationSlot}>{conversation(false, conversationHidden)}</MovingContent>
        </RoomComposersProvider>
      </div>
    </main>
  </MemberCardActions.Provider></div></DiagnosticScope>;
}
