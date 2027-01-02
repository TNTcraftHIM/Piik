import { hasPeerTransport } from "../webrtc/availability";
import { abortable } from "../lib/abort-signal";
import { ByteDelivery } from "./byte-delivery";
import { can, watchEntryURL, type ChannelRequest } from "./protocol";
import { PRODUCT_VERSION } from "./product-version";
import { ChannelMedia } from "./media";
import { ForwardingPlan } from "./forwarding-plan";
import { RoomRecovery } from "./room-recovery";
import { RoomStages } from "./room-stages";
import { RoomArchives, type ArchivedIdentity } from "./room-archives";
import { watchEntry } from "./watch-plan";
import { SourceViewing } from "./source-viewing";
import { ScreenSharing } from "./screen-sharing";
import { WatchSharing } from "./watch-sharing";
import { ChannelInput } from "./input";
import { ChannelConversation } from "./conversation";
import { roomHash, selectedRoom } from "./navigation";
import { historyProfileIds } from "./message-history";
import { otherViewerCounts, userProfile } from "./presentation";
import { type ProfileUpdate, type RemovableRoomPage, type ChannelCommand, type ChannelEvent, type ChannelPublication, type ChannelSnapshot, type ChannelTopology, type DomainSettings, type RoomSettings, type WatchActivity } from "./protocol";
import { ChannelAttachments } from "./attachments";
import { type SourceTarget, messageRemoved, type ChannelAccount, type CaptureOptions, type ChannelView, type OwnerBootstrap } from "./types";
import { BrowserHosting } from "./browser-hosting";
import type { AppHealth, ChannelApp, readAppDefaultProfile } from "./app-link";
import { AppSession } from "./app-session";
import { RoomAdmission, type InvitationRefusal } from "./room-admission";
import { actionFailureCode } from "../lib/action-failure";
import { clientRuntimePort } from "../lib/app-launch";
import type { EncodingExecution } from "../native/wire";
import { readRoomPreferences, saveRoomPreferences } from "../lib/room-preferences";
import { playbackOutput } from "../media/playback-output";
import { VoiceParticipation, type VoicePreferences } from "./voice-participation";
import { debugError, debugEvent, debugSample, registerDebugCollector } from "../lib/debug";
import { readPreferredQuality, savePreferredQuality, supportsCaptureProfile, type QualityProfile } from "../media/quality";
import { browserCaptureDevices } from "../media/capture-devices";
import { RoomReading } from "./room-reading";
import { RoomConversation } from "./room-conversation";
import { ChannelFeedback } from "./channel-feedback";
import { ChannelProfiles } from "./channel-profiles";
import { ChannelRequests, roomRequestTimeout } from "./channel-requests";
import { ChannelConnection, type JoinAttempt } from "./channel-connection";
import { listedRoom, roomsById, withoutRoomPictures } from "./routing-snapshot";
import type { BrowserVideoCodecMode } from "../webrtc/video-codec";

const credentialKey = "piik.channel.credential";
const nameKey = "piik.channel.name";

function stored(key: string, value?: string): string | null {
  try {
    if (value !== undefined) localStorage.setItem(key, value);
    return localStorage.getItem(key);
  } catch { return null; }
}

function ownerBootstrapFromLocation(): OwnerBootstrap | undefined {
  const parameters = new URLSearchParams(location.hash.slice(1));
  const launch = parameters.get("launch");
  if (launch !== null) return { key: launch, parameter: "launch" };
  const owner = parameters.get("owner");
  return owner === null ? undefined : { key: owner, parameter: "owner" };
}

function removeOwnerParameter({ parameter, key }: OwnerBootstrap): void {
  const parameters = new URLSearchParams(location.hash.slice(1));
  if (!parameter || parameters.get(parameter) !== key) return;
  const remaining = [...parameters].filter(([name, value]) => name !== parameter || value !== key);
  const hash = new URLSearchParams(remaining).toString();
  try {
    history.replaceState(history.state, "", location.pathname + location.search + (hash ? `#${hash}` : ""));
  } catch { /* The credential owns reconnect even if URL editing is unavailable. */ }
}

/** The live browser endpoint owns captures and reconnects; browsing owns neither. */
export class ChannelSession {
  constructor(account?: ChannelAccount, private readonly onInvitationRefused?: InvitationRefusal) {
    if (account) {
      this.credential = account.credential;
      this.ownerBootstrap = account.ownerBootstrap;
      this.roomId = account.roomId;
    } else if (clientRuntimePort() !== null) this.appLink.rememberLaunch();
  }

  account(): ChannelAccount {
    return { credential: this.credential, ownerBootstrap: this.ownerBootstrap, roomId: this.roomId };
  }

  /** The one entry through which every owner sends a request. It stands above the owners it is handed to. */
  private request: ChannelRequest = (command, options) => this.requests.request(command, options);
  private readonly voice = new VoiceParticipation({
    view: () => this.view,
    snapshot: () => this.roomSnapshot,
    lifetime: () => this.captureLifetime.signal,
    action: (key, work) => this.action(key, work),
    background: (key, work, stillWanted) => this.background(key, work, stillWanted),
    request: this.request,
    send: command => this.connection.send(command),
    write: command => this.connection.write(command),
    media: () => this.media,
    retained: (roomId, id) => this.recovery.retained(roomId, id, "voice"),
    withdrawLost: (error, roomId, id, keepOnFailure) => this.withdrawLostPublication(error, roomId, id, "voice", keepOnFailure),
    refresh: () => this.refreshActivity(),
    levels: roomId => this.media.voiceActivity(roomId),
    changed: () => this.patch({}),
    feedback: sound => this.feedback.voice(sound),
    microphoneFailure: error => {
      if (error !== null) this.patch({ error }, "voice-microphone");
      else this.retireFailure("voice-microphone");
    },
  });
  private readonly viewing: SourceViewing = new SourceViewing({
    view: () => this.view,
    snapshot: () => this.roomSnapshot,
    socket: () => this.connection.socket,
    app: () => this.appLink.current,
    connectApp: signal => this.connectApp(signal),
    stages: () => this.stages,
    subscribe: listener => this.subscribe(listener),
    settling: roomId => this.recovery.settling(roomId),
    action: (key, work) => this.action(key, work),
    background: (key, work, stillWanted) => this.background(key, work, stillWanted),
    pending: key => this.pendingActions.has(key),
    request: this.request,
    write: command => this.connection.write(command),
    input: () => this.input,
    media: () => this.media,
    delivery: () => this.delivery,
    lifetime: () => this.captureLifetime.signal,
    localEndpoint: (app, sessionId) => this.appLink.rememberEndpoint(app, sessionId),
    context: () => this.sessionContext(),
    connectionContext: (roomId, publicationId) => this.connectionContext(roomId, publicationId),
    retirePlayer: id => this.retireWatchPlayer(id),
    stopOwned: (id, reason) => this.watchSharing.stopResource(id, reason),
    activateOwner: (id, player) => this.watchSharing.activate(id, player),
    reconcileBytes: (id, player) => this.watchSharing.reconcileBytes(id, player),
    refreshActivity: () => this.refreshActivity(),
    browseRooms: () => this.reading.browseRooms(),
    patch: patch => this.patch(patch),
    changed: () => this.patch({}),
  });

