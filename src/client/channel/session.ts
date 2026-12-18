import { hasPeerTransport } from "../webrtc/availability";
import { canMoveWatchEmbed, watchEmbed } from "./watch-embed-source";
import { ByteDelivery } from "./byte-delivery";
import { directWatchFormat } from "../../shared/watch-format";
import { can, watchEntryURL } from "./protocol";
import { PRODUCT_VERSION } from "./product-version";
import { ChannelMedia } from "./media";
import { ForwardingPlan } from "./forwarding-plan";
import { RoomRecovery } from "./room-recovery";
import { RoomStages } from "./room-stages";
import { RoomArchives, type ArchivedIdentity } from "./room-archives";
import { SourceViewing } from "./source-viewing";
import { ScreenSharing } from "./screen-sharing";
import { WatchSharing } from "./watch-sharing";
import { ChannelInput } from "./input";
import { ChannelConversation } from "./conversation";
import { roomHash, selectedRoom } from "./navigation";
import { historyProfileIds } from "./message-history";
import { userProfile } from "./presentation";
import { type ProfileUpdate, type ChannelCommand, type ChannelEvent, type ChannelSnapshot, type ChannelTopology, type DomainSettings, type RoomInvitationState, type RoomSettings } from "./protocol";
import { ChannelAttachments } from "./attachments";
import { type SourceTarget, messageRemoved, type ChannelAccount, type ChannelActions, type CaptureOptions, type ChannelView, type OwnerBootstrap } from "./types";
import { BrowserHosting } from "./browser-hosting";
import type { ChannelApp, readAppDefaultProfile } from "./app-link";
import { AppSession } from "./app-session";
import { RoomAdmission, type InvitationRefusal } from "./room-admission";
import { clientRuntimePort } from "../lib/app-launch";
import type { EncodingExecution } from "../native/wire";
import { readRoomPreferences, saveRoomPreferences } from "../lib/room-preferences";
import { playbackOutput } from "../media/playback-output";
import { VoiceParticipation, type VoicePreferences } from "./voice-participation";
import { debugError, debugSample, registerDebugCollector } from "../lib/debug";
import { readPreferredQuality, savePreferredQuality, supportsCaptureProfile, type QualityProfile } from "../media/quality";
import { browserCaptureDevices } from "../media/capture-devices";
import { RoomReading } from "./room-reading";
import { RoomConversation } from "./room-conversation";
import { ChannelFeedback } from "./channel-feedback";
import { ChannelProfiles } from "./channel-profiles";
import { ChannelRequests, roomRequestTimeout } from "./channel-requests";
import { ChannelConnection, type JoinAttempt } from "./channel-connection";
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

function withoutRoomPictures(state: ChannelSnapshot): ChannelSnapshot {
  if (!state.channel.rooms.some(room => room.picture)) return state;
  const rooms = state.channel.rooms.map(room => {
    if (!room.picture) return room;
    const { picture: _picture, ...rest } = room;
    return rest;
  });
  return { ...state, channel: { ...state.channel, rooms } };
}

/** The live browser endpoint owns captures and reconnects; browsing owns neither. */
export class ChannelSession {
  constructor(account?: ChannelAccount, private readonly onInvitationRefused?: InvitationRefusal) {
    if (account) {
      this.credential = account.credential;
      this.ownerBootstrap = account.ownerBootstrap;
      this.roomId = account.roomId;
    }
  }

  account(): ChannelAccount {
    return { credential: this.credential, ownerBootstrap: this.ownerBootstrap, roomId: this.roomId };
  }

