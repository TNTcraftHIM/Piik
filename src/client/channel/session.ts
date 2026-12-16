import { anySignal, BrowserUpdateRequired } from "../lib/abort-signal";
import { absoluteURL } from "../lib/absolute-url";
import { hasPeerTransport } from "../webrtc/availability";
import { isDocumentActive } from "../ui/document-active";
import type { NativeCaptureSelection } from "../native/capture-selection";
import { RoomCreationInterrupted } from "./room-creation";
import { YouTubeMedia } from "./watch-youtube-media";
import { PeerTubeMedia } from "./watch-peertube-media";
import { canMoveWatchEmbed, canWatchInBrowser, originalWatchURL, sharedWatchEmbed, watchEmbed } from "./watch-embed-source";
import { PageSuppliedMedia, preparePageSuppliedWatchMedia, preparePortableWatchMedia, observeWatchSources, directForwardMediaURL, type WatchMediaSources } from "./watch-page-media";
import { youtubeStartSeconds } from "./watch-youtube-source";
import { indexedMediaSelection } from "./watch-indexed-source";
import { defaultMpdTracks, supportsWatchTrack, watchOffers, watchRoutes, type WatchOffer } from "./watch-plan";
import { ByteDelivery } from "./byte-delivery";
import { readWatchBytes, sameWatchByteSource } from "./watch-bytes";
import { directWatchFormat } from "../../shared/watch-format";
import { z } from "zod";
import { WatchPlayer, type WatchClockIntent } from "./watch-playback";
import { canFollowInRoom, SourceFollowing } from "./source-following";
import { Stage, captureSource, releasePreparedWatch, type BrowserPublication, type SourceSelection, type ScreenShare } from "./stage";
import { HTMLVideoMedia, AppPageMedia, canReceivePeerWatch, createResourceWatchMedia, needsPeerWatchProbe, probeWatchHls, waitForWatchMedia, type WatchMedia } from "./watch-media";
import { can, viewSourceKey, watchMediaSource, type ViewSource, type WatchActivity, type WatchPlayback, type WatchSource, type WatchMode, type WatchByteSource, type WatchFormat } from "./protocol";
import { PRODUCT_VERSION } from "./product-version";
import { candidateGeneration } from "../webrtc/linear-ice-candidate";
import type { ReplayCandidates } from "./transport";
import { ChannelMedia } from "./media";
import type { SenderRates } from "./sender-rates";
import { waitForConnectionOperation } from "../webrtc/connection-operation";
import { RTC_STATS_SAMPLE_MS } from "../webrtc/stats";
import { ChannelInput } from "./input";
import { ChannelConversation } from "./conversation";
import { roomAddress, roomHash, selectedRoom } from "./navigation";
import { RoomReadMarkers } from "./read-markers";
import { historyProfileIds } from "./message-history";
import { RoomHistory, type CompletedPage, type HistoryRefresh } from "./room-history";
import { playerViewing, roomProfileIds, userProfile, type ParticipantViewing } from "./presentation";
import { HISTORY_INLINE_IMAGES, ChannelEventDecoder, encodeChannelCommand, DomainVersionMismatch, checkDomainVersion, createRoomCommand, roomSummarySchema, userSchema, type ChannelUser, type ProfilePage, type ProfileUpdate, type ChannelCommand, type ChannelEvent, type ChannelMessage, type ChannelReply, type ChannelSnapshot, type ChannelTopology, type ConversationReply, type ReceivedRecord, type DomainSettings, type MessageReactionSnapshot, type RoomInvitationState, type RoomSettings, type RoomSummary, type ScreenSource } from "./protocol";
import { requestBrowserRoomPersistence } from "./browser-room-persistence";
import { ChannelAttachments, type DraftFile, type PreparedFile } from "./attachments";
import { sourceActionKey, type SourceTarget, WatchAddInterrupted, messageRemoved, type ChannelActions, type HostMediaTarget, type CaptureOptions, type ChannelView, type ChatAttachmentPreparation, type ChatOptions, type SendingMessage, type SourceMicrophoneSettings } from "./types";
import { loadRoomHosting, roomDatabaseName } from "./hosting";
import { BrowserHosting, browserRoomStorage } from "./browser-hosting";
import type { BrowserRoomSnapshot, BrowserRoomStage } from "../../../crates/browser/src/hosting-contract";
import { AppPage, ChannelApp, RoomSettingsRejected, discoverChannelAppHealth, readAppDefaultProfile, type AppPageMediaSelection, type ChannelStopShortcut, type NativeCaptureSources, type NativeConnectionMetrics, type NativeExternalInputState, type NativeRelayCapacity } from "./app-link";
import { clientRuntimePort } from "../lib/app-launch";
import { captureCodec, type NativeCaptureTarget, type EncodingExecution, type NativePageMpdSelection, type NativePageMpdCatalog } from "../native/wire";
import type { TemporaryAddressAction } from "../native/temporary-address";
import type { RemoteControlMode } from "../remote-control/protocol";
import { readRoomPreferences, saveRoomPreferences, subscribeRoomPreferences, type RoomPreferences } from "../lib/room-preferences";
import { CHANNEL_EVENT_BYTES, U32_MAX, PROFILE_PAGE_SIZE } from "../../shared/core-limits";
import type { MicrophoneInput } from "../media/microphone-input";
import { playbackOutput } from "../media/playback-output";
import { VoiceParticipation, type VoiceCapture } from "./voice-participation";
import { debugError, debugEvent, debugSample, registerDebugCollector } from "../lib/debug";
import type { HostAudio } from "../media/host-audio";
import { diagnosticCaptureSettings, readPreferredQuality, savePreferredQuality, screenVideoSettings, supportsCaptureProfile, type QualityProfile } from "../media/quality";
import { type ScreenPlaybackError } from "../media/viewer-playback";
import { browserCaptureDevices } from "../media/capture-devices";
import type { RoomInteractionSession, RoomInteraction } from "../lib/room-interactions";
import { RoomReader } from "./room-reader";
import { isThrow } from "../../shared/room-interactions";
import { FeedbackAudio, type FeedbackCue, type FeedbackSound } from "./feedback-audio";
import { validateCustomFeedbackClip } from "./feedback-clip";
import type { BrowserCaptureSource } from "../media/quality";
import { loadCameraPreviews, type CameraPreview } from "../media/camera-previews";
import { prepareHostedRoomArchive, readBackup, writeBackup, type BackupMetadata, type RetainedBackupFile } from "./backup-archive";
import { NativeDomainHosting, NativeRoomHosting, roomRestoreRecovery } from "./hosting-api";
import type { RetainedFile } from "./file-store";
import { floorVideoCodecs, isBetterVideoCodec, sendableBetterVideoCodecs, supportsH264Receive, type BrowserVideoCodecMode, type BrowserVideoCodecPreference } from "../webrtc/video-codec";

const credentialKey = "piik.channel.credential";
const nameKey = "piik.channel.name";



interface RoomReading {
  reader: RoomReader;
  socket: WebSocket | null;
  ready: Promise<void>;
  awaitingReply?: boolean;
  history?: Promise<void>;
}

interface BrowseRetry {
  bindingId: string;
  timer?: ReturnType<typeof setTimeout>;
}

const roomRequestTimeout = 10_000;
const canRetryRoomRequest = (error: unknown) => error instanceof Error && [
  "request_timeout", "unknown_outcome", "room_busy", "room_host_offline", "room_control_busy", "room_path_unavailable", "room_delivery_unavailable",
].includes(error.message);

type RoomBackupMetadata = Extract<BackupMetadata, { kind: "room" }>;
type RoomHistorySource =
  | { kind: "copy"; stage: BrowserRoomStage; app: ChannelApp | undefined }
  | { kind: "restore"; archive: Blob; stage?: BrowserRoomStage; owner?: {
      current(): void; native?: Pick<NativeRoomHosting, "restore">;
    } };

interface ScreenWatch {
  playbackError?: ScreenPlaybackError;
  retry?: { controller: AbortController; available: () => boolean };
  controller: AbortController;
  operation?: Promise<void>;
}

interface PendingScreenCopy {
  pairId: string;
  flowId: string;
  publicationId: string;
  previousFlowId?: string | null;
  checkId?: string;
}

interface PendingScreenReference {
  checkId: string;
  costBps: number;
}

function fullHistoryCommand(roomId: string, before?: number): Extract<ChannelCommand, { type: "history" }> {
  return { type: "history", roomId, ...(before === undefined ? {} : { before }), parts: [HISTORY_INLINE_IMAGES] };
}

function conversationRequest(command: ChannelCommand) {
  switch (command.type) {
    case "chat": return { command, result: "confirmed" } as const;
    case "history": return { command, result: "history_page" } as const;
    case "history_seek": return { command, result: "history_seek_result" } as const;
    case "react": return { command, result: "reaction" } as const;
    case "edit_message": return { command, result: "message_edited" } as const;
    case "delete_message": return { command, result: "message_deleted" } as const;
    case "clear_history": return { command, result: "history_cleared" } as const;
  }
}

function acceptsChannelReply(command: ChannelCommand, event: ChannelReply): boolean {
  switch (command.type) {
    case "create_room": return event.type === "room_created";
    case "profiles": return event.type === "profiles";
    case "issue_room_code": return event.type === "room_code";
    case "room_invite": return event.type === "invite";
    case "get_room_invite": return event.type === "invite_state";
    case "room_topology": return event.type === "topology";
    case "delete_room": return event.type === "deleted";
    case "start_watch":
    case "join_watch":
      if (command.type === "join_watch" && command.mode === null) break;
      return event.type === "watch_ready";
  }
  return event.type === "done";
}

function stored(key: string, value?: string): string | null {
  try {
    if (value !== undefined) localStorage.setItem(key, value);
    return localStorage.getItem(key);
  } catch { return null; }
}

type OwnerBootstrap = { key: string; parameter?: "launch" | "owner"; restoredOwner?: { domainId: string; userId: string } };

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

class ChannelCommandRejected extends Error {}

export interface ChannelAccount {
  credential?: string;
  ownerBootstrap?: OwnerBootstrap;
  roomId: string;
}

export interface ArchivedIdentity {
  domainId: string;
  userId: string;
  credential?: string;
  ownerKey?: string;
  skipRoom?: string;
}

type RestoredRoom = { roomId: string; cached: boolean };
export type RestoreAsCreator = (identity: ArchivedIdentity,
  install: (session: ChannelSession, committed: () => void) => Promise<RestoredRoom>) => Promise<RestoredRoom>;