  private view: ChannelView = {
    watchPlayers: new Map(), pagePlayer: false, externalScreenInputAvailable: false,
    screenBufferTargetMs: readRoomPreferences("screenBufferTargetMs"),
    screenBufferStatus: null,
    quality: readPreferredQuality(),
    videoCodecMode: "auto",
    encodingExecution: "auto",
    captureOptions: {},
    interactionsByRoom: new Map(),
    sourceReactions: new Map(),
    ...this.voice.preferences(),
    voicePlaybackByUser: new Map(),
    listeningVolume: readRoomPreferences("voiceListeningVolume"),
    feedbackSound: readRoomPreferences("feedbackSound"),
    appConnected: false,
    forwardingLimit: -1,
    appForwarding: null,
    browserScreenActive: false,
    ownedScreens: new Set(),
    nativeShares: [],
    localScreens: new Set(),
    state: null, sessionId: null, self: null, profiles: new Map(), connection: "connecting", messagesByRoom: {}, sendingByRoom: {}, historyChangesByRoom: {}, historyByRoom: {}, readByRoom: {},
    streams: new Map(), screenInputs: new Map(), inputChannels: new Map(), remoteControls: new Map(), error: null, roomOpenFailures: new Map(), siteURL: null, pending: new Set(),
    screenUnwatchPending: this.viewing.screenUnwatchPending,
    receiveStage: this.viewing.receiveStage,
  };
  private listeners = new Set<() => void>();
  private readonly profiles = new ChannelProfiles({
    view: () => this.view,
    request: this.request,
    beforePictures: current => {
      const timeout = this.viewing.screenStartRemaining();
      if (!timeout) return;
      // Expiry only ends the screen's priority. It is not a failed picture read.
      return this.waitForState(() => !current() || !this.viewing.screenStartRemaining(), undefined, timeout).catch(() => {});
    },
    socket: () => this.connection.socket,
    historyIds: () => [...this.reading.histories()].flatMap(history => historyProfileIds(history.loaded)),
    patch: patch => this.patch(patch),
  });
  private readonly connection: ChannelConnection = new ChannelConnection({
    view: () => this.view,
    closed: () => this.closed,
    media: () => this.media,
    request: this.request,
    canRetryJoin: ({ sent, woken }) => {
      // A restore keeps its admission across a wake. A spent launch cannot be repeated.
      if (this.ownerBootstrap || this.admission || this.provisionalCreator) return woken && this.canReplaceAttempt();
      // An anonymous Join may have made an identity that only its Welcome would name.
      return !sent || sent.identified;
    },
    connect: () => this.connect(),
    lost: () => {
      this.appLink.retireDefaultAdoption(false);
      this.rejectRequests("disconnected");
      if (this.roomSnapshot) this.roomSnapshot = withoutRoomPictures(this.roomSnapshot);
      this.patch({ connection: "reconnecting", state: this.projectState() });
      this.beginRecovery();
    },
    replaced: () => {
      this.appLink.retireDefaultAdoption(false);
      this.rejectRequests("disconnected");
      this.beginRecovery();
    },
    close: error => this.closeConnection(error),
    patch: patch => this.patch(patch),
  });
  private readonly forwarding = new ForwardingPlan({
    view: () => this.view,
    snapshot: () => this.roomSnapshot,
    app: () => this.appLink.current,
    closed: () => this.closed,
    settling: roomId => this.recovery.settling(roomId),
    forwardingBudget: () => this.conversation.forwardingBudget(),
    limitedCopies: () => this.conversation.limitedCopies(),
    media: () => this.media,
    delivery: () => this.delivery,
    attachments: () => this.attachments,
    send: command => this.connection.send(command),
    write: command => this.connection.write(command),
    action: (key, work) => this.action(key, work),
    planned: () => this.screens.restorePreviews(),
    patch: patch => this.patch(patch),
  });
  /** The authority's last state as it came. What the page shows is always worked out from it. */
  private roomSnapshot: ChannelSnapshot | undefined;
  private readonly recovery = new RoomRecovery({
    view: () => this.view,
    downloads: () => this.attachments,
    snapshot: () => this.roomSnapshot,
    socket: () => this.connection.socket,
    subscribe: listener => this.subscribe(listener),
    expired: ids => {
      this.retireReadmissions(ids);
      this.forwarding.reapply();
      // The room page derives its waiting tiles from the projected state.
      return this.projectState();
    },
    patch: patch => {
      const state = patch.state;
      if (!state) return this.patch(patch);
      // A missing room can leave the page on the recovery timer without another channel snapshot.
      const readable = new Set(state.channel.rooms.filter(room => can(room, "read")).map(room => room.id));
      const canRead = (id: string) => readable.has(id);
      const dropped = this.reading.dropReaders(id => !canRead(id));
      this.chat.update(state, canRead);
      this.patch({ ...patch, ...this.chat.historyView(dropped),
        readByRoom: Object.fromEntries(Object.entries(this.view.readByRoom).filter(([id]) => canRead(id))) });
    },
  });
  /** A restored identity's admission, which every attempt to connect carries until a Welcome settles it. */
  private admission?: (event: Extract<ChannelEvent, { type: "welcome" }>) => string | undefined;
  private closed = true;
  private provisionalCreator?: string;
  private releaseDebug?: () => void;
  private readonly feedback = new ChannelFeedback({
    view: () => this.view,
    closed: () => this.closed,
    roomId: () => this.roomId,
    voiceJoined: roomId => this.voice.joined(roomId),
    messageAuthor: (roomId, target) => {
      const message = this.reading.history(roomId)?.find(target.messageSeq);
      return message?.id === target.messageId ? message?.userId : undefined;
    },
    reactionUser: (source, roomId) => this.chat.reactionSource(source, roomId)?.userId,
    patch: patch => this.patch(patch),
  });
  private credential = stored(credentialKey) ?? undefined;
  private rejectedCredential?: string;
  private ownerBootstrap = ownerBootstrapFromLocation();
  private roomId = selectedRoom();
  private readonly requests: ChannelRequests = new ChannelRequests({
    view: () => this.view,
    socket: () => this.connection.socket,
    answersEveryRequest: () => this.connection.answersEveryRequest,
    reading: () => this.reading,
    conversation: () => this.conversation,
    write: command => this.connection.write(command),
  });
  private readonly hosting = new BrowserHosting({
    // The channel's own list decides what may be hosted. The page can still show a room that is no longer on it.
    view: () => ({ ...this.view, state: this.roomSnapshot ?? null }),
    socket: () => this.connection.socket,
    request: this.request,
    write: command => this.connection.write(command),
    report: error => this.patch({ error }),
    restoreChanged: () => this.patch({}),
    failures: roomOpenFailures => this.patch({ roomOpenFailures }),
  });
  private readonly appLink: AppSession = new AppSession({
    view: () => this.view,
    snapshot: () => this.roomSnapshot,
    socket: () => this.connection.socket,
    credential: () => this.credential,
    closed: () => this.closed,
    connectApp: (signal, verified) => this.connectApp(signal, verified),
    forwarding: () => this.forwarding,
    screens: () => this.screens,
    stages: () => this.stages,
    voiceJoined: () => this.voice.joined(),
    media: () => this.media,
    action: (key, work) => this.action(key, work),
    pending: key => this.pendingActions.has(key),
    until: (ready, signal) => this.waitForState(ready, signal),
    request: this.request,
    context: () => this.sessionContext(),
    connectionContext: (roomId, publicationId) => this.connectionContext(roomId, publicationId),
    patch: patch => this.patch(patch),
    changed: () => this.patch({}),
  });
  private readonly roomAdmission: RoomAdmission = new RoomAdmission({
    view: () => this.view,
    closed: () => this.closed,
    socket: () => this.connection.socket,
    app: () => this.appLink.current,
    credentialStored: () => !!this.credential && stored(credentialKey) === this.credential,
    recovery: () => this.recovery,
    hosting: () => this.hosting,
    action: (key, work) => this.action(key, work),
    background: (key, work, stillWanted) => this.background(key, work, stillWanted),
    pending: key => this.pendingActions.has(key),
    until: (ready, signal) => this.waitForState(ready, signal, null),
    request: this.request,
    write: command => this.connection.write(command),
    context: () => this.sessionContext(),
    stale: check => this.abortWhenStale(check),
    stopUnwantedBrowse: roomId => this.reading.stopUnwanted(roomId),
    refused: (roomId, key) => this.onInvitationRefused?.(roomId, key),
    patch: patch => this.patch(patch),
  });
  private historyOwner: string | undefined;
  private readonly reading: RoomReading = new RoomReading({
    view: () => this.view,
    socket: () => this.connection.socket,
    roomId: () => this.roomId,
    historyOwner: () => this.historyOwner,
    stages: () => this.stages,
    viewing: () => this.viewing,
    voiceJoined: roomId => this.voice.joined(roomId),
    action: (key, work) => this.action(key, work),
    background: (key, work, stillWanted) => this.background(key, work, stillWanted),
    pending: key => this.pendingActions.has(key),
    request: this.request,
    requests: () => this.requests,
    write: command => this.connection.write(command),
    conversation: () => this.conversation,
    feedback: (roomId, event) => this.feedback.interaction(roomId, event),
    applyPage: (roomId, history, page) => this.chat.applyPage(roomId, history, page),
    sourceReactions: (roomId, snapshot) => this.chat.applySourceReactions(roomId, snapshot),
    pictures: roomId => this.attachments.pictures(roomId),
    historyView: roomIds => this.chat.historyView(roomIds),
    patch: patch => this.patch(patch),
  });
  private readonly chat: RoomConversation = new RoomConversation({
    view: () => this.view,
    socket: () => this.connection.socket,
    closed: () => this.closed,
    reading: () => this.reading,
    attachments: () => this.attachments,
    action: (key, work) => this.action(key, work),
    background: (key, work, stillWanted) => this.background(key, work, stillWanted),
    request: this.request,
    requests: () => this.requests,
    stale: check => this.abortWhenStale(check),
    loadProfiles: ids => this.profileNames(ids),
    patch: patch => this.patch(patch),
    changed: () => this.patch({}),
  });
  private readonly screens: ScreenSharing = new ScreenSharing({
    view: () => this.view,
    snapshot: () => this.roomSnapshot,
    app: () => this.appLink.current,
    closed: () => this.closed,
    connectApp: signal => this.connectApp(signal),
    stages: () => this.stages,
    viewing: () => this.viewing,
    watch: (id, roomId, signal) => this.watch(id, roomId, signal),
    retirePlayer: (id, reason) => this.retireWatchPlayer(id, reason),
    action: (key, work) => this.action(key, work),
    background: (key, work, stillWanted) => this.background(key, work, stillWanted),
    pending: key => this.pendingActions.has(key),
    request: this.request,
    send: command => this.connection.send(command),
    subscribe: listener => this.subscribe(listener),
    lifetime: () => this.captureLifetime.signal,
    localEndpoint: (app, sessionId) => this.appLink.rememberEndpoint(app, sessionId),
    withdrawLost: (error, roomId, id) => this.withdrawLostPublication(error, roomId, id, "screen"),
    refreshActivity: () => this.refreshActivity(),
    patch: patch => this.patch(patch),
    changed: () => this.patch({}),
  });
  private readonly watchSharing: WatchSharing = new WatchSharing({
    view: () => this.view,
    snapshot: () => this.roomSnapshot,
    socket: () => this.connection.socket,
    app: () => this.appLink.current,
    connectApp: signal => this.connectApp(signal),
    stages: () => this.stages,
    viewing: () => this.viewing,
    screens: () => this.screens,
    recovery: () => this.recovery,
    action: (key, work) => this.action(key, work),
    pending: key => this.pendingActions.has(key),
    until: (ready, signal) => this.waitForState(ready, signal),
    request: this.request,
    send: command => this.connection.send(command),
    subscribe: listener => this.subscribe(listener),
    retirePlayer: (id, reason) => this.retireWatchPlayer(id, reason),
    refreshActivity: () => this.refreshActivity(),
    browseRooms: () => this.reading.browseRooms(),
    report: error => this.reportFailure(error),
    changed: () => this.patch({}),
  });
  private captureLifetime = new AbortController();
  private readonly pendingActions = new Set<string>();
  private restoringRooms?: { current(): boolean; retry?: boolean; timer?: ReturnType<typeof setTimeout> };
  private readonly stages = new RoomStages({
    view: () => this.view,
    snapshot: () => this.roomSnapshot,
    socket: () => this.connection.socket,
    app: () => this.appLink.current,
    media: () => this.media,
    request: this.request,
    remember: edit => this.setQuality("picture" in edit
      ? { ...edit.picture, maxAudioBitrate: this.view.quality.maxAudioBitrate }
      : { ...this.view.quality, maxAudioBitrate: edit.audioBitrate }),
    retire: (id, expected, roomId) => this.screens.retirePublication(id, expected, roomId),
    changed: () => this.patch({}),
  });
  private conversation = new ChannelConversation({
    context: () => ({ sessionId: this.view.sessionId, state: this.view.state, connected: this.view.connection === "connected", socket: this.connection.socket }),
    host: roomId => this.hosting.host(roomId),
    loaded: () => {
      this.forwarding.rulesLoaded();
      if (this.view.pending.has("chat")) this.patch({});
    },
    failed: error => {
      debugError("channel", "room-runtime-failed", error);
      const unsupported = typeof WebAssembly === "undefined" || error instanceof WebAssembly.CompileError;
      this.closeConnection(unsupported ? "webassembly_unavailable" : "room_runtime_unavailable");
    },
    pending: (requestId, bindingId) => this.requests.waiting(requestId)?.bindingId === bindingId
      || this.reading.awaitsInteraction(requestId, bindingId),
    send: (packet, requestId, recipients) => {
      if (this.view.connection !== "connected" || this.connection.socket?.readyState !== WebSocket.OPEN) throw new Error("disconnected");
      this.connection.write(recipients ? { type: "conversation_fanout", packet, recipients } : { type: "conversation", packet, requestId });
    },
    reply: reply => this.chat.receive(reply),
    projection: (roomId, output) => this.connection.write({ type: "host_output", roomId, output }),
  });
  private input = new ChannelInput({
    context: () => ({ sessionId: this.view.sessionId, state: this.view.state,
      connected: this.view.connection === "connected" && this.connection.socket?.readyState === WebSocket.OPEN }),
    register: command => this.request(command),
    send: (peer, frame) => this.media.sendInput(peer, frame),
    changed: inputChannels => this.patch({ inputChannels }),
  });
  private media = new ChannelMedia(command => {
    this.connection.send(command);
    this.forwarding.flowReady(command);
  }, (streams, screenInputs) => {
    this.viewing.updateScreenInputs(streams.keys());
    this.patch({ streams, screenInputs });
  },
    (peer, kind, data) => kind === "chunk" ? this.delivery.chunk(peer, data as Uint8Array) : this.delivery.control(peer, data as string),
    (peer, ready, canCancel) => { this.delivery.lane(peer, ready, canCancel); this.attachments.peerState(peer); },
    (pair, channel) => this.input.setChannel(pair, channel), { target: () => this.view.screenBufferTargetMs,
      isLocalScreen: id => this.view.localScreens.has(id),
      changed: screenBufferStatus => { if (screenBufferStatus !== this.view.screenBufferStatus) this.patch({ screenBufferStatus }); } },
    () => this.appLink.current?.connected ? this.appLink.current : undefined);
  voicePlaybackObservation = this.media.voicePlaybackObservation.bind(this.media);
  private delivery: ByteDelivery = new ByteDelivery({
    send: (peer, kind, data, labels, control) => this.media.sendData(peer, kind, data, labels, control),
    drop: (peer, label) => this.media.cancelChunks(peer, label),
  }, {
    watchFile: (roomId, id, resourceId) => this.watchSharing.file(roomId, id, resourceId),
    read: (key, offset, length) => this.attachments.read(key, offset, length),
    write: (key, offset, bytes) => this.attachments.write(key, offset, bytes),
    complete: key => this.attachments.complete(key),
    failed: (key, code) => this.attachments.failed(key, code),
  });
  readonly attachments = new ChannelAttachments(command => this.request(command).catch(error => {
    if (command.type === "observe_files" && error instanceof Error && error.message === "control_frame_too_large") this.reportFailure(error);
    throw error;
  }), this.delivery,
    key => messageRemoved(this.reading.history(key.roomId)?.changes, key.messageSeq),
    key => this.reading.history(key.roomId)?.find(key.messageSeq),
    (peer, roomId) => this.media.fileDataReady(peer, roomId),
    (roomId, seq, signal) => this.reading.readPictures(roomId, seq, signal));
  /** Not private: a restore as the room's creator installs the room through the next session's archives. */
  readonly archives = new RoomArchives({
    view: () => this.view,
    app: () => this.appLink.current,
    credential: () => this.credential,
    context: () => this.sessionContext(),
    stale: check => this.abortWhenStale(check),
    until: ready => this.waitForState(ready),
    action: (key, work) => this.action(key, work),
    request: this.request,
    hosting: () => this.hosting,
    attachments: () => this.attachments,
    conversation: () => this.conversation,
    browse: roomId => this.browse(roomId),
    reading: roomId => this.reading.get(roomId)?.ready,
    allocateRoom: (settings, mode) => this.roomAdmission.allocate(settings, mode),
    loadProfiles: ids => this.profileNames(ids),
    lifetime: () => this.captureLifetime.signal,
  });