  private readonly voice = new VoiceParticipation({
    view: () => this.view,
    snapshot: () => this.roomSnapshot,
    lifetime: () => this.captureLifetime.signal,
    action: (key, work, reportError) => this.action(key, work, reportError),
    request: (command, signal) => this.request(command, undefined, "roomId" in command ? command.roomId : undefined, { signal }),
    send: command => this.connection.send(command),
    write: command => this.connection.write(command),
    unpublishMissing: (state, scope) => this.unpublishMissing(state, scope),
    media: () => this.media,
    retained: (roomId, id) => this.recovery.retained(roomId, id, "voice"),
    withdrawLost: (error, roomId, id, keepOnFailure) => this.withdrawLostPublication(error, roomId, id, "voice", keepOnFailure),
    refresh: () => this.refreshActivity(),
    levels: roomId => this.media.voiceActivity(roomId),
    changed: () => this.patch({}),
    feedback: sound => this.feedback.voice(sound),
    report: error => this.patch({ error }),
  });
  private readonly viewing: SourceViewing = new SourceViewing({
    view: () => this.view,
    snapshot: () => this.roomSnapshot,
    socket: () => this.connection.socket,
    app: () => this.appLink.current,
    connectApp: signal => this.connectApp(signal),
    stages: () => this.stages,
    action: (key, work, reportError) => this.action(key, work, reportError),
    pending: key => this.pendingActions.has(key),
    request: (command, roomId, signal, result) => this.request(command, result, roomId, { signal }),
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
    waitingForScreen: this.viewing.waitingForScreen,
    screenUnwatchPending: this.viewing.screenUnwatchPending,
    receiveStage: this.viewing.receiveStage,
  };
  private listeners = new Set<() => void>();
  private readonly profiles = new ChannelProfiles({
    view: () => this.view,
    request: (command, result, signal) => this.request(command, result, undefined, { signal }),
    socket: () => this.connection.socket,
    historyIds: () => [...this.reading.histories()].flatMap(history => historyProfileIds(history.messages ?? [])),
    patch: patch => this.patch(patch),
  });
  private readonly connection: ChannelConnection = new ChannelConnection({
    view: () => this.view,
    closed: () => this.closed,
    media: () => this.media,
    request: (command, options) => this.request(command, undefined, undefined, options),
    canReplaceAttempt: () => this.canReplaceAttempt(),
    connect: () => this.connect(),
    lost: () => {
      this.appLink.retireDefaultAdoption(false);
      this.rejectRequests("disconnected");
      const state = this.view.state;
      this.patch({ connection: "reconnecting", state: state ? withoutRoomPictures(state) : null });
      this.beginRecovery();
    },
    replaced: () => {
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
    forwardingBudget: () => this.conversation.forwardingBudget(),
    limitedCopies: () => this.conversation.limitedCopies(),
    media: () => this.media,
    delivery: () => this.delivery,
    attachments: () => this.attachments,
    send: command => this.connection.send(command),
    write: command => this.connection.write(command),
    action: (key, work, reportError) => this.action(key, work, reportError),
    planned: () => this.screens.restorePreviews(),
    patch: patch => this.patch(patch),
  });
  private roomSnapshot: ChannelSnapshot | undefined;
  private readonly recovery = new RoomRecovery({
    view: () => this.view,
    snapshot: () => this.roomSnapshot,
    socket: () => this.connection.socket,
    subscribe: listener => this.subscribe(listener),
    expired: ids => {
      this.viewing.expireRoomRecovery(ids);
      // The room page derives its waiting tiles from the projected state.
      return this.view.state && this.projectActivity(this.view.state);
    },
    patch: patch => this.patch(patch),
  });
  /** A restored identity's admission, which every attempt to connect carries until a Welcome settles it. */
  private admission?: (event: Extract<ChannelEvent, { type: "welcome" }>) => string | undefined;
  private closed = true;
  private provisionalCreator = false;
  private releaseDebug?: () => void;
  private readonly feedback = new ChannelFeedback({
    view: () => this.view,
    closed: () => this.closed,
    roomId: () => this.roomId,
    voiceJoined: roomId => this.voice.joined(roomId),
    messageAuthor: (roomId, target) => this.reading.history(roomId)?.messages?.find(message => message.seq === target.messageSeq && message.id === target.messageId)?.userId,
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
    view: () => this.view,
    socket: () => this.connection.socket,
    request: command => this.request(command),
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
    connectApp: (signal, verifiedHealth) => this.connectApp(signal, verifiedHealth),
    forwarding: () => this.forwarding,
    screens: () => this.screens,
    stages: () => this.stages,
    voiceJoined: () => this.voice.joined(),
    media: () => this.media,
    action: (key, work, reportError) => this.action(key, work, reportError),
    pending: key => this.pendingActions.has(key),
    until: (ready, signal) => this.waitForState(ready, signal),
    request: (command, signal) => this.request(command, undefined, undefined, { signal }),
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
    action: (key, work, reportError) => this.action(key, work, reportError),
    pending: key => this.pendingActions.has(key),
    until: ready => this.waitForState(ready),
    request: (command, result, begin) => this.request(command, result, undefined, { begin }),
    write: command => this.connection.write(command),
    context: () => this.sessionContext(),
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
    action: (key, work, reportError, options) => this.action(key, work, reportError, options),
    pending: key => this.pendingActions.has(key),
    request: (command, result, roomId, options) => this.request(command, result, roomId, options),
    requests: () => this.requests,
    write: command => this.connection.write(command),
    conversation: () => this.conversation,
    feedback: (roomId, event) => this.feedback.interaction(roomId, event),
    applyPage: (roomId, history, page) => this.chat.applyPage(roomId, history, page),
    sourceReactions: (roomId, snapshot) => this.chat.applySourceReactions(roomId, snapshot),
    historyView: roomIds => this.chat.historyView(roomIds),
    patch: patch => this.patch(patch),
  });
  private readonly chat: RoomConversation = new RoomConversation({
    view: () => this.view,
    socket: () => this.connection.socket,
    closed: () => this.closed,
    reading: () => this.reading,
    attachments: () => this.attachments,
    action: (key, work, reportError, options) => this.action(key, work, reportError, options),
    pending: key => this.pendingActions.has(key),
    request: (command, result, roomId, options) => this.request(command, result, roomId, options),
    requests: () => this.requests,
    stale: check => this.abortWhenStale(check),
    loadProfiles: ids => this.loadProfiles(ids),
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
    action: (key, work, reportError) => this.action(key, work, reportError),
    pending: key => this.pendingActions.has(key),
    request: (command, roomId, signal) => this.request(command, undefined, roomId, { signal }),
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
    action: (key, work, reportError) => this.action(key, work, reportError),
    pending: key => this.pendingActions.has(key),
    until: (ready, signal) => this.waitForState(ready, signal),
    request: (command, result, roomId, options) => this.request(command, result, roomId, options),
    send: command => this.connection.send(command),
    subscribe: listener => this.subscribe(listener),
    retirePlayer: (id, reason) => this.retireWatchPlayer(id, reason),
    refreshActivity: () => this.refreshActivity(),
    browseRooms: () => this.reading.browseRooms(),
    report: error => this.reportActionError(error),
    changed: () => this.patch({}),
  });
  private captureLifetime = new AbortController();
  private readonly pendingActions = new Set<string>();
  private readonly stages = new RoomStages({
    view: () => this.view,
    app: () => this.appLink.current,
    media: () => this.media,
    request: (command, signal, roomId) => this.request(command, undefined, roomId, { signal }),
    remember: edit => this.setQuality("picture" in edit
      ? { ...edit.picture, maxAudioBitrate: this.view.quality.maxAudioBitrate }
      : { ...this.view.quality, maxAudioBitrate: edit.audioBitrate }),
    retire: (id, expected, roomId) => this.screens.retirePublication(id, expected, roomId),
    changed: () => this.patch({}),
  });
  private conversation = new ChannelConversation({
    context: () => ({ sessionId: this.view.sessionId, state: this.view.state, connected: this.view.connection === "connected" }),
    host: roomId => this.hosting.host(roomId),
    pending: (requestId, bindingId) => this.requests.waiting(requestId)?.bindingId === bindingId
      || this.reading.awaitsInteraction(requestId, bindingId),
    send: (packet, requestId) => {
      if (this.view.connection !== "connected" || this.connection.socket?.readyState !== WebSocket.OPEN) throw new Error("disconnected");
      this.connection.write({ type: "conversation", packet, requestId });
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
    this.viewing.clearPlaybackErrors(streams.keys());
    this.patch({ streams, screenInputs });
  },
    (peer, kind, data) => kind === "chunk" ? this.delivery.chunk(peer, data as Uint8Array) : this.delivery.control(peer, data as string),
    (peer, ready) => { this.delivery.lane(peer, ready); this.attachments.peerState(peer); },
    (pair, channel) => this.input.setChannel(pair, channel), { target: () => this.view.screenBufferTargetMs,
      isLocalScreen: id => this.view.localScreens.has(id),
      changed: screenBufferStatus => { if (screenBufferStatus !== this.view.screenBufferStatus) this.patch({ screenBufferStatus }); } },
    () => this.appLink.current?.connected ? this.appLink.current : undefined);
  voicePlaybackObservation = this.media.voicePlaybackObservation.bind(this.media);
  private delivery: ByteDelivery = new ByteDelivery({
    send: (peer, kind, data, labels) => this.media.sendData(peer, kind, data, labels),
    drop: (peer, label) => this.media.cancelChunks(peer, label),
  }, {
    read: (key, offset, length) => this.attachments.read(key, offset, length),
    write: (key, offset, bytes) => this.attachments.write(key, offset, bytes),
    complete: key => this.attachments.complete(key),
    failed: (key, code) => this.attachments.failed(key, code),
  });
  readonly attachments = new ChannelAttachments(command => this.request(command).catch(error => {
    if (command.type === "observe_files" && error instanceof Error && error.message === "control_frame_too_large") this.reportActionError(error);
    throw error;
  }), this.delivery,
    key => messageRemoved(this.reading.history(key.roomId)?.changes, key.messageSeq),
    key => this.reading.history(key.roomId)?.messages?.find(message => message.seq === key.messageSeq),
    (peer, roomId) => this.media.fileDataReady(peer, roomId));
  /** Not private: a restore as the room's creator installs the room through the next session's archives. */
  readonly archives = new RoomArchives({
    view: () => this.view,
    app: () => this.appLink.current,
    credential: () => this.credential,
    context: () => this.sessionContext(),
    stale: check => this.abortWhenStale(check),
    until: ready => this.waitForState(ready),
    action: (key, work, reportError) => this.action(key, work, reportError),
    request: command => this.request(command),
    hosting: () => this.hosting,
    attachments: () => this.attachments,
    conversation: () => this.conversation,
    browse: roomId => this.browse(roomId),
    reading: roomId => this.reading.get(roomId)?.ready,
    allocateRoom: settings => this.roomAdmission.allocate(settings),
    loadProfiles: ids => this.loadProfiles(ids),
    lifetime: () => this.captureLifetime.signal,
  });

  getSnapshot = (): ChannelView => this.view;
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  setScreenBufferTarget = (target: number | null): void => {
    saveRoomPreferences({ screenBufferTargetMs: target });
    this.patch({ screenBufferTargetMs: target });
    this.media.refreshScreenBufferTarget();
  };
  queryProfiles = this.profiles.query;
  loadProfiles = this.profiles.load;
  screenPlaybackError = this.viewing.playbackError;
  screenPreviewFailure = this.screens.previewFailure;
  clearScreenPreviewFailure = this.screens.clearPreviewFailure;
  screenPresentation = this.viewing.presentation;
  setQuality = (profile: QualityProfile): void => {
    if (!supportsCaptureProfile(profile)) throw new Error("capture_quality_unsupported");
    savePreferredQuality(profile);
    this.patch({ quality: profile });
  };
  setEncodingExecution = (encodingExecution: EncodingExecution): void => { this.patch({ encodingExecution }); };
  setCaptureOptions = (change: CaptureOptions): void => { this.patch({ captureOptions: { ...this.view.captureOptions, ...change } }); };

  setVideoCodecMode = (videoCodecMode: BrowserVideoCodecMode): void => {
    this.patch({ videoCodecMode });
  };

  private patch(patch: Partial<Omit<ChannelView, keyof VoicePreferences>>): void {
    const { browserScreenActive, ownedScreens: stageScreens, pending: stagePending } = this.stages.viewSlice();
    const ownedScreens = new Set([...this.appLink.current?.screens ?? [], ...stageScreens]);
    const nextPending = new Set([...this.pendingActions, ...stagePending]);
    const pending = nextPending.size === this.view.pending.size && [...nextPending].every(key => this.view.pending.has(key))
      ? this.view.pending : nextPending;
    const localScreens = new Set(ownedScreens);
    for (const publication of (patch.state ?? this.view.state)?.publications ?? []) {
      if (publication.kind === "screen" && this.appLink.isLocalEndpoint(publication.sessionId)) localScreens.add(publication.id);
    }
    this.viewing.clearPlaybackErrors(localScreens);
    const remoteControls = new Map([...(patch.remoteControls ?? this.view.remoteControls)].filter(([id]) => ownedScreens.has(id)));
    const errorRoomId = "error" in patch ? patch.errorRoomId : this.view.errorRoomId;
    const state = "state" in patch ? patch.state : this.view.state;
    this.view = { ...this.view, ...patch, ...this.voice.preferences(),
      ...this.screens.viewSlice(),
      ...this.viewing.viewSlice(),
      hostingRestoreFailure: this.hosting.restoreFailure, pending, ...this.chat.viewSlice(), errorRoomId, watchPlayers: new Map(this.stages.players()), pendingOwnedWatches: this.watchSharing.pendingOwned(),
      ...this.appLink.viewSlice(state), browserScreenActive, ownedScreens, localScreens, remoteControls };
    for (const listener of this.listeners) listener();
  }

  start = (): Promise<void> | void => {
    if (this.closed) return this.connect();
  };

  setFeedbackSound = this.feedback.setSound;
  previewFeedbackSound = this.feedback.preview;
  setFeedbackClip = this.feedback.setClip;
  setConversationPopout = this.feedback.setPopout;

  private connect(): Promise<void> | void {
    const firstConnection = this.closed;
    if (firstConnection) {
      this.closed = false;
      this.media.prepareStandby();
      this.feedback.open();
    }
    this.releaseDebug ??= registerDebugCollector("channel", () => {
      const { state, sessionId } = this.view;
      debugSample("channel", "session-snapshot", () => ({
        sessionId, connection: this.view.connection, receivedProjection: !!state,
        socketBufferedBytes: this.connection.socket?.bufferedAmount,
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
      debugSample("channel", "media-snapshot", () => ({ sessionId, connection: this.view.connection,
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
          processingRequested: this.view.voiceInput.voiceProcessing, strongerSuppressionRequested: !!this.view.voiceInput.strongerSuppression,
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
            localSource: this.view.localScreens.has(publication.id) }),
        })),
        rooms: state.channel.rooms.filter(room => can(room, "read")).map(room => ({ roomId: room.id, bindingId: room.delivery?.bindingId ?? null, writerSessionId: room.delivery?.hostSessionId ?? null })),
        pairs: state.pairs.map(({ id, peerId, rooms, incoming, outgoing }) => ({ pairId: id, peerId, rooms, incoming, outgoing })),
      }));
    });
    // Load WASM before opening the socket and starting the Domain's first-frame deadline.
    const pending = this.conversation.initialize();
    // Overlap the first App profile read with WASM and the socket handshake.
    // A retry skips it so a slow App cannot exhaust another first-frame deadline.
    const port = firstConnection && !this.credential && !this.view.sessionId && !stored(nameKey) ? clientRuntimePort() : null;
    const profile = port === null ? undefined : this.appLink.joinProfile(port);
    return this.connection.open(pending, () => this.joinAttempt(profile));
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
          sentBootstrap = this.ownerBootstrap;
          this.appLink.joining(!credential && !sentBootstrap && !this.view.sessionId && !joinName && !joinAvatar);
          this.connection.write({ type: "join", ...PRODUCT_VERSION, canUsePeerTransport: hasPeerTransport(), canPatchState: true,
            name: joinName, ...(joinAvatar ? { avatar: joinAvatar } : {}), credential, ownerKey: sentBootstrap?.key, sessionId: this.view.sessionId ?? undefined });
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
      const identityKey = JSON.stringify([event.state.channel.id, event.selfProfile.id]);
      const readmit = !!this.view.sessionId && !resumed && this.historyOwner === identityKey;
      // A fresh session can arrive before the private room writer registers.
      // Keep only the ids we were allowed to read, never a previous grant or binding.
      const previousRooms = readmit ? this.roomSnapshot?.channel.rooms : undefined;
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
        const parameter = bootstrap.parameter;
        // A manual Server link still provides admission on reload if storage failed.
        if (parameter && (saved || parameter === "launch")) {
          const parameters = new URLSearchParams(location.hash.slice(1));
          if (parameters.get(parameter) === bootstrap.key) {
            const remaining = [...parameters].filter(([name, value]) => name !== parameter || value !== bootstrap.key);
            const hash = new URLSearchParams(remaining).toString();
            try {
              history.replaceState(history.state, "", location.pathname + location.search + (hash ? `#${hash}` : ""));
            } catch { /* The welcome credential owns reconnect even if URL editing is unavailable. */ }
          }
        }
      }
      const restoredProfiles = this.profiles.welcome(event.selfProfile, event.state.users, this.historyOwner === identityKey);
      const forwardingLimit = this.forwarding.admit(identityKey, resumed);
      if (this.historyOwner !== undefined && this.historyOwner !== identityKey) {
        this.roomAdmission.identityChanged();
        this.chat.discardRetries();
        const removed = this.reading.identityChanged();
        this.patch({ ...this.chat.historyView(removed), readByRoom: {}, voicePlaybackByUser: new Map(), sourceReactions: new Map() });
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
      this.applyState(event.state, true, previousRooms);
      if (readmit) {
        this.stages.readmit((roomId, signal, attempt) => this.recovery.admit(roomId, signal, attempt),
          (roomId, id) => this.recovery.retained(roomId, id, "screen"), this.reportActionError);
        this.watchSharing.readmit();
        this.voice.readmitParticipation((roomId, signal, attempt) => this.recovery.admit(roomId, signal, attempt), this.reportActionError);
      }
      this.appLink.syncHelper();
      void this.resumeWatches();
      const socket = this.connection.socket, current = () => this.connection.socket === socket && this.view.sessionId === event.sessionId && !this.closed;
      void this.hosting.restore(event.sessionId, current, skipRestoreRoom, this.reading.prioritizedHostRooms());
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
      void this.conversation.receive(event.packet).catch(() => {});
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
      if (event.payload !== null) this.media.signal(event.pairId, event.payload, wireBytes);
    } else if (event.type === "error") {
      if (event.roomId !== undefined && event.roomId !== this.roomId) return;
      if (this.view.connection !== "connected" || event.code === "invalid_credential") {
        this.closeConnection();
      }
      this.patch({ error: event.code });
    }
  }