export type InvitationRefusal = (roomId: string, key: string) => void;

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

  private voicePreferences = {
    voiceInput: readRoomPreferences("voiceInput"),
    voiceTransmission: readRoomPreferences("voiceTransmission"),
  };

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
    ...this.voicePreferences,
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
    waitingForScreen: id => this.following.current(id)?.confirmed?.recovery === "screen",
    screenUnwatchPending: id => this.pendingActions.has(`watch:${id}`) && !this.watching.has(id)
      && this.following.current(id)?.state === "left",
    receiveStage: id => this.media.receiveStage(id, this.watching.has(id)
      || this.view.pending.has(`watch:${id}`) && this.following.current(id)?.state !== "left"),
  };
  private listeners = new Set<() => void>();
  private profileCache = new Map<string, ChannelUser>();
  private profileLoads = new Map<string, Promise<void>>();
  private missingProfiles = new Set<string>();
  private roomProfileRead?: { refresh: boolean };
  private readonly readMarkers = new RoomReadMarkers();
  private pendingRuntime?: Promise<void>;
  private socket: WebSocket | null = null;
  private forwardingBudget: ReturnType<ChannelConversation["forwardingBudget"]>;
  private limitedCopies: ReturnType<ChannelConversation["limitedCopies"]>;
  private limitedWatch?: { timer?: ReturnType<typeof setTimeout> };
  private screenCopyRead?: { pending: PendingScreenCopy | PendingScreenReference; controller: AbortController };
  private roomSnapshot: ChannelSnapshot | undefined;
  private retryFloorMs = 500;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private closed = true;
  private provisionalCreator = false;
  private canAdoptAppDefault = false;
  private appDefaultAdoption: AbortController | null = null;
  private releaseDebug?: () => void;
  private feedbackAudio = new FeedbackAudio();
  private feedbackImports = new Map<FeedbackCue, symbol>();
  private reactionNonce = 0;
  private credential = stored(credentialKey) ?? undefined;
  private rejectedCredential?: string;
  private ownerBootstrap = ownerBootstrapFromLocation();
  private roomId = selectedRoom();
  private requests = new Map<string, {
    kind: ChannelCommand["type"]; roomId?: string; bindingId?: string;
    writerResult?: ConversationReply["record"]["type"]; seekAfter?: number;
    resolve(): void; reject(error: Error): void; result?: (event: ChannelReply, replyRoomId?: string) => void;
  }>();
  private readonly hosting = new BrowserHosting({
    view: () => this.view,
    socket: () => this.socket,
    request: command => this.request(command),
    write: command => this.write(command),
    report: error => this.patch({ error }),
    restoreChanged: () => this.patch({}),
    failures: roomOpenFailures => this.patch({ roomOpenFailures }),
  });
  private app: ChannelApp | undefined;
  private appHelper?: { socket: WebSocket | null; sessionId: string; helperSessionId: string | null };
  private localNativeEndpoints = new Set<string>();
  private watching = new Map<string, ScreenWatch>();
  private historyOwner: string | undefined;
  private lastRoom?: string;

  private forgetRoom(id: string) {
    if (!this.historyOwner) return;
    if (this.lastRoom === id) this.lastRoom = undefined;
    const lastRoomByIdentity = readRoomPreferences("lastRoomByIdentity");
    if (lastRoomByIdentity[this.historyOwner] !== id) return;
    delete lastRoomByIdentity[this.historyOwner];
    saveRoomPreferences({ lastRoomByIdentity });
  }
  private readers = new Map<string, RoomReader>();
  private readings = new Map<string, RoomReading>();
  private browseRetries = new Map<string, BrowseRetry>();
  private get reading(): RoomReading | undefined { return this.readings.get(this.roomId); }
  private readingRooms = new Set<string>();
  private outgoingMessages = new Map<string, {
    bindingId: string; historyLineage?: string; content: string; files: PreparedFile[]; command: Extract<ChannelCommand, { type: "chat" }>;
  }>();
  /** Each room's unanswered send, owned by its sendChat call and published whole by every patch. */
  private sendingMessages: ChannelView["sendingByRoom"] = {};
  private nativeShares = new Map<string, {
    roomId: string;
    roomName: string;
    title: string;
    captureId: string;
    share: ScreenShare;
    sessionId: string;
  }>();
  private captureLifetime = new AbortController();
  private readonly pendingActions = new Set<string>();
  private readonly stages = new Map<string, Stage>();
  /** How this page follows each watch source or screen it follows, waits to follow or left, by the source's id. */
  private readonly following = new SourceFollowing(
    id => this.watching.has(id), id => !!this.watchPlayer(id), id => !!this.pendingWatchPlayer(id),
    (id, sessionId) => this.view.sessionId === sessionId || this.view.localScreens.has(id),
  );
  private readonly voiceCaptures = new Map<string, VoiceCapture>();
  private readonly voice = new VoiceParticipation({
    local: this.voiceCaptures,
    view: () => this.view,
    snapshot: () => this.roomSnapshot,
    lifetime: () => this.captureLifetime.signal,
    action: (key, work, reportError) => this.action(key, work, reportError),
    request: (command, signal) => this.request(command, undefined, "roomId" in command ? command.roomId : undefined, { signal }),
    send: command => this.send(command),
    write: command => this.write(command),
    unpublishMissing: (state, scope) => this.unpublishMissing(state, scope),
    publish: (roomId, stream, microphone, publicationId, signal, keepOnFailure) => this.publish("voice", roomId, stream, { microphone, publicationId, signal, keepOnFailure }),
    retire: id => this.retireVoiceCapture(id),
    refresh: () => this.refreshActivity(),
    levels: roomId => this.media.voiceActivity(roomId),
    preferences: () => this.voicePreferences,
    savePreferences: preferences => {
      this.voicePreferences = { ...this.voicePreferences, ...preferences };
      this.patch({});
      saveRoomPreferences(preferences);
    },
    feedback: sound => this.playVoiceFeedback(sound),
    report: error => this.patch({ error }),
  });
  private conversation = new ChannelConversation({
    context: () => ({ sessionId: this.view.sessionId, state: this.view.state, connected: this.view.connection === "connected" }),
    host: roomId => this.hosting.host(roomId),
    pending: (requestId, bindingId) => this.requests.get(requestId)?.bindingId === bindingId
      || [...this.readings.values()].some(({ reader }) => reader.bindingId === bindingId && reader.hasPendingInteraction(requestId)),
    send: (packet, requestId) => {
      if (this.view.connection !== "connected" || this.socket?.readyState !== WebSocket.OPEN) throw new Error("disconnected");
      this.write({ type: "conversation", packet, requestId });
    },
    reply: reply => this.receiveConversation(reply),
    projection: (roomId, output) => this.write({ type: "host_output", roomId, output }),
  });
  private input = new ChannelInput({
    context: () => ({ sessionId: this.view.sessionId, state: this.view.state,
      connected: this.view.connection === "connected" && this.socket?.readyState === WebSocket.OPEN }),
    register: command => this.request(command),
    send: (peer, frame) => this.media.sendInput(peer, frame),
    changed: inputChannels => this.patch({ inputChannels }),
  });
  private offlineCandidates: Extract<ChannelCommand, { type: "signal" }>[] = [];
  private media = new ChannelMedia(command => {
    this.send(command);
    if (command.type === "flow_state" && (command.state === "decoded" || command.state === "forwardable")) queueMicrotask(() => {
      const { sessionId, self, connection } = this.view, state = this.roomSnapshot;
      if (this.closed || !sessionId || !self || !state || connection !== "connected") return;
      if (state.pairs.some(pair => pair.outgoing.some(flow => flow.inputFlowId === command.flowId))) {
        this.applyForwarding(sessionId, state, self.id);
      }
    });
  }, (streams, screenInputs) => {
    for (const id of streams.keys()) {
      const watch = this.watching.get(id);
      if (watch) delete watch.playbackError;
    }
    this.patch({ streams, screenInputs });
  },
    (peer, kind, data) => kind === "chunk" ? this.delivery.chunk(peer, data as Uint8Array) : this.delivery.control(peer, data as string),
    (peer, ready) => { this.delivery.lane(peer, ready); this.attachments.peerState(peer); },
    (pair, channel) => this.input.setChannel(pair, channel), { target: () => this.view.screenBufferTargetMs,
      isLocalScreen: id => this.view.localScreens.has(id),
      changed: screenBufferStatus => { if (screenBufferStatus !== this.view.screenBufferStatus) this.patch({ screenBufferStatus }); } },
    () => this.app?.connected ? this.app : undefined);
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
    key => messageRemoved(this.readers.get(key.roomId)?.history.changes, key.messageSeq),
    key => this.readers.get(key.roomId)?.history.messages?.find(message => message.seq === key.messageSeq),
    (peer, roomId) => this.media.fileDataReady(peer, roomId));

  getSnapshot = (): ChannelView => this.view;
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  setScreenBufferTarget = (target: number | null): void => {
    saveRoomPreferences({ screenBufferTargetMs: target });
    this.patch({ screenBufferTargetMs: target });
    this.media.refreshScreenBufferTarget();
  };
  private mergeProfiles(users: readonly ChannelUser[]): void {
    const profiles = new Map(this.view.profiles);
    for (const user of users) {
      const summary = this.view.state?.users.find(value => value.id === user.id);
      if (!summary || summary.version === user.version) {
        profiles.set(user.id, user);
        this.profileCache.set(user.id, user);
      }
    }
    const selfId = this.view.state?.sessions.find(session => session.id === this.view.sessionId)?.userId ?? this.view.self?.id;
    this.patch({ profiles, self: profiles.get(selfId ?? "") ?? this.view.self });
  }
  private profileKey(id: string): string {
    return `${id}:${this.view.state?.users.find(user => user.id === id)?.version ?? "offline"}`;
  }
  private profileFresh(id: string): boolean {
    const user = this.view.profiles.get(id), summary = this.view.state?.users.find(user => user.id === id);
    return !!user && (!summary || user.version === summary.version);
  }
  private async readProfiles(query: { ids?: string[]; after?: string; query?: string }, signal?: AbortSignal): Promise<ProfilePage> {
    let page: ProfilePage | undefined;
    await this.request({ type: "profiles", ...query }, event => {
      if (event.type === "profiles") page = { profiles: event.profiles, total: event.total, nextCursor: event.nextCursor };
    }, undefined, { signal });
    if (!page) throw new Error("invalid_response");
    return page;
  }
  queryProfiles = (query: { after?: string; query?: string }, signal?: AbortSignal): Promise<ProfilePage> => this.readProfiles(query, signal);

  /** Fold arrivals during a profile read into the next page, using the latest room membership. */
  private refreshRoomProfiles(): void {
    const { state, sessionId } = this.view;
    if (!state || !sessionId) return;
    if (this.roomProfileRead) {
      this.roomProfileRead.refresh = true;
      return;
    }
    const history = [...this.readers.values()].flatMap(reader => historyProfileIds(reader.history.messages ?? []));
    // applyState has already evicted cached profiles with an older version.
    const ids = [...roomProfileIds(state, sessionId), ...history].filter(id => !this.view.profiles.has(id));
    if (!ids.length) return;
    const read = this.roomProfileRead = { refresh: false };
    void this.loadProfiles(ids).catch(() => {}).finally(() => {
      if (this.roomProfileRead !== read) return;
      this.roomProfileRead = undefined;
      if (read.refresh) this.refreshRoomProfiles();
    });
  }

  loadProfiles = async (requested: readonly string[]): Promise<ChannelUser[]> => {
    const ids = [...new Set(requested)];
    for (let offset = 0; offset < ids.length; offset += PROFILE_PAGE_SIZE) {
      const page = ids.slice(offset, offset + PROFILE_PAGE_SIZE);
      const waiting = new Set(page.flatMap(id => this.profileLoads.get(this.profileKey(id)) ?? []));
      const batch = page.filter(id => !this.profileFresh(id) && !this.missingProfiles.has(this.profileKey(id)) && !this.profileLoads.has(this.profileKey(id)));
      if (!batch.length) { await Promise.all(waiting); continue; }
      const keys = batch.map(id => this.profileKey(id));
      const socket = this.socket;
      const pending = this.readProfiles({ ids: batch }).then(page => {
        if (this.socket !== socket) return;
        for (let index = 0; index < batch.length; index++) if (!page.profiles.some(profile => profile.id === batch[index])) this.missingProfiles.add(keys[index]);
      }).finally(() => { for (const key of keys) if (this.profileLoads.get(key) === pending) this.profileLoads.delete(key); });
      for (const key of keys) this.profileLoads.set(key, pending);
      await Promise.all([...waiting, pending]);
    }
    return ids.flatMap(id => this.profileFresh(id) ? [this.view.profiles.get(id)!] : []);
  };
  screenPlaybackError = (id: string): ScreenPlaybackError | undefined => this.watching.get(id)?.playbackError;
  screenPreviewFailure = (id: string): string | undefined => this.screenStage(id)?.screens.get(id)?.previewFailure;
  clearScreenPreviewFailure = (id: string): void => {
    const share = this.screenStage(id)?.screens.get(id);
    if (!share?.previewFailure) return;
    delete share.previewFailure;
    this.patch({});
  };
  screenPresentation: ChannelActions["screenPresentation"] = (flowId, stream, state, playbackError) => {
    this.media.screenPresentation(flowId, stream, state, playbackError === undefined ? undefined : id => {
      const watch = this.watching.get(id);
      if (watch && !watch.retry && !this.view.localScreens.has(id)) watch.playbackError = playbackError;
    }, playbackError);
  };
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

  private scopedNativePreparation(state: ChannelView["state"] | undefined) {
    return this.app?.nativePreparation?.filter(attempt => state?.channel.rooms.some(room =>
      room.id === attempt.roomId && can(room, "read") && room.available && room.delivery?.bindingId === attempt.bindingId)
      && state?.publications.some(publication => publication.roomId === attempt.roomId && publication.id === attempt.publicationId));
  }

  private publishNativePreparation(): void {
    const nativePreparation = this.scopedNativePreparation(this.view.state);
    if (!nativePreparation?.length && !this.view.nativePreparation?.length) return;
    this.patch({ nativePreparation });
  }

  private patch(patch: Partial<Omit<ChannelView, keyof typeof this.voicePreferences>>): void {
    for (const [id, capture] of this.nativeShares) {
      if (this.app?.captureId(id) !== capture.captureId) this.nativeShares.delete(id);
    }
    let browserScreenActive = false;
    const ownedScreens = new Set(this.app?.screens);
    const nextPending = new Set(this.pendingActions);
    for (const stage of this.stages.values()) for (const share of stage.screens.values()) {
      ownedScreens.add(share.id);
      const capture = share.browser;
      if (capture && (capture.admitted || capture.readmission) && capture.stream.getVideoTracks()[0]?.readyState === "live") browserScreenActive = true;
      if (share.audioChange) nextPending.add(`source-audio:${share.id}`);
      if (share.microphoneChange?.current()) nextPending.add(`source-microphone:${share.id}`);
      if (share.qualityEdit?.current()) nextPending.add(`quality:${share.id}`);
    }
    const pending = nextPending.size === this.view.pending.size && [...nextPending].every(key => this.view.pending.has(key))
      ? this.view.pending : nextPending;
    const localScreens = new Set(ownedScreens);
    for (const publication of (patch.state ?? this.view.state)?.publications ?? []) {
      if (publication.kind === "screen" && this.localNativeEndpoints.has(publication.sessionId)) localScreens.add(publication.id);
    }
    for (const id of localScreens) {
      const watch = this.watching.get(id);
      if (watch) delete watch.playbackError;
    }
    const remoteControls = new Map([...(patch.remoteControls ?? this.view.remoteControls)].filter(([id]) => ownedScreens.has(id)));
    const errorRoomId = "error" in patch ? patch.errorRoomId : this.view.errorRoomId;
    const state = "state" in patch ? patch.state : this.view.state;
    this.view = { ...this.view, ...patch, ...this.voicePreferences,
      nativePreparation: "nativePreparation" in patch ? patch.nativePreparation : this.scopedNativePreparation(state),
      nativeShares: [...this.nativeShares].map(([id, { roomId, roomName, title }]) => ({ id, roomId, roomName, title })),
      recoveringViews: this.following.recoveringViews(),
      hostingRestoreFailure: this.hosting.restoreFailure, pending, sendingByRoom: this.sendingMessages, errorRoomId, waitingWatchPages: this.following.waitingIds(), watchPlayers: new Map(this.watchPlayers()), pendingOwnedWatches: this.pendingOwnedWatches(), pagePlayer: this.app?.pagePlayer ?? false, appConnected: !!this.app?.admittedEndpoint, appControlConnected: this.app?.connected ?? false,
      appPort: this.app?.connected ? this.app.port : undefined,
      diagnosticAppPort: this.app?.port,
      canManageSiteAddress: this.app?.connected === true && this.app.canManageSiteAddress,
      temporaryAddress: this.app?.temporaryAddress,
      backgroundVoiceShortcuts: this.app?.connected ? this.app.backgroundVoiceShortcuts : undefined,
      externalScreenInputAvailable: this.app?.connected === true && this.app.externalScreenInputAvailable,
      captureSystemPicker: this.app?.connected === true && this.app.captureSystemPicker, browserScreenActive, ownedScreens, localScreens, remoteControls };
    for (const listener of this.listeners) listener();
  }

  start = (): Promise<void> | void => {
    if (this.closed) return this.connect();
  };

  setFeedbackSound = (patch: Partial<RoomPreferences["feedbackSound"]>): void => {
    const update = (current: RoomPreferences["feedbackSound"]) => ({
      ...current, ...patch,
      ...(patch.muted && { muted: { ...current.muted, ...patch.muted } }),
      volume: Math.min(1, Math.max(0, patch.volume ?? current.volume)),
    });
    const saved = saveRoomPreferences(current => ({ feedbackSound: update(current.feedbackSound) }));
    this.applyFeedbackSound(saved ? readRoomPreferences("feedbackSound") : update(this.view.feedbackSound));
  };
  private releasePreferenceListener?: () => void;
  private applyFeedbackSound(feedbackSound: RoomPreferences["feedbackSound"]): void {
    this.patch({ feedbackSound });
    this.feedbackAudio.configure(feedbackSound);
    if (feedbackSound.enabled) this.feedbackAudio.activate();
  }
  previewFeedbackSound = this.feedbackAudio.preview;
  setFeedbackClip = async (cue: FeedbackCue, file: File | null): Promise<void> => {
    const operation = Symbol();
    this.feedbackImports.set(cue, operation);
    try {
      const clip = file ? await validateCustomFeedbackClip(file) : undefined;
      if (this.feedbackImports.get(cue) !== operation) throw new DOMException("Cancelled", "AbortError");
      const saved = saveRoomPreferences(({ feedbackSound }) => {
        const clips = { ...feedbackSound.clips };
        if (clip) clips[cue] = clip; else delete clips[cue];
        return { feedbackSound: { ...feedbackSound, clips } };
      });
      if (!saved) throw new Error("feedback_clip_storage_failed");
      this.applyFeedbackSound(readRoomPreferences("feedbackSound"));
    } finally { if (this.feedbackImports.get(cue) === operation) this.feedbackImports.delete(cue); }
  };

  private conversationPopout: { roomId: string; document: Document } | null = null;
  setConversationPopout = (roomId: string, document: Document | null): void => {
    this.conversationPopout = document ? { roomId, document } : null;
  };

  private playVoiceFeedback(sound: Extract<FeedbackSound, `voice-${string}`>): void {
    if (this.closed || !this.view.feedbackSound.enabled) return;
    this.feedbackAudio.play(sound);
  }

  private playRemoteVoiceDelta(previous: ChannelSnapshot, state: ChannelSnapshot, sessionId: string): void {
    if (this.closed || !this.view.feedbackSound.enabled) return;
    let joined = false, left = false;
    for (const room of state.channel.rooms) {
      if (!room.available || !can(room, "read") || !this.voice.joined(room.id)) continue;
      if (!previous.channel.rooms.some(prior => prior.id === room.id && prior.available)) continue;
      const selfBefore = previous.voice.some(member => member.roomId === room.id && member.sessionId === sessionId);
      const selfNow = state.voice.some(member => member.roomId === room.id && member.sessionId === sessionId);
      if (!selfBefore || !selfNow) continue;
      const before = new Set(previous.voice.filter(member => member.roomId === room.id && member.sessionId !== sessionId).map(member => member.sessionId));
      const now = new Set(state.voice.filter(member => member.roomId === room.id && member.sessionId !== sessionId).map(member => member.sessionId));
      for (const id of now) if (!before.has(id)) joined = true;
      for (const id of before) if (!now.has(id)) left = true;
    }
    if (joined) this.feedbackAudio.play("voice-join");
    else if (left) this.feedbackAudio.play("voice-leave");
  }

  private playFeedback(roomId: string, event: RoomInteraction): void {
    const self = this.view.self?.id;
    if (this.closed || !self || !this.view.feedbackSound.enabled || typeof document === "undefined" || typeof document.hasFocus !== "function") return;
    const popout = this.conversationPopout;
    const popoutFocused = popout?.roomId === roomId && isDocumentActive(popout.document);
    const mainActive = isDocumentActive(document);
    const viewingSameRoom = popoutFocused || (mainActive && this.roomId === roomId);
    if (event.payload.kind === "chat") {
      if (event.sender.peerId === self) return;
      if (event.messageSeq !== undefined && event.messageSeq <= (this.view.readByRoom[roomId] ?? 0)) return;
      if (viewingSameRoom) return;
      if (event.mentionedUserIds?.includes(self)) this.feedbackAudio.play("message-mention");
      else if (!mainActive) this.feedbackAudio.play("message");
      else this.feedbackAudio.play("message-soft");
      return;
    }
    const roomVisible = popoutFocused || (!document.hidden && this.roomId === roomId);
    if (!roomVisible) return;
    const reaction = event.payload.reaction;
    if (!isThrow(reaction)) {
      this.feedbackAudio.play(`reaction-${reaction}`);
      return;
    }
    const target = event.contentTarget;
    const recipient = target ? "messageSeq" in target
      ? this.readers.get(roomId)?.history.messages?.find(message => message.seq === target.messageSeq && message.id === target.messageId)?.userId
      : this.reactionSource(target.source, roomId)?.userId
      : event.payload.targetPeerId ?? event.sender.peerId;
    if (event.sender.peerId === self || recipient === self) this.feedbackAudio.play(`throw-${reaction}`);
  }

  private connect(acceptWelcome?: (event: Extract<ChannelEvent, { type: "welcome" }>) => string | undefined): Promise<void> | void {
    const firstConnection = this.closed;
    if (firstConnection) {
      this.closed = false;
      this.releasePreferenceListener = subscribeRoomPreferences(() => this.applyFeedbackSound(readRoomPreferences("feedbackSound")));
      if (typeof window !== "undefined") this.patch({ feedbackSound: readRoomPreferences("feedbackSound") });
      this.feedbackAudio.configure(this.view.feedbackSound);
    }
    this.releaseDebug ??= registerDebugCollector("channel", () => {
      const { state, sessionId } = this.view;
      debugSample("channel", "session-snapshot", () => ({
        sessionId, connection: this.view.connection, receivedProjection: !!state,
        socketBufferedBytes: this.socket?.bufferedAmount,
        retainedWatchPlayers: [...this.watchPlayers()].flatMap(([activityId, player]) => {
          if (!this.stages.get(player.roomId)?.watchReadmission(player)
            || state?.watchActivities.some(activity => activity.id === activityId)) return [];
          return [{ activityId, roomId: player.roomId, phase: "awaiting-readmission", player: player.diagnosticState }];
        }),
        roomOpenFailures: [...this.view.roomOpenFailures].map(([roomId, reason]) => ({ roomId, reason })),
        hostingRestoreFailure: this.view.hostingRestoreFailure ?? null,
        pendingActions: [...this.view.pending].map(key => key.split(":", 1)[0]),
        requests: [...this.requests].map(([requestId, { kind, roomId, bindingId }]) => ({ requestId, kind, roomId, bindingId })),
      }));
      if (!state || !sessionId) return;
      debugSample("channel", "media-snapshot", () => ({ sessionId, connection: this.view.connection,
        appControlReady: this.app?.connected ?? false, nativeSessionIds: [...this.localNativeEndpoints],
        nativePublicationIds: [...(this.app?.screens ?? [])],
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
        browserCaptures: [...this.stages].flatMap(([roomId, stage]) => [...stage.screens.values()].flatMap(share => {
          const capture = share.browser, track = capture?.stream.getVideoTracks()[0];
          if (!capture || !track) return [];
          return [{ roomId, publicationId: share.id, trackId: track.id, admitted: capture.admitted,
            paused: !track.enabled, muted: track.muted, state: track.readyState,
            initialSettings: capture.initialSettings, settings: diagnosticCaptureSettings(track) }];
        })),
        voiceCaptures: [...this.voiceCaptures].map(([publicationId, capture]) => ({
          publicationId, roomId: capture.roomId, admitted: capture.admitted,
          tracks: capture.stream.getAudioTracks().map(track => ({ trackId: track.id, enabled: track.enabled, muted: track.muted, state: track.readyState })),
        })),
        voice: state.voice.map(({ sessionId, roomId, muted, deafened }) => ({ sessionId, roomId, muted, deafened })),
        watchActivities: state.watchActivities.map(activity => {
          const stage = this.stages.get(activity.roomId);
          const player = stage?.watch(activity.id), candidate = stage?.candidate(activity.id);
          const plan = state.watchBytes.find(value => value.activityId === activity.id);
          return { roomId: activity.roomId, activityId: activity.id, publisherSessionId: activity.sessionId,
            viewers: activity.viewers.map(({ sessionId, state }) => ({ sessionId, state })),
            byteSource: activity.byteSource ?? null, sourceKind: activity.source.kind, byteFormat: activity.byteSource?.format ?? null,
            directMediaAvailable: activity.source.kind === "media" || !!activity.source.mediaUrl,
            timeline: activity.playback.timeline, waitingForReplacement: !!this.following.waitingFor(activity.id),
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
    const profile = port === null ? undefined : this.readJoinProfile(port);
    this.pendingRuntime = pending || undefined;
    if (!pending) return this.openSocket(profile, acceptWelcome);
    if (this.view.connection === "closed") this.patch({ connection: "connecting" });
    return pending.then(() => {
      if (this.pendingRuntime !== pending) return;
      this.pendingRuntime = undefined;
      try { this.openSocket(profile, acceptWelcome); }
      catch (error) {
        debugError("channel", "join-initialization-failed", error);
        this.closeConnection("disconnected");
      }
    }, error => {
      if (this.pendingRuntime !== pending) return;
      debugError("channel", "room-runtime-failed", error);
      const unsupported = typeof WebAssembly === "undefined" || error instanceof WebAssembly.CompileError || error instanceof WebAssembly.LinkError;
      this.closeConnection(unsupported ? "webassembly_unavailable" : "room_runtime_unavailable");
    });
  }

  private async readJoinProfile(port: number) {
    const lookup = this.appDefaultAdoption = new AbortController();
    try {
      const health = await discoverChannelAppHealth({ port, waitForPermission: false, signal: lookup.signal });
      if (health && !lookup.signal.aborted) return await readAppDefaultProfile(health, lookup.signal);
    } catch { /* App default profile is optional on first entry. */ }
    finally {
      if (this.appDefaultAdoption === lookup) this.appDefaultAdoption = null;
    }
    return null;
  }

  private openSocket(profile: ReturnType<typeof readAppDefaultProfile> | undefined, acceptWelcome?: (event: Extract<ChannelEvent, { type: "welcome" }>) => string | undefined): void {
    const url = new URL("/channel", location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url);
    const decoder = new ChannelEventDecoder();
    const credential = this.credential;
    const savedName = stored(nameKey) ?? "";
    let welcomedAt: number | undefined;
    let sentBootstrap: OwnerBootstrap | undefined;
    this.socket = socket;
    this.patch({ connection: this.view.sessionId ? "reconnecting" : "connecting" });
    socket.onopen = async () => {
      if (this.socket !== socket || this.closed) return;
      try {
        const defaults = profile && !credential && !savedName ? await profile : null;
        if (this.socket !== socket || this.closed) return;
        const joinName = defaults?.name ?? savedName, joinAvatar = defaults?.avatar ?? undefined;
        sentBootstrap = this.ownerBootstrap;
        this.canAdoptAppDefault = !credential && !sentBootstrap && !this.view.sessionId && !joinName && !joinAvatar;
        this.write({ type: "join", ...PRODUCT_VERSION, canUsePeerTransport: hasPeerTransport(), name: joinName, ...(joinAvatar ? { avatar: joinAvatar } : {}), credential, ownerKey: sentBootstrap?.key, sessionId: this.view.sessionId ?? undefined });
      } catch (error) {
        if (this.socket === socket && !this.closed) {
          debugError("channel", "join-initialization-failed", error);
          this.closeConnection(error instanceof Error ? error.message : "disconnected");
        }
      }
    };
    socket.onmessage = ({ data }) => {
      if (this.socket !== socket) return;
      let event: ChannelEvent | undefined;
      try {
        const text = String(data), wireBytes = new TextEncoder().encode(text).byteLength;
        if (wireBytes > CHANNEL_EVENT_BYTES) throw new Error("Channel event exceeds frame limit");
        const raw = JSON.parse(text);
        checkDomainVersion(raw, PRODUCT_VERSION);
        event = decoder.decode(raw, wireBytes);
      } catch (error) {
        if (error instanceof DomainVersionMismatch) {
          this.closeConnection(error.update === "participant" ? "page_update_required" : "domain_update_required");
          return;
        }
        debugError("channel", "message-decode-failed", error);
        this.patch({ error: "invalid_response" });
        // Later frames may omit pictures; recovery must start with a complete Welcome.
        socket.close();
        return;
      }
      if (!event) return;
      try {
        if (event.type === "error" && event.code === "invalid_credential" && credential !== undefined
          && this.view.connection !== "connected" && !acceptWelcome) {
          this.close();
          this.rejectedCredential = credential;
          this.credential = undefined;
          this.ownerBootstrap = undefined;
          this.connect();
          return;
        }
        if (event.type === "welcome") {
          const restored = sentBootstrap?.restoredOwner;
          if (restored && (event.state.channel.id !== restored.domainId || event.state.channel.ownerId !== restored.userId
            || event.state.sessions.find(value => value.id === event.sessionId)?.userId !== restored.userId)) {
            this.closeConnection("domain_restored_connection_failed");
            return;
          }
          const skipRoom = acceptWelcome?.(event);
          const bootstrap = sentBootstrap;
          acceptWelcome = undefined;
          sentBootstrap = undefined;
          this.receive(event, skipRoom, bootstrap);
          welcomedAt = performance.now();
        } else this.receive(event);
      } catch (error) {
        debugError("channel", "message-receive-failed", error, { type: event.type });
        try { this.closeConnection("disconnected"); }
        catch (closeError) { debugError("channel", "message-receive-close-failed", closeError, { type: event.type }); }
      }
    };
    socket.onclose = () => {
      socket.onmessage = null; // Retire this socket's picture decoder.
      if (this.socket !== socket || this.closed) return;
      // Count only the connection lifetime, excluding recovery and cleanup.
      if (welcomedAt !== undefined && performance.now() - welcomedAt >= 5_000) this.retryFloorMs = 500;
      this.retireAppDefaultAdoption(false);
      this.socket = null;
      this.rejectRequests("disconnected");
      const state = this.view.state;
      this.patch({ connection: "reconnecting", state: state ? withoutRoomPictures(state) : null });
      this.beginRecovery();
      const delay = this.retryFloorMs * (1 + Math.random());
      this.retryFloorMs = Math.min(this.retryFloorMs * 2, 4_000);
      this.retry = setTimeout(() => { this.retry = null; this.connect(acceptWelcome); }, delay);
    };
    socket.onerror = () => { /* The close event owns retry. */ };
  }

  private receive(event: ChannelEvent, skipRestoreRoom?: string, bootstrap?: OwnerBootstrap): void {
    if (event.type === "welcome") {
      const resumed = this.view.sessionId === event.sessionId;
      const identityKey = JSON.stringify([event.state.channel.id, event.selfProfile.id]);
      const readmit = !!this.view.sessionId && !resumed && this.historyOwner === identityKey;
      if (this.view.sessionId && !resumed) this.releaseSessionResources(readmit);
      if (this.historyOwner !== undefined && this.historyOwner !== identityKey) this.releaseApp();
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
      const sameIdentity = this.historyOwner === identityKey;
      this.roomProfileRead = undefined;
      this.profileLoads.clear(); this.missingProfiles.clear();
      if (!sameIdentity) this.profileCache.clear();
      this.profileCache.set(event.selfProfile.id, event.selfProfile);
      const restoredProfiles = new Map<string, ChannelUser>([[event.selfProfile.id, event.selfProfile]]);
      if (sameIdentity) {
        for (const summary of event.state.users) {
          if (summary.id === event.selfProfile.id) continue;
          const cached = this.profileCache.get(summary.id);
          if (!cached) continue;
          if (cached.version === summary.version) restoredProfiles.set(summary.id, cached);
          else this.profileCache.delete(summary.id);
        }
      }
      const forwardingLimit = resumed ? this.view.forwardingLimit : readRoomPreferences("forwardingLimitByIdentity")[identityKey] ?? -1;
      this.forwardingBudget ??= this.conversation.forwardingBudget();
      this.limitedCopies ??= this.conversation.limitedCopies();
      if (resumed) this.forwardingBudget?.reconnected();
      if (this.historyOwner !== undefined && this.historyOwner !== identityKey) {
        this.admittedInvite = undefined;
        this.outgoingMessages.clear();
        this.clearReadings();
        const removed = [...this.readers.keys()];
        this.readers.clear();
        this.patch({ ...this.historyView(removed), readByRoom: {}, voicePlaybackByUser: new Map(), sourceReactions: new Map() });
      }
      this.historyOwner = identityKey;
      this.lastRoom = readRoomPreferences("lastRoomByIdentity")[identityKey];
      if (bootstrap || event.selfProfile.name !== "" || event.selfProfile.avatar !== null) {
        this.retireAppDefaultAdoption();
      }
      this.patch({ sessionId: event.sessionId, self: event.selfProfile, profiles: restoredProfiles, connection: "connected", error: null, siteURL: this.siteURL(event.state), forwardingLimit });
      for (const room of event.state.channel.rooms) if (room.reading) this.readingRooms.add(room.id);
      for (const stage of this.stages.values()) stage.retireJoiningCandidates();
      this.applyState(event.state, true);
      if (readmit) {
        for (const stage of this.stages.values()) {
          void stage.readmitBrowserCaptures((signal, attempt) => this.admitRetainedSource(stage.roomId, signal, attempt),
            id => this.hasRetainedPublication(stage.roomId, id, "screen"), this.reportActionError);
        }
        this.readmitOwnedWatches();
        this.voice.readmitParticipation((roomId, signal, attempt) => this.admitRetainedSource(roomId, signal, attempt), this.reportActionError);
      }
      this.syncAppHelper();
      void this.resumeWatches();
      const socket = this.socket, current = () => this.socket === socket && this.view.sessionId === event.sessionId && !this.closed;
      void this.hosting.restore(event.sessionId, current, skipRestoreRoom, this.prioritizedHostRooms());
      if (resumed) {
        this.offlineCandidates = this.offlineCandidates.filter(({pairId, payload}) =>
          payload.candidate && this.media.currentLocalCandidate(pairId, payload.candidate));
        this.media.resync(pairId => this.candidateReplay(pairId));
        this.attachments.resume();
        this.reconcileLocalMedia(event.state);
        for (const id of event.state.subscriptions) {
          if (event.state.publications.some(publication => publication.id === id && publication.kind === "screen") && !this.watching.has(id)) {
            this.write({ type: "subscribe", publicationId: id, enabled: false });
          }
        }
        for (const id of this.watching.keys()) {
          if (!event.state.subscriptions.includes(id) && !this.pendingActions.has(`watch:${id}`)) void this.openScreenWatch(id, undefined, undefined, true).catch(() => {});
        }
      }
      this.browse(this.roomId);
      if (!skipRestoreRoom) void this.acceptInvitation().catch(() => {});
      if (bootstrap?.restoredOwner && !saved) this.patch({ error: "backup_identity_not_saved" });
    } else if (event.type === "conversation") {
      void this.conversation.receive(event.packet).catch(() => {});
    } else if (event.type === "host_bound") this.hosting.bound(event.roomId, event.bindingId);
    else if (event.type === "host_input") this.hosting.input(event.roomId, event.input);
    else if (event.type === "reply") {
      const { requestId, roomId, result } = event;
      this.forwardingBudget?.capacity_reply(requestId);
      const request = this.requests.get(requestId);
      if (!request) {
        if (result.type === "room_created" && this.view.state?.channel.hostingMode === "lightweight") {
          this.write({ type: "cancel_room_creation", roomId: result.room.id });
        }
        if (result.type === "error" || result.type === "unknown_outcome") {
          if (roomId !== undefined) this.readings.get(roomId)?.reader.undelivered(requestId);
          else for (const { reader } of this.readings.values()) {
            if (!reader.hasPendingInteraction(requestId)) continue;
            reader.undelivered(requestId);
            break;
          }
        }
        return;
      }
      if (request.kind !== "enter_room_code" && roomId !== undefined && request.roomId !== roomId) return;
      // Only the writer confirms success; a terminal Domain failure can still end the wait.
      if (request.writerResult && result.type !== "error" && result.type !== "unknown_outcome") return;
      this.retireRequest(requestId);
      if (result.type === "error") request.reject(new ChannelCommandRejected(result.code));
      else if (result.type === "unknown_outcome") request.reject(new Error("unknown_outcome"));
      else { request.result?.(result, roomId); request.resolve(); }
    } else if (event.type === "state") this.applyState(event.state);
    else if (event.type === "signal") {
      if (event.payload !== null) this.media.signal(event.pairId, event.payload);
    } else if (event.type === "error") {
      if (event.roomId !== undefined && event.roomId !== this.roomId) return;
      if (this.view.connection !== "connected" || event.code === "invalid_credential") {
        this.closeConnection();
      }
      this.patch({ error: event.code });
    }
  }

  private applyState(state: ChannelSnapshot, restoring = false): void {
    const sessionId = this.view.sessionId;
    if (!sessionId) return;
    const previous = this.roomSnapshot;
    if (previous && this.limitedCopies) {
      const active = new Set(state.publications.filter(publication => !publication.paused).map(publication => publication.id));
      const current = new Map(state.pairs.map(pair => [pair.id, new Set(pair.outgoing
        .filter(flow => flow.selected && active.has(flow.publicationId)).map(flow => flow.id))]));
      for (const pair of previous.pairs) for (const flow of pair.outgoing) {
        if (flow.selected && !current.get(pair.id)?.has(flow.id)) this.limitedCopies.forget(pair.id, flow.id);
      }
    }
    // Keep room facts independently of the current view.
    this.roomSnapshot = withoutRoomPictures(state);
    for (const [key, { roomId }] of this.externalPreviews) {
      if (!state.channel.rooms.some(room => room.id === roomId && can(room, "read") && room.available))
        void this.releaseExternalPreview(key).catch(() => {});
    }
    for (const [roomId, stage] of this.stages) {
      stage.updateAvailability(state.channel.rooms.some(room => room.id === roomId && can(room, "read") && room.available));
      if (stage.empty && !state.channel.rooms.some(room => room.id === roomId)) this.stages.delete(roomId);
    }
    for (const id of this.localNativeEndpoints) if (!state.sessions.some(endpoint => endpoint.id === id)) {
      this.localNativeEndpoints.delete(id);
      this.cancelScreenCopyRead();
    }
    const previousRooms = previous?.channel.rooms;
    // A room writer can resume while this endpoint's channel socket stays connected.
    for (const activity of state.watchActivities) {
      if (this.watchPlayer(activity.id) || this.following.waitingFor(activity.id)) continue;
      const room = state.channel.rooms.find(room => room.id === activity.roomId);
      if (!room?.available || !can(room, "read")) continue;
      const recovering = restoring || previousRooms?.some(prior => prior.id === room.id && !prior.available);
      if (activity.sessionId === sessionId) {
        // A remote writer may first project the disconnected page's submitted Start after Welcome.
        if (recovering || !previous?.watchActivities.some(prior => prior.roomId === room.id && prior.id === activity.id))
          this.write({ type: "stop_watch", roomId: room.id, id: activity.id });
      } else if (recovering && state.watchSubscriptions.some(value => value.id === activity.id))
        this.write({ type: "join_watch", roomId: room.id, id: activity.id, mode: null });
    }
    const own = state.sessions.find(session => session.id === sessionId);
    const userId = own?.userId;
    const helper = this.app?.admittedEndpoint;
    const refreshHelper = !restoring && (own?.helperSessionId !== previous?.sessions.find(endpoint => endpoint.id === sessionId)?.helperSessionId
      || !!helper && state.sessions.some(endpoint => endpoint.id === helper && endpoint.online)
        && !previous?.sessions.some(endpoint => endpoint.id === helper && endpoint.online));
    const readByRoom = this.readMarkers.project(state.channel.id, userId, state.channel.rooms);
    for (const stage of this.stages.values()) stage.reconcileBrowsers(state.publications);
    for (const [id, capture] of this.voiceCaptures) {
      if (capture.admitted && !state.publications.some(publication => publication.id === id)) this.retireVoiceCapture(id);
    }
    this.voice.update(state);
    if (!restoring && previous && previous.channel.id === state.channel.id) {
      this.playRemoteVoiceDelta(previous, state, sessionId);
    }
    const canFollow = (roomId: string) => canFollowInRoom(state, roomId);
    const { nextScreens, nextWatches, declined } = this.following.observeSnapshot(state, previous);
    if (restoring) {
      // A leave made offline never reached the room, which still names the successor.
      for (const next of state.watchActivities) {
        if (next.predecessor && canFollow(next.roomId) && declined(next)) this.write({ type: "join_watch", roomId: next.roomId, id: next.id, mode: null });
      }
      for (const next of state.publications) {
        if (next.kind === "screen" && next.predecessor && canFollow(next.roomId) && declined(next)) this.write({ type: "subscribe", publicationId: next.id, enabled: false });
      }
    }
    for (const [id, watch] of this.watching) {
      const publication = state.publications.find(value => value.id === id);
      // An App preview can subscribe before its first publication snapshot.
      if (!publication && (previous?.publications.some(value => value.id === id) || !this.pendingActions.has(`watch:${id}`))) this.retireWatch(id);
      if (watch.playbackError !== undefined) {
        const before = previous?.publications.find(value => value.id === id);
        const room = state.channel.rooms.find(value => value.id === publication?.roomId);
        if (!state.subscriptions.includes(id) || publication?.kind !== "screen" || before?.kind !== "screen"
          || !room || !can(room, "read") || !room.available || room.delivery?.bindingId !== previousRooms?.find(value => value.id === room.id)?.delivery?.bindingId
          || publication.sessionId !== before.sessionId || publication.source.kind !== before.source.kind || publication.source.name !== before.source.name) {
          delete watch.playbackError;
        }
      }
    }
    for (const stage of this.stages.values()) stage.reconcileWatches(this.roomSnapshot, previous, restoring);
    const visible = this.projectActivity(state);
    // The channel can route an unpublish only once the writer has projected its ID.
    if (!restoring && previous && visible.publications.length !== state.publications.length) {
      for (const { id, sessionId: owner } of state.publications) {
        if (owner === sessionId && !visible.publications.some(p => p.id === id) && !previous.publications.some(p => p.id === id))
          this.write({ type: "unpublish", publicationId: id });
      }
    }
    const sameChannel = !previous || previous.channel.id === state.channel.id;
    if (!sameChannel) this.clearReadings();
    const canRead = (id: string) => sameChannel && state.channel.rooms.some(room => room.id === id && can(room, "read"));
    const last = this.lastRoom;
    // Welcome can precede the host's private-room projection. A visit is a
    // preference, not admission. Forget it on a live loss of read access or explicit leave.
    if (!restoring && sameChannel && last && !canRead(last) && can(previousRooms?.find(room => room.id === last), "read"))
      this.forgetRoom(last);
    const admitted = this.admittedInvite;
    if (admitted && !canRead(admitted.roomId) && (restoring || can(previousRooms?.find(room => room.id === admitted.roomId), "read"))) {
      this.retireAdmission(admitted);
    }
    const freshBindings = new Set(state.channel.rooms.filter(room => room.delivery
      && (previousRooms ? previousRooms.find(previous => previous.id === room.id)?.delivery?.bindingId : this.readers.get(room.id)?.bindingId)
        !== room.delivery.bindingId).map(room => room.id));
    for (const id of freshBindings) this.readers.get(id)?.close(new Error("room_unavailable"));
    for (const [id, request] of this.requests) if (request.bindingId
      && !state.channel.rooms.some(room => room.id === request.roomId && can(room, "read")
        && room.available && room.delivery?.bindingId === request.bindingId)) {
      this.retireRequest(id);
      request.reject(new Error("room_unavailable"));
    }
    const dropped = [...this.readers.keys()].filter(id => !canRead(id) || freshBindings.has(id));
    for (const id of dropped) this.readers.delete(id);
    for (const [id, attempt] of this.outgoingMessages) {
      const lineage = state.channel.rooms.find(room => room.id === id)?.historyLineage;
      if (!canRead(id) || (lineage && lineage !== attempt.historyLineage)) this.outgoingMessages.delete(id);
    }
    let updatedProfiles: Map<string, ChannelUser> | undefined;
    const editProfiles = () => updatedProfiles ??= new Map(this.view.profiles);
    for (const summary of state.users) {
      const cached = this.view.profiles.get(summary.id);
      if (cached) {
        if (cached.version !== summary.version) {
          editProfiles().delete(summary.id);
          this.profileCache.delete(summary.id);
        }
        continue;
      }
      const stashed = this.profileCache.get(summary.id);
      if (!stashed) continue;
      if (stashed.version === summary.version) editProfiles().set(summary.id, stashed);
      else this.profileCache.delete(summary.id);
    }
    const revokedRoom = !restoring && sameChannel && previousRooms?.some(prior => can(prior, "read") && !canRead(prior.id));
    if (revokedRoom) {
      const visible = new Set<string>(state.users.map(summary => summary.id));
      if (userId) visible.add(userId);
      for (const reader of this.readers.values()) {
        for (const id of historyProfileIds(reader.history.messages ?? [])) visible.add(id);
      }
      for (const id of [...(updatedProfiles ?? this.view.profiles).keys()]) {
        if (!visible.has(id)) editProfiles().delete(id);
      }
      for (const id of [...this.profileCache.keys()]) {
        if (!visible.has(id)) this.profileCache.delete(id);
      }
    }
    const profiles = updatedProfiles ?? this.view.profiles;
    const prevVoicePlayback = this.view.voicePlaybackByUser;
    const voicePlaybackByUser = !sameChannel
      ? (prevVoicePlayback.size ? new Map() : prevVoicePlayback)
      : [...prevVoicePlayback.keys()].every(id => state.users.some(user => user.id === id))
        ? prevVoicePlayback
        : new Map([...prevVoicePlayback].filter(([id]) => state.users.some(user => user.id === id)));
    this.patch({ state: visible, profiles, self: userId ? userProfile(state, profiles, userId) ?? null : null, readByRoom,
      siteURL: this.siteURL(state),
      voicePlaybackByUser,
      ...this.historyView(dropped),
      sourceReactions: new Map([...this.view.sourceReactions].filter(([, { source }]) => {
        const live = this.reactionSource(source, undefined, state);
        return live && canRead(live.roomId) && !freshBindings.has(live.roomId);
      })),
    });
    for (const [id, waiting] of this.following.waitingSources()) {
      const next = state.watchActivities.find(activity => activity.id === id);
      const joined = state.watchSubscriptions.some(sub => sub.id === id);
      const player = this.watchPlayer(id);
      if (this.following.settleWait(id, waiting, { present: !!next, joined, playing: !!player }, state, previous) || !next) {
        this.patch({});
        continue;
      }
      if (nextWatches.includes(next) || restoring && !player && (waiting.browser || !joined)) {
        const socket = this.socket;
        const opening = waiting.browser ? this.openWatchVideo(id, waiting.preference, true) : this.request({ type: "join_watch", roomId: waiting.roomId, id, mode: "direct" }, undefined, waiting.roomId);
        void opening.catch(error => {
          // The activity is gone: nothing to decline, and this record keeps the receiving method for the successor the room names next.
          if (error instanceof Error && error.message === "watch_unavailable") return;
          if (this.socket === socket && this.following.current(id) === waiting) {
            this.declineSuccessor(waiting.roomId, { kind: "watch", id }, error instanceof Error && error.message === "room_busy");
            this.patch({});
          }
        });
      }
      if (waiting.browser || !joined || !next.byteSource || player || this.pendingWatchPlayer(id)) continue;
      const before = previous?.watchActivities.find(activity => activity.id === id);
      if (before?.byteSource && previous?.watchSubscriptions.some(sub => sub.id === id)) continue;
      if (waiting.priorMode === "peer" || !(this.view.pagePlayer && originalWatchURL(next.source)) || next.playback.timeline === "program") {
        if (waiting.preference === "peer") void this.openWatchVideo(id, "peer", true).catch(() => {});
        else void this.action(`watch-video:${id}`,
          () => this.joinWatchRoute(id, "peer", false, () => this.following.takeRoute(id, waiting.roomId, "peer"))).catch(() => {});
      }
    }
    for (const [id, follow] of this.following.entries()) {
      const player = this.watchPlayer(id);
      if (player) { if (follow.routes) void this.followWatchFailure(id, player); }
      else this.following.retireIfGone(id, state);
    }
    for (const next of nextScreens) {
      const socket = this.socket;
      void this.openScreenWatch(next.id, next.roomId, undefined, true).catch(() => {
        if (this.socket === socket && !this.watching.has(next.id)) this.declineSuccessor(next.roomId, { kind: "screen", id: next.id });
      });
    }
    this.refreshRoomProfiles();
    if (refreshHelper) this.syncAppHelper();
    this.hosting.update(state);
    if (this.view.connection === "connected") for (const room of state.channel.rooms) {
      if (!restoring && room.available && previousRooms?.some(previous => previous.id === room.id && !previous.available)) this.voice.resumed(state, room.id);
      if (room.id !== this.roomId && room.reading && can(room, "read") && room.available
        && previousRooms?.some(previous => previous.id === room.id && !previous.available)) {
        this.readingRooms.add(room.id);
      }
    }
    this.applyForwarding(sessionId, this.roomSnapshot, userId);
    this.input.update();
    this.browseRooms();
  }

  private reconcileLocalMedia(state: ChannelSnapshot): void {
    this.unpublishMissing(state);
    for (const publication of state.publications) {
      if (publication.sessionId !== this.view.sessionId || publication.kind !== "screen") continue;
      const share = this.stages.get(publication.roomId)?.screens.get(publication.id);
      if (share?.browser && share.paused !== undefined && share.paused !== publication.paused)
        this.write({ type: "set_paused", publicationId: publication.id, paused: share.paused });
    }
    this.voice.reconcile(state);
  }

  /** Withdraws this session's publications that no local capture carries, only in one room and kind when given. */
  private unpublishMissing(state: ChannelSnapshot, scope?: { roomId: string; kind: "screen" | "voice" }): void {
    for (const publication of state.publications) {
      const local = publication.kind === "voice" ? this.voiceCaptures.has(publication.id)
        : this.stages.get(publication.roomId)?.screens.get(publication.id)?.browser;
      if (publication.sessionId !== this.view.sessionId || local
        || scope && (publication.roomId !== scope.roomId || publication.kind !== scope.kind)) continue;
      this.write({ type: "unpublish", publicationId: publication.id });
    }
  }

  private rememberAppForwarding(next: NativeRelayCapacity): void {
    const current = this.view.appForwarding;
    if (current && current.sessionId === next.sessionId && next.seq < current.seq) return;
    if (current && current.sessionId === next.sessionId && current.seq === next.seq
      && current.minValidSeq === next.minValidSeq
      && current.relayOverride === next.relayOverride
      && JSON.stringify(current.retained) === JSON.stringify(next.retained)) return;
    this.patch({ appForwarding: next });
    const { sessionId, self } = this.view, state = this.roomSnapshot;
    if (sessionId && self && state && state.linkedForwarding?.appSessionId === next.sessionId) {
      this.applyForwarding(sessionId, state, self.id);
    }
  }

  private applyForwarding(sessionId: string, state: ChannelSnapshot, userId: string | undefined): void {
    const connected = this.view.connection === "connected";
    if (connected && this.view.appForwarding) {
      const linked = state.linkedForwarding?.appSessionId;
      if (linked && linked !== this.view.appForwarding.sessionId
        || !linked && this.app?.admittedEndpoint !== this.view.appForwarding.sessionId) {
        this.patch({ appForwarding: null });
      }
    }
    const appForwarding = this.view.appForwarding;
    const localApp = appForwarding && state.linkedForwarding?.appSessionId === appForwarding.sessionId
      ? JSON.stringify({
        appSessionId: appForwarding.sessionId,
        limit: appForwarding.relayOverride,
        seq: appForwarding.seq,
        minValidSeq: appForwarding.minValidSeq,
        retained: appForwarding.retained,
      }) : undefined;
    const limit = this.view.forwardingLimit;
    const budget = this.forwardingBudget;
    const result = userId && budget
      ? JSON.parse(budget.apply(limit < 0 ? undefined : limit, sessionId, JSON.stringify(state),
        connected, localApp)) as {
        snapshot: Pick<ChannelSnapshot, "watchBytes" | "pairs" | "files">;
        commands: ChannelCommand[];
        capacity: (ChannelCommand & { requestId: string })[];
        pending?: PendingScreenCopy | null;
        pendingReference?: PendingScreenReference | null;
      } : { snapshot: state, commands: [], capacity: [], pending: null, pendingReference: null };
    const { pairs, files, watchBytes } = result.snapshot;
    this.delivery.update(sessionId, watchBytes, pairs);
    this.media.update(sessionId, { ...state, pairs });
    if (userId) this.attachments.update(sessionId, { domainId: state.channel.id, userId }, files, state.channel.rooms);
    else this.attachments.reset();
    for (const update of result.capacity) this.write(update);
    for (const command of result.commands) this.send(command);
    this.observeScreenCopy(sessionId, result.pending, result.pendingReference);
    this.watchLimitedCopies();
    this.restoreNativePreviews();
  }

  /**
   * While this page sends screen copies, each window of them goes to the shared run rule and its reports to the
   * room. The watch rests when the page sends none or is disconnected, and the next plan starts it again.
   */
  private watchLimitedCopies(): void {
    const rule = this.limitedCopies;
    if (!rule || this.limitedWatch || this.view.connection !== "connected") return;
    const watch: { timer?: ReturnType<typeof setTimeout> } = this.limitedWatch = {};
    const read = async () => {
      const local = new Set(this.roomSnapshot?.linkedOutputs?.localMedia);
      const resizing = this.media.refreshLocalScreenSizes(local);
      const copies = await this.media.screenCopyLimits(local);
      if (this.limitedWatch !== watch) return;
      if (this.view.connection === "connected") {
        for (const command of JSON.parse(rule.observe(JSON.stringify(copies))) as ChannelCommand[]) this.send(command);
        if (copies.length || resizing) {
          watch.timer = setTimeout(read, RTC_STATS_SAMPLE_MS);
          return;
        }
      }
      this.limitedWatch = undefined;
    };
    watch.timer = setTimeout(read, RTC_STATS_SAMPLE_MS);
  }

  private cancelScreenCopyRead(): void {
    this.screenCopyRead?.controller.abort();
    this.screenCopyRead = undefined;
  }

  private observeScreenCopy(sessionId: string, copy?: PendingScreenCopy | null, reference?: PendingScreenReference | null): void {
    const pending = copy ?? reference;
    const active = this.screenCopyRead?.pending;
    if (pending && active) {
      if ("pairId" in pending && "pairId" in active && active.flowId === pending.flowId && active.pairId === pending.pairId
        && active.previousFlowId === pending.previousFlowId && active.checkId === pending.checkId) return;
      if ("costBps" in pending && "costBps" in active && active.checkId === pending.checkId && active.costBps === pending.costBps) return;
    }
    this.cancelScreenCopyRead();
    const budget = this.forwardingBudget;
    if (!pending || !budget || this.view.connection !== "connected") return;
    const controller = new AbortController();
    this.screenCopyRead = { pending, controller };
    const signal = controller.signal;
    const localOutputs = new Set(this.roomSnapshot?.linkedOutputs?.localMedia);
    const read = async (): Promise<SenderRates | null> => {
      if (await this.media.senderRates(localOutputs, signal) === null) return null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await waitForConnectionOperation(signal, () => new Promise<void>(resolve => {
          timer = setTimeout(resolve, RTC_STATS_SAMPLE_MS);
        }));
      } finally { clearTimeout(timer); }
      return this.media.senderRates(localOutputs, signal);
    };
    void read().catch(() => null).then(rates => {
      const state = this.roomSnapshot, userId = this.view.self?.id;
      if (signal.aborted || this.forwardingBudget !== budget || this.view.sessionId !== sessionId
        || this.view.connection !== "connected" || !state || !userId) return;
      this.screenCopyRead = undefined;
      const activePairs = rates ? state.pairs.filter(pair => {
        const path = rates.paths[pair.id];
        return path?.availableBps !== undefined && path.sentBps !== undefined
          && (path.sentBps > 0 || pair.outgoing.some(flow => rates.sentOutputs.includes(flow.id)));
      }) : [];
      if ("costBps" in pending) {
        const reference = activePairs[0];
        const fits = reference && rates
          ? JSON.parse(budget.screen_reference_fits(JSON.stringify(state), JSON.stringify(rates), reference.id, pending.costBps)) as boolean | null
          : null;
        if (budget.resolve_screen_reference(JSON.stringify(pending), fits ?? undefined)) this.applyForwarding(sessionId, state, userId);
        return;
      }
      const target = state.pairs.find(pair => pair.id === pending.pairId);
      const request = target?.outgoing.find(flow => flow.id === pending.flowId && flow.publicationId === pending.publicationId);
      if (!target || !request) return;
      const reference = activePairs.find(pair => pair.outgoing.some(flow => flow.publicationId === pending.publicationId
        && (rates?.outputs[flow.id] ?? 0) > 0)) ?? activePairs[0];
      const measuredCost = rates && state.pairs.some(pair => rates.paths[pair.id] && pair.outgoing.some(flow =>
        flow.publicationId === pending.publicationId && !flow.presentation && (rates.outputs[flow.id] ?? 0) > 0));
      const cost = rates && (!reference || !measuredCost) ? this.media.screenCopyStartupCost(target, request) : undefined;
      if (rates && !measuredCost && cost === undefined && this.media.screenCopyInputPending(request)) return;
      if (!reference && pending.checkId) {
        if (budget.resolve_screen_copy_without_reference(JSON.stringify(pending), cost)) this.applyForwarding(sessionId, state, userId);
        return;
      }
      if (reference && rates && !measuredCost && cost !== undefined) rates.copyCosts[pending.publicationId] = cost;
      const fits = reference && rates
        ? JSON.parse(budget.screen_copy_fits(JSON.stringify(state), JSON.stringify(rates), JSON.stringify(pending), reference.id)) as boolean | null
        : null;
      const resolved = fits === null && pending.checkId
        ? budget.resolve_screen_copy_without_reference(JSON.stringify(pending))
        : budget.resolve_screen_copy(JSON.stringify(pending), fits === true);
      if (resolved) this.applyForwarding(sessionId, state, userId);
    });
  }

  private restoreNativePreviews(): void {
    const app = this.app;
    if (this.view.connection !== "connected" || !app?.connected) return;
    for (const [id, capture] of this.nativeShares) {
      const publication = this.roomSnapshot?.publications.find(value => value.kind === "screen" && value.id === id && value.roomId === capture.roomId);
      if (!publication || capture.sessionId !== publication.sessionId) continue;
      const stage = this.stage(capture.roomId);
      if (!stage.screens.has(id)) stage.restoreScreen(capture.share);
      this.rememberLocalEndpoint(app, capture.sessionId);
      if (this.watching.has(id) || this.pendingActions.has(`watch:${id}`) || this.following.current(id)?.state === "left") continue;
      void this.watch(id, capture.roomId, this.captureLifetime.signal).catch(() => {});
    }
  }

  /** The site's address for other people, which the site states and may be without. */
  private siteURL(state: Pick<ChannelSnapshot, "invitationOrigin"> | null | undefined = this.view.state): string | null {
    return state?.invitationOrigin ? new URL(location.pathname, state.invitationOrigin).href : null;
  }

  private write(command: ChannelCommand & { requestId?: string }): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    this.socket.send(encodeChannelCommand(command));
    if (command.type === "flow_state") {
      const { pairId, flowId, state } = command;
      debugEvent("channel", "flow-state-sent", { pairId, flowId, state });
    } else if (command.type === "link_state") {
      debugEvent("channel", "link-state-sent", { pairId: command.pairId, state: command.state });
    } else if (command.type === "create_room" && command.requestId) {
      debugEvent("channel", "create-room-sent", {
        requestId: command.requestId, hostingMode: this.view.state?.channel.hostingMode,
      });
    }
  }

  private candidateReplay(pairId: string): ReplayCandidates | undefined {
    if (!this.offlineCandidates.some(command => command.pairId === pairId)) return;
    const socket = this.socket;
    return (sdp, completed) => {
      if (this.socket !== socket || socket?.readyState !== WebSocket.OPEN || this.view.connection !== "connected") return;
      this.offlineCandidates = this.offlineCandidates.filter(command => {
        if (command.pairId !== pairId) return true;
        const candidate = command.payload.candidate;
        if (!candidate || !this.media.currentLocalCandidate(pairId, candidate)) return false;
        if (candidateGeneration({sdp}, candidate) !== candidate.usernameFragment) return true;
        this.write(command);
        // Keep a pending offer's ICE through glare until an answer completes the exchange.
        return !completed;
      });
    };
  }

  private send(command: ChannelCommand): void {
    if (this.view.connection === "connected") this.write(command);
    else if (command.type === "signal" && command.payload.candidate && this.offlineCandidates.length < 256) this.offlineCandidates.push(command);
  }

  private conversationBinding(roomId: string | undefined): string | undefined {
    return this.view.state?.channel.rooms.find(room => room.id === roomId && can(room, "read") && room.available)?.delivery?.bindingId;
  }

  private async request(command: ChannelCommand, result?: (event: ChannelReply, replyRoomId?: string) => void, roomId = this.commandRoom(command), options: {
    signal?: AbortSignal; bindingId?: string; begin?: () => void;
  } = {}): Promise<void> {
    const { signal, bindingId } = options;
    const reading = roomId ? this.readings.get(roomId) : undefined, socket = this.socket;
    const conversation = conversationRequest(command);
    const expectedBinding = conversation ? bindingId ?? this.conversationBinding(roomId) : undefined;
    if (conversation && reading) await reading.ready;
    signal?.throwIfAborted();
    if (bindingId && command.type !== "chat" && reading !== this.readings.get(roomId!)) throw new DOMException("Read cancelled", "AbortError");
    if (this.view.connection !== "connected" || this.socket !== socket) throw new Error("disconnected");
    if (!conversation && socket?.readyState !== WebSocket.OPEN) throw new Error("disconnected");
    if (conversation && (!expectedBinding || this.conversationBinding(roomId) !== expectedBinding)) throw new Error("room_unavailable");
    const tracksRoomBinding = command.type === "browse" || command.type === "room_topology" || command.type === "publish" || command.type === "voice" || command.type === "set_paused" || command.type === "set_title" || command.type === "set_screen_direct_limit" || command.type === "start_watch";
    const replyBinding = expectedBinding ?? (tracksRoomBinding
      ? this.view.state?.channel.rooms.find(room => room.id === roomId)?.delivery?.bindingId : undefined);
    const requestId = crypto.randomUUID();
    const abort = () => {
      const request = this.requests.get(requestId);
      if (!request) return;
      this.retireRequest(requestId);
      request.reject(signal?.reason instanceof Error ? signal.reason : new DOMException("Read cancelled", "AbortError"));
    };
    let timer: ReturnType<typeof setTimeout>;
    return new Promise<void>((resolve, reject) => {
      // Room allocation can wait behind directory updates before the writer can register.
      const timeout = conversation || command.type === "profiles" || command.type === "create_room" ? 30_000 : roomRequestTimeout;
      timer = setTimeout(() => { this.retireRequest(requestId); reject(new Error("request_timeout")); }, timeout);
      this.requests.set(requestId, { resolve, reject, roomId, kind: command.type, writerResult: conversation?.result,
        result: (event, replyRoomId) => {
          try {
            if (!conversation && !acceptsChannelReply(command, event)) throw new Error("invalid_response");
            if (event.type === "profiles") this.mergeProfiles(event.profiles);
            result?.(event, replyRoomId);
          }
          catch (error) {
            this.retireRequest(requestId);
            reject(error instanceof Error ? error : new Error("invalid_response"));
          }
        },
        ...(replyBinding ? { bindingId: replyBinding } : {}),
        ...(command.type === "history_seek" ? { seekAfter: command.after } : {}) });
      options.begin?.();
      signal?.addEventListener("abort", abort, { once: true });
      if (conversation) void this.conversation.send(conversation.command, requestId, expectedBinding).catch(error => {
        if (!this.retireRequest(requestId)) return;
        reject(error instanceof Error ? error : new Error(String(error)));
      });
      else {
        if (command.type === "browse" && command.active) this.readingRooms.add(command.roomId);
        this.write({ ...command, requestId });
      }
    }).catch((error: unknown) => {
      const details = { requestId, commandKind: command.type, roomId, bindingId: replyBinding,
        socketBufferedBytes: socket?.bufferedAmount };
      if (error instanceof DOMException && error.name === "AbortError") debugEvent("channel", "command-cancelled", details);
      else debugError("channel", "command-failed", error, details);
      throw error;
    }).finally(() => {
      this.retireRequest(requestId);
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    });
  }

  private rejectRequest(requestId: string, code: string): void {
    const request = this.requests.get(requestId);
    if (request && this.retireRequest(requestId)) request.reject(new Error(code));
  }

  private receiveConversation(reply: ReceivedRecord): void {
    const request = reply.role === "notice" ? undefined : this.requests.get(reply.requestId);
    const addressed = request?.writerResult && request.roomId === reply.roomId && request.bindingId === reply.bindingId;
    const reader = this.readings.get(reply.roomId)?.reader;
    if (reply.role === "unknown_record") {
      if (addressed) {
        this.retireRequest(reply.requestId);
        request.reject(new Error("unknown_outcome"));
      } else if (reader?.bindingId === reply.bindingId && reader.hasPendingInteraction(reply.requestId)) {
        reader.undelivered(reply.requestId);
      }
      return;
    }
    const record = reply.role === "notice" ? reply.notice : reply.record;
    if (addressed && record.type !== request.writerResult && record.type !== "error") {
      this.rejectRequest(reply.requestId, "invalid_response");
      return;
    }
    if (record.type === "message_deleted" || record.type === "history_cleared" || record.type === "room_media_cleared") {
      if (!this.view.state?.channel.rooms.some(room => room.id === reply.roomId && can(room, "read") && room.delivery?.bindingId === reply.bindingId)) return;
      if (record.type === "room_media_cleared") {
        this.roomReader(reply.roomId, reply.bindingId).history.clearMedia(record.throughSeq);
        this.patch(this.historyView([reply.roomId]));
      } else this.applyHistoryRemoval(reply.roomId, reply.bindingId, record);
    }
    if (record.type === "message_edited") {
      if (!this.view.state?.channel.rooms.some(room => room.id === reply.roomId && can(room, "read") && room.delivery?.bindingId === reply.bindingId)) return;
      const history = this.roomReader(reply.roomId, reply.bindingId).history;
      history.applyEdit(reply.bindingId, record);
      this.patch(this.historyView([reply.roomId]));
    }
    if (record.type === "reaction" && record.snapshot?.type === "message") {
      this.applyReactionSnapshot(reply.roomId, reply.bindingId, record.snapshot);
    }
    if (record.type === "interaction_ready" || record.type === "reaction" || (record.type === "error" && !request)) {
      if (reader?.bindingId === reply.bindingId && reader.receiveInteraction(reply.role === "record" ? reply.requestId : undefined, record)) return;
    }
    if (reply.role === "notice" && record.type === "live_message") {
      if (this.view.state?.channel.rooms.some(room => room.id === reply.roomId && room.delivery?.bindingId === reply.bindingId)) {
        this.applyMessage(reply.roomId, reply.bindingId, record.message, true);
      }
      return;
    }
    if (!addressed) return;
    if (request.seekAfter !== undefined && record.type !== "error") {
      if (record.type !== "history_seek_result" || record.after !== request.seekAfter
        || (record.seq !== null && (!Number.isSafeInteger(record.seq) || record.seq <= record.after))) {
        this.rejectRequest(reply.requestId, "invalid_response");
        return;
      }
      request.result?.(record);
    }
    const history = this.readers.get(reply.roomId)?.history;
    if (record.type === "history_page") request.result?.(record);
    else if (record.type === "confirmed" && !messageRemoved(history?.changes, record.message.seq)) {
      request.result?.(record);
      const { id, seq, reactions } = record.message;
      if (reactions.revision > 0) this.applyReactionSnapshot(reply.roomId, reply.bindingId, {
        messageId: id, messageSeq: seq, ...reactions,
      });
      this.applyMessage(reply.roomId, reply.bindingId, record.message, record.inserted);
    }
    this.retireRequest(reply.requestId);
    if (record.type === "error") request.reject(new Error(record.code));
    else request.resolve();
  }

  private applyHistoryRemoval(roomId: string, bindingId: string, record: Extract<ConversationReply["record"], { type: "message_deleted" | "history_cleared" }>): void {
    this.applyHistoryRemovals(roomId, this.roomReader(roomId, bindingId).history, record.type === "history_cleared" ? record.throughSeq : 0,
      record.type === "message_deleted" ? [record.messageSeq] : []);
  }

  private applyHistoryRemovals(roomId: string, history: RoomHistory, throughSeq: number, messageSeqs: number[]): void {
    const removed = history.remove(throughSeq, messageSeqs, this.view.state!.channel.historyWindow);
    this.patch(this.historyView([roomId]));
    this.attachments.removeMessages(roomId, removed);
    this.readings.get(roomId)?.reader.removeMessages(removed);
    if (throughSeq) this.markRead(roomId, throughSeq);
  }

  private applyReactionSnapshot(roomId: string, bindingId: string, snapshot: MessageReactionSnapshot): void {
    const state = this.view.state;
    if (!state?.channel.rooms.some(room => room.id === roomId && can(room, "read") && room.delivery?.bindingId === bindingId)) return;
    const history = this.readers.get(roomId)?.history, messages = history?.messages;
    if (!history) return;
    history.applyReactions(bindingId, snapshot);
    if (history.messages !== messages) this.patch(this.historyView([roomId]));
  }

  private reactionSource(source: ViewSource, roomId?: string, state = this.view.state) {
    const matches = (value: { id: string; roomId: string }) => value.id === source.id && (roomId === undefined || value.roomId === roomId);
    return source.kind === "watch" ? state?.watchActivities.find(matches)
      : state?.publications.find(publication => publication.kind === "screen" && matches(publication));
  }

  private applySourceReactionSnapshot(roomId: string, snapshot: import("./protocol").SourceReactionSnapshot): void {
    if (!this.reactionSource(snapshot.source, roomId)) return;
    const key = viewSourceKey(snapshot.source);
    const previous = this.view.sourceReactions.get(key);
    if (previous && previous.revision >= snapshot.revision) return;
    this.patch({ sourceReactions: new Map(this.view.sourceReactions).set(key, snapshot) });
  }

  private applyHistory(roomId: string, history: RoomHistory, page: CompletedPage): void {
    const state = this.view.state;
    if (!state?.channel.rooms.some(room => room.id === roomId && can(room, "read"))) return;
    // Rows missing from a refreshed range leave with their effects before the rest of the page merges.
    if (page.missing.length) this.applyHistoryRemovals(roomId, history, 0, page.missing);
    if (!history.mergePage(page, state.channel.historyWindow)) return;
    this.patch(this.historyView([roomId]));
    void this.loadProfiles(historyProfileIds(history.messages!)).catch(() => {});
  }

  private applyMessage(roomId: string, bindingId: string, message: ChannelMessage, live: boolean): void {
    const state = this.view.state;
    if (!state?.channel.rooms.some(room => room.id === roomId && can(room, "read"))) return;
    const history = this.roomReader(roomId, bindingId).history, visible = history.visible(message);
    if (!visible) return;
    message = visible;
    void this.loadProfiles(historyProfileIds([message])).catch(() => {});
    if (live) this.readings.get(roomId)?.reader.receiveLiveMessage(message);
    if (history.receiveMessage(message, live, state.channel.historyWindow)) this.patch(this.historyView([roomId]));
  }

  private roomReader(id: string, bindingId: string): RoomReader {
    const existing = this.readers.get(id);
    if (existing?.bindingId === bindingId) return existing;
    const reader = new RoomReader(id, bindingId, {
      requestPage: (before, signal, begin, receive) => this.request(fullHistoryCommand(id, before), record => {
        if (record.type === "history_page") receive(record);
      }, id, {
        signal, bindingId,
        begin: () => begin(this.view.state?.channel.rooms.find(room => room.id === id)?.lastMessageSeq),
      }),
      applyPage: (history, page) => this.applyHistory(id, history, page),
      send: (command, requestId) => this.conversation.send(command, requestId, bindingId),
      nextReactionNonce: () => ++this.reactionNonce,
      interactionChanged: () => this.publishInteractions(),
      feedback: event => this.playFeedback(id, event),
      userName: userId => this.view.state?.users.find(user => user.id === userId)?.name ?? this.view.profiles.get(userId)?.name,
      sourceReactions: snapshot => this.applySourceReactionSnapshot(id, snapshot),
    });
    this.readers.set(id, reader);
    return reader;
  }

  /** The only writer of the view's history maps, which project each listed room's RoomHistory. */
  private historyView(roomIds: readonly string[]): Partial<Pick<ChannelView, "messagesByRoom" | "historyByRoom" | "historyChangesByRoom">> {
    if (!roomIds.length) return {};
    const messagesByRoom = { ...this.view.messagesByRoom }, historyByRoom = { ...this.view.historyByRoom }, historyChangesByRoom = { ...this.view.historyChangesByRoom };
    for (const id of roomIds) {
      const history = this.readers.get(id)?.history;
      if (history?.messages) messagesByRoom[id] = history.messages; else delete messagesByRoom[id];
      if (history?.paging) historyByRoom[id] = history.paging; else delete historyByRoom[id];
      if (history?.changes) historyChangesByRoom[id] = history.changes; else delete historyChangesByRoom[id];
    }
    return { messagesByRoom, historyByRoom, historyChangesByRoom };
  }

  private retireRequest(requestId: string): boolean {
    const request = this.requests.get(requestId);
    if (!request) return false;
    this.requests.delete(requestId);
    return true;
  }

  private commandRoom(command: ChannelCommand): string | undefined {
    if ("roomId" in command) return command.roomId;
    if (command.type === "publish") return command.publication.roomId;
    if ("publicationId" in command) return this.view.state?.publications.find(value => value.id === command.publicationId)?.roomId;
    return undefined;
  }

  private releaseApp(): void {
    this.clearExternalPreviews();
    this.retireAppDefaultAdoption(false);
    this.nativeShares.clear();
    this.appHelper = undefined;
    const app = this.app;
    this.app = undefined;
    app?.stopCaptures();
    app?.close();
  }

  private async connectApp(signal: AbortSignal | undefined, verifiedHealth?: unknown): Promise<ChannelApp> {
    signal?.throwIfAborted();
    const state = this.view.state, self = this.view.self;
    if (!state || !self || !this.credential || this.closed) throw new Error("disconnected");
    if (!this.app) {
      if (this.view.connection !== "connected") throw new Error("disconnected");
      // The approval operation already proved this App. A passive permission query
      // can still say "prompt" after a successful request, so do not repeat discovery.
      const health = verifiedHealth ?? await discoverChannelAppHealth({ waitForPermission: false, signal });
      signal?.throwIfAborted();
      if (this.closed || this.view.connection !== "connected" || this.view.self?.id !== self.id
          || this.view.state?.channel.id !== state.channel.id) throw new Error("disconnected");
      if (!this.app) {
        if (!health) throw new Error("app_disconnected");
        const app: ChannelApp = new ChannelApp(health, state.channel.id, self.id, this.credential, self.name, {
          onClose: () => {
            if (this.app !== app) return;
            this.app = undefined;
            this.clearExternalPreviews();
            this.nativeShares.clear();
            for (const stage of this.stages.values()) {
              for (const id of stage.screens.keys()) stage.forgetInactiveScreen(id);
            }
            this.patch({ remoteControls: new Map() });
            this.syncAppHelper();
          },
          onEndpointChanged: () => {
            if (this.app !== app || this.closed) return;
            this.appHelper = undefined;
            this.patch({});
            this.syncAppHelper();
          },
          onTemporaryAddressChanged: () => {
            if (this.app === app) this.patch({});
          },
          onCaptureState: (id, error) => {
            if (this.app !== app) return;
            if (!app.captureId(id)) this.nativeShares.delete(id);
            this.forgetInactiveScreen(id);
            this.patch(error ? { error } : {});
          },
          onCaptureRebound: ({ previousPublicationId, publicationId, captureId, sessionId, roomId }) => {
            const capture = this.nativeShares.get(previousPublicationId);
            if (this.app !== app || capture?.captureId !== captureId || capture.roomId !== roomId) return;
            this.nativeShares.delete(previousPublicationId);
            this.stages.get(roomId)?.forgetInactiveScreen(previousPublicationId);
            this.retireWatch(previousPublicationId);
            // The Browser stream can still be live at the old publication ID.
            const { browser: _browser, ...settings } = capture.share;
            capture.share = { ...settings, id: publicationId, qualityEdit: undefined, audioChange: undefined, microphoneChange: undefined, requestedAudioBitrate: undefined };
            capture.sessionId = sessionId;
            this.nativeShares.set(publicationId, capture);
            this.restoreNativePreviews();
            this.patch({});
          },
          onInputState: (id, state) => {
            if (this.app === app) this.patch({ remoteControls: new Map(this.view.remoteControls).set(id, state) });
          },
          onCaptureControlsChanged: () => {
            if (this.app === app) this.patch({});
          },
          onExternalInput: event => {
            if (this.app !== app) return;
            if (event.state === "prepared" && app.externalInput(event.publicationId)?.started)
              void this.commitExternalScreen(app, event).catch(() => {});
            if (event.state === "closed") {
              for (const [key, preview] of this.externalPreviews)
                if (preview.id === event.publicationId) this.externalPreviews.delete(key);
              this.forgetInactiveScreen(event.publicationId);
            }
            this.patch({});
          },
          canReceiveVoiceShortcut: () => this.app === app && this.view.connection === "connected" && this.voice.joined(),
          onPreparationChanged: () => {
            if (this.app === app) this.publishNativePreparation();
          },
          onRelayCapacity: capacity => {
            if (this.app === app) this.rememberAppForwarding(capacity);
          },
        });
        this.app = app;
        this.patch({});
        if (this.canAdoptAppDefault && typeof (health as { port?: unknown; token?: unknown }).port === "number"
          && typeof (health as { port?: unknown; token?: unknown }).token === "string") {
          this.canAdoptAppDefault = false;
          void this.adoptAppDefaultProfile(health as { port: number; token: string }, state.channel.id, self.id);
        }
        void app.ready.then(() => {
          if (this.app !== app || this.closed) return;
          this.patch({});
          this.syncAppHelper();
        }, () => {});
      }
    }
    const app = this.app;
    await app.waitReady(signal);
    if (this.app !== app || this.closed) throw new DOMException("App connection cancelled", "AbortError");
    return app;
  }

  temporaryAddressAction = async (action: TemporaryAddressAction): Promise<void> => {
    const app = this.app;
    if (!app) throw new Error("app_disconnected");
    await app.temporaryAddressAction(action);
  };

  activateApp = async (verifiedHealth?: unknown, signal?: AbortSignal): Promise<void> => {
    const { sessionId, self, state, connection } = this.view;
    if (!this.closed && verifiedHealth !== undefined && connection === "reconnecting" && sessionId && self && state) {
      const retired = () => this.closed || this.view.sessionId !== sessionId || this.view.self?.id !== self.id
        || this.view.state?.channel.id !== state.channel.id;
      await this.waitForState(() => retired() || this.view.connection === "connected", signal);
      if (retired()) throw new DOMException("Site session replaced", "AbortError");
    }
    if (this.closed || this.view.connection !== "connected") throw new Error("disconnected");
    return this.action("app", async () => { await this.connectApp(signal, verifiedHealth); }, false);
  };

  private rememberLocalEndpoint(app: ChannelApp, sessionId: string): void {
    if (this.app !== app || !app.connected || this.closed || this.localNativeEndpoints.has(sessionId)
      || !this.view.state?.sessions.some(endpoint => endpoint.id === sessionId)) return;
    // This is a source-location fact, not a capture grant. Another page's
    // capture can outlive our App control socket; only endpoint retirement clears it.
    this.localNativeEndpoints.add(sessionId);
    this.cancelScreenCopyRead();
    queueMicrotask(() => {
      const { sessionId: ownSessionId, self } = this.view, state = this.roomSnapshot;
      if (ownSessionId && self && state && this.localNativeEndpoints.has(sessionId)) this.applyForwarding(ownSessionId, state, self.id);
    });
    this.patch({});
    this.media.refreshScreenBufferTarget();
  }

  private syncAppHelper(): void {
    const { sessionId, connection } = this.view;
    if (this.closed || connection !== "connected" || !sessionId) return;
    const app = this.app, socket = this.socket;
    const helperSessionId = app?.admittedEndpoint ?? null;
    const sessions = this.roomSnapshot?.sessions;
    if (helperSessionId && !sessions?.some(endpoint => endpoint.id === helperSessionId && endpoint.online)) return;
    if (app && helperSessionId) this.rememberLocalEndpoint(app, helperSessionId);
    const reported = sessions?.find(endpoint => endpoint.id === sessionId)?.helperSessionId ?? null;
    const pending = this.appHelper;
    if (pending && pending.socket === socket && pending.sessionId === sessionId) {
      if (pending.helperSessionId === helperSessionId) return;
    } else if (reported === helperSessionId) return;
    const operation = { socket, sessionId, helperSessionId };
    this.appHelper = operation;
    void this.request({ type: "set_helper", helperSessionId }).catch(() => {}).finally(() => {
      if (this.appHelper === operation) this.appHelper = undefined;
    });
  }

  inputPolicy = (publicationId: string, mode: RemoteControlMode, password?: string): Promise<void> =>
    this.action(`input:${publicationId}`, async () => {
      if (!this.app?.screens.has(publicationId)) throw new Error("capture_unavailable");
      await this.app.inputPolicy(publicationId, { mode, password });
    }, false);

  inputDecide = (publicationId: string, requestId: string, allow: boolean): Promise<void> =>
    this.action(`input:${publicationId}:${requestId}`, async () => {
      const request = this.view.remoteControls.get(publicationId)?.requests.find(request => request.id === requestId);
      if (!this.app?.screens.has(publicationId) || !request) throw new Error("input_unavailable");
      await this.app.inputDecide(publicationId, request.peerId, request.id, allow);
    }, false);

  inputSimultaneous = (publicationId: string, enabled: boolean): Promise<void> =>
    this.action(`input:${publicationId}`, async () => {
      const state = this.view.remoteControls.get(publicationId);
      if (!this.app?.screens.has(publicationId) || !state) throw new Error("input_unavailable");
      await this.app.inputPolicy(publicationId, { mode: state.mode, simultaneous: enabled });
    }, false);

  inputShortcut = async (publicationId: string, key?: number): Promise<ChannelStopShortcut> => {
    const app = this.app, state = this.view.remoteControls.get(publicationId);
    if (!app?.screens.has(publicationId) || !state) throw new Error("input_unavailable");
    if (key === undefined) return { key: state.stopShortcut ?? readRoomPreferences("remoteStopKey"), available: state.stopShortcut != null,
      ...(state.stopShortcutLabel !== undefined ? { stopShortcutLabel: state.stopShortcutLabel } : {}) };
    const shortcut = await app.inputShortcut(publicationId, key);
    const current = this.view.remoteControls.get(publicationId);
    if (this.app === app && app.screens.has(publicationId) && current && shortcut.available) {
      this.patch({ remoteControls: new Map(this.view.remoteControls).set(publicationId, { ...current, stopShortcut: shortcut.key,
        ...(shortcut.stopShortcutLabel !== undefined ? { stopShortcutLabel: shortcut.stopShortcutLabel } : {}) }) });
    }
    return shortcut;
  };

  private async action<T>(key: string, work: () => Promise<T>, reportError: boolean | (() => boolean) = true, options: { clearError?: boolean } = {}): Promise<T> {
    if (this.pendingActions.has(key)) throw new Error("operation_pending");
    this.pendingActions.add(key);
    const failed = this.beginActionFeedback(reportError, options.clearError);
    try { return await work(); }
    catch (error) { failed(error); throw error; }
    finally { this.pendingActions.delete(key); this.patch({}); }
  }

  private beginActionFeedback(reportError: boolean | (() => boolean), clearError = true): (error: unknown) => void {
    const socket = this.socket;
    const ownsError = () => typeof reportError === "function" ? reportError() : reportError;
    this.patch(ownsError() && clearError ? { error: null } : {});
    return error => {
      if (this.socket === socket && ownsError()) this.reportActionError(error);
    };
  }

  private reportActionError = (error: unknown): void => {
    const code = error instanceof DOMException ? error.name : error instanceof Error ? error.message : "operation_failed";
    if (code !== "AbortError") this.patch({ error: code });
  };

  browse = (roomId: string): void => {
    this.roomId = roomId;
    this.cancelBrowseRetry(roomId);
    const wanted = this.wantedReadings();
    for (const [id, { reader }] of this.readings) if (!wanted.has(id)) reader.close();
    this.browseRooms();
  };

  reopenRoom = async (roomId: string): Promise<void> => {
    const { state, self, sessionId, connection } = this.view;
    if (connection !== "connected" || !self || state?.channel.hostingMode !== "lightweight"
      || !state.channel.rooms.some(room => room.id === roomId && room.creatorId === self.id && !room.available)
      || this.pendingActions.has(`reopen:${roomId}`)) return;
    const socket = this.socket;
    await this.action(`reopen:${roomId}`, () => this.hosting.reopen(roomId,
      () => !this.closed && this.socket === socket && this.view.connection === "connected" && this.view.sessionId === sessionId), () => this.roomId === roomId);
  };

  private prioritizedHostRooms(): string[] {
    const rooms = new Set<string>(this.wantedReadings());
    for (const [id, stage] of this.stages) if (!stage.empty) rooms.add(id);
    for (const room of this.view.state?.channel.rooms ?? []) if (this.voice.joined(room.id)) rooms.add(room.id);
    if (this.lastRoom) rooms.add(this.lastRoom);
    return [...rooms];
  }

  private wantedReadings(): Set<string> {
    const state = this.view.state;
    const rooms = new Set(this.roomId ? [this.roomId] : []);
    for (const publication of state?.publications ?? []) {
      if (publication.kind !== "screen") continue;
      const retry = this.watching.get(publication.id)?.retry;
      if (this.view.ownedScreens.has(publication.id) || state?.subscriptions.includes(publication.id)
        || (retry && !retry.controller.signal.aborted && retry.available())) {
        rooms.add(publication.roomId);
      }
    }
    for (const member of state?.voice ?? []) {
      if (member.sessionId === this.view.sessionId) rooms.add(member.roomId);
    }
    for (const [, waiting] of this.following.waitingSources()) rooms.add(waiting.roomId);
    for (const [, player] of this.watchPlayers()) rooms.add(player.roomId);
    return rooms;
  }

  private cancelBrowseRetry(id: string): void {
    const retry = this.browseRetries.get(id);
    if (!retry) return;
    clearTimeout(retry.timer);
    this.browseRetries.delete(id);
  }

  private deferBrowse(id: string, bindingId: string, error: unknown, floor: number): void {
    if (!this.wantedReadings().has(id) || this.conversationBinding(id) !== bindingId) return;
    // A lost reply does not withdraw the user's reading intent. Keep it
    // until they leave, and do not retry on unrelated channel updates.
    const retry: BrowseRetry = { bindingId };
    this.browseRetries.set(id, retry);
    if (!canRetryRoomRequest(error)) return;
    retry.timer = setTimeout(() => {
      if (this.browseRetries.get(id) !== retry) return;
      this.browseRetries.delete(id);
      this.browseRooms(id, Math.min(floor * 2, 4 * roomRequestTimeout));
    }, floor * (1 + Math.random()));
  }

  private browseRooms(retryId?: string, retryDelay = roomRequestTimeout): void {
    if (this.view.connection !== "connected") return;
    const wanted = this.wantedReadings();
    for (const [id, retry] of this.browseRetries) {
      if (!wanted.has(id) || this.conversationBinding(id) !== retry.bindingId) this.cancelBrowseRetry(id);
    }
    for (const [id, reading] of this.readings) {
      const room = this.view.state?.channel.rooms.find(room => room.id === id);
      if (!room || !can(room, "read") || !room.available || room.delivery?.bindingId !== reading.reader.bindingId || reading.socket !== this.socket && !wanted.has(id)) {
        reading.reader.close(); this.readings.delete(id);
      }
    }
    for (const id of wanted) {
      if (this.browseRetries.has(id)) continue;
      const room = this.view.state?.channel.rooms.find(room => room.id === id && can(room, "read") && room.available);
      if (!room?.delivery) continue;
      let reading = this.readings.get(id);
      if (!reading || reading.socket !== this.socket) {
        const bindingId = room.delivery.bindingId;
        const reader = this.roomReader(id, bindingId);
        reading = { reader, socket: this.socket, ready: this.request({ type: "browse", roomId: id, active: true }) };
        this.readings.set(id, reading);
      }
      const current = reading;
      // One completion for an in-flight request, even during a burst of State events.
      if (current.awaitingReply) continue;
      current.awaitingReply = true;
      void current.ready.then(() => {
        current.awaitingReply = false;
        if (this.readings.get(id) !== current || this.socket !== current.socket || !this.wantedReadings().has(id)) return;
        this.retireReadings();
        if (this.view.self && this.conversationBinding(id) === current.reader.bindingId) current.reader.admit(this.view.self.id);
        if (this.roomId !== id) return;
        if (this.historyOwner && this.lastRoom !== id && this.conversationBinding(id) === current.reader.bindingId) {
          this.lastRoom = id;
          const lastRoomByIdentity = readRoomPreferences("lastRoomByIdentity");
          if (lastRoomByIdentity[this.historyOwner] !== id)
            saveRoomPreferences({ lastRoomByIdentity: { ...lastRoomByIdentity, [this.historyOwner]: id } });
        }
        if (current.history || this.pendingActions.has(`history:${id}`)) return;
        const history = this.readers.get(id)?.history, rows = history?.messages;
        const latest = history?.paging?.atLatest !== false;
        const refresh: HistoryRefresh | undefined = rows?.length ? { from: rows[0].seq,
          through: latest ? Math.max(room.lastMessageSeq, rows.at(-1)!.seq) : rows.at(-1)!.seq, latest, window: [] } : undefined;
        let before = !latest && refresh ? refresh.through + 1 : undefined;
        const loading = current.history = this.action(`history:${id}`, async () => {
          try {
            do {
              await current.reader.readPage({ before, replace: before !== undefined, refresh });
              before = refresh?.before;
            } while (before !== undefined && this.roomId === id && this.readings.get(id) === current);
            // An overlay can keep a reader alive after selection leaves this room.
            if (before !== undefined) delete current.history;
          } catch (error) {
            if (this.readings.get(id) === current && this.socket === current.socket) throw error;
          }
        }, true, { clearError: false });
        void loading.catch(error => {
          // Returning before the replacement browse is admitted reuses this reading.
          if (!(error instanceof DOMException && error.name === "AbortError")
            || this.readings.get(id) !== current || current.history !== loading) return;
          delete current.history;
          if (this.roomId === id) this.browseRooms();
        });
      }, error => {
        if (this.readings.get(id) === current && this.socket === current.socket && this.view.connection === "connected") {
          current.reader.close(); this.readings.delete(id);
          this.deferBrowse(id, current.reader.bindingId, error, id === retryId ? retryDelay : roomRequestTimeout);
          this.retireReadings();
          this.patch({ error: error instanceof Error ? error.message : "operation_failed" });
        }
      });
    }
    if (!this.reading) this.retireReadings();
  }

  private retireReadings(): void {
    const keep = this.wantedReadings();
    for (const [id, { reader }] of this.readings) if (!keep.has(id)) {
      reader.close(); this.readings.delete(id);
      for (const [requestId, request] of this.requests) if (request.roomId === id && (request.kind === "browse" || request.seekAfter !== undefined)) {
        this.retireRequest(requestId);
        request.reject(new DOMException("Read cancelled", "AbortError"));
      }
      this.readers.get(id)?.history.resetWindow();
      this.patch(this.historyView([id]));
    }
    for (const id of this.readingRooms) {
      if (keep.has(id) && (this.readings.has(id) || this.browseRetries.get(id)?.timer !== undefined)) continue;
      if ([...this.requests.values()].some(request => request.roomId === id && request.kind === "browse")) continue;
      this.stopBrowsing(id);
    }
  }

  private stopBrowsing(id: string): void {
    const room = this.view.state?.channel.rooms.find(room => room.id === id);
    if (room && can(room, "read") && !room.available) return;
    if (can(room, "read")) this.write({ type: "browse", roomId: id, active: false });
    this.readingRooms.delete(id);
  }

  private clearReadings(): void {
    for (const id of this.browseRetries.keys()) this.cancelBrowseRetry(id);
    for (const { reader } of this.readings.values()) reader.close();
    this.readings.clear();
  }

  private publishInteractions(): void {
    const interactionsByRoom = new Map<string, RoomInteractionSession>();
    for (const [id, { reader }] of this.readings) {
      const interaction = reader.interaction;
      if (interaction) interactionsByRoom.set(id, interaction);
    }
    this.patch({ interactionsByRoom });
  }

  // A definitive answer for the current link survives retirement of the site socket.
  private refusedInvite?: { roomId: string; key: string };
  private admittedInvite?: { roomId: string; key: string };

  private removeInvitationKey(current: URLSearchParams) {
    current.delete("invite");
    current.delete("i");
    const hash = current.toString();
    try {
      history.replaceState(history.state, "", location.pathname + location.search + (hash ? `#${hash}` : ""));
    } catch { /* The site has answered even when the address cannot be changed. */ }
  }

  private retireAdmission(invite: { roomId: string; key: string }) {
    this.admittedInvite = undefined;
    this.onInvitationRefused?.(invite.roomId, invite.key);
    const current = roomAddress(location.hash);
    if (current.room !== invite.roomId || current.invite !== invite.key) return;
    this.removeInvitationKey(current.params);
    if (roomAddress(location.hash).invite === invite.key) this.refusedInvite = invite;
    if (this.view.retryInvitation) this.patch({ retryInvitation: undefined });
  }

  acceptInvitation = async (): Promise<string | null> => {
    if (this.view.retryInvitation) this.patch({ retryInvitation: undefined });
    const { room: roomId, invite: key } = roomAddress(location.hash);
    if (!key || !roomId || this.view.connection !== "connected") return roomId || null;
    const sessionId = this.view.sessionId;
    const currentSession = () => !this.closed && this.view.sessionId === sessionId;
    const currentInvitation = () => {
      if (!currentSession()) return null;
      const current = roomAddress(location.hash);
      return current.room === roomId && current.invite === key ? current.params : null;
    };
    const wasRefused = () => this.refusedInvite?.roomId === roomId && this.refusedInvite.key === key;
    const entry = `enter:${roomId}`;
    if (this.pendingActions.has(entry)) {
      const checkSession = this.sessionContext();
      await this.waitForState(() => !this.pendingActions.has(entry));
      checkSession();
    }
    const current = currentInvitation();
    if (!current) return null;
    const retire = (address: URLSearchParams | null) => {
      if (!currentSession()) return;
      this.onInvitationRefused?.(roomId, key);
      if (!address) return;
      this.refusedInvite = { roomId, key };
      this.removeInvitationKey(address);
      if (this.view.refusedInvitation !== roomId) this.patch({ refusedInvitation: roomId });
    };
    if (wasRefused()) { retire(current); return roomId; }
    this.refusedInvite = undefined;
    if (this.view.refusedInvitation !== undefined) this.patch({ refusedInvitation: undefined });
    await this.action(entry, async () => {
      try { await this.request({ type: "enter_room", roomId, inviteKey: key }); }
      catch (error) {
        if (error instanceof ChannelCommandRejected && (error.message === "room_access_required" || error.message === "room_forbidden"))
          retire(currentInvitation());
        else if (currentInvitation() && canRetryRoomRequest(error)) {
          const retry = () => {
            if (this.view.retryInvitation?.retry !== retry || this.pendingActions.has(entry)
              || this.view.connection !== "connected" || !currentInvitation()) return;
            void this.acceptInvitation().catch(() => {});
          };
          this.patch({ retryInvitation: { current: id => id === roomId && !!currentInvitation(), retry } });
        }
        throw error;
      }
      const current = currentInvitation();
      if (current) {
        this.admittedInvite = { roomId, key };
        if (this.credential && stored(credentialKey) === this.credential) this.removeInvitationKey(current);
      }
    }, () => !!currentInvitation() && !wasRefused());
    return roomId;
  };
  discardMessageRetry = (roomId: string, bindingId?: string): void => {
    const attempt = this.outgoingMessages.get(roomId);
    if (attempt && attempt.bindingId === bindingId) this.outgoingMessages.delete(roomId);
  };
  sendMessage = (roomId: string, text: string, files: DraftFile[] = [], signal?: AbortSignal, options: ChatOptions = {}, preparation?: ChatAttachmentPreparation): Promise<void> => this.action(`chat:${roomId}`, () => {
    const reading = this.readings.get(roomId);
    const sent = this.sendChat(roomId, text, files, signal, options, preparation);
    if (reading) void reading.reader.followAfterSend(sent,
      () => this.pendingActions.has(`history:${roomId}`) ? reading.history : undefined,
      follow => {
        if (this.readings.get(roomId) === reading && this.wantedReadings().has(roomId) && this.readers.get(roomId)?.history.paging?.atLatest === false)
          return this.requestHistory(roomId, undefined, false, { clearError: false, signal: follow, reportError: () => !follow.aborted });
      }).catch(() => {});
    return sent;
  }, false);

  private async sendChat(roomId: string, text: string, files: DraftFile[], signal: AbortSignal | undefined, options: ChatOptions,
    preparation?: ChatAttachmentPreparation): Promise<void> {
    signal?.throwIfAborted();
    const room = this.view.state?.channel.rooms.find(room => room.id === roomId);
    if (files.length && !room?.capabilities.attachments) throw new Error("attachments_unavailable");
    const sessionId = this.view.sessionId, bindingId = this.conversationBinding(roomId);
    if (!sessionId || this.view.connection !== "connected") throw new Error("disconnected");
    if (!bindingId) throw new Error("room_unavailable");
    const draft = { text, ...structuredClone(options) }, content = JSON.stringify(draft);
    const sending = { ...draft, attachments: files.map(({ id, file }) => ({ id, name: file.name, size: file.size })), submittedAt: Date.now() };
    this.sendingMessages = { ...this.sendingMessages, [roomId]: sending };
    this.patch({});
    try {
      const previous = this.outgoingMessages.get(roomId);
      const retry = previous && previous.historyLineage === room?.historyLineage
        && previous.content === content && previous.files.length === files.length
        && files.every((entry, index) => entry.id === previous.files[index].id && entry.file === previous.files[index].file) ? previous : undefined;
      let prepared = retry?.files ?? [];
      if (!retry && files.length) {
        const lifetime = this.abortWhenStale(() => {
          if (this.closed || this.view.sessionId !== sessionId) throw new Error("disconnected");
          if (this.conversationBinding(roomId) !== bindingId) throw new Error("room_unavailable");
        });
        try {
          const signals = [preparation?.signal, signal, lifetime.signal].filter(value => value !== undefined);
          const fileSignal = signals.length === 1 ? lifetime.signal : anySignal(signals);
          prepared = await this.attachments.describe(files, fileSignal, preparation?.progress);
          fileSignal.throwIfAborted();
        } finally { lifetime.dispose(); }
      }
      if (this.closed || this.view.sessionId !== sessionId) throw new Error("disconnected");
      preparation?.signal.throwIfAborted();
      signal?.throwIfAborted();
      if (this.conversationBinding(roomId) !== bindingId) throw new Error("room_unavailable");
      // Retry the prepared command even if its selected disk file is no longer readable.
      const attempt = { bindingId, historyLineage: room?.historyLineage, content, files: prepared, command: retry?.command ?? {
        type: "chat" as const, roomId, ...draft, nonce: crypto.randomUUID(), attachments: prepared.map(file => file.attachment),
        inlineImages: Object.fromEntries(prepared.flatMap(file => file.inlineImage ? [[file.id, file.inlineImage]] : [])),
      } };
      preparation?.progress(null);
      this.outgoingMessages.set(roomId, attempt);
      await this.request(attempt.command, event => {
        if (event.type !== "confirmed") return;
        this.retireSending(roomId, sending);
        this.attachments.confirmed(roomId, event.message, prepared);
      }, roomId, { signal, bindingId });
      if (this.outgoingMessages.get(roomId) === attempt) this.outgoingMessages.delete(roomId);
    } finally { this.retireSending(roomId, sending); }
  }

  /** Does not patch: the confirmation's insert or the action's closing patch publishes the retirement with its outcome. */
  private retireSending(roomId: string, sending: SendingMessage): void {
    if (this.sendingMessages[roomId] !== sending) return;
    const { [roomId]: _retired, ...rest } = this.sendingMessages;
    this.sendingMessages = rest;
  }
  editMessage = (roomId: string, messageSeq: number, messageId: string, text: string, mentions: NonNullable<ChatOptions["mentions"]>): Promise<void> =>
    this.action(`edit-message:${roomId}:${messageId}`, () => this.request({ type: "edit_message", roomId, messageSeq, messageId, text, mentions }), false);
  deleteMessage = (roomId: string, messageSeq: number, messageId: string): Promise<void> =>
    this.action(`delete-message:${roomId}:${messageId}`, () => this.request({ type: "delete_message", roomId, messageSeq, messageId }), false);
  purgeRoomHistory = (roomId: string): Promise<void> => this.action(`clear-history:${roomId}`, () => {
    const room = this.view.state?.channel.rooms.find(value => value.id === roomId && can(value, "read") && value.available);
    if (!room) throw new Error("room_unavailable");
    return this.request({ type: "clear_history", roomId, throughSeq: room.lastMessageSeq });
  }, false);
  clearLocalRoomCache = (roomId: string): Promise<void> =>
    this.action(`clear-local-cache:${roomId}`, () => this.attachments.clearLocalCache(roomId), false);
  loadHistory = (roomId: string): Promise<void> => this.navigateHistory(roomId, this.readers.get(roomId)?.history.paging?.before);
  loadLatestHistory = (roomId: string): Promise<void> => this.navigateHistory(roomId);
  private async afterHistoryFollow<T>(roomId: string, read: () => Promise<T>): Promise<T> {
    const reading = this.readings.get(roomId);
    const retired = reading?.reader.cancelFollow();
    if (retired) {
      await retired;
      if (this.readings.get(roomId) !== reading || reading?.socket !== this.socket)
        throw new DOMException("Read cancelled", "AbortError");
    }
    return read();
  }
  private navigateHistory(roomId: string, before?: number): Promise<void> {
    if (this.browseRetries.has(roomId)) {
      this.cancelBrowseRetry(roomId);
      this.browseRooms();
    }
    return this.afterHistoryFollow(roomId, () => this.requestHistory(roomId, before));
  }
  loadMessage = (roomId: string, seq: number): Promise<void> =>
    this.afterHistoryFollow(roomId, async () => { await this.ensureMessage(roomId, seq); });

  private async ensureMessage(roomId: string, seq: number, options: { signal?: AbortSignal; bindingId?: string } = {}): Promise<ChannelMessage> {
    if (!this.readers.get(roomId)?.history.messages?.some(message => message.seq === seq)) {
      await this.requestHistory(roomId, seq + 1, true, options);
    }
    options.signal?.throwIfAborted();
    const message = this.readers.get(roomId)?.history.messages?.find(message => message.seq === seq);
    if (!message) throw new Error("message_unavailable");
    return message;
  }

  findUnreadMessage = async (roomId: string, after: number, signal: AbortSignal): Promise<ChannelMessage | null> => {
    signal.throwIfAborted();
    const sessionId = this.view.sessionId;
    const room = this.view.state?.channel.rooms.find(room => room.id === roomId);
    const bindingId = room?.delivery?.bindingId;
    const reading = this.readings.get(roomId);
    const retired = reading?.reader.cancelFollow();
    if (retired) await retired;
    const guard = () => {
      signal.throwIfAborted();
      if (this.view.connection !== "connected" || this.view.sessionId !== sessionId) throw new Error("disconnected");
      if (this.readings.get(roomId) !== reading || !this.wantedReadings().has(roomId)) throw new DOMException("Read cancelled", "AbortError");
      if (!bindingId || !this.view.state?.channel.rooms.some(room => room.id === roomId && can(room, "read")
        && room.available && room.delivery?.bindingId === bindingId && room.historyLineage)) throw new Error("room_unavailable");
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      guard();
      let seq!: number | null;
      await this.request({ type: "history_seek", roomId, after }, event => {
        if (event.type === "history_seek_result") seq = event.seq;
      }, roomId, { signal, bindingId });
      guard();
      if (seq === null) return null;
      try {
        const message = await this.ensureMessage(roomId, seq, { signal, bindingId });
        guard();
        return message;
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "message_unavailable" || attempt === 1) throw error;
        after = seq;
      }
    }
    throw new Error("message_unavailable");
  };

  refreshReadMarkers = (event?: StorageEvent): void => {
    const state = this.view.state;
    if (!state) return;
    const readByRoom = this.readMarkers.refresh(state.channel.rooms, event?.key);
    if (readByRoom !== this.view.readByRoom) this.patch({ readByRoom });
  };

  markRead = (roomId: string, seq: number): void => {
    const state = this.view.state;
    if (!state) return;
    const readByRoom = this.readMarkers.advance(state.channel.rooms, roomId, seq);
    if (readByRoom !== this.view.readByRoom) this.patch({ readByRoom });
  };
  private requestHistory(roomId: string, before?: number, replace = false, options: { clearError?: boolean; reportError?: () => boolean; signal?: AbortSignal; bindingId?: string } = {}): Promise<void> {
    const reading = this.readings.get(roomId);
    const pending = this.pendingActions.has(`history:${roomId}`);
    const loading = this.action(`history:${roomId}`, async () => {
      // A manual retry retires the previous page notice. The new failure belongs to its conversation caller.
      if (!options.signal) this.patch({ error: null });
      if (this.view.connection !== "connected") throw new Error("disconnected");
      const bindingId = options.bindingId ?? this.conversationBinding(roomId);
      if (!bindingId) throw new Error("room_unavailable");
      await this.roomReader(roomId, bindingId).readPage({ before, replace }, options.signal);
    }, options.reportError ?? false, options);
    if (reading && !pending) reading.history = loading;
    return loading;
  }

  private retireAppDefaultAdoption(clearEligibility = true): void {
    if (clearEligibility) this.canAdoptAppDefault = false;
    this.appDefaultAdoption?.abort();
    this.appDefaultAdoption = null;
  }

  private async adoptAppDefaultProfile(health: { port: number; token: string }, channelId: string, userId: string): Promise<void> {
    this.retireAppDefaultAdoption();
    const adoption = this.appDefaultAdoption = new AbortController();
    try {
      const defaults = await readAppDefaultProfile(health, adoption.signal);
      if (adoption.signal.aborted || this.appDefaultAdoption !== adoption) return;
      if (!defaults || (!defaults.name && !defaults.avatar)) return;
      if (this.closed || this.view.connection !== "connected"
        || this.pendingActions.has("profile")
        || this.view.state?.channel.id !== channelId
        || this.view.self?.id !== userId
        || this.view.self.name !== "" || this.view.self.avatar !== null) return;
      await this.request({
        type: "set_profile",
        ...(defaults.name ? { name: defaults.name } : {}),
        ...(defaults.avatar ? { avatar: defaults.avatar } : {}),
      }, undefined, undefined, { signal: adoption.signal });
    } catch { /* First-entry default application never interrupts an active channel. */ }
    finally {
      if (this.appDefaultAdoption === adoption) this.appDefaultAdoption = null;
    }
  }

  updateProfile = ({ name, avatar }: ProfileUpdate): Promise<void> => {
    this.retireAppDefaultAdoption();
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
  private async allocateRoom(settings: RoomSettings) {
    const current = this.sessionContext(), socket = this.socket;
    const serverHosted = this.view.state!.channel.hostingMode === "hosted";
    let room: RoomSummary | undefined;
    let dispatched = false;
    try {
      await this.request(createRoomCommand(settings, serverHosted), event => {
        if (event.type === "room_created") room = event.room;
      }, undefined, { begin: () => { dispatched = true; } });
    } catch (error) {
      if (error instanceof Error && error.message === "room_created_connection_failed") throw new RoomCreationInterrupted(undefined, true);
      if (error instanceof Error && (error.message === "unknown_outcome" || error.message === "room_creation_unconfirmed")
        || serverHosted && dispatched && !(error instanceof ChannelCommandRejected)) throw new RoomCreationInterrupted(undefined, false);
      throw error;
    }
    try { current(); } catch (error) {
      if (room && serverHosted) throw new RoomCreationInterrupted(room.id, true);
      throw error;
    }
    if (!room) throw new Error("invalid_response");
    const roomId = room.id;
    return { room, cancel: () => {
      if (this.socket === socket) this.write({ type: "cancel_room_creation", roomId });
    } };
  }
  createRoom = (settings: RoomSettings, stillOpening = () => true): Promise<string> => this.action("create-room", async () => {
    const open = async (roomId: string) => {
      const socket = this.socket;
      let admitted = false;
      try {
        await this.request({ type: "browse", roomId, active: true });
        admitted = true;
        return roomId;
      } finally {
        // The page takes over on navigation. A dismissed form still creates the room.
        if ((!admitted || !stillOpening()) && this.socket === socket && this.readingRooms.has(roomId)
          && !this.wantedReadings().has(roomId)) this.stopBrowsing(roomId);
      }
    };
    const app = this.app?.admittedEndpoint ? this.app : undefined;
    const current = this.sessionContext(), state = this.view.state!, self = this.view.self!;
    const { room, cancel } = await this.allocateRoom(settings);
    if (state.channel.hostingMode === "hosted") {
      try { return await open(room.id); }
      catch { throw new RoomCreationInterrupted(room.id, true); }
    }
    let creation: "reserved" | "dispatched" | "committed" = "reserved";
    try {
      current();
      if (app) {
        if (this.app !== app || !app.admittedEndpoint) throw new Error("app_disconnected");
        creation = "dispatched";
        const opened = await app.open({ ...settings, id: room.id });
        creation = "committed";
        current();
        return await open(opened.id);
      }
      const runtime = await loadRoomHosting();
      const policy = await runtime.createRoomPolicy({ ...settings, id: room.id, creatorId: self.id });
      current();
      const storage = await browserRoomStorage(state.channel.id, self.id);
      current();
      const host = await storage.open(policy, current);
      creation = "committed";
      requestBrowserRoomPersistence();
      await this.hosting.register(room.id, host, current);
      return await open(room.id);
    } catch (error) {
      if (creation === "reserved" || (creation === "dispatched" && error instanceof RoomSettingsRejected)) { cancel(); throw error; }
      throw new RoomCreationInterrupted(room.id, creation === "committed");
    }
  }, false);
  private sessionContext(): () => void {
    const { sessionId, self, state } = this.view, socket = this.socket;
    if (!sessionId || !self || !state || this.view.connection !== "connected") throw new Error("disconnected");
    return () => {
      if (this.closed || this.socket !== socket || this.view.connection !== "connected"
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

  appConnectionMetrics = async (roomId: string, publicationId?: string, signal?: AbortSignal): Promise<NativeConnectionMetrics> => {
    signal?.throwIfAborted();
    const current = this.sessionContext(), app = this.app;
    if (!app?.connected) throw new Error("app_disconnected");
    const context = this.connectionContext(roomId, publicationId);
    const metrics = await app.connectionMetrics(roomId, publicationId, signal);
    current(); signal?.throwIfAborted();
    if (this.app !== app || !app.connected) throw new Error("room_context_changed");
    context.current();
    if (metrics.bindingId !== context.bindingId) throw new Error("invalid_response");
    return metrics;
  };

  /** Snapshots require a live binding. An offline room can be restored by its creator
   *  through the server writer, or from the creator's device in a lightweight channel. */
  private async backupOwner(roomId: string, restoring = false) {
    const check = this.sessionContext(), state = this.view.state!, self = this.view.self!;
    const room = state.channel.rooms.find(room => room.id === roomId), delivery = room?.delivery;
    const hosted = state.channel.hostingMode === "hosted";
    if (!room || (!restoring && !(room.available && delivery))) throw new Error("room_unavailable");
    if (room.creatorId !== self.id) throw new Error("room_host_unavailable");
    const current = () => {
      check();
      const next = this.view.state?.channel.rooms.find(room => room.id === roomId);
      if (next?.creatorId !== self.id || next.available !== room.available
        || next.delivery?.bindingId !== delivery?.bindingId || next.delivery?.hostSessionId !== delivery?.hostSessionId) throw new Error("room_host_conflict");
    };
    if (hosted || (!room.available && can(state.channel, "manage_site"))) {
      if (!this.credential) throw new Error("room_host_unavailable");
      const native = new NativeRoomHosting("/channel/rooms", { Authorization: `Bearer ${this.credential}` }, "/channel/hosting");
      // Lightweight servers can own an operator's room, but an App-hosted
      // channel has no embedded room service. Confirm it before choosing a writer.
      const description = hosted ? undefined : await native.describe(undefined, roomId).catch(error => {
        if (error instanceof Error && error.message === "hosting_not_configured") return undefined;
        throw new Error("room_host_unavailable", { cause: error });
      });
      current();
      if (hosted || description?.roomIds.includes(roomId) || description?.unavailable?.some(entry => entry.roomId === roomId)) {
        return { current, native: { snapshot: (signal?: AbortSignal) => native.snapshot(roomId, signal), restore: (blob: Blob) => native.restore(blob, roomId) } };
      }
    }
    if (!room.available) return { current };
    if (!delivery) throw new Error("room_unavailable");
    const host = this.hosting.host(roomId, delivery.bindingId);
    if (host && delivery.hostSessionId === this.view.sessionId) return { current, snapshot: (signal?: AbortSignal) => host.snapshot(signal) };
    const app = this.app?.connected ? this.app : undefined;
    if (app) {
      const description = await app.describeHosting().catch(() => undefined); current();
      if (description && this.app === app && app.connected && description.sessionId === delivery.hostSessionId && description.roomIds.includes(roomId)) {
        return { current: () => { current(); if (this.app !== app || !app.connected) throw new Error("app_disconnected"); },
          native: { snapshot: (signal?: AbortSignal) => app.snapshotRoom(roomId, signal), restore: (blob: Blob) => app.restoreRoom(blob) } };
      }
    }
    if (can(state.channel, "manage_site") && this.credential) {
      const native = new NativeRoomHosting("/channel/rooms", { Authorization: `Bearer ${this.credential}` }, "/channel/hosting");
      const description = await native.describe().catch(() => undefined); current();
      if (description && description.sessionId === delivery.hostSessionId && description.roomIds.includes(roomId)) {
        return { current, native: { snapshot: (signal?: AbortSignal) => native.snapshot(roomId, signal), restore: (blob: Blob) => native.restore(blob) } };
      }
    }
    throw new Error("room_host_unavailable");
  }

  nativeRoomOpenFailure: ChannelActions["nativeRoomOpenFailure"] = async (roomId, operator, signal) => {
    const current = this.sessionContext();
    const { self, state } = this.view;
    // The site answers its operator, and the creator of a room it hosts.
    const eligible = () => {
      const channel = this.view.state?.channel;
      return channel?.rooms.some(room => room.id === roomId && can(room, "read") && !room.available
        && (operator === "app" ? room.creatorId === self?.id
          : can(channel, "manage_site") || channel.hostingMode === "hosted" && room.creatorId === self?.id));
    };
    if (!eligible() || (operator === "app" && state?.channel.hostingMode === "hosted")) return;
    const app = this.app;
    const credential = this.credential;
    const native = operator === "domain" && credential
      ? new NativeRoomHosting("/channel/rooms", { Authorization: `Bearer ${credential}` }, "/channel/hosting")
      : undefined;
    const description = operator === "app" && app?.connected ? await app.describeHosting(signal)
      : await native?.describe(signal, roomId);
    current();
    if (signal.aborted || !eligible() || (operator === "app" && (app !== this.app || !app?.connected))
      || (operator === "domain" && credential !== this.credential)) return;
    return description?.unavailable?.find(entry => entry.roomId === roomId)?.reason;
  };

  roomBackupAvailable = async (roomId: string): Promise<boolean> => {
    try { await this.backupOwner(roomId, true); return true; } catch { return false; }
  };

  private async writeRoomSnapshot(snapshot: BrowserRoomSnapshot, metadata: Exclude<BackupMetadata, { kind: "domain" }>, retained: RetainedFile[], check: () => void, signal: AbortSignal): Promise<Blob> {
    const files = new Map<string, File>(), inventory: RetainedBackupFile[] = [];
    const authors = new Set<string>();
    const readAuthors = async () => {
      if (metadata.kind !== "room_copy" || !authors.size) return;
      const profiles = await this.loadProfiles([...authors]); check();
      for (const profile of profiles) metadata.authors[profile.id] = profile.name;
      authors.clear();
    };
    const byKey = new Map(retained.map(file => [JSON.stringify([file.key.messageSeq, file.key.attachmentId]), file]));
    const inventoryRows = metadata.kind === "room_copy" || retained.length > 0 ? snapshot.rows : [];
    for await (const row of inventoryRows) {
      check();
      if (!("attachments" in row)) continue;
      if (metadata.kind === "room_copy" && row.archivedAuthorName === undefined) {
        authors.add(row.userId);
        if (authors.size >= PROFILE_PAGE_SIZE) await readAuthors();
      }
      for (const attachment of row.attachments) {
        const entry = byKey.get(JSON.stringify([row.seq, attachment.id]));
        if (entry && entry.attachment.sha256.toLowerCase() === attachment.sha256.toLowerCase()
          && entry.attachment.id === attachment.id && entry.attachment.name === attachment.name && entry.attachment.mediaType === attachment.mediaType && entry.attachment.size === attachment.size && entry.file.size === attachment.size) {
          inventory.push({ messageSeq: row.seq, attachment }); files.set(attachment.sha256.toLowerCase(), entry.file);
        }
      }
    }
    await readAuthors();
    const archive = await writeBackup({ ...metadata, retainedFiles: inventory }, snapshot.rows,
      async entry => { check(); return files.get(entry.attachment.sha256.toLowerCase())!; }, signal);
    check(); return archive;
  }

  roomArchiveAction<T>(roomId: string | undefined, work: () => Promise<T>): Promise<T> {
    return this.action("room-backup", () => this.action(roomId ? `room:${roomId}` : "create-room", work, false), false);
  }

  exportRoomBackup = (roomId: string, includeFiles = true, signal?: AbortSignal): Promise<Blob> => this.roomArchiveAction(roomId, () => this.exportRoomArchive(roomId, includeFiles, signal));

  exportRoomCopy = (roomId: string, includeRoomInfo: boolean, includeFiles = true, signal?: AbortSignal): Promise<Blob> =>
    this.roomArchiveAction(roomId, () => this.exportRoomArchive(roomId, includeFiles, signal, { includeRoomInfo }));

  private async exportRoomArchive(roomId: string, includeFiles: boolean, surface?: AbortSignal, copy?: { includeRoomInfo: boolean }): Promise<Blob> {
    const owner = await this.backupOwner(roomId);
    const lifetime = this.abortWhenStale(owner.current);
    let snapshot: BrowserRoomSnapshot | undefined;
    try {
      const signal = surface ? anySignal([surface, lifetime.signal]) : lifetime.signal;
      const current = () => { signal.throwIfAborted(); owner.current(); };
      current();
      const retained = includeFiles ? await this.attachments.retained(roomId) : [];
      current();
      let metadata: Extract<BackupMetadata, { kind: "room" }>;
      if (owner.native) {
        const archive = await owner.native.snapshot(signal); current();
        if (!retained.length && !copy) return archive;
        let stage: BrowserRoomStage | undefined;
        try {
          const value = await readBackup(archive, {
            metadata: async value => {
              current();
              if (value.kind !== "room" || value.policy.id !== roomId || value.domainId !== this.view.state!.channel.id) throw new Error("invalid_backup");
              stage = await (await loadRoomHosting()).BrowserRoomHost.stage(roomDatabaseName(value.domainId, this.view.self!.id), JSON.stringify(value.policy));
            }, row: row => { current(); return stage!.append(row); }, content() {},
          });
          if (value.kind !== "room") throw new Error("invalid_backup");
          snapshot = stage; metadata = value;
        } catch (error) { await stage?.close(); throw error; }
      } else {
        snapshot = await owner.snapshot!(signal); current();
        metadata = { kind: "room", version: 4, domainId: this.view.state!.channel.id,
          policy: JSON.parse(snapshot.policy), retainedFiles: [] };
      }
      if (copy) {
        const { name, icon, picture, voiceBitrate, relayCapacity } = metadata.policy;
        return await this.writeRoomSnapshot(snapshot!, { kind: "room_copy", version: 2,
          roomInfo: copy.includeRoomInfo ? { name, icon, picture, voiceBitrate, relayCapacity } : undefined,
          authors: {}, retainedFiles: [] }, retained, current, signal);
      }
      if (metadata.policy.creatorId === this.view.self!.id && this.credential) metadata.ownCredential = { userId: this.view.self!.id, credential: this.credential };
      return await this.writeRoomSnapshot(snapshot!, metadata, retained, current, signal);
    } finally { lifetime.dispose(); await snapshot?.close(); }
  }

  private waitForState(ready: () => boolean, signal?: AbortSignal): Promise<void> {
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
      const timer = setTimeout(() => finish(new Error("request_timeout")), 10000);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  private async archivedCreator(metadata: RoomBackupMetadata): Promise<ArchivedIdentity | undefined> {
    if (metadata.policy.creatorId === this.view.self?.id) return;
    const check = this.sessionContext(), archived = metadata.ownCredential;
    if (!archived || archived.userId !== metadata.policy.creatorId) throw new Error("backup_identity_required");
    const response = await fetch("/channel/identity", { headers: { Authorization: `Bearer ${archived.credential}` }, cache: "no-store" });
    if (!response.ok) throw new Error("backup_identity_required");
    const identity = z.object({ domainId: z.string(), user: userSchema }).parse(await response.json()); check();
    if (identity.domainId !== metadata.domainId || identity.user.id !== archived.userId) throw new Error("backup_identity_required");
    return { domainId: metadata.domainId, userId: archived.userId, credential: archived.credential, skipRoom: metadata.policy.id };
  }

  async admitArchive(identity: ArchivedIdentity): Promise<void> {
    const { domainId, userId, skipRoom } = identity;
    this.provisionalCreator = !!skipRoom;
    this.credential = identity.credential;
    this.roomId = "";
    this.ownerBootstrap = identity.ownerKey === undefined ? undefined : { key: identity.ownerKey, restoredOwner: { domainId, userId } };
    const lifetime = this.captureLifetime.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        let waiting = true;
        abort = () => { waiting = false; reject(new Error("disconnected")); };
        lifetime.addEventListener("abort", abort, { once: true });
        timer = setTimeout(() => { waiting = false; reject(new Error("request_timeout")); }, 10000);
        this.connect(event => {
          if (!waiting) throw new Error("backup_identity_required");
          const actual = event.state.sessions.find(value => value.id === event.sessionId)?.userId;
          if (identity.ownerKey === undefined && (event.state.channel.id !== domainId || actual !== userId)) {
            reject(new Error("backup_identity_required")); throw new Error("backup_identity_required");
          }
          waiting = false; resolve(); return skipRoom;
        });
      });
      lifetime.throwIfAborted();
    } finally {
      clearTimeout(timer);
      if (abort) lifetime.removeEventListener("abort", abort);
    }
  }

  private domainBackupOwner(): { current(): void; native: NativeDomainHosting } {
    const current = this.sessionContext();
    if (!can(this.view.state!.channel, "manage_site") || !this.credential) throw new Error("forbidden");
    return { current, native: new NativeDomainHosting({ Authorization: `Bearer ${this.credential}` }) };
  }

  private async nativeMediaHosts(target?: HostMediaTarget, signal?: AbortSignal) {
    const current = this.sessionContext(), { state } = this.view, credential = this.credential;
    const hosted = state!.channel.hostingMode === "hosted";
    const site = can(state!.channel, "manage_site") && credential
      ? new NativeRoomHosting("/channel/rooms", { Authorization: `Bearer ${credential}` }, "/channel/hosting")
      : undefined;
    const app = target !== "domain" && !hosted && this.app?.connected ? this.app : undefined;
    const [siteDescription, appDescription] = await Promise.all([
      !hosted && site ? site.describe(signal).catch(() => undefined) : undefined,
      app?.describeHosting(signal).catch(() => undefined),
    ]);
    current();
    signal?.throwIfAborted();
    // A Native host can hold stored rooms even while its directory has no active room bindings.
    const domain = hosted || siteDescription ? site : undefined;
    return {
      domain,
      app: app === this.app && app?.connected && appDescription
        && siteDescription?.sessionId !== appDescription.sessionId ? app : undefined,
    };
  }

  hostMediaTargets: ChannelActions["hostMediaTargets"] = async signal => {
    if (this.view.connection !== "connected" || !this.view.state || !this.view.self) return [];
    const { domain, app } = await this.nativeMediaHosts(undefined, signal);
    const targets: HostMediaTarget[] = [];
    if (domain) targets.push("domain");
    if (app) targets.push("app");
    if (this.hosting.hasBoundRooms()) targets.push("browser");
    return targets;
  };

  clearHostMedia: ChannelActions["clearHostMedia"] = target => this.action(`host-media:${target}`, async () => {
    const current = this.sessionContext();
    if (target !== "browser") {
      const hosts = await this.nativeMediaHosts(target);
      if (target === "domain" && hosts.domain) return hosts.domain.clearMedia();
      if (target === "app" && hosts.app) return hosts.app.clearHostMedia();
      throw new Error("room_host_unavailable");
    }
    if (!this.hosting.hasBoundRooms()) throw new Error("room_host_unavailable");
    return this.hosting.clearMedia((host, replies) => this.conversation.sendHostReplies(host, replies),
      async (id, lineage, through) => { current(); await this.attachments.clearRetainedFor(id, lineage, through); });
  }, false);

  exportDomainBackup = (surface?: AbortSignal): Promise<Blob> => this.action("domain-backup", async () => {
    const owner = this.domainBackupOwner(), lifetime = this.captureLifetime.signal;
    const signal = surface ? anySignal([surface, lifetime]) : lifetime;
    const archive = await owner.native.snapshot(signal); signal.throwIfAborted(); owner.current();
    return archive;
  }, false);

  withDomainBackup<T>(work: () => Promise<T>): Promise<T> { return this.action("domain-backup", work, false); }

  async prepareDomainRestore(archive: Blob) {
    const owner = this.domainBackupOwner();
    const metadata = await readBackup(archive);
    owner.current();
    if (metadata.kind !== "domain") throw new Error("expected_domain_backup");
    const identity: ArchivedIdentity = { domainId: metadata.state.id, userId: metadata.state.ownerId, ownerKey: metadata.ownerKey };
    const account: ChannelAccount = { roomId: "", ownerBootstrap: { key: metadata.ownerKey, restoredOwner: { domainId: identity.domainId, userId: identity.userId } } };
    return { identity, account, submit: async () => {
      try {
        const domainId = await owner.native.restore(archive);
        if (domainId !== identity.domainId) throw new Error("domain_restore_unconfirmed");
      } catch (error) {
        if (!(error instanceof Error && error.message === "domain_restored_connection_failed")) throw error;
      }
    } };
  }

  commitCreator(): void {
    this.provisionalCreator = false;
    if (stored(credentialKey, this.credential) !== this.credential) this.patch({ error: "backup_identity_not_saved" });
    try { history.replaceState(null, "", location.pathname + location.search); }
    catch { /* The active session already uses the imported account. */ }
  }

  inspectRoomCopy = async (archive: Blob) => {
    const metadata = await readBackup(archive);
    if (metadata.kind !== "room_copy") throw new Error("expected_room_copy");
    return { settings: metadata.roomInfo ?? {}, retainedFileCount: metadata.retainedFiles.length };
  };

  importRoomCopy = (archive: Blob, settings: RoomSettings): Promise<{ roomId: string; cached: boolean }> => this.roomArchiveAction(undefined, async () => {
    const current = this.sessionContext(), state = this.view.state!, self = this.view.self!;
    if (state.channel.hostingMode === "hosted") return this.importHostedRoomCopy(archive, settings, current);
    const app = this.app?.admittedEndpoint ? this.app : undefined;
    const runtime = await loadRoomHosting();
    const policy = await runtime.createRoomPolicy({ ...settings, id: crypto.randomUUID(), creatorId: self.id });
    current();
    let stage: BrowserRoomStage | undefined;
    let cancelReservation: (() => void) | undefined;
    const contents = new Map<string, File>();
    try {
      const metadata = await readBackup(archive, {
        copyHistory: true,
        metadata: async value => {
          current();
          if (value.kind !== "room_copy") throw new Error("expected_room_copy");
          stage = await runtime.BrowserRoomHost.stage(roomDatabaseName(state.channel.id, self.id), policy);
        },
        row: row => { current(); return stage!.append(row); },
        content: (digest, file) => { current(); contents.set(digest, file); },
      });
      current();
      if (metadata.kind !== "room_copy" || !stage) throw new Error("expected_room_copy");
      const { room, cancel } = await this.allocateRoom(settings);
      cancelReservation = cancel;
      current();
      return await this.installRoomHistory({ kind: "room", version: 4, domainId: state.channel.id,
        policy: { ...JSON.parse(policy), id: room.id }, retainedFiles: metadata.retainedFiles }, contents, { kind: "copy", stage, app });
    } catch (error) {
      if (!roomRestoreRecovery(error)) cancelReservation?.();
      throw error;
    } finally {
      await stage?.close().catch(() => {});
    }
  });

  private async importHostedRoomCopy(archive: Blob, settings: RoomSettings, current: () => void): Promise<{ roomId: string; cached: boolean }> {
    const credential = this.credential, sessionId = this.view.sessionId;
    if (!credential || !sessionId) throw new Error("disconnected");
    const creatorId = this.view.self!.id;
    const command = createRoomCommand(settings, true);
    const { metadata, archive: writerArchive, contents } = await prepareHostedRoomArchive(archive, { kind: "room_copy", settings: command }, current);
    const hosted = new NativeRoomHosting("/channel/rooms", { Authorization: `Bearer ${credential}` });
    const room = await hosted.importCopy(writerArchive, creatorId, sessionId);
    try {
      current();
      await this.waitForState(() => this.view.state?.channel.rooms.some(candidate =>
        candidate.id === room.id && can(candidate, "read") && candidate.available && !!candidate.delivery) ?? false);
      current();
      this.browse(room.id);
      await this.readings.get(room.id)?.ready;
      current();
      const cached = await this.cacheRoomBackupFiles(room.id, metadata.retainedFiles, contents);
      current();
      return { roomId: room.id, cached };
    } catch {
      throw new RoomCreationInterrupted(room.id, true);
    }
  }

  installRoomBackup = (archive: Blob, roomId: string | undefined, restoreAsCreator: RestoreAsCreator): Promise<RestoredRoom> =>
    this.roomArchiveAction(roomId, () => this.restoreRoomArchive(archive, roomId, restoreAsCreator));

  private async restoreRoomArchive(archive: Blob, roomId: string | undefined, restoreAsCreator: RestoreAsCreator): Promise<RestoredRoom> {
    const initial = this.sessionContext(), owner = roomId ? await this.backupOwner(roomId, true) : undefined;
    initial();
    const { hostingMode, id: domainId } = this.view.state!.channel;
    if (!owner || owner.native) {
      const { metadata, contents, archive: history } = await prepareHostedRoomArchive(archive, { kind: "room", domainId, roomId }, initial);
      if (metadata.kind !== "room") throw new Error("invalid_backup");
      if (owner) return this.installRoomHistory(metadata, contents, { kind: "restore", archive: history, owner });
      if (this.view.state!.channel.rooms.some(room => room.id === metadata.policy.id && room.available)) throw new Error("room_host_conflict");
      // A new browser may not see the offline room until it rejoins as its creator.
      const creator = await this.archivedCreator(metadata);
      initial();
      const recover = async (receiver: ChannelSession, retainCreator?: () => void) => {
        const channel = receiver.view.state!.channel;
        const room = channel.rooms.find(entry => entry.id === metadata.policy.id);
        if (channel.hostingMode !== hostingMode || (!room && hostingMode === "hosted")) throw new Error("backup_room_not_admitted");
        if (room?.available) throw new Error("room_host_conflict");
        // A lightweight channel can also have rooms stored on its Server.
        const writer = room && await receiver.backupOwner(room.id, true);
        return receiver.installRoomHistory(metadata, contents, { kind: "restore", archive: history,
          owner: writer?.native ? writer : undefined }, retainCreator);
      };
      return creator ? restoreAsCreator(creator, recover) : recover(this);
    }
    let stage: BrowserRoomStage | undefined;
    const contents = new Map<string, File>();
    try {
      const metadata = await readBackup(archive, {
        metadata: async value => {
          initial();
          if (value.kind !== "room" || value.domainId !== this.view.state!.channel.id || (roomId && value.policy.id !== roomId)) throw new Error("backup_room_mismatch");
          const runtime = await loadRoomHosting(); initial();
          stage = await runtime.BrowserRoomHost.stage(roomDatabaseName(value.domainId, value.policy.creatorId), JSON.stringify(value.policy));
        },
        row: row => { initial(); return stage!.append(row); },
        content: (digest, file) => { initial(); contents.set(digest, file); },
      });
      owner.current();
      if (metadata.kind !== "room") throw new Error("invalid_backup");
      if (metadata.policy.creatorId !== this.view.self!.id) throw new Error("backup_identity_required");
      return await this.installRoomHistory(metadata, contents, { kind: "restore", archive, stage, owner: owner.snapshot ? owner : undefined });
    } finally {
      await stage?.close().catch(() => {});
    }
  }

  private async installRoomHistory(metadata: RoomBackupMetadata, contents: ReadonlyMap<string, File>, source: RoomHistorySource, retainCreator?: () => void): Promise<RestoredRoom> {
    const owner = source.kind === "restore" ? source.owner : undefined;
    owner?.current();
    const target = metadata.policy.id;
    if (owner && metadata.policy.creatorId !== this.view.self!.id) throw new Error("backup_identity_required");
    let committed: "local" | "accepted" | undefined;
    let localStage: BrowserRoomStage | undefined;
    try {
      const check = this.sessionContext();
      const beforeInstall = owner?.current ?? (() => {
        check();
        if (this.view.state!.channel.rooms.some(room => room.id === target && room.available)) throw new Error("room_host_conflict");
      });
      const app = source.kind === "copy" ? source.app : this.app?.connected ? this.app : undefined;
      const native = owner?.native ?? (!owner && app ? { restore: (blob: Blob) => app.restoreRoom(blob) } : undefined);
      const previous = this.view.state?.channel.rooms.find(room => room.id === target);
      const oldBinding = previous?.delivery?.bindingId;
      // A Hosted room that was not live has no host to hold the new binding to: the site is its only writer.
      let expectedHost = owner?.native ? previous?.available ? previous.delivery?.hostSessionId : undefined : this.view.sessionId;
      beforeInstall();
      if (native) {
        // A portable import can acquire its App writer after switching to the archived identity.
        const archive = source.kind === "restore" && (!source.stage || !metadata.retainedFiles.length)
          ? source.archive : await writeBackup({ ...metadata, retainedFiles: [] }, source.stage!.rows);
        beforeInstall();
        if (!owner && (this.app !== app || !(source.kind === "copy" ? app?.admittedEndpoint : app?.connected))) {
          throw new Error("app_disconnected");
        }
        const restored = await native.restore(archive);
        committed = "accepted"; retainCreator?.();
        check();
        if (restored.id !== target) throw new Error("backup_room_mismatch");
        if (!owner && app) {
          const description = await app.describeHosting(); check();
          if (this.app !== app || !app.connected || !description.roomIds.includes(target)) throw new Error("app_disconnected");
          expectedHost = description.sessionId;
        }
      }
      else {
        // Portable backups are checked before switching accounts. Only a Browser
        // writer needs IndexedDB; replay the validated history without originals.
        if (source.kind === "restore" && !source.stage) {
          const runtime = await loadRoomHosting();
          beforeInstall();
          localStage = await runtime.BrowserRoomHost.stage(roomDatabaseName(metadata.domainId, metadata.policy.creatorId), JSON.stringify(metadata.policy));
          const writer = localStage;
          await readBackup(source.archive, {
            metadata: beforeInstall,
            row: row => { beforeInstall(); return writer.append(row); },
            content: () => { throw new Error("invalid_backup"); },
          });
          beforeInstall();
        }
        const stage = source.stage ?? localStage;
        if (!stage) throw new Error("invalid_backup");
        await this.request({ type: "admit_room", room: roomSummarySchema.parse({ ...metadata.policy, hasPassword: metadata.policy.passwordHash != null }) });
        beforeInstall();
        // The transaction retires the durable writer. Keep the old host alive
        // until commit so a storage rollback needs no competing registration.
        await this.hosting.replace(target, async () => {
          const cancel = this.abortWhenStale(beforeInstall);
          try {
            if (source.kind === "copy") await stage.createRoom(JSON.stringify(metadata.policy), cancel.signal);
            else await stage.replace(cancel.signal);
            committed = source.kind === "restore" ? "local" : "accepted";
            retainCreator?.();
            if (!owner) requestBrowserRoomPersistence();
          }
          finally { cancel.dispose(); }
        });
        const host = await (await browserRoomStorage(metadata.domainId, metadata.policy.creatorId)).openExisting(target);
        if (source.kind === "restore") {
          try {
            check();
            await this.request({ type: "accept_room_installation", roomId: target, installation: host.installation });
            committed = "accepted";
          } catch (error) {
            await host.close();
            throw error;
          }
        }
        await this.hosting.register(target, host, check);
      }
      await this.waitForState(() => {
        const room = this.view.state?.channel.rooms.find(room => room.id === target);
        return !!room?.available && !!room.delivery && (!expectedHost || room.delivery.hostSessionId === expectedHost) && room.delivery.bindingId !== oldBinding;
      });
      check();
      this.browse(target);
      await this.reading?.ready; check();
      const cached = await this.cacheRoomBackupFiles(target, metadata.retainedFiles, contents);
      check();
      return { roomId: target, cached };
    } catch (error) {
      if (committed) throw new Error(committed === "local" ? "room_restore_acceptance_unconfirmed" : "room_restored_connection_failed", { cause: error });
      if (roomRestoreRecovery(error)) {
        retainCreator?.();
        throw error;
      }
      if (error instanceof Error && error.message === "room_not_in_domain") throw new Error("backup_room_not_admitted");
      throw error;
    } finally {
      await localStage?.close().catch(() => {});
    }
  }

  private cacheRoomBackupFiles(roomId: string, retainedFiles: RetainedBackupFile[], contents: ReadonlyMap<string, File>): Promise<boolean> {
    const entries = retainedFiles.map(({ messageSeq, attachment, authorId }) => ({
      authorId,
      key: { roomId, messageSeq, attachmentId: attachment.id },
      attachment,
      file: contents.get(attachment.sha256.toLowerCase())!,
    }));
    return this.attachments.restoreRetained(roomId, entries);
  }

  updateRoom = (roomId: string, settings: Partial<RoomSettings>): Promise<void> => this.action(`room:${roomId}`, () => this.request({ type: "update_room", roomId, ...settings }), false);
  setForwardingLimit = (forwardingLimit: number): void => {
    const { self, sessionId } = this.view, state = this.roomSnapshot;
    if (!self || !sessionId || !state || !Number.isInteger(forwardingLimit) || forwardingLimit < -1 || forwardingLimit > U32_MAX) return;
    const key = JSON.stringify([state.channel.id, self.id]);
    saveRoomPreferences({ forwardingLimitByIdentity: { ...readRoomPreferences("forwardingLimitByIdentity"), [key]: forwardingLimit } });
    this.patch({ forwardingLimit });
    this.applyForwarding(sessionId, state, self.id);
  };
  appRelayCapacity = async (signal?: AbortSignal): Promise<NativeRelayCapacity> => {
    signal?.throwIfAborted();
    const app = this.app;
    const owner = this.roomSnapshot?.linkedForwarding?.appSessionId;
    if (!app?.connected) throw new Error("app_disconnected");
    const result = await app.relayCapacity(signal);
    signal?.throwIfAborted();
    if (this.app !== app || !app.connected) throw new Error("app_disconnected");
    if (this.roomSnapshot?.linkedForwarding?.appSessionId !== owner
        || owner !== undefined && result.sessionId !== owner) throw new Error("app_context_changed");
    this.rememberAppForwarding(result);
    return result;
  };
  setAppRelayOverride = (previous: NativeRelayCapacity, capacity: number | null): Promise<NativeRelayCapacity> =>
    this.action("app-relay", async () => {
      const app = this.app;
      const owner = this.roomSnapshot?.linkedForwarding?.appSessionId;
      if (!app?.connected) throw new Error("app_disconnected");
      if (owner !== undefined && previous.sessionId !== owner) throw new Error("app_context_changed");
      const result = await app.setRelayCapacity(previous, capacity);
      if (this.app !== app || !app.connected || result.sessionId !== previous.sessionId) throw new Error("app_disconnected");
      if (this.roomSnapshot?.linkedForwarding?.appSessionId !== owner) throw new Error("app_context_changed");
      this.rememberAppForwarding(result);
      return result;
    }, false);
  deleteRoom = (roomId: string, deleteData: boolean, localResult?: AbortSignal): Promise<{ dataRemoved: boolean }> => this.action(`delete:${roomId}`, async () => {
    const socket = this.socket;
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
      if (this.socket === socket && (!localResult || localResult.aborted)) {
        this.patch({ error: failure instanceof Error ? failure.message : "operation_failed", errorRoomId: roomId });
      }
      throw failure;
    }
    if (this.roomId === roomId) this.browse("");
    if (deleteData && !dataRemoved && this.socket === socket && (!localResult || localResult.aborted))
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
    const admitted = this.admittedInvite;
    return this.request({ type: "revoke_room_access", roomId, userId }, () => {
      if (userId === this.view.self?.id) this.forgetRoom(roomId);
      if (userId === this.view.self?.id && admitted?.roomId === roomId && this.admittedInvite === admitted)
        this.retireAdmission(admitted);
    });
  }, false);
  watch = (publicationId: string, roomId?: string, signal?: AbortSignal): Promise<void> =>
    this.openScreenWatch(publicationId, roomId, signal, false);
  private openScreenWatch(publicationId: string, roomId: string | undefined, signal: AbortSignal | undefined, reportError: boolean): Promise<void> {
    const watch: ScreenWatch = { controller: new AbortController() };
    const operation = this.action(`watch:${publicationId}`, async () => {
      const lifetime = anySignal([watch.controller.signal, this.captureLifetime.signal, ...(signal ? [signal] : [])]);
      lifetime.throwIfAborted();
      this.watching.get(publicationId)?.retry?.controller.abort();
      this.watching.set(publicationId, watch);
      this.following.unleave(publicationId);
      try {
        const app = this.app;
        const publication = this.view.state?.publications.find(value => value.id === publicationId);
        const remote = publication && this.view.self && publication.userId !== this.view.self.id;
        // Resolve an own App source before posting its preview subscription.
        if (app?.connected && !remote && !this.view.localScreens.has(publicationId)) {
          const endpoint = await app.localEndpoint(lifetime).catch(error => {
            if (this.app === app && app.connected) throw error;
          });
          lifetime.throwIfAborted();
          if (endpoint) this.rememberLocalEndpoint(app, endpoint);
          if (this.watching.get(publicationId) !== watch) throw new DOMException("Capture cancelled", "AbortError");
        }
        await this.request({ type: "subscribe", publicationId, enabled: true }, undefined, roomId, { signal: lifetime });
        if (signal?.aborted || this.watching.get(publicationId) !== watch) throw new DOMException("Capture cancelled", "AbortError");
      } catch (error) {
        if (this.watching.get(publicationId) !== watch) throw new DOMException("Capture cancelled", "AbortError");
        if (!signal?.aborted && error instanceof Error && error.message === "disconnected") return;
        this.retireWatch(publicationId);
        this.refreshActivity();
        if (signal?.aborted) throw new DOMException("Capture cancelled", "AbortError");
        throw error;
      }
    }, reportError);
    watch.operation = operation;
    return operation.finally(() => { watch.operation = undefined; });
  }
  private retireWatch(publicationId: string): void {
    this.input.close(publicationId);
    const watch = this.watching.get(publicationId);
    watch?.retry?.controller.abort();
    watch?.controller.abort();
    this.watching.delete(publicationId);
  }
  unwatch = async (publicationId: string): Promise<void> => {
    const watch = this.watching.get(publicationId);
    const intent = this.following.current(publicationId);
    const roomId = this.view.state?.publications.find(value => value.id === publicationId)?.roomId ?? intent?.roomId;
    const recovering = intent?.confirmed?.recovery;
    if (roomId) this.following.leave(publicationId, roomId);
    if (watch?.operation) {
      this.retireWatch(publicationId);
      await watch.operation.catch(() => {});
    }
    return this.action(`watch:${publicationId}`, async () => {
      this.retireWatch(publicationId);
      this.refreshActivity();
      if (this.view.connection === "connected" && (!recovering || this.roomSnapshot?.subscriptions.includes(publicationId)))
        await this.request({ type: "subscribe", publicationId, enabled: false });
    }, false);
  };
  retryPicture = (publicationId: string): Promise<void> => this.action(`retry-picture:${publicationId}`, async () => {
    const current = this.sessionContext();
    const publication = this.view.state?.publications.find(value => value.id === publicationId && value.kind === "screen");
    const watch = this.watching.get(publicationId);
    if (!publication || !watch || this.view.localScreens.has(publicationId)) throw new Error("publication_unavailable");
    if (watch.operation) throw new Error("operation_pending");
    const context = this.connectionContext(publication.roomId, publicationId);
    const controller = new AbortController();
    watch.retry = { controller, available: context.available };
    if (watch.playbackError !== undefined) {
      delete watch.playbackError;
      this.patch({});
    }
    const check = () => { controller.signal.throwIfAborted(); current(); context.current("publication"); };
    this.input.close(publicationId);
    let withdrawn = false;
    try {
      await this.request({ type: "subscribe", publicationId, enabled: false }, undefined, publication.roomId, { signal: controller.signal });
      withdrawn = true;
      check();
      await this.request({ type: "subscribe", publicationId, enabled: true }, undefined, publication.roomId, { signal: controller.signal });
      check();
    } catch (error) {
      controller.signal.throwIfAborted();
      if (withdrawn && this.watching.get(publicationId) === watch) {
        this.retireWatch(publicationId);
        this.refreshActivity();
      }
      throw error;
    } finally {
      delete watch.retry;
      this.browseRooms();
    }
  }, false);
  clearError = (): void => this.patch({ error: null });

  async publish(kind: "screen" | "voice", roomId: string, stream: MediaStream, { microphone, audio, profile, codec, camera, source, publicationId, signal, keepOnFailure }: { keepOnFailure?: () => boolean; signal?: AbortSignal; microphone?: MicrophoneInput; audio?: HostAudio; profile?: QualityProfile; codec?: BrowserVideoCodecPreference; camera?: boolean; source?: ScreenSource; publicationId?: string } = {}): Promise<string> {
    const id = publicationId ?? crypto.randomUUID();
    const failed = (error: unknown): never => {
      // The writer may have published before its reply was lost. A replacement keeps its own lease.
      if (error instanceof Error && (error.message === "request_timeout" || error.message === "unknown_outcome")
        && !keepOnFailure && !this.media.hasLocal(id) && this.hasRetainedPublication(roomId, id, kind)) {
        this.send({ type: "unpublish", publicationId: id });
        this.refreshActivity();
      }
      throw error;
    };
    if (kind === "screen") return this.stage(roomId).admitBrowser(id, this.screenDefaults(profile), stream, { audio, camera, codec, source, signal }).catch(failed);
    const capture: VoiceCapture = { roomId, stream, microphone, admitted: false };
    this.voiceCaptures.set(id, capture);
    this.media.setLocal(id, stream);
    try {
      if (microphone && !microphone.stream.active) throw new Error("microphone_unavailable");
      if (!keepOnFailure || !this.hasRetainedPublication(roomId, id, kind))
        await this.request({ type: "publish", publication: { id, roomId, kind } }, undefined, roomId, { signal });
      signal?.throwIfAborted();
      if (this.voiceCaptures.get(id) !== capture) throw new DOMException("Capture cancelled", "AbortError");
      const primary = stream.getAudioTracks()[0];
      if (primary?.readyState === "ended" || (microphone && !microphone.stream.active)) {
        this.send({ type: "unpublish", publicationId: id });
        throw new Error("microphone_unavailable");
      }
      capture.admitted = true;
      primary?.addEventListener("ended", () => this.voice.captureEnded(id, stream), { once: true });
      return id;
    } catch (error) {
      if (this.voiceCaptures.get(id) === capture) {
        if (keepOnFailure?.()) {
          this.voiceCaptures.delete(id);
          this.media.takeLocal(id);
        } else this.retireVoiceCapture(id);
      }
      return failed(error);
    }
  }

  private stage(roomId: string): Stage {
    let stage = this.stages.get(roomId);
    if (!stage) {
      stage = new Stage(roomId, () => this.patch({}), {
        app: () => this.app, media: this.media,
        request: (command, signal) => this.request(command, undefined, roomId, { signal }),
        remember: edit => this.setQuality("picture" in edit
          ? { ...edit.picture, maxAudioBitrate: this.view.quality.maxAudioBitrate }
          : { ...this.view.quality, maxAudioBitrate: edit.audioBitrate }),
        retire: (id, expected) => this.retireScreenPublication(id, expected, roomId),
      });
      this.stages.set(roomId, stage);
    }
    return stage;
  }
  private screenStage(id: string): Stage | undefined {
    for (const stage of this.stages.values()) if (stage.screens.has(id)) return stage;
    return undefined;
  }
  private watchStage(id: string): Stage | undefined {
    for (const stage of this.stages.values()) if (stage.watch(id) || stage.candidate(id)) return stage;
    return undefined;
  }
  private watchPlayer(id: string): WatchPlayer | undefined { return this.watchStage(id)?.watch(id); }
  private pendingWatchPlayer(id: string): WatchPlayer | undefined { return this.watchStage(id)?.candidate(id); }
  private *watchPlayers(): IterableIterator<[string, WatchPlayer]> {
    for (const stage of this.stages.values()) yield* stage.watches();
  }
  shareTargets = (roomId: string): SourceTarget[] => this.stages.get(roomId)?.shareTargets() ?? [];

  private finishSourceSelection(roomId: string, selection: SourceSelection): void {
    this.stages.get(roomId)?.finishSelection(selection);
  }

  private screenDefaults(profile = this.view.quality) {
    return { profile, codecMode: this.view.videoCodecMode, encodingExecution: this.view.encodingExecution };
  }

  private forgetInactiveScreen(publicationId: string): void {
    for (const stage of this.stages.values()) stage.forgetInactiveScreen(publicationId);
  }

  sourceSelectionCommitting = (roomId: string, target: SourceTarget): boolean => this.stages.get(roomId)?.sourceSelection(target)?.committing ?? false;
  browserCapturePreparation = (roomId: string, target: SourceTarget) => this.stages.get(roomId)?.browserCapturePreparation(target);
  cancelScreenSelection = (roomId: string, target: SourceTarget): Promise<void> =>
    this.stages.get(roomId)?.cancelScreenSelection(target) ?? Promise.resolve();

  startScreen = (roomId: string, target: SourceTarget, source: BrowserCaptureSource = "browser", deviceId = ""): Promise<void> => this.action(sourceActionKey(roomId, target), async () => {
    if (source === "camera" ? !navigator.mediaDevices?.getUserMedia : !navigator.mediaDevices?.getDisplayMedia) throw new Error("capture_unavailable");
    const stage = this.stage(roomId);
    const selected = stage.selectScreen(target, this.screenDefaults(), source);
    const { share, selection, current } = selected;
    try {
      const candidate = await stage.acquireBrowser(selected, source, deviceId);
      if (!current()) throw new DOMException("Capture cancelled", "AbortError");
      const { video, metadata, codec, available } = candidate;
      if (!available()) throw new Error("capture_unavailable");
      const previous = share.browser;
      stage.beginScreenCommit(selection);
      const app = this.app;
      if (previous || app?.hasCapture(share.id)) {
        const sessionId = this.view.sessionId;
        if (!sessionId) throw new Error("disconnected");
        const reportSource = (source = metadata) => this.request({ type: "publish", publication: {
          id: share.id, roomId, kind: "screen", videoSettings: screenVideoSettings(share.profile), source,
        } }, undefined, roomId, { signal: selection.controller.signal });
        if (previous) await this.request({ type: "transfer_source", publicationId: share.id, toSessionId: sessionId }, undefined, roomId, { signal: selection.controller.signal });
        else {
          try { await app!.transferSource(share.id, sessionId); }
          catch (error) {
            // Core may have transferred ownership before the App reply was lost.
            await this.request({ type: "unpublish", publicationId: share.id }, undefined, roomId).catch(() => {});
            throw error;
          }
        }
        if (!current()) {
          this.send({ type: "unpublish", publicationId: share.id });
          throw new DOMException("Capture cancelled", "AbortError");
        }
        if (previous ? !available() : video.readyState !== "live") {
          if (!previous) {
            // The Native transfer already made this Browser the publication owner.
            this.send({ type: "unpublish", publicationId: share.id });
            await this.stopScreen(share.id);
          }
          throw new Error("capture_unavailable");
        }
        if (previous) {
          // The same endpoint keeps its proven paths and old input until the room accepts the new source.
          await reportSource();
          if (!current()) {
            this.send({ type: "unpublish", publicationId: share.id });
            throw new DOMException("Capture cancelled", "AbortError");
          }
          if (!available()) {
            await reportSource(captureSource(previous.stream.getVideoTracks()[0], previous.camera));
            if (!current()) throw new DOMException("Capture cancelled", "AbortError");
            throw new Error("capture_unavailable");
          }
        }
        stage.installBrowserReplacement(share, source, candidate, previous,
          this.view.state?.publications.find(publication => publication.id === share.id)?.paused ?? false);
        const reporting = !previous ? reportSource() : undefined;
        const stopping = !previous ? app!.stopCapture(share.id) : undefined;
        if (!previous) {
          const remoteControls = new Map(this.view.remoteControls);
          remoteControls.delete(share.id);
          this.patch({ remoteControls });
          this.retireWatch(share.id);
          this.refreshActivity();
        }
        const effects = await Promise.allSettled([reporting, stopping]);
        for (const effect of effects) if (effect.status === "rejected") throw effect.reason;
      } else {
        candidate.take();
        await this.publish("screen", roomId, candidate.stream, { audio: candidate.audio, profile: share.profile, codec, camera: source === "camera", source: metadata, publicationId: share.id, signal: selection.controller.signal });
        share.codec = codec;
        share.codecMode = candidate.codecMode;
      }
      stage.applyScreenSelection(share, selection);
      await this.finishScreenSelection(roomId, share.id, selection);
      if (app?.externalInput(share.id)) {
        const stopping = app.stopCapture(share.id);
        this.retireWatch(share.id);
        this.refreshActivity();
        await stopping;
      }
    } catch (error) {
      stage.failSelection(selection, error);
      throw error;
    } finally {
      stage.finishSelection(selection);
      if (!stage.screens.has(share.id)) this.refreshActivity();
    }
  }, false);
  private retireWatchPlayer(id: string, reason?: string): void { this.watchStage(id)?.retireWatch(id, reason); }
  private readonly lastWatchViewing = new WeakMap<WatchPlayer, ParticipantViewing | null>();
  private reportWatchViewing(id: string, player: WatchPlayer): void {
    if (player.owner || !player.mode || player.signal.aborted || !this.lastWatchViewing.has(player)
      || this.watchPlayer(id) !== player || this.view.connection !== "connected"
      || this.stages.get(player.roomId)?.hasJoiningCandidate(id)) return;
    const state = playerViewing(player);
    if (state === this.lastWatchViewing.get(player)) return;
    this.write({ type: "report_watch_viewing", roomId: player.roomId, id, mode: player.mode, state });
    this.lastWatchViewing.set(player, state);
  }
  private async joinWatchAndSyncClock(id: string, player: WatchPlayer, mode: WatchMode, clockIntent: WatchClockIntent = "join"): Promise<void> {
    player.mode = mode;
    this.following.unleave(id);
    const start = performance.now();
    await this.request({ type: "join_watch", roomId: player.roomId, id, mode }, event => {
      if (!player.signal.aborted && event.type === "watch_ready") player.calibrate(event.serverTime, start, performance.now(), clockIntent);
    }, player.roomId, { signal: player.signal });
    player.signal.throwIfAborted();
    this.lastWatchViewing.set(player, null);
    this.reportWatchViewing(id, player);
  }
  resumeWatches = async (clockIntent: WatchClockIntent = "join"): Promise<void> => {
    if (this.view.connection !== "connected") return;
    await Promise.all([...this.watchPlayers()].map(async ([id, player]) => {
      // Once the candidate requests its mode, it owns the subscription until commit or cancellation.
      if (player.mode === null || player.signal.aborted || this.stages.get(player.roomId)?.watchReadmission(player)
        || this.stages.get(player.roomId)?.hasJoiningCandidate(id)
        || this.following.waitingFor(id)?.browser && this.pendingActions.has(`watch-video:${id}`)) return;
      try {
        await this.joinWatchAndSyncClock(id, player, player.mode, clockIntent);
        if (player.owner && this.watchPlayer(id) === player) await this.reconcileWatchBytes(id, player);
        if (player.owner && this.watchPlayer(id) === player) await player.publish(true);
      }
      catch { /* Session recovery owns disconnection and authority retirement. */ }
    }));
  };
  private makeWatchPlayer(id: string, roomId: string, owner: boolean, media: WatchMedia,
    sourceKind: WatchSource["kind"], mode: WatchMode): WatchPlayer {
    const player = new WatchPlayer(roomId, owner, media, () => { this.patch({}); this.reportWatchViewing(id, player); void this.followWatchFailure(id, player); }, () => {
      const current = owner ? this.stages.get(roomId)?.watchId(player) : id;
      if (current && this.watchPlayer(current) === player)
        void (owner ? this.stopWatchResource(current, "media-closed") : this.leaveWatchResource(current)).catch(() => {});
      else if (this.pendingWatchPlayer(id) === player) this.cancelWatchPage(id);
    }, { activityId: id, sourceKind, route: media instanceof AppPageMedia ? "original-page"
      : media instanceof PageSuppliedMedia ? "app-resource" : mode });
    return player;
  }
  watchPreview = (roomId: string, target: SourceTarget): WatchMedia | undefined => this.stages.get(roomId)?.watchPreview(target)?.media;
  prepareWatchEmbed = (roomId: string, target: SourceTarget, rawURL: string): Promise<void> => this.action(sourceActionKey(roomId, target), async () => {
    if (!canMoveWatchEmbed()) throw new Error("watch_media_unsupported");
    const embed = watchEmbed(rawURL);
    if (!embed) throw new Error("invalid_watch_url");
    const selection = this.stage(roomId).selectSource(target);
    const media = embed.provider === "youtube"
      ? new YouTubeMedia(embed.id, youtubeStartSeconds(rawURL)) : new PeerTubeMedia(embed.id);
    selection.prepared = {
      media,
      get source(): WatchSource { return { kind: "website", url: media.sourceURL }; },
    };
    this.patch({});
  }, false);
  startWatch = (roomId: string, target: SourceTarget, rawURL: string): Promise<"started" | "choosing"> => this.action(sourceActionKey(roomId, target), async () => {
    const source = watchMediaSource(rawURL);
    const selection = this.stage(roomId).selectSource(target);
    this.patch({});
    const format = directWatchFormat(new URL(source.url));
    let media: HTMLVideoMedia;
    try { media = new HTMLVideoMedia(source.url, format, undefined, true); }
    catch (error) { this.stage(roomId).failSelection(selection, error); this.finishSourceSelection(roomId, selection); throw error; }
    if (format === undefined || format === "file") {
      selection.prepared = { source, media };
      try {
        if (await media.resolveDirectPreview(selection.controller.signal)) {
          this.patch({});
          return "choosing";
        }
      } catch (error) {
        this.stage(roomId).failSelection(selection, error);
        this.finishSourceSelection(roomId, selection);
        throw error;
      }
      delete selection.prepared;
    }
    await this.commitWatch(roomId, source, media, selection);
    return "started";
  }, false);
  /** One address and one button: an embeddable page, a media address, or a webpage the linked App opens. */
  watchTogether = (roomId: string, target: SourceTarget, rawURL: string): Promise<"started" | "choosing"> => {
    const url = rawURL.trim();
    if (canMoveWatchEmbed() && watchEmbed(url))
      return this.prepareWatchEmbed(roomId, target, url).then(() => "choosing" as const);
    const address = absoluteURL(url);
    const page = address && directWatchFormat(address) === undefined && this.view.appConnected && this.view.pagePlayer;
    return page ? this.prepareWatchPage(roomId, target, url).then(() => "choosing" as const)
      : this.startWatch(roomId, target, url);
  };
  prepareWatchPage = (roomId: string, target: SourceTarget | string, rawURL: string): Promise<void> => {
    if (typeof target === "string") return this.prepareWatchingPage(target);
    return this.action(sourceActionKey(roomId, target), async () => {
      const url = watchMediaSource(rawURL).url;
      const stage = this.stage(roomId);

      const selection = stage.selectSource(target);
      this.patch({});
      try {
        const app = await this.connectApp(selection.controller.signal);
        selection.controller.signal.throwIfAborted();
        await stage.openPage(selection, app, url);
        this.patch({});
      } catch (error) { stage.failSelection(selection, error); stage.finishSelection(selection); throw error; }
    }, false);
  };
  chooseCurrentWatchPage = async (roomId: string, id: string): Promise<void> => {
    const page = this.stages.get(roomId)?.watch(id)?.media.page;
    if (page instanceof AppPage) return this.borrowWatchPage(roomId, id, page);
    const source = this.view.state?.watchActivities.find(activity => activity.roomId === roomId && activity.id === id)?.source;
    if (source?.kind !== "website" || !source.url) throw new Error("watch_page_unavailable");
    await this.prepareWatchPage(roomId, { kind: "watch", id }, source.url);
  };
  private borrowWatchPage(roomId: string, id: string, page: AppPage): void {
    this.stage(roomId).selectSource({ kind: "watch", id }, page);
    this.patch({});
  }
  watchPage = (roomId: string, target: SourceTarget | string): ReturnType<ChannelActions["watchPage"]> => {
    if (typeof target === "string") {
      const activityId = target;
      const media = this.pendingWatchPlayer(activityId)?.media, page = media?.page;
      return page instanceof AppPage ? { pageId: page.id, url: page.url, candidates: page.candidates, activityId } : undefined;
    }
    const selection = this.stages.get(roomId)?.sourceSelection(target), page = selection?.page;
    const source = this.stages.get(roomId)?.watchPreview(target)?.source;
    return page ? { pageId: page.id, url: page.url, candidates: page.candidates, watchSources: selection?.watchSources,
      sharesVideoLink: source?.kind === "website" && !!source.mediaUrl } : undefined;
  };
  selectWatchPage = async (roomId: string, target: SourceTarget | string, candidateId: string, mode?: "choose-source" | "original-page"): Promise<boolean> => {
    if (typeof target === "string") { await this.selectWatchingPage(target, candidateId); return true; }
    return this.action(sourceActionKey(roomId, target), () => this.selectPageCandidate(roomId, target, candidateId, mode), false);
  };
  private async selectPageCandidate(roomId: string, target: SourceTarget, candidateId: string, mode?: "choose-source" | "original-page", deferIndexed = false): Promise<boolean> {
    const selection = this.stages.get(roomId)?.sourceSelection(target), page = selection?.page;
    const candidate = page?.candidates.find(value => value.id === candidateId);
    if (!selection || !page || !candidate) throw new Error("watch_page_unavailable");
    if (selection.prepared) await releasePreparedWatch(selection);
    selection.controller.signal.throwIfAborted();
    selection.discovery?.unsubscribe();
    if (mode === "original-page") {
      await this.commitOriginalPageWatch(roomId, page, selection, candidateId);
      return true;
    }
    delete selection.discovery;
    delete selection.watchSources;
    if (selection.borrowed) {
      if (selection.pendingCandidateId && selection.pendingCandidateId !== candidateId) await page.stopMedia(selection.pendingCandidateId);
      selection.pendingCandidateId = candidateId;
    } else await page.select(candidateId, false);
    selection.controller.signal.throwIfAborted();
    const selected = page.candidates.find(value => value.id === candidateId);
    if (!selected) throw new Error("watch_page_unavailable");
    // Both opaque players and a failed direct URL retain explicit page-source choices.
    const discover = async () => {
      await waitForWatchMedia({ read: () => page.read(selection.pendingCandidateId), listen: listener => page.listen(listener, selection.pendingCandidateId) }, selection.controller.signal);
      selection.controller.signal.throwIfAborted();
      const watchSources: NonNullable<SourceSelection["watchSources"]> = selection.watchSources = { candidateId, choices: [], indexed: [], mpd: [] };
      this.patch({});
      const discovery = selection.discovery = observeWatchSources(page, selection.controller.signal, sources => {
        Object.assign(watchSources, sources);
        if (!sources.error) delete watchSources.error;
        this.patch({});
      }, selection.pendingCandidateId, { deferIndexed });
      await discovery.ready;
    };
    if (!selected.url || mode === "choose-source") { await discover(); return false; }
    try {
      await this.preparePortableWatch(page, selection, selected.url);
      return false;
    } catch (error) {
      if (error instanceof BrowserUpdateRequired || !this.stages.get(roomId)?.current(selection) || selection.controller.signal.aborted) throw error;
      await discover();
      throw error;
    }
  }
  /** Preview the selected element's source, or leave its frame resources available for a choice. */
  startPageWatch = (roomId: string, target: SourceTarget, candidateId: string): Promise<void> => this.action(sourceActionKey(roomId, target), async () => {
    const selection = this.stages.get(roomId)?.sourceSelection(target);
    await this.selectPageCandidate(roomId, target, candidateId, "choose-source", true);
    selection?.controller.signal.throwIfAborted();
    const sources = selection?.watchSources;
    if (!selection?.page || !sources) throw new Error("watch_page_unavailable");
    let failure: unknown = new Error("watch_source_unavailable");
    const offers = watchOffers(sources);
    if (!offers.length) return;
    for (const offer of offers) {
      try { return await this.commitWatchOffer(roomId, target, offer); }
      catch (error) {
        // A room refusal leaves the picker available for an explicit retry.
        if (error instanceof ChannelCommandRejected) {
          if (this.stages.get(roomId)?.current(selection) && !selection.controller.signal.aborted) {
            void selection.discovery?.ensureIndexed().catch(() => {});
          }
          throw error;
        }
        if (error instanceof BrowserUpdateRequired
          || !this.stages.get(roomId)?.current(selection) || selection.controller.signal.aborted) throw error;
        failure = error;
      }
    }
    if (this.stages.get(roomId)?.current(selection) && !selection.controller.signal.aborted) {
      await selection.discovery?.ensureIndexed().catch(() => {});
    }
    throw failure;
  }, false);
  /** Commits one thing the selected webpage can offer. A rejection before the room is asked leaves the selection for another offer. */
  private async commitWatchOffer(roomId: string, target: SourceTarget, offer: WatchOffer): Promise<void> {
    const selection = this.stages.get(roomId)?.sourceSelection(target), page = selection?.page, sources = selection?.watchSources;
    if (!selection || !page || !sources || !page.candidates.some(value => value.id === sources.candidateId)) throw new Error("watch_page_unavailable");
    const signal = selection.controller.signal, candidateId = selection.pendingCandidateId;
    signal.throwIfAborted();
    if (selection.prepared) await releasePreparedWatch(selection);
    signal.throwIfAborted();
    switch (offer.kind) {
      case "website": return this.commitOriginalPageWatch(roomId, page, selection, sources.candidateId);
      case "current":
        if (sources.currentURL !== offer.url) throw new Error("watch_source_unavailable");
        return this.preparePortableWatch(page, selection, offer.url);
      case "direct":
      case "forward": {
        const choice = sources.choices.find(value => value.id === offer.id);
        if (!choice) throw new Error("watch_page_unavailable");
        if (offer.kind === "direct") return this.preparePortableWatch(page, selection, choice.displayURL, choice.format);
        const source = await page.prepareMedia(offer.id, signal, candidateId);
        return this.preparePageSuppliedWatch(page, selection, source, source.format === choice.format ? directForwardMediaURL(choice) : undefined);
      }
      case "indexed": {
        const video = sources.indexed.find(value => value.candidate.id === offer.videoId)?.inspection;
        const audio = offer.audioId ? sources.indexed.find(value => value.candidate.id === offer.audioId)?.inspection : undefined;
        if (!video || offer.audioId && !audio) throw new Error("watch_indexed_unsupported");
        return this.preparePageSuppliedWatch(page, selection, await page.prepareMedia(indexedMediaSelection(video, audio), signal, candidateId));
      }
      case "mpd": {
        const catalog = await page.inspectMpd(offer.choiceId, signal, candidateId);
        signal.throwIfAborted();
        // The sharer's own picture plays first, so a track this browser cannot play is never the default.
        const tracks = defaultMpdTracks(catalog, supportsWatchTrack);
        if (!tracks) throw new Error("watch_media_unsupported");
        return this.preparePageSuppliedWatch(page, selection, await page.prepareMedia({ ...tracks, automatic: true }, signal, candidateId));
      }
    }
  }
  /** Commits the source a person chose among what the selected webpage offers. */
  selectWatchSource = (roomId: string, target: SourceTarget, offer: WatchOffer): Promise<void> => this.action(sourceActionKey(roomId, target),
    () => this.commitWatchOffer(roomId, target, offer), false);
  private async commitOriginalPageWatch(roomId: string, page: AppPage, selection: SourceSelection, candidateId: string): Promise<void> {
    const confirmPage = () => page.select(candidateId, true);
    if (!selection.borrowed) {
      await confirmPage();
      selection.controller.signal.throwIfAborted();
    }
    const url = page.candidatePageURL(candidateId);
    if (!url) throw new Error("watch_page_unavailable");
    const media = new AppPageMedia(page, candidateId, page.hold());
    await this.commitWatch(roomId, { kind: "website", url }, media, selection, undefined, selection.borrowed ? confirmPage : undefined);
  }
  private watchPageSource(page: AppPage, candidateId?: string, mediaUrl?: string): WatchSource {
    const url = page.candidatePageURL(candidateId);
    return { kind: "website", ...(url && { url }), ...(mediaUrl && { mediaUrl }) };
  }
  private async preparePortableWatch(page: AppPage, selection: SourceSelection, url: string, format?: WatchFormat): Promise<void> {
    const source = this.watchPageSource(page, selection.pendingCandidateId, url);
    const media = await preparePortableWatchMedia(page, url, selection.controller.signal, format, selection.pendingCandidateId);
    selection.prepared = { source, media };
  }
  inspectWatchMpdSource = (roomId: string, target: SourceTarget | string, choiceId: string, signal: AbortSignal): Promise<NativePageMpdCatalog> => this.action(typeof target === "string" ? `watch-source:${target}` : sourceActionKey(roomId, target), async () => {
    const activityId = typeof target === "string" ? target : undefined;
    const selection = typeof target === "string" ? undefined : this.stages.get(roomId)?.sourceSelection(target);
    const player = activityId ? this.watchPlayer(activityId) : undefined;
    const page = player?.owner ? player.media.page : selection?.page;
    const owner = player?.signal ?? selection?.controller.signal;
    const sources = selection?.watchSources;
    if (!owner || !(page instanceof AppPage) || !activityId && !sources?.mpd.some(value => value.candidate.id === choiceId)) throw new Error("watch_page_unavailable");
    const lifetime = anySignal([signal, owner]);
    const catalog = await page.inspectMpd(choiceId, lifetime, selection?.pendingCandidateId);
    lifetime.throwIfAborted();
    if (sources) {
      const choice = sources.mpd.find(value => value.candidate.id === choiceId);
      if (!choice) throw new Error("watch_page_unavailable");
      for (const value of sources.mpd) { delete value.catalog; delete value.error; }
      choice.catalog = catalog; this.patch({});
    }
    return catalog;
  }, false);
  selectWatchMpdSource = (roomId: string, target: SourceTarget, selected: NativePageMpdSelection): Promise<void> => this.action(sourceActionKey(roomId, target), async () => {
    const selection = this.stages.get(roomId)?.sourceSelection(target), page = selection?.page;
    if (!selection || !page || !selection.watchSources?.mpd.some(choice => choice.catalog?.sourceId === selected.sourceId)) throw new Error("watch_page_unavailable");
    if (selection.prepared) await releasePreparedWatch(selection);
    selection.controller.signal.throwIfAborted();
    const byteSource = await page.prepareMedia(selected, selection.controller.signal, selection.pendingCandidateId);
    await this.preparePageSuppliedWatch(page, selection, byteSource);
  }, false);
  private async preparePageSuppliedWatch(page: AppPage, selection: SourceSelection, byteSource: WatchByteSource, mediaUrl?: string): Promise<void> {
    const candidateId = selection.pendingCandidateId;
    const source = this.watchPageSource(page, candidateId, mediaUrl);
    const media = await preparePageSuppliedWatchMedia(page, byteSource, selection.controller.signal, candidateId).catch(async error => {
      if (!(error instanceof BrowserUpdateRequired)) await selection.discovery?.refresh().catch(() => {});
      throw error;
    });
    selection.prepared = { source, media };
  }

  discardWatchPreview = (roomId: string, target: SourceTarget, preview: WatchMedia): Promise<void> => this.action(sourceActionKey(roomId, target), async () => {
    const selection = this.stages.get(roomId)?.sourceSelection(target);
    if (!selection || selection.prepared?.media !== preview) throw new Error("watch_source_unavailable");
    await releasePreparedWatch(selection);
    if (this.stages.get(roomId)?.current(selection) && !selection.controller.signal.aborted) {
      void selection.discovery?.ensureIndexed().catch(() => {});
    }
  }, false);

  confirmWatchPreview = (roomId: string, target: SourceTarget, preview: WatchMedia): Promise<void> => this.action(sourceActionKey(roomId, target), async () => {
    const selection = this.stages.get(roomId)?.sourceSelection(target), prepared = selection?.prepared;
    if (!selection || !prepared || prepared.media !== preview) throw new Error("watch_source_unavailable");
    if (preview instanceof HTMLVideoMedia && preview.needsFinitePreview && !preview.hasSeekableTimeline())
      throw new Error("watch_source_inspection_unavailable");
    await preview.ready(selection.controller.signal);
    await preview.patch({ paused: true });
    selection.controller.signal.throwIfAborted();
    await this.publishPreparedWatch(roomId, selection, prepared.source, preview);
  }, false);

  private async publishPreparedWatch(roomId: string, selection: SourceSelection, source: WatchSource, media: WatchMedia): Promise<void> {
    const candidateId = selection.pendingCandidateId, page = selection.page!, byteSource = media.retainedByteSource;
    const confirmPage = candidateId && byteSource ? async () => {
      await page.select(candidateId, false, byteSource.resourceId);
      delete selection.pendingCandidateId;
      await page.patch({ paused: true }, candidateId);
    } : undefined;
    await this.commitWatch(roomId, source, media, selection, byteSource, confirmPage);
  }
  focusWatch = async (id: string): Promise<void> => {
    const player = this.watchPlayer(id), page = player?.media.page;
    if (player?.presentation.kind === "external" && page instanceof AppPage) await page.showInWindow();
    else await page?.focus();
  };
  focusWatchPage = async (roomId: string, target: SourceTarget | string): Promise<void> => {
    if (typeof target === "string") await (this.pendingWatchPlayer(target)?.media.page ?? this.watchPlayer(target)?.media.page)?.focus();
    else await this.stages.get(roomId)?.sourceSelection(target)?.page?.focus();
  };
  watchMediaChoices = (id: string, signal: AbortSignal, onChange?: (sources: WatchMediaSources) => void): Promise<WatchMediaSources> => this.action(`watch-source:${id}`, async () => {
    const player = this.watchPlayer(id), media = player?.media;
    if (!player?.owner || !(media?.page instanceof AppPage) || media.retainedByteSource) throw new Error("watch_page_unavailable");
    return observeWatchSources(media.page, anySignal([signal, player.signal]), sources => onChange?.(sources)).ready;
  }, false);
  private watchProviderOnline(sessionId: string): boolean {
    return this.roomSnapshot?.sessions.some(endpoint =>
      endpoint.id === sessionId && endpoint.online && endpoint.userId === this.view.self?.id) === true;
  }

  private sameWatchResource<T extends Pick<WatchByteSource, "resourceId" | "format">>(selected: WatchByteSource, actual: T | null): actual is T {
    return selected.resourceId === actual?.resourceId && selected.format === actual.format;
  }

  private async reconcileWatchBytes(id: string, player: WatchPlayer): Promise<void> {
    const { media } = player;
    const page = media.page, socket = this.socket;
    if (!(page instanceof AppPage)) return;
    const activity = () => this.roomSnapshot?.watchActivities.find(value => value.id === id && value.sessionId === this.view.sessionId);
    const key = `watch-source:${id}`;
    const current = () => this.socket === socket && this.watchPlayer(id) === player && !player.signal.aborted &&
      !!activity();
    while (current()) {
      while (current() && this.pendingActions.has(key))
        await this.waitForState(() => !current() || !this.pendingActions.has(key), player.signal);
      if (!current()) return;
      const declared = activity()?.byteSource;
      const desired = player.forwarding.desired;
      const selected = desired ?? media.retainedByteSource;
      if (!selected && !declared) return;
      const sources = media instanceof PageSuppliedMedia || page.selectedCandidateId
        ? await page.mediaSources(undefined, player.signal) : null;
      const actual = sources?.byteSource ?? null;
      const grant = activity()?.byteSource;
      if (!current() || player.forwarding.desired !== desired ||
        (declared ? !sameWatchByteSource(declared, grant) : grant)) return;
      if (this.pendingActions.has(key)) continue;
      const matching = selected && this.sameWatchResource(selected, actual) ? actual : null;
      const provider = matching && this.watchProviderOnline(matching.sessionId) ? matching : null;
      if (provider && media instanceof PageSuppliedMedia) media.updateProvider(provider);
      const retired = desired && !(media instanceof PageSuppliedMedia) && !this.sameWatchResource(desired, sources?.reader ?? null);
      if (retired) delete player.forwarding.desired;
      const next = desired && !retired ? provider : null;
      if (!retired && (next ? sameWatchByteSource(next, declared) : !declared)) return;
      await this.action(key, async () => {
        try {
          if (declared || next) await this.request({ type: "set_watch_byte_source", roomId: player.roomId, id, byteSource: next },
            undefined, player.roomId, { signal: player.signal });
        } finally {
          if (retired && actual && this.watchPlayer(id) === player) await page.stopMedia();
        }
      }, false);
      return;
    }
  }
  setWatchByteSource = (id: string, selection: AppPageMediaSelection | null, signal = new AbortController().signal): Promise<void> => this.action(`watch-source:${id}`, async () => {
    const player = this.watchPlayer(id), media = player?.media;
    if (!player?.owner || !(media?.page instanceof AppPage)) throw new Error("watch_page_unavailable");
    const page = media.page;
    if (selection === null) {
      delete player.forwarding.desired;
      try {
        if (!this.stages.get(player.roomId)?.watchReadmission(player) ||
          this.roomSnapshot?.watchActivities.some(activity => activity.id === id && activity.sessionId === this.view.sessionId))
          await this.request({ type: "set_watch_byte_source", roomId: player.roomId, id, byteSource: null }, undefined, player.roomId);
      } finally {
        // Remote forwarding can stop while the main player still uses the local reader.
        if (!(media instanceof PageSuppliedMedia) && this.watchPlayer(id) === player) await page.stopMedia();
      }
      return;
    }
    if (media instanceof PageSuppliedMedia) {
      signal.throwIfAborted();
      if (selection !== media.retainedByteSource.resourceId) throw new Error("watch_page_unavailable");
      const actual = (await page.mediaSources(undefined, anySignal([signal, player.signal]))).byteSource;
      if (this.watchPlayer(id) !== player) throw new DOMException("Cancelled", "AbortError");
      signal.throwIfAborted();
      if (!this.sameWatchResource(media.retainedByteSource, actual) || !this.watchProviderOnline(actual.sessionId))
        throw new Error("watch_provider_unavailable");
      await this.request({ type: "set_watch_byte_source", roomId: player.roomId, id, byteSource: actual }, undefined, player.roomId);
      const current = this.watchPlayer(id);
      if (current?.forwarding === player.forwarding && current.media instanceof PageSuppliedMedia) {
        current.media.updateProvider(actual);
        current.forwarding.desired = actual;
      }
      return;
    }
    if (player.forwarding.desired || this.view.state?.watchActivities.find(activity => activity.id === id)?.byteSource)
      throw new Error("watch_source_already_active");
    let submitted = false;
    try {
      const byteSource = await page.prepareMedia(selection, signal);
      signal.throwIfAborted();
      if (this.watchPlayer(id) !== player) throw new DOMException("Cancelled", "AbortError");
      submitted = true;
      await this.request({ type: "set_watch_byte_source", roomId: player.roomId, id, byteSource }, undefined, player.roomId);
      if (this.watchPlayer(id) === player) player.forwarding.desired = byteSource;
    } catch (error) {
      if (error instanceof BrowserUpdateRequired || this.watchPlayer(id) !== player) throw error;
      await page.stopMedia().catch(() => {});
      if (!submitted) throw error;
      try { await this.request({ type: "set_watch_byte_source", roomId: player.roomId, id, byteSource: null }, undefined, player.roomId); }
      catch { /* The next welcome reconciles the actual reader with room authority. */ }
      throw error;
    }
  }, false);
  private retirePendingWatchPlayer(id: string): WatchPlayer | undefined { return this.watchStage(id)?.retireCandidate(id); }
  cancelWatchPage = (id: string): void => {
    if (this.watchPlayer(id) === this.pendingWatchPlayer(id)) return;
    const candidate = this.retirePendingWatchPlayer(id);
    if (!candidate?.mode || this.view.connection !== "connected") return;
    const current = this.watchPlayer(id);
    const mode = current?.mode ?? null;
    void this.request({ type: "join_watch", roomId: candidate.roomId, id, mode }).then(() => {
      if (current && this.watchPlayer(id) === current) {
        this.lastWatchViewing.set(current, null);
        this.reportWatchViewing(id, current);
      }
    }).catch(() => {});
  };
  watchEmbedPreparation = (id: string): WatchMedia | undefined => {
    const candidate = this.pendingWatchPlayer(id);
    return candidate?.presentation.kind === "embed" ? candidate.media : undefined;
  };
  private prepareWatchingPage(id: string): Promise<void> {
    return this.action(`watch-video:${id}`, async () => {
      const activity = this.view.state?.watchActivities.find(value => value.id === id);
      if (!activity || activity.source.kind !== "website" || activity.sessionId === this.view.sessionId) throw new Error("watch_unavailable");
      if (activity.playback.timeline === "program") throw new Error("watch_live_timeline_unsupported");
      const url = originalWatchURL(activity.source);
      if (!url) throw new Error("watch_page_unavailable");

      const media = new AppPageMedia(async signal => {
        const app = await this.connectApp(signal);
        signal.throwIfAborted();
        return app.preparePage(url, () => this.patch({}), signal);
      });
      this.cancelWatchPage(id);
      const player = this.makeWatchPlayer(id, activity.roomId, false, media, activity.source.kind, "direct");
      this.stage(player.roomId).prepareWatch(id, player);
      this.patch({});
      try {
        await media.opening;
        if (this.pendingWatchPlayer(id) !== player) throw new DOMException("Cancelled", "AbortError");
        this.patch({});
      } catch (error) { if (this.pendingWatchPlayer(id) === player) this.cancelWatchPage(id); throw error; }
    }, false);
  }
  private selectWatchingPage(id: string, candidateId: string): Promise<void> {
    return this.action(`watch-video:${id}`, async () => {
      const player = this.pendingWatchPlayer(id), media = player?.media;
      const page = media?.page;
      if (!player || !(media instanceof AppPageMedia) || !(page instanceof AppPage) || !page.candidates.some(value => value.id === candidateId)) throw new Error("watch_page_unavailable");
      try {
        await page.select(candidateId, true);
        player.signal.throwIfAborted();
        media.bindCandidate(candidateId);
        await player.ready();
        await this.joinWatchAndSyncClock(id, player, "direct");
        await player.inheritListening(this.watchPlayer(id));
        const activity = this.view.state?.watchActivities.find(activity => activity.id === id);
        if (!activity || this.pendingWatchPlayer(id) !== player) throw new DOMException("Cancelled", "AbortError");
        this.following.preferRoute(id, "direct", player.roomId);
        const waiting = this.following.waitingFor(id);
        if (waiting) this.following.stopWaiting(id, waiting);
        this.stage(player.roomId).confirmWatch(id, player);
        this.reportWatchViewing(id, player);
        player.update(activity.playback);
        const state = this.view.state;
        this.patch(state && this.roomSnapshot
          ? { state: { ...state, ...this.projectWatches(this.roomSnapshot) } } : {});
        this.browseRooms();
      } catch (error) {
        if (this.pendingWatchPlayer(id) === player) this.cancelWatchPage(id);
        throw error;
      }
    }, false);
  }
  private async commitWatch(roomId: string, source: WatchSource, media: WatchMedia, selection: SourceSelection, byteSource?: WatchByteSource, confirmPage?: () => Promise<void>): Promise<void> {
    const stage = this.stages.get(roomId);
    if (!stage) {
      media.close();
      throw new DOMException("Cancelled", "AbortError");
    }
    const current = () => stage.current(selection);
    const id = selection.target.kind === "add" ? selection.target.id : crypto.randomUUID();
    const player = this.makeWatchPlayer(id, roomId, true, media, source.kind, "direct");
    const candidate = stage.adoptHostWatch(selection, id, player);
    let canRetry = true;
    let committed = false;
    let startSocket: WebSocket | null = null;
    try {
      await player.ready(selection.controller.signal);
      const initial = await media.read();
      if (media instanceof HTMLVideoMedia && media.needsFinitePreview && !media.hasSeekableTimeline(initial.position))
        throw new Error("watch_source_inspection_unavailable");
      stage.installHostWatch(candidate);
      this.patch({});
      const start = performance.now();
      const replaceId = selection.target.kind === "watch" ? selection.target.id : undefined;
      canRetry = false;
      await this.request({ type: "start_watch", roomId, id, source, ...(replaceId ? { replaceId } : {}), ...(byteSource ? { byteSource } : {}),
        playback: { timeline: initial.live ? "program" : "media", position: initial.position, paused: true, rate: initial.rate, anchorTime: 0 } }, event => {
        if (event.type === "watch_ready") player.calibrate(event.serverTime, start);
      }, roomId, { signal: selection.controller.signal, begin: () => { startSocket = this.socket; } }).catch(error => {
        canRetry = error instanceof ChannelCommandRejected;
        if (canRetry) startSocket = null;
        throw error;
      });
      if (!current() || this.watchPlayer(id) !== player) throw new DOMException("Cancelled", "AbortError");
      if (replaceId) {
        this.retireWatchPlayer(replaceId, "watch-replacement");
        const armed = this.stages.get(roomId)?.screenFor(selection.target);
        if (armed?.armedTarget) {
          delete armed.armedTarget;
          await this.app?.cancelExternalInput(armed.id);
          this.forgetInactiveScreen(armed.id);
        }
      }
      const screen = selection.target.kind === "screen" ? this.stages.get(roomId)?.screens.get(selection.target.id) : undefined;
      if (screen && (screen.browser || this.app?.screens.has(screen.id))) {
        await this.retireOwnedScreen(screen.id, id);
      }
      let sourceUnavailable = false;
      try {
        await confirmPage?.();
      } catch (error) {
        if (!current() || this.watchPlayer(id) !== player || player.signal.aborted)
          throw new DOMException("Cancelled", "AbortError");
        const code = error instanceof Error ? error.message : "";
        if (!replaceId || !selection.borrowed || !(media instanceof AppPageMedia) || this.socket !== startSocket
          || (code !== "page_candidate_unavailable" && code !== "watch_source_unavailable" && player.error !== "watch_source_unavailable")) throw error;
        // The Room already committed this paused activity. Keep the page for another selection.
        player.sourceUnavailable({ ...initial, paused: true });
        sourceUnavailable = true;
      }
      stage.confirmHostWatch(candidate);
      committed = true;
      player.forwarding.desired = byteSource;
      if (media instanceof PageSuppliedMedia) void media.page.hide().catch(() => {});
      this.activateWatchOwner(id, player);
      this.patch({});
      if (sourceUnavailable) {
        this.browseRooms();
        throw new Error("watch_source_unavailable");
      }
      if (media.presentation?.kind === "video") await player.play();
      else await player.publish(true);
      this.browseRooms();
      try {
        await media.waitForPresentation?.(selection.controller.signal);
        // Confirming a preview paused it. A file was started above; an embed is started here, once shown.
        if (media.presentation?.kind === "embed" && this.watchPlayer(id) === player) player.start();
      }
      catch {
        if (this.watchPlayer(id) === player) {
          player.error = "watch_media_failed";
          this.patch({});
        }
      }
    } catch (error) {
      stage.failSelection(selection, error);
      if (startSocket && !committed && !canRetry && selection.target.kind === "add")
        throw new WatchAddInterrupted(selection.target, error);
      throw error;
    } finally {
      if (committed) stage.finishSelection(selection);
      else {
        const release = stage.releaseHostWatch(candidate, canRetry);
        // Once submitted, this selection owns rollback. A replacement socket
        // reconciles orphaned activities when the room projects them.
        if (!player.stopRequested && startSocket && this.socket === startSocket) this.send({ type: "stop_watch", roomId, id });
        await release;
      }
    }
  }
  private async watchRoutesOf(activity: WatchActivity): Promise<WatchMode[]> {
    if (needsPeerWatchProbe(activity.byteSource?.format)) await probeWatchHls();
    return watchRoutes(activity, canReceivePeerWatch, this.watchPlayer(activity.id));
  }
  /** A route that failed gives its place to the next one this endpoint has not taken for the activity. */
  private async followWatchFailure(id: string, player: WatchPlayer): Promise<void> {
    const taken = this.following.current(id)?.routes, key = `watch-video:${id}`;
    const failed = () => !!player.error && player.error !== "watch_update_failed" && player.error !== "watch_live_position_unavailable"
      && this.following.current(id)?.routes === taken && this.watchPlayer(id) === player && !this.pendingActions.has(key);
    if (!taken || player.owner || !failed()) return;
    const activity = this.view.state?.watchActivities.find(value => value.id === id);
    const next = activity && (await this.watchRoutesOf(activity).catch(() => [])).find(route => !taken.has(route));
    if (!next || !failed()) return;
    const from = player.mode;
    const successor = await this.action(key, () => {
      this.following.triedFallback(taken, next);
      return this.joinWatchRoute(id, next, false);
    }).catch(() => {});
    if (successor && this.watchPlayer(id) === successor && successor !== player) { successor.fallbackFrom = from; this.patch({}); }
  }
  joinWatch = (id: string, mode?: WatchMode): Promise<void> => this.openWatchVideo(id, mode, false);
  private openWatchVideo(id: string, mode: WatchMode | undefined, reportError: boolean): Promise<void> {
    const followFailure = () => {
      const player = this.watchPlayer(id);
      if (player) void this.followWatchFailure(id, player);
    };
    return this.action(`watch-video:${id}`, async () => {
      const intent = this.following.current(id), player = this.watchPlayer(id), socket = this.socket;
      const check = () => {
        const current = this.following.current(id);
        if (this.socket !== socket || (current?.state === "left" && current !== intent) || this.watchPlayer(id) !== player)
          throw new DOMException("Cancelled", "AbortError");
      };
      debugEvent("watch", "join-requested", { activityId: id, requestedRoute: mode ?? "auto", manual: mode !== undefined });
      if (mode) {
        if (mode === "peer" && this.following.waitingFor(id)?.browser) {
          const activity = this.view.state?.watchActivities.find(value => value.id === id);
          const routes = activity && await this.watchRoutesOf(activity);
          check();
          if (!routes?.includes(mode)) throw new Error("watch_source_unavailable");
        }
        await this.joinWatchRoute(id, mode, true);
        return;
      }
      const activity = this.view.state?.watchActivities.find(value => value.id === id);
      if (!activity) throw new Error("watch_unavailable");
      // The site's route asks nothing; only without it does what this browser can receive matter.
      // With no route at all, the direct one names what is missing.
      const route = watchRoutes(activity, () => false, this.watchPlayer(id))[0] ?? (await this.watchRoutesOf(activity))[0] ?? "direct";
      check();
      await this.joinWatchRoute(id, route, false, () => this.following.takeRoute(id, activity.roomId, route));
    }, reportError).then(followFailure, error => {
      if (!(error instanceof BrowserUpdateRequired)) followFailure();
      throw error;
    });
  }
  private async joinWatchRoute(id: string, mode: WatchMode, manual: boolean, onAdmitted?: () => void): Promise<WatchPlayer> {
    const current = this.watchPlayer(id);
    if (current?.mode === mode && !current.error && current.presentation.kind !== "external") {
      onAdmitted?.();
      if (manual) {
        await current.ready();
        if (this.watchPlayer(id) === current) this.following.preferRoute(id, mode, current.roomId);
      }
      return current;
    }
    const activity = this.view.state?.watchActivities.find(value => value.id === id);
    if (!activity) throw new Error("watch_unavailable");
    debugEvent("watch", "join-route-attempt", { activityId: id, route: mode, manual });
    if (mode === "peer") {
      const source = activity.byteSource;
      if (!source) throw new Error("watch_source_unavailable");
      let receivedBytes = false;
      return this.joinWatchMedia(id, () => createResourceWatchMedia(source, async (resourceId, offset, length, signal) => {
        const result = await readWatchBytes(this.delivery, { roomId: activity.roomId, activityId: id, resourceId }, offset, length, signal);
        if (!receivedBytes && result.bytes.length) {
          receivedBytes = true;
          debugEvent("watch", "first-peer-bytes", { activityId: id });
        }
        return result;
      }, { deadline: "reader", timeline: activity.playback.timeline }), mode, manual, onAdmitted);
    }
    const url = activity.source.kind === "media" ? activity.source.url : activity.source.mediaUrl;
    if (url) {
      return this.joinWatchMedia(id, () => new HTMLVideoMedia(url, activity.source.kind === "media" ? directWatchFormat(new URL(url)) : undefined, activity.playback.timeline),
        mode, manual, onAdmitted);
    }
    const embed = sharedWatchEmbed(activity.source);
    if (!embed) throw new Error(originalWatchURL(activity.source) ? "watch_page_required" : "watch_source_unavailable");
    if (!canWatchInBrowser(activity.source, current)) throw new Error("watch_media_unsupported");
    return this.joinWatchMedia(id, () => embed.provider === "youtube"
      ? new YouTubeMedia(embed.id, undefined, true) : new PeerTubeMedia(embed.id, true), mode, manual, onAdmitted);
  }
  private async joinWatchMedia(id: string, createMedia: () => WatchMedia, mode: WatchMode, manual: boolean, onAdmitted?: () => void): Promise<WatchPlayer> {
    const activity = this.view.state?.watchActivities.find(value => value.id === id);
    if (!activity) throw new Error("watch_unavailable");
    const media = createMedia();
    onAdmitted?.();
    const previous = this.watchPlayer(id);
    const player = this.makeWatchPlayer(id, activity.roomId, false, media, activity.source.kind, mode);
    player.inheritListening(previous);
    if (previous && (previous.presentation.kind === "external" && previous.mode === mode
      || previous.mode !== mode && !previous.error && !previous.signal.aborted)) {
      const embedded = player.presentation.kind === "embed";
      const stage = this.stage(player.roomId);
      stage.prepareWatch(id, player);
      this.patch({});
      try {
        // Peer bytes require a subscription. Prepare a site player before releasing the old peer route.
        if (previous.mode !== mode && mode === "peer") await this.joinWatchAndSyncClock(id, player, mode);
        await player.ready(anySignal([previous.signal, player.signal]));
        if (previous.mode !== mode && mode === "direct") await this.joinWatchAndSyncClock(id, player, mode);
        previous.signal.throwIfAborted();
        player.signal.throwIfAborted();
        const current = this.view.state?.watchActivities.find(value => value.id === id);
        if (!current) throw new Error("watch_unavailable");
        player.mode = mode;
        if (previous.mode === mode) player.inheritClock(previous);
        stage.useWatch(id, player);
        this.lastWatchViewing.set(player, null);
        this.reportWatchViewing(id, player);
        if (manual) this.following.preferRoute(id, mode, player.roomId);
        player.update(current.playback);
        this.patch({});
        if (embedded) await media.waitForPresentation?.(player.signal).catch(() => {});
        if (stage.candidate(id) === player) {
          stage.finishWatchPreparation(id, player);
          this.patch({});
        }
      } catch (error) {
        if (stage.candidate(id) === player) this.cancelWatchPage(id);
        throw error;
      }
      return player;
    }
    this.stage(player.roomId).useWatch(id, player);
    player.update(activity.playback);
    this.patch({});
    const ready = player.ready();
    void ready.catch(error => {
      if (!player.signal.aborted && this.watchPlayer(id) === player) {
        player.failMedia(error);
      }
    });
    try {
      await this.joinWatchAndSyncClock(id, player, mode);
      const waiting = this.following.waitingFor(id);
      if (waiting && !waiting.browser) {
        this.following.stopWaiting(id, waiting);
        this.patch({});
      }
      this.browseRooms();
      if (manual) {
        const intent = this.following.current(id);
        const selected = ready.then(() => {
          if (this.following.current(id) === intent && this.watchPlayer(id) === player && !player.error) this.following.preferRoute(id, mode, player.roomId);
        });
        if (previous) await selected;
        else void selected.catch(() => {});
      }
    }
    catch (error) {
      if (!player.signal.aborted && this.watchPlayer(id) === player) this.retireWatchPlayer(id);
      this.patch({}); throw error;
    }
    return player;
  }
  leaveWatch = (id: string): Promise<void> =>
    this.action(`watch:${id}`, () => this.leaveWatchResource(id), false);
  private async leaveWatchResource(id: string): Promise<void> {
    const candidate = this.retirePendingWatchPlayer(id);
    const player = this.watchPlayer(id);
    const intent = this.following.current(id);
    const waiting = intent?.state === "waiting" ? intent : undefined;
    const probingActivity = this.pendingActions.has(`watch-video:${id}`)
      ? this.roomSnapshot?.watchActivities.find(activity => activity.id === id) : undefined;
    if (player?.owner || (!waiting && !player && !candidate?.mode && !intent?.confirmed && !probingActivity)) return;
    const roomId = player?.roomId ?? waiting?.roomId ?? candidate?.roomId ?? intent?.roomId ?? probingActivity!.roomId;
    const recovering = intent?.confirmed?.recovery;
    this.following.leave(id, roomId);
    if (waiting?.predecessor) this.following.leave(waiting.predecessor.id, roomId);
    this.retireWatchPlayer(id);
    this.refreshActivity();
    this.browseRooms();
    if ((recovering || probingActivity && !waiting && !player && !candidate?.mode) && !this.roomSnapshot?.watchSubscriptions.some(sub => sub.id === id)) return;
    if (this.view.connection === "connected") {
      const predecessor = waiting?.predecessor;
      // The room may already have moved this handoff to a later successor this page has not seen.
      if (predecessor && !this.roomSnapshot?.watchSubscriptions.some(sub => sub.id === id)) {
        if (predecessor.kind === "watch") this.write({ type: "join_watch", roomId, id: predecessor.id, mode: null });
        else this.write({ type: "subscribe", publicationId: predecessor.id, enabled: false });
      }
      await this.request({ type: "join_watch", roomId, id, mode: null }, undefined, roomId);
    }
  }
  /** Tells the room this page will not follow a successor it named, so the room stops naming it. */
  private declineSuccessor(roomId: string, source: { kind: "watch" | "screen"; id: string }, keepPredecessor = false): void {
    if (!this.following.decline(source.id, roomId, keepPredecessor)) return;
    void this.request(source.kind === "watch" ? { type: "join_watch", roomId, id: source.id, mode: null }
      : { type: "subscribe", publicationId: source.id, enabled: false }, undefined, roomId).catch(() => {});
  }
  stopWatch = (id: string): Promise<void> =>
    this.action(`stop:${id}`, async () => {
      const cancelling = this.cancelReplacement({ kind: "watch", id });
      await Promise.all([cancelling, this.stopWatchResource(id, "stop-requested")]);
    }, false);
  private async cancelReplacement(target: SourceTarget): Promise<void> {
    const stage = (target.kind === "watch" ? this.watchStage(target.id) : this.screenStage(target.id))
      ?? [...this.stages.values()].find(room => room.selectionFor(target) || room.screenFor(target));
    if (!stage) return;
    const selection = stage.selectionFor(target);
    const screen = stage.screenFor(target);
    const work: Promise<unknown>[] = [this.releaseExternalScreen(stage.roomId, target)];
    if (selection) {
      stage.finishSelection(selection);
      if (target.kind === "watch" && selection.screenId) {
        if (selection.committing || stage.screens.get(selection.screenId)?.browser || this.app?.hasCapture(selection.screenId))
          work.push(this.retireOwnedScreen(selection.screenId));
        else if (this.app) work.push(this.app.cancelCapture(selection.screenId));
      }
    }
    if (target.kind === "watch" && screen?.armedTarget?.kind === "watch" && this.app && !selection?.committing) {
      delete screen.armedTarget;
      work.push(this.app.cancelExternalInput(screen.id).finally(() => this.forgetInactiveScreen(screen.id)));
    }
    this.patch({});
    await Promise.all(work);
  }

  private async stopWatchResource(id: string, reason: "stop-requested" | "media-closed" | "screen-replacement"): Promise<void> {
    const player = this.watchPlayer(id);
    if (!player?.owner) {
      if (player || reason !== "stop-requested" || this.view.connection !== "connected") return;
      const activity = this.roomSnapshot?.watchActivities.find(value => value.id === id && value.sessionId === this.view.sessionId);
      if (activity) await this.request({ type: "stop_watch", roomId: activity.roomId, id }, undefined, activity.roomId);
      return;
    }
    const pending = this.stages.get(player.roomId)?.watchReadmission(player);
    const canStop = this.view.connection === "connected" && (!pending || pending.submitted?.() ||
      this.roomSnapshot?.watchActivities.some(activity => activity.id === id && activity.sessionId === this.view.sessionId));
    if (canStop) player.stopRequested = true;
    this.retireWatchPlayer(id, reason);
    this.refreshActivity();
    this.browseRooms();
    if (canStop) await this.request({ type: "stop_watch", roomId: player.roomId, id }, undefined, player.roomId);
  }
  private async finishScreenSelection(roomId: string, screenId: string, selection: SourceSelection): Promise<void> {
    selection.controller.signal.throwIfAborted();
    const watchId = selection.target.kind === "watch" ? selection.target.id : undefined;
    if (watchId) {
      const local = this.stages.get(roomId)?.screens.get(screenId)?.browser;
      const captureId = this.app?.captureId(screenId);
      try {
        await this.request({ type: "stop_watch", roomId, id: watchId, successorScreenId: screenId }, undefined, roomId, { signal: selection.controller.signal });
      } catch (error) {
        if (this.stages.get(roomId)?.current(selection) && (local ? this.stages.get(roomId)?.screens.get(screenId)?.browser === local
          : captureId && this.app?.captureId(screenId) === captureId)) await this.retireOwnedScreen(screenId);
        throw error;
      }
      this.retireWatchPlayer(watchId, "screen-replacement");
      this.refreshActivity();
    }
  }

  private async previewCommittedCapture(roomId: string, id: string, current: () => boolean, selection: SourceSelection): Promise<void> {
    const share = this.stages.get(roomId)?.screens.get(id);
    const [retirement, preview] = await Promise.allSettled([
      this.finishScreenSelection(roomId, id, selection),
      this.watching.has(id) ? undefined : this.watch(id, roomId, selection.controller.signal),
    ]);
    if (!current()) throw new DOMException("Capture stopped", "AbortError");
    if (retirement.status === "rejected") throw retirement.reason;
    if (share && preview.status === "rejected" && !this.watching.has(id)) {
      const error: unknown = preview.reason;
      const code = error instanceof DOMException ? error.name : error instanceof Error ? error.message : "operation_failed";
      if (code !== "AbortError") {
        share.previewFailure = code;
        this.patch({});
      }
    }
  }
  setWatchPlayback = (id: string, patch: Partial<Pick<WatchPlayback, "paused" | "position" | "rate">>): Promise<void> => {
    const player = this.watchPlayer(id);
    if (!player?.owner) return Promise.reject(new Error("not_watch_owner"));
    return player.serialize(async () => {
      if (this.watchPlayer(id) !== player) return;
      await player.editPlayback(patch);
    });
  };
  private pendingOwnedWatches(): NonNullable<ChannelView["pendingOwnedWatches"]> {
    const sessionId = this.view.sessionId;
    if (!sessionId) return [];
    return [...this.watchPlayers()].flatMap(([id, player]) => {
      const pending = this.stages.get(player.roomId)?.watchReadmission(player);
      if (!pending) return [];
      const { roomId, userId, source, playback } = pending.previous;
      return [{ id, roomId, userId, sessionId, source, playback }];
    });
  }

  private readmitOwnedWatches(): void {
    for (const [id, player] of this.watchPlayers()) {
      const stage = this.stages.get(player.roomId)!;
      const pending = stage.watchReadmission(player);
      if (!pending) continue;
      const signal = pending.lifetime.signal;
      const { previous } = pending;
      const source = previous.source;
      const roomId = player.roomId;
      void this.admitRetainedSource(roomId, signal, async current => {
        const playback = await player.sample();
        signal.throwIfAborted();
        if (!current()) return;
        const start = performance.now();
        await this.request({ type: "start_watch", roomId, id, source, previousId: previous.id, playback }, event => {
          if (event.type === "watch_ready" && !signal.aborted) player.calibrate(event.serverTime, start);
        }, roomId, { signal, begin: () => { pending.submitted = current; } });
      }).then(() => {
        if (signal.aborted || this.watchPlayer(id) !== player) return;
        stage.confirmWatchReadmission(player, id);
        this.activateWatchOwner(id, player);
        this.patch({});
        void player.publish(true).catch(() => {});
      }, error => {
        if (signal.aborted || this.watchPlayer(id) !== player) return;
        stage.retireWatch(id, "start-cancelled");
        this.reportActionError(error);
        this.refreshActivity();
      });
    }
  }
  private activateWatchOwner(id: string, player: WatchPlayer): void {
    const page = player.media.page;
    let releaseRegistration: (() => void) | undefined;
    if (page instanceof AppPage) {
      if (!page.onSharePicker) page.setShareUsage(true);
      const onSharePicker = page.onSharePicker = () => {
        const activity = this.view.state?.watchActivities.find(value => value.id === id && value.sessionId === this.view.sessionId);
        if (!activity || this.watchPlayer(id) !== player || !player.owner || player.signal.aborted
          || this.stages.get(player.roomId)?.selectionFor({ kind: "watch", id })) return;
        this.borrowWatchPage(player.roomId, id, page);
        window.dispatchEvent(new CustomEvent("piik-watch-source-picker", { detail: { roomId: player.roomId, activityId: id } }));
      };
      const reconcile = () => {
        if (this.watchPlayer(id) === player && this.view.connection === "connected")
          void this.reconcileWatchBytes(id, player).catch(() => {});
      };
      const release = page.listenMediaSources(reconcile);
      let previous = this.roomSnapshot;
      const publicationChanged = () => {
        const state = this.roomSnapshot, before = previous;
        if (state === before) return;
        previous = state;
        const activity = state?.watchActivities.find(value => value.id === id);
        if (!activity) return;
        const prior = before?.watchActivities.find(value => value.id === id);
        const declared = prior?.byteSource;
        const providers = (snapshot: typeof state) => snapshot?.sessions.filter(endpoint => endpoint.online && endpoint.userId === this.view.self?.id) ?? [];
        const old = providers(before), next = providers(state);
        if (!prior || (declared ? !sameWatchByteSource(declared, activity.byteSource) : activity.byteSource) ||
          old.length !== next.length || next.some(endpoint => !old.some(prior => prior.id === endpoint.id))) reconcile();
      };
      const unsubscribe = this.subscribe(publicationChanged);
      releaseRegistration = () => {
        if (page.onSharePicker === onSharePicker) {
          delete page.onSharePicker;
          page.setShareUsage(false);
        }
        release(); unsubscribe();
      };
      reconcile();
    }
    player.activate(async playback => {
      if (this.watchPlayer(id) === player && this.view.connection === "connected")
        await this.request({ type: "update_watch", roomId: player.roomId, id, playback }, undefined, player.roomId);
    }, releaseRegistration);
  }
  resumeWatch = (id: string): Promise<void> =>
    this.action(`watch-retry:${id}`, () => this.resumeWatchPlayer(id), false);
  private async resumeWatchPlayer(id: string): Promise<void> {
    const player = this.watchPlayer(id);
    if (!player) return;
    if (player.error === "watch_update_failed") return player.publish(true);
    const media = player.media;
    if (!player.owner || !player.error || !(media instanceof PageSuppliedMedia)) return player.resume();
    await this.action(`watch-video:${id}`, async () => {
      let next: WatchPlayer | undefined;
      try {
        const source = this.view.state?.watchActivities.find(value => value.id === id);
        if (!source) throw new Error("watch_unavailable");
        next = this.makeWatchPlayer(id, player.roomId, true, new PageSuppliedMedia(media.page, media.retainedByteSource, source.playback.timeline), source.source.kind, "direct");
        await next.ready(player.signal);
        const activity = this.view.state?.watchActivities.find(value => value.id === id);
        if (!activity) throw new Error("watch_unavailable");
        next.inheritClock(player);
        next.inheritListening(player);
        await next.restorePlayback(activity.playback);
        player.signal.throwIfAborted();
        if (this.watchPlayer(id) !== player) throw new DOMException("Cancelled", "AbortError");
        next.mode = player.mode;
        next.forwarding = player.forwarding;
        this.stage(next.roomId).useWatch(id, next);
        this.activateWatchOwner(id, next);
      } catch (error) {
        next?.close();
        if (this.watchPlayer(id) === player && !player.signal.aborted
          && !(error instanceof DOMException && error.name === "AbortError"))
          player.failMedia(error);
        throw error;
      }
    }, false);
  }
  cameraPreviews = (signal: AbortSignal, publish: (sources: CameraPreview[]) => void): Promise<void> => {
    for (const stage of this.stages.values()) for (const { browser } of stage.screens.values()) {
      if (browser?.camera && browser.stream.getVideoTracks().some(track => track.readyState === "live"))
        return loadCameraPreviews(signal, publish, browser.stream);
    }
    return loadCameraPreviews(signal, publish, undefined);
  };
  nativeSources = async (signal?: AbortSignal): Promise<NativeCaptureSources> => {
    signal?.throwIfAborted();
    const app = await this.connectApp(signal);
    const sources = await app.sources(signal);
    if (this.app !== app || !app.connected || this.closed) throw new Error("app_context_changed");
    return sources;
  };
  soundCarrier = (roomId: string, target: SourceTarget, source?: NativeCaptureTarget,
    options?: Pick<NativeCaptureSelection, "renderEndpointId" | "excludeAudio">): string | undefined =>
    this.stages.get(roomId)?.soundCarrier(target, source, options);

  // A picker owns its permit until Start takes it. Only started inputs get a stage row.
  private externalPreviews = new Map<string, { roomId: string; id: string; controller: AbortController; ready: Promise<void> }>();

  prepareExternalScreen = (roomId: string, target: SourceTarget): Promise<void> => {
    const key = sourceActionKey(roomId, target);
    const previous = this.externalPreviews.get(key);
    if (previous) return previous.ready;
    const stage = this.stages.get(roomId), share = stage?.screenFor(target);
    if (share && this.app?.externalInput(share.id)?.started) return Promise.resolve();
    if (stage?.selectionFor(target) || this.pendingActions.has(key) || this.pendingActions.has(`stop:${target.id}`))
      return Promise.reject(new Error("operation_pending"));
    if (target.kind === "screen" && !share) return Promise.reject(new Error("capture_unavailable"));
    if (target.kind === "watch" && !stage?.watch(target.id)?.owner) return Promise.reject(new Error("watch_unavailable"));
    const id = share?.id ?? (target.kind === "watch" ? crypto.randomUUID() : target.id);
    const controller = new AbortController();
    const ready = this.connectApp(controller.signal).then(async app => {
      await app.prepareExternalInput(id, roomId, controller.signal);
      controller.signal.throwIfAborted();
      this.patch({});
    }).catch(error => {
      if (this.externalPreviews.get(key)?.controller === controller) this.externalPreviews.delete(key);
      throw error;
    });
    this.externalPreviews.set(key, { roomId, id, controller, ready });
    return ready;
  };

  releaseExternalScreen = (roomId: string, target: SourceTarget): Promise<void> =>
    this.releaseExternalPreview(sourceActionKey(roomId, target));

  private async releaseExternalPreview(key: string): Promise<void> {
    const preview = this.externalPreviews.get(key);
    if (!preview) return;
    this.externalPreviews.delete(key);
    preview.controller.abort();
    const releasing = this.app?.releaseExternalInput(preview.id);
    this.patch({});
    await releasing;
  }

  private clearExternalPreviews(): void {
    for (const key of this.externalPreviews.keys()) void this.releaseExternalPreview(key).catch(() => {});
  }

  externalInput = (roomId: string, target: SourceTarget) => {
    const share = this.stages.get(roomId)?.screenFor(target);
    const publicationId = share?.id ?? this.externalPreviews.get(sourceActionKey(roomId, target))?.id;
    if (!publicationId) return;
    const input = this.app?.externalInput(publicationId);
    return input && { ...input, publicationId, replacing: !!(share?.browser || share?.native) };
  };
  cancelExternalScreen = (roomId: string, target: SourceTarget): Promise<void> => {
    if (this.sourceSelectionCommitting(roomId, target)) return Promise.resolve();
    const share = this.stages.get(roomId)?.screenFor(target), app = this.app;
    const candidate = share && app?.externalInput(share.id);
    if (!share || !app || !candidate?.started || candidate.state === "live") return Promise.resolve();
    return this.action(`stop:${share.id}`, async () => {
      const armed = share.armedTarget;
      await app.cancelExternalInput(share.id);
      if (share.armedTarget === armed) delete share.armedTarget;
      this.forgetInactiveScreen(share.id);
      this.patch({});
    });
  };
  startExternalScreen = (roomId: string, target: SourceTarget): Promise<void> => this.action(sourceActionKey(roomId, target), async () => {
    const key = sourceActionKey(roomId, target);
    const preview = this.externalPreviews.get(key);
    // Claim synchronously, before closing the picker runs its cleanup.
    this.externalPreviews.delete(key);
    let selection: SourceSelection | undefined;
    try {
      const selected = this.stage(roomId).selectScreen(target, this.screenDefaults(), "obs", preview?.id);
      const { share, current } = selected;
      selection = selected.selection;
      const signal = selection.controller.signal;
      if (preview) {
        signal.addEventListener("abort", () => preview.controller.abort(), { once: true });
        await preview.ready;
      }
      const app = preview ? this.app : await this.connectApp(signal);
      if (!current() || !app) throw new DOMException("Input cancelled", "AbortError");
      if (!preview && !app.externalInput(share.id)) await app.prepareExternalInput(share.id, roomId, signal);
      if (!current()) throw new DOMException("Input cancelled", "AbortError");
      const prepared = app.startExternalInput(share.id);
      share.armedTarget = target;
      this.patch({});
      // Commit waits for this source action to finish, just like a later WHIP event.
      if (prepared) void this.commitExternalScreen(app, prepared).catch(() => {});
    } catch (error) {
      preview?.controller.abort();
      const id = preview?.id ?? selection?.screenId;
      if (id && this.app?.externalInput(id)?.started === false) await this.app.releaseExternalInput(id).catch(() => {});
      throw error;
    } finally { if (selection) this.finishSourceSelection(roomId, selection); }
  }, false);
  private async commitExternalScreen(app: ChannelApp, event: Extract<NativeExternalInputState, { state: "prepared" | "live" }>): Promise<void> {
    const stage = this.screenStage(event.publicationId);
    const share = stage?.screens.get(event.publicationId);
    if (!stage || !share?.armedTarget) return;
    const { roomId } = stage;
    const armed = share.armedTarget;
    const target: SourceTarget = armed.kind === "watch" ? armed : { kind: "screen", id: share.id };
    const input = app.externalInput(share.id);
    // A prepared input is announced once. A disconnected writer still owns its binding,
    // but cannot accept a publication until it resumes.
    const room = () => this.roomSnapshot?.channel.rooms.find(value => value.id === roomId && can(value, "read"));
    const binding = room()?.delivery?.bindingId;
    if (!binding) return;
    const prepared = () => this.app === app && stage.screens.get(share.id) === share
      && share.armedTarget === armed && app.externalInput(share.id) === input && input?.state === "prepared" && input.captureId === event.captureId
      && room()?.delivery?.bindingId === binding;
    const busy = () => this.view.connection !== "connected" || !room()?.available
      || stage.selectionFor(target) || this.pendingActions.has(sourceActionKey(roomId, target)) || this.pendingActions.has(`stop:${share.id}`)
      || (share.browser && share.qualityEdit?.current());
    while (prepared() && busy()) {
      const retained = await new Promise<boolean>(resolve => {
        const unsubscribe = this.subscribe(() => {
          const valid = prepared();
          if (valid && busy()) return;
          unsubscribe();
          resolve(valid);
        });
      });
      if (!retained) return;
    }
    if (!prepared()) return;
    return this.action(sourceActionKey(roomId, target), async () => {
      const selection = stage.selectSource(target, undefined, "obs");
      stage.beginScreenCommit(selection, share.id);
      const current = () => this.app === app && stage.screens.get(share.id) === share
        && stage.current(selection) && room()?.delivery?.bindingId === binding
        && app.externalInput(share.id)?.captureId === event.captureId;
      try {
        let codec;
        try {
          codec = captureCodec(event.codec);
          const browser = share.browser;
          if (browser) {
            await this.request({ type: "transfer_source", publicationId: share.id, toSessionId: event.sessionId }, undefined, roomId);
            // The room has handed this publication to the App, even if OBS
            // restarted while the reply was in flight. Never transfer it twice.
            stage.detachBrowser(share.id, browser);
          }
          if (!current()) throw new DOMException("Input cancelled", "AbortError");
          await app.commitCapture(share.id, event.captureId);
        } catch (error) {
          if (!current()) throw new DOMException("Input cancelled", "AbortError");
          await app.cancelCapture(share.id).catch(() => {});
          throw error;
        }
        if (!current()) return;
        stage.commitExternalScreen(share, selection, codec);
        const remoteControls = new Map(this.view.remoteControls);
        remoteControls.delete(share.id);
        this.patch({ remoteControls });
        await this.previewCommittedCapture(roomId, share.id, current, selection);
      } catch (error) {
        stage.failSelection(selection, error);
        throw error;
      } finally { this.finishSourceSelection(roomId, selection); }
    });
  }
  nativePreview = (target: NativeCaptureTarget, signal?: AbortSignal): Promise<string | null> =>
    this.app?.preview(target, signal) ?? Promise.resolve(null);
  nativeCaptureRequest = (roomId: string, target: SourceTarget) => {
    const share = this.stages.get(roomId)?.screenFor(target);
    return share && this.app?.captureRequest(share.id);
  };
  nativeCaptureSelection = (roomId: string, target: SourceTarget) => {
    const share = this.stages.get(roomId)?.screenFor(target);
    return share?.native && { ...share.native, current: !share.browser && !!this.app?.screens.has(share.id) };
  };

  sourceMicrophone = (publicationId: string) => this.screenStage(publicationId)?.sourceMicrophone(publicationId);
  sourceMicrophones = (publicationId: string, signal?: AbortSignal) => this.screenStage(publicationId)?.screens.get(publicationId)?.browser
    ? browserCaptureDevices("audioinput") : this.app?.hasSourceAudioControl(publicationId) ? this.app.sourceMicrophones(signal) : Promise.resolve([]);

  setSourceMicrophone = (publicationId: string, settings: SourceMicrophoneSettings): Promise<void> =>
    this.screenStage(publicationId)?.setSourceMicrophone(publicationId, settings) ?? Promise.reject(new Error("microphone_unavailable"));

  screenEncodingExecution = (publicationId: string) => this.screenStage(publicationId)?.screens.get(publicationId)?.encodingExecution;
  screenEncodingExecutionEditable = (id: string): boolean => this.screenStage(id)?.screenEncodingExecutionEditable(id) ?? false;
  setScreenEncodingExecution = (id: string, execution: EncodingExecution): Promise<void> => this.action(`codec:${id}`, () =>
    this.screenStage(id)?.setScreenEncodingExecution(id, execution, this.captureLifetime.signal) ?? Promise.reject(new Error("capture_unavailable")), false);

  screenCodec = (publicationId: string) => {
    const share = this.screenStage(publicationId)?.screens.get(publicationId);
    return share && { mode: share.codecMode, primary: share.codec?.primary,
      formats: share.browser ? [...floorVideoCodecs("h264"), ...sendableBetterVideoCodecs()]
        : share.native ? this.app?.captureFormats ?? [] : floorVideoCodecs("h264"),
      editable: this.screenEncodingExecutionEditable(publicationId)
      || !!share.browser?.admitted && typeof RTCRtpSender !== "undefined" && typeof RTCRtpSender.getCapabilities === "function"
        && typeof RTCRtpSender.prototype?.setParameters === "function" };
  };

  screenQuality = (publicationId: string) => this.screenStage(publicationId)?.screenQuality(publicationId);
  setScreenCodec = (id: string, mode: BrowserVideoCodecMode): Promise<void> => this.action(`codec:${id}`, () =>
    this.screenStage(id)?.setScreenCodec(id, mode, this.captureLifetime.signal) ?? Promise.reject(new Error("capture_unavailable")), false);

  setScreenQuality = (publicationId: string, profile: QualityProfile): Promise<void> =>
    this.screenStage(publicationId)?.setScreenQuality(publicationId, profile) ?? Promise.reject(new Error("capture_unavailable"));

  sourceAudio = (publicationId: string) => this.screenStage(publicationId)?.sourceAudio(publicationId);
  setSourceAudio = (publicationId: string, settings: { bitrate?: number; level?: number; muted?: boolean }): Promise<void> =>
    this.screenStage(publicationId)?.setSourceAudio(publicationId, settings) ?? Promise.reject(new Error("capture_unavailable"));
  startNativeScreen = (roomId: string, sourceTarget: SourceTarget, { target, audio, excludeAudio, showCaptureBorder, showCursor, renderEndpointId }: NativeCaptureSelection): Promise<void> => this.action(sourceActionKey(roomId, sourceTarget), async () => {
    const stage = this.stage(roomId);
    const { share, selection, current } = stage.selectScreen(sourceTarget, this.screenDefaults(), "native");
    const signal = selection.controller.signal;
    const native = { target, audio, renderEndpointId, excludeAudio: target.kind === "display" ? excludeAudio : undefined, showCaptureBorder, showCursor };
    let app: ChannelApp | undefined;
    let ownsPreparation = false;
    try {
      stage.reserveNativeSound(selection, native);
      app = await this.connectApp(signal);
      if (!current()) throw new DOMException("Capture cancelled", "AbortError");
      // A better format the App cannot encode is not offered for its capture, which starts on Auto.
      const mode = isBetterVideoCodec(share.codecMode) && !app.supportsCaptureCodec(share.codecMode) ? "auto" : share.codecMode;
      const codecMode = !share.codec && mode === "auto"
        && app.supportsCaptureCodec("vp8") && !supportsH264Receive() ? "vp8" : mode;
      const preparing = app.prepareCapture(share.id, roomId, {
        ...native, excludeAudio: audio ? native.excludeAudio : undefined, renderEndpointId: audio ? renderEndpointId : undefined,
        profile: share.profile, codecMode, encodingExecution: share.encodingExecution, gain: share.volume.muted ? 0 : share.volume.level,
      }, signal);
      this.patch({});
      const prepared = await preparing;
      ownsPreparation = true;
      if (!current() || this.app !== app) throw new DOMException("Capture cancelled", "AbortError");
      const codec = captureCodec(prepared.codec);
      stage.beginScreenCommit(selection);
      if (share.browser) await this.request({ type: "transfer_source", publicationId: share.id, toSessionId: prepared.sessionId }, undefined, roomId);
      if (!current()) throw new DOMException("Capture cancelled", "AbortError");
      const replacesCapture = app.captureId(share.id) !== undefined;
      await app.commitCapture(share.id, prepared.captureId);
      ownsPreparation = false;
      if (!current()) throw new DOMException("Capture cancelled", "AbortError");
      this.nativeShares.set(share.id, { roomId, roomName: this.view.state?.channel.rooms.find(room => room.id === roomId)?.name ?? roomId,
        title: target.title, captureId: prepared.captureId, sessionId: prepared.sessionId, share });
      stage.commitNativeScreen(share, selection, native, codec, mode);
      const remoteControls = new Map(this.view.remoteControls);
      if (replacesCapture) remoteControls.delete(share.id);
      this.patch({ remoteControls });
      await this.previewCommittedCapture(roomId, share.id, () => current() && this.app === app, selection);
    } catch (error) {
      stage.failSelection(selection, error);
      if (ownsPreparation) await app?.cancelCapture(share.id).catch(() => {});
      throw error;
    } finally { this.finishSourceSelection(roomId, selection); }
  }, false);
  setScreenDirectLimit = async (publicationId: string, limit: number | null): Promise<void> => {
    const publication = this.view.state?.publications.find(value => value.id === publicationId && value.kind === "screen");
    if (!publication) throw new Error("publication_unavailable");
    if (this.view.connection !== "connected") throw new Error("disconnected");
    if (limit !== null && (!Number.isInteger(limit) || limit < 0 || limit > U32_MAX)) throw new Error("invalid_relay_capacity");
    const key = "direct-limit:" + publicationId;
    if (this.stages.get(publication.roomId)?.screens.get(publicationId)?.browser && publication.sessionId === this.view.sessionId) {
      await this.action(key, () => this.request({ type: "set_screen_direct_limit", publicationId, limit }, undefined, publication.roomId), false);
    } else if (this.app?.screens.has(publicationId)) {
      await this.action(key, () => this.app!.setCaptureDirectLimit(publicationId, limit), false);
    } else throw new Error("not_publication_owner");
  };
  setScreenTitle = async (publicationId: string, title: string | null): Promise<void> => {
    const publication = this.view.state?.publications.find(value => value.id === publicationId && value.kind === "screen");
    if (!publication) throw new Error("publication_unavailable");
    if (this.view.connection !== "connected") throw new Error("disconnected");
    const normalized = title?.trim() || null;
    if (this.stages.get(publication.roomId)?.screens.get(publicationId)?.browser && publication.sessionId === this.view.sessionId) {
      await this.action(`title:${publicationId}`, () => this.request({ type: "set_title", publicationId, title: normalized }, undefined, publication.roomId), false);
    } else if (this.app?.screens.has(publicationId)) {
      await this.action(`title:${publicationId}`, () => this.app!.setCaptureTitle(publicationId, normalized), false);
    } else throw new Error("not_publication_owner");
  };
  setScreenPaused = async (publicationId: string, paused: boolean): Promise<void> => {
    const publication = this.view.state?.publications.find(value => value.id === publicationId && value.kind === "screen");
    if (!publication) throw new Error("publication_unavailable");
    const stage = this.stages.get(publication.roomId), share = stage?.screens.get(publicationId);
    if (stage && share?.browser && publication.sessionId === this.view.sessionId) {
      stage.setBrowserPaused(share, paused);
      this.refreshActivity();
      if (this.view.connection !== "connected") return;
      const command = { type: "set_paused" as const, publicationId, paused };
      if (this.pendingActions.has(`pause:${publicationId}`)) { this.send(command); return; }
      await this.action(`pause:${publicationId}`, async () => {
        try { await this.request(command, undefined, publication.roomId); }
        catch (error) { if (!(error instanceof Error) || error.message !== "disconnected") throw error; }
      }, false);
    } else if (this.app?.screens.has(publicationId)) {
      if (this.view.connection !== "connected") throw new Error("disconnected");
      await this.action(`pause:${publicationId}`, () => this.app!.setCapturePaused(publicationId, paused), false);
    } else throw new Error("not_publication_owner");
  };
  stopScreen = (publicationId: string): Promise<void> => this.action(`stop:${publicationId}`, async () => {
    await Promise.all([this.cancelReplacement({ kind: "screen", id: publicationId }), this.retireOwnedScreen(publicationId)]);
  }, false);

  private async retireOwnedScreen(publicationId: string, successorWatchId?: string): Promise<void> {
    const stage = this.screenStage(publicationId), local = stage?.screens.get(publicationId)?.browser;
    const app = this.app;
    const native = this.nativeShares.get(publicationId);
    if (successorWatchId) {
      if (stage && local) {
        await this.request({ type: "unpublish", publicationId, successorWatchId }, undefined, stage.roomId);
        if (!stage.detachBrowser(publicationId, local)) throw new DOMException("Capture replaced", "AbortError");
        await this.app?.cancelExternalInput(publicationId);
      } else {
        if (!this.app) throw new Error("capture_unavailable");
        await this.app.stopCapture(publicationId, successorWatchId);
      }
    }
    if (successorWatchId) {
      this.nativeShares.delete(publicationId);
      stage?.screenRemoved(publicationId);
      this.retireWatch(publicationId);
      this.refreshActivity();
      return;
    }

    const stopping = app?.stopCapture(publicationId);
    const withdrawing = stage && local && this.retireScreenPublication(publicationId, local, stage.roomId);
    if (stage && local && !native) {
      stage.screenRemoved(publicationId);
      await Promise.all([stopping, withdrawing]);
      return;
    }

    const [stopped] = await Promise.all([stopping, withdrawing]);
    if (!stopped || this.app !== app || app?.captureId(stopped) || this.screenStage(stopped)?.screens.get(stopped)?.browser) return;

    this.nativeShares.delete(stopped);
    this.screenStage(stopped)?.screenRemoved(stopped);
    this.retireWatch(stopped);
    this.refreshActivity();
  }

  private async retireScreenPublication(publicationId: string, expected: BrowserPublication, roomId: string): Promise<void> {
    const stage = this.stages.get(roomId);
    const submitted = stage?.browserSubmitted(publicationId);
    if (!stage?.detachBrowser(publicationId, expected)) return;
    this.retireWatch(publicationId);
    stage.forgetInactiveScreen(publicationId);
    this.refreshActivity();
    if (submitted && this.view.connection === "connected")
      await this.request({ type: "unpublish", publicationId }, undefined, roomId);
  }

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

  reconnect = (): void => {
    if (this.retry !== null) clearTimeout(this.retry);
    this.retry = null;
    const old = this.socket;
    this.socket = null;
    old?.close();
    this.rejectRequests("disconnected");
    this.beginRecovery();
    this.connect();
  };

  private rejectRequests(message: string): void {
    this.roomProfileRead = undefined;
    for (const [requestId, request] of this.requests) { this.retireRequest(requestId); request.reject(new Error(message)); }
  }

  private hasRetainedPublication(roomId: string, id: string, kind: "screen" | "voice"): boolean {
    return this.roomSnapshot?.publications.some(publication => publication.roomId === roomId && publication.id === id
      && publication.kind === kind && publication.sessionId === this.view.sessionId) === true;
  }

  private async admitRetainedSource(roomId: string, signal: AbortSignal, attempt: (current: () => boolean) => Promise<void>): Promise<void> {
    for (;;) {
      const binding = await this.waitForRoomAdmission(roomId, signal);
      signal.throwIfAborted();
      const socket = this.socket;
      const current = () => this.socket === socket && this.view.connection === "connected" &&
        this.roomSnapshot?.channel.rooms.some(room => room.id === roomId && room.available && can(room, "read") && room.delivery?.bindingId === binding) === true;
      if (!current()) continue;
      try {
        await attempt(current);
        signal.throwIfAborted();
        if (current()) return;
      } catch (error) {
        signal.throwIfAborted();
        if (current() || error instanceof ChannelCommandRejected) throw error;
      }
    }
  }

  private waitForRoomAdmission(roomId: string, signal: AbortSignal): Promise<string> {
    return new Promise((resolve, reject) => {
      const finish = (binding?: string, error?: unknown) => {
        unsubscribe();
        signal.removeEventListener("abort", abort);
        if (binding) resolve(binding); else reject(error);
      };
      const abort = () => finish(undefined, signal.reason);
      const check = () => {
        const state = this.roomSnapshot;
        if (!state || this.view.connection !== "connected") return;
        const room = state.channel.rooms.find(value => value.id === roomId);
        if (!room || room.available && !can(room, "read")) finish(undefined, new Error("room_unavailable"));
        else if (room.available && room.delivery) finish(room.delivery.bindingId);
      };
      const unsubscribe = this.subscribe(check);
      if (signal.aborted) abort();
      else { signal.addEventListener("abort", abort, { once: true }); check(); }
    });
  }

  private releaseSessionResources(readmit = false): void {
    this.cancelScreenCopyRead();
    this.offlineCandidates = [];
    this.forwardingBudget?.free();
    this.forwardingBudget = undefined;
    if (!readmit && this.view.appForwarding !== null) this.patch({ appForwarding: null });
    clearTimeout(this.limitedWatch?.timer);
    this.limitedWatch = undefined;
    this.limitedCopies?.free();
    this.limitedCopies = undefined;
    const previous = this.roomSnapshot;
    this.roomSnapshot = undefined;
    this.clearReadings();
    this.readingRooms.clear();
    this.clearExternalPreviews();
    this.captureLifetime.abort();
    this.captureLifetime = new AbortController();
    if (readmit) {
      for (const stage of this.stages.values()) stage.keepBrowserCaptures(previous, this.view.sessionId!);
      this.voice.keepParticipation(previous, this.view.sessionId!, id => this.media.takeLocal(id));
    } else {
      for (const stage of this.stages.values()) stage.close();
      this.stages.clear();
    }
    this.following.release(readmit);
    this.app?.stopCaptures(this.nativeShares);
    this.input.reset();
    this.delivery.reset();
    this.attachments.reset();
    this.media.reset();
    this.voiceCaptures.clear();
    this.localNativeEndpoints.clear();
    if (!readmit) this.voice.close();
    for (const id of this.watching.keys()) this.retireWatch(id);
  }

  private retireVoiceCapture(id: string): void {
    this.voiceCaptures.delete(id);
    this.media.removeLocal(id);
    this.voice.captureRetired(id);
  }

  private refreshActivity(): void {
    if (this.view.state) this.patch({ state: this.projectActivity(this.view.state) });
    this.input.update();
  }

  private projectActivity(state: ChannelSnapshot): ChannelSnapshot {
    const sessionId = this.view.sessionId;
    const subscriptions = state.subscriptions.filter(id => {
      const publication = state.publications.find(value => value.id === id);
      return publication?.kind === "voice" ? this.voice.joined(publication.roomId) : this.watching.has(id);
    });
    // Only authority updates retire leases and assign transports. Local stop
    // intent changes what this page presents, even while the host is unreachable.
    return {
      ...state,
      publications: state.publications.filter(publication => publication.sessionId !== sessionId
        || (publication.kind === "voice" ? this.voiceCaptures.has(publication.id) : this.stages.get(publication.roomId)?.screens.has(publication.id))).map(publication => {
          const share = this.stages.get(publication.roomId)?.screens.get(publication.id);
          return publication.kind === "screen" ? { ...publication,
            paused: share?.browser ? share.paused ?? publication.paused : publication.paused,
            audience: publication.audience.filter(viewer => viewer.sessionId !== sessionId || this.watching.has(publication.id)),
          } : publication;
        }),
      voice: this.voice.project(state.voice),
      ...this.projectWatches(state),
      subscriptions,
    };
  }

  private projectWatches(state: ChannelSnapshot) {
    const sessionId = this.view.sessionId;
    const watchSubscriptions = state.watchSubscriptions.filter(value => {
      const current = this.watchPlayer(value.id);
      return current && (current.mode === value.mode || this.pendingWatchPlayer(value.id)?.mode === value.mode)
        || value.mode === "direct" && !!this.following.waitingFor(value.id);
    });
    return {
      watchActivities: state.watchActivities.filter(activity => activity.sessionId !== sessionId || this.watchPlayer(activity.id))
        .map(activity => ({ ...activity, viewers: activity.viewers.filter(viewer =>
          viewer.sessionId !== sessionId || watchSubscriptions.some(sub => sub.id === activity.id)) })),
      watchSubscriptions,
    };
  }

  private beginRecovery(): void {
    for (const id of this.browseRetries.keys()) this.cancelBrowseRetry(id);
    this.cancelScreenCopyRead();
    clearTimeout(this.limitedWatch?.timer);
    this.limitedWatch = undefined;
    const copies = this.roomSnapshot?.pairs.flatMap(pair => pair.outgoing.map(flow => [pair.id, flow.id, null])) ?? [];
    this.limitedCopies?.observe(JSON.stringify(copies));
    for (const { reader } of this.readings.values()) reader.disconnect();
  }

  close = (): void => {
    this.closeConnection();
  };

  private closeConnection(error?: string): void {
    this.retireAppDefaultAdoption();
    this.releaseDebug?.(); this.releaseDebug = undefined;
    this.feedbackImports.clear();
    this.closed = true;
    this.pendingRuntime = undefined;
    this.releasePreferenceListener?.();
    this.releasePreferenceListener = undefined;
    this.feedbackAudio.close();
    if (this.retry !== null) clearTimeout(this.retry);
    this.retry = null;
    this.hosting.release();
    this.write({ type: "leave" });
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    this.rejectRequests("closed");
    this.outgoingMessages.clear();
    // Cancel page-owned captures and collect terminal receiver stats while the App is still linked.
    this.releaseSessionResources();
    this.releaseApp();
    this.conversation.close();
    this.profileCache.clear();
    this.profileLoads.clear(); this.missingProfiles.clear();
    this.patch({ connection: "closed", state: null, sessionId: null, self: null, profiles: new Map(), refusedInvitation: undefined, retryInvitation: undefined, ...(error !== undefined && { error }) });
  }
}