  getSnapshot = (): ChannelView => this.view;
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  setScreenBufferTarget = (target: number | null): void => {
    saveRoomPreferences({ screenBufferTargetMs: target });
    if (target !== this.view.screenBufferTargetMs) {
      debugEvent("channel", "screen-buffer-target-changed", { sessionId: this.view.sessionId, targetMs: target });
    }
    this.patch({ screenBufferTargetMs: target });
    this.media.refreshScreenBufferTarget();
  };
  loadRemovableRooms = async (after?: string, signal?: AbortSignal): Promise<RemovableRoomPage> => {
    const current = this.sessionContext();
    if (this.view.state?.channel.removableRoomCount === undefined) throw new Error("forbidden");
    const { type: _type, roomId: _room, ...page } = await this.request({ type: "removable_rooms", after }, { signal });
    current();
    if (this.view.state?.channel.removableRoomCount === undefined) throw new Error("forbidden");
    return page;
  };
  queryProfiles = this.profiles.query;
  loadProfiles = this.profiles.load;
  profileNames = this.profiles.names;
  screenPlaybackError = this.viewing.playbackError;
  sourceSound = this.viewing.sound;
  setSourceSound = this.viewing.setSound;
  screenPreviewFailure = this.screens.previewFailure;
  clearScreenPreviewFailure = this.screens.clearPreviewFailure;
  screenPresentation = this.viewing.presentation;
  setQuality = (profile: QualityProfile): void => {
    if (!supportsCaptureProfile(profile)) throw new Error("capture_quality_unsupported");
    savePreferredQuality(profile);
    this.patch({ quality: profile });
  };
  setEncodingExecution = (encodingExecution: EncodingExecution): void => {
    if (this.view.videoCodecMode !== "auto") this.patch({ encodingExecution });
  };
  setCaptureOptions = (change: CaptureOptions): void => { this.patch({ captureOptions: { ...this.view.captureOptions, ...change } }); };

  setVideoCodecMode = (videoCodecMode: BrowserVideoCodecMode): void => {
    if (videoCodecMode !== this.view.videoCodecMode) this.patch({ videoCodecMode, encodingExecution: "auto" });
  };

  // Only a fresh guest may create another member by repeating an unanswered Join.
  private get guestJoinSentAt(): number | undefined {
    if (!this.ownerBootstrap && !this.admission && !this.provisionalCreator) return this.connection.anonymousJoinSentAt;
  }

  private patch(patch: Partial<Omit<ChannelView, keyof VoicePreferences>>, failedWork?: string): void {
    if ("error" in patch) this.failedWork = failedWork;
    const { browserScreenActive, recoveringShares, endedShareRooms, ownedScreens: stageScreens, pending: stagePending } = this.stages.viewSlice();
    const ownedScreens = new Set([...this.appLink.current?.screens ?? [], ...stageScreens]);
    const nextPending = new Set([...this.pendingActions, ...stagePending]);
    // Browsing precedes the first page. It must not acquire the history action lock.
    const browsing = this.reading.initialBrowse;
    if (browsing && (patch.connection ?? this.view.connection) === "connected") nextPending.add(`browse:${browsing}`);
    if (this.restoringRooms?.current()) {
      if (this.hosting.restoreFailure) nextPending.add("restore-rooms");
      const channel = this.roomSnapshot?.channel;
      if (this.restoringRooms.timer !== undefined && channel?.hostingMode === "lightweight") for (const room of channel.rooms) {
        if (!room.available && room.creatorId === this.view.self?.id) nextPending.add(`reopen:${room.id}`);
      }
    }
    // While the runtime loads, keep the next draft in its composer until the first send can leave.
    if (this.conversation.loading && this.chat.hasSends) nextPending.add("chat");
    const pending = nextPending.size === this.view.pending.size && [...nextPending].every(key => this.view.pending.has(key))
      ? this.view.pending : nextPending;
    const localScreens = new Set(ownedScreens);
    for (const publication of (patch.state ?? this.view.state)?.publications ?? []) {
      if (publication.kind === "screen" && this.appLink.isLocalEndpoint(publication.sessionId)) localScreens.add(publication.id);
    }
    this.viewing.updateScreenInputs(localScreens);
    const previousRemoteControls = this.view.remoteControls;
    const remoteControls = new Map([...(patch.remoteControls ?? this.view.remoteControls)].filter(([id]) => ownedScreens.has(id)));
    const state = "state" in patch ? patch.state : this.view.state;
    this.view = { ...this.view, ...patch, ...this.voice.preferences(), guestJoinSentAt: this.guestJoinSentAt,
      ...this.screens.viewSlice(),
      ...this.viewing.viewSlice(state),
      hostingRestoreFailure: this.hosting.restoreFailure, pending, ...this.chat.viewSlice(), watchPlayers: new Map(this.stages.players()), pendingOwnedWatches: this.watchSharing.pendingOwned(),
      ...this.appLink.viewSlice(state), browserScreenActive, recoveringShares, endedShareRooms,
      endedVoiceRooms: new Set(this.voice.endedRooms), ownedScreens, localScreens, remoteControls };
    if (patch.remoteControls || remoteControls.size !== previousRemoteControls.size) {
      this.feedback.remoteControlsDelta(previousRemoteControls, remoteControls);
    }
    for (const listener of this.listeners) listener();
  }

  start = (): void => {
    if (this.closed) this.connect();
  };

  setFeedbackSound = this.feedback.setSound;
  previewFeedbackSound = this.feedback.preview;
  setFeedbackClip = this.feedback.setClip;
  setConversationPopout = this.feedback.setPopout;