  private applyState(state: ChannelSnapshot, restoring = false, priorRooms?: ChannelSnapshot["channel"]["rooms"]): void {
    const sessionId = this.view.sessionId;
    if (!sessionId) return;
    const previous = this.roomSnapshot;
    this.forwarding.forgetDeselected(previous, state);
    // Keep room facts independently of the current view.
    this.roomSnapshot = withoutRoomPictures(state);
    this.screens.update(state);
    this.stages.reconcileAvailability(state);
    const refreshHelper = this.appLink.update(state, previous, restoring);
    const previousRooms = previous?.channel.rooms;
    this.viewing.withdrawUnplayed(state, previous, restoring, sessionId);
    const own = state.sessions.find(session => session.id === sessionId);
    const userId = own?.userId;
    const readByRoom = this.reading.projectMarkers(state, userId);
    this.stages.reconcileBrowsers(state.publications);
    this.voice.update(state);
    if (!restoring && previous && previous.channel.id === state.channel.id) {
      this.feedback.voiceDelta(previous, state, sessionId);
    }
    const successors = this.viewing.update(state, previous, restoring);
    this.stages.reconcileWatches(this.roomSnapshot, previous, restoring);
    const visible = this.projectActivity(state);
    // The channel can route an unpublish only once the writer has projected its ID.
    if (!restoring && previous && visible.publications.length !== state.publications.length) {
      for (const { id, sessionId: owner } of state.publications) {
        if (owner === sessionId && !visible.publications.some(p => p.id === id) && !previous.publications.some(p => p.id === id))
          this.connection.write({ type: "unpublish", publicationId: id });
      }
    }
    const sameChannel = !previous || previous.channel.id === state.channel.id;
    const canRead = (id: string) => sameChannel && state.channel.rooms.some(room => room.id === id && can(room, "read"));
    this.reading.update(previousRooms, sameChannel, restoring, canRead);
    const recoveringRooms = this.recovery.update(state, priorRooms);
    this.roomAdmission.update(state, previousRooms, recoveringRooms, sameChannel, restoring);
    const freshBindings = this.reading.rebind(state, previousRooms);
    this.requests.update(state);
    const dropped = this.reading.dropReaders(id => !canRead(id) || freshBindings.has(id));
    this.chat.update(state, canRead);
    const revokedRoom = !restoring && sameChannel && previousRooms?.some(prior => can(prior, "read") && !canRead(prior.id));
    const updatedProfiles = this.profiles.update(state, revokedRoom, userId);
    const profiles = updatedProfiles ?? this.view.profiles;
    const prevVoicePlayback = this.view.voicePlaybackByUser;
    const voicePlaybackByUser = !sameChannel
      ? (prevVoicePlayback.size ? new Map() : prevVoicePlayback)
      : [...prevVoicePlayback.keys()].every(id => state.users.some(user => user.id === id))
        ? prevVoicePlayback
        : new Map([...prevVoicePlayback].filter(([id]) => state.users.some(user => user.id === id)));
    this.patch({ state: visible, profiles, self: userId ? userProfile(state, profiles, userId) ?? null : null, readByRoom,
      recoveringRooms,
      siteURL: this.siteURL(state),
      voicePlaybackByUser,
      ...this.chat.historyView(dropped),
      sourceReactions: this.chat.liveSourceReactions(state, canRead, freshBindings),
    });
    this.viewing.follow(state, previous, restoring, successors);
    this.profiles.refreshRoom();
    if (refreshHelper) this.appLink.syncHelper();
    this.hosting.update(state);
    if (this.view.connection === "connected") for (const room of state.channel.rooms) {
      if (!restoring && room.available && previousRooms?.some(previous => previous.id === room.id && !previous.available)) this.voice.resumed(state, room.id);
      if (room.id !== this.roomId && room.reading && can(room, "read") && room.available
        && previousRooms?.some(previous => previous.id === room.id && !previous.available)) {
        this.reading.browsing(room.id);
      }
    }
    this.forwarding.apply(sessionId, this.roomSnapshot, userId);
    this.input.update();
    this.reading.browseRooms();
  }

