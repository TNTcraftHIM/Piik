import { memberName } from "../channel/member-name";
import { canWatchInBrowser, originalWatchURL } from "../channel/watch-embed-source";
import { useRoomOrder } from "../channel/room-order";
import { hasPeerTransport } from "../webrtc/availability";
import { GuideLink } from "../components/GuideLink";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { HeaderControls, LedStrip, type HeaderPane } from "../components/living/Header";
import { StageTv } from "../components/living/Stage";
import { SidebarHeading, SidebarToggle, WorkspaceSidebar } from "../components/living/SidebarHeading";
import { Btn, Notice } from "../components/living/primitives";
import { participantColor } from "../components/living/participant-color";
import { Tooltip } from "../components/living/Tooltip";
import { Glyph } from "../ui/icons";
import { joinCompleteSentences, useCopy } from "../ui/copy";
import { useChannel } from "../channel/use-channel";
import { channelErrorPresentation } from "../ui/error-presentation";
import { diagnoseChannelFact } from "../ui/diagnosis";
import { roomAddress, selectedRoom } from "../channel/navigation";
import { useRoomPane } from "../channel/use-room-pane";
import { useLayer } from "../ui/layer-history";
import { useSurfaceDocument } from "../ui/panel-window";
import { composeDocumentTitle, usePageTitle } from "../ui/document-title";
import { ChannelAudio } from "../channel/components/ChannelMedia";
import { ChannelStage, type WaitingStageSource, type WatchStageSource } from "../channel/components/ChannelStage";
import { useTheaterMode } from "../components/living/use-theater-mode";
import { ChannelSettingsDialog, ChannelSettingsError } from "../channel/components/ChannelSettingsDialog";
import { ChannelRemovableRoom } from "../channel/components/ChannelRemovableRoom";
import { can, viewSourceKey, type ChannelPublication } from "../channel/protocol";
import { type ClosedFormOutcome, type ClosedFormSuccess, settingsActionFailure, useKeyedSettingsAction, useSettingsAction } from "../ui/use-settings-action";
import { WatchEmbedPreview } from "../channel/components/WatchEmbedPreview";
import { focusAfterShareAction, ChannelShareControl, ChannelShareListDisclosure, type PublicationActions, type ShareStartAction, useWatchSourceDialog, WatchSourceDialog } from "../channel/components/ChannelShareControl";
import { ChannelConversation } from "../channel/components/ChannelConversation";
import { ChannelJoinVoice } from "../channel/components/ChannelJoinVoice";
import { ChannelVoiceDock } from "../channel/components/ChannelVoiceDock";
import { ChannelPeople } from "../channel/components/ChannelPeople";
import { ChannelProfileEditor } from "../channel/components/ChannelProfileEditor";
import { ChannelPersonalSettings, type PersonalSettingsEntry } from "../channel/components/ChannelPersonalSettings";
import { useChannelVoiceShortcuts } from "../channel/use-voice-shortcuts";
import { ChannelLayoutChoice, FriendsOnCouch } from "../channel/components/ChannelLayoutChoice";
import { ChannelRoomCreateDialog, ChannelRoomSettingsDialog, defaultRoomName } from "../channel/components/ChannelRoomControls";
import { RoomCreationInterrupted, roomCreationPolicyFor, recentRoom, roomDraft, roomSettings } from "../channel/room-creation";
import { ChannelRoomEntry, ChannelUnlistedRoomEntry, RoomLinkForm } from "../channel/components/ChannelRoomEntry";
import { ChannelSiteSettings } from "../channel/components/ChannelSiteSettings";
import { ChannelRoomListItem } from "../channel/components/ChannelRoomListItem";
import { ChannelRoomInvitation } from "../channel/components/ChannelRoomInvitation";
import { useLongWait } from "../ui/long-wait";
import { ChannelSiteEntry, SiteConnectionHelp } from "../channel/components/ChannelSiteEntry";
import { ChannelCouch } from "../channel/components/ChannelCouch";
import { isRoomToolPinned, isSpeakerOverlay } from "../channel/components/voice-overlay";
import { ChannelRoomTool, type RoomToolSurface } from "../channel/components/ChannelRoomTool";
import { ChannelConnections } from "../channel/components/ChannelConnections";
import { ChannelDiagnosisHelp } from "../components/ChannelDiagnosisHelp";
import { listeningUserIds, requiredForwarding, roomHasUnread, roomPeople, roomSettingsAvailable, roomSessionViewing, viewingAppearance, screenAudience, screenDeliveryFailed, stagePeer, receivingUdpPreparation, compareShareKeys, shareTitle, shareTitleKey, shareTitles, userProfile, watchAudience } from "../channel/presentation";
import { useVoicePlayback, type VoiceRendering } from "../channel/use-voice-playback";
import { VoicePlaybackContext } from "../media/viewer-audio";
import { resolveVoiceDockControls } from "../channel/voice-dock-controls";
import { AppConnectionButton, canSuggestApp } from "../components/living/AppConnectionButton";
import { channelAppDiscovery, externalInputError, type NativeExternalInput } from "../channel/app-link";
import { useClientNavigationTarget } from "../channel/client-navigation";
import { DEFAULT_ROOM_LAYOUT, readLastRoom, readRoomPreferences, saveRoomPreferences, type RoomLayout } from "../lib/room-preferences";
import { PHONE_WIDTH, useElementWidthLayout } from "../lib/use-element-width";
import { sourceActionKey, type ChannelController, type SourceTarget } from "../channel/types";
import { peerWatchUnavailable, needsPeerWatchProbe, probeWatchHls } from "../channel/watch-media";
import "../channel/bootstrap";
import "./channel-living.css";

type Companion = "chat" | "people" | "none";
type AfterRoomCreation = "invite" | "share";

// A picture keeps 640 px, inside the stage's 16 px inset on each side, before a column beside it gives way.
const PICTURE_STAGE_MIN = 640 + 2 * 16;
// The columns as channel-living.css sizes them.
const ROOM_LIST = 232, ROOM_RAIL = 72, COMPANION = 320;

function workspaceLayout(width: number) {
  const phone = width <= PHONE_WIDTH;
  return {
    phone,
    chatInBar: phone,
    roomListFits: width >= 900,
    // The room list folds to its rail first; the companion pane closes after it.
    picturesFitWithChat: width >= ROOM_RAIL + COMPANION + PICTURE_STAGE_MIN,
    picturesFitWithRoomList: width >= ROOM_LIST + PICTURE_STAGE_MIN,
    picturesFitWithRoomListAndCompanion: width >= ROOM_LIST + COMPANION + PICTURE_STAGE_MIN,
  };
}

/** Your share's OBS input for its tile while OBS sends it no picture: nothing while OBS sends one, while no started OBS
 *  input feeds the share, or while the input waits to replace the picture the share still sends. */
function obsWaiting(input: (NativeExternalInput & { replacing: boolean; started: boolean }) | undefined): NativeExternalInput | undefined {
  return input?.started && !input.replacing && (externalInputError(input) || input.state !== "live") ? input : undefined;
}