  private connect(): void {
    if (this.ownerBootstrap?.launch === "sent") {
      this.refuseLaunch(this.ownerBootstrap);
      return;
    }
    const firstConnection = this.closed;
    if (firstConnection) {
      this.closed = false;
      this.media.prepareStandby();
      this.feedback.open();
    }
    this.releaseDebug ??= registerDebugCollector("channel", () => {
      const { state, sessionId } = this.view;
      debugSample("channel", "session-snapshot", () => ({
        sessionId, connection: this.view.connection, error: this.view.error, receivedProjection: !!state,
        socketBufferedBytes: this.connection.socket?.bufferedAmount, awaitingWelcome: this.connection.diagnosticState(),
        retainedWatchPlayers: [...this.stages.players()].flatMap(([activityId, player]) => {
          if (!this.stages.get(player.roomId)?.watchReadmission(player)
            || state?.watchActivities.some(activity => activity.id === activityId)) return [];
          return [{ activityId, roomId: player.roomId, phase: "awaiting-readmission", player: player.diagnosticState }];
        }),
        roomOpenFailures: [...this.view.roomOpenFailures].map(([roomId, reason]) => ({ roomId, reason })),
        hostingRestoreFailure: this.view.hostingRestoreFailure ?? null,
        pendingActions: [...this.view.pending].map(key => key.split(":", 1)[0]),
        requests: this.requests.diagnosticState(),
      }));
      if (!state || !sessionId) return;
      const endpoints = new Map(state.sessions.map(session => [session.id, session.userId]));
      debugSample("channel", "media-snapshot", () => ({ sessionId, connection: this.view.connection,
        screenBufferTargetMs: this.view.screenBufferTargetMs, screenBufferStatus: this.view.screenBufferStatus,
        ...this.appLink.diagnosticState(),
        sessions: state.sessions.map(({ id, userId, online, helperSessionId }) => ({ id, userId, online, helperSessionId: helperSessionId ?? null })),
        input: this.input.diagnosticState(),
        fileRequests: this.attachments.diagnosticState(),
        byteReads: this.delivery.diagnosticReads(),
        files: state.files.map(({ roomId, messageSeq, attachment, sourceId, upstream, downstream, receiving }) => ({
          roomId, messageSeq, attachmentId: attachment.id, size: attachment.size, sourceId, upstream, downstream, receiving,
        })),
        voiceIntent: this.voice.diagnosticState(),
        voiceInput: { deviceSelection: this.view.voiceInput.deviceId ? "explicit" : "default",
          processing: this.view.voiceInput.processing,
          transmission: this.view.voiceTransmission.mode, listeningVolume: this.view.listeningVolume,
          outputSelection: playbackOutput.selected ? "explicit" : "default", outputFailed: playbackOutput.failed },
        browserCaptures: this.stages.diagnosticState(),
        voiceCaptures: this.voice.captures(),
        voice: state.voice.map(({ sessionId, roomId, muted, deafened }) => ({ sessionId, roomId, muted, deafened })),
        watchActivities: state.watchActivities.map(activity => {
          const stage = this.stages.get(activity.roomId);
          const player = stage?.watch(activity.id), candidate = stage?.candidate(activity.id);
          const plan = state.watchBytes.find(value => value.activityId === activity.id);
          return { roomId: activity.roomId, activityId: activity.id, publisherSessionId: activity.sessionId,
            viewers: activity.viewers.map(({ sessionId, state }) => ({ sessionId, state })),
            byteSource: activity.byteSource ?? null, sourceKind: activity.source.kind, byteFormat: activity.byteSource?.format ?? null,
            directMediaAvailable: activity.source.kind === "media" || !!activity.source.mediaUrl,
            timeline: activity.playback.timeline, waitingForReplacement: this.viewing.waitingFor(activity.id),
            subscriptionMode: state.watchSubscriptions.find(value => value.id === activity.id)?.mode ?? null,
            peerPlan: plan ? { receiving: plan.receiving, upstream: plan.upstream, downstream: plan.downstream, hasUpstream: plan.upstream !== null } : null,
            player: player?.diagnosticState ?? null,
            preparingPlayer: candidate && candidate !== player ? candidate.diagnosticState : null };
        }),
        helperSessionId: state.sessions.find(endpoint => endpoint.id === sessionId)?.helperSessionId ?? null,
        subscriptions: state.subscriptions,
        publications: state.publications.map(publication => ({
          id: publication.id, roomId: publication.roomId, sessionId: publication.sessionId, kind: publication.kind, paused: publication.paused,
          ...(publication.kind === "screen" && { sourceKind: publication.source.kind, requestedVideo: publication.videoSettings,
            localSource: this.view.localScreens.has(publication.id), otherViewers: otherViewerCounts(endpoints, publication) }),
        })),
        rooms: state.channel.rooms.filter(room => can(room, "read")).map(room => ({ roomId: room.id, bindingId: room.delivery?.bindingId ?? null, writerSessionId: room.delivery?.hostSessionId ?? null })),
        pairs: state.pairs.map(({ id, peerId, rooms, incoming, outgoing }) => ({ pairId: id, peerId, rooms, incoming, outgoing })),
      }));
    });
    // A page joins at once; whatever needs the runtime waits for the runtime before its own clock starts.
    this.conversation.initialize();
    // Overlap the first App profile read with the socket handshake.
    // A retry skips it so a slow App cannot exhaust another first-frame deadline.
    const port = firstConnection && !this.credential && !this.view.sessionId && !stored(nameKey) ? clientRuntimePort() : null;
    const profile = port === null ? undefined : this.appLink.joinProfile(port);
    this.connection.open(() => this.joinAttempt(profile));
  }

  /** A failed launch can recover a saved identity, never create a guest.
   *  Keep the link until Welcome so a reload retains the same constraint. */
  private refuseLaunch(bootstrap: OwnerBootstrap): void {
    if (this.credential) bootstrap.launch = "recovering";
    this.closeConnection("launch_unconfirmed");
  }

  /** The join a new socket sends, from the identity this page holds as the socket is created, and the gate its
   *  Welcome passes before the session takes it. */
  private joinAttempt(profile: ReturnType<typeof readAppDefaultProfile> | undefined): JoinAttempt {
    const credential = this.credential;
    const savedName = stored(nameKey) ?? "";
    let sentBootstrap: OwnerBootstrap | undefined;
    return {
      open: async current => {
        try {
          const defaults = profile && !credential && !savedName ? await profile : null;
          if (!current()) return;
          const joinName = defaults?.name ?? savedName, joinAvatar = defaults?.avatar ?? undefined;
          sentBootstrap = this.ownerBootstrap?.launch === "recovering" ? undefined : this.ownerBootstrap;
          this.appLink.joining(!credential && !sentBootstrap && !this.view.sessionId && !joinName && !joinAvatar);
          const sent = this.connection.write({ type: "join", ...PRODUCT_VERSION, canUsePeerTransport: hasPeerTransport(), canForwardStrictVideo: true, canPatchState: true, canPageRoomRemovals: true,
            name: joinName, ...(joinAvatar ? { avatar: joinAvatar } : {}), credential, ownerKey: sentBootstrap?.key, sessionId: this.view.sessionId ?? undefined });
          if (sent && sentBootstrap?.parameter === "launch") sentBootstrap.launch = "sent";
          const waiting = sent && current() && this.connection.diagnosticState();
          if (waiting) debugEvent("channel", "connection-join-sent", { waitedMs: waiting.waitedMs });
          if (waiting && this.guestJoinSentAt !== undefined) this.patch({});
        } catch (error) {
          if (current()) {
            debugError("channel", "join-initialization-failed", error);
            this.closeConnection(error instanceof Error ? error.message : "disconnected");
          }
        }
      },
      receive: (event, wireBytes) => {
        if (event.type === "error" && event.code === "invalid_credential" && credential !== undefined
          && this.view.connection !== "connected" && !this.admission) {
          if (this.ownerBootstrap?.launch) {
            this.credential = undefined;
            this.ownerBootstrap.launch = "sent";
            this.closeConnection("launch_unconfirmed");
            return false;
          }
          this.close();
          this.rejectedCredential = credential;
          this.credential = undefined;
          this.ownerBootstrap = undefined;
          this.connect();
          return false;
        }
        if (event.type === "welcome") {
          const restored = sentBootstrap?.restoredOwner;
          if (restored && (event.state.channel.id !== restored.domainId || event.state.channel.ownerId !== restored.userId
            || event.state.sessions.find(value => value.id === event.sessionId)?.userId !== restored.userId)) {
            this.closeConnection("domain_restored_connection_failed");
            return false;
          }
          const admission = this.admission;
          this.admission = undefined;
          const skipRoom = admission?.(event);
          if (this.ownerBootstrap?.launch === "recovering") {
            removeOwnerParameter(this.ownerBootstrap);
            this.ownerBootstrap = undefined;
          }
          const bootstrap = sentBootstrap;
          sentBootstrap = undefined;
          this.receive(event, wireBytes, skipRoom, bootstrap);
          return true;
        }
        this.receive(event, wireBytes);
        return false;
      },
    };
  }

  private receive(event: ChannelEvent, wireBytes: number, skipRestoreRoom?: string, bootstrap?: OwnerBootstrap): void {
    if (event.type === "welcome") {
      const resumed = this.view.sessionId === event.sessionId;
      debugEvent("channel", "connected", { sessionId: event.sessionId, resumed });
      const identityKey = JSON.stringify([event.state.channel.id, event.selfProfile.id]);
      const readmit = !!this.view.sessionId && !resumed && this.historyOwner === identityKey;
      // A fresh session can arrive before a private room's writer registers, so the page goes on showing the rooms it could read.
      const previousView = readmit ? this.view.state : null;
      if (this.view.sessionId && !resumed) this.releaseSessionResources(readmit);
      if (this.historyOwner !== undefined && this.historyOwner !== identityKey) this.appLink.release();
      if (!resumed) this.hosting.release();
      const owner = event.state.sessions.find(session => session.id === event.sessionId)?.userId === event.state.channel.ownerId;
      const previous = this.credential ?? this.rejectedCredential ?? null;
      const replace = (bootstrap && owner) || (event.credential !== previous && stored(credentialKey) === previous);
      this.credential = event.credential;
      this.rejectedCredential = undefined;
      const saved = !this.provisionalCreator && replace && stored(credentialKey, event.credential) === event.credential;
      if (bootstrap && owner) {
        this.ownerBootstrap = undefined;
        // A manual Server link still provides admission on reload if storage failed.
        if (saved || bootstrap.parameter === "launch") removeOwnerParameter(bootstrap);
      }
      const restoredProfiles = this.profiles.welcome(event.selfProfile, event.state.users, this.historyOwner === identityKey);
      const forwardingLimit = this.forwarding.admit(identityKey, resumed);
      if (this.historyOwner !== undefined && this.historyOwner !== identityKey) {
        this.roomAdmission.identityChanged();
        this.chat.discardRetries();
        const removed = this.reading.identityChanged();
        this.patch({ ...this.chat.historyView(removed), readByRoom: {}, sourceReactions: new Map() });
      }
      if (this.historyOwner !== identityKey) {
        this.patch({ voicePlaybackByUser: new Map(Object.entries(readRoomPreferences("voicePlaybackByIdentity")[identityKey] ?? {})) });
      }
      this.historyOwner = identityKey;
      this.reading.restoreLastRoom(identityKey);
      if (bootstrap || event.selfProfile.name !== "" || event.selfProfile.avatar !== null) {
        this.appLink.retireDefaultAdoption();
      }
      this.patch({ sessionId: event.sessionId, self: event.selfProfile, profiles: restoredProfiles, connection: "connected",
        error: null, siteURL: this.siteURL(event.state), forwardingLimit });
      for (const room of event.state.channel.rooms) if (room.reading) this.reading.browsing(room.id);
      this.stages.retireJoiningCandidates();
      this.applyState(event.state, true, previousView);
      if (readmit) this.readmit();
      this.appLink.syncHelper();
      void this.resumeWatches();
      void this.restoreRooms(skipRestoreRoom);
      if (resumed) {
        this.connection.resync();
        this.attachments.resume();
        this.reconcileLocalMedia(event.state);
        this.viewing.resumed(event.state);
      }
      this.browse(this.roomId);
      if (!skipRestoreRoom) void this.roomAdmission.accept().catch(() => {});
      if (bootstrap?.restoredOwner && !saved) this.patch({ error: "backup_identity_not_saved" });
    } else if (event.type === "conversation") {
      void this.conversation.receive(event.packet).catch((error: unknown) => {
        // The connection went while the packet was handled: ordinary at a reconnect.
        if (error instanceof Error && error.message === "disconnected") return;
        const { requestId, roomId, bindingId } = event.packet;
        debugError("channel", "conversation-receive-failed", error, { requestId, roomId, bindingId });
      });
    } else if (event.type === "host_bound") this.hosting.bound(event.roomId, event.bindingId);
    else if (event.type === "host_input") this.hosting.input(event.roomId, event.input);
    else if (event.type === "reply") {
      const { requestId, roomId, result } = event;
      this.forwarding.capacityReply(requestId);
      if (!this.requests.receive(event)) {
        if (result.type === "room_created" && this.view.state?.channel.hostingMode === "lightweight") {
          this.connection.write({ type: "cancel_room_creation", roomId: result.room.id });
        }
        if (result.type === "error" || result.type === "unknown_outcome") this.reading.undelivered(requestId, roomId);
      }
    } else if (event.type === "state") this.applyState(event.state);
    else if (event.type === "signal") {
      if (event.payload?.resync) this.connection.peerResumed(event.pairId);
      if (event.payload !== null) this.media.signal(event.pairId, event.payload, wireBytes);
    } else if (event.type === "error") {
      if (event.code === "invalid_owner_key" && this.ownerBootstrap?.launch === "sent") this.refuseLaunch(this.ownerBootstrap);
      else if (this.view.connection !== "connected" || event.code === "invalid_credential") {
        this.closeConnection(event.code);
      } else if (event.code === "directory_storage_failed") this.patch({ error: event.code });
      // Tracked actions have their own replies. A background refusal cannot diagnose the page.
      else debugEvent("channel", "background-refusal", { code: event.code });
    }
  }