  private reconcileLocalMedia(state: ChannelSnapshot): void {
    this.unpublishMissing(state);
    for (const publication of state.publications) {
      if (publication.sessionId !== this.view.sessionId || publication.kind !== "screen") continue;
      const share = this.stages.get(publication.roomId)?.screens.get(publication.id);
      if (share?.browser && share.paused !== undefined && share.paused !== publication.paused)
        this.connection.write({ type: "set_paused", publicationId: publication.id, paused: share.paused });
    }
    this.voice.reconcile(state);
  }

  /** Withdraws this session's publications that no local capture carries, only in one room and kind when given. */
  private unpublishMissing(state: ChannelSnapshot, scope?: { roomId: string; kind: "screen" | "voice" }): void {
    for (const publication of state.publications) {
      const local = publication.kind === "voice" ? this.voice.hasCapture(publication.id)
        : this.stages.get(publication.roomId)?.screens.get(publication.id)?.browser;
      if (publication.sessionId !== this.view.sessionId || local
        || scope && (publication.roomId !== scope.roomId || publication.kind !== scope.kind)) continue;
      this.connection.write({ type: "unpublish", publicationId: publication.id });
    }
  }

  /** The site's address for other people, which the site states and may be without. */
  private siteURL(state: Pick<ChannelSnapshot, "invitationOrigin"> | null | undefined = this.view.state): string | null {
    return state?.invitationOrigin ? new URL(location.pathname, state.invitationOrigin).href : null;
  }