export function ChannelPage() {
  const [selected, setSelected] = useState(selectedRoom);
  // Capture incoming hashes before the session's admission listener can consume them.
  const { targetURL, suggestedLayout, retireInvitation } = useClientNavigationTarget(selected);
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
  return <ChannelRoomPage channel={channel} selected={selected} onSelect={setSelected} restoreRoom={setSelected} incomingURL={targetURL} layout={layout ?? suggestedLayout ?? DEFAULT_ROOM_LAYOUT} onLayoutChange={changeLayout}
    appControl={<AppConnectionButton key={JSON.stringify([channel.state?.channel.id, channel.self?.id, channel.sessionId])} discovery={channelAppDiscovery} available={channel.connection === 'connected'} connected={channel.appConnected} controlConnected={channel.appControlConnected} connectedPort={channel.appPort}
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

type SourceFocus = { roomId: string; focusedId: string | null } | { roomId: string; chat: true } | null;
type WaitingSource = Omit<WaitingStageSource, "onClose" | "hidden"> & { roomId: string };

/** Track source replacements in order without rendering the workspace twice per snapshot. */
export function ChannelRoomPage(props: RoomPageProps) {
  const { t } = useCopy();
  const { channel, selected } = props;
  const { state, sessionId } = channel;
  const [sourceView, setView] = useState<{
    focus: SourceFocus;
    snapshot: ChannelController["state"]; sessionId: string | null;
    ownedPreviews: ChannelPublication[];
    waitingWatches: ChannelController["waitingWatchPages"];
    waiting: WaitingSource[];
  }>({ focus: null, snapshot: state, sessionId, ownedPreviews: [], waitingWatches: channel.waitingWatchPages, waiting: [] });
  const activeFocus = sourceView.focus && (sourceView.focus.roomId !== selected ||
    (props.layout === "minimal" && "chat" in sourceView.focus)) ? null : sourceView.focus;
  const old = sourceView.snapshot;
  const sameSession = old && state && old.channel.id === state.channel.id && sourceView.sessionId === sessionId;
  // AppControl can retire a preview before the room removes its subscribed publication.
  const ownedPreviews = state?.publications.filter(p => p.kind === "screen" && (channel.ownedScreens.has(p.id)
    || sameSession && sourceView.ownedPreviews.some(prior => prior.id === p.id && prior.roomId === p.roomId && prior.sessionId === p.sessionId))) ?? [];
  if (old !== state || sourceView.sessionId !== sessionId || sourceView.waitingWatches !== channel.waitingWatchPages
    || ownedPreviews.length !== sourceView.ownedPreviews.length) {
    // Until this viewer joins a successor, the room names the source it last joined, so the
    // replacement of a pending successor names the same predecessor as that successor did.
    const successorOf = (roomId: string, id: string) => {
      const prior = [...old?.watchActivities ?? [], ...old?.publications.filter(p => p.kind === "screen") ?? []].find(s => s.id === id)?.predecessor?.id;
      const names = (live: { id: string; roomId: string; predecessor?: { id: string } }) => live.id !== id && live.roomId === roomId
        && !!live.predecessor && (live.predecessor.id === id || live.predecessor.id === prior);
      return state?.watchActivities.find(names) ?? state?.publications.find(p => p.kind === "screen" && names(p));
    };
    const waiting = sourceView.waiting.flatMap(source => {
      if (channel.recoveringViews?.get(source.id)?.roomId === source.roomId) return [{ ...source, recovering: true }];
      return !source.recovering && sameSession && state.channel.rooms.some(room => room.id === source.roomId && can(room, "read"))
      && !state.publications.some(live => live.kind === "screen" && live.id === source.id &&
        live.roomId === source.roomId && live.userId === source.userId)
      && !(state.watchActivities.some(live => live.id === source.id && live.roomId === source.roomId) && (state.watchSubscriptions.some(sub => sub.id === source.id) || channel.waitingWatchPages?.has(source.id))) ? [source] : [];
    });
    if (old && state && old.channel.id === state.channel.id) {
      let previousTitles: ReturnType<typeof shareTitles> | undefined;
      const viewed = [...old.publications.filter(p => p.kind === "screen").filter(p => old.subscriptions.includes(p.id) && !sourceView.ownedPreviews.includes(p)),
        ...old.watchActivities.filter(w => sourceView.waitingWatches?.has(w.id) || old.watchSubscriptions.some(s => s.id === w.id))];
      for (const source of viewed) {
        const recovering = channel.recoveringViews?.get(source.id)?.roomId === source.roomId;
        if ((!sameSession && !recovering) || waiting.some(w => w.id === source.id)) continue;
        const room = state.channel.rooms.find(r => r.id === source.roomId && can(r, "read"))
          ?? (recovering ? old.channel.rooms.find(r => r.id === source.roomId) : undefined);
        if (!room || source.sessionId === sessionId || [...state.publications, ...state.watchActivities].some(live => live.id === source.id)) continue;
        const next = successorOf(room.id, source.id);
        if (next && (channel.waitingWatchPages?.has(next.id) || state.watchSubscriptions.some(sub => sub.id === next.id) || state.subscriptions.includes(next.id))) continue;
        previousTitles ??= shareTitles(old, t);
        const displayTitle = previousTitles.get(shareTitleKey("playback" in source ? "watch" : "screen", source.id))!;
        waiting.push({ kind: "waiting", recovering, id: recovering ? source.id : next?.id ?? source.id, userId: source.userId, roomId: room.id, roomName: room.name,
          name: memberName(source.userId, old.users.find(u => u.id === source.userId)?.name),
          title: displayTitle.text, displayTitle,
          avatar: userProfile(old, channel.profiles, source.userId)?.avatar ?? undefined });
      }
    }
    const successor = activeFocus && "focusedId" in activeFocus && activeFocus.focusedId && successorOf(activeFocus.roomId, activeFocus.focusedId);
    setView({ ...sourceView, focus: successor ? { roomId: successor.roomId, focusedId: successor.id } : activeFocus, snapshot: state, sessionId, ownedPreviews, waitingWatches: channel.waitingWatchPages, waiting });
  } else if (activeFocus !== sourceView.focus) {
    setView({ ...sourceView, focus: activeFocus });
  }
  const setSourceView = useCallback((focus: SourceFocus) => setView(previous => ({ ...previous, focus })), []);
  return <RoomWorkspace {...props} activeFocus={activeFocus} waiting={sourceView.waiting} setSourceView={setSourceView}
    dismissWaiting={id => setView(previous => ({ ...previous, waiting: previous.waiting.filter(source => source.id !== id) }))} />;
}

// The header's steps toward one row, in order: the end tools stop reserving the companion pane's width, the tools
// leave their captions to tooltips while the invitation keeps its short word, People and Connections move into More
// options, and the invitation keeps only its icon. The first two steps make room for the whole name, the last two for
// its first characters.
const headerSteps = [["unaligned", true], ["condensed", true], ["folded", false], ["inviteIcon", false]] as const;

function RoomWorkspace({ channel, selected, onSelect, restoreRoom, incomingURL, appControl, layout, onLayoutChange, previewOptions,
  activeFocus, waiting, setSourceView, dismissWaiting }: RoomPageProps & {
    activeFocus: SourceFocus; waiting: WaitingSource[];
    setSourceView(focus: SourceFocus): void; dismissWaiting(id: string): void;
  }) {
  const { t, lang } = useCopy();
  const [lastAppPort, setLastAppPort] = useState(channel.appPort);
  if (channel.appPort !== undefined && channel.appPort !== lastAppPort) setLastAppPort(channel.appPort);
  const diagnosticAppPort = channel.diagnosticAppPort ?? lastAppPort;
  const [pickerRoom, setPickerRoom] = useState<string | null>(null);
  const [invitationRoom, setInvitationRoom] = useState<string | null>(null);
  if (invitationRoom !== null && invitationRoom !== selected) setInvitationRoom(null);
  const stageShareButton = useRef<HTMLButtonElement>(null);
  const [appWatchId, setAppWatchId] = useState<string | null>(null);
  const creatingRoom = useRef<object | null>(null);
  const { pane: mobilePane, navigate: setMobilePane, layerOpen } = useRoomPane(restoreRoom);
  const selectRoom = useCallback((id: string, focus: SourceFocus = null) => {
    creatingRoom.current = null; setPickerRoom(null);
    onSelect(id); setSourceView(focus); setMobilePane("room", id);
    void channel.reopenRoom(id).catch(() => {});
  }, [onSelect, setSourceView, setMobilePane, channel.reopenRoom]);
  const { watchSource, setWatchSource, openWatchSource } = useWatchSourceDialog(channel.cancelScreenSelection, selectRoom);
  const watchRoomId = watchSource?.roomId;
  const watchTarget = watchSource?.target;
  const watchCommitting = !!watchRoomId && !!watchTarget && channel.sourceSelectionCommitting(watchRoomId, watchTarget);
  useEffect(() => { creatingRoom.current = null; }, [selected]);
  useEffect(() => { if (pickerRoom && pickerRoom !== selected) setPickerRoom(null); }, [selected, pickerRoom]);
  useLayoutEffect(() => { setWatchSource(null); }, [channel.state?.channel.id, channel.self?.id]);
  useEffect(() => {
    if (watchRoomId && watchTarget && watchRoomId !== selected && !watchCommitting) {
      void channel.cancelScreenSelection(watchRoomId, watchTarget).catch(() => {});
      setWatchSource(null);
    }
  }, [selected, watchRoomId, watchTarget, watchCommitting, channel.cancelScreenSelection]);
  useEffect(() => () => { creatingRoom.current = null; }, []);
  const { state, self, sessionId, connection, pending, streams } = channel;
  const titles = shareTitles(state, t);
  const screenTitleFor = (id: string) => titles.get(shareTitleKey("screen", id))?.text;
  const roomRemoval = useSettingsAction(true, JSON.stringify([state?.channel.id, sessionId]));
  const [removalRoom, setRemovalRoom] = useState<{ id: string; name: string; action: string } | null>(null);
  const roomRemovalPending = !!removalRoom && pending.has(removalRoom.action);
  const creationPolicy = state && self ? roomCreationPolicyFor(state.channel, self.id) : "owner_only";
  const canCreateRoom = can(state?.channel, "create_room");
  const ownerDocument = useSurfaceDocument();
  const [workspaceElement, workspace] = useElementWidthLayout(() => ownerDocument?.documentElement.clientWidth ?? 640, workspaceLayout);
  const { phone, chatInBar } = workspace;
  const minimal = layout === "minimal";
  const [roomListFolded, setRoomListFolded] = useState(() => readRoomPreferences("roomListFolded"));
  const [companionChoice, setCompanionChoice] = useState<Companion | { connections: string }>();
  const [toolTriggerHome, setToolTriggerHome] = useState<HTMLDivElement | null>(null);
  const [connectionsTriggerHome, setConnectionsTriggerHome] = useState<HTMLDivElement | null>(null);
  const [stageLayoutHome, setStageLayoutHome] = useState<HTMLDivElement | null>(null);
  const [roomHeadingNode, setRoomHeadingNode] = useState<HTMLDivElement | null>(null);
  const [panesFolded, setPanesFolded] = useState(false);
  const siteHome = useRef<HTMLButtonElement>(null);
  const [managedSettings, setManagedSettings] = useState<{ id: string; section?: "relay" } | null>(null);
  const managedRoomId = managedSettings?.id;
  const [newRoom, setNewRoom] = useState<{ after: AfterRoomCreation; interruption?: RoomCreationInterrupted } | null>(null);
  const [closedOutcome, setClosedOutcome] = useState<{ target: string; code: string | null; success?: ClosedFormSuccess; interruption?: RoomCreationInterrupted }>();
  const owner = useMemo(() => ({}), [state?.channel.id, channel.self?.id, sessionId]);
  const feedbackOwner = useRef<object | null>(owner);
  useLayoutEffect(() => {
    feedbackOwner.current = owner;
    setClosedOutcome(undefined);
    return () => { feedbackOwner.current = null; };
  }, [owner]);
  const reportClosedOutcome: ClosedFormOutcome = (target, error, success) => {
    const code = success ? null : settingsActionFailure(error);
    if ((code || success) && feedbackOwner.current === owner) {
      setClosedOutcome({ target, code, success, interruption: error instanceof RoomCreationInterrupted ? error : undefined });
    }
  };
  const closeRoomSettings = useCallback(() => setManagedSettings(null), []);
  const previousDrawer = useRef<typeof mobilePane>("room");
  const [returnHome, setReturnHome] = useState<HTMLDivElement | null>(null);
  const [toolSurface, setToolSurface] = useState<RoomToolSurface>({ open: false, document: null });
  const [personalSettings, setPersonalSettings] = useState<PersonalSettingsEntry | null>(null);
  const personalSettingsId = useId();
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
  useLayoutEffect(() => { setToolSurface({ open: false, document: null }); }, [state?.channel.id, sessionId]);
  const couchSlot = useRef<HTMLDivElement>(null), conversationSlot = useRef<HTMLDivElement>(null), voiceSlot = useRef<HTMLDivElement>(null);
  function closeWaiting(id: string) {
    const recovering = channel.recoveringViews?.get(id);
    if (recovering?.kind === "screen" || channel.waitingForScreen?.(id)) attemptPicture(id, () => channel.unwatch(id));
    else if (recovering?.kind === "watch" || channel.watchPlayers.has(id) || channel.waitingWatchPages?.has(id)) watchAction(id, () => channel.leaveWatch(id));
    else if (state?.publications.some(p => p.id === id && p.kind === "screen") && channel.pending.has(`watch:${id}`)) attemptPicture(id, () => channel.unwatch(id));
    dismissWaiting(id);
  }
  const previousOwnedScreens = useRef<ReadonlySet<string>>(new Set(channel.ownedScreens));
  const [voiceFocus, setVoiceFocus] = useState("");
  const voiceActivity = resolveVoiceDockControls(channel, voiceFocus).activity;
  const voiceRoomName = state?.channel.rooms.find(room => room.id === voiceActivity?.roomId)?.name ?? voiceActivity?.roomId;
  const { rooms, move: moveRoom } = useRoomOrder(state?.channel.rooms ?? [], state?.channel.id, self?.id);
  // What the site lets this viewer remove and shows no row for; availability is not a fact these have.
  const removableRooms = state?.channel.removableRooms ?? [];
  const canOrderRooms = rooms.length > 1;
  const [orderingRooms, setOrderingRooms] = useState(false);
  const [draggedRoom, setDraggedRoom] = useState<string | null>(null);
  const [orderAnnouncement, setOrderAnnouncement] = useState("");
  useEffect(() => { setOrderingRooms(false); setDraggedRoom(null); setOrderAnnouncement(""); }, [state?.channel.id, self?.id]);
  const activeDrag = draggedRoom && rooms.some(room => room.id === draggedRoom) ? draggedRoom : null;
  useEffect(() => { if (!activeDrag && draggedRoom) setDraggedRoom(null); }, [activeDrag, draggedRoom]);
  const reorderRoom = (source: string, target: string) => {
    const moved = moveRoom(source, target);
    const name = rooms.find(value => value.id === source)?.name;
    if (moved && name) setOrderAnnouncement(t("room.order.moved", { name, position: String(moved.position), total: String(moved.total) }));
  };
  const room = rooms.find(value => value.id === selected);
  const requiredKinds = requiredForwarding(room, lang, t);
  const siteName = state?.channel.name;
  usePageTitle(composeDocumentTitle(room?.name, siteName === "Piik" ? null : siteName));
  const roomId = room?.id ?? "";
  const overview = !room;
  // The chosen layout frames a room. The overview keeps Full's frame in both, so choosing there moves nothing but
  // the entry's picture and the chosen scene.
  const minimalRoom = minimal && !overview;
  const bar = phone || minimalRoom;
  // The television and couch mount separate forms. Keep a submitted code in its original
  // form so that its reply can open the room or ask for the password after a layout change.
  const [joinEntry, setJoinEntry] = useState<{ channelId: string; layout: RoomLayout }>();
  const joining = pending.has("enter-room-code");
  const switchLayout = (value: RoomLayout) => {
    if (value !== layout && overview && !joining) setJoinEntry(undefined);
    if (value !== layout && !overview && ownerDocument && "startViewTransition" in ownerDocument) ownerDocument.startViewTransition(() => flushSync(() => onLayoutChange(value)));
    else onLayoutChange(value);
  };
  const unlistedRoom = Boolean(state && selected && !room);
  const knownSelection = useRef<{ siteId: string; userId: string | undefined; roomId: string; name: string } | null>(null);
  useEffect(() => {
    if (!state || connection !== "connected") return;
    const previous = knownSelection.current;
    knownSelection.current = room ? { siteId: state.channel.id, userId: self?.id, roomId: room.id, name: room.name } : null;
    if (!room && previous?.siteId === state.channel.id && previous.roomId === selected) {
      if (removalRoom?.id === selected && roomAddress(location.hash).invite) return;
      if (previous.userId === self?.id && removalRoom?.id !== selected)
        setClosedOutcome({ target: previous.name, code: "room_unavailable" });
      selectRoom("");
    }
  }, [state?.channel.id, self?.id, connection, room?.id, room?.name, selected, selectRoom, removalRoom?.id]);
  const managedRoom = rooms.find(value => value.id === managedRoomId && roomSettingsAvailable(value));
  const managedRemovableRoom = removableRooms.find(value => value.id === managedRoomId);
  const removeRoom = (deleting: { id: string; name: string }, deleteData: boolean | "leave") => {
    const action = deleteData === "leave" ? `revoke:${deleting.id}:${self?.id}` : `delete:${deleting.id}`;
    setRemovalRoom({ id: deleting.id, name: deleting.name, action });
    return roomRemoval.run(async signal => {
      if (deleteData === "leave") {
        if (!self) throw new Error("room_unavailable");
        return channel.revokeRoomAccess(deleting.id, self.id);
      }
      const result = await channel.deleteRoom(deleting.id, deleteData, signal);
      if (deleteData && !result.dataRemoved) throw new Error("room_data_removal_unconfirmed");
    }, () => {
      if (knownSelection.current?.roomId === deleting.id && !(deleteData === "leave" && roomAddress(location.hash).invite)) {
        knownSelection.current = null;
        selectRoom("");
      }
      setRemovalRoom(null);
      setManagedSettings(current => current?.id === deleting.id ? null : current);
    });
  };
  useLayoutEffect(() => {
    if (!state || !managedRoomId || managedRoom || managedRemovableRoom) return;
    setManagedSettings(null);
    const home = siteHome.current;
    // Native dialog focus restoration cannot reach a room control that has disappeared.
    if (home && home.ownerDocument.activeElement === home.ownerDocument.body) home.focus();
  }, [state?.channel.id, managedRoomId, managedRoom?.id, managedRemovableRoom?.id]);
  const connected = connection === "connected";
  const liveMedia = hasPeerTransport();
  const [mediaNoticeDismissed, dismissMediaNotice] = useState(false);
  const offerApp = connected && !channel.appConnected && !channel.appControlConnected && canSuggestApp();
  const busy = (action: string, id?: string) => pending.has(action) || pending.has(`${action}:${id}`);
  const recentId = overview && connected ? readLastRoom(state?.channel.id, self?.id) : undefined;
  const lastRoom = recentRoom(rooms, recentId);
  const firstRoom = !lastRoom && connected && canCreateRoom && self && !rooms.some(value => value.creatorId === self.id);
  const quickShare = !!lastRoom || (canCreateRoom && !!self && !recentId);
  // A creation with the form's defaults shows its failure at its button; another site retires it.
  const quickStart = useSettingsAction(true, JSON.stringify([state?.channel.id, self?.id]));
  const openCreatedRoom = (id: string, after: AfterRoomCreation) => {
    selectRoom(id);
    if (after === "share") setPickerRoom(id);
    else setInvitationRoom(id);
  };
  const createDefaultRoom = async (after: AfterRoomCreation) => {
    if (!self || creatingRoom.current || pending.has("create-room")) return;
    const operation = creatingRoom.current = {};
    await quickStart.run(async () => {
      try {
        const draft = { ...roomDraft(), name: defaultRoomName(self, t) };
        const id = await channel.createRoom(roomSettings(draft, creationPolicy === "invite_only"),
          () => creatingRoom.current === operation);
        if (creatingRoom.current === operation) openCreatedRoom(id, after);
      } catch (error) {
        if (creatingRoom.current !== operation) return;
        if (!(error instanceof RoomCreationInterrupted)) throw error;
        setNewRoom({ after, interruption: error });
      }
    });
    if (creatingRoom.current === operation) creatingRoom.current = null;
  };
  const prepareShare = () => {
    if (!lastRoom) return createDefaultRoom("share");
    quickStart.clearError();
    selectRoom(lastRoom.id);
    if (!openOnly) setPickerRoom(lastRoom.id);
  };
  const publications = state?.publications ?? [];
  const screens = publications.filter(value => value.kind === "screen");
  const mine = screens.filter(value => channel.ownedScreens.has(value.id));
  const nativeShares = channel.nativeShares ?? [];
  const retainedShares = nativeShares.filter(share => !mine.some(screen => screen.id === share.id));
  const screenStages = new Map(screens.map(publication => {
    const stage = channel.ownedScreens.has(publication.id) ? undefined : channel.receiveStage(publication.id);
    const peer = stage?.peerId && state ? stagePeer(state, publication, stage.peerId) : undefined;
    const udpPreparation = state ? receivingUdpPreparation(state, publication, channel.nativePreparation) : undefined;
    const waitingForCapacity = stage?.step === "routing" && publication.audience.some(entry =>
      entry.sessionId === sessionId && entry.state === "preparing" && entry.waitingReason === "capacity");
    return [publication.id, stage && { ...stage, peer, udpPreparation, waitingForCapacity }] as const;
  }));
  const watched = screens.filter(value => !channel.ownedScreens.has(value.id)
    && (state?.subscriptions.includes(value.id) || screenStages.get(value.id)?.step === "requesting"));
  const activeScreens = [...mine, ...watched];
  const confirmedWatches = state?.watchActivities ?? [];
  const pendingWatches = channel.pendingOwnedWatches ?? [];
  const watches = [...confirmedWatches, ...pendingWatches.filter(activity => !confirmedWatches.some(value => value.id === activity.id))];
  const ownsWatch = (id: string) => watches.some(activity => activity.id === id && activity.sessionId === sessionId);
  const activeWatches = watches.filter(activity => ownsWatch(activity.id) || channel.waitingWatchPages?.has(activity.id) || state?.watchSubscriptions.some(value => value.id === activity.id));
  const sharesIn = (id: string) => mine.some(source => source.roomId === id) || activeWatches.some(source => source.roomId === id && ownsWatch(source.id));
  const openOnly = lastRoom && (!lastRoom.available || sharesIn(lastRoom.id));
  const quickStartLabel = openOnly ? "channel.previewPage.openRoom" : "host.start";
  const waitingSources = waiting.filter(source => !channel.waitingWatchPages?.has(source.id) && screenStages.get(source.id)?.step !== "requesting");
  const activeSources = [...activeScreens, ...activeWatches, ...waitingSources];
  // Returning to chat keeps the players mounted, just like visiting another room.
  const stageRoom = activeFocus && "chat" in activeFocus ? null : roomId;
  const visibleScreens = activeSources.filter(source => source.roomId === stageRoom);
  const otherScreens = activeSources.filter(source => source.roomId !== stageRoom);
  const focusedScreen = activeFocus && "focusedId" in activeFocus ? activeFocus.focusedId : null;
  const theaterMode = useTheaterMode();
  const theaterVisible = theaterMode[0] && visibleScreens.some(source => source.id === focusedScreen);
  function openRoomChat(id: string) {
    const hasStage = activeSources.some(source => source.roomId === id);
    const returning = id === roomId && !roomToolOpen && hasStage;
    selectRoom(id, returning ? minimal ? activeFocus : { roomId, chat: true } : null);
    theaterMode[1](false);
    setCompanionChoice(returning || (minimal && hasStage) ? undefined : "chat");
  }
  const showSource = (sourceRoom: string, focusedId: string | null) => {
    onSelect(sourceRoom); setSourceView({ roomId: sourceRoom, focusedId }); setMobilePane("room", sourceRoom);
  };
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
  // OBS before its first picture is your share on this page alone: it stands on the stage and in the dock as it will once
  // OBS sends, waiting for OBS, and the room has it from its first picture.
  const obsWaits = shareTargets.flatMap(target => {
    const input = target.kind !== "watch" && !screens.some(screen => screen.id === target.id) ? channel.externalInput(roomId, target) : undefined;
    return input?.started ? [{ target, input }] : [];
  });
  useEffect(() => {
    const owned = [...mine, ...obsWaits.map(({ target }) => ({ id: target.id, roomId })), ...watches.filter(activity => activity.sessionId === sessionId)];
    const added = owned.find(source => source.roomId === roomId && !previousOwnedScreens.current.has(source.id));
    previousOwnedScreens.current = new Set(owned.map(source => source.id));
    if (added) setSourceView({ roomId: added.roomId, focusedId: added.id });
  }, [roomId, [...mine, ...obsWaits.map(({ target }) => target)].map(source => source.id).join(","), watches.map(source => source.id).join(",")]);
  const pictures = visibleScreens.length + preparations.length + obsWaits.length;
  const hasPictures = pictures > 0;
  const chatHasToggle = hasPictures || minimal;
  const defaultCompanion = !minimal && (!hasPictures || (phone ? pictures === 1 : workspace.picturesFitWithChat)) ? "chat" : "none";
  const connectionsAvailable = !overview && can(room, "read");
  const connectionsOpen = typeof companionChoice === "object" && companionChoice.connections === roomId && !phone && connectionsAvailable;
  if (typeof companionChoice === "object" && !connectionsOpen) setCompanionChoice(undefined);
  const baseCompanion = typeof companionChoice === "object" ? connectionsOpen ? "connections" : defaultCompanion : companionChoice ?? defaultCompanion;
  const companionPane = phone && (mobilePane === "people" || mobilePane === "chat") ? mobilePane : baseCompanion;
  const roomToolOpen = toolSurface.open && !isSpeakerOverlay(toolSurface.mode);
  const voiceInTool = toolSurface.open && !isRoomToolPinned(toolSurface.mode);
  const companionShown = !overview && (!roomToolOpen || connectionsOpen) && companionPane !== "none";
  // Beside a picture the room list counts the companion's column only while the companion takes it.
  const roomListForced = phone || !workspace.roomListFits || (hasPictures
    && !(companionShown ? workspace.picturesFitWithRoomListAndCompanion : workspace.picturesFitWithRoomList));
  const minimalDesktop = minimalRoom && !phone;
  const [minimalRoomListOpen, setMinimalRoomListOpen] = useState(false);
  if (!minimalDesktop && minimalRoomListOpen) setMinimalRoomListOpen(false);
  // That fold is the layout's own. Where the list is a column, one the person opens stays one beside the picture and
  // the companion, as Minimal's pinned list does, until they fold it: neither side covers the picture or closes the other.
  // The opening belongs to the room it was made in; another room keeps its own fold.
  const roomListDocked = !phone && workspace.roomListFits && !minimalDesktop;
  const [roomListBeside, setRoomListBeside] = useState<string | null>(null);
  const roomListBesidePicture = roomListDocked && !!roomId && roomListBeside === roomId;
  const roomListRail = !phone && !roomListBesidePicture && (roomListForced || (minimalDesktop ? !minimalRoomListOpen : roomListFolded));
  const roomListOpen = minimalDesktop ? minimalRoomListOpen : roomListForced && mobilePane === "rooms";
  const roomListCoversRoom = roomListOpen && !minimalDesktop;
  const roomListScrim = roomListCoversRoom && !phone;
  const roomListExpanded = roomListBesidePicture || (roomListForced || minimalDesktop ? roomListOpen : !roomListFolded);
  // Opening a pane beside a picture keeps a list that is on screen, as opening the list keeps an open pane.
  const keepRoomListBeside = () => { if (roomListDocked && roomListExpanded && hasPictures) setRoomListBeside(roomId); };
  const minimalRail = minimalRoom && roomListRail && !roomListOpen;
  const [roomListPeek, setRoomListPeek] = useState(false);
  if (!minimalRail && roomListPeek) setRoomListPeek(false);
  const roomListCompact = roomListRail && !roomListOpen;
  const roomListHidden = minimalRail && !roomListPeek;
  const focusRoomListHeading = useCallback(() => ownerDocument?.getElementById("c3-room-list-heading")?.focus({ preventScroll: true }), [ownerDocument]);
  const roomSidebar = useRef<HTMLElement>(null);
  const roomListTrigger = useCallback(() => ownerDocument?.getElementById("c3-rooms-trigger"), [ownerDocument]);
  const joinOpen = joinEntry !== undefined;
  if (joinEntry && (joinEntry.channelId !== state?.channel.id || !overview || unlistedRoom)) setJoinEntry(undefined);
  // The form stands in the place of the entry's actions, so closing it brings Join a room back to take the focus.
  const closeJoin = () => {
    flushSync(() => setJoinEntry(undefined));
    ownerDocument?.getElementById("c3-join-room")?.focus();
  };
  const roomListShortcut = rooms.length > 0 && !roomListExpanded;
  useLayer(joinOpen && !joining && !roomListCoversRoom, closeJoin);
  const joinRoom = <Btn id="c3-join-room" icon="door" size="compact" title="channel.previewPage.joinRoom"
    cap="channel.previewPage.joinRoom" onClick={() => { if (state) setJoinEntry({ channelId: state.channel.id, layout }); }} />;
  useLayer(roomListPeek || (minimalDesktop && minimalRoomListOpen), () => {
    if (roomSidebar.current?.contains(ownerDocument?.activeElement ?? null)) roomListTrigger()?.focus();
    setRoomListPeek(false);
    setMinimalRoomListOpen(false);
  });
  const toggleRoomList = () => {
    setRoomListPeek(false);
    if (minimalDesktop) {
      setMinimalRoomListOpen(!minimalRoomListOpen);
      return;
    }
    if (roomListForced && !roomListDocked) {
      setMobilePane(roomListOpen ? "room" : "rooms");
      return;
    }
    const open = !roomListExpanded;
    // Beside a picture the fold is the layout's, not the person's preference: opening there lasts while this room is open.
    setRoomListBeside(open && roomListForced ? roomId : null);
    if (roomListForced) return;
    setRoomListFolded(!open);
    saveRoomPreferences({ roomListFolded: !open });
  };
  // The form takes the place of the last room and the actions until Back returns them. A phone's focus waits on Back
  // so that no keyboard opens before the field is tapped.
  const joinForm = joinOpen && <div id="c3-room-join">
    <Btn icon="arrowLeft" quiet size="compact" title="common.back" textTooltip autoFocus={phone} disabled={joining} onClick={closeJoin} />
    <RoomLinkForm key={state?.channel.id} channel={channel} autoFocus={!phone}
      onJoinedRoom={state?.channel.roomInviteCodes ? openRoomChat : undefined} />
    {roomListShortcut && <Btn icon="sidebar" size="compact" quiet title="room.entry.chooseFromList"
      cap="room.entry.chooseFromList" controls="c3-room-list" disabled={joining} onClick={() => {
        toggleRoomList();
        ownerDocument?.defaultView?.requestAnimationFrame(focusRoomListHeading);
      }} />}
  </div>;
  useEffect(() => {
    // Resize the workspace underneath a dialog without navigating out of its current page.
    if (layerOpen) return;
    // A drawer the window widened under becomes the column the list is there.
    if (roomListDocked && roomListForced && mobilePane === "rooms") {
      setRoomListBeside(roomId);
      setMobilePane("room");
    } else if (((!roomListForced || minimalDesktop) && mobilePane === "rooms") || (phone && mobilePane === "chat" && !chatHasToggle)) setMobilePane("room");
    else if (!phone && (mobilePane === "people" || mobilePane === "chat")) {
      setCompanionChoice(mobilePane);
      setMobilePane("room");
    } else if (phone && mobilePane === "room" && (companionChoice === "people" || (companionChoice === "chat" && chatHasToggle))) {
      setMobilePane(companionChoice);
      setCompanionChoice("none");
    }
  }, [roomListForced, roomListDocked, roomId, minimalDesktop, phone, mobilePane, companionChoice, chatHasToggle, setMobilePane, layerOpen]);

  const companionVisible = companionShown && !(phone && roomListOpen);
  const inlineChatOpen = companionVisible && companionPane === "chat";
  const chatAside = inlineChatOpen && chatHasToggle;
  const chatPanel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const panel = chatPanel.current;
    if (!phone || !chatAside || !panel) return;
    // The phone chat shares a row with free height. Retain that height while it slides out of the grid.
    const rememberHeight = () => panel.style.setProperty("--chat-panel-height", panel.offsetHeight + "px");
    rememberHeight();
    const observer = new ResizeObserver(rememberHeight);
    observer.observe(panel);
    return () => observer.disconnect();
  }, [phone, chatAside]);
  const mainChatOpen = !chatHasToggle && !overview && !roomToolOpen && !(phone && roomListOpen);
  const toggleCompanion = (kind: Exclude<Companion, "none">) => {
    if (!phone) {
      if (companionPane !== kind) keepRoomListBeside();
      setCompanionChoice(companionPane === kind ? "none" : kind);
    }
    else if (mobilePane !== "room" && (mobilePane === kind || baseCompanion === kind)) setMobilePane("room");
    else if (mobilePane === "room" && companionPane === kind) setCompanionChoice("none");
    else setMobilePane(kind);
  };
  const toggleCompanionRef = useRef(toggleCompanion);
  toggleCompanionRef.current = toggleCompanion;
  const togglePeople = useCallback(() => toggleCompanionRef.current("people"), []);
  const canEditChat = can(room, "read") ? channel.editMessage : undefined;
  const editChatMessage = useMemo(() => canEditChat
    ? (id: string, message: { seq: number; id: string }, text: string, mentions: Parameters<NonNullable<typeof channel.editMessage>>[4]) =>
      canEditChat(id, message.seq, message.id, text, mentions)
    : undefined, [canEditChat]);
  const visibleCompanion = connectionsOpen ? "connections" : companionVisible && (companionPane === "people" || chatAside) ? companionPane : "none";
  useLayoutEffect(() => {
    if (!phone || visibleCompanion === "none") return;
    const details = chatPanel.current?.parentElement?.querySelector<HTMLElement>(".c3-connections:popover-open");
    if (!details) return;
    const pane = visibleCompanion === "people" ? ownerDocument?.getElementById("c3-people") : chatPanel.current;
    if (!pane?.offsetParent) return;
    // Layout offsets ignore the drawer's slide-in translation. Leave a palette moved clear of it open.
    const parent = pane.offsetParent;
    const origin = parent.getBoundingClientRect();
    const left = origin.left + parent.clientLeft + pane.offsetLeft - parent.scrollLeft;
    const top = origin.top + parent.clientTop + pane.offsetTop - parent.scrollTop;
    const rect = details.getBoundingClientRect();
    if (rect.right > left && rect.left < left + pane.offsetWidth &&
        rect.bottom > top && rect.top < top + pane.offsetHeight) details.hidePopover();
  }, [phone, visibleCompanion, ownerDocument]);
  const peopleCoverRoom = phone && visibleCompanion === "people";
  const conversationHidden = (!!room && !can(room, "read")) || (!roomToolOpen && (theaterVisible || peopleCoverRoom || !(mainChatOpen || chatAside)));
  useLayoutEffect(() => {
    if (bar || !mainChatOpen || conversationHidden) return;
    const panel = chatPanel.current, sidebar = roomSidebar.current?.parentElement;
    const input = panel?.querySelector(".c3-compose-input");
    if (!panel || !sidebar || !input) return;
    // Reply and file notices sit above the input and should not raise the personal dock.
    const observer = new ResizeObserver(() => {
      sidebar.style.setProperty("--chat-dock-height", sidebar.getBoundingClientRect().bottom - input.getBoundingClientRect().top + "px");
    });
    observer.observe(input);
    observer.observe(panel);
    observer.observe(sidebar);
    return () => {
      observer.disconnect();
      sidebar.style.removeProperty("--chat-dock-height");
    };
  }, [bar, mainChatOpen, conversationHidden, roomId, sessionId]);
  const setConversationPopout = channel.setConversationPopout;
  useLayoutEffect(() => {
    const popout = roomToolOpen && !conversationHidden && toolSurface.document !== document ? toolSurface.document : null;
    setConversationPopout(roomId, popout);
    return () => setConversationPopout(roomId, null);
  }, [roomId, conversationHidden, roomToolOpen, toolSurface.document, setConversationPopout]);
  const chatInPanel = hasPictures || !!can(room, "read");
  const mainConversationHome = useCallback((node: HTMLDivElement | null) => { if (!chatInPanel) conversationSlot.current = node; }, [chatInPanel]);
  const sideConversationHome = useCallback((node: HTMLDivElement | null) => { if (chatInPanel) conversationSlot.current = node; }, [chatInPanel]);
  const availableScreens = screens.filter(value => value.roomId === roomId && !activeScreens.includes(value));
  const displayedSources = new Set([...visibleScreens, ...availableScreens].map(source => source.id));
  const myVoice = state?.voice.filter(value => value.sessionId === sessionId) ?? [];
  const hasVoiceIntent = myVoice.length > 0 || (channel.pendingVoiceReadmission?.().length ?? 0) > 0;
  const joined = myVoice.some(value => value.roomId === roomId);
  // A join reports here, not in a slot: membership arrives before the join settles and the slot moves with the room tool.
  const voiceJoin = useSettingsAction(true, JSON.stringify([state?.channel.id, sessionId, roomId]));
  const joinVoice = room && can(room, "read") && (!joined || busy("voice", roomId) || voiceJoin.error) ? <ChannelJoinVoice joined={joined && !busy("voice", roomId)}
    disabled={joined || !connected || !room.available || !liveMedia} busy={busy("voice", roomId)}
    error={voiceJoin.error}
    onJoin={() => { void voiceJoin.run(() => channel.joinVoice(roomId, false, false), () => setVoiceFocus(roomId)); }}
    onJoinListenOnly={() => { void voiceJoin.run(() => channel.joinVoice(roomId, true, false), () => setVoiceFocus(roomId)); }} /> : null;
  const nameOfRoom = (id: string) => rooms.find(value => value.id === id)?.name ?? id;
  const nameOfUser = (id: string) => memberName(id, state?.users.find(value => value.id === id)?.name);
  const voiceStreams = useVoicePlayback(state, sessionId, streams);
  const [voiceRendering, setVoiceRendering] = useState(new Map<string, { stream: MediaStream; state: VoiceRendering }>());
  const reportVoiceRendering = useCallback((id: string, stream: MediaStream, state: VoiceRendering | undefined) => {
    setVoiceRendering(previous => {
      const current = previous.get(id);
      if ((state === undefined && current?.stream !== stream) || (current?.stream === stream && current.state === state)) return previous;
      const next = new Map(previous);
      if (state === undefined) next.delete(id);
      else next.set(id, { stream, state });
      return next;
    });
  }, []);
  const renderingBySpeaker = new Map<string, VoiceRendering>();
  for (const publication of voiceStreams) {
    const rendering = voiceRendering.get(publication.id);
    if (rendering && rendering.stream === streams.get(publication.id)) renderingBySpeaker.set(publication.sessionId, rendering.state);
  }
  const [voiceContext] = useState(() => new VoicePlaybackContext());
  const failure = channelErrorPresentation(channel.error, t);
  // Name the failed room only when it is not the one on screen; a removed room has no name left to show.
  const errorRoomName = channel.errorRoomId && channel.errorRoomId !== roomId ? rooms.find(value => value.id === channel.errorRoomId)?.name : undefined;
  const openFailure = room && channel.roomOpenFailures.get(room.id);
  const roomOpenFailure = openFailure ? diagnoseChannelFact({ area: "roomOpen", failure: openFailure }) : null;
  useEffect(() => {
    if (!state) return;
    channel.browse(roomId);
  }, [state?.channel.id, roomId, can(room, "read"), room?.available]);
  useEffect(() => {
    const closedDrawer = previousDrawer.current;
    previousDrawer.current = mobilePane;
    if (mobilePane === "room") {
      if (closedDrawer !== "room") {
        const trigger = document.getElementById(`c3-${closedDrawer}-trigger`);
        (trigger ?? (closedDrawer === "chat" ? document.querySelector<HTMLElement>("#c3-chat .c3-message-log") : null))?.focus({ preventScroll: true });
      }
      return;
    }
    const target = mobilePane === "rooms" ? "#c3-room-list-heading" : mobilePane === "people" ? "#c3-people-heading" : "#c3-chat .c3-message-log";
    document.querySelector<HTMLElement>(target)?.focus({ preventScroll: true });
  }, [mobilePane]);
  // The page owns viewing results across the source offer, tile, help dialog and detached panel.
  const sourceAction = useKeyedSettingsAction(JSON.stringify([state?.channel.id, sessionId, connected]), [
    ...publications.map(publication => ({ id: `picture:${publication.id}` })), ...watches.map(activity => ({ id: `watch:${activity.id}` })),
    ...mine.map(publication => ({ id: `microphone:${publication.id}` })),
  ]);
  function watchAction(id: string, operation: () => Promise<void>) {
    void sourceAction.run(`watch:${id}`, operation);
  }
  // A share start reports here: the picker closes first, and the room's share control moves to the tile once sharing starts.
  const shareStart = useKeyedSettingsAction(JSON.stringify([state?.channel.id, sessionId]));
  const shareStartAction = (origin: string, target?: SourceTarget): ShareStartAction => ({
    error: target ? shareStart.errors.get(sourceActionKey(origin, target))?.code : undefined,
    run: (target, operation, onSuccess, candidateTitle) => {
      void shareStart.run(sourceActionKey(origin, target), async () => {
        await operation();
        onSuccess?.();
      }, candidateTitle);
    },
    clearError: target => shareStart.clearError(sourceActionKey(origin, target)),
  });
  const pictureFailure = (id: string) => sourceAction.errors.get(`picture:${id}`)?.code ?? channel.screenPreviewFailure(id);
  const clearPictureFailure = (id: string) => {
    sourceAction.clearError(`picture:${id}`);
    channel.clearScreenPreviewFailure(id);
  };
  const attemptPicture = (id: string, operation: () => Promise<void>) => {
    channel.clearScreenPreviewFailure(id);
    void sourceAction.run(`picture:${id}`, operation);
  };
  const stopped = useKeyedSettingsAction(JSON.stringify([state?.channel.id, sessionId]));
  const stopScreen = (origin: string, publicationId: string) =>
    stopped.run(shareTitleKey("screen", publicationId), () => channel.stopScreen(publicationId), screenTitleFor(publicationId) ?? nameOfRoom(origin));
  const stopWatch = (origin: string, id: string) =>
    stopped.run(shareTitleKey("watch", id), () => channel.stopWatch(id), titles.get(shareTitleKey("watch", id))?.text ?? nameOfRoom(origin));
  const stageWatches = watches.filter(activity => activity.roomId === roomId || activeWatches.includes(activity));
  const [, refreshPeerSupport] = useReducer(value => value + 1, 0);
  const inspectHls = stageWatches.some(activity => activity.sessionId !== sessionId && needsPeerWatchProbe(confirmedWatches.find(value => value.id === activity.id)?.byteSource?.format));
  useEffect(() => {
    if (!inspectHls) return;
    const lifetime = new AbortController();
    const probe = () => {
      void probeWatchHls().then(() => {
        if (!lifetime.signal.aborted) refreshPeerSupport();
      }, () => {
        if (!lifetime.signal.aborted) window.addEventListener("online", probe, { once: true, signal: lifetime.signal });
      });
    };
    probe();
    return () => lifetime.abort();
  }, [inspectHls]);
  const watchSources: WatchStageSource[] = stageWatches.map(activity => {
    const fallback = shareTitle(activity, t);
    const displayTitle = titles.get(shareTitleKey("watch", activity.id)) ?? { text: fallback, base: fallback };
    const title = displayTitle.text;
    const target = { kind: "watch", id: activity.id } as const;
    const player = channel.watchPlayers.get(activity.id);
    const browserSource = canWatchInBrowser(activity.source, player);
    const originalPage = originalWatchURL(activity.source);
    const owned = ownsWatch(activity.id);
    const readmitting = pendingWatches.some(value => value.id === activity.id);
    const confirmed = confirmedWatches.find(value => value.id === activity.id);
    const subscription = state?.watchSubscriptions.find(value => value.id === activity.id);
    const available = !readmitting && connected && !!rooms.find(room => room.id === activity.roomId)?.available;
    return {
      kind: "watch", id: activity.id, roomId: activity.roomId, predecessor: confirmed?.predecessor, pictureAdmitted: rooms.some(room => room.id === activity.roomId && can(room, "read")), userId: activity.userId, name: nameOfUser(activity.userId), title, displayTitle,
      website: activity.source.kind === "website", originalPageAvailable: !!originalPage && activity.playback.timeline === "media" && (!channel.appConnected || channel.pagePlayer), onFocusWindow: () => channel.focusWatch(activity.id),
      originalPageUnavailable: originalPage && activity.source.kind === "website" && activity.playback.timeline === "media" && channel.appConnected && !channel.pagePlayer
        ? t("watch.pageUnsupported") : undefined,
      browserSource,
      onAppWatch: originalPage && !owned && activity.playback.timeline !== "program" && activity.source.kind === "website" && channel.appConnected && channel.pagePlayer ? () => {
        showSource(activity.roomId, activity.id);
        setAppWatchId(activity.id);
      } : undefined,
      roomName: nameOfRoom(activity.roomId), avatar: userProfile(state, channel.profiles, activity.userId)?.avatar ?? undefined,
      interaction: channel.interactionsByRoom.get(activity.roomId) ?? null,
      reactions: channel.sourceReactions.get(viewSourceKey(target)),
      owned, awaitingSource: channel.waitingWatchPages?.has(activity.id), subscribed: !!subscription || !!channel.waitingWatchPages?.has(activity.id), audience: state && confirmed ? watchAudience(state, confirmed, channel.profiles, channel) : [],
      receiving: !owned ? { peerAvailable: !!confirmed?.byteSource, peerUnavailable: peerWatchUnavailable(confirmed?.byteSource?.format),
        failed: !!player?.error, mode: player?.mode ?? subscription?.mode ?? "direct",
        fellBack: player?.mode === "peer" && player.fallbackFrom === "direct",
        connecting: player?.mode === "peer" && state?.watchBytes.some(plan => plan.roomId === activity.roomId
          && plan.activityId === activity.id && plan.receiving && plan.upstream === null),
        browserSource, pending: busy("watch-video", activity.id), disabled: !connected,
        onPeer: () => { showSource(activity.roomId, activity.id); watchAction(activity.id, () => channel.joinWatch(activity.id, "peer")); },
        onDirect: () => { showSource(activity.roomId, activity.id); watchAction(activity.id, () => channel.joinWatch(activity.id, "direct")); } } : undefined,
      shareControls: owned && <ChannelShareControl channel={channel} roomId={activity.roomId} target={target} title={title}
        onWatch={(target, onOtherSources, restoreFocus) => openWatchSource(activity.roomId, target, onOtherSources, restoreFocus)} compact disabled={!available}
        startAction={shareStartAction(activity.roomId, target)} screenTitleFor={screenTitleFor} />,
      actionFailure: sourceAction.errors.get(`watch:${activity.id}`)?.code, clearActionFailure: () => sourceAction.clearError(`watch:${activity.id}`),
      hidden: activity.roomId !== roomId || (stageRoom === null && activeWatches.includes(activity)),
      paused: activity.playback.paused, player, available,
      pending: busy("watch", activity.id) || busy("watch-video", activity.id) || busy("stop", activity.id),
      retryPending: busy("watch-retry", activity.id), stopPending: busy("stop", activity.id),
      leaving: busy("watch", activity.id),
      onJoin: () => { showSource(activity.roomId, activity.id); watchAction(activity.id, () => channel.joinWatch(activity.id)); },
      onLeave: () => watchAction(activity.id, () => channel.leaveWatch(activity.id)), onStop: () => stopWatch(activity.roomId, activity.id),
      onResume: () => channel.resumeWatch(activity.id), onPlayback: patch => channel.setWatchPlayback(activity.id, patch),
    };
  });
  const reconnectingInRoom = !!state && connection === "reconnecting";
  const slowReconnect = useLongWait(useMemo(() => reconnectingInRoom ? performance.now() : undefined, [reconnectingInRoom]));
  const connectionTone = connection === "closed" ? "bad" : connection === "reconnecting" ? "warn" : "busy";
  const connectionLabel = connected ? t("channel.previewPage.connected") : connection === "connecting"
    ? t("channel.siteEntry.connecting") : connection === "reconnecting" ? t("channel.previewPage.reconnecting") : t("channel.previewPage.disconnected");
  const connectionNotice = state && !connected && <Notice bar tone={connectionTone} icon="signal">
    <div className="lr-notice-message">
      {slowReconnect ? <><strong>{connectionLabel}</strong><p>{t("common.waitingLong")}</p></> : connectionLabel}
      {slowReconnect && <SiteConnectionHelp checkSite />}
    </div>
  </Notice>;

  const toggleConnections = () => {
    if (!connectionsOpen) keepRoomListBeside();
    setCompanionChoice(connectionsOpen ? "none" : { connections: roomId });
  };
  // Pane toggles without room in the header are checkable items atop More options: People on a phone, People and
  // Connections where the measured header folds them.
  const morePanes: HeaderPane[] = [];
  if (!overview && (phone ? !roomListOpen : panesFolded)) morePanes.push({ icon: "users", label: t("channel.people.users"),
    controls: "c3-people", open: companionVisible && companionPane === "people", disabled: roomToolOpen, toggle: () => toggleCompanion("people") });
  if (!phone && panesFolded && connectionsAvailable) morePanes.push({ icon: "gauge", label: t("host.details"),
    controls: "c3-connections-panel", open: connectionsOpen, toggle: toggleConnections });
  const chatToggle = state && !overview && chatHasToggle && can(room, "read") && <Btn id="c3-chat-trigger" icon="chat" cap={phone ? undefined : "conversation.chat"} capOverflowTooltip disabled={roomToolOpen} title={{ text: roomToolOpen ? `${t("conversation.chat")} (${t("channel.roomTool.inWindow")})` : t("conversation.chat") }} size="compact" quiet={!chatInBar} className={chatInBar ? "is-tonal" : undefined}
        textTooltip pressed={!conversationHidden} controls="c3-chat" onClick={() => toggleCompanion("chat")} />;
  // The room tool acts on the room, as the invitation does: both sit by its name. The toolbar changes only this window's view.
  const standingTools = !phone && can(room, "read") && <div ref={setToolTriggerHome} className="c3-standing-room-tools" />;
  const listUnread = !roomListExpanded && rooms.some(value => value.id !== roomId && roomHasUnread(value, channel.readByRoom[value.id]));
  const roomListToggle = <SidebarToggle id="c3-rooms-trigger" size={phone ? "compact" : "dense"}
    className={listUnread ? "c3-room-list-unread" : undefined}
    title={{ text: listUnread ? `${t("channel.previewPage.roomList")} (${t("room.item.unread")})` : t("channel.previewPage.roomList") }} controls="c3-room-list"
    expanded={roomListExpanded} onClick={toggleRoomList} />;
  const listOrdering = !roomListCompact && orderingRooms;
  const toggleRoomOrdering = () => {
    setOrderingRooms(!orderingRooms);
    setDraggedRoom(null);
    setOrderAnnouncement("");
  };
  const headingTitle = room?.name ?? (unlistedRoom ? t("channel.previewPage.openRoom") : t("channel.previewPage.roomsOverview"));
  const roomHeading = <div ref={setRoomHeadingNode} className="c3-room-heading" inert={roomListScrim || undefined}>
    {phone && <span className="c3-pane-navigation lr-embedded-actions">{roomListToggle}</span>}
    <div className="c3-room-name">
      <Tooltip className="c3-room-title" overflow={{ text: headingTitle, selector: "h2" }}>
        <h2>{headingTitle}</h2>
      </Tooltip>
      {room && <ChannelRoomInvitation key={room.id} channel={channel} room={room} layout={layout} incomingURL={incomingURL} onManageAccess={() => setManagedSettings({ id: room.id })}
        openRequested={invitationRoom === room.id && newRoom === null && mobilePane === "room"} onOpened={() => setInvitationRoom(null)} />}
      {standingTools}
    </div>
    <div className="c3-room-toolbar"><div className="c3-room-tools" role="group" aria-label={t("channel.previewPage.viewTools")}>
      {!phone && <div ref={setStageLayoutHome} className="c3-living-stage-view" />}
      {state && !overview && <>
        {!chatInBar && chatToggle}
        {!phone && <Btn id="c3-people-trigger" icon="users" cap="channel.people.users" capOverflowTooltip disabled={roomToolOpen} title={{ text: roomToolOpen ? `${t("channel.people.users")} (${t("channel.roomTool.inWindow")})` : t("channel.people.users") }} size="compact" quiet textTooltip
          pressed={companionVisible && companionPane === "people"} controls="c3-people" onClick={() => toggleCompanion("people")} />}
        {!phone && connectionsAvailable && <Btn id="c3-connections-in-header-trigger" icon="gauge" size="compact" quiet title="host.details" cap="connection.short" capOverflowTooltip
          pressed={connectionsOpen} controls="c3-connections-panel" onClick={toggleConnections} />}
      </>}
    </div></div>
  </div>;
  // The header keeps one row: from its full form it takes each step in turn until the room's name fits
  // (visual language, Space Priority). The steps are measured on the bar, which they change.
  useLayoutEffect(() => {
    const heading = roomHeadingNode, bar = heading?.parentElement, view = heading?.ownerDocument.defaultView;
    const title = heading?.querySelector<HTMLElement>(".c3-room-name h2");
    const toolbar = heading?.querySelector<HTMLElement>(".c3-room-toolbar");
    if (!heading || !bar || !view || !title || !toolbar) return;
    let frame = 0;
    const measure = () => {
      for (const [step] of headerSteps) delete bar.dataset[step];
      // Four em keep about four Chinese or eight Latin characters of the name.
      const firstCharacters = Math.min(title.scrollWidth, 4 * parseFloat(view.getComputedStyle(title).fontSize));
      for (const [step, wholeName] of headerSteps) {
        if (title.clientWidth >= (wholeName ? title.scrollWidth : firstCharacters)) break;
        bar.dataset[step] = "";
      }
      setPanesFolded("folded" in bar.dataset);
    };
    measure();
    // A step resizes what it observes, so a change is measured outside resize delivery. The toolbar shows a tool
    // that arrives or leaves while the name stays whole; the bar stands in for a heading laid out as its contents.
    const observer = new view.ResizeObserver(() => {
      view.cancelAnimationFrame(frame);
      frame = view.requestAnimationFrame(measure);
    });
    for (const part of [bar, heading, toolbar, title]) observer.observe(part);
    return () => { observer.disconnect(); view.cancelAnimationFrame(frame); };
  }, [roomHeadingNode, headingTitle, lang]);
  const publishedCount = mine.filter(screen => screen.roomId === roomId).length
    + confirmedWatches.filter(watch => watch.roomId === roomId && watch.sessionId === sessionId).length;
  const startPrefix = sourceActionKey(roomId, { kind: "add", id: "" });
  const failedAdds = Array.from(shareStart.errors).flatMap(([key, error]) => {
    if (!key.startsWith(startPrefix)) return [];
    const id = key.slice(startPrefix.length);
    return shareTargets.some(target => target.id === id) ? [] : [{ id, title: error.label, code: error.code }];
  });
  const emptyStage = minimal && !!room && can(room, "read") && room.available && !hasPictures
    && !screens.some(source => source.roomId === roomId) && !watches.some(source => source.roomId === roomId);
  const stageOffersStart = emptyStage && can(room, "manage");
  const shareControl = (target: SourceTarget | undefined, compact: boolean, failed?: { title?: string }) => {
    const displayTitle = target && target.kind !== "add" ? titles.get(shareTitleKey(target.kind, target.id)) : undefined;
    const title = target && (displayTitle?.text ?? failed?.title ?? (channel.externalInput(roomId, target)?.started ? "OBS" : t("screen.preparingShare")));
    const ownScreen = target?.kind === "screen" && channel.ownedScreens.has(target.id);
    const ownWatch = target?.kind === "watch" && (ownsWatch(target.id) || channel.watchPlayers.get(target.id)?.owner);
    // A started OBS input is already an owned screen, even before the room lists it.
    const canStop = target && (ownScreen || ownWatch);
    return <ChannelShareControl key={target ? sourceActionKey(roomId, target) : roomId} channel={channel} roomId={roomId}
      target={target} title={title} displayTitle={displayTitle} row={!!target} failed={!!failed}
      dock compact={compact}
      secondaryStart={publishedCount > 0 || obsWaits.length > 0 || stageOffersStart && !peopleCoverRoom} disabled={!connected || !room?.available}
      stopAction={canStop ? { run: () => ownScreen ? stopScreen(roomId, target.id) : stopWatch(roomId, target.id),
        busy: busy("stop", target.id) } : undefined}
      openRequested={!target && pickerRoom === roomId} pickerSource={stageShareButton} onPickerRequestHandled={() => { stageShareButton.current = null; setPickerRoom(null); }}
      onWatch={(target, onOtherSources, restoreFocus) => openWatchSource(roomId, target, onOtherSources, restoreFocus)}
      startAction={shareStartAction(roomId, target)}
      screenTitleFor={screenTitleFor} />;
  };
  const railDock = !bar && roomListCompact;
  const compactShareDock = bar || railDock;
  const orderedShareTargets = shareTargets.filter(target => target.kind !== "add" || !channel.browserCapturePreparation(roomId, target)).sort((a, b) => {
    // Pending Add rows still follow local operation order.
    if (a.kind === "add") return b.kind === "add" ? 0 : 1;
    if (b.kind === "add") return -1;
    return compareShareKeys(shareTitleKey(a.kind, a.id), shareTitleKey(b.kind, b.id));
  });
  const captureRequest = compactShareDock && orderedShareTargets.map(target => channel.nativeCaptureRequest(roomId, target)).find(Boolean);
  const failedInputs = orderedShareTargets.flatMap(target => {
    const input = channel.externalInput(roomId, target);
    return input?.started && externalInputError(input) ? [{ id: target.id, label: t("screen.obsFailed") }] : [];
  });
  const shareActions = room && can(room, "read") && <div className="c3-share-dock" data-tooltip-controls
    data-density={railDock ? "rail" : bar ? "bar" : "rows"}>
    <ChannelShareListDisclosure rowCount={orderedShareTargets.length + failedAdds.length} publishedCount={publishedCount}
      confirmation={captureRequest ? { request: captureRequest, compact: railDock } : undefined}
      failures={[...failedAdds, ...failedInputs]} compact={compactShareDock}>
      {shareControl(undefined, (phone || railDock) && !orderedShareTargets.length && !failedAdds.length)}
      {orderedShareTargets.map(target => shareControl(target, false))}
      {failedAdds.map(({ id, title }) => shareControl({ kind: "add", id }, true, { title: title ?? t("host.start") }))}
    </ChannelShareListDisclosure>
  </div>;
  const identity = self && <div className="c3-identity" key={JSON.stringify([state?.channel.id, self.id])}>
      <ChannelProfileEditor triggerStyle={!bar && roomListCompact ? "pawn" : "name"}
        displayName={nameOfUser(self.id)}
        siteId={state?.channel.id} askUnnamedMemberName={Boolean(state?.channel.askUnnamedMemberName) && !unlistedRoom && (!room || can(room, "read")) && !pending.has(`enter:${selected}`)}
        userId={self.id} name={self.name} avatar={self.avatar} color={participantColor(self.id)} connection={connection} profileReady={channel.profiles.has(self.id)}
        busy={busy("profile")} onSave={channel.updateProfile} />
      <Btn id={personalSettingsId} icon="sliders" title="personal.settings" textTooltip quiet size="dense" hasPopup="dialog"
        onClick={event => { if (event) openPersonalSettings({ trigger: event.currentTarget }); }} />
    </div>;
  const identityOnly = phone && overview && !hasVoiceIntent;
  const personal = <div className="c3-personal" data-identity-only={identityOnly || undefined}>
    {/* Keep the actions in place across the phone breakpoint. Moving their DOM closes native popovers. */}
    {minimalRoom && identity}
    <div className="c3-living-actions">
      {voiceInTool && <small className="c3-popout-voice">{voiceRoomName
        ? `${t("channel.voiceDock.voiceJoined")}: ${voiceRoomName}`
        : t(hasVoiceIntent ? "channel.voiceDock.voiceConnecting" : "channel.voiceDock.notJoined")}</small>}
      <div ref={voiceSlot} className="c3-room-slot" />
      {shareActions && <div className="c3-dock-end">{chatInBar && chatToggle}{shareActions}</div>}
    </div>
    {!minimalRoom && identity}
  </div>;
  if (!state) {
    return <div className="lr-app c3-app">
      {ownerDocument?.defaultView?.piikNativeWindow === "integrated" && <div className="lr-top" aria-hidden="true" />}
      <ChannelSiteEntry channel={channel} restoring={pending.has("domain-backup") || pending.has("room-backup")}
        failure={failure} diagnosticAppPort={diagnosticAppPort} fromRoom={!!selected} />
    </div>;
  }
  return <div className="lr-app c3-app c3-living-app-frame">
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
    {managedRoom && <ChannelRoomSettingsDialog key={managedRoom.id} channel={channel} room={managedRoom} initialSection={managedSettings?.section} onClosedOutcome={reportClosedOutcome}
      onOpenRoom={managedRoom.id === roomId ? undefined : () => openRoomChat(managedRoom.id)}
      removalError={managedRoom.id === removalRoom?.id ? roomRemoval.error : null} removing={roomRemovalPending}
      onDelete={deleteData => removeRoom(managedRoom, deleteData)} onLeave={() => removeRoom(managedRoom, "leave")}
      onClose={closeRoomSettings} />}
    {newRoom !== null && <ChannelRoomCreateDialog channel={channel} creationPolicy={creationPolicy} onClosedOutcome={reportClosedOutcome}
      initialInterruption={newRoom.interruption}
      onCreated={id => openCreatedRoom(id, newRoom.after)} onClose={() => setNewRoom(null)} />}
    <main ref={workspaceElement} className="c3-shell lr-workspace-shell" data-app-shell data-layout="living" data-pane={mobilePane}
      data-sidebars={phone ? "phone" : roomListRail ? "rail" : "list"}
      data-room-list-peek={roomListPeek || undefined} data-minimal={minimalRoom || undefined} data-main-chat={mainChatOpen && can(room, "read") || undefined} data-room-list-open={roomListOpen || undefined} data-overview={overview || undefined}
      data-companion={visibleCompanion}>
      <header className="c3-site-bar" data-tooltip-controls>
        <div className="lr-sidebar-identity c3-site-identity lr-embedded-actions">
          <ChannelSiteSettings ref={siteHome} compact={phone} brief={roomListCompact} channel={channel} onClosedOutcome={reportClosedOutcome}
            layout={layout} onLayoutChange={switchLayout} onOverview={() => selectRoom("")}
            confirmLeave={hasVoiceIntent || activeScreens.length > 0 || activeWatches.length > 0
              || rooms.some(room => room.delivery?.hostSessionId === sessionId)} />
          {/* The room's edge, or the entry page before any room, states the connection; only the phone's open room list covers both. */}
          {!connected && phone && roomListOpen && <LedStrip state={connectionTone}
            label={connectionLabel} comic={connection === "closed" ? "signal-failed"
              : connection === "reconnecting" ? "signal-recovering" : "signal-connecting"} />}
        </div>
        {roomHeading}
        <div className="lr-top c3-global-tools" inert={roomListScrim || undefined}>
          <HeaderControls appControl={appControl} previewControls={previewOptions} diagnosticControl={{ appPort: diagnosticAppPort }}
            panes={morePanes} />
        </div>
      </header>
      <div className="c3-workspace-notices">
        {Array.from(stopped.errors, ([key, error]) => <Notice key={key} bar tone="bad" icon="alert" role="group" onDismiss={() => stopped.clearError(key)}
          action={<Btn icon="refresh" title="common.retry" cap="common.retry" size="compact" disabled={!connected}
            onClick={error.retry} />}>
          <div className="lr-notice-message"><strong>{error.label}</strong><ChannelSettingsError error={error.code} /></div>
        </Notice>)}
        {state && failure.message && <Notice bar tone="bad" icon="alert" role="group" onDismiss={channel.clearError}>
          <div className="lr-notice-message">{errorRoomName && <strong>{errorRoomName}</strong>}<ChannelSettingsError error={channel.error} /></div>
        </Notice>}
        {closedOutcome && <Notice bar tone={closedOutcome.success ? "live" : "bad"} role={closedOutcome.success ? "status" : "group"}
          icon={closedOutcome.success ? "check" : "alert"} onDismiss={() => setClosedOutcome(undefined)}
          action={closedOutcome.interruption && <Btn icon="couch" title="room.create.reviewResult" cap="room.create.reviewResult" size="compact"
            onClick={() => { setNewRoom({ after: "invite", interruption: closedOutcome.interruption }); setClosedOutcome(undefined); }} />}>
          <div className="lr-notice-message"><strong>{closedOutcome.target}</strong>{closedOutcome.success ? <p>{t(closedOutcome.success)}</p> : <ChannelSettingsError error={closedOutcome.code} />}</div>
        </Notice>}
        {roomRemoval.error && managedRoomId !== removalRoom?.id && <Notice bar tone="bad" icon="alert" role="group" onDismiss={() => { roomRemoval.clearError(); setRemovalRoom(null); }}>
          <div className="lr-notice-message"><strong>{removalRoom?.name}</strong><ChannelSettingsError error={roomRemoval.error} /></div>
        </Notice>}
      </div>
      {roomListScrim && <div className="c3-room-list-scrim" aria-hidden="true" onClick={toggleRoomList} />}
      <div className="c3-room-sidebar">
      <WorkspaceSidebar ref={roomSidebar} id="c3-room-list"
        onPointerEnter={event => { if (minimalRail && event.pointerType === "mouse") setRoomListPeek(true); }}
        onPointerLeave={event => { if (!event.currentTarget.querySelector(":focus-visible")) setRoomListPeek(false); }}
        onFocus={event => { if (minimalRail && event.target.matches(":focus-visible")) setRoomListPeek(true); }}
        onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget) && !event.currentTarget.matches(":hover")) setRoomListPeek(false); }} className="c3-sidebar" aria-label={t("channel.previewPage.rooms")}
        hidden={phone && !roomListOpen} inert={phone && !roomListOpen || undefined}>
        {minimalDesktop && <div className="c3-minimal-nav-entry lr-embedded-actions">{roomListToggle}</div>}
        <div className="c3-room-list-surface" inert={roomListHidden || undefined}>
        <SidebarHeading className="is-rail-heading c3-room-list-heading lr-embedded-actions">
          {!phone && !minimalRoom && roomListToggle}
          <h2 id="c3-room-list-heading" tabIndex={-1} className={roomListCompact || listOrdering ? "visually-hidden" : "lr-sidebar-heading-title"}>{t("channel.previewPage.rooms")}</h2>
          {/* Ordering changes the heading in place, as a list's Edit becomes Done: its note takes the title's place and
              the same button finishes, so the rooms below and the keyboard focus stay where they are. */}
          {listOrdering && <p className="c3-room-order-scope">{t("room.order.scope")}<span id="c3-room-order-help" className="visually-hidden">{t("room.order.help")}</span></p>}
          {!roomListCompact && <div className="c3-room-list-actions">
              {self && <Btn icon={listOrdering ? "check" : "grip"} cap={listOrdering ? "room.action.done" : undefined} size={phone ? "compact" : "dense"} quiet textTooltip
                title={listOrdering ? "room.order.done" : "room.order.edit"} disabled={!listOrdering && !canOrderRooms}
                hintText={listOrdering || canOrderRooms ? undefined : "room.order.needTwo"} onClick={toggleRoomOrdering} />}
              {canCreateRoom && !listOrdering && <Btn icon="plus" size={phone ? "compact" : "dense"} quiet textTooltip
              title={{ text: t("channel.previewPage.createRoom") }} hasPopup="dialog"
              expanded={newRoom !== null} disabled={!connected} onClick={() => setNewRoom({ after: "invite" })} />}
          </div>}
        </SidebarHeading>
        <div className="c3-sidebar-browse">
        <div className="c3-room-navigation">
          <span className="visually-hidden" role="status">{orderAnnouncement}</span>
          <nav className="c3-rooms" aria-label={t("channel.previewPage.rooms")}>
            {rooms.map((value, index) => <ChannelRoomListItem key={`room-${value.id}`} channel={channel} room={value}
                selected={roomId === value.id} settingsOpen={managedRoomId === value.id} unopened={channel.roomOpenFailures.has(value.id)}
                compact={roomListCompact} ordering={listOrdering && canOrderRooms ? { index, total: rooms.length,
                  active: !!activeDrag && activeDrag !== value.id,
                  onDrag: () => setDraggedRoom(value.id), onEnd: () => setDraggedRoom(null),
                  onDrop: () => { if (activeDrag) reorderRoom(activeDrag, value.id); setDraggedRoom(null); },
                  onMove: direction => { const target = rooms[index + direction]; if (target) reorderRoom(value.id, target.id); } } : undefined}
                onSelect={() => openRoomChat(value.id)} onManage={() => setManagedSettings({ id: value.id })} />)}
            {removableRooms.length > 0 && <h3 className={roomListCompact ? "visually-hidden" : "c3-section-label c3-room-group-heading"}>
              {t("room.list.notJoined")}<span>{removableRooms.length}</span>
            </h3>}
            {removableRooms.map(value => <ChannelRemovableRoom key={`removable-${value.id}`} channel={channel} room={value} compact={roomListCompact}
              open={managedRoomId === value.id} onOpen={() => setManagedSettings({ id: value.id })} onClose={closeRoomSettings} deleting={roomRemovalPending}
              error={removalRoom?.id === value.id ? roomRemoval.error : null}
              onDelete={(name, deleteData) => removeRoom({ id: value.id, name }, deleteData)} />)}
          </nav>
          {!roomListCompact && state && !rooms.length && !removableRooms.length && <p className="c3-room-list-empty">{t(canCreateRoom ? "channel.roomStart.noRoomsYet" : "channel.previewPage.noRoomsAvailableYet")}</p>}
        </div>
        </div>
        </div>
      </WorkspaceSidebar>
      {personal}
      </div>
      {connectionNotice && !peopleCoverRoom && <div className="c3-connection-notice" hidden={phone && roomListOpen} inert={roomListCoversRoom || undefined}>{connectionNotice}</div>}
      <section className="c3-main" aria-label={room?.name ?? t("channel.previewPage.room")} inert={roomListCoversRoom || peopleCoverRoom || undefined}>
        <div className="c3-main-body">
        {connected && room?.available && !liveMedia && !mediaNoticeDismissed &&
          <Notice bar tone="off" icon="signal" onDismiss={() => dismissMediaNotice(true)} action={<GuideLink topic="webrtcBlocked" />}>
            <span className="lr-notice-message">{t("channel.mediaUnavailable")}</span>
          </Notice>}
        {channel.hostingRestoreFailure && <Notice bar tone="bad" icon="alert" role="group">
          <div className="lr-notice-message"><strong>{t("room.hosting.restoreFailed")}</strong><ChannelSettingsError error={channel.hostingRestoreFailure} /></div>
        </Notice>}
        {requiredKinds && room?.serviceRelay && (!room.serviceRelay.enabled || !room.serviceRelay.available) && <Notice bar tone="warn" icon="signal"><span className="lr-notice-message">{t(room.serviceRelay.enabled ? "room.transit.offline" : "room.transit.declined", { kinds: requiredKinds })}</span></Notice>}
        {room && !room.available && pending.has(`reopen:${room.id}`) ? <Notice bar tone="busy" icon="loader">
          <span className="lr-notice-message">{t("room.entry.opening")}</span></Notice>
          : room && !room.available && roomOpenFailure ? <Notice bar tone="bad" icon="alert" action={<ChannelDiagnosisHelp diagnosis={roomOpenFailure} />}>
          <span className="lr-notice-message">{joinCompleteSentences(lang, [t(roomOpenFailure.message), roomOpenFailure.next && t(roomOpenFailure.next)])}</span></Notice>
          : room && !room.available && <Notice bar tone="off" icon="couch" action={connected && <GuideLink topic="offline" />}>
          <span className="lr-notice-message">{t(can(room, "read") && channel.messagesByRoom[room.id]?.length ? "room.offline.retained" : "room.offline.empty")}</span></Notice>}
        {(otherScreens.length > 0 || retainedShares.length > 0) && <div className="c3-other-activities" aria-label={t("channel.previewPage.ongoingScreens")}>
          {retainedShares.map(share => <div key={share.id} className="c3-other-activity">
            <Glyph name="cast" size={17} />
            <div className="c3-activity-description"><strong>{share.title}</strong><span className="c3-activity-room">{share.roomName}</span></div>
            <Btn icon="stop" size="dense" tone="danger" title={{ text: t("channel.previewPage.stopSharingSource", { title: share.title }) }} cap="host.stop"
              busy={busy("stop", share.id)} disabled={busy("stop", share.id)} onClick={() => stopScreen(share.roomId, share.id)} />
          </div>)}
          {otherScreens.map(source => {
            const watch = "playback" in source;
            const ended = !("source" in source);
            const owned = watch ? ownsWatch(source.id) : channel.ownedScreens.has(source.id);
            const requestingScreen = !watch && !ended && !owned && !state?.subscriptions.includes(source.id);
            const title = ended ? source.title : titles.get(shareTitleKey(watch ? "watch" : "screen", source.id))?.text ?? shareTitle(source, t);
            const viewing = !ended && !owned ? roomSessionViewing(watch ? [] : [source], watch ? confirmedWatches.filter(activity => activity.id === source.id) : [], state?.subscriptions ?? [], channel) : undefined;
            const appearance = viewingAppearance[viewing ?? "preparing"];
            const failure = watch ? sourceAction.errors.get(`watch:${source.id}`)?.code : pictureFailure(source.id);
            return <div key={source.id} className="c3-other-activity"><Glyph name={owned ? "cast" : ended ? "eye" : appearance.icon} size={17} />
              <div className="c3-activity-description"><small>{ended ? t(source.recovering ? "screen.waitingForShare" : "screen.namedShareEnded", { name: source.name, title }) : owned ? t("channel.previewPage.stillSharing") : t(appearance.label)}</small>
                <strong>{title}</strong><span className="c3-activity-room">{nameOfRoom(source.roomId)}</span>
                {failure && <ChannelSettingsError error={failure} />}</div>
              <Btn icon="arrowLeft" quiet size="dense" title={{ text: t("channel.previewPage.returnToRoom", { value: source.roomId === roomId ? title : nameOfRoom(source.roomId) }) }}
                cap={{ text: t("channel.previewPage.return") }} onClick={() => showSource(source.roomId, source.id)} />
              {requestingScreen ? <Btn icon="x" quiet size="dense" title="common.cancel" cap="common.cancel"
                busy={channel.screenUnwatchPending?.(source.id)} disabled={channel.screenUnwatchPending?.(source.id)}
                onClick={() => attemptPicture(source.id, () => channel.unwatch(source.id))} />
              : ended && !source.recovering ? <Btn icon="x" quiet size="dense" title="notice.dismiss" textTooltip
                onClick={() => closeWaiting(source.id)} />
              : <Btn icon={owned ? "stop" : "eyeOff"} quiet={!owned} size="dense" tone={owned ? "danger" : undefined}
                title={{ text: owned ? t("screen.stopSharing", { title }) : t("screen.stopWatching", { title }) }}
                cap={owned ? "host.stop" : "screen.stopWatching.short"}
                busy={busy(owned ? "stop" : "watch", source.id)} disabled={busy(owned ? "stop" : "watch", source.id)}
                onClick={() => ended ? closeWaiting(source.id) : watch
                  ? owned ? stopWatch(source.roomId, source.id) : watchAction(source.id, () => channel.leaveWatch(source.id))
                  : owned ? stopScreen(source.roomId, source.id) : attemptPicture(source.id, () => channel.unwatch(source.id))} />}
            </div>;
          })}
        </div>}
          {unlistedRoom
            ? <ChannelUnlistedRoomEntry key={selected} channel={channel} roomId={selected} onBack={() => selectRoom("")} />
            : overview && <section className="c3-site-overview">
            {/* Whether a last room exists decides the entry's least height, the same fact in either layout. */}
            <div className="c3-room-home" data-last-room={lastRoom ? "" : undefined}>
              <div className="c3-room-entry">
                {(joinEntry?.layout ?? layout) === "minimal" ? <div className="c3-living-tv">
                  <StageTv hasEntry label={t(quickShare ? quickStartLabel : "channel.previewPage.joinRoom")}><div className="c3-quick-start">
                    {lastRoom && !joinOpen && <p>{lastRoom.name}</p>}
                    {joinForm || <div className="c3-quick-start-action">
                      {quickShare && <Btn icon={openOnly ? "couch" : "cast"} size="compact" tone="primary" title={quickStartLabel} cap={quickStartLabel}
                        disabled={!connected || busy("create-room")} busy={busy("create-room")} onClick={() => { void prepareShare(); }} />}
                      {joinRoom}
                      <ChannelSettingsError error={quickStart.error} />
                    </div>}
                  </div></StageTv>
                </div> : <div className="c3-living-couch">
                  <FriendsOnCouch className="c3-living-couch-picture" faces />
                  {lastRoom && !joinOpen ? <div className="c3-recent-room">
                    <h2>{t("channel.previewPage.lastRoom")}</h2>
                    <div className="c3-overview-rooms">
                      <ChannelRoomListItem key={lastRoom.id} overview channel={channel} room={lastRoom} selected={false}
                        settingsOpen={managedRoomId === lastRoom.id} unopened={channel.roomOpenFailures.has(lastRoom.id)}
                        onSelect={() => openRoomChat(lastRoom.id)} onManage={() => setManagedSettings({ id: lastRoom.id })} />
                    </div>
                  </div> : firstRoom && <h2>{t("channel.previewPage.startWithARoom")}</h2>}
                  {joinForm || <div className="c3-living-couch-actions">
                    {firstRoom && <Btn icon="plus" size="compact" tone="primary" title="channel.previewPage.createYourFirstRoom" cap="channel.previewPage.createYourFirstRoom"
                      disabled={busy("create-room")} busy={busy("create-room")}
                      onClick={() => { void createDefaultRoom("invite"); }} />}
                    {joinRoom}
                  </div>}
                  <ChannelSettingsError error={quickStart.error} />
                </div>}
              </div>
              {connected && <ChannelLayoutChoice value={layout} onChange={switchLayout} />}
            </div>
          </section>}
        <div className={`c3-workspace${hasPictures ? " has-screens" : ""}${inlineChatOpen && !roomToolOpen ? "" : " chat-collapsed"}`} hidden={overview}>
          {emptyStage && <div className="c3-living-tv">
            <StageTv hasEntry label={t("channel.previewPage.shareAScreen")}><div className="c3-quick-start">
              <p>{t(stageOffersStart ? "channel.previewPage.quickStartHint" : "channel.previewPage.waitingForShare")}</p>
              {stageOffersStart && <Btn icon="cast" tone="primary" title="host.start" cap="host.start"
                disabled={!connected} onClick={event => { stageShareButton.current = event?.currentTarget ?? null; setPickerRoom(roomId); }} />}
            </div></StageTv>
          </div>}
          <ChannelStage preparations={preparations} hasPublishedShare={publishedCount > 0} companion={visibleCompanion} layoutHome={!phone ? stageLayoutHome : undefined} theaterMode={theaterMode}
            diagnosticAppPort={diagnosticAppPort} selectedRoomId={roomId}
            onOpenConnections={!connectionsAvailable ? undefined : !phone ? () => {
              theaterMode[1](false);
              if (!connectionsOpen) keepRoomListBeside();
              setCompanionChoice({ connections: roomId });
            } : connectionsTriggerHome ? () => {
              const trigger = ownerDocument?.getElementById(`${connectionsTriggerHome.id}-trigger`);
              if (trigger?.getAttribute("aria-expanded") !== "true") trigger?.click();
            } : undefined}
            onPlaybackSettings={trigger => openPersonalSettings({ section: "playback", trigger })} sources={[...obsWaits.map(({ target, input }) => ({
            kind: "screen" as const, id: target.id, roomId, userId: self!.id, name: nameOfUser(self!.id), source: { kind: "screen", name: "OBS" }, title: null,
            avatar: userProfile(state, channel.profiles, self!.id)?.avatar ?? undefined, roomName: nameOfRoom(roomId),
            owned: true, localSource: false, subscribed: false, paused: false, audience: [], available: true, unpublished: true, obs: input,
            shareControls: (publicationActions: PublicationActions, compactCaption: boolean) => <ChannelShareControl channel={channel} publicationActions={publicationActions} compactCaption={compactCaption}
              roomId={roomId} target={target} title="OBS" onWatch={(next, onOtherSources) => openWatchSource(roomId, next, onOtherSources)}
              compact disabled={!connected || !room?.available} startAction={shareStartAction(roomId, target)} screenTitleFor={screenTitleFor} />,
            pending: busy("stop", target.id),
          })), ...[...activeScreens, ...availableScreens].map(publication => ({
            kind: "screen" as const, id: publication.id, roomId: publication.roomId, predecessor: publication.predecessor, pictureAdmitted: rooms.some(room => room.id === publication.roomId && can(room, "read")), userId: publication.userId, name: nameOfUser(publication.userId),
            hidden: !displayedSources.has(publication.id),
            source: publication.source, title: screenTitleFor(publication.id) ?? publication.title,
            displayTitle: titles.get(shareTitleKey("screen", publication.id)),
            avatar: userProfile(state, channel.profiles, publication.userId)?.avatar ?? undefined,
            audience: state ? screenAudience(state, publication, channel.profiles, channel.nativePreparation) : [],
            roomName: nameOfRoom(publication.roomId), owned: channel.ownedScreens.has(publication.id), localSource: channel.localScreens.has(publication.id),
            shareControls: channel.ownedScreens.has(publication.id) ? (publicationActions: PublicationActions, compactCaption: boolean) => <ChannelShareControl channel={channel} publicationActions={publicationActions} compactCaption={compactCaption}
              roomId={publication.roomId} target={{ kind: "screen", id: publication.id }} title={screenTitleFor(publication.id)}
              onWatch={(target, onOtherSources) => openWatchSource(publication.roomId, target, onOtherSources)}
              compact
              disabled={!connected || !rooms.find(room => room.id === publication.roomId)?.available}
              startAction={shareStartAction(publication.roomId, { kind: "screen", id: publication.id })} screenTitleFor={screenTitleFor} /> : undefined,
            paused: publication.paused, pausePending: publication.sessionId !== sessionId && busy("pause", publication.id),
            pauseAvailable: publication.sessionId === sessionId || connected,
            deliveryFailed: screenDeliveryFailed(publication, sessionId),
            pictureFailure: pictureFailure(publication.id), clearPictureFailure: () => clearPictureFailure(publication.id),
            obs: obsWaiting(channel.ownedScreens.has(publication.id) ? channel.externalInput(publication.roomId, { kind: "screen", id: publication.id }) : undefined),
            playbackError: channel.screenPlaybackError(publication.id),
            roomAdmitted: rooms.some(value => value.id === publication.roomId && can(value, "read")),
            deliveryScope: JSON.stringify([roomId, sessionId, publication.sessionId,
              rooms.find(value => value.id === publication.roomId)?.delivery?.bindingId]),
            stage: screenStages.get(publication.id),
            onConnectApp: offerApp && rooms.some(value => value.id === publication.roomId && value.available &&
              can(value, "read") && !value.serviceRelay?.required.includes("screen"))
              ? () => ownerDocument?.getElementById("c3-connect-app")?.click() : undefined,
            onOpenRoomRelaySettings: (() => {
              const sourceRoom = rooms.find(value => value.id === publication.roomId);
              return sourceRoom && can(sourceRoom, "manage") && can(sourceRoom, "read") && sourceRoom.available && sourceRoom.serviceRelay?.available && !sourceRoom.serviceRelay.enabled
                ? () => setManagedSettings({ id: sourceRoom.id, section: "relay" }) : undefined;
            })(),
            available: rooms.find(value => value.id === publication.roomId)?.available ?? false,
            subscribed: state?.subscriptions.includes(publication.id) ?? false, stream: streams.get(publication.id), inputs: channel.screenInputs.get(publication.id),
            interaction: channel.interactionsByRoom.get(publication.roomId) ?? null,
            reactions: channel.sourceReactions.get(viewSourceKey({ kind: "screen", id: publication.id })),
            input: channel.inputChannels.get(publication.id),
            sourceAudio: (() => {
              const sound = channel.sourceAudio(publication.id);
              return sound && { ...sound, busy: sound.busy || pending.has(sourceActionKey(publication.roomId, { kind: "screen", id: publication.id })),
                onChange: (settings: { level?: number; muted?: boolean }) => channel.setSourceAudio(publication.id, settings) };
            })(),
            sourceMicrophone: (() => {
              const microphone = channel.sourceMicrophone(publication.id);
              return microphone?.available ? { enabled: microphone.enabled, busy: busy("source-microphone", publication.id), canDisable: microphone.canDisable,
                disabled: !connected || pending.has(sourceActionKey(publication.roomId, { kind: "screen", id: publication.id })),
                error: sourceAction.errors.get(`microphone:${publication.id}`)?.code,
                onEnabled: (enabled: boolean) => { void sourceAction.run(`microphone:${publication.id}`, () => channel.setSourceMicrophone(publication.id, { enabled })); } } : undefined;
            })(),
            remoteControl: (() => {
              const remote = channel.remoteControls.get(publication.id);
              return remote && { ...remote, requests: remote.requests.map(request => ({ ...request,
                name: nameOfUser(state?.sessions.find(session => session.id === request.peerId)?.userId ?? request.peerId) })) };
            })(),
            unwatchPending: channel.screenUnwatchPending?.(publication.id),
            pending: busy(channel.ownedScreens.has(publication.id) ? "stop" : "watch", publication.id) || busy("retry-picture", publication.id),
          })), ...watchSources, ...waitingSources.map(source => ({ ...source, hidden: source.roomId !== stageRoom, onClose: () => closeWaiting(source.id) }))]} focusedId={focusedScreen} onFocus={id => setSourceView({ roomId, focusedId: id })} canSubscribe={connected}
            onWatch={id => { showSource(roomId, id); attemptPicture(id, () => channel.watch(id)); }} onUnwatch={id => attemptPicture(id, () => channel.unwatch(id))}
            onRetryPicture={id => attemptPicture(id, () => channel.retryPicture(id))}
            onPause={channel.setScreenPaused}
            onStop={id => { void stopScreen(roomId, id); }} onPresentation={channel.screenPresentation}
            onInputPolicy={channel.inputPolicy} onInputDecide={channel.inputDecide} onInputSimultaneous={channel.inputSimultaneous} onInputShortcut={channel.inputShortcut} />
          {roomToolOpen && room && <div ref={setReturnHome} className="c3-room-return" />}
          <div ref={mainConversationHome} className="c3-room-slot" />
        </div>
        </div>
        {voiceStreams.map(publication => <ChannelAudio key={publication.sessionId} publicationId={publication.id} stream={streams.get(publication.id)!}
          onRendering={reportVoiceRendering} onPlaybackObservation={channel.voicePlaybackObservation}
          volume={channel.listeningVolume * (channel.voicePlaybackByUser.get(publication.userId)?.volume ?? 1)} voiceContext={voiceContext}
          muted={(myVoice.find(value => value.roomId === publication.roomId)?.deafened ?? true) || (channel.voicePlaybackByUser.get(publication.userId)?.muted ?? false)}
          label={`${nameOfUser(publication.userId)} — ${nameOfRoom(publication.roomId)}`} />)}
      </section>
      <div ref={chatPanel} className="c3-chat-panel" inert={!(chatAside || mainChatOpen) || peopleCoverRoom || roomListCoversRoom || undefined}><div ref={sideConversationHome} className="c3-room-slot" /></div>
      <ChannelPeople channel={channel} roomId={roomId} onOpenRoom={openRoomChat} active={companionVisible && companionPane === "people"} onBack={togglePeople}
        inert={roomListCoversRoom} notice={peopleCoverRoom ? connectionNotice : undefined} />
      {connectionsAvailable && <ChannelConnections key={roomId} channel={channel} roomId={roomId}
        sidebar={phone ? undefined : { active: connectionsOpen && !theaterVisible && !roomListCoversRoom, close: () => {
          setCompanionChoice("none");
          ownerDocument?.getElementById("c3-connections-in-header-trigger")?.focus({ preventScroll: true });
        } }}
        triggerHome={connectionsTriggerHome} triggerId={connectionsTriggerHome ? `${connectionsTriggerHome.id}-trigger` : undefined} />}
      {/* The companion's place, where a settings sheet opened in the room docks. */}
      <div className="c3-sheet-slot" data-sheet-slot aria-hidden="true" />
      <div className="c3-room-presence" data-empty={!can(room, "read") || undefined} inert={roomListCoversRoom || peopleCoverRoom || undefined}>
        {phone && <div className="c3-presence-tools" data-tooltip-controls>{can(room, "read") && <div id="c3-connections-in-presence" ref={setConnectionsTriggerHome} />}<div ref={setToolTriggerHome} /></div>}
        <ChannelRoomTool key={JSON.stringify([state?.channel.id, self?.id])} sessionId={sessionId} title={room?.name ?? t("channel.previewPage.room")} voiceRoomName={voiceRoomName}
          returnHome={returnHome} triggerHome={toolTriggerHome} surface={toolSurface} onSurfaceChange={setToolSurface}
          caption={room ? t("channel.previewPage.roomFriends", { name: room.name }) : t("channel.previewPage.friendsInThisRoom")}
          home={{ couch: couchSlot, conversation: conversationSlot, voice: voiceSlot }}
          couch={can(room, "read") && <ChannelCouch compact={phone && visibleScreens.length >= 2} className="c3-room-company" people={state ? roomPeople(state, roomId, channel.profiles, channel) : []}
            floating={roomToolOpen} selfUserId={self?.id ?? null} session={channel.interactionsByRoom.get(roomId) ?? null}
            listening={{ users: listeningUserIds(state, sessionId, streams, roomId), controls: channel }} />}
          conversation={<>{room?.available && !can(room, "read") && <ChannelRoomEntry key={JSON.stringify([sessionId, room.id])} channel={channel} room={room} />}
            <ChannelConversation domainId={state?.channel.id} directoryVersion={state?.channel.directoryVersion} roomId={roomId} bindingId={room?.delivery?.bindingId} roomName={room?.name ?? ""} messages={channel.messagesByRoom[roomId] ?? []}
            users={state?.users ?? []} profiles={channel.profiles} queryProfiles={channel.queryProfiles} loadProfiles={channel.loadProfiles} entry={self ? { kind: "site" } : { kind: "entry" }}
            authorized={room ? can(room, "read") : undefined} canSend={connected && !!room && can(room, "read") && room.available} sending={busy("chat", roomId)} sendingMessage={channel.sendingByRoom[roomId]}
            attachments={channel.attachments} attachmentsAvailable={room?.capabilities.attachments ?? false} available={connected && !!room && can(room, "read") && room.available}
            history={channel.historyByRoom[roomId]} loadingHistory={busy("history", roomId)}
            onHistory={channel.loadHistory} onLatest={channel.loadLatestHistory}
            findUnreadMessage={room?.historyLineage ? channel.findUnreadMessage : undefined}
            onMessage={channel.loadMessage} onRead={channel.markRead} unreadAfter={channel.readByRoom[roomId]} lastMessageSeq={room?.lastMessageSeq} selfUserId={self?.id}
            onEditMessage={editChatMessage}
            onDeleteMessage={can(room, "read") ? channel.deleteMessage : undefined}
            canModerate={can(room, "moderate")} pending={channel.pending}
            historyChanges={channel.historyChangesByRoom[roomId]}
            interaction={channel.interactionsByRoom.get(roomId) ?? null}
            onSend={channel.sendMessage} onDiscardSend={channel.discardMessageRetry} floating={roomToolOpen} hidden={conversationHidden} /></>}
          voice={(!overview || hasVoiceIntent) && <ChannelVoiceDock density={voiceInTool || bar ? "bar" : roomListCompact ? "rail" : "rows"} directRoomId={voiceFocus} channel={channel} browsingRoomId={roomId}
            shortcuts={voiceShortcuts} onSettings={trigger => openPersonalSettings({ section: "audio", microphone: true, trigger })}
            joinRoom={joinVoice && <>{!bar && <div><small>{t("channel.previewPage.currentRoom")}</small><strong title={room?.name}>{room?.name}</strong></div>}{joinVoice}</>}
            renderingBySpeaker={renderingBySpeaker} onBrowse={id => { setVoiceFocus(id); openRoomChat(id); }} />} />
        <div ref={couchSlot} className="c3-room-slot" />
      </div>
    </main>
  </div>;
}