  private applyState(state: ChannelSnapshot, restoring = false, priorView: ChannelSnapshot | null = null): void {
    const sessionId = this.view.sessionId;
    if (!sessionId) return;
    const previous = this.roomSnapshot;
    const sameChannel = !previous || previous.channel.id === state.channel.id;
    const priorRooms = priorView?.channel.rooms;
    const shownView = previous && sameChannel ? this.view.state : priorView, shown = shownView?.channel.rooms;
    this.forwarding.forgetDeselected(previous, state);
    this.roomSnapshot = state;
    const rooms = roomsById(state.channel.rooms);
    const prior = previous && roomsById(previous.channel.rooms);
    const { lost, retired, recoveringRooms, answered } = this.recovery.update(rooms, prior, sessionId, priorRooms);
    if (lost.size) this.keepLocal(previous, sessionId, lost);
    if (retired.size) {
      const stopped = this.retireReadmissions(retired);
      if (stopped.some(id => rooms.get(id)?.available && !rooms.get(id)?.unanswered && !can(rooms.get(id), "read")))
        this.reportFailure(new Error("room_access_lost"));
    }
    this.screens.update(state);
    this.stages.reconcileAvailability(state);
    const refreshHelper = this.appLink.update(state, previous, restoring);
    this.viewing.withdrawUnplayed(state, previous, restoring, sessionId);
    const own = state.sessions.find(session => session.id === sessionId);
    const userId = own?.userId;
    this.stages.reconcileBrowsers(state.publications);
    this.voice.update(state);
    if (!restoring && previous && previous.channel.id === state.channel.id) {
      this.feedback.voiceDelta(previous, state, sessionId);
    }
    const successors = this.viewing.update(state, previous, restoring);
    this.stages.reconcileWatches(state, previous, restoring, (id, player) => this.viewing.keeps(id, player, state));
    const visible = this.projectActivity(state, shownView, previous);
    const readByRoom = this.reading.projectMarkers(visible, userId);
    // The channel can route an unpublish only once the writer has projected its ID.
    if (!restoring && previous) {
      for (const { id, sessionId: owner } of state.publications) {
        if (owner === sessionId && !visible.publications.some(p => p.id === id) && !previous.publications.some(p => p.id === id))
          this.connection.write({ type: "unpublish", publicationId: id });
      }
    }
    const listed = visible.channel.rooms;
    const readable = listed === state.channel.rooms && rooms.size === listed.length ? undefined
      : new Set(listed.filter(room => can(room, "read")).map(room => room.id));
    const canRead = (id: string) => sameChannel && (readable ? readable.has(id) : can(rooms.get(id), "read"));
    this.reading.update(state.channel.rooms, sameChannel);
    this.roomAdmission.update(state.channel.rooms, previous?.channel.rooms, sameChannel, restoring);
    const freshBindings = this.reading.rebind(state, prior);
    this.requests.update(state);
    const replaced = this.reading.replaced(rooms);
    for (const id of replaced) this.attachments.retirePictures(id);
    const dropped = this.reading.dropReaders(id => !canRead(id) || replaced.has(id));
    this.chat.update(state, canRead);
    const revokedRoom = !restoring && sameChannel && shown?.some(room => can(room, "read") && !canRead(room.id));
    const updatedProfiles = this.profiles.update(state, revokedRoom, userId);
    const profiles = updatedProfiles ?? this.view.profiles;
    this.patch({ state: visible, profiles, self: userId ? userProfile(state, profiles, userId) ?? null : null, readByRoom,
      recoveringRooms,
      siteURL: this.siteURL(state),
      ...this.chat.historyView(dropped),
      sourceReactions: this.chat.liveSourceReactions(state, canRead, freshBindings),
    });
    this.viewing.follow(state, previous, restoring, successors);
    this.profiles.refreshRoom();
    if (refreshHelper) this.appLink.syncHelper();
    this.hosting.update(state);
    if (this.view.connection === "connected") for (const room of state.channel.rooms) {
      if (!room.available || prior?.get(room.id)?.available !== false) continue;
      // Its writer refused what this person changed while it was away. An own Welcome corrects every room at once.
      if (!restoring) {
        this.reconcileLocalMedia(state, room.id);
        this.viewing.resumed(state, room.id);
        // An owner states its clock only when it changes.
        for (const [, player] of this.stages.players())
          if (player.owner && player.roomId === room.id) void player.publish().catch(() => {});
      }
      if (room.id !== this.roomId && room.reading && can(room, "read")) this.reading.browsing(room.id);
    }
    this.forwarding.apply(sessionId, state, userId, lost);
    this.recovery.trackDownloads(answered);
    this.connection.updatePeers(state, restoring);
    this.input.update();
    this.reading.browseRooms();
    if (lost.size) this.readmit(lost);
  }

  private retireReadmissions(rooms: ReadonlySet<string>): string[] {
    this.attachments.expireRoomRecovery(rooms);
    this.viewing.expireRoomRecovery(rooms);
    const stopped = this.voice.cancelReadmissions(rooms);
    for (const id of rooms) {
      if (this.stages.get(id)?.cancelReadmission()) stopped.push(id);
      // A missing row on a fresh Welcome is still pending until recovery retires it.
      const room = listedRoom(this.roomSnapshot, id);
      if (!room || room.available && !room.unanswered && !can(room, "read")) {
        this.voice.endedRooms.delete(id);
        this.stages.forgetEnded(id);
      }
    }
    return stopped;
  }

  /** Keeps what this page shares, says and watches, in these rooms or in every one, until their writers can admit it again. */
  private keepLocal(previous: ChannelSnapshot | undefined, sessionId: string, rooms?: ReadonlySet<string>): void {
    this.stages.keep(previous, sessionId, rooms);
    this.voice.keepParticipation(previous, sessionId, id => this.media.takeLocal(id), rooms);
    if (rooms) this.viewing.awaitRooms(rooms);
  }

  /** Publishes again what this page kept, once the rooms' writers can admit it. */
  private readmit(rooms?: ReadonlySet<string>): void {
    const admit: RoomRecovery["admit"] = (roomId, signal, attempt) => this.recovery.admit(roomId, signal, attempt);
    const failure = (error: unknown) => this.reportFailure(error);
    this.stages.readmit(admit, (roomId, id) => this.recovery.retained(roomId, id, "screen"), failure, rooms);
    this.watchSharing.readmit(rooms);
    this.voice.readmitParticipation(admit, failure, rooms);
  }

  /** Tells the rooms, or one of them, what this page still sends and says wherever their record differs. */
  private reconcileLocalMedia(state: ChannelSnapshot, roomId?: string): void {
    this.unpublishMissing(state, roomId);
    for (const publication of state.publications) {
      if (publication.sessionId !== this.view.sessionId || publication.kind !== "screen"
        || roomId !== undefined && publication.roomId !== roomId) continue;
      const share = this.stages.get(publication.roomId)?.screens.get(publication.id);
      if (share?.browser && share.paused !== undefined && share.paused !== publication.paused)
        this.connection.write({ type: "set_paused", publicationId: publication.id, paused: share.paused });
    }
    this.voice.reconcile(state, roomId);
  }

  /** Withdraws this session's publications that no local capture carries, only in one room when given. */
  private unpublishMissing(state: ChannelSnapshot, roomId?: string): void {
    for (const publication of state.publications) {
      const local = publication.kind === "voice" ? this.voice.hasCapture(publication.id)
        : this.stages.get(publication.roomId)?.screens.get(publication.id)?.browser;
      if (publication.sessionId !== this.view.sessionId || local
        || roomId !== undefined && publication.roomId !== roomId) continue;
      this.connection.write({ type: "unpublish", publicationId: publication.id });
    }
  }

  /** The site's address for other people, which the site states and may be without. */
  private siteURL(state: Pick<ChannelSnapshot, "invitationOrigin"> | null | undefined = this.view.state): string | null {
    return state?.invitationOrigin ? new URL(location.pathname, state.invitationOrigin).href : null;
  }

  /** The one entry through which every owner links the App. */
  private connectApp(signal: AbortSignal | undefined, verified?: AppHealth): Promise<ChannelApp> {
    return this.appLink.connect(signal, verified);
  }

  temporaryAddressAction = this.appLink.temporaryAddressAction;
  tunnelAddressAction = this.appLink.tunnelAddressAction;
  activateApp = this.appLink.activate;
  inputPolicy = this.appLink.inputPolicy;
  inputDecide = this.appLink.inputDecide;
  inputSimultaneous = this.appLink.inputSimultaneous;
  inputShortcut = this.appLink.inputShortcut;

  /** Runs one operation at a time for a key. Its failure belongs to the surface that started it. */
  private async action<T>(key: string, work: () => Promise<T>): Promise<T> {
    if (this.pendingActions.has(key)) throw new Error("operation_pending");
    this.pendingActions.add(key);
    this.retireFailure(key);
    try { return await work(); }
    finally { this.pendingActions.delete(key); this.patch({}); }
  }

  /** The work whose failure the page shows. Any other fact in its place leaves none. */
  private failedWork?: string;
  private retireFailure(key: string): void { this.patch(this.failedWork === key ? { error: null } : {}); }