  /** The one entry through which every owner sends a request. */
  private request(...request: Parameters<ChannelRequests["request"]>): Promise<void> {
    return this.requests.request(...request);
  }

  /** The one entry through which every owner links the App. */
  private connectApp(signal: AbortSignal | undefined, verifiedHealth?: unknown): Promise<ChannelApp> {
    return this.appLink.connect(signal, verifiedHealth);
  }

  temporaryAddressAction = this.appLink.temporaryAddressAction;
  tunnelAddressAction = this.appLink.tunnelAddressAction;
  activateApp = this.appLink.activate;
  inputPolicy = this.appLink.inputPolicy;
  inputDecide = this.appLink.inputDecide;
  inputSimultaneous = this.appLink.inputSimultaneous;
  inputShortcut = this.appLink.inputShortcut;

  private async action<T>(key: string, work: () => Promise<T>, reportError: boolean | (() => boolean) = true, options: { clearError?: boolean } = {}): Promise<T> {
    if (this.pendingActions.has(key)) throw new Error("operation_pending");
    this.pendingActions.add(key);
    const failed = this.beginActionFeedback(reportError, options.clearError);
    try { return await work(); }
    catch (error) { failed(error); throw error; }
    finally { this.pendingActions.delete(key); this.patch({}); }
  }

