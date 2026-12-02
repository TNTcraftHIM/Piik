import { isDocumentActive } from "../ui/document-active";
import { audioApplicationKey, type NativeCaptureSelection } from "../native/capture-selection";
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
import { WatchPlayer } from "./watch-playback";
import { Stage, type SourceSelection, type ScreenShare } from "./stage";
import { HTMLVideoMedia, AppPageMedia, canReceivePeerWatch, createResourceWatchMedia, needsPeerWatchProbe, probeWatchHls, waitForWatchMedia, type WatchMedia } from "./watch-media";
import { can, sharableWatchURL, type WatchActivity, type WatchPlayback, type WatchSource, type WatchMode, type WatchByteSource, type WatchFormat } from "./protocol";
import { PRODUCT_VERSION } from "./product-version";
import { candidateGeneration } from "../webrtc/linear-ice-candidate";
import type { ReplayCandidates } from "./transport";
import { ChannelMedia } from "./media";
import { ChannelInput } from "./input";
import { ChannelConversation } from "./conversation";
import { selectedRoom } from "./navigation";
import { RoomReadMarkers } from "./read-markers";
import { historyProfileIds } from "./message-history";
import { RoomHistory, type CompletedPage, type HistoryRefresh } from "./room-history";
import { userProfile } from "./presentation";
import { HISTORY_INLINE_IMAGES, ChannelEventDecoder, encodeChannelCommand, DomainVersionMismatch, checkDomainVersion, createRoomCommand, roomSummarySchema, userSchema, type ChannelUser, type ProfilePage, type ProfileUpdate, type ChannelCommand, type ChannelEvent, type ChannelMessage, type ChannelReply, type ChannelSnapshot, type ChannelTopology, type ConversationReply, type ReceivedRecord, type DomainSettings, type MessageReactionSnapshot, type RoomInvitationState, type RoomSettings, type RoomSummary, type ScreenSource } from "./protocol";
import { requestBrowserRoomPersistence } from "./browser-room-persistence";
import { ChannelAttachments, type DraftFile, type PreparedFile } from "./attachments";
import { sourceActionKey, type SourceTarget, WatchAddInterrupted, messageRemoved, type ChannelActions, type HostMediaTarget, type ChannelView, type ChatAttachmentPreparation, type ChatOptions, type SourceMicrophoneConfiguration, type SourceMicrophoneSettings } from "./types";
import { loadRoomHosting, roomDatabaseName } from "./hosting";
import { BrowserHosting, browserRoomStorage } from "./browser-hosting";
import type { BrowserRoomSnapshot, BrowserRoomStage } from "../../../prototype/channel-browser/src/hosting-contract";
import { AppPage, ChannelApp, RoomSettingsRejected, discoverChannelAppHealth, type AppPageMediaSelection, type ChannelStopShortcut, type NativeCaptureSources, type NativeConnectionMetrics, type NativeExternalInputState, type NativeRelayCapacity } from "./app-link";
import { nativeVideoCodecSchema, type NativeCaptureTarget, type EncodingExecution, type NativePageMpdSelection, type NativePageMpdCatalog } from "../native/wire";
import type { RemoteControlMode } from "../remote-control/protocol";
import { readRoomPreferences, saveRoomPreferences, subscribeRoomPreferences, type RoomPreferences } from "../lib/room-preferences";
import { CHANNEL_EVENT_BYTES, MAX_NAME_UNITS, MAX_RELAY_CAPACITY, PROFILE_PAGE_SIZE } from "../../shared/core-limits";
import type { MicrophoneInput } from "../media/microphone-input";
import { VoiceParticipation } from "./voice-participation";
import { debugEvent, debugOperation, debugSample, registerDebugCollector } from "../lib/debug";
import { HostAudio } from "../media/host-audio";
import { readPreferredQuality, savePreferredQuality, screenAudioBitrate, screenContentHint, screenVideoSettings, supportsCaptureProfile, type QualityProfile } from "../media/quality";
import { type ScreenPlaybackError } from "../media/viewer-playback";
import { browserCaptureDevices } from "../media/capture-devices";
import type { RoomInteractionSession, RoomInteraction } from "../lib/room-interactions";
import { RoomReader } from "./room-reader";
import { isThrow } from "../../shared/room-interactions";
import { FeedbackAudio, type FeedbackCue } from "./feedback-audio";
import { validateCustomFeedbackClip } from "./feedback-clip";
import { captureBrowserSource, setMediaPaused, type BrowserCaptureSource } from "../media/quality";
import { loadCameraPreviews, type CameraPreview } from "../media/camera-previews";
import { prepareHostedRoomArchive, readBackup, writeBackup, type BackupMetadata, type RetainedBackupFile } from "./backup-archive";
import { NativeDomainHosting, NativeRoomHosting, roomRestoreRecovery } from "./hosting-api";
import type { RetainedFile } from "./file-store";
import { automaticVideoCodecPreference, manualVideoCodecPreference, supportsH264Receive, type BrowserVideoCodecMode, type BrowserVideoCodecPreference } from "../webrtc/video-codec";
import { preferredVideoCodecForTrack } from "../webrtc/video-codec-preflight";

const credentialKey = "piik.channel.prototype.credential";
const nameKey = "piik.channel.prototype.name";

interface RoomReading {
  reader: RoomReader;
  socket: WebSocket | null;
  ready: Promise<void>;
  history?: Promise<void>;
}

type RoomBackupMetadata = Extract<BackupMetadata, { kind: "room" }>;
type RoomHistorySource =
  | { kind: "copy"; stage: BrowserRoomStage }
  | { kind: "restore"; archive: Blob; stage?: BrowserRoomStage; owner?: {
      current(): void; native?: Pick<NativeRoomHosting, "restore">;
    } };

interface ScreenWatch {
  playbackError?: ScreenPlaybackError;
  helperSessionId?: string;
  retry?: { controller: AbortController; available: () => boolean };
  controller: AbortController;
  operation?: Promise<void>;
}

/**
 * What this page intends toward one watch source or screen publication: to follow it once it can, to follow it, or
 * to stay away. The confirmed subscription stays the room's, read from its snapshot, and player readiness stays Stage's.
 *
 * A change of state replaces the record's object and a change of a field writes in place. Code that awaits and then
 * asks whether the record it started from is still the current one compares objects, and relies on this.
 */
interface SourceIntent {
  roomId: string;
  /** The route this page's person chose by a switch that succeeded. A named successor starts with its predecessor's. */
  preference?: WatchMode;
  /** The routes this page took by itself for the source. While it has any, the page chooses, not the person. */
  routes?: Set<WatchMode>;
}
/**
 * A successor the room named waits until this page follows it, carrying the source it replaces and the mode this page
 * received that one by. A source this page left stays left until the room no longer names it or a successor of it.
 */
type WaitingSource = SourceIntent & { state: "waiting"; predecessor: { kind: "watch" | "screen"; id: string }; priorMode: WatchMode; browser: boolean };
type Intent = WaitingSource | SourceIntent & { state: "followed" | "left" };

async function waitForDisplaySurface(track: MediaStreamTrack, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (track.readyState !== "live") throw new Error("capture_unavailable");
  const complete = debugOperation("capture", "display-unmute");
  const listeners = new AbortController();
  try {
    await new Promise<void>((resolve, reject) => {
      track.addEventListener("unmute", () => resolve(), { signal: listeners.signal });
      track.addEventListener("ended", () => reject(new Error("capture_unavailable")), { signal: listeners.signal });
      signal.addEventListener("abort", () => reject(signal.reason), { signal: listeners.signal });
    });
    complete("available");
  } catch (error) {
    complete(signal.aborted ? "cancelled" : "failed", {}, error);
    throw error;
  } finally { listeners.abort(); }
}