  /** Work no surface waits for: the page shows its failure until the same work starts again. */
  private background(key: string, work: Promise<unknown>, stillWanted = () => true): void {
    const socket = this.connection.socket;
    this.retireFailure(key);
    void work.catch(error => {
      // Work that has started again answers for itself.
      if (this.connection.socket === socket && !this.pendingActions.has(key) && stillWanted()) this.reportFailure(error, key);
    });
  }

  private reportFailure(error: unknown, work?: string): void {
    const code = actionFailureCode(error);
    if (code) this.patch({ error: code }, work);
  }

  browse = (roomId: string): void => {
    const previous = this.roomId;
    this.roomId = roomId;
    this.reading.browse(roomId);
    if (previous !== roomId && this.view.pending.has(`browse:${previous}`)) this.patch({});
    // The room that ended a share or a voice said so while it was away; back on screen, it speaks for itself.
    const room = listedRoom(this.view.state, roomId);
    if (room?.available && !room.unanswered && can(room, "read")) this.dismissEnded(roomId);
  };

  dismissEnded = (roomId: string): void => {
    if (!this.view.endedShareRooms?.has(roomId) && !this.view.endedVoiceRooms?.has(roomId)) return;
    this.voice.endedRooms.delete(roomId);
    this.stages.forgetEnded(roomId);
    this.patch({});
  };

  /** Whether this person's own room is offline, so that a copy in this browser may bring it back. */
  private ownOffline(roomId: string): boolean {
    const { self, connection } = this.view, state = this.roomSnapshot;
    const room = listedRoom(state, roomId);
    return connection === "connected" && !!self && state?.channel.hostingMode === "lightweight"
      && room?.creatorId === self.id && !room.available;
  }

  /** A registered room counts as opening until the first snapshot that shows it online. */
  private online(roomId: string, current: () => boolean): Promise<void> {
    const remaining = this.hosting.syncRemaining(roomId);
    return this.waitForState(() => !current() || !this.hosting.syncRemaining(roomId) || !this.ownOffline(roomId), undefined, remaining);
  }

  /** One directory scan, one opening state. Only a bound writer can still need its first online snapshot. */
  private restoreRooms(skipRoom = this.provisionalCreator): Promise<void> {
    const { state } = this.view, sessionId = this.view.sessionId!, socket = this.connection.socket;
    const current = () => this.connection.socket === socket && this.view.sessionId === sessionId && !this.closed;
    const restored = this.hosting.restore(sessionId, current, skipRoom, this.reading.prioritizedHostRooms());
    if (state?.channel.hostingMode !== "lightweight") return restored;
    // A slow sibling must not hide manual entry. Only the opening indicator expires, never the scan.
    clearTimeout(this.restoringRooms?.timer);
    const finish = (expired: boolean) => {
      if (this.restoringRooms?.current !== current) return;
      const { retry, timer } = this.restoringRooms;
      if (expired) this.restoringRooms.timer = undefined;
      else this.endRestoreWait();
      if (!current()) return;
      if (timer !== undefined) for (const room of this.roomSnapshot?.channel.rooms ?? []) {
        if (room.available || room.creatorId !== this.view.self?.id || !this.hosting.syncRemaining(room.id)) continue;
        void this.action(`reopen:${room.id}`, () => this.online(room.id, current)).catch(() => {});
      }
      if (!expired && retry && this.hosting.restoreFailure) void this.restoreRooms(skipRoom);
      else this.patch({});
    };
    this.restoringRooms = { current, timer: setTimeout(() => finish(true), roomRequestTimeout) };
    this.patch({});
    void restored.then(() => finish(false), () => finish(false));
    return restored;
  }

  /** Tries the rooms the last scan could not open again. */
  restoreHostedRooms = async (): Promise<void> => {
    if (this.view.connection !== "connected" || this.restoringRooms?.current()) return;
    await this.restoreRooms();
  };

  reopenRoom = async (roomId: string): Promise<void> => {
    if (roomId === this.provisionalCreator || !this.ownOffline(roomId) || this.pendingActions.has(`reopen:${roomId}`)) return;
    const context = this.sessionContext();
    const lifetime = this.abortWhenStale(() => {
      if (this.closed) throw new Error("closed");
      context();
    });
    const current = () => !lifetime.signal.aborted;
    const reopening = this.action(`reopen:${roomId}`, () =>
      abortable(this.hosting.reopen(roomId, current), lifetime.signal).then(registered => {
        // A successful entry may precede the scan's failure. Retry its siblings once, only if needed.
        if (registered && current()) {
          if (this.restoringRooms?.current()) this.restoringRooms.retry = true;
          else if (this.hosting.restoreFailure) void this.restoreHostedRooms();
        }
        return this.online(roomId, current);
      }))
      .finally(lifetime.dispose);
    this.background(`reopen:${roomId}`, reopening, () => this.roomId === roomId);
    await reopening;
  };

  acceptInvitation = this.roomAdmission.accept;
  discardMessageRetry = this.chat.discardRetry;
  sendMessage = this.chat.send;
  editMessage = this.chat.edit;
  deleteMessage = this.chat.delete;
  purgeRoomHistory = this.chat.purgeHistory;
  clearLocalRoomCache = this.chat.clearLocalCache;
  loadHistory = this.chat.loadHistory;
  loadLatestHistory = this.chat.loadLatestHistory;
  leaveHistory = this.chat.leaveHistory;
  loadMessage = this.chat.loadMessage;
  findUnreadMessage = this.chat.findUnread;

  refreshReadMarkers = this.reading.refreshMarkers;
  markRead = this.reading.markRead;

  updateProfile = ({ name, avatar }: ProfileUpdate): Promise<void> => {
    this.appLink.retireDefaultAdoption();
    return this.action("profile", async () => {
      await this.request({ type: "set_profile", name, avatar });
      if (name !== undefined) stored(nameKey, name.trim());
    });
  };
  hideOfflineMember = (userId: string): Promise<void> =>
    this.action(`hide-offline:${userId}`, () => this.request({ type: "hide_offline_member", userId }));
  updateDomain = (settings: Partial<DomainSettings>): Promise<void> => this.action("domain", () => this.request({ type: "update_domain", ...settings }));
  setRoomCreationPolicy = (policy: Extract<ChannelCommand, { type: "set_room_creation_policy" }>["policy"]): Promise<void> =>
    this.action("domain", () => this.request({ type: "set_room_creation_policy", policy }));
  setHostingMode = (mode: Extract<ChannelCommand, { type: "set_hosting_mode" }>["mode"]): Promise<void> =>
    this.action("domain", () => this.request({ type: "set_hosting_mode", mode }));
  createRoom = this.roomAdmission.create;
  private sessionContext(): () => void {
    const { sessionId, self, state } = this.view, socket = this.connection.socket;
    if (!sessionId || !self || !state || this.view.connection !== "connected") throw new Error("disconnected");
    return () => {
      if (this.closed || this.connection.socket !== socket || this.view.connection !== "connected"
        || this.view.sessionId !== sessionId || this.view.self?.id !== self.id || this.view.state?.channel.id !== state.channel.id) throw new Error("disconnected");
    };
  }

  /** A signal that aborts with the check's error once a view change makes the check throw. */
  private abortWhenStale(check: () => void): { signal: AbortSignal; dispose: () => void } {
    const controller = new AbortController();
    const dispose = this.subscribe(() => { try { check(); } catch (error) { controller.abort(error); } });
    return { signal: controller.signal, dispose };
  }

  private connectionContext(roomId: string, publicationId?: string) {
    const selection = this.roomId;
    const room = this.view.state?.channel.rooms.find(room => room.id === roomId);
    if (!room || !can(room, "read") || !room.available || !room.delivery) throw new Error("room_unavailable");
    const bindingId = room.delivery.bindingId;
    const publication = publicationId ? this.view.state?.publications.find(value => value.id === publicationId
      && value.roomId === roomId && value.kind === "screen") : undefined;
    if (publicationId && !publication) throw new Error("publication_unavailable");
    const available = () => {
      const actual = this.view.state?.channel.rooms.find(room => room.id === roomId);
      return !!actual && can(actual, "read") && actual.available && actual.delivery?.bindingId === bindingId
        && (!publicationId || !!this.view.state?.publications.some(value => value.id === publicationId
          && value.roomId === roomId && value.sessionId === publication?.sessionId && value.kind === "screen"));
    };
    return { bindingId, sourceSessionId: publication?.sessionId, available, current: (scope: "view" | "publication" = "view") => {
      if ((scope === "view" && this.roomId !== selection) || !available()) throw new Error("room_context_changed");
    } };
  }

  roomTopology = async (roomId: string, publicationId?: string, signal?: AbortSignal): Promise<ChannelTopology> => {
    signal?.throwIfAborted();
    const current = this.sessionContext(), context = this.connectionContext(roomId, publicationId);
    const { topology } = await this.request({ type: "room_topology", roomId, publicationId }, { signal });
    current(); signal?.throwIfAborted();
    context.current();
    if (topology.bindingId !== context.bindingId || (publicationId
      ? topology.screen?.publicationId !== publicationId || topology.screen.sourceSessionId !== context.sourceSessionId
      : topology.screen !== null)) throw new Error("invalid_response");
    return topology;
  };

  connectionMetrics = (roomId: string, publicationId?: string, signal?: AbortSignal) => this.media.connectionMetrics(roomId, publicationId, signal);

  appConnectionMetrics = this.appLink.metrics;

  nativeRoomOpenFailure = this.archives.nativeRoomOpenFailure;
  roomBackupAvailable = this.archives.roomBackupAvailable;
  roomArchiveAction = this.archives.roomArchiveAction;
  exportRoomBackup = this.archives.exportRoomBackup;
  exportRoomCopy = this.archives.exportRoomCopy;