  private beginActionFeedback(reportError: boolean | (() => boolean), clearError = true): (error: unknown) => void {
    const socket = this.connection.socket;
    const ownsError = () => typeof reportError === "function" ? reportError() : reportError;
    this.patch(ownsError() && clearError ? { error: null } : {});
    return error => {
      if (this.connection.socket === socket && ownsError()) this.reportActionError(error);
    };
  }

  private reportActionError = (error: unknown): void => {
    const code = error instanceof DOMException ? error.name : error instanceof Error ? error.message : "operation_failed";
    if (code !== "AbortError") this.patch({ error: code });
  };

  browse = (roomId: string): void => {
    this.roomId = roomId;
    this.reading.browse(roomId);
  };

  reopenRoom = async (roomId: string): Promise<void> => {
    const { state, self, sessionId, connection } = this.view;
    if (connection !== "connected" || !self || state?.channel.hostingMode !== "lightweight"
      || !state.channel.rooms.some(room => room.id === roomId && room.creatorId === self.id && !room.available)
      || this.pendingActions.has(`reopen:${roomId}`)) return;
    const socket = this.connection.socket;
    const current = () => !this.closed && this.connection.socket === socket && this.view.connection === "connected" && this.view.sessionId === sessionId;
    await this.action(`reopen:${roomId}`, () => this.hosting.reopen(roomId, current, (ready, started) => {
      const remaining = roomRequestTimeout - (performance.now() - started);
      if (remaining > 0) return this.waitForState(ready, undefined, remaining);
    }), () => this.roomId === roomId);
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
  loadMessage = this.chat.loadMessage;
  findUnreadMessage = this.chat.findUnread;

  refreshReadMarkers = this.reading.refreshMarkers;
  markRead = this.reading.markRead;

  updateProfile = ({ name, avatar }: ProfileUpdate): Promise<void> => {
    this.appLink.retireDefaultAdoption();
    return this.action("profile", async () => {
      await this.request({ type: "set_profile", name, avatar });
      if (name !== undefined) stored(nameKey, name.trim());
    }, false);
  };
  hideOfflineMember = (userId: string): Promise<void> =>
    this.action(`hide-offline:${userId}`, () => this.request({ type: "hide_offline_member", userId }), false);
  updateDomain = (settings: Partial<DomainSettings>): Promise<void> => this.action("domain", () => this.request({ type: "update_domain", ...settings }), false);
  setRoomCreationPolicy = (policy: Extract<ChannelCommand, { type: "set_room_creation_policy" }>["policy"]): Promise<void> =>
    this.action("domain", () => this.request({ type: "set_room_creation_policy", policy }), false);
  setHostingMode = (mode: Extract<ChannelCommand, { type: "set_hosting_mode" }>["mode"]): Promise<void> =>
    this.action("domain", () => this.request({ type: "set_hosting_mode", mode }), false);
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
    let topology: ChannelTopology | undefined;
    await this.request({ type: "room_topology", roomId, publicationId }, event => {
      if (event.type !== "topology") throw new Error("invalid_response");
      topology = event.topology;
    }, roomId, { signal });
    current(); signal?.throwIfAborted();
    context.current();
    if (!topology || topology.bindingId !== context.bindingId || (publicationId
      ? topology.screen?.publicationId !== publicationId || topology.screen.sourceSessionId !== context.sourceSessionId
      : topology.screen !== null)) throw new Error("invalid_response");
    return topology;
  };

  connectionMetrics = (roomId: string, publicationId?: string) => this.media.connectionMetrics(roomId, publicationId);

  appConnectionMetrics = this.appLink.metrics;

  nativeRoomOpenFailure = this.archives.nativeRoomOpenFailure;
  roomBackupAvailable = this.archives.roomBackupAvailable;
  roomArchiveAction = this.archives.roomArchiveAction;
  exportRoomBackup = this.archives.exportRoomBackup;
  exportRoomCopy = this.archives.exportRoomCopy;