function captureSource(track: MediaStreamTrack | undefined, camera = false): ScreenSource {
  const label = track?.label?.trim() ?? "";
  // Chromium DeviceName exposes DesktopMediaID or a generated tab token, not a content title.
  // chrome/browser/media/webrtc/desktop_capture_devices_util.cc (DeviceName).
  if (!camera && (/^(?:screen|window):-?\d+:-?\d+(?::s)?$/.test(label)
    || /^(?:current-)?web-contents-media-stream:\/\/[A-F0-9]{32}$/.test(label))) return { kind: "screen", name: null };
  let name = "";
  for (const character of label) {
    if (name.length + character.length > MAX_NAME_UNITS) break;
    name += character;
  }
  return { kind: camera ? "camera" : "screen", name: name || null };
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

function captureCodec(name: string) {
  const codec = nativeVideoCodecSchema.safeParse(name);
  if (!codec.success) throw new Error("capture_codec_unsupported");
  return codec.data;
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

/** The live browser endpoint owns captures and reconnects; browsing owns neither. */
export class ChannelSession {
  constructor(account?: ChannelAccount) {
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
    interactionsByRoom: new Map(),
    publicationReactions: new Map(),
    ...this.voicePreferences,
    voicePlaybackByUser: new Map(),
    listeningVolume: readRoomPreferences("voiceListeningVolume"),
    feedbackSound: readRoomPreferences("feedbackSound"),
    appConnected: false,
    forwardingLimit: -1,
    ownedScreens: new Set(),
    nativeShares: [],
    localScreens: new Set(),
    state: null, sessionId: null, self: null, profiles: new Map(), connection: "connecting", messagesByRoom: {}, historyChangesByRoom: {}, historyByRoom: {}, readByRoom: {},
    streams: new Map(), screenInputs: new Map(), inputChannels: new Map(), remoteControls: new Map(), error: null, roomOpenFailures: new Map(), siteURL: null, pending: new Set(),
    receiveStage: id => this.media.receiveStage(id, this.watching.has(id)
      || this.view.pending.has(`watch:${id}`) && this.intents.get(id)?.state !== "left"),
  };
  private listeners = new Set<() => void>();
  private profileLoads = new Map<string, Promise<void>>();
  private missingProfiles = new Set<string>();
  private readonly readMarkers = new RoomReadMarkers();
  private socket: WebSocket | null = null;
  private forwardingBudget: ReturnType<ChannelConversation["forwardingBudget"]>;
  private roomSnapshot: ChannelSnapshot | undefined;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private closed = true;
  private provisionalCreator = false;
  private releaseDebug?: () => void;
  private feedbackAudio = new FeedbackAudio();
  private feedbackImports = new Map<FeedbackCue, symbol>();
  private reactionNonce = 0;
  private credential = stored(credentialKey) ?? undefined;
  private ownerBootstrap = ownerBootstrapFromLocation();
  private roomId = selectedRoom();
  private requests = new Map<string, {
    kind: ChannelCommand["type"]; roomId?: string; bindingId?: string;
    writerResult?: ConversationReply["record"]["type"]; seekAfter?: number;
    resolve(): void; reject(error: Error): void; result?: (event: ChannelReply) => void;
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
  private localNativeEndpoints = new Set<string>();
  private watching = new Map<string, ScreenWatch>();
  private historyOwner: string | undefined;
  private readers = new Map<string, RoomReader>();
  private readings = new Map<string, RoomReading>();
  private get reading(): RoomReading | undefined { return this.readings.get(this.roomId); }
  private readingRooms = new Set<string>();
  private outgoingMessages = new Map<string, {
    bindingId: string; content: string; files: PreparedFile[]; command: Extract<ChannelCommand, { type: "chat" }>;
  }>();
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
  private readonly intents = new Map<string, Intent>();
  private local = new Map<string, { admitted: boolean; roomId: string; kind: "screen" | "voice"; stream: MediaStream; microphone?: MicrophoneInput; audio?: HostAudio; camera?: boolean }>();
  private readonly voice = new VoiceParticipation({
    local: this.local,
    view: () => this.view,
    snapshot: () => this.roomSnapshot,
    lifetime: () => this.captureLifetime.signal,
    action: (key, work, reportError) => this.action(key, work, reportError),
    request: (command, signal) => this.request(command, undefined, undefined, { signal }),
    send: command => this.send(command),
    write: command => this.write(command),
    unpublishMissing: (state, scope) => this.unpublishMissing(state, scope),
    publish: (roomId, stream, microphone, publicationId, signal) => this.publish("voice", roomId, stream, { microphone, publicationId, signal }),
    retire: id => this.retireCapture(id),
    refresh: () => this.refreshActivity(),
    levels: roomId => this.media.voiceActivity(roomId),
    preferences: () => this.voicePreferences,
    savePreferences: preferences => {
      this.voicePreferences = { ...this.voicePreferences, ...preferences };
      this.patch({});
      saveRoomPreferences(preferences);
    },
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
  private media = new ChannelMedia(command => this.send(command), (streams, screenInputs) => {
    for (const id of streams.keys()) {
      const watch = this.watching.get(id);
      if (watch) delete watch.playbackError;
    }
    this.patch({ streams, screenInputs });
  },
    (peer, kind, data) => kind === "chunk" ? this.delivery.chunk(peer, data as Uint8Array) : this.delivery.control(peer, data as string),
    (peer, ready) => { this.delivery.lane(peer, ready); this.attachments.peerState(peer); }, peer => { this.delivery.lane(peer, false); this.attachments.peerState(peer); },
    (pair, channel) => this.input.setChannel(pair, channel), { target: () => this.view.screenBufferTargetMs,
      isLocalScreen: id => this.view.localScreens.has(id),
      changed: screenBufferStatus => { if (screenBufferStatus !== this.view.screenBufferStatus) this.patch({ screenBufferStatus }); } });
  private delivery: ByteDelivery = new ByteDelivery({
    send: (peer, kind, data, labels) => this.media.sendData(peer, kind, data, labels),
    drop: (peer, label) => this.media.cancelChunks(peer, label),
  }, {
    read: (key, offset, length) => this.attachments.read(key, offset, length),
    write: (key, offset, bytes) => this.attachments.write(key, offset, bytes),
    complete: key => this.attachments.complete(key),
    failed: (key, code) => this.attachments.failed(key, code),
  });
  readonly attachments = new ChannelAttachments(command => this.request(command), this.delivery,
    key => messageRemoved(this.readers.get(key.roomId)?.history.changes, key.messageSeq),
    () => this.conversation.fileAvailabilityLimit(),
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
      if (!summary || summary.version === user.version) profiles.set(user.id, user);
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
  screenPresentation: ChannelActions["screenPresentation"] = (flowId, stream, state, playbackError) => {
    this.media.screenPresentation(flowId, stream, state, playbackError === undefined ? undefined : id => {
      const watch = this.watching.get(id);
      if (watch && !watch.retry && !this.view.localScreens.has(id)) watch.playbackError = playbackError;
    });
  };
  setQuality = (profile: QualityProfile): void => {
    if (!supportsCaptureProfile(profile)) throw new Error("capture_quality_unsupported");
    savePreferredQuality(profile);
    this.patch({ quality: profile });
  };
  setEncodingExecution = (encodingExecution: EncodingExecution): void => { this.patch({ encodingExecution }); };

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
    const ownedScreens = new Set(this.app?.screens);
    const pending = new Set(this.pendingActions);
    for (const stage of this.stages.values()) for (const share of stage.screens.values()) {
      ownedScreens.add(share.id);
      if (share.audioChange) pending.add(`source-audio:${share.id}`);
      if (share.microphoneChange?.current()) pending.add(`source-microphone:${share.id}`);
      if (share.qualityEdit?.current()) pending.add(`quality:${share.id}`);
    }
    for (const [id, capture] of this.local) if (capture.kind === "screen") ownedScreens.add(id);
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
      hostingRestoreFailure: this.hosting.restoreFailure, pending, errorRoomId, waitingWatchPages: new Set([...this.waitingSources()].map(([id]) => id)), watchPlayers: new Map(this.watchPlayers()), pagePlayer: this.app?.pagePlayer ?? false, appConnected: this.app?.connected ?? false,
      appPort: this.app?.connected ? this.app.port : undefined,
      canManageSiteAddress: this.app?.connected === true && this.app.canManageSiteAddress,
      backgroundVoiceShortcuts: this.app?.connected ? this.app.backgroundVoiceShortcuts : undefined,
      externalScreenInputAvailable: this.app?.connected === true && this.app.externalScreenInputAvailable, ownedScreens, localScreens, remoteControls };
    for (const listener of this.listeners) listener();
  }

  start = (): void => {
    if (this.closed) this.connect();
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
  previewFeedbackSound = (cue?: FeedbackCue): void => { this.feedbackAudio.preview(cue); };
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

  private playFeedback(roomId: string, event: RoomInteraction): void {
    const self = this.view.self?.id;
    if (this.closed || !self || !this.view.feedbackSound.enabled) return;
    const popout = this.conversationPopout;
    const popoutFocused = popout?.roomId === roomId && isDocumentActive(popout.document);
    if (event.payload.kind === "chat") {
      if (event.messageSeq !== undefined && event.messageSeq <= (this.view.readByRoom[roomId] ?? 0)) return;
      if (!popoutFocused && !isDocumentActive(document) && event.sender.peerId !== self) this.feedbackAudio.play("message");
      return;
    }
    if ((document.hidden && !popoutFocused) || !isThrow(event.payload.reaction)) return;
    const target = event.contentTarget;
    const recipient = target ? "messageSeq" in target
      ? this.readers.get(roomId)?.history.messages?.find(message => message.seq === target.messageSeq && message.id === target.messageId)?.userId
      : this.view.state?.publications.find(source => source.id === target.publicationId)?.userId
      : event.payload.targetPeerId ?? event.sender.peerId;
    if (event.sender.peerId === self || recipient === self) this.feedbackAudio.play("throw");
  }

  private connect(acceptWelcome?: (event: Extract<ChannelEvent, { type: "welcome" }>) => string | undefined, newIdentity = false): void {
    if (this.closed) {
      this.closed = false;
      this.releasePreferenceListener = subscribeRoomPreferences(() => this.applyFeedbackSound(readRoomPreferences("feedbackSound")));
      if (typeof window !== "undefined") this.patch({ feedbackSound: readRoomPreferences("feedbackSound") });
      this.feedbackAudio.configure(this.view.feedbackSound);
    }
    this.releaseDebug ??= registerDebugCollector("channel", () => {
      const { state, sessionId } = this.view;
      if (!state || !sessionId) return;
      debugSample("channel", "media-snapshot", () => ({ sessionId, connection: this.view.connection,
        appControlReady: this.app?.connected ?? false, nativeSessionIds: [...this.localNativeEndpoints],
        nativePublicationIds: [...(this.app?.screens ?? [])],
        watchActivities: state.watchActivities.map(activity => {
          const stage = this.stages.get(activity.roomId);
          const player = stage?.watch(activity.id), candidate = stage?.candidate(activity.id);
          const plan = state.watchBytes.find(value => value.activityId === activity.id);
          return { activityId: activity.id, sourceKind: activity.source.kind, byteFormat: activity.byteSource?.format ?? null,
            directMediaAvailable: activity.source.kind === "media" || !!activity.source.mediaUrl,
            timeline: activity.playback.timeline, waitingForReplacement: !!this.waitingFor(activity.id),
            subscriptionMode: state.watchSubscriptions.find(value => value.id === activity.id)?.mode ?? null,
            peerPlan: plan ? { receiving: plan.receiving, hasUpstream: plan.upstream !== null } : null,
            player: player?.diagnosticState ?? null,
            preparingPlayer: candidate && candidate !== player ? candidate.diagnosticState : null };
        }),
        screenWatches: [...this.watching].map(([publicationId, watch]) => ({ publicationId, helperSessionId: watch.helperSessionId ?? null,
          helperOnline: watch.helperSessionId ? state.sessions.some(endpoint => endpoint.id === watch.helperSessionId && endpoint.online) : null })),
        subscriptions: state.subscriptions,
        publications: state.publications.map(({ id, roomId, sessionId, kind }) => ({ id, roomId, sessionId, kind })),
        rooms: state.channel.rooms.filter(room => can(room, "read")).map(room => ({ roomId: room.id, bindingId: room.delivery?.bindingId ?? null })),
        pairs: state.pairs.map(({ id, peerId, rooms, incoming, outgoing }) => ({ pairId: id, peerId, rooms, incoming, outgoing })),
      }));
    });
    const url = new URL("/prototype/channel", location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url);
    const decoder = new ChannelEventDecoder();
    const credential = newIdentity ? undefined : this.credential;
    let sentBootstrap: OwnerBootstrap | undefined;
    this.socket = socket;
    this.patch({ connection: this.view.sessionId ? "reconnecting" : "connecting" });
    socket.onopen = async () => {
      try {
        await this.conversation.initialize();
        if (this.socket !== socket || this.closed) return;
        sentBootstrap = newIdentity ? undefined : this.ownerBootstrap;
        this.write({ type: "join", ...PRODUCT_VERSION, canUsePeerTransport: typeof RTCPeerConnection === "function", name: stored(nameKey) ?? "", credential, ownerKey: sentBootstrap?.key, sessionId: this.view.sessionId ?? undefined });
      } catch (error) {
        if (this.socket === socket && !this.closed) {
          this.closeConnection();
          this.patch({ error: error instanceof Error ? error.message : "room_runtime_unavailable" });
        }
      }
    };
    socket.onmessage = ({ data }) => {
      if (this.socket !== socket) return;
      try {
        const text = String(data), wireBytes = new TextEncoder().encode(text).byteLength;
        if (wireBytes > CHANNEL_EVENT_BYTES) throw new Error("Channel event exceeds frame limit");
        const raw = JSON.parse(text);
        checkDomainVersion(raw, PRODUCT_VERSION);
        const event = decoder.decode(raw, wireBytes);
        if (!event) return;
        if (event.type === "welcome") {
          const restored = sentBootstrap?.restoredOwner;
          if (restored && (event.state.channel.id !== restored.domainId || event.state.channel.ownerId !== restored.userId
            || event.state.sessions.find(value => value.id === event.sessionId)?.userId !== restored.userId)) {
            this.closeConnection();
            this.patch({ error: "domain_restored_connection_failed" });
            return;
          }
          const skipRoom = acceptWelcome?.(event);
          const bootstrap = sentBootstrap;
          acceptWelcome = undefined;
          sentBootstrap = undefined;
          this.receive(event, skipRoom, bootstrap);
        } else this.receive(event);
      } catch (error) {
        if (error instanceof DomainVersionMismatch) {
          this.closeConnection();
          this.patch({ error: error.update === "participant" ? "page_update_required" : "domain_update_required" });
          return;
        }
        this.patch({ error: "invalid_response" });
        // Later frames may omit pictures; recovery must start with a complete Welcome.
        socket.close();
      }
    };
    socket.onclose = () => {
      socket.onmessage = null; // Retire this socket's picture decoder.
      if (this.socket !== socket || this.closed) return;
      this.socket = null;
      this.rejectRequests("disconnected");
      const state = this.view.state;
      this.patch({ connection: "reconnecting", state: state ? withoutRoomPictures(state) : null });
      this.beginRecovery();
      // Spread the retries of everyone a restarting site dropped at the same instant
      // (RFC 6455 section 7.2.3). No later than the second it has always been.
      this.retry = setTimeout(() => { this.retry = null; this.connect(acceptWelcome); }, 500 + Math.random() * 500);
    };
    socket.onerror = () => { /* The close event owns retry. */ };
  }

  private receive(event: ChannelEvent, skipRestoreRoom?: string, bootstrap?: OwnerBootstrap): void {
    if (event.type === "welcome") {
      const resumed = this.view.sessionId === event.sessionId;
      if (this.view.sessionId && !resumed) this.releaseSessionResources();
      const identityKey = JSON.stringify([event.state.channel.id, event.selfProfile.id]);
      if (this.historyOwner !== undefined && this.historyOwner !== identityKey) this.releaseApp();
      if (!resumed) this.hosting.release();
      this.credential = event.credential;
      const saved = !this.provisionalCreator && stored(credentialKey, event.credential) === event.credential;
      const owner = event.state.sessions.find(session => session.id === event.sessionId)?.userId === event.state.channel.ownerId;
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
      this.profileLoads.clear(); this.missingProfiles.clear();
      const forwardingLimit = resumed ? this.view.forwardingLimit : readRoomPreferences("forwardingLimitByIdentity")[identityKey] ?? -1;
      this.forwardingBudget ??= this.conversation.forwardingBudget();
      if (resumed) this.forwardingBudget?.reconnected();
      if (this.historyOwner !== undefined && this.historyOwner !== identityKey) {
        this.clearReadings();
        const removed = [...this.readers.keys()];
        this.readers.clear();
        this.patch({ ...this.historyView(removed), readByRoom: {}, voicePlaybackByUser: new Map(), publicationReactions: new Map() });
      }
      this.historyOwner = identityKey;
      this.patch({ sessionId: event.sessionId, self: event.selfProfile, profiles: new Map([[event.selfProfile.id, event.selfProfile]]), connection: "connected", error: null, siteURL: this.siteURL(event.state), forwardingLimit });
      for (const room of event.state.channel.rooms) if (room.reading) this.readingRooms.add(room.id);
      for (const stage of this.stages.values()) stage.retireJoiningCandidates();
      this.applyState(event.state, true);
      void this.syncAppWatching(resumed);
      void this.resumeWatches();
      const socket = this.socket, current = () => this.socket === socket && this.view.sessionId === event.sessionId && !this.closed;
      void this.hosting.restore(event.sessionId, current, skipRestoreRoom);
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
        if (result.type === "error") {
          if (roomId !== undefined) this.readings.get(roomId)?.reader.undelivered(requestId);
          else for (const { reader } of this.readings.values()) {
            if (!reader.hasPendingInteraction(requestId)) continue;
            reader.undelivered(requestId);
            break;
          }
        }
        return;
      }
      if (roomId !== undefined && request.roomId !== roomId) return;
      // Only the writer confirms its conversation command.
      if (request.writerResult && result.type !== "error") return;
      this.retireRequest(requestId);
      if (result.type === "error") request.reject(new ChannelCommandRejected(result.code));
      else if (result.type === "unknown_outcome") request.reject(new Error("unknown_outcome"));
      else { request.result?.(result); request.resolve(); }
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
    // Keep room facts independently of the current view.
    this.roomSnapshot = withoutRoomPictures(state);
    for (const [roomId, stage] of this.stages) {
      stage.updateAvailability(state.channel.rooms.some(room => room.id === roomId && can(room, "read") && room.available));
      if (stage.empty && !state.channel.rooms.some(room => room.id === roomId)) this.stages.delete(roomId);
    }
    for (const id of this.localNativeEndpoints) if (!state.sessions.some(endpoint => endpoint.id === id)) this.localNativeEndpoints.delete(id);
    const previousRooms = previous?.channel.rooms;
    // A room writer can resume while this endpoint's channel socket stays connected.
    for (const activity of state.watchActivities) {
      if (this.watchPlayer(activity.id) || this.waitingFor(activity.id)) continue;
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
    const userId = state.sessions.find(session => session.id === sessionId)?.userId;
    // Native can resume or replace its Domain endpoint while App control stays connected.
    const refreshHelper = !restoring && this.app?.connected
      && state.sessions.some(endpoint => endpoint.userId === userId && endpoint.online
        && !previous?.sessions.some(prior => prior.id === endpoint.id && prior.online)
        && [...this.watching.values()].some(({ helperSessionId }) => helperSessionId
          && (helperSessionId === endpoint.id || !state.sessions.some(other => other.id === helperSessionId && other.online))));
    const readByRoom = this.readMarkers.project(state.channel.id, userId, state.channel.rooms);
    for (const [id, capture] of this.local) {
      if (capture.admitted && !state.publications.some(publication => publication.id === id)) {
        const { roomId } = capture;
        this.stages.get(roomId)?.screenRemoved(id);
        this.retireCapture(id);
      }
    }
    this.voice.update(state);
    for (const publication of state.publications) if (publication.kind === "screen") {
      const local = this.local.get(publication.id);
      if (local) {
        const paused = this.stages.get(publication.roomId)?.screens.get(publication.id)?.paused ?? publication.paused;
        setMediaPaused(local.stream, paused);
        if (local.audio) setMediaPaused(local.audio.sourceStream, paused);
      }
    }
    const canFollow = (roomId: string) => state.channel.rooms.some(room => room.id === roomId && can(room, "read") && room.available);
    // A room names a predecessor only in the snapshot of a viewer that watched it, until that viewer joins or
    // declines the successor, so a named successor is followed unless this page holds, opens or declined it.
    // A named predecessor never returns: a declined source that is neither present nor named is settled.
    for (const [id, { roomId, state: kind }] of this.intents) {
      if (kind === "left" && canFollow(roomId) && !state.watchActivities.some(next => next.id === id || next.predecessor?.id === id)
        && !state.publications.some(next => next.id === id || next.kind === "screen" && next.predecessor?.id === id)) this.unleave(id);
    }
    const left = (id: string) => this.intents.get(id)?.state === "left";
    const declined = (next: { id: string; predecessor?: { id: string } }) => left(next.id) || !!next.predecessor && left(next.predecessor.id);
    const nextScreens = state.publications.filter(next => next.kind === "screen" && next.predecessor && canFollow(next.roomId) && !declined(next)
      && !this.watching.has(next.id) && !state.subscriptions.includes(next.id));
    const nextWatches = state.watchActivities.filter(next => next.predecessor && canFollow(next.roomId) && !declined(next)
      && !this.watchPlayer(next.id) && !this.pendingWatchPlayer(next.id) && !this.waitingFor(next.id)
      && !state.watchSubscriptions.some(sub => sub.id === next.id));
    for (const next of nextWatches) {
      const predecessor = next.predecessor!;
      // The receiving method is the person's choice: carry it from the source this page watched, through any successor still pending.
      const prior = [...this.waitingSources()].find(([id, waiting]) => id === predecessor.id || waiting.predecessor.id === predecessor.id)?.[1];
      const source = this.intents.get(predecessor.id);
      const preference = prior ? prior.preference : source?.routes ? undefined : source?.preference;
      const priorMode = prior?.priorMode ?? previous?.watchSubscriptions.find(sub => sub.id === predecessor.id)?.mode ?? "direct";
      // A successor starts with no routes of its own, after the sources already waiting.
      this.intents.delete(next.id);
      this.intents.set(next.id, { roomId: next.roomId, state: "waiting", preference, predecessor, priorMode, browser: canWatchInBrowser(next.source) });
    }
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
    for (const stage of this.stages.values()) stage.reconcileWatches(this.roomSnapshot, previous, restoring,
      id => { void this.stopWatchResource(id, "provider-session-ended").catch(() => {}); });
    const visible = this.projectActivity(state);
    const sameChannel = !previous || previous.channel.id === state.channel.id;
    if (!sameChannel) this.clearReadings();
    const canRead = (id: string) => sameChannel && state.channel.rooms.some(room => room.id === id && can(room, "read"));
    const freshBindings = new Set(state.channel.rooms.filter(room => room.delivery
      && previousRooms?.find(previous => previous.id === room.id)?.delivery?.bindingId !== room.delivery.bindingId).map(room => room.id));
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
      const bindingId = state.channel.rooms.find(room => room.id === id)?.delivery?.bindingId;
      if (!canRead(id) || (bindingId && bindingId !== attempt.bindingId)) this.outgoingMessages.delete(id);
    }
    let invalidated: Map<string, ChannelUser> | undefined;
    for (const summary of state.users) {
      const cached = this.view.profiles.get(summary.id);
      if (cached && cached.version !== summary.version) {
        invalidated ??= new Map(this.view.profiles);
        invalidated.delete(summary.id);
      }
    }
    const profiles = invalidated ?? this.view.profiles;
    this.patch({ state: visible, profiles, self: userId ? userProfile(state, profiles, userId) ?? null : null, readByRoom,
      siteURL: this.siteURL(state),
      voicePlaybackByUser: sameChannel ? new Map([...this.view.voicePlaybackByUser].filter(([id]) => state.users.some(user => user.id === id))) : new Map(),
      ...this.historyView(dropped),
      publicationReactions: new Map([...this.view.publicationReactions].filter(([id]) => state.publications.some(publication => publication.id === id
        && canRead(publication.roomId) && !freshBindings.has(publication.roomId)))),
    });
    for (const [id, waiting] of this.waitingSources()) {
      const next = state.watchActivities.find(activity => activity.id === id);
      const joined = state.watchSubscriptions.some(sub => sub.id === id);
      const player = this.watchPlayer(id);
      if (!next || !canFollow(waiting.roomId) || (!joined && previous?.watchSubscriptions.some(sub => sub.id === id))
        || waiting.browser && joined && player) {
        this.stopWaiting(id, waiting);
        this.patch({});
        continue;
      }
      if (nextWatches.includes(next) || restoring && !player && (waiting.browser || !joined)) {
        const socket = this.socket;
        const opening = waiting.browser ? this.openWatchVideo(id, waiting.preference, true) : this.request({ type: "join_watch", roomId: waiting.roomId, id, mode: "direct" }, undefined, waiting.roomId);
        void opening.catch(error => {
          // The activity is gone: nothing to decline, and this record keeps the receiving method for the successor the room names next.
          if (error instanceof Error && error.message === "watch_unavailable") return;
          if (this.socket === socket && this.intents.get(id) === waiting) {
            this.declineSuccessor(waiting.roomId, { kind: "watch", id });
            this.patch({});
          }
        });
      }
      if (waiting.browser || !joined || !next.byteSource || player || this.pendingWatchPlayer(id)) continue;
      const before = previous?.watchActivities.find(activity => activity.id === id);
      if (before?.byteSource && previous?.watchSubscriptions.some(sub => sub.id === id)) continue;
      if (waiting.priorMode === "peer" || !(this.view.pagePlayer && originalWatchURL(next.source)) || next.playback.timeline === "program") {
        if (waiting.preference === "peer") void this.openWatchVideo(id, "peer", true).catch(() => {});
        else {
          this.takeRoute(id, waiting.roomId, "peer");
          void this.action(`watch-video:${id}`, () => this.joinWatchRoute(id, "peer")).catch(() => {});
        }
      }
    }
    for (const [id, follow] of this.intents) {
      const player = this.watchPlayer(id);
      if (player) { if (follow.routes) void this.followWatchFailure(id, player); }
      else if (!state.watchActivities.some(activity => activity.id === id)) {
        // The source is gone and nothing plays it: a followed record ends. One the page left stays until the room
        // names neither it nor a successor, and takes no routes further.
        if (follow.state === "followed") this.intents.delete(id);
        else delete follow.routes;
      }
    }
    for (const next of nextScreens) {
      const socket = this.socket;
      void this.openScreenWatch(next.id, next.roomId, undefined, true).catch(() => {
        if (this.socket === socket && !this.watching.has(next.id)) this.declineSuccessor(next.roomId, { kind: "screen", id: next.id });
      });
    }
    const historyProfiles = [...this.readers.values()].flatMap(reader => historyProfileIds(reader.history.messages ?? []));
    void this.loadProfiles([...state.users.map(user => user.id), ...historyProfiles]).catch(() => {});
    if (refreshHelper) void this.syncAppWatching(true);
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
      if (publication.sessionId !== this.view.sessionId || publication.kind !== "screen" || !this.local.has(publication.id)) continue;
      const share = this.stages.get(publication.roomId)?.screens.get(publication.id);
      if (share?.paused !== undefined && share.paused !== publication.paused)
        this.write({ type: "set_paused", publicationId: publication.id, paused: share.paused });
    }
    this.voice.reconcile(state);
  }

  /** Withdraws this session's publications that no local capture carries, only in one room and kind when given. */
  private unpublishMissing(state: ChannelSnapshot, scope?: { roomId: string; kind: "screen" | "voice" }): void {
    for (const publication of state.publications) {
      if (publication.sessionId !== this.view.sessionId || this.local.has(publication.id)
        || scope && (publication.roomId !== scope.roomId || publication.kind !== scope.kind)) continue;
      this.write({ type: "unpublish", publicationId: publication.id });
    }
  }

  private applyForwarding(sessionId: string, state: ChannelSnapshot, userId: string | undefined): void {
    const limit = this.view.forwardingLimit;
    const result = userId && this.forwardingBudget
      ? JSON.parse(this.forwardingBudget.apply(limit < 0 ? undefined : limit, sessionId, userId, JSON.stringify(state))) as {
        snapshot: Pick<ChannelSnapshot, "watchBytes" | "pairs" | "files">;
        commands: ChannelCommand[];
        capacity: (ChannelCommand & { requestId: string })[];
      } : { snapshot: state, commands: [], capacity: [] };
    const { pairs, files, watchBytes } = result.snapshot;
    this.delivery.update(sessionId, watchBytes, pairs);
    this.media.update(sessionId, { ...state, pairs });
    if (userId) this.attachments.update(sessionId, { domainId: state.channel.id, userId }, files, state.channel.rooms);
    else this.attachments.reset();
    for (const update of result.capacity) this.write(update);
    for (const command of result.commands) this.send(command);
    this.restoreNativePreviews();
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
      if (this.watching.has(id) || this.pendingActions.has(`watch:${id}`) || this.intents.get(id)?.state === "left") continue;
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

  private async request(command: ChannelCommand, result?: (event: ChannelReply) => void, roomId = this.commandRoom(command), options: {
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
    if (conversation && (!expectedBinding || this.conversationBinding(roomId) !== expectedBinding)) throw new Error("room_unavailable");
    const tracksRoomBinding = command.type === "browse" || command.type === "room_topology";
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
      // Conversation includes image upload and its host-confirmed response.
      timer = setTimeout(() => { this.retireRequest(requestId); reject(new Error("request_timeout")); }, conversation || command.type === "profiles" ? 30000 : 10000);
      this.requests.set(requestId, { resolve, reject, roomId, kind: command.type, writerResult: conversation?.result,
        result: event => {
          try {
            if (!conversation && !acceptsChannelReply(command, event)) throw new Error("invalid_response");
            if (event.type === "profiles") this.mergeProfiles(event.profiles);
            result?.(event);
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

  private applyPublicationReactionSnapshot(roomId: string, snapshot: import("./protocol").PublicationReactionSnapshot): void {
    if (!this.view.state?.publications.some(publication => publication.id === snapshot.publicationId && publication.roomId === roomId)) return;
    const previous = this.view.publicationReactions.get(snapshot.publicationId);
    if (previous && previous.revision >= snapshot.revision) return;
    this.patch({ publicationReactions: new Map(this.view.publicationReactions).set(snapshot.publicationId, snapshot) });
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
      publicationReactions: snapshot => this.applyPublicationReactionSnapshot(id, snapshot),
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
    this.nativeShares.clear();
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
            this.nativeShares.clear();
            for (const stage of this.stages.values()) {
              for (const id of stage.screens.keys()) stage.forgetInactiveScreen(id);
            }
            this.patch({ remoteControls: new Map() });
            void this.syncAppWatching();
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
            this.stages.get(roomId)?.screenRemoved(previousPublicationId);
            this.retireWatch(previousPublicationId);
            capture.share = { ...capture.share, id: publicationId, qualityEdit: undefined, audioChange: undefined, microphoneChange: undefined, requestedAudioBitrate: undefined };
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
            if (event.state === "prepared") void this.commitExternalScreen(app, event).catch(() => {});
            if (event.state === "closed") this.forgetInactiveScreen(event.publicationId);
            this.patch({});
          },
          canReceiveVoiceShortcut: () => this.app === app && this.view.connection === "connected" && this.voice.joined(),
          onPreparationChanged: () => {
            if (this.app === app) this.publishNativePreparation();
          },
        });
        this.app = app;
      }
    }
    const app = this.app;
    await app.waitReady(signal);
    if (this.app !== app || this.closed) throw new DOMException("App connection cancelled", "AbortError");
    this.patch({});
    void this.syncAppWatching();
    return app;
  }

  activateApp = (verifiedHealth?: unknown, signal?: AbortSignal): Promise<void> => {
    if (this.closed || this.view.connection !== "connected") return Promise.reject(new Error("disconnected"));
    return this.action("app", async () => { await this.connectApp(signal, verifiedHealth); }, false);
  };

  private rememberLocalEndpoint(app: ChannelApp, sessionId: string): void {
    if (this.app !== app || !app.connected || this.closed || this.localNativeEndpoints.has(sessionId)
      || !this.view.state?.sessions.some(endpoint => endpoint.id === sessionId)) return;
    // This is a source-location fact, not a capture grant. Another page's
    // capture can outlive our App control socket; only endpoint retirement clears it.
    this.localNativeEndpoints.add(sessionId);
    this.patch({});
    this.media.refreshScreenBufferTarget();
  }

  private async syncAppWatching(resync = false): Promise<void> {
    if (this.closed || this.view.connection !== "connected") return;
    const watches = [...this.watching].filter(([id, watch]) => !this.local.has(id) && !watch.retry && !this.pendingActions.has(`watch:${id}`));
    if (!watches.length) return;
    const socket = this.socket, sessionId = this.view.sessionId;
    const app = this.app?.connected ? this.app : undefined;
    let helperSessionId: string | undefined;
    if (app) {
      try { helperSessionId = (await app.describeHosting()).sessionId; }
      catch { return; }
    }
    if (this.closed || this.view.connection !== "connected" || this.socket !== socket
      || this.view.sessionId !== sessionId || (this.app?.connected ? this.app : undefined) !== app) return;
    if (app && helperSessionId) this.rememberLocalEndpoint(app, helperSessionId);
    // Cached placement hints are not authority acknowledgements after recovery.
    for (const [publicationId, watch] of watches) {
      if (this.watching.get(publicationId) !== watch || watch.retry
        || this.pendingActions.has(`watch:${publicationId}`) || !resync && watch.helperSessionId === helperSessionId) continue;
      watch.helperSessionId = helperSessionId;
      // Assistance changes route placement; failure must not withdraw the watch.
      void this.request({ type: "subscribe", publicationId, enabled: true, helperSessionId }).then(() => {
        if (helperSessionId) debugEvent("channel", "watch-helper-accepted", { publicationId });
      }, error => {
        if (helperSessionId) debugEvent("channel", "watch-helper-request-failed", {
          publicationId,
          reason: error instanceof ChannelCommandRejected && error.message === "helper_unavailable" ? "helper_unavailable" : "request_failed",
        });
      });
    }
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
      const code = error instanceof DOMException ? error.name : error instanceof Error ? error.message : "operation_failed";
      if (this.socket === socket && code !== "AbortError" && ownsError()) this.patch({ error: code });
    };
  }

  browse = (roomId: string): void => {
    this.roomId = roomId;
    const wanted = this.wantedReadings();
    for (const [id, { reader }] of this.readings) if (!wanted.has(id)) reader.close();
    this.browseRooms();
  };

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
    for (const [, waiting] of this.waitingSources()) rooms.add(waiting.roomId);
    for (const [, player] of this.watchPlayers()) rooms.add(player.roomId);
    return rooms;
  }

  private browseRooms(): void {
    if (this.view.connection !== "connected") return;
    const wanted = this.wantedReadings();
    for (const [id, reading] of this.readings) {
      const room = this.view.state?.channel.rooms.find(room => room.id === id);
      if (!room || !can(room, "read") || !room.available || room.delivery?.bindingId !== reading.reader.bindingId || reading.socket !== this.socket && !wanted.has(id)) {
        reading.reader.close(); this.readings.delete(id);
      }
    }
    for (const id of wanted) {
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
      void current.ready.then(() => {
        if (this.readings.get(id) !== current || this.socket !== current.socket || !this.wantedReadings().has(id)) return;
        this.retireReadings();
        if (this.view.self && this.conversationBinding(id) === current.reader.bindingId) current.reader.admit(this.view.self.id);
        if (this.roomId !== id || current.history || this.pendingActions.has(`history:${id}`)) return;
        const history = this.readers.get(id)?.history, rows = history?.messages;
        const latest = history?.paging?.atLatest !== false;
        const refresh: HistoryRefresh | undefined = rows?.length ? { from: rows[0].seq,
          through: latest ? Math.max(room.lastMessageSeq, rows.at(-1)!.seq) : rows.at(-1)!.seq, latest, window: [] } : undefined;
        let before = !latest && refresh ? refresh.through + 1 : undefined;
        current.history = this.action(`history:${id}`, async () => {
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
        void current.history.catch(() => {});
      }, error => {
        if (this.readings.get(id) === current && this.socket === current.socket && this.view.connection === "connected") {
          current.reader.close(); this.readings.delete(id);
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
      if (keep.has(id) && this.readings.has(id)) continue;
      const room = this.view.state?.channel.rooms.find(room => room.id === id);
      if (room && can(room, "read") && !room.available) continue;
      if (can(room, "read")) this.write({ type: "browse", roomId: id, active: false });
      this.readingRooms.delete(id);
    }
  }
  private clearReadings(): void {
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

  acceptInvitation = async (): Promise<string | null> => {
    const params = new URLSearchParams(location.hash.slice(1));
    const roomId = params.get("room"), key = params.get("invite");
    if (!key) return roomId || null;
    if (!roomId) return null;
    if (this.view.connection === "connected") {
      const currentInvitation = () => {
        const current = new URLSearchParams(location.hash.slice(1));
        return current.get("room") === roomId && current.get("invite") === key ? current : null;
      };
      const entry = `enter:${roomId}`;
      if (this.pendingActions.has(entry)) {
        const checkSession = this.sessionContext();
        await this.waitForState(() => !this.pendingActions.has(entry));
        checkSession();
        if (!currentInvitation()) return null;
      }
      await this.action(entry, () => this.request({ type: "enter_room", roomId, inviteKey: key }), () => !!currentInvitation());
      const current = currentInvitation();
      if (current && this.credential && stored(credentialKey) === this.credential) {
        current.delete("invite");
        const hash = current.toString();
        try {
          history.replaceState(history.state, "", location.pathname + location.search + (hash ? `#${hash}` : ""));
        } catch {
          // Admission already succeeded; an unavailable history API must not
          // turn that committed room entry into a failed operation.
        }
      }
    }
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
  });

  private async sendChat(roomId: string, text: string, files: DraftFile[], signal: AbortSignal | undefined, options: ChatOptions,
    preparation?: ChatAttachmentPreparation): Promise<void> {
    signal?.throwIfAborted();
    if (files.length && !this.view.state?.channel.rooms.find(room => room.id === roomId)?.capabilities.attachments) throw new Error("attachments_unavailable");
    const sessionId = this.view.sessionId, bindingId = this.conversationBinding(roomId);
    if (!sessionId || this.view.connection !== "connected") throw new Error("disconnected");
    if (!bindingId) throw new Error("room_unavailable");
    const draft = { text, ...structuredClone(options) }, content = JSON.stringify(draft);
    const previous = this.outgoingMessages.get(roomId);
    const retry = previous?.bindingId === bindingId && previous.content === content && previous.files.length === files.length
      && files.every((entry, index) => entry.id === previous.files[index].id && entry.file === previous.files[index].file) ? previous : undefined;
    const preparationSignal = preparation && signal ? AbortSignal.any([preparation.signal, signal]) : preparation?.signal ?? signal;
    let prepared = retry?.files ?? [];
    if (!retry && files.length) {
      const lifetime = this.abortWhenStale(() => {
        if (this.closed || this.view.sessionId !== sessionId) throw new Error("disconnected");
        if (this.conversationBinding(roomId) !== bindingId) throw new Error("room_unavailable");
      });
      const fileSignal = preparationSignal ? AbortSignal.any([preparationSignal, lifetime.signal]) : lifetime.signal;
      try {
        prepared = await this.attachments.describe(files, fileSignal, preparation?.progress);
        fileSignal.throwIfAborted();
      } finally { lifetime.dispose(); }
    }
    if (this.closed || this.view.sessionId !== sessionId) throw new Error("disconnected");
    preparationSignal?.throwIfAborted();
    if (this.conversationBinding(roomId) !== bindingId) throw new Error("room_unavailable");
    // Retry the prepared command even if its selected disk file is no longer readable.
    const attempt = retry ?? { bindingId, content, files: prepared, command: {
      type: "chat" as const, roomId, ...draft, nonce: crypto.randomUUID(), attachments: prepared.map(file => file.attachment),
      inlineImages: Object.fromEntries(prepared.flatMap(file => file.inlineImage ? [[file.id, file.inlineImage]] : [])),
    } };
    preparation?.progress(null);
    this.outgoingMessages.set(roomId, attempt);
    await this.request(attempt.command, event => {
      if (event.type === "confirmed") this.attachments.confirmed(roomId, event.message, prepared);
    }, roomId, { signal, bindingId });
    if (this.outgoingMessages.get(roomId) === attempt) this.outgoingMessages.delete(roomId);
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
  private async navigateHistory(roomId: string, before?: number): Promise<void> {
    const retired = this.readings.get(roomId)?.reader.cancelFollow();
    if (retired) await retired;
    return this.requestHistory(roomId, before);
  }
  loadMessage = async (roomId: string, seq: number): Promise<void> => {
    const retired = this.readings.get(roomId)?.reader.cancelFollow();
    if (retired) await retired;
    await this.ensureMessage(roomId, seq);
  };

  private async ensureMessage(roomId: string, seq: number, options: { signal?: AbortSignal; bindingId?: string } = {}): Promise<ChannelMessage> {
    if (!this.readers.get(roomId)?.history.messages?.some(message => message.seq === seq)) {
      await this.requestHistory(roomId, seq + 1, true, { ...options, clearError: !options.signal });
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
      if (this.view.connection !== "connected") throw new Error("disconnected");
      const bindingId = options.bindingId ?? this.conversationBinding(roomId);
      if (!bindingId) throw new Error("room_unavailable");
      await this.roomReader(roomId, bindingId).readPage({ before, replace }, options.signal);
    }, options.reportError ?? !options.signal, options);
    if (reading && !pending) reading.history = loading;
    return loading;
  }

  updateProfile = ({ name, avatar }: ProfileUpdate): Promise<void> => this.action("profile", async () => {
    await this.request({ type: "set_profile", name, avatar });
    if (name !== undefined) stored(nameKey, name.trim());
  }, false);
  updateDomain = (settings: Partial<DomainSettings>): Promise<void> => this.action("domain", () => this.request({ type: "update_domain", ...settings }), false);
  setRoomCreationPolicy = (policy: Extract<ChannelCommand, { type: "set_room_creation_policy" }>["policy"]): Promise<void> =>
    this.action("domain", () => this.request({ type: "set_room_creation_policy", policy }), false);
  private async allocateRoom(settings: RoomSettings) {
    const current = this.sessionContext(), socket = this.socket;
    const serverHosted = this.view.state!.channel.hostingMode === "hosted";
    let room: RoomSummary | undefined;
    try {
      await this.request(createRoomCommand(settings, serverHosted), event => {
        if (event.type === "room_created") room = event.room;
      });
    } catch (error) {
      if (error instanceof Error && error.message === "unknown_outcome") throw new RoomCreationInterrupted(undefined, false);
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
  createRoom = (settings: RoomSettings): Promise<string> => this.action("create-room", async () => {
    const app = this.app?.connected ? this.app : undefined;
    const current = this.sessionContext(), state = this.view.state!, self = this.view.self!;
    const { room, cancel } = await this.allocateRoom(settings);
    if (state.channel.hostingMode === "hosted") {
      try { await this.request({ type: "browse", roomId: room.id, active: true }); }
      catch { throw new RoomCreationInterrupted(room.id, true); }
      return room.id;
    }
    let creation: "reserved" | "dispatched" | "committed" = "reserved";
    try {
      current();
      if (app) {
        if (this.app !== app || !app.connected) throw new Error("app_disconnected");
        creation = "dispatched";
        const opened = await app.open({ ...settings, id: room.id });
        creation = "committed";
        current();
        await this.request({ type: "browse", roomId: opened.id, active: true });
        return opened.id;
      }
      const runtime = await loadRoomHosting();
      const policy = await runtime.createRoomPolicy({ ...settings, id: room.id, creatorId: self.id });
      current();
      const storage = await browserRoomStorage(state.channel.id, self.id);
      current();
      const host = await storage.open(policy);
      creation = "committed";
      requestBrowserRoomPersistence();
      await this.hosting.register(room.id, host, current);
      await this.request({ type: "browse", roomId: room.id, active: true });
      return room.id;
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

  private async backupOwner(roomId: string) {
    const check = this.sessionContext(), state = this.view.state!, self = this.view.self!;
    const room = state.channel.rooms.find(room => room.id === roomId), delivery = room?.delivery;
    if (!room?.available || !delivery) throw new Error("room_unavailable");
    if (room.creatorId !== self.id) throw new Error("room_host_unavailable");
    const current = () => {
      check();
      const next = this.view.state?.channel.rooms.find(room => room.id === roomId)?.delivery;
      if (next?.bindingId !== delivery.bindingId || next.hostSessionId !== delivery.hostSessionId) throw new Error("room_host_conflict");
    };
    if (state.channel.hostingMode === "hosted") {
      if (!this.credential) throw new Error("room_host_unavailable");
      const native = new NativeRoomHosting("/prototype/channel/rooms", { Authorization: `Bearer ${this.credential}` });
      return { current, native: { snapshot: (signal?: AbortSignal) => native.snapshot(roomId, signal), restore: (blob: Blob) => native.restore(blob, roomId) } };
    }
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
      const native = new NativeRoomHosting("/prototype/channel/rooms", { Authorization: `Bearer ${this.credential}` }, "/prototype/channel/hosting");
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
    const eligible = () => this.view.state?.channel.rooms.some(room =>
      room.id === roomId && can(room, "read") && !room.available && (operator === "domain" || room.creatorId === self?.id));
    if (!eligible() || (operator === "app" && state?.channel.hostingMode === "hosted")) return;
    const app = this.app;
    const credential = this.credential;
    const native = operator === "domain" && can(state?.channel, "manage_site") && credential
      ? new NativeRoomHosting("/prototype/channel/rooms", { Authorization: `Bearer ${credential}` }, "/prototype/channel/hosting")
      : undefined;
    const description = operator === "app" && app?.connected ? await app.describeHosting(signal)
      : await native?.describe(signal);
    current();
    if (signal.aborted || !eligible() || (operator === "app" && (app !== this.app || !app?.connected))
      || (operator === "domain" && (credential !== this.credential || !can(this.view.state?.channel, "manage_site")))) return;
    return description?.unavailable?.find(entry => entry.roomId === roomId)?.reason;
  };

  roomBackupAvailable = async (roomId: string): Promise<boolean> => {
    try { await this.backupOwner(roomId); return true; } catch { return false; }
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
    const signal = surface ? AbortSignal.any([surface, lifetime.signal]) : lifetime.signal;
    const current = () => { signal.throwIfAborted(); owner.current(); };
    let snapshot: BrowserRoomSnapshot | undefined;
    try {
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

  private waitForState(ready: () => boolean): Promise<void> {
    if (ready()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const finish = (error?: Error) => { clearTimeout(timer); unsubscribe(); error ? reject(error) : resolve(); };
      const unsubscribe = this.subscribe(() => {
        if (ready()) finish(); else if (this.closed) finish(new Error("disconnected"));
      });
      const timer = setTimeout(() => finish(new Error("request_timeout")), 10000);
    });
  }

  private async archivedCreator(metadata: RoomBackupMetadata): Promise<ArchivedIdentity | undefined> {
    if (metadata.policy.creatorId === this.view.self?.id) return;
    const check = this.sessionContext(), archived = metadata.ownCredential;
    if (!archived || archived.userId !== metadata.policy.creatorId) throw new Error("backup_identity_required");
    const response = await fetch("/prototype/channel/identity", { headers: { Authorization: `Bearer ${archived.credential}` }, cache: "no-store" });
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
      ? new NativeRoomHosting("/prototype/channel/rooms", { Authorization: `Bearer ${credential}` }, "/prototype/channel/hosting")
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
    const signal = surface ? AbortSignal.any([surface, lifetime]) : lifetime;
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
        policy: { ...JSON.parse(policy), id: room.id }, retainedFiles: metadata.retainedFiles }, contents, { kind: "copy", stage });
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
    const hosted = new NativeRoomHosting("/prototype/channel/rooms", { Authorization: `Bearer ${credential}` });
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
    const initial = this.sessionContext(), owner = roomId ? await this.backupOwner(roomId) : undefined;
    initial();
    if (this.view.state!.channel.hostingMode === "hosted" && !owner?.native) throw new Error("room_host_unavailable");
    if (roomId && owner?.native) {
      const target = { kind: "room" as const, domainId: this.view.state!.channel.id, roomId };
      const prepared = await prepareHostedRoomArchive(archive, target, initial);
      owner.current();
      if (prepared.metadata.kind !== "room") throw new Error("invalid_backup");
      return this.installRoomHistory(prepared.metadata, prepared.contents, { kind: "restore", archive: prepared.archive, owner });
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
      initial(); owner?.current();
      if (metadata.kind !== "room") throw new Error("invalid_backup");
      const source = { kind: "restore" as const, archive, stage, owner };
      if (!owner && this.view.state!.channel.rooms.some(room => room.id === metadata.policy.id && room.available)) throw new Error("room_host_conflict");
      if (owner && metadata.policy.creatorId !== this.view.self!.id) throw new Error("backup_identity_required");
      const creator = await this.archivedCreator(metadata);
      initial();
      return creator
        ? await restoreAsCreator(creator, (receiver, retainCreator) =>
            receiver.installRoomHistory(metadata, contents, { kind: "restore", archive, stage }, retainCreator))
        : await this.installRoomHistory(metadata, contents, source);
    } finally {
      await stage?.close().catch(() => {});
    }
  }

  private async installRoomHistory(metadata: RoomBackupMetadata, contents: ReadonlyMap<string, File>, source: RoomHistorySource, retainCreator?: () => void): Promise<RestoredRoom> {
    const owner = source.kind === "restore" ? source.owner : undefined;
    const target = metadata.policy.id;
    if (!owner && this.view.state!.channel.rooms.some(room => room.id === target && room.available)) throw new Error("room_host_conflict");
    if (owner && metadata.policy.creatorId !== this.view.self!.id) throw new Error("backup_identity_required");
    let committed = false;
    try {
      const check = this.sessionContext();
      const app = this.app?.connected ? this.app : undefined;
      const native = owner?.native ?? (!owner && app ? { restore: (blob: Blob) => app.restoreRoom(blob) } : undefined);
      const previousDelivery = this.view.state?.channel.rooms.find(room => room.id === target)?.delivery;
      const oldBinding = previousDelivery?.bindingId;
      let expectedHost = owner?.native ? previousDelivery?.hostSessionId : this.view.sessionId;
      check(); owner?.current();
      if (native) {
        // A portable import can acquire its App writer after switching to the archived identity.
        const archive = source.kind === "restore" && (!source.stage || !metadata.retainedFiles.length)
          ? source.archive : await writeBackup({ ...metadata, retainedFiles: [] }, source.stage!.rows);
        check(); owner?.current();
        if (!owner && (this.app !== app || !app?.connected)) throw new Error("app_disconnected");
        const restored = await native.restore(archive);
        committed = true; retainCreator?.();
        check();
        if (restored.id !== target) throw new Error("backup_room_mismatch");
        if (!owner && app) {
          const description = await app.describeHosting(); check();
          if (this.app !== app || !app.connected || !description.roomIds.includes(target)) throw new Error("app_disconnected");
          expectedHost = description.sessionId;
        }
      }
      else {
        const stage = source.stage;
        if (!stage) throw new Error("invalid_backup");
        await this.request({ type: "admit_room", room: roomSummarySchema.parse({ ...metadata.policy, hasPassword: metadata.policy.passwordHash != null }) });
        check(); owner?.current();
        // The transaction retires the durable writer. Keep the old host alive
        // until commit so a storage rollback needs no competing registration.
        await this.hosting.replace(target, async () => {
          const cancel = this.abortWhenStale(check);
          try {
            if (source.kind === "copy") await stage.createRoom(JSON.stringify(metadata.policy), cancel.signal);
            else await stage.replace(cancel.signal);
            committed = true;
            retainCreator?.();
            if (!owner) requestBrowserRoomPersistence();
          }
          finally { cancel.dispose(); }
        });
        const host = await (await browserRoomStorage(metadata.domainId, metadata.policy.creatorId)).openExisting(target);
        await this.hosting.register(target, host, check);
      }
      await this.waitForState(() => {
        const room = this.view.state?.channel.rooms.find(room => room.id === target);
        return !!room?.available && !!room.delivery && room.delivery.hostSessionId === expectedHost && room.delivery.bindingId !== oldBinding;
      });
      check();
      this.browse(target);
      await this.reading?.ready; check();
      const cached = await this.cacheRoomBackupFiles(target, metadata.retainedFiles, contents);
      check();
      return { roomId: target, cached };
    } catch (error) {
      if (committed) throw new Error("room_restored_connection_failed");
      if (roomRestoreRecovery(error)) {
        retainCreator?.();
        throw error;
      }
      if (error instanceof Error && error.message === "room_not_in_domain") throw new Error("backup_room_not_admitted");
      throw error;
    }
  }

  private cacheRoomBackupFiles(roomId: string, retainedFiles: RetainedBackupFile[], contents: ReadonlyMap<string, File>): Promise<boolean> {
    const entries = retainedFiles.map(({ messageSeq, attachment }) => ({
      key: { roomId, messageSeq, attachmentId: attachment.id },
      attachment,
      file: contents.get(attachment.sha256.toLowerCase())!,
    }));
    return this.attachments.restoreRetained(roomId, entries);
  }

  updateRoom = (roomId: string, settings: Partial<RoomSettings>): Promise<void> => this.action(`room:${roomId}`, () => this.request({ type: "update_room", roomId, ...settings }), false);
  setForwardingLimit = (forwardingLimit: number): void => {
    const { self, sessionId, connection } = this.view, state = this.roomSnapshot;
    if (!self || !sessionId || !state || !Number.isInteger(forwardingLimit) || forwardingLimit < -1 || forwardingLimit > MAX_RELAY_CAPACITY) return;
    const key = JSON.stringify([state.channel.id, self.id]);
    saveRoomPreferences({ forwardingLimitByIdentity: { ...readRoomPreferences("forwardingLimitByIdentity"), [key]: forwardingLimit } });
    this.patch({ forwardingLimit });
    if (connection === "connected") this.applyForwarding(sessionId, state, self.id);
  };
  appRelayCapacity = async (signal?: AbortSignal): Promise<NativeRelayCapacity> => {
    signal?.throwIfAborted();
    const current = this.sessionContext(), app = this.app;
    if (!app?.connected) throw new Error("app_disconnected");
    const result = await app.relayCapacity(signal);
    current(); signal?.throwIfAborted();
    if (this.app !== app || !app.connected) throw new Error("app_disconnected");
    return result;
  };
  setAppRelayOverride = (previous: NativeRelayCapacity, capacity: number | null): Promise<NativeRelayCapacity> =>
    this.action("app-relay", async () => {
      const current = this.sessionContext(), app = this.app;
      if (!app?.connected) throw new Error("app_disconnected");
      const result = await app.setRelayCapacity(previous, capacity);
      current();
      if (this.app !== app || !app.connected || result.sessionId !== previous.sessionId) throw new Error("app_disconnected");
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

  enterRoom = (roomId: string, password: string): Promise<void> => this.action(`enter:${roomId}`, () => this.request({ type: "enter_room", roomId, password }), false);
  private roomInvitationURL(roomId: string, key: string): string {
    const site = this.siteURL();
    if (!site) throw new Error("site_address_unavailable");
    const url = new URL(site);
    url.hash = new URLSearchParams({ room: roomId, invite: key }).toString();
    return url.href;
  }
  getRoomInvite = async (roomId: string): Promise<RoomInvitationState> => {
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
  createRoomInvite = (roomId: string): Promise<string> => this.action(`invite:${roomId}`, async () => {
    let key: string | undefined;
    await this.request({ type: "room_invite", roomId }, event => {
      if (event.type !== "invite") throw new Error("invalid_response");
      key = event.key;
    });
    if (!key) throw new Error("invalid_response");
    return this.roomInvitationURL(roomId, key);
  }, false);
  revokeRoomAccess = (roomId: string, userId: string): Promise<void> => this.action(`revoke:${roomId}:${userId}`, () => this.request({ type: "revoke_room_access", roomId, userId }), false);
  watch = (publicationId: string, roomId?: string, signal?: AbortSignal): Promise<void> =>
    this.openScreenWatch(publicationId, roomId, signal, false);
  private openScreenWatch(publicationId: string, roomId: string | undefined, signal: AbortSignal | undefined, reportError: boolean): Promise<void> {
    const watch: ScreenWatch = { controller: new AbortController() };
    const operation = this.action(`watch:${publicationId}`, async () => {
      const lifetime = AbortSignal.any([watch.controller.signal, this.captureLifetime.signal, ...(signal ? [signal] : [])]);
      lifetime.throwIfAborted();
      this.watching.get(publicationId)?.retry?.controller.abort();
      this.watching.set(publicationId, watch);
      this.unleave(publicationId);
      try {
        const app = this.app;
        const publication = this.view.state?.publications.find(value => value.id === publicationId);
        const remote = publication && this.view.self && publication.userId !== this.view.self.id;
        // Source location is independent of Native admission. Only assistance
        // waits for hosting readiness after the ordinary subscription.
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
    return operation.finally(() => { watch.operation = undefined; }).then(() => { void this.syncAppWatching(); });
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
    const roomId = this.view.state?.publications.find(value => value.id === publicationId)?.roomId;
    if (roomId) this.leave(publicationId, roomId);
    if (watch?.operation) {
      this.retireWatch(publicationId);
      await watch.operation.catch(() => {});
    }
    return this.action(`watch:${publicationId}`, async () => {
      this.retireWatch(publicationId);
      this.refreshActivity();
      if (this.view.connection === "connected") await this.request({ type: "subscribe", publicationId, enabled: false });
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
      // Withdrawal also retired the previous helper. Restore Browser viewing first.
      watch.helperSessionId = undefined;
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
    void this.syncAppWatching();
  }, false);
  clearError = (): void => this.patch({ error: null });

  async publish(kind: "screen" | "voice", roomId: string, stream: MediaStream, { microphone, audio, profile, codec, camera, source, publicationId, signal }: { signal?: AbortSignal; microphone?: MicrophoneInput; audio?: HostAudio; profile?: QualityProfile; codec?: BrowserVideoCodecPreference; camera?: boolean; source?: ScreenSource; publicationId?: string } = {}): Promise<string> {
    const id = publicationId ?? crypto.randomUUID();
    const sourceProfile = kind === "screen" ? profile ?? this.view.quality : undefined;
    const capture = { roomId, kind, stream, microphone, audio, camera, admitted: false };
    this.local.set(id, capture);
    this.media.setLocal(id, stream, sourceProfile, codec);
    try {
      if (microphone && !microphone.stream.active) throw new Error("microphone_unavailable");
      await this.request({ type: "publish", publication: { id, roomId, kind,
        ...(sourceProfile ? { videoSettings: screenVideoSettings(sourceProfile), source: source ?? captureSource(stream.getVideoTracks()[0], camera) } : {}) } }, undefined, roomId, { signal });
      signal?.throwIfAborted();
      if (this.local.get(id) !== capture) throw new DOMException("Capture cancelled", "AbortError");
      const primary = kind === "screen" ? stream.getVideoTracks()[0] : stream.getAudioTracks()[0];
      if (primary?.readyState === "ended" || (microphone && !microphone.stream.active)) {
        this.send({ type: "unpublish", publicationId: id });
        throw new Error(kind === "screen" ? "capture_unavailable" : "microphone_unavailable");
      }
      capture.admitted = true;
      if (kind === "screen") {
        const stage = this.stage(roomId);
        if (!stage.screens.has(id)) stage.restoreScreen({ ...this.makeScreen(id, stage.allocateOrder()), profile: sourceProfile!, codec });
        this.observeScreen(id, stream);
      }
      else primary?.addEventListener("ended", () => this.voice.captureEnded(id, stream), { once: true });
      return id;
    } catch (error) {
      if (this.local.get(id) === capture) {
        if (kind === "screen" && signal?.aborted) void this.retireScreenPublication(id).catch(() => {});
        else this.retireCapture(id);
      }
      throw error;
    }
  }

  private stage(roomId: string): Stage {
    let stage = this.stages.get(roomId);
    if (!stage) {
      stage = new Stage(roomId, id => this.local.has(id) || !!this.app?.screens.has(id), () => this.patch({}), {
        local: id => this.local.get(id), app: () => this.app,
        configure: (id, profile, current) => this.media.configureLocal(id, profile, async () => {
          if (!current()) throw new DOMException("Capture cancelled", "AbortError");
          await this.request({ type: "publish", publication: { id, roomId, kind: "screen", videoSettings: screenVideoSettings(profile) } });
        }),
        retire: id => this.retireScreenPublication(id),
        remember: profile => this.setQuality({ ...profile, maxAudioBitrate: this.view.quality.maxAudioBitrate }),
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

  private makeScreen(id: string, order: number): ScreenShare {
    return { id, order, profile: this.media.localProfile(id) ?? this.view.quality,
      codecMode: this.view.videoCodecMode, encodingExecution: this.view.encodingExecution,
      volume: { level: 1, muted: false }, microphone: { deviceId: "", volume: 1, voiceProcessing: true } };
  }

  private selectScreen(roomId: string, target: SourceTarget): { share: ScreenShare; selection: SourceSelection; current(): boolean } {
    const stage = this.stage(roomId);
    let share = stage.screenFor(target);
    const selection = stage.selectSource(target);
    if (!share) {
      const id = target.kind === "watch" ? crypto.randomUUID() : target.id;
      share = this.makeScreen(id, selection.order);
    }
    try {
      const result = stage.selectScreen(selection, share, { profile: this.view.quality, codecMode: this.view.videoCodecMode,
        encodingExecution: this.view.encodingExecution });
      this.patch({});
      return result;
    } catch (error) { stage.finishSelection(selection); throw error; }
  }

  private forgetInactiveScreen(publicationId: string): void {
    for (const stage of this.stages.values()) stage.forgetInactiveScreen(publicationId);
  }

  private observeScreen(id: string, stream: MediaStream): void {
    stream.getVideoTracks()[0]?.addEventListener("ended", () => {
      // This source ended. A new picker, player or App input still owns its preparation.
      if (this.local.get(id)?.stream === stream) void this.retireScreenPublication(id).catch(() => {});
    }, { once: true });
  }

  sourceSelectionCommitting = (roomId: string, target: SourceTarget): boolean => this.stages.get(roomId)?.sourceSelection(target)?.committing ?? false;
  browserCapturePreparation = (roomId: string, target: SourceTarget): "picker" | "preparing" | undefined => {
    const selection = this.stages.get(roomId)?.sourceSelection(target);
    const granted = selection?.browserCaptureGranted;
    return selection?.committing || granted === undefined ? undefined : granted ? "preparing" : "picker";
  };
  cancelScreenSelection = async (roomId: string, target: SourceTarget): Promise<void> => {
    const share = this.stages.get(roomId)?.screenFor(target);
    const selection = this.stages.get(roomId)?.sourceSelection(target);
    if (selection?.committing) return;
    if (selection) { this.finishSourceSelection(roomId, selection); this.patch({}); }
    if (!share || !selection && (!share.microphoneChange?.current() || this.local.has(share.id))) return;
    if (!selection) share.microphoneChange!.requested = undefined;
    // A ready OBS input may be waiting for this independent picker to close.
    if (!selection || this.app?.externalInput(share.id)?.state !== "prepared") await this.app?.cancelCapture(share.id);
    this.patch({});
  };

  startScreen = (roomId: string, target: SourceTarget, source: BrowserCaptureSource = "browser", deviceId = ""): Promise<void> => this.action(sourceActionKey(roomId, target), async () => {
    if (source === "camera" ? !navigator.mediaDevices?.getUserMedia : !navigator.mediaDevices?.getDisplayMedia) throw new Error("capture_unavailable");
    const { share, selection, current } = this.selectScreen(roomId, target);
    let context = this.local.get(share.id)?.audio?.outputGainAvailable ? null : HostAudio.activate();
    let candidate: MediaStream | undefined;
    let audio: HostAudio | undefined;
    const releaseCandidate = () => {
      void context?.close().catch(() => {});
      context = null;
      const unownedTracks = audio ? candidate?.getVideoTracks() : candidate?.getTracks();
      audio?.dispose();
      unownedTracks?.forEach(track => track.stop());
      audio = undefined;
      candidate = undefined;
    };
    selection.releaseBrowserCandidate = releaseCandidate;
    try {
      if (source === "browser") { selection.browserCaptureGranted = false; this.patch({}); }
      candidate = await captureBrowserSource(share.profile, source, deviceId, selection.controller.signal, !!this.soundCarrier(roomId, target));
      if (!current()) throw new DOMException("Capture cancelled", "AbortError");
      const video = candidate.getVideoTracks()[0];
      const metadata = captureSource(video, source === "camera");
      if (!video || video.readyState !== "live") throw new Error("capture_unavailable");
      if (source === "browser" && video.getSettings?.().displaySurface === "monitor" && candidate.getAudioTracks().length) {
        if (this.soundCarrier(roomId, target)) {
          for (const track of candidate.getAudioTracks()) { candidate.removeTrack(track); track.stop(); }
        } else selection.soundScope = "system";
      }
      if (source === "browser") {
        selection.browserCaptureGranted = true;
        this.patch({});
        if (video.muted) await waitForDisplaySurface(video, selection.controller.signal);
      }
      const available = () => video.readyState === "live" && (source !== "browser" || !video.muted);
      let codec = share.codec;
      if (!codec) {
        const complete = debugOperation("capture", "codec-selection", { mode: share.codecMode });
        try {
          codec = share.codecMode === "auto"
            ? automaticVideoCodecPreference(await preferredVideoCodecForTrack(video, selection.controller.signal,
              screenContentHint(share.profile.degradationPreference, metadata.kind === "screen")))
            : manualVideoCodecPreference(share.codecMode);
          complete("selected", { codec });
        } catch (error) {
          complete(selection.controller.signal.aborted ? "cancelled" : "failed", {}, error);
          throw error;
        }
      }
      if (!current()) throw new DOMException("Capture cancelled", "AbortError");
      share.codec = codec;
      const previous = this.local.get(share.id);
      const retainedAudio = previous?.audio?.outputGainAvailable ? previous.audio : undefined;
      if (!retainedAudio) {
        const mixer = new HostAudio(candidate, source, () => {
          if (this.local.get(share.id)?.audio === mixer) this.patch({});
        });
        audio = mixer;
        audio.setVolume(share.volume.muted ? 0 : share.volume.level);
        candidate = audio.start(context);
        context = null;
        if (!audio.outputGainAvailable && audio.sourceAudioAvailable && !share.volume.muted
          && share.volume.level !== 0 && share.volume.level !== 1) throw new Error("source_audio_unavailable");
      }
      if (!current()) throw new DOMException("Capture cancelled", "AbortError");
      if (!available()) throw new Error("capture_unavailable");
      selection.committing = true;
      this.patch({});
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
        if (retainedAudio) candidate = retainedAudio.attach(candidate, source);
        else if (audio) candidate = audio.output(share.volume.muted ? 0 : share.volume.level);
        const mixed = retainedAudio ?? audio;
        const paused = share.paused = (previous ? share.paused : undefined)
          ?? this.view.state?.publications.find(publication => publication.id === share.id)?.paused ?? false;
        setMediaPaused(candidate, paused);
        if (mixed) setMediaPaused(mixed.sourceStream, paused);
        this.local.set(share.id, { roomId, kind: "screen", stream: candidate, audio: mixed, camera: source === "camera", admitted: true });
        this.media.setLocal(share.id, candidate, share.profile, codec, paused);
        this.observeScreen(share.id, candidate);
        candidate = undefined;
        audio = undefined;
        if (!retainedAudio) previous?.audio?.dispose();
        previous?.stream.getVideoTracks().forEach(track => track.stop());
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
        const stream = candidate;
        candidate = undefined; // publish owns failure cleanup from this point.
        const mixer = audio; audio = undefined;
        await this.publish("screen", roomId, stream, { audio: mixer, profile: share.profile, codec, camera: source === "camera", source: metadata, publicationId: share.id, signal: selection.controller.signal });
      }
      share.soundScope = selection.soundScope;
      delete share.armedTarget;
      await this.finishScreenSelection(roomId, share.id, selection);
      if (app?.externalInput(share.id)) {
        const stopping = app.stopCapture(share.id);
        this.retireWatch(share.id);
        this.refreshActivity();
        await stopping;
      }
    } finally {
      delete selection.releaseBrowserCandidate;
      releaseCandidate();
      this.finishSourceSelection(roomId, selection);
    }
  }, false);
  private retireWatchPlayer(id: string, reason?: string): void { this.watchStage(id)?.retireWatch(id, reason); }
  private async joinWatchAndSyncClock(id: string, player: WatchPlayer, mode: WatchMode): Promise<void> {
    player.mode = mode;
    this.unleave(id);
    const start = performance.now();
    await this.request({ type: "join_watch", roomId: player.roomId, id, mode }, event => {
      if (!player.signal.aborted && event.type === "watch_ready") player.calibrate(event.serverTime, start);
    }, player.roomId, { signal: player.signal });
    player.signal.throwIfAborted();
  }
  resumeWatches = async (): Promise<void> => {
    if (this.view.connection !== "connected") return;
    await Promise.all([...this.watchPlayers()].map(async ([id, player]) => {
      // Once the candidate requests its mode, it owns the subscription until commit or cancellation.
      if (player.mode === null || player.signal.aborted || this.stages.get(player.roomId)?.hasJoiningCandidate(id)
        || this.waitingFor(id)?.browser && this.pendingActions.has(`watch-video:${id}`)) return;
      try {
        await this.joinWatchAndSyncClock(id, player, player.mode);
        if (player.owner && this.watchPlayer(id) === player) await this.reconcileWatchBytes(id, player);
        if (player.owner && this.watchPlayer(id) === player) await player.publish(true);
      }
      catch { /* Session recovery owns disconnection and authority retirement. */ }
    }));
  };
  private makeWatchPlayer(id: string, roomId: string, owner: boolean, media: WatchMedia,
    sourceKind: WatchSource["kind"], mode: WatchMode): WatchPlayer {
    const player = new WatchPlayer(roomId, owner, media, () => { this.patch({}); void this.followWatchFailure(id, player); }, () => {
      if (this.watchPlayer(id) === player)
        void (owner ? this.stopWatchResource(id, "media-closed") : this.leaveWatchResource(id)).catch(() => {});
      else if (this.pendingWatchPlayer(id) === player) this.cancelWatchPage(id);
    }, { activityId: id, sourceKind, route: media instanceof AppPageMedia ? "original-page"
      : media instanceof PageSuppliedMedia ? "app-resource" : mode });
    return player;
  }
  watchPreview = (roomId: string, target: SourceTarget): WatchMedia | undefined => this.stages.get(roomId)?.sourceSelection(target)?.prepared?.media;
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
    const source = this.watchSource(rawURL);
    const selection = this.stage(roomId).selectSource(target);
    this.patch({});
    const format = directWatchFormat(new URL(source.url));
    const media = new HTMLVideoMedia(source.url, format, undefined, true);
    if (format === undefined || format === "file") {
      selection.prepared = { source, media };
      try {
        if (await media.resolveDirectPreview(selection.controller.signal)) {
          this.patch({});
          return "choosing";
        }
      } catch (error) {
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
    const page = URL.canParse(url) && directWatchFormat(new URL(url)) === undefined && this.view.appConnected && this.view.pagePlayer;
    return page ? this.prepareWatchPage(roomId, target, url).then(() => "choosing" as const)
      : this.startWatch(roomId, target, url);
  };
  private watchSource(rawURL: string): Extract<WatchSource, { kind: "media" }> {
    const url = URL.canParse(rawURL) ? new URL(rawURL).href : "";
    if (!sharableWatchURL(url)) throw new Error("invalid_watch_url");
    return { kind: "media", url };
  }
  prepareWatchPage = (roomId: string, target: SourceTarget | string, rawURL: string): Promise<void> => {
    if (typeof target === "string") return this.prepareWatchingPage(target);
    return this.action(sourceActionKey(roomId, target), async () => {
      const url = this.watchSource(rawURL).url;
      const stage = this.stage(roomId);

      const selection = stage.selectSource(target);
      this.patch({});
      try {
        const app = await this.connectApp(selection.controller.signal);
        selection.controller.signal.throwIfAborted();
        await stage.openPage(selection, app, url);
        this.patch({});
      } catch (error) { stage.finishSelection(selection); throw error; }
    }, false);
  };
  watchPage = (roomId: string, target: SourceTarget | string): ReturnType<ChannelActions["watchPage"]> => {
    if (typeof target === "string") {
      const activityId = target;
      const media = this.pendingWatchPlayer(activityId)?.media, page = media?.page;
      return page instanceof AppPage ? { pageId: page.id, url: page.url, candidates: page.candidates, activityId } : undefined;
    }
    const selection = this.stages.get(roomId)?.sourceSelection(target), page = selection?.page;
    const source = selection?.prepared?.source;
    return page ? { pageId: page.id, url: page.url, candidates: page.candidates, watchSources: selection?.watchSources,
      sharesVideoLink: source?.kind === "website" && !!source.mediaUrl } : undefined;
  };
  selectWatchPage = async (roomId: string, target: SourceTarget | string, candidateId: string, mode?: "choose-source" | "original-page"): Promise<boolean> => {
    if (typeof target === "string") { await this.selectWatchingPage(target, candidateId); return true; }
    return this.action(sourceActionKey(roomId, target), () => this.selectPageCandidate(roomId, target, candidateId, mode), false);
  };
  private async selectPageCandidate(roomId: string, target: SourceTarget, candidateId: string, mode?: "choose-source" | "original-page"): Promise<boolean> {
    const selection = this.stages.get(roomId)?.sourceSelection(target), page = selection?.page;
    const candidate = page?.candidates.find(value => value.id === candidateId);
    if (!selection || !page || !candidate) throw new Error("watch_page_unavailable");
    if (selection.prepared) await this.releasePreparedWatch(selection);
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
      }, selection.pendingCandidateId);
      await discovery.ready;
    };
    if (!selected.url || mode === "choose-source") { await discover(); return false; }
    try {
      await this.preparePortableWatch(page, selection, selected.url);
      return false;
    } catch (error) {
      if (!this.stages.get(roomId)?.current(selection) || selection.controller.signal.aborted) throw error;
      await discover();
      throw error;
    }
  }
  /** Preview the selected element's source, or leave its frame resources available for a choice. */
  startPageWatch = (roomId: string, target: SourceTarget, candidateId: string): Promise<void> => this.action(sourceActionKey(roomId, target), async () => {
    const selection = this.stages.get(roomId)?.sourceSelection(target);
    await this.selectPageCandidate(roomId, target, candidateId, "choose-source");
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
        if (error instanceof ChannelCommandRejected || !this.stages.get(roomId)?.current(selection) || selection.controller.signal.aborted) throw error;
        failure = error;
      }
    }
    throw failure;
  }, false);
  /** Commits one thing the selected webpage can offer. A rejection before the room is asked leaves the selection for another offer. */
  private async commitWatchOffer(roomId: string, target: SourceTarget, offer: WatchOffer): Promise<void> {
    const selection = this.stages.get(roomId)?.sourceSelection(target), page = selection?.page, sources = selection?.watchSources;
    if (!selection || !page || !sources || !page.candidates.some(value => value.id === sources.candidateId)) throw new Error("watch_page_unavailable");
    const signal = selection.controller.signal, candidateId = selection.pendingCandidateId;
    signal.throwIfAborted();
    if (selection.prepared) await this.releasePreparedWatch(selection);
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
        return this.preparePageSuppliedWatch(page, selection, await page.prepareMedia(tracks, signal, candidateId));
      }
    }
  }
  selectWatchBrowserSource = (roomId: string, target: SourceTarget, source: string | { kind: "current"; url: string } | null): Promise<void> => this.action(sourceActionKey(roomId, target),
    () => this.commitWatchOffer(roomId, target, source === null ? { kind: "website" } : typeof source === "string" ? { kind: "direct", id: source } : source), false);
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
  selectWatchForwardSource = (roomId: string, target: SourceTarget, choiceId: string): Promise<void> => this.action(sourceActionKey(roomId, target),
    () => this.commitWatchOffer(roomId, target, { kind: "forward", id: choiceId }), false);
  selectWatchIndexedSource = (roomId: string, target: SourceTarget, videoId: string, audioId?: string): Promise<void> => this.action(sourceActionKey(roomId, target),
    () => this.commitWatchOffer(roomId, target, { kind: "indexed", videoId, ...(audioId ? { audioId } : {}) }), false);
  inspectWatchMpdSource = (roomId: string, target: SourceTarget | string, choiceId: string, signal: AbortSignal): Promise<NativePageMpdCatalog> => this.action(typeof target === "string" ? `watch-source:${target}` : sourceActionKey(roomId, target), async () => {
    const activityId = typeof target === "string" ? target : undefined;
    const selection = typeof target === "string" ? undefined : this.stages.get(roomId)?.sourceSelection(target);
    const player = activityId ? this.watchPlayer(activityId) : undefined;
    const page = player?.owner ? player.media.page : selection?.page;
    const owner = player?.signal ?? selection?.controller.signal;
    const sources = selection?.watchSources;
    if (!owner || !(page instanceof AppPage) || !activityId && !sources?.mpd.some(value => value.candidate.id === choiceId)) throw new Error("watch_page_unavailable");
    const lifetime = AbortSignal.any([signal, owner]);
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
    if (selection.prepared) await this.releasePreparedWatch(selection);
    selection.controller.signal.throwIfAborted();
    const byteSource = await page.prepareMedia(selected, selection.controller.signal, selection.pendingCandidateId);
    await this.preparePageSuppliedWatch(page, selection, byteSource);
  }, false);
  private async preparePageSuppliedWatch(page: AppPage, selection: SourceSelection, byteSource: WatchByteSource, mediaUrl?: string): Promise<void> {
    const candidateId = selection.pendingCandidateId;
    const source = this.watchPageSource(page, candidateId, mediaUrl);
    const media = await preparePageSuppliedWatchMedia(page, byteSource, selection.controller.signal, candidateId).catch(async error => {
      await selection.discovery?.refresh().catch(() => {});
      throw error;
    });
    selection.prepared = { source, media };
  }

  private async releasePreparedWatch(selection: SourceSelection): Promise<void> {
    const prepared = selection.prepared;
    if (!prepared) return;
    delete selection.prepared;
    prepared.media.close();
    if (prepared.media.retainedByteSource) await selection.page?.stopMedia(selection.pendingCandidateId);
  }

  discardWatchPreview = (roomId: string, target: SourceTarget, preview: WatchMedia): Promise<void> => this.action(sourceActionKey(roomId, target), async () => {
    const selection = this.stages.get(roomId)?.sourceSelection(target);
    if (!selection || selection.prepared?.media !== preview) throw new Error("watch_source_unavailable");
    await this.releasePreparedWatch(selection);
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
    const media = this.watchPlayer(id)?.media;
    await media?.page?.focus();
  };
  focusWatchPage = async (roomId: string, target: SourceTarget | string): Promise<void> => {
    if (typeof target === "string") await (this.pendingWatchPlayer(target)?.media.page?.focus() ?? this.focusWatch(target));
    else await this.stages.get(roomId)?.sourceSelection(target)?.page?.focus();
  };
  watchMediaChoices = (id: string, signal: AbortSignal, onChange?: (sources: WatchMediaSources) => void): Promise<WatchMediaSources> => this.action(`watch-source:${id}`, async () => {
    const player = this.watchPlayer(id), media = player?.media;
    if (!player?.owner || !(media?.page instanceof AppPage) || media.retainedByteSource) throw new Error("watch_page_unavailable");
    return observeWatchSources(media.page, AbortSignal.any([signal, player.signal]), sources => onChange?.(sources)).ready;
  }, false);
  private async reconcileWatchBytes(id: string, player: WatchPlayer): Promise<void> {
    const declaredSource = () => this.view.state?.watchActivities.find(activity => activity.id === id)?.byteSource;
    const declared = declaredSource(), page = player.media.page, socket = this.socket;
    if (!declared || !(page instanceof AppPage)) return;
    const key = `watch-source:${id}`;
    const current = () => this.socket === socket && this.watchPlayer(id) === player && sameWatchByteSource(declared, declaredSource());
    let actual: WatchByteSource | null;
    while (true) {
      actual = page.selectedCandidateId ? (await page.mediaSources()).byteSource : null;
      if (!current() || sameWatchByteSource(declared, actual)) return;
      if (!this.pendingActions.has(key)) break;
      await this.waitForState(() => !current() || !this.pendingActions.has(key));
      if (!current()) return;
    }
    await this.action(key, async () => {
      await this.request({ type: "set_watch_byte_source", roomId: player.roomId, id, byteSource: null },
        undefined, player.roomId, { signal: player.signal });
      if (actual && this.watchPlayer(id) === player && !player.media.retainedByteSource) await page.stopMedia();
    }, false);
  }
  setWatchByteSource = (id: string, selection: AppPageMediaSelection | null, signal = new AbortController().signal): Promise<void> => this.action(`watch-source:${id}`, async () => {
    const player = this.watchPlayer(id), media = player?.media;
    if (player?.owner && media?.retainedByteSource) {
      signal.throwIfAborted();
      if (selection !== null && selection !== media.retainedByteSource.resourceId) throw new Error("watch_page_unavailable");
      // Remote forwarding can stop without revoking the Host's still-used local reader.
      await this.request({ type: "set_watch_byte_source", roomId: player.roomId, id, byteSource: selection === null ? null : media.retainedByteSource }, undefined, player.roomId);
      return;
    }
    if (!player?.owner || !(media?.page instanceof AppPage)) throw new Error("watch_page_unavailable");
    const page = media.page;
    if (selection === null) {
      try { await this.request({ type: "set_watch_byte_source", roomId: player.roomId, id, byteSource: null }, undefined, player.roomId); }
      finally {
        if (this.watchPlayer(id) === player) await page.stopMedia();
      }
      return;
    }
    if (this.view.state?.watchActivities.find(activity => activity.id === id)?.byteSource) throw new Error("watch_source_already_active");
    let byteSource: WatchByteSource;
    try {
      byteSource = await page.prepareMedia(selection, signal);
      signal.throwIfAborted();
      if (this.watchPlayer(id) !== player) throw new DOMException("Cancelled", "AbortError");
      await this.request({ type: "set_watch_byte_source", roomId: player.roomId, id, byteSource }, undefined, player.roomId);
    } catch (error) {
      if (this.watchPlayer(id) !== player) throw error;
      await page.stopMedia().catch(() => {});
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
    const mode = this.watchPlayer(id)?.mode ?? null;
    void this.request({ type: "join_watch", roomId: candidate.roomId, id, mode }).catch(() => {});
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
        this.preferRoute(id, "direct");
        const waiting = this.waitingFor(id);
        if (waiting) this.stopWaiting(id, waiting);
        this.stage(player.roomId).confirmWatch(id, player);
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
    const current = () => this.stages.get(roomId)?.current(selection);
    const id = selection.watchId = selection.target.kind === "add" ? selection.target.id : crypto.randomUUID();
    const player = this.makeWatchPlayer(id, roomId, true, media, source.kind, "direct");
    selection.watchCandidate = player;
    let canRetry = true;
    let committed = false;
    let startSocket: WebSocket | null = null;
    try {
      await player.ready(selection.controller.signal);
      const initial = await media.read();
      if (media instanceof HTMLVideoMedia && media.needsFinitePreview && !media.hasSeekableTimeline(initial.position))
        throw new Error("watch_source_inspection_unavailable");
      if (!current()) throw new DOMException("Cancelled", "AbortError");
      this.stage(player.roomId).useWatch(id, player, selection.order);
      selection.committing = true;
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
      if (screen && (this.local.has(screen.id) || this.app?.screens.has(screen.id))) {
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
      if (!current() || this.watchPlayer(id) !== player) throw new DOMException("Cancelled", "AbortError");
      committed = true;
      player.mode = "direct";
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
      if (startSocket && !committed && !canRetry && selection.target.kind === "add")
        throw new WatchAddInterrupted(selection.target, error);
      throw error;
    } finally {
      if (!committed) {
        if (this.watchPlayer(id) === player) this.retireWatchPlayer(id, "start-cancelled");
        else player.close();
        // Once submitted, this selection owns rollback. A replacement socket
        // reconciles orphaned activities when the room projects them.
        if (!player.stopRequested && startSocket && this.socket === startSocket) this.send({ type: "stop_watch", roomId, id });
      }
      if (canRetry && current() && selection.page) {
        delete selection.prepared;
        delete selection.watchCandidate;
        delete selection.watchId;
        if (media instanceof PageSuppliedMedia) {
          await selection.page.stopMedia(selection.pendingCandidateId).catch(() => {});
          await selection.discovery?.refresh().catch(() => {});
        }
        selection.committing = false;
        this.patch({});
      } else this.finishSourceSelection(roomId, selection);
    }
  }
  private async watchRoutesOf(activity: WatchActivity): Promise<WatchMode[]> {
    if (needsPeerWatchProbe(activity.byteSource?.format)) await probeWatchHls();
    return watchRoutes(activity, canReceivePeerWatch, this.watchPlayer(activity.id));
  }
  /** A route that failed gives its place to the next one this endpoint has not taken for the activity. */
  private async followWatchFailure(id: string, player: WatchPlayer): Promise<void> {
    const taken = this.intents.get(id)?.routes, key = `watch-video:${id}`;
    const failed = () => !!player.error && player.error !== "watch_update_failed" && player.error !== "watch_live_position_unavailable"
      && this.intents.get(id)?.routes === taken && this.watchPlayer(id) === player && !this.pendingActions.has(key);
    if (!taken || player.owner || !failed()) return;
    const activity = this.view.state?.watchActivities.find(value => value.id === id);
    const next = activity && (await this.watchRoutesOf(activity).catch(() => [])).find(route => !taken.has(route));
    if (!next || !failed()) return;
    taken.add(next);
    const from = player.mode;
    await this.action(key, () => this.joinWatchRoute(id, next)).catch(() => {});
    const successor = this.watchPlayer(id);
    if (successor && successor !== player) { successor.fallbackFrom = from; this.patch({}); }
  }
  joinWatch = (id: string, mode?: WatchMode): Promise<void> => this.openWatchVideo(id, mode, false);
  private openWatchVideo = (id: string, mode: WatchMode | undefined, reportError: boolean): Promise<void> => this.action(`watch-video:${id}`, async () => {
    debugEvent("watch", "join-requested", { activityId: id, requestedRoute: mode ?? "auto", manual: mode !== undefined });
    if (mode) {
      if (mode === "peer" && this.waitingFor(id)?.browser) {
        const activity = this.view.state?.watchActivities.find(value => value.id === id);
        if (!activity || !(await this.watchRoutesOf(activity)).includes(mode)) throw new Error("watch_source_unavailable");
      }
      await this.joinWatchRoute(id, mode, true);
      return;
    }
    const activity = this.view.state?.watchActivities.find(value => value.id === id);
    if (!activity) throw new Error("watch_unavailable");
    // The site's route asks nothing; only without it does what this browser can receive matter.
    // With no route at all, the direct one names what is missing.
    const route = watchRoutes(activity, () => false, this.watchPlayer(id))[0] ?? (await this.watchRoutesOf(activity))[0] ?? "direct";
    this.takeRoute(id, activity.roomId, route);
    await this.joinWatchRoute(id, route);
  }, reportError).finally(() => {
    const player = this.watchPlayer(id);
    if (player) void this.followWatchFailure(id, player);
  });
  private async joinWatchRoute(id: string, mode: WatchMode, manual = false): Promise<void> {
    const current = this.watchPlayer(id);
    if (current?.mode === mode && !current.error && current.presentation.kind !== "external") {
      if (manual) {
        await current.ready();
        if (this.watchPlayer(id) === current) this.preferRoute(id, mode);
      }
      return;
    }
    const activity = this.view.state?.watchActivities.find(value => value.id === id);
    if (!activity) throw new Error("watch_unavailable");
    debugEvent("watch", "join-route-attempt", { activityId: id, route: mode, manual });
    if (mode === "peer") {
      const source = activity.byteSource;
      if (!source) throw new Error("watch_source_unavailable");
      let receivedBytes = false;
      await this.joinWatchMedia(id, createResourceWatchMedia(source, async (resourceId, offset, length, signal) => {
        const result = await readWatchBytes(this.delivery, { roomId: activity.roomId, activityId: id, resourceId }, offset, length, signal);
        if (!receivedBytes && result.bytes.length) {
          receivedBytes = true;
          debugEvent("watch", "first-peer-bytes", { activityId: id });
        }
        return result;
      }, { deadline: "reader", timeline: activity.playback.timeline }), mode, manual);
      return;
    }
    const url = activity.source.kind === "media" ? activity.source.url : activity.source.mediaUrl;
    if (url) {
      await this.joinWatchMedia(id, new HTMLVideoMedia(url, activity.source.kind === "media" ? directWatchFormat(new URL(url)) : undefined, activity.playback.timeline), mode, manual);
      return;
    }
    const embed = sharedWatchEmbed(activity.source);
    if (!embed) throw new Error(originalWatchURL(activity.source) ? "watch_page_required" : "watch_source_unavailable");
    if (!canWatchInBrowser(activity.source, current)) throw new Error("watch_media_unsupported");
    await this.joinWatchMedia(id, embed.provider === "youtube"
      ? new YouTubeMedia(embed.id, undefined, true) : new PeerTubeMedia(embed.id, true), mode, manual);
  }
  private async joinWatchMedia(id: string, media: WatchMedia, mode: WatchMode, manual: boolean): Promise<void> {
    const activity = this.view.state?.watchActivities.find(value => value.id === id);
    if (!activity) { media.close(); throw new Error("watch_unavailable"); }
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
        await player.ready(AbortSignal.any([previous.signal, player.signal]));
        if (previous.mode !== mode && mode === "direct") await this.joinWatchAndSyncClock(id, player, mode);
        previous.signal.throwIfAborted();
        player.signal.throwIfAborted();
        const current = this.view.state?.watchActivities.find(value => value.id === id);
        if (!current) throw new Error("watch_unavailable");
        player.mode = mode;
        if (previous.mode === mode) player.inheritClock(previous);
        stage.useWatch(id, player);
        if (manual) this.preferRoute(id, mode);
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
      return;
    }
    this.stage(player.roomId).useWatch(id, player);
    player.update(activity.playback);
    this.patch({});
    const ready = player.ready();
    void ready.catch(error => {
      if (!player.signal.aborted && this.watchPlayer(id) === player) {
        player.error = error instanceof Error ? error.message : "watch_media_failed";
        this.patch({});
        void this.followWatchFailure(id, player);
      }
    });
    try {
      await this.joinWatchAndSyncClock(id, player, mode);
      const waiting = this.waitingFor(id);
      if (waiting && !waiting.browser) {
        this.stopWaiting(id, waiting);
        this.patch({});
      }
      this.browseRooms();
      if (manual) {
        const intent = this.intents.get(id);
        const selected = ready.then(() => {
          if (this.intents.get(id) === intent && this.watchPlayer(id) === player && !player.error) this.preferRoute(id, mode);
        });
        if (previous) await selected;
        else void selected.catch(() => {});
      }
    }
    catch (error) {
      if (!player.signal.aborted && this.watchPlayer(id) === player) this.retireWatchPlayer(id);
      this.patch({}); throw error;
    }
  }
  leaveWatch = (id: string): Promise<void> =>
    this.action(`watch:${id}`, () => this.leaveWatchResource(id), false);
  private async leaveWatchResource(id: string): Promise<void> {
    const candidate = this.retirePendingWatchPlayer(id);
    const player = this.watchPlayer(id);
    const waiting = this.waitingFor(id);
    if (player?.owner || (!waiting && !player && !candidate?.mode)) return;
    const roomId = player?.roomId ?? waiting?.roomId ?? candidate!.roomId;
    this.leave(id, roomId);
    if (waiting) this.leave(waiting.predecessor.id, roomId);
    this.retireWatchPlayer(id);
    this.refreshActivity();
    this.browseRooms();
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
  private declineSuccessor(roomId: string, source: { kind: "watch" | "screen"; id: string }): void {
    if (this.intents.get(source.id)?.state === "left") return;
    this.leave(source.id, roomId);
    void this.request(source.kind === "watch" ? { type: "join_watch", roomId, id: source.id, mode: null }
      : { type: "subscribe", publicationId: source.id, enabled: false }, undefined, roomId).catch(() => {});
  }
  private *waitingSources(): Generator<[string, WaitingSource]> {
    for (const [id, value] of this.intents) if (value.state === "waiting") yield [id, value];
  }
  private waitingFor(id: string): WaitingSource | undefined {
    const value = this.intents.get(id);
    return value?.state === "waiting" ? value : undefined;
  }
  /** The page chooses a route for the source by itself, which sets aside the person's choice until they switch. */
  private takeRoute(id: string, roomId: string, route: WatchMode): void {
    const value = this.intents.get(id);
    if (value) value.routes = new Set([route]);
    else this.intents.set(id, { roomId, state: "followed", routes: new Set([route]) });
  }
  /** A switch the person made succeeded: the route is theirs, and the page stops choosing for the source. */
  private preferRoute(id: string, mode: WatchMode): void {
    const value = this.intents.get(id), roomId = value?.roomId ?? this.watchPlayer(id)?.roomId;
    if (value) {
      value.preference = mode;
      delete value.routes;
    } else if (roomId) this.intents.set(id, { roomId, state: "followed", preference: mode });
  }
  /** A successor no longer waits: what the page or the person chose for it stays while it is followed. */
  private stopWaiting(id: string, { roomId, preference, routes }: WaitingSource): void {
    if (preference || routes) this.intents.set(id, { roomId, state: "followed", preference, routes });
    else this.intents.delete(id);
  }
  private leave(id: string, roomId: string): void { this.intents.set(id, { roomId, state: "left" }); }
  /** This page follows a source it left again, or the room no longer names it. */
  private unleave(id: string): void {
    const value = this.intents.get(id);
    if (value?.state !== "left") return;
    if (value.routes) this.intents.set(id, { roomId: value.roomId, state: "followed", routes: value.routes });
    else this.intents.delete(id);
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
    const work: Promise<unknown>[] = [];
    if (selection) {
      stage.finishSelection(selection);
      if (target.kind === "watch" && selection.screenId) {
        if (selection.committing || this.local.has(selection.screenId) || this.app?.hasCapture(selection.screenId))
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

  private async stopWatchResource(id: string, reason: "stop-requested" | "provider-session-ended" | "media-closed" | "screen-replacement"): Promise<void> {
    const player = this.watchPlayer(id);
    if (!player?.owner) {
      if (player || reason !== "stop-requested" || this.view.connection !== "connected") return;
      const activity = this.roomSnapshot?.watchActivities.find(value => value.id === id && value.sessionId === this.view.sessionId);
      if (activity) await this.request({ type: "stop_watch", roomId: activity.roomId, id }, undefined, activity.roomId);
      return;
    }
    if (this.view.connection === "connected") player.stopRequested = true;
    this.retireWatchPlayer(id, reason);
    this.refreshActivity();
    this.browseRooms();
    if (this.view.connection === "connected") await this.request({ type: "stop_watch", roomId: player.roomId, id }, undefined, player.roomId);
  }
  private async finishScreenSelection(roomId: string, screenId: string, selection: SourceSelection): Promise<void> {
    selection.controller.signal.throwIfAborted();
    const watchId = selection.target.kind === "watch" ? selection.target.id : undefined;
    if (watchId) {
      const local = this.local.get(screenId);
      const captureId = this.app?.captureId(screenId);
      try {
        await this.request({ type: "stop_watch", roomId, id: watchId, successorScreenId: screenId }, undefined, roomId, { signal: selection.controller.signal });
      } catch (error) {
        if (this.stages.get(roomId)?.current(selection) && (local ? this.local.get(screenId) === local
          : captureId && this.app?.captureId(screenId) === captureId)) await this.retireOwnedScreen(screenId);
        throw error;
      }
      this.retireWatchPlayer(watchId, "screen-replacement");
      this.refreshActivity();
    }
  }

  private async previewCommittedCapture(roomId: string, id: string, current: () => boolean, selection: SourceSelection): Promise<void> {
    // Room confirmation replaces the shared video even if the local preview fails.
    const retirement = this.finishScreenSelection(roomId, id, selection);
    const preview = this.watching.has(id) ? undefined : this.watch(id, roomId, selection.controller.signal);
    const results = await Promise.allSettled([retirement, preview]);
    if (!current()) throw new DOMException("Capture stopped", "AbortError");
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }
  setWatchPlayback = (id: string, patch: Partial<Pick<WatchPlayback, "paused" | "position" | "rate">>): Promise<void> => {
    const player = this.watchPlayer(id);
    if (!player?.owner) return Promise.reject(new Error("not_watch_owner"));
    return player.serialize(async () => {
      if (this.watchPlayer(id) !== player) return;
      await player.editPlayback(patch);
    });
  };
  private activateWatchOwner(id: string, player: WatchPlayer): void {
    const page = player.media.page;
    if (page instanceof AppPage) {
      page.onSharePicker = () => {
        const activity = this.view.state?.watchActivities.find(value => value.id === id && value.sessionId === this.view.sessionId);
        if (!activity || this.watchPlayer(id) !== player || !player.owner || player.signal.aborted
          || this.stages.get(player.roomId)?.selectionFor({ kind: "watch", id })) return;
        this.stage(player.roomId).selectSource({ kind: "watch", id }, page);
        this.patch({});
        window.dispatchEvent(new CustomEvent("piik-watch-source-picker", { detail: { roomId: player.roomId, activityId: id } }));
      };
      const reconcile = () => {
        if (this.watchPlayer(id) === player && this.view.connection === "connected")
          void this.reconcileWatchBytes(id, player).catch(() => {});
      };
      const release = page.listenMediaSources(reconcile);
      let previous: WatchByteSource | undefined;
      const publicationChanged = () => {
        const declared = this.view.state?.watchActivities.find(activity => activity.id === id)?.byteSource;
        if (previous === declared || (previous && sameWatchByteSource(previous, declared))) return;
        previous = declared;
        if (declared) reconcile();
      };
      const unsubscribe = this.subscribe(publicationChanged);
      player.signal.addEventListener("abort", () => { release(); unsubscribe(); }, { once: true });
      publicationChanged();
    }
    player.activate(async playback => {
      if (this.watchPlayer(id) === player && this.view.connection === "connected")
        await this.request({ type: "update_watch", roomId: player.roomId, id, playback }, undefined, player.roomId);
    });
  }
  resumeWatch = async (id: string): Promise<void> => {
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
  };
  cameraPreviews = (signal: AbortSignal, publish: (sources: CameraPreview[]) => void): Promise<void> =>
    loadCameraPreviews(signal, publish, [...this.local.values()].find(capture => capture.camera
      && capture.stream.getVideoTracks().some(track => track.readyState === "live"))?.stream);
  nativeSources = async (signal?: AbortSignal): Promise<NativeCaptureSources> => {
    signal?.throwIfAborted();
    const app = await this.connectApp(signal);
    const sources = await app.sources(signal);
    if (this.app !== app || !app.connected || this.closed) throw new Error("app_context_changed");
    if (this.view.encodingExecution === "software" && !sources.softwareEncodingCodecs.length)
      this.patch({ encodingExecution: "auto" });
    return sources;
  };
  private soundScope(source?: NativeCaptureTarget, options?: Pick<NativeCaptureSelection, "renderEndpointId" | "excludeAudio">): string {
    if (source?.kind === "window") return `process:${audioApplicationKey(source)}`;
    if (options?.excludeAudio) return `excluding:${audioApplicationKey(options.excludeAudio)}`;
    if (options?.renderEndpointId) return `endpoint:${options.renderEndpointId}`;
    return "system";
  }

  soundCarrier = (roomId: string, target: SourceTarget, source?: NativeCaptureTarget,
    options?: Pick<NativeCaptureSelection, "renderEndpointId" | "excludeAudio">): string | undefined => {
    const stage = this.stages.get(roomId);
    if (!stage) return;
    const ownId = stage.screenFor(target)?.id;
    const scope = this.soundScope(source, options);
    for (const screen of stage.screens.values())
      if (screen.id !== ownId && screen.soundScope === scope) return screen.id;
    for (const selection of stage.sourceSelections())
      if (selection.screenId !== ownId && selection.soundScope === scope) return selection.screenId;
    return undefined;
  };

  externalInput = (roomId: string, target: SourceTarget) => {
    const share = this.stages.get(roomId)?.screenFor(target);
    const input = share && this.app?.externalInput(share.id);
    return input && { ...input, publicationId: share!.id };
  };
  cancelExternalScreen = (roomId: string, target: SourceTarget): Promise<void> => {
    if (this.sourceSelectionCommitting(roomId, target)) return Promise.resolve();
    const share = this.stages.get(roomId)?.screenFor(target), app = this.app;
    const candidate = share && app?.externalInput(share.id);
    if (!share || !app || !candidate || candidate.state === "live") return Promise.resolve();
    return this.action(`stop:${share.id}`, async () => {
      delete share.armedTarget;
      await app.cancelExternalInput(share.id);
      this.forgetInactiveScreen(share.id);
      this.patch({});
    });
  };
  startExternalScreen = (roomId: string, target: SourceTarget): Promise<void> => this.action(sourceActionKey(roomId, target), async () => {
    const { share, selection, current } = this.selectScreen(roomId, target);
    try {
      const app = await this.connectApp(selection.controller.signal);
      if (!current()) throw new DOMException("Input cancelled", "AbortError");
      await app.prepareExternalInput(share.id, roomId);
      if (!current()) throw new DOMException("Input cancelled", "AbortError");
      share.armedTarget = target;
      this.patch({});
    } finally { this.finishSourceSelection(roomId, selection); }
  }, false);
  private async commitExternalScreen(app: ChannelApp, event: Extract<NativeExternalInputState, { state: "prepared" | "live" }>): Promise<void> {
    const stage = this.screenStage(event.publicationId);
    const share = stage?.screens.get(event.publicationId);
    if (!stage || !share?.armedTarget) return;
    const { roomId } = stage;
    const armed = share.armedTarget;
    const target: SourceTarget = armed.kind === "watch" ? armed : { kind: "screen", id: share.id };
    const input = app.externalInput(share.id);
    const prepared = () => this.app === app && stage.screens.get(share.id) === share
      && share.armedTarget === armed && app.externalInput(share.id) === input && input?.state === "prepared" && input.captureId === event.captureId
      && this.view.state?.channel.rooms.some(room => room.id === roomId && can(room, "read") && room.available);
    const busy = () => stage.selectionFor(target) || this.pendingActions.has(sourceActionKey(roomId, target)) || this.pendingActions.has(`stop:${share.id}`)
      || (this.local.has(share.id) && share.qualityEdit?.current());
    while (prepared() && busy()) {
      await new Promise<void>(resolve => {
        const unsubscribe = this.subscribe(() => {
          if (prepared() && busy()) return;
          unsubscribe();
          resolve();
        });
      });
    }
    if (!prepared()) return;
    return this.action(sourceActionKey(roomId, target), async () => {
      const selection = stage.selectSource(target);
      selection.screenId = share.id;
      selection.committing = true;
      this.patch({});
      const current = () => this.app === app && stage.screens.get(share.id) === share
        && stage.current(selection)
        && app.externalInput(share.id)?.captureId === event.captureId;
      try {
        let codec;
        try {
          codec = captureCodec(event.codec);
          if (this.local.has(share.id)) await this.request({ type: "transfer_source", publicationId: share.id, toSessionId: event.sessionId }, undefined, roomId);
          if (!current()) throw new DOMException("Input cancelled", "AbortError");
          await app.commitCapture(share.id, event.captureId);
        } catch (error) {
          if (current()) await app.cancelCapture(share.id).catch(() => {});
          throw error;
        }
        if (!current()) return;
        share.armedTarget = { kind: "screen", id: share.id };
        delete share.soundScope;
        share.native = undefined;
        share.paused = undefined;
        share.codec = automaticVideoCodecPreference(codec);
        this.retireCapture(share.id);
        const remoteControls = new Map(this.view.remoteControls);
        remoteControls.delete(share.id);
        this.patch({ remoteControls });
        await this.previewCommittedCapture(roomId, share.id, current, selection);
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
    return share?.native && { ...share.native, current: !this.local.has(share.id) && !!this.app?.screens.has(share.id) };
  };

  sourceMicrophone = (publicationId: string) => {
    const share = this.screenStage(publicationId)?.screens.get(publicationId);
    if (!share) return undefined;
    const local = this.local.get(publicationId);
    const browser = local?.kind === "screen";
    const actual = browser ? { ...share.microphone, enabled: !!local.audio?.microphoneEnabled }
      : this.app?.sourceMicrophone(publicationId) ?? { enabled: false, deviceId: "", volume: 1 };
    return { ...actual, browser, canDisable: browser ? !!local.audio : !!this.app?.hasSourceAudioControl(publicationId),
      available: browser ? !!local.audio?.outputGainAvailable : !!this.app?.hasSourceAudioControl(publicationId),
      requested: share.microphoneChange?.current() ? share.microphoneChange.requested?.settings ?? actual : actual };
  };

  sourceMicrophones = (publicationId: string, signal?: AbortSignal) => this.local.get(publicationId)?.kind === "screen"
    ? browserCaptureDevices("audioinput") : this.app?.hasSourceAudioControl(publicationId) ? this.app.sourceMicrophones(signal) : Promise.resolve([]);

  setSourceMicrophone = (publicationId: string, settings: SourceMicrophoneSettings): Promise<void> => {
    const stage = this.screenStage(publicationId);
    const share = stage?.screens.get(publicationId);
    const actual = this.sourceMicrophone(publicationId);
    const local = this.local.get(publicationId), app = this.app;
    const stopping = settings.enabled === false && actual?.canDisable;
    if (!stage || !share || stage.selectionFor({ kind: "screen", id: publicationId }) && !stopping || !actual?.available) return Promise.reject(new Error("microphone_unavailable"));
    const running = share.microphoneChange?.current() ? share.microphoneChange : undefined;
    if (running && !running.requested && !stopping) return running.promise;
    const next = { ...actual.requested, ...settings };
    if (!Number.isFinite(next.volume) || next.volume < 0 || next.volume > 2) return Promise.reject(new Error("invalid_audio_settings"));
    type Edit = NonNullable<ScreenShare["microphoneChange"]>;
    const request: NonNullable<Edit["requested"]> = { settings: next };
    const applyNative = ({ enabled, deviceId, volume }: SourceMicrophoneConfiguration) =>
      app!.setSourceMicrophone(publicationId, stage.roomId, { enabled, deviceId, volume });
    if (running) {
      running.requested = request;
      if (stopping && local?.audio) void local.audio.setMicrophone(false, share.microphone);
      else if (stopping && app) {
        // Start immediately to cancel Native preparation. The loop awaits this same request.
        request.started = applyNative(next);
        void request.started.catch(() => {});
      }
      this.patch({});
      return running.promise;
    }
    const captureId = app?.captureId(publicationId);
    if (!local && !captureId) return Promise.reject(new Error("microphone_unavailable"));
    const current = (): boolean => share.microphoneChange === edit && stage.screens.get(publicationId) === share
      && (local ? this.local.get(publicationId) === local : this.app === app && app?.captureId(publicationId) === captureId);
    let settle!: (work: Promise<void>) => void;
    const promise = new Promise<void>(resolve => { settle = resolve; });
    const edit: Edit = share.microphoneChange = { current, requested: request, promise };
    const apply = async () => {
      try {
        while (current()) {
          const requested = edit.requested;
          if (!requested) throw new DOMException("Capture cancelled", "AbortError");
          const wanted = requested.settings;
          try {
            if (local?.kind === "screen" && local.audio) {
              const input = { deviceId: wanted.deviceId, volume: wanted.volume,
                voiceProcessing: wanted.voiceProcessing ?? share.microphone.voiceProcessing };
              if (wanted.enabled !== local.audio.microphoneEnabled || wanted.enabled && (input.deviceId !== share.microphone.deviceId
                || input.voiceProcessing !== share.microphone.voiceProcessing)) await local.audio.setMicrophone(wanted.enabled, input);
              else {
                local.audio.microphoneVolume(input.volume);
                await Promise.resolve(); // Gain edits share the same latest-wanted operation.
              }
              if (!current()) throw new DOMException("Capture cancelled", "AbortError");
              share.microphone = input;
            } else {
              await (requested.started ?? applyNative(wanted));
              if (!current()) throw new DOMException("Capture cancelled", "AbortError");
            }
          } catch (error) {
            if (!current()) throw new DOMException("Capture cancelled", "AbortError");
            if (edit.requested && requested !== edit.requested) continue;
            throw error;
          }
          if (requested === edit.requested) return;
          this.patch({});
        }
        throw new DOMException("Capture cancelled", "AbortError");
      } finally {
        if (share.microphoneChange === edit) share.microphoneChange = undefined;
        this.patch({});
      }
    };
    settle(apply());
    return promise;
  };

  screenEncodingExecution = (publicationId: string) => this.screenStage(publicationId)?.screens.get(publicationId)?.encodingExecution;

  screenCodec = (publicationId: string) => {
    const share = this.screenStage(publicationId)?.screens.get(publicationId);
    return share && { mode: share.codecMode, primary: share.codec?.primary };
  };

  screenQuality = (publicationId: string) => this.screenStage(publicationId)?.screenQuality(publicationId);
  setScreenQuality = (publicationId: string, profile: QualityProfile): Promise<void> =>
    this.screenStage(publicationId)?.setScreenQuality(publicationId, profile) ?? Promise.reject(new Error("capture_unavailable"));

  sourceAudio = (publicationId: string) => {
    const stage = this.screenStage(publicationId), share = stage?.screens.get(publicationId);
    if (!stage || !share) return undefined;
    const local = this.local.get(publicationId);
    const canMute = !!local?.audio?.outputGainAvailable || !!this.app?.hasSourceAudioControl(publicationId);
    if (!local && !canMute) return undefined;
    const sourceAudioAvailable = local ? !!local.audio?.sourceAudioAvailable : !!this.app?.hasSourceAudio(publicationId);
    const hasAudio = local ? !!local.audio?.audioAvailable : sourceAudioAvailable || !!this.app?.sourceMicrophone(publicationId)?.enabled;
    return { ...share.volume, bitrate: screenAudioBitrate(share.profile.maxAudioBitrate),
      sourceAudioAvailable, hasAudio, available: hasAudio && (!local || !!local.audio?.outputGainAvailable), canMute,
      busy: stage.sourceEditPending(publicationId) && !this.app?.hasSourceAudioControl(publicationId) };
  };

  setSourceAudio = (publicationId: string, settings: { bitrate?: number; level?: number; muted?: boolean }): Promise<void> => {
    const stage = this.screenStage(publicationId), share = stage?.screens.get(publicationId);
    const local = this.local.get(publicationId);
    const stopping = settings.bitrate === undefined && (settings.muted === true || settings.level === 0) && !!local?.audio?.outputGainAvailable;
    const native = this.app?.hasSourceAudioControl(publicationId);
    if (!stage || !share || stage.sourceEditPending(publicationId) && !(settings.bitrate === undefined && (stopping || native)))
      return Promise.reject(new Error("capture_unavailable"));
    const volume = { level: settings.level ?? share.volume.level, muted: settings.muted ?? share.volume.muted };
    const profile = { ...share.profile, maxAudioBitrate: settings.bitrate ?? screenAudioBitrate(share.profile.maxAudioBitrate) };
    if (!supportsCaptureProfile(profile) || !Number.isFinite(volume.level) || volume.level < 0 || volume.level > 2) return Promise.reject(new Error("invalid_audio_settings"));
    let appliedVolume = share.volume, appliedProfile = share.profile;
    if (settings.bitrate !== undefined) share.requestedAudioBitrate = settings.bitrate;
    share.profile = profile; share.volume = volume;
    if (stopping) local!.audio!.setVolume(0);
    if (share.audioChange) {
      this.patch({});
      return share.audioChange;
    }
    const current = () => stage.screens.get(publicationId) === share;
    const apply = async () => {
      try {
        do {
          const volume = share.volume, profile = share.profile;
          const requestedBitrate = share.requestedAudioBitrate;
          const local = this.local.get(publicationId);
          try {
            if (local) {
              const gain = volume.muted ? 0 : volume.level;
              if (local.audio?.outputGainAvailable) local.audio.setVolume(gain);
              else if (gain !== (appliedVolume.muted ? 0 : appliedVolume.level)) throw new Error("source_audio_unavailable");
              appliedVolume = volume;
              await this.media.configureLocalAudio(publicationId, profile.maxAudioBitrate!);
              if (!current() || this.local.get(publicationId) !== local) throw new DOMException("Capture cancelled", "AbortError");
              appliedProfile = profile;
            }
            const app = this.app;
            if (app?.hasSourceAudioControl(publicationId)) {
              await app.setSourceAudio(publicationId, profile.maxAudioBitrate!, volume.muted ? 0 : volume.level);
              if (this.app !== app) throw new DOMException("Capture cancelled", "AbortError");
            } else if (!local) throw new Error("capture_unavailable");
          } catch (error) {
            if (!current()) throw new DOMException("Capture cancelled", "AbortError");
            if (volume !== share.volume) continue;
            // The Browser adopted this gain when it took over the publication.
            if (!local && this.local.has(publicationId)) return;
            throw error;
          }
          if (!current()) throw new DOMException("Capture cancelled", "AbortError");
          appliedVolume = volume; appliedProfile = profile;
          if (requestedBitrate !== undefined) {
            if (share.requestedAudioBitrate === requestedBitrate) share.requestedAudioBitrate = undefined;
            this.setQuality({ ...this.view.quality, maxAudioBitrate: requestedBitrate });
          }
          if (volume === share.volume) return;
        } while (current());
        throw new DOMException("Capture cancelled", "AbortError");
      } catch (error) {
        if (current()) {
          share.volume = appliedVolume;
          share.profile = { ...share.profile, maxAudioBitrate: appliedProfile.maxAudioBitrate };
          this.patch({});
        }
        throw error;
      }
    };
    share.audioChange = apply().finally(() => { share.audioChange = undefined; share.requestedAudioBitrate = undefined; this.patch({}); });
    this.patch({});
    return share.audioChange;
  };
  startNativeScreen = (roomId: string, sourceTarget: SourceTarget, { target, audio, excludeAudio, showCaptureBorder, renderEndpointId }: NativeCaptureSelection): Promise<void> => this.action(sourceActionKey(roomId, sourceTarget), async () => {
    const { share, selection, current } = this.selectScreen(roomId, sourceTarget);
    const signal = selection.controller.signal;
    const native = { target, audio, renderEndpointId, excludeAudio: target.kind === "display" ? excludeAudio : undefined, showCaptureBorder };
    let app: ChannelApp | undefined;
    let ownsPreparation = false;
    try {
      if (audio && this.soundCarrier(roomId, sourceTarget, target, native)) throw new Error("source_audio_unavailable");
      if (audio) { selection.soundScope = this.soundScope(target, native); this.patch({}); }
      app = await this.connectApp(signal);
      if (!current()) throw new DOMException("Capture cancelled", "AbortError");
      const codecMode = share.codec?.primary ?? (share.codecMode === "auto"
        && app.supportsCaptureCodec("vp8") && !supportsH264Receive() ? "vp8" : share.codecMode);
      const preparing = app.prepareCapture(share.id, roomId, {
        ...native, excludeAudio: audio ? native.excludeAudio : undefined, renderEndpointId: audio ? renderEndpointId : undefined,
        profile: share.profile, codecMode, encodingExecution: share.encodingExecution, gain: share.volume.muted ? 0 : share.volume.level,
      });
      this.patch({});
      const prepared = await preparing;
      ownsPreparation = true;
      if (!current() || this.app !== app) throw new DOMException("Capture cancelled", "AbortError");
      const codec = captureCodec(prepared.codec);
      selection.committing = true;
      this.patch({});
      if (this.local.has(share.id)) await this.request({ type: "transfer_source", publicationId: share.id, toSessionId: prepared.sessionId }, undefined, roomId);
      if (!current()) throw new DOMException("Capture cancelled", "AbortError");
      const replacesCapture = app.captureId(share.id) !== undefined;
      await app.commitCapture(share.id, prepared.captureId);
      ownsPreparation = false;
      if (!current()) throw new DOMException("Capture cancelled", "AbortError");
      this.nativeShares.set(share.id, { roomId, roomName: this.view.state?.channel.rooms.find(room => room.id === roomId)?.name ?? roomId,
        title: target.title, captureId: prepared.captureId, sessionId: prepared.sessionId, share });
      share.native = native;
      share.soundScope = selection.soundScope;
      delete share.armedTarget;
      share.paused = undefined;
      share.codec ??= share.codecMode === "auto" ? automaticVideoCodecPreference(codec) : manualVideoCodecPreference(codec);
      this.retireCapture(share.id);
      const remoteControls = new Map(this.view.remoteControls);
      if (replacesCapture) remoteControls.delete(share.id);
      this.patch({ remoteControls });
      await this.previewCommittedCapture(roomId, share.id, () => current() && this.app === app, selection);
    } catch (error) {
      if (ownsPreparation) await app?.cancelCapture(share.id).catch(() => {});
      throw error;
    } finally { this.finishSourceSelection(roomId, selection); }
  }, false);
  setScreenDirectLimit = async (publicationId: string, limit: number | null): Promise<void> => {
    const publication = this.view.state?.publications.find(value => value.id === publicationId && value.kind === "screen");
    if (!publication) throw new Error("publication_unavailable");
    if (this.view.connection !== "connected") throw new Error("disconnected");
    if (limit !== null && !Number.isInteger(limit)) throw new Error("invalid_relay_capacity");
    const key = "direct-limit:" + publicationId;
    if (this.local.get(publicationId)?.kind === "screen" && publication.sessionId === this.view.sessionId) {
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
    if (this.local.get(publicationId)?.kind === "screen" && publication.sessionId === this.view.sessionId) {
      await this.action(`title:${publicationId}`, () => this.request({ type: "set_title", publicationId, title: normalized }, undefined, publication.roomId), false);
    } else if (this.app?.screens.has(publicationId)) {
      await this.action(`title:${publicationId}`, () => this.app!.setCaptureTitle(publicationId, normalized), false);
    } else throw new Error("not_publication_owner");
  };
  setScreenPaused = async (publicationId: string, paused: boolean): Promise<void> => {
    const publication = this.view.state?.publications.find(value => value.id === publicationId && value.kind === "screen");
    if (!publication) throw new Error("publication_unavailable");
    if (this.local.get(publicationId)?.kind === "screen" && publication.sessionId === this.view.sessionId) {
      const local = this.local.get(publicationId)!, share = this.stages.get(publication.roomId)?.screens.get(publication.id);
      if (share) share.paused = paused;
      setMediaPaused(local.stream, paused);
      if (local.audio) setMediaPaused(local.audio.sourceStream, paused);
      this.media.setLocalPaused(publicationId, paused);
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
    const local = this.local.get(publicationId);
    const app = this.app;
    const native = this.nativeShares.get(publicationId);
    if (successorWatchId) {
      if (local) {
        await this.request({ type: "unpublish", publicationId, successorWatchId }, undefined, local.roomId);
        if (this.local.get(publicationId) !== local) throw new DOMException("Capture replaced", "AbortError");
        this.retireCapture(publicationId);
        await this.app?.cancelExternalInput(publicationId);
      } else {
        if (!this.app) throw new Error("capture_unavailable");
        await this.app.stopCapture(publicationId, successorWatchId);
      }
    }
    if (successorWatchId) {
      this.nativeShares.delete(publicationId);
      for (const stage of this.stages.values()) stage.screenRemoved(publicationId);
      this.retireWatch(publicationId);
      this.refreshActivity();
      return;
    }

    const stopping = app?.stopCapture(publicationId);
    if (local && !native) {
      for (const stage of this.stages.values()) stage.screenRemoved(publicationId);
      await Promise.all([stopping, this.retireScreenPublication(publicationId)]);
      return;
    }

    const browserStopped = local && this.retireScreenPublication(publicationId);
    const [stopped] = await Promise.all([stopping, browserStopped]);
    if (!stopped || this.app !== app || app?.captureId(stopped) || this.local.has(stopped)) return;

    this.nativeShares.delete(stopped);
    for (const stage of this.stages.values()) stage.screenRemoved(stopped);
    await this.retireScreenPublication(stopped);
  }

  private async retireScreenPublication(publicationId: string): Promise<void> {
    const browser = this.local.get(publicationId);
    if (browser) this.retireCapture(publicationId);
    this.retireWatch(publicationId);
    this.forgetInactiveScreen(publicationId);
    this.refreshActivity();
    if (browser && this.view.connection === "connected")
      await this.request({ type: "unpublish", publicationId }, undefined, browser.roomId);
  }

  joinVoice = this.voice.join;
  leaveVoice = this.voice.leave;
  setMuted = this.voice.setMuted;
  toggleVoiceShortcut = this.voice.toggleShortcut;
  setDeafened = this.voice.setDeafened;
  canUnmute = this.voice.canUnmute;
  voiceMicrophonePending = this.voice.microphonePending;
  voiceBusy = this.voice.busy;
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
    const values = new Map(this.view.voicePlaybackByUser);
    const value = { volume: 1, muted: false, ...values.get(userId), ...patch };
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

  joinAsNewIdentity = (): void => {
    this.close();
    this.connect(undefined, true);
  };

  private rejectRequests(message: string): void {
    for (const [requestId, request] of this.requests) { this.retireRequest(requestId); request.reject(new Error(message)); }
  }

  private releaseSessionResources(): void {
    this.offlineCandidates = [];
    this.forwardingBudget?.free();
    this.forwardingBudget = undefined;
    this.roomSnapshot = undefined;
    this.clearReadings();
    this.readingRooms.clear();
    this.captureLifetime.abort();
    this.captureLifetime = new AbortController();
    for (const stage of this.stages.values()) stage.close();
    this.stages.clear();
    this.intents.clear();
    this.app?.stopCaptures(this.nativeShares);
    this.input.reset();
    this.delivery.reset();
    this.attachments.reset();
    for (const capture of this.local.values()) capture.audio?.dispose();
    this.media.reset();
    this.local.clear();
    this.localNativeEndpoints.clear();
    this.voice.close();
    for (const id of this.watching.keys()) this.retireWatch(id);
  }

  private retireCapture(id: string): void {
    this.local.get(id)?.audio?.dispose();
    this.local.delete(id);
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
      publications: state.publications.filter(publication => publication.sessionId !== sessionId || this.local.has(publication.id)
        || this.stages.get(publication.roomId)?.screens.has(publication.id)).map(publication => {
          const share = this.stages.get(publication.roomId)?.screens.get(publication.id);
          return publication.kind === "screen" ? { ...publication,
            paused: this.local.has(publication.id) && share ? share.paused ?? publication.paused : publication.paused,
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
        || value.mode === "direct" && !!this.waitingFor(value.id);
    });
    return {
      watchActivities: state.watchActivities.filter(activity => activity.sessionId !== sessionId || this.watchPlayer(activity.id))
        .map(activity => ({ ...activity, viewerSessionIds: activity.viewerSessionIds.filter(id =>
          id !== sessionId || watchSubscriptions.some(sub => sub.id === activity.id)) })),
      watchSubscriptions,
    };
  }

  private beginRecovery(): void {
    for (const { reader } of this.readings.values()) reader.disconnect();
  }

  close = (): void => {
    this.closeConnection();
  };

  private closeConnection(): void {
    this.releaseDebug?.(); this.releaseDebug = undefined;
    this.feedbackImports.clear();
    this.closed = true;
    this.releasePreferenceListener?.();
    this.releasePreferenceListener = undefined;
    this.feedbackAudio.close();
    if (this.retry !== null) clearTimeout(this.retry);
    this.retry = null;
    this.hosting.release();
    this.releaseApp();
    this.write({ type: "leave" });
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    this.rejectRequests("closed");
    this.outgoingMessages.clear();
    this.releaseSessionResources();
    this.conversation.close();
    this.profileLoads.clear(); this.missingProfiles.clear();
    this.patch({ connection: "closed", state: null, sessionId: null, self: null, profiles: new Map() });
  }
}