  private waitForState(ready: () => boolean, signal?: AbortSignal, timeout: number | null = roomRequestTimeout): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (ready()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const abort = () => finish(signal?.reason);
      const finish = (error?: unknown) => {
        clearTimeout(timer);
        unsubscribe();
        signal?.removeEventListener("abort", abort);
        if (error === undefined) resolve(); else reject(error);
      };
      const unsubscribe = this.subscribe(() => {
        if (ready()) finish(); else if (this.closed) finish(new Error("disconnected"));
      });
      const timer = timeout === null ? undefined : setTimeout(() => finish(new Error("request_timeout")), Math.ceil(timeout));
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  /** Opens a session as the restored identity. The server may still be settling the restore, so its Welcome can come
   *  late: the wait ends with that Welcome, a closed session or a cancelled lifetime, and the site entry says when it is
   *  long. Every new attempt in between, after a lost socket, a wake or the person's reconnect, carries the admission;
   *  none sends the restore again. */
  async admitArchive(identity: ArchivedIdentity): Promise<void> {
    const { domainId, userId, skipRoom } = identity;
    this.provisionalCreator = skipRoom;
    this.credential = identity.credential;
    this.roomId = "";
    this.ownerBootstrap = identity.ownerKey === undefined ? undefined : { key: identity.ownerKey, restoredOwner: { domainId, userId } };
    const lifetime = this.captureLifetime.signal;
    let unsubscribe: (() => void) | undefined;
    let abort: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        let waiting = true;
        const end = (error: Error) => { if (waiting) { waiting = false; reject(error); } };
        abort = () => end(new Error("disconnected"));
        lifetime.addEventListener("abort", abort, { once: true });
        unsubscribe = this.subscribe(() => { if (this.closed) end(new Error("disconnected")); });
        this.admission = event => {
          if (!waiting) throw new Error("backup_identity_required");
          const actual = event.state.sessions.find(value => value.id === event.sessionId)?.userId;
          if (identity.ownerKey === undefined && (event.state.channel.id !== domainId || actual !== userId)) {
            reject(new Error("backup_identity_required")); throw new Error("backup_identity_required");
          }
          waiting = false; resolve(); return skipRoom;
        };
        this.connect();
      });
      lifetime.throwIfAborted();
    } finally {
      this.admission = undefined;
      unsubscribe?.();
      if (abort) lifetime.removeEventListener("abort", abort);
    }
  }

  hostMediaTargets = this.archives.hostMediaTargets;
  clearHostMedia = this.archives.clearHostMedia;
  exportDomainBackup = this.archives.exportDomainBackup;
  withDomainBackup = this.archives.withDomainBackup;
  prepareDomainRestore = this.archives.prepareDomainRestore;

  // Restore can replace this entire session, so its successor never sees the previous Welcome.
  retireReplacedAdmission(identity: ArchivedIdentity): void {
    if (this.historyOwner !== JSON.stringify([identity.domainId, identity.userId])) this.roomAdmission.identityChanged();
  }

  commitCreator(): void {
    this.provisionalCreator = undefined;
    if (stored(credentialKey, this.credential) !== this.credential) this.patch({ error: "backup_identity_not_saved" });
    try { history.replaceState(null, "", location.pathname + location.search); }
    catch { /* The active session already uses the imported account. */ }
  }

  importRoomCopy = this.archives.importRoomCopy;
  installRoomBackup = this.archives.installRoomBackup;

  updateRoom = (roomId: string, settings: Partial<RoomSettings>): Promise<void> => this.action(`room:${roomId}`, () => this.request({ type: "update_room", roomId, ...settings }));
  setForwardingLimit = this.forwarding.setLimit;
  appRelayCapacity = this.forwarding.appRelayCapacity;
  setAppRelayOverride = this.forwarding.setAppRelayOverride;
  revokeRoomRestore = (roomId: string): Promise<void> => this.action(`delete:${roomId}`, () => this.request({ type: "revoke_room_restore", roomId }));
  deleteRoom = (roomId: string, deleteData: boolean): Promise<void> => this.action(`delete:${roomId}`, async () => {
    const hosted = this.view.state?.channel.hostingMode === "hosted";
    let dataRemoved: boolean;
    try {
      ({ dataRemoved } = await this.request({ type: "delete_room", roomId, deleteData }));
    } catch (error) {
      throw hosted && error instanceof Error && error.message === "storage_failed" ? new Error("hosted_room_deletion_failed") : error;
    }
    if (this.roomId === roomId) this.browse("");
    if (dataRemoved) this.attachments.removeMessages(roomId, () => true);
    if (deleteData && !dataRemoved) throw new Error("room_data_removal_unconfirmed");
  });

  issueRoomCode = (roomId: string, requirePassword: boolean) => this.action(`issue-room-code:${roomId}`, async () => {
    const channel = this.view.state?.channel;
    if (!channel?.roomInviteCodes || !channel.rooms.find(room => room.id === roomId)?.capabilities.inviteCode)
      throw new Error("unsupported");
    const reply = await this.request({ type: "issue_room_code", roomId, requirePassword });
    if (reply.roomId !== roomId || !reply.code) throw new Error("invalid_response");
    return reply.code;
  });
  enterRoomCode = (code: string, password?: string): Promise<string> => this.action("enter-room-code", async () => {
    if (!this.view.state?.channel.roomInviteCodes) throw new Error("unsupported");
    const { roomId } = await this.request({ type: "enter_room_code", code, password });
    if (!roomId) throw new Error("invalid_response");
    return roomId;
  });
  enterRoom = (roomId: string, password: string): Promise<void> => this.action(`enter:${roomId}`, () => this.request({ type: "enter_room", roomId, password }));
  private roomInvitationURL(roomId: string, key: string): string | null {
    const site = this.siteURL();
    if (!site) return null;
    const url = new URL(site);
    url.hash = roomHash(roomId, key);
    return url.href;
  }
  // A room_invite rotates the key. A reopened card must wait for a submitted creation before reading again.
  private readonly makingInvitations = new Map<string, Promise<string | null>>();
  /** The room's current invitation, made here for a room that has none yet. */
  getRoomInvite = async (roomId: string, signal?: AbortSignal): Promise<string | null> => {
    const making = this.makingInvitations.get(roomId);
    if (making) await making.catch(() => {});
    signal?.throwIfAborted();
    const create = () => {
      signal?.throwIfAborted();
      const pending = this.makingInvitations.get(roomId);
      if (pending) return pending;
      const write = this.makeRoomInvite(roomId).finally(() => this.makingInvitations.delete(roomId));
      this.makingInvitations.set(roomId, write);
      return write;
    };
    const localWriter = () => {
      const { state, sessionId, self } = this.view;
      const room = state?.channel.rooms.find(room => room.id === roomId);
      if (!room?.available || room.access !== "private" || !can(room, "manage") || !self
        || !room.delivery || room.delivery.hostSessionId !== sessionId) return;
      const { bindingId } = room.delivery;
      const host = this.hosting.host(roomId, bindingId);
      if (host) return { host, bindingId, userId: self.id };
    };
    const writer = localWriter();
    if (writer) {
      const current = this.sessionContext();
      const key = await writer.host.invitationKey(writer.bindingId, writer.userId);
      current();
      const active = localWriter();
      if (active?.host !== writer.host || active.bindingId !== writer.bindingId) throw new Error("stale_room_host");
      return key ? this.roomInvitationURL(roomId, key) : create();
    }
    const { invitation } = await this.request({ type: "get_room_invite", roomId }, { signal });
    return invitation.state === "available" ? this.roomInvitationURL(roomId, invitation.key) : create();
  };
  private async makeRoomInvite(roomId: string): Promise<string | null> {
    const { key } = await this.request({ type: "room_invite", roomId });
    if (!key) throw new Error("invalid_response");
    return this.roomInvitationURL(roomId, key);
  }
  createRoomInvite = (roomId: string): Promise<string | null> => this.action(`invite:${roomId}`, () => this.makeRoomInvite(roomId));
  revokeRoomAccess = (roomId: string, userId: string): Promise<void> => this.action(`revoke:${roomId}:${userId}`, async () => {
    const admitted = this.roomAdmission.admitted();
    await this.request({ type: "revoke_room_access", roomId, userId });
    if (userId !== this.view.self?.id) return;
    this.reading.forget(roomId);
    if (admitted?.roomId === roomId && this.roomAdmission.admitted() === admitted) this.roomAdmission.retire(admitted);
  });
  watch = (publicationId: string, roomId?: string, signal?: AbortSignal): Promise<void> =>
    this.viewing.watch(publicationId, roomId, signal);
  unwatch = this.viewing.unwatch;
  retryPicture = this.viewing.retryPicture;
  clearError = (): void => this.patch({ error: null });

  private withdrawLostPublication(error: unknown, roomId: string, id: string, kind: "screen" | "voice", keepOnFailure?: () => boolean): never {
    // The writer may have published before its reply was lost. A replacement keeps its own lease.
    if (error instanceof Error && (error.message === "request_timeout" || error.message === "unknown_outcome")
      && !keepOnFailure && !this.media.hasLocal(id) && this.recovery.retained(roomId, id, kind)) {
      this.connection.send({ type: "unpublish", publicationId: id });
      this.refreshActivity();
    }
    throw error;
  }

  shareTargets = this.stages.shareTargets;
  sourceSelectionCommitting = this.stages.sourceSelectionCommitting;
  browserCapturePreparation = this.stages.browserCapturePreparation;
  cancelScreenSelection = this.stages.cancelScreenSelection;

  startScreen = this.screens.start;
  private retireWatchPlayer(id: string, reason?: string): void { this.stages.watchStage(id)?.retireWatch(id, reason); }
  resumeWatches = this.viewing.resumeWatches;
  watchPreview = this.watchSharing.preview;
  watchFile = this.watchSharing.prepareFile;
  /** One address and one button: an embeddable page, a media address, or a webpage the linked App opens. */
  watchTogether = (roomId: string, target: SourceTarget, rawURL: string): Promise<"started" | "choosing"> => {
    const address = watchEntryURL(rawURL);
    if (!address) return this.watchSharing.start(roomId, target, rawURL);
    switch (watchEntry(address, this.view.pagePlayer)) {
      case "embed": return this.watchSharing.prepareEmbed(roomId, target, address.href).then(() => "choosing");
      case "page": return this.watchSharing.preparePage(roomId, target, address.href).then(() => "choosing");
      case "direct": return this.watchSharing.start(roomId, target, address.href);
    }
  };
  prepareWatchPage = this.watchSharing.preparePage;
  chooseCurrentWatchPage = this.watchSharing.chooseCurrentPage;
  watchPage = this.watchSharing.page;
  selectWatchPage = this.watchSharing.selectPage;
  startPageWatch = this.watchSharing.startPage;
  selectWatchSource = this.watchSharing.selectSource;
  inspectWatchMpdSource = this.watchSharing.inspectMpdSource;
  discardWatchPreview = this.watchSharing.discardPreview;
  confirmWatchPreview = this.watchSharing.confirmPreview;
  focusWatch = this.viewing.focus;
  focusWatchPage = this.watchSharing.focusPage;
  openOriginalPage = this.viewing.openOriginalPage;
  originalPage = this.viewing.originalPage;
  chooseOriginalPageVideo = this.viewing.chooseOriginalPageVideo;
  focusOriginalPage = this.viewing.focusOriginalPage;
  watchMediaChoices = this.watchSharing.mediaChoices;
  setWatchByteSource = this.watchSharing.setByteSource;
  cancelWatchPage = this.viewing.cancelWatchPage;
  watchSwitching = this.viewing.watchSwitching;
  watchEmbedPreparation = this.viewing.watchEmbedPreparation;
  joinWatch = this.viewing.join;
  leaveWatch = this.viewing.leave;
  stopWatch = this.watchSharing.stop;
  setWatchPlayback = this.watchSharing.setPlayback;
  resumeWatch = this.viewing.resume;
  cameraPreviews = this.screens.cameraPreviews;
  nativeSources = this.screens.nativeSources;
  soundCarrier = this.screens.soundCarrier;
  prepareExternalScreen = this.screens.prepareExternal;
  releaseExternalScreen = this.screens.releaseExternal;
  externalInput = this.screens.externalInput;
  cancelExternalScreen = this.screens.cancelExternal;
  startExternalScreen = this.screens.startExternal;
  nativePreview = this.screens.nativePreview;
  nativeCaptureRequest = this.screens.nativeCaptureRequest;
  nativeCaptureSelection = this.screens.nativeCaptureSelection;
  sourceMicrophone = this.screens.sourceMicrophone;
  sourceMicrophones = this.screens.sourceMicrophones;
  setSourceMicrophone = this.screens.setSourceMicrophone;
  screenEncodingExecution = this.screens.encodingExecution;
  screenEncodingExecutionEditable = this.screens.encodingExecutionEditable;
  setScreenEncodingExecution = this.screens.setEncodingExecution;
  screenCodec = this.screens.codec;
  screenQuality = this.screens.quality;
  setScreenCodec = this.screens.setCodec;
  setScreenQuality = this.screens.setQuality;
  sourceAudio = this.screens.sourceAudio;
  setSourceAudio = this.screens.setSourceAudio;
  startNativeScreen = this.screens.startNative;
  setScreenDirectLimit = this.screens.setDirectLimit;
  setScreenTitle = this.screens.setTitle;
  setScreenPaused = this.screens.setPaused;
  stopScreen = this.screens.stop;

  joinVoice = this.voice.join;
  leaveVoice = this.voice.leave;
  setMuted = this.voice.setMuted;
  toggleVoiceShortcut = this.voice.toggleShortcut;
  setDeafened = this.voice.setDeafened;
  canUnmute = this.voice.canUnmute;
  voiceMicrophonePending = this.voice.microphonePending;
  voiceBusy = this.voice.busy;
  pendingVoiceReadmission = () => this.voice.pendingReadmission();
  voiceActivity = this.voice.activity;
  setInputVolume = this.voice.setInputVolume;
  configureVoiceInput = this.voice.configureInput;
  setMicrophoneMode = this.voice.setMicrophoneMode;
  setActivationThreshold = this.voice.setActivationThreshold;
  talk = this.voice.talk;
  microphoneLevel = this.voice.inputLevel;
  microphones = () => browserCaptureDevices("audioinput");

  setListeningVolume = (volume: number): void => {
    this.patch({ listeningVolume: volume });
    saveRoomPreferences({ voiceListeningVolume: volume });
  };

  setVoiceVolume = (userId: string, volume: number): void => {
    this.setVoicePlayback(userId, { volume: Math.min(2, Math.max(0, volume)) });
  };

  setVoiceMuted = (userId: string, muted: boolean): void => { this.setVoicePlayback(userId, { muted }); };

  private setVoicePlayback(userId: string, patch: Partial<{ volume: number; muted: boolean }>): void {
    const owner = this.historyOwner;
    if (owner === undefined || !this.view.state?.users.some(user => user.id === userId)) return;
    const existing = this.view.voicePlaybackByUser.get(userId);
    if ((patch.volume === undefined || patch.volume === (existing?.volume ?? 1)) &&
        (patch.muted === undefined || patch.muted === (existing?.muted ?? false))) return;
    const changed = (people: Iterable<[string, { volume: number; muted: boolean }]>) => {
      const values = new Map(people);
      const value = { volume: 1, muted: false, ...values.get(userId), ...patch };
      if (value.volume === 1 && !value.muted) values.delete(userId); else values.set(userId, value);
      return values;
    };
    this.patch({ voicePlaybackByUser: changed(this.view.voicePlaybackByUser) });
    // Another page may have changed this person’s mute or volume. Persist only the edited field.
    saveRoomPreferences(({ voicePlaybackByIdentity: saved }) => ({ voicePlaybackByIdentity: {
      ...saved, [owner]: Object.fromEntries(changed(Object.entries(saved[owner] ?? {}))),
    } }));
  }

  /** Once the socket opens, the first join can spend the App's one-time ticket before its Welcome arrives. */
  canReplaceAttempt = (): boolean => this.ownerBootstrap?.parameter !== "launch" || this.ownerBootstrap.launch === "recovering";

  reconnect = (): void => {
    if (this.closed || this.canReplaceAttempt()) this.connection.reconnect();
  };

  /** Replaces a stalled download of the room runtime while one runs. What waits for the runtime keeps waiting. */
  runtimeRetry = (): (() => void) | undefined => this.conversation.retryDownload;

  wake = this.connection.wake;
  checkLiveness = this.connection.checkLiveness;
  soundCounts = (tracks: ReadonlySet<string>) => this.media.soundCounts(tracks);

  private endRestoreWait(): void {
    clearTimeout(this.restoringRooms?.timer);
    this.restoringRooms = undefined;
  }

  private rejectRequests(message: string): void {
    this.endRestoreWait();
    this.profiles.cancelRead();
    this.requests.rejectAll(message);
  }

  private releaseSessionResources(readmit = false): void {
    if (!readmit) this.recovery.release();
    this.forwarding.release(readmit);
    this.connection.forgetCandidates();
    const previous = this.roomSnapshot;
    this.endRestoreWait();
    this.roomSnapshot = undefined;
    this.reading.release();
    this.screens.clearExternalPreviews();
    this.captureLifetime.abort();
    this.captureLifetime = new AbortController();
    if (readmit) this.keepLocal(previous, this.view.sessionId!);
    else this.stages.close();
    this.viewing.releaseFollowing(readmit);
    this.screens.release();
    this.input.reset();
    this.delivery.reset();
    this.attachments.reset(readmit);
    this.media.reset();
    this.voice.forgetCaptures();
    this.appLink.forgetEndpoints();
    if (!readmit) this.voice.close();
    this.viewing.release();
  }

  private refreshActivity(): void {
    this.patch({ state: this.projectState() });
    this.input.update();
  }

  /** A readmission releases the authority's state while the page keeps showing its last view. */
  private projectState(): ChannelSnapshot | null {
    return this.roomSnapshot ? this.projectActivity(this.roomSnapshot, this.view.state) : this.view.state;
  }

  private projectActivity(state: ChannelSnapshot, shown: ChannelSnapshot | null, previous?: ChannelSnapshot): ChannelSnapshot {
    const sessionId = this.view.sessionId;
    // This page's own share returns under a new ID, and stands under it meanwhile.
    const sources = shown?.publications.filter(({ kind, sessionId: owner }) => kind === "screen" || owner !== sessionId).map(publication => {
      const id = this.stages.screenToStop(publication.id);
      return id === publication.id ? publication : { ...publication, id, sessionId: sessionId!, predecessor: { kind: "screen" as const, id: publication.id } };
    });
    const publications = this.recovery.projectShares<ChannelPublication>(state, state.publications, sources ?? [], id => !!this.stages.screenStage(id));
    const subscriptions = state.subscriptions.filter(id => {
      const publication = state.publications.find(value => value.id === id);
      return publication?.kind === "voice" ? this.voice.joined(publication.roomId) : this.viewing.isWatching(id);
    });
    // A settling room lists its call again one by one. Whoever was in it stays, and so do the players of their voices.
    const inCall = (roomId: string) => this.recovery.settling(roomId) && this.voice.joined(roomId);
    for (const { id, kind, roomId, sessionId: speaker, returning } of publications) {
      if (!subscriptions.includes(id) && (kind === "voice" ? speaker !== sessionId && inCall(roomId)
        : returning && shown!.subscriptions.includes(id) && this.viewing.awaits(id))) subscriptions.push(id);
    }
    const rooms = this.recovery.project(state.channel.rooms, shown?.channel.rooms);
    // A returning share is watched by whoever the page still shows in its room.
    const stillHere = <T extends { sessionId: string }>(roomId: string, viewers: readonly T[]) => viewers.filter(viewer =>
      rooms.some(room => room.id === roomId && room.participantSessionIds.includes(viewer.sessionId)));
    const watches = this.recovery.projectShares<WatchActivity>(state, state.watchActivities, shown?.watchActivities ?? [], id => !!this.stages.player(id))
      .map(activity => activity.returning ? { ...activity, viewers: stillHere(activity.roomId, activity.viewers) } : activity);
    // Only authority updates retire leases and assign transports. Local stop
    // intent changes what this page presents, even while the host is unreachable.
    return {
      ...state,
      channel: { ...state.channel, rooms },
      publications: publications.filter(publication => publication.sessionId !== sessionId
        || (publication.kind === "voice" ? this.voice.hasCapture(publication.id) : this.stages.get(publication.roomId)?.screens.has(publication.id))).map(publication => {
          const share = this.stages.get(publication.roomId)?.screens.get(publication.id);
          return publication.kind === "screen" ? { ...publication,
            paused: share?.browser ? share.paused ?? publication.paused : publication.paused,
            audience: publication.returning ? stillHere(publication.roomId, publication.audience)
              : publication.audience.filter(viewer => viewer.sessionId !== sessionId || this.viewing.isWatching(publication.id)),
          } : publication;
        }),
      voice: this.voice.project(this.recovery.projectVoice(state, shown, previous)),
      ...this.viewing.projectWatches(state, watches, shown),
      subscriptions,
    };
  }

  private beginRecovery(): void {
    this.media.suspendSignaling();
    this.reading.cancelRetries();
    this.forwarding.suspend();
    this.reading.disconnect();
  }

  close = (): void => {
    this.closeConnection();
  };

  private closeConnection(error?: string): void {
    if (!this.closed) debugEvent("channel", "session-closed", { code: error ?? null });
    this.appLink.retireDefaultAdoption();
    this.releaseDebug?.(); this.releaseDebug = undefined;
    this.feedback.close();
    this.closed = true;
    this.hosting.release();
    this.connection.leave();
    this.rejectRequests("closed");
    this.chat.discardRetries();
    // Cancel page-owned captures and collect terminal receiver stats while the App is still linked.
    this.releaseSessionResources();
    // A failed first admission still explains why the launcher's records are missing.
    this.appLink.release(error !== undefined && this.historyOwner === undefined);
    this.conversation.close();
    this.profiles.close();
    this.patch({ connection: "closed", state: null, sessionId: null, self: null, profiles: new Map(), refusedInvitation: undefined, retryInvitation: undefined, ...(error !== undefined && { error }) });
  }
}