  private waitForState(ready: () => boolean, signal?: AbortSignal, timeout = roomRequestTimeout): Promise<void> {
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
      const timer = setTimeout(() => finish(new Error("request_timeout")), Math.ceil(timeout));
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  /** Opens a session as the restored identity. The server may still be settling the restore, so its Welcome can come
   *  late: the wait ends with that Welcome, a closed session or a cancelled lifetime, and the site entry says when it is
   *  long. Every new attempt in between, after a lost socket, a wake or the person's reconnect, carries the admission;
   *  none sends the restore again. */
  async admitArchive(identity: ArchivedIdentity): Promise<void> {
    const { domainId, userId, skipRoom } = identity;
    this.provisionalCreator = !!skipRoom;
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

  commitCreator(): void {
    this.provisionalCreator = false;
    if (stored(credentialKey, this.credential) !== this.credential) this.patch({ error: "backup_identity_not_saved" });
    try { history.replaceState(null, "", location.pathname + location.search); }
    catch { /* The active session already uses the imported account. */ }
  }

  inspectRoomCopy = this.archives.inspectRoomCopy;
  importRoomCopy = this.archives.importRoomCopy;
  installRoomBackup = this.archives.installRoomBackup;

  updateRoom = (roomId: string, settings: Partial<RoomSettings>): Promise<void> => this.action(`room:${roomId}`, () => this.request({ type: "update_room", roomId, ...settings }), false);
  setForwardingLimit = this.forwarding.setLimit;
  appRelayCapacity = this.forwarding.appRelayCapacity;
  setAppRelayOverride = this.forwarding.setAppRelayOverride;
  deleteRoom = (roomId: string, deleteData: boolean, localResult?: AbortSignal): Promise<{ dataRemoved: boolean }> => this.action(`delete:${roomId}`, async () => {
    const socket = this.connection.socket;
    const hosted = this.view.state?.channel.hostingMode === "hosted";
    if (this.view.errorRoomId === roomId) this.clearError();
    let dataRemoved: boolean | undefined;
    try {
      await this.request({ type: "delete_room", roomId, deleteData }, event => {
        if (event.type !== "deleted") throw new Error("invalid_response");
        dataRemoved = event.dataRemoved;
      });
      if (dataRemoved === undefined) throw new Error("invalid_response");
    } catch (error) {
      const failure = hosted && error instanceof Error && error.message === "storage_failed"
        ? new Error("hosted_room_deletion_failed") : error;
      if (this.connection.socket === socket && (!localResult || localResult.aborted)) {
        this.patch({ error: failure instanceof Error ? failure.message : "operation_failed", errorRoomId: roomId });
      }
      throw failure;
    }
    if (this.roomId === roomId) this.browse("");
    if (deleteData && !dataRemoved && this.connection.socket === socket && (!localResult || localResult.aborted))
      this.patch({ error: "room_data_removal_unconfirmed", errorRoomId: roomId });
    return { dataRemoved };
  }, false);

  issueRoomCode = (roomId: string, requirePassword: boolean) => this.action(`issue-room-code:${roomId}`, async () => {
    const channel = this.view.state?.channel;
    if (!channel?.roomInviteCodes || !channel.rooms.find(room => room.id === roomId)?.capabilities.inviteCode)
      throw new Error("unsupported");
    let code: string | undefined;
    await this.request({ type: "issue_room_code", roomId, requirePassword }, (event, id) => {
      if (id !== roomId || event.type !== "room_code") throw new Error("invalid_response");
      code = event.code;
    });
    if (!code) throw new Error("invalid_response");
    return code;
  }, false);
  enterRoomCode = (code: string, password?: string): Promise<string> => this.action("enter-room-code", async () => {
    if (!this.view.state?.channel.roomInviteCodes) throw new Error("unsupported");
    let roomId: string | undefined;
    await this.request({ type: "enter_room_code", code, password }, (_, id) => { roomId = id; });
    if (!roomId) throw new Error("invalid_response");
    return roomId;
  }, false);
  enterRoom = (roomId: string, password: string): Promise<void> => this.action(`enter:${roomId}`, () => this.request({ type: "enter_room", roomId, password }), false);
  private roomInvitationURL(roomId: string, key: string): string | null {
    const site = this.siteURL();
    if (!site) return null;
    const url = new URL(site);
    url.hash = roomHash(roomId, key);
    return url.href;
  }
  getRoomInvite = async (roomId: string): Promise<RoomInvitationState> => {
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
      return key ? { state: "available", url: this.roomInvitationURL(roomId, key) } : { state: "missing" };
    }
    let invitation: RoomInvitationState | undefined;
    await this.request({ type: "get_room_invite", roomId }, event => {
      if (event.type !== "invite_state") throw new Error("invalid_response");
      const state = event.invitation;
      invitation = state.state === "available"
        ? { state: "available", url: this.roomInvitationURL(roomId, state.key) } : state;
    });
    if (!invitation) throw new Error("invalid_response");
    return invitation;
  };
  createRoomInvite = (roomId: string): Promise<string | null> => this.action(`invite:${roomId}`, async () => {
    let key: string | undefined;
    await this.request({ type: "room_invite", roomId }, event => {
      if (event.type !== "invite") throw new Error("invalid_response");
      key = event.key;
    });
    if (!key) throw new Error("invalid_response");
    return this.roomInvitationURL(roomId, key);
  }, false);
  revokeRoomAccess = (roomId: string, userId: string): Promise<void> => this.action(`revoke:${roomId}:${userId}`, () => {
    const admitted = this.roomAdmission.admitted();
    return this.request({ type: "revoke_room_access", roomId, userId }, () => {
      if (userId === this.view.self?.id) this.reading.forget(roomId);
      if (userId === this.view.self?.id && admitted?.roomId === roomId && this.roomAdmission.admitted() === admitted)
        this.roomAdmission.retire(admitted);
    });
  }, false);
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
  prepareWatchEmbed = this.watchSharing.prepareEmbed;
  startWatch = this.watchSharing.start;
  /** One address and one button: an embeddable page, a media address, or a webpage the linked App opens. */
  watchTogether = (roomId: string, target: SourceTarget, rawURL: string): Promise<"started" | "choosing"> => {
    const address = watchEntryURL(rawURL);
    const url = address?.href ?? rawURL.trim();
    if (canMoveWatchEmbed() && watchEmbed(url))
      return this.prepareWatchEmbed(roomId, target, url).then(() => "choosing" as const);
    const page = address && directWatchFormat(address) === undefined && this.view.appConnected && this.view.pagePlayer;
    return page ? this.prepareWatchPage(roomId, target, url).then(() => "choosing" as const)
      : this.startWatch(roomId, target, url);
  };
  prepareWatchPage = (roomId: string, target: SourceTarget | string, rawURL: string): Promise<void> => {
    if (typeof target === "string") return this.viewing.prepareWatchingPage(target);
    return this.watchSharing.preparePage(roomId, target, rawURL);
  };
  chooseCurrentWatchPage = this.watchSharing.chooseCurrentPage;
  watchPage = (roomId: string, target: SourceTarget | string): ReturnType<ChannelActions["watchPage"]> => {
    if (typeof target === "string") return this.viewing.watchingPage(target);
    return this.watchSharing.page(roomId, target);
  };
  selectWatchPage = async (roomId: string, target: SourceTarget | string, candidateId: string, mode?: "choose-source" | "original-page"): Promise<boolean> => {
    if (typeof target === "string") { await this.viewing.selectWatchingPage(target, candidateId); return true; }
    return this.watchSharing.selectPage(roomId, target, candidateId, mode);
  };
  startPageWatch = this.watchSharing.startPage;
  selectWatchSource = this.watchSharing.selectSource;
  inspectWatchMpdSource = this.watchSharing.inspectMpdSource;
  selectWatchMpdSource = this.watchSharing.selectMpdSource;
  discardWatchPreview = this.watchSharing.discardPreview;
  confirmWatchPreview = this.watchSharing.confirmPreview;
  focusWatch = this.viewing.focus;
  focusWatchPage = async (roomId: string, target: SourceTarget | string): Promise<void> => {
    if (typeof target === "string") await this.viewing.focusWatchingPage(target);
    else await this.watchSharing.focusPage(roomId, target);
  };
  watchMediaChoices = this.watchSharing.mediaChoices;
  setWatchByteSource = this.watchSharing.setByteSource;
  cancelWatchPage = this.viewing.cancelWatchPage;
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
    if (!this.view.state?.users.some(user => user.id === userId)) return;
    const existing = this.view.voicePlaybackByUser.get(userId);
    const value = { volume: 1, muted: false, ...existing, ...patch };
    if ((existing?.volume ?? 1) === value.volume && (existing?.muted ?? false) === value.muted) return;
    const values = new Map(this.view.voicePlaybackByUser);
    if (value.volume === 1 && !value.muted) values.delete(userId); else values.set(userId, value);
    this.patch({ voicePlaybackByUser: values });
  }

  /** Whether a connection attempt may be replaced while it waits for its Welcome. One carrying a one-time App ticket may
   *  not: the server spends the ticket on the first join it reads, so a second join would be refused while the first may
   *  still be admitted, and only the App's channel entry issues another. */
  canReplaceAttempt = (): boolean => this.ownerBootstrap?.parameter !== "launch";

  reconnect = this.connection.reconnect;
  wake = this.connection.wake;
  checkLiveness = this.connection.checkLiveness;

  private rejectRequests(message: string): void {
    this.profiles.cancelRead();
    this.requests.rejectAll(message);
  }

  private releaseSessionResources(readmit = false): void {
    if (!readmit) this.recovery.release();
    this.forwarding.release(readmit);
    this.connection.forgetCandidates();
    const previous = this.roomSnapshot;
    this.roomSnapshot = undefined;
    this.reading.release();
    this.screens.clearExternalPreviews();
    this.captureLifetime.abort();
    this.captureLifetime = new AbortController();
    if (readmit) {
      this.stages.keep(previous, this.view.sessionId!);
      this.voice.keepParticipation(previous, this.view.sessionId!, id => this.media.takeLocal(id));
    } else this.stages.close();
    this.viewing.releaseFollowing(readmit);
    this.screens.release();
    this.input.reset();
    this.delivery.reset();
    this.attachments.reset();
    this.media.reset();
    this.voice.forgetCaptures();
    this.appLink.forgetEndpoints();
    if (!readmit) this.voice.close();
    this.viewing.release();
  }

  private refreshActivity(): void {
    if (this.view.state) this.patch({ state: this.projectActivity(this.view.state) });
    this.input.update();
  }

  private projectActivity(state: ChannelSnapshot): ChannelSnapshot {
    const sessionId = this.view.sessionId;
    const subscriptions = state.subscriptions.filter(id => {
      const publication = state.publications.find(value => value.id === id);
      return publication?.kind === "voice" ? this.voice.joined(publication.roomId) : this.viewing.isWatching(id);
    });
    // Only authority updates retire leases and assign transports. Local stop
    // intent changes what this page presents, even while the host is unreachable.
    return {
      ...state,
      publications: state.publications.filter(publication => publication.sessionId !== sessionId
        || (publication.kind === "voice" ? this.voice.hasCapture(publication.id) : this.stages.get(publication.roomId)?.screens.has(publication.id))).map(publication => {
          const share = this.stages.get(publication.roomId)?.screens.get(publication.id);
          return publication.kind === "screen" ? { ...publication,
            paused: share?.browser ? share.paused ?? publication.paused : publication.paused,
            audience: publication.audience.filter(viewer => viewer.sessionId !== sessionId || this.viewing.isWatching(publication.id)),
          } : publication;
        }),
      voice: this.voice.project(state.voice),
      ...this.viewing.projectWatches(state),
      subscriptions,
    };
  }

  private beginRecovery(): void {
    this.media.cancelStandby();
    this.reading.cancelRetries();
    this.forwarding.suspend();
    this.reading.disconnect();
  }

  close = (): void => {
    this.closeConnection();
  };

  private closeConnection(error?: string): void {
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
    this.appLink.release();
    this.conversation.close();
    this.profiles.close();
    this.patch({ connection: "closed", state: null, sessionId: null, self: null, profiles: new Map(), refusedInvitation: undefined, retryInvitation: undefined, ...(error !== undefined && { error }) });
  }
}
