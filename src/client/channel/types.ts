import type { NativeCaptureSelection } from "../native/capture-selection";
import type { WatchMediaSources } from "./watch-page-media";
import type { WatchOffer } from "./watch-plan";
import type { NativePageCandidate, NativePageMpdCatalog, NativePageMpdSelection } from "../native/wire";
import type { WatchMedia } from "./watch-media";
import type { WatchPlayer } from "./watch-playback";
import type { WatchPlayback, WatchMode } from "./protocol";
import type { ChannelMessage, ChannelSnapshot, ChannelTopology, ChannelUser, DomainSettings, HostingMode, RoomCreationPolicy, RoomInvitationState, RoomSettings, SourceReactionSnapshot, ChatOptions, ProfilePage, ProfileUpdate } from "./protocol";
export type { ChatOptions } from "./protocol";
import type { ChannelAttachments, DraftFile } from "./attachments";
import type { FeedbackCue } from "./feedback-audio";
import type { RoomCopyInfo } from "./backup-archive";
import type { NativeCaptureTarget, EncodingExecution } from "../native/wire";
import type { AppPageMediaSelection, BackgroundVoiceShortcuts, NativeCaptureRequest, NativeCaptureSources, NativeExternalInput, ChannelRemoteControlState, NativeConnectionMetrics, NativeRelayCapacity } from "./app-link";
import type { RemoteStopShortcut } from "../native/wire";
import type { InputTransport } from "../remote-control/input-route";
import type { RemoteControlMode } from "../remote-control/protocol";
import type { QualityProfile } from "../media/quality";
import type { RoomInteractionSession } from "../lib/room-interactions";
import type { RoomPreferences } from "../lib/room-preferences";
import type { CaptureDevice } from "../media/capture-devices";
import type { MicrophoneMode } from "../media/voice-gate";
import type { VoiceToggleAction } from "./voice-shortcut-binding";
import type { BrowserCaptureSource } from "../media/quality";
import type { loadCameraPreviews } from "../media/camera-previews";
import type { CommentaryInput } from "../media/host-audio";
import type { BrowserVideoCodec, BrowserVideoCodecMode, SenderVideoCodec } from "../webrtc/video-codec";
import type { ScreenPlaybackError } from "../media/viewer-playback";
import type { ChannelMedia } from "./media";
import type { ConnectionMetrics } from "../types";
import type { TunnelAddress, TemporaryAddress } from "../native/temporary-address";

export interface ChannelMediaMetric {
  pairId: string;
  flowId: string;
  publicationId: string;
  peerId: string;
  direction: "send" | "receive";
  media: "video" | "audio";
  metrics: ConnectionMetrics;
}

export interface ChannelMediaMetrics {
  samples: ChannelMediaMetric[];
  unavailable: boolean;
}

export interface ChannelConnectionSample extends ChannelMediaMetric {
  sampleAgeMs?: number;
  ownerSessionId: string;
  connectionId: string;
  selected: boolean;
}

export type SourceMicrophoneConfiguration = Omit<CommentaryInput, "voiceProcessing"> & { enabled: boolean; voiceProcessing?: boolean };
export type SourceMicrophoneSettings = Partial<SourceMicrophoneConfiguration>;

export interface ChannelScreenInput {
  flowId: string;
  stream: MediaStream;
  selected: boolean;
  switchReady: boolean;
}

/** How far this endpoint has come in receiving a publication it asked for, a picture or a voice, and from which immediate peer. */
export interface ReceiveStage {
  // Ready describes the selected input. Presentation is established by its consumer.
  step: "requesting" | "routing" | "connecting" | "connected" | "ready";
  peerId?: string;
  flowId?: string;
  since?: number;
}

export type ScreenPresentation = "prepared" | "waiting" | "failed" | "shown";

export type ScreenBufferStatus = "supported" | "unsupported" | "failed" | null;

/** Why this device could not open a room whose saved data it holds. */
export type RoomOpenFailure = "unsupported_version" | "unreadable" | "installation_mismatch";

/** Name a Browser room store failure. A missing room is not a failure; the caller skips it. */
export function roomOpenFailure(error: unknown): RoomOpenFailure {
  return error instanceof Error && error.message === "unsupported_storage_version" ? "unsupported_version" : "unreadable";
}

export type CaptureOptions = { audio?: boolean; showCaptureBorder?: boolean; showCursor?: boolean };

export interface ChannelView {
  recoveringViews?: ReadonlyMap<string, { roomId: string; kind: "screen" | "watch" }>;
  waitingWatchPages?: ReadonlySet<string>;
  watchPlayers: ReadonlyMap<string, WatchPlayer>;
  pendingOwnedWatches?: readonly Pick<import("./protocol").WatchActivity, "id" | "roomId" | "userId" | "sessionId" | "source" | "playback">[];
  pagePlayer: boolean;
  canManageSiteAddress?: boolean;
  /** Temporary public address state owned by the hosting App, when connected. */
  temporaryAddress?: TemporaryAddress;
  /** The tunnel node's address of the channel the connected App hosts. */
  tunnelAddress?: TunnelAddress;
  externalScreenInputAvailable: boolean;
  /** The connected App offers the system's picker in place of windows and screens. */
  captureSystemPicker?: boolean;
  screenBufferTargetMs: number | null;
  screenBufferStatus: ScreenBufferStatus;
  feedbackSound: RoomPreferences["feedbackSound"];
  quality: QualityProfile;
  videoCodecMode: BrowserVideoCodecMode;
  encodingExecution: EncodingExecution;
  /** Source picker switches the person changed: defaults for the next new source, never a running capture's. */
  captureOptions: CaptureOptions;
  interactionsByRoom: ReadonlyMap<string, RoomInteractionSession>;
  sourceReactions: ReadonlyMap<string, SourceReactionSnapshot>;
  voiceInput: RoomPreferences["voiceInput"];
  /** When the shared voice microphone transmits; mute overrides it. */
  voiceTransmission: RoomPreferences["voiceTransmission"];
  voicePlaybackByUser: ReadonlyMap<string, { volume: number; muted: boolean }>;
  listeningVolume: number;
  appConnected: boolean;
  appControlConnected?: boolean;
  nativePreparation?: readonly import("./app-link").NativePreparation[];
  appPort?: number;
  /** Verified App control endpoint, including while Native admission is pending. */
  diagnosticAppPort?: number;
  backgroundVoiceShortcuts?: BackgroundVoiceShortcuts;
  browserScreenActive: boolean;
  ownedScreens: ReadonlySet<string>;
  nativeShares?: readonly { id: string; roomId: string; roomName: string; title: string }[];
  /** Local playback provenance, independent of this page's capture controls. */
  localScreens: ReadonlySet<string>;
  state: ChannelSnapshot | null;
  sessionId: string | null;
  self: ChannelUser | null;
  profiles: ReadonlyMap<string, ChannelUser>;
  connection: "connecting" | "connected" | "reconnecting" | "closed";
  /** Previously readable rooms awaiting their writer on a fresh session, each with the name its row had. Grants come only from state. */
  recoveringRooms?: ReadonlyMap<string, string>;
  messagesByRoom: Record<string, ChannelMessage[]>;
  /** This page's chat send in each room that its room writer has not answered yet. */
  sendingByRoom: Readonly<Record<string, SendingMessage>>;
  historyChangesByRoom: Record<string, RoomHistoryChanges>;
  forwardingLimit: number;
  appForwarding: NativeRelayCapacity | null;
  historyByRoom: Record<string, { hasMore: boolean; before?: number; atLatest: boolean; emptyThrough?: number }>;
  readByRoom: Record<string, number>;
  streams: ReadonlyMap<string, MediaStream>;
  screenInputs: ReadonlyMap<string, readonly ChannelScreenInput[]>;
  receiveStage(publicationId: string): ReceiveStage | undefined;
  waitingForScreen?(publicationId: string): boolean;
  screenUnwatchPending?(publicationId: string): boolean;
  inputChannels: ReadonlyMap<string, InputTransport>;
  remoteControls: ReadonlyMap<string, ChannelRemoteControlState>;
  error: string | null;
  hostingRestoreFailure?: string;
  errorRoomId?: string;
  /** The room whose invitation link the site refused. Its entry says so in place of its note. */
  refusedInvitation?: string;
  retryInvitation?: { current(roomId: string): boolean; retry(): void };
  /** Rooms this device should host but could not open, owned by its local hosting runtime. */
  roomOpenFailures: ReadonlyMap<string, RoomOpenFailure>;
  siteURL: string | null;
  pending: ReadonlySet<string>;
}

export interface RoomHistoryChanges {
  clearedThrough: number;
  deleted: ReadonlySet<number>;
}

export function messageRemoved(changes: RoomHistoryChanges | undefined, seq: number): boolean {
  return !!changes && (seq <= changes.clearedThrough || changes.deleted.has(seq));
}

/** A message this page submitted, as its sender's row draws it until the room writer confirms the message. */
export interface SendingMessage extends ChatOptions {
  text: string;
  attachments: readonly { id: string; name: string; size: number }[];
  /** When this page accepted the send, in epoch milliseconds. */
  submittedAt: number;
}

export interface ChatAttachmentPreparation {
  signal: AbortSignal;
  /** Clear the cancellable preparation before submitting the message. */
  progress(percent: number | null): void;
}

export type HostMediaTarget = "domain" | "app" | "browser";

export type SourceTarget = { kind: "add" | "screen" | "watch"; id: string };

/** This Add was submitted and its ID may still be present at the room writer. */
export class WatchAddInterrupted extends Error {
  constructor(readonly target: SourceTarget, cause: unknown) {
    super(cause instanceof Error ? cause.message : "unknown_outcome", { cause });
    if (cause instanceof Error) this.name = cause.name;
  }
}

export function sourceActionKey(roomId: string, target: SourceTarget): string {
  return `screen:${roomId}:${target.kind}:${target.id}`;
}

/** Whether the session runs an action, for the whole channel or for one ID. */
export function actionPending(pending: ReadonlySet<string>, action: string, id?: string): boolean {
  return pending.has(action) || pending.has(`${action}:${id}`);
}

export interface ChannelActions {
  shareTargets(roomId: string): SourceTarget[];
  soundCarrier(roomId: string, target: SourceTarget, source?: NativeCaptureTarget, options?: Pick<NativeCaptureSelection, "renderEndpointId" | "excludeAudio">): string | undefined;
  startWatch(roomId: string, target: SourceTarget, url: string): Promise<"started" | "choosing">;
  /** Starts from one address; "choosing" means its page or embedded player now asks its sharer which video. */
  watchTogether(roomId: string, target: SourceTarget, url: string): Promise<"started" | "choosing">;
  confirmWatchPreview(roomId: string, target: SourceTarget, preview: WatchMedia): Promise<void>;
  discardWatchPreview(roomId: string, target: SourceTarget, preview: WatchMedia): Promise<void>;
  /** Prepares the first playable offer; an unassociated resource requires preview confirmation. */
  startPageWatch(roomId: string, target: SourceTarget, candidateId: string): Promise<void>;
  prepareWatchEmbed(roomId: string, target: SourceTarget, url: string): Promise<void>;
  watchPreview(roomId: string, target: SourceTarget): WatchMedia | undefined;
  prepareWatchPage(roomId: string, target: SourceTarget | string, url: string): Promise<void>;
  chooseCurrentWatchPage(roomId: string, id: string): Promise<void>;
  watchPage(roomId: string, target: SourceTarget | string): { pageId: string; url: string; candidates: readonly NativePageCandidate[]; activityId?: string; sharesVideoLink?: boolean; watchSources?: WatchMediaSources & { candidateId: string } } | undefined;
  selectWatchPage(roomId: string, target: SourceTarget | string, candidateId: string, mode?: "choose-source" | "original-page"): Promise<boolean>;
  selectWatchSource(roomId: string, target: SourceTarget, offer: WatchOffer): Promise<void>;
  focusWatch(id: string): Promise<void>;
  focusWatchPage(roomId: string, target: SourceTarget | string): Promise<void>;
  joinWatch(id: string, mode?: WatchMode): Promise<void>;
  watchMediaChoices(id: string, signal: AbortSignal, onChange?: (sources: WatchMediaSources) => void): Promise<WatchMediaSources>;
  inspectWatchMpdSource(roomId: string, target: SourceTarget | string, choiceId: string, signal: AbortSignal): Promise<NativePageMpdCatalog>;
  selectWatchMpdSource(roomId: string, target: SourceTarget, selection: NativePageMpdSelection): Promise<void>;
  setWatchByteSource(id: string, choice: AppPageMediaSelection | null, signal?: AbortSignal): Promise<void>;
  watchEmbedPreparation(id: string): import("./watch-media").WatchMedia | undefined;
  cancelWatchPage(id: string): void;
  leaveWatch(id: string): Promise<void>;
  stopWatch(id: string): Promise<void>;
  setWatchPlayback(id: string, patch: Partial<Pick<WatchPlayback, "paused" | "position" | "rate">>): Promise<void>;
  resumeWatch(id: string): Promise<void>;
  setScreenBufferTarget(target: number | null): void;
  queryProfiles(query: { after?: string; query?: string }, signal?: AbortSignal): Promise<ProfilePage>;
  loadProfiles(ids: readonly string[]): Promise<ChannelUser[]>;
  setConversationPopout(roomId: string, document: Document | null): void;
  setFeedbackSound(patch: Partial<RoomPreferences["feedbackSound"]>): void;
  previewFeedbackSound(cue?: FeedbackCue): () => void;
  setFeedbackClip(cue: FeedbackCue, file: File | null): Promise<void>;
  setQuality(profile: QualityProfile): void;
  setVideoCodecMode(mode: BrowserVideoCodecMode): void;
  setEncodingExecution(mode: EncodingExecution): void;
  setCaptureOptions(change: CaptureOptions): void;
  screenEncodingExecution(publicationId: string): EncodingExecution | undefined;
  screenEncodingExecutionEditable(publicationId: string): boolean;
  setScreenEncodingExecution(publicationId: string, execution: EncodingExecution): Promise<void>;
  screenQuality(publicationId: string): { applied: QualityProfile; requested: QualityProfile } | undefined;
  /** `formats`: the formats this share's encoder can send. */
  screenCodec(publicationId: string): { mode: BrowserVideoCodecMode; primary?: BrowserVideoCodec; formats?: readonly SenderVideoCodec[]; editable?: boolean } | undefined;
  setScreenCodec(id: string, mode: BrowserVideoCodecMode): Promise<void>;
  setScreenQuality(publicationId: string, profile: QualityProfile): Promise<void>;
  setScreenPaused(publicationId: string, paused: boolean): Promise<void>;
  setScreenDirectLimit(publicationId: string, limit: number | null): Promise<void>;
  setScreenTitle(publicationId: string, title: string | null): Promise<void>;
  sourceAudio(publicationId: string): { level: number; muted: boolean; bitrate: number; sourceAudioAvailable: boolean; hasAudio: boolean; available: boolean; canMute: boolean; busy: boolean } | undefined;
  setSourceAudio(publicationId: string, settings: { bitrate?: number; level?: number; muted?: boolean }): Promise<void>;
  sourceMicrophone(publicationId: string): SourceMicrophoneConfiguration & { browser: boolean; canDisable: boolean; available: boolean; requested: SourceMicrophoneConfiguration } | undefined;
  setSourceMicrophone(publicationId: string, settings: SourceMicrophoneSettings): Promise<void>;
  sourceMicrophones(publicationId: string, signal?: AbortSignal): Promise<CaptureDevice[]>;
  activateApp(verifiedHealth?: unknown, signal?: AbortSignal): Promise<void>;
  browse(roomId: string): void;
  reopenRoom(roomId: string): Promise<void>;
  roomTopology(roomId: string, publicationId?: string, signal?: AbortSignal): Promise<ChannelTopology>;
  connectionMetrics(roomId: string, publicationId?: string): Promise<ChannelMediaMetrics>;
  appConnectionMetrics(roomId: string, publicationId?: string, signal?: AbortSignal): Promise<NativeConnectionMetrics>;
  discardMessageRetry(roomId: string, bindingId?: string): void;
  sendMessage(roomId: string, text: string, attachments?: DraftFile[], signal?: AbortSignal, options?: ChatOptions, preparation?: ChatAttachmentPreparation): Promise<void>;
  editMessage(roomId: string, messageSeq: number, messageId: string, text: string, mentions: NonNullable<ChatOptions["mentions"]>): Promise<void>;
  deleteMessage(roomId: string, messageSeq: number, messageId: string): Promise<void>;
  purgeRoomHistory(roomId: string): Promise<void>;
  clearLocalRoomCache(roomId: string): Promise<void>;
  markRead(roomId: string, seq: number): void;
  findUnreadMessage(roomId: string, after: number, signal: AbortSignal): Promise<ChannelMessage | null>;
  loadMessage(roomId: string, seq: number): Promise<void>;
  loadHistory(roomId: string): Promise<void>;
  loadLatestHistory(roomId: string): Promise<void>;
  attachments: ChannelAttachments;
  updateProfile(profile: ProfileUpdate): Promise<void>;
  hideOfflineMember(userId: string): Promise<void>;
  updateDomain(settings: Partial<DomainSettings>): Promise<void>;
  setRoomCreationPolicy(policy: RoomCreationPolicy): Promise<void>;
  setHostingMode(mode: HostingMode): Promise<void>;
  hostMediaTargets(signal?: AbortSignal): Promise<HostMediaTarget[]>;
  clearHostMedia(target: HostMediaTarget): Promise<import("./hosting-api").MediaClearResult>;
  exportDomainBackup(signal?: AbortSignal): Promise<Blob>;
  restoreDomainBackup(archive: Blob): Promise<DomainSettings>;
  createRoom(settings: RoomSettings, stillOpening?: () => boolean): Promise<string>;
  updateRoom(roomId: string, settings: Partial<RoomSettings>): Promise<void>;
  deleteRoom(roomId: string, deleteData: boolean, localResult?: AbortSignal): Promise<{ dataRemoved: boolean }>;
  setForwardingLimit(capacity: number): void;
  appRelayCapacity(signal?: AbortSignal): Promise<NativeRelayCapacity>;
  setAppRelayOverride(current: NativeRelayCapacity, capacity: number | null): Promise<NativeRelayCapacity>;
  nativeRoomOpenFailure(roomId: string, operator: "app" | "domain", signal: AbortSignal): Promise<import("./hosting-api").NativeRoomOpenReason | undefined>;
  roomBackupAvailable(roomId: string): Promise<boolean>;
  exportRoomBackup(roomId: string, includeFiles?: boolean, signal?: AbortSignal): Promise<Blob>;
  exportRoomCopy(roomId: string, includeRoomInfo: boolean, includeFiles?: boolean, signal?: AbortSignal): Promise<Blob>;
  inspectRoomCopy(archive: Blob): Promise<{ settings: Partial<RoomCopyInfo>; retainedFileCount: number }>;
  importRoomCopy(archive: Blob, settings: RoomSettings): Promise<{ roomId: string; cached: boolean }>;
  restoreRoomBackup(archive: Blob, roomId?: string): Promise<{ roomId: string; cached: boolean }>;
  /** The room's one code; asking again returns the same code. */
  issueRoomCode(roomId: string, requirePassword: boolean): Promise<string>;
  enterRoomCode(code: string, password?: string): Promise<string>;
  enterRoom(roomId: string, password: string): Promise<void>;
  createRoomInvite(roomId: string): Promise<string | null>;
  getRoomInvite(roomId: string): Promise<RoomInvitationState>;
  revokeRoomAccess(roomId: string, userId: string): Promise<void>;
  startScreen(roomId: string, target: SourceTarget, source?: BrowserCaptureSource, deviceId?: string): Promise<void>;
  cameraPreviews: typeof loadCameraPreviews;
  nativeSources(signal?: AbortSignal): Promise<NativeCaptureSources>;
  /** A share's OBS input. It is `replacing` while the share still sends the picture the input is to replace. */
  externalInput(roomId: string, target: SourceTarget): (NativeExternalInput & { publicationId: string; replacing: boolean; started: boolean }) | undefined;
  prepareExternalScreen(roomId: string, target: SourceTarget): Promise<void>;
  releaseExternalScreen(roomId: string, target: SourceTarget): Promise<void>;
  startExternalScreen(roomId: string, target: SourceTarget): Promise<void>;
  cancelExternalScreen(roomId: string, target: SourceTarget): Promise<void>;
  nativePreview(target: NativeCaptureTarget, signal?: AbortSignal): Promise<string | null>;
  nativeCaptureRequest(roomId: string, target: SourceTarget): NativeCaptureRequest | undefined;
  nativeCaptureSelection(roomId: string, target: SourceTarget): (NativeCaptureSelection & { current: boolean }) | undefined;
  startNativeScreen(roomId: string, target: SourceTarget, selection: NativeCaptureSelection): Promise<void>;
  sourceSelectionCommitting(roomId: string, target: SourceTarget): boolean;
  browserCapturePreparation(roomId: string, target: SourceTarget): "picker" | "preparing" | undefined;
  cancelScreenSelection(roomId: string, target: SourceTarget): Promise<void>;
  stopScreen(publicationId: string): Promise<void>;
  watch(publicationId: string): Promise<void>;
  unwatch(publicationId: string): Promise<void>;
  retryPicture(publicationId: string): Promise<void>;
  screenPresentation(flowId: string, stream: MediaStream, state: ScreenPresentation, playbackError?: ScreenPlaybackError): void;
  voicePlaybackObservation: ChannelMedia["voicePlaybackObservation"];
  screenPlaybackError(publicationId: string): ScreenPlaybackError | undefined;
  screenPreviewFailure(publicationId: string): string | undefined;
  clearScreenPreviewFailure(publicationId: string): void;
  inputPolicy(publicationId: string, mode: RemoteControlMode, password?: string): Promise<void>;
  inputDecide(publicationId: string, requestId: string, allow: boolean): Promise<void>;
  inputSimultaneous(publicationId: string, enabled: boolean): Promise<void>;
  inputShortcut(publicationId: string, key?: number): Promise<RemoteStopShortcut>;
  joinVoice(roomId: string, listenOnly?: boolean, reportError?: boolean): Promise<void>;
  leaveVoice(roomId: string): Promise<void>;
  setMuted(roomId: string, muted: boolean): Promise<void>;
  toggleVoiceShortcut(action: VoiceToggleAction): boolean;
  canUnmute(roomId: string): boolean;
  voiceMicrophonePending(roomId?: string): boolean;
  /** A voice operation in any room or a microphone input change is pending. */
  voiceBusy(): boolean;
  pendingVoiceReadmission?(): string[];
  /** Post-gain linear levels keyed by the speaking endpoint/session, never its relay. */
  voiceActivity(roomId: string, localOnly?: boolean): Promise<ReadonlyMap<string, number>>;
  setDeafened(roomId: string, deafened: boolean): Promise<void>;
  setInputVolume(volume: number): void;
  microphones(): Promise<CaptureDevice[]>;
  configureVoiceInput(settings: Partial<Pick<RoomPreferences["voiceInput"], "deviceId" | "voiceProcessing" | "strongerSuppression">>, reportError?: boolean): Promise<void>;
  setMicrophoneMode(mode: MicrophoneMode, reportError?: boolean): Promise<void>;
  /** Voice activation's threshold, in dBFS. */
  setActivationThreshold(dbfs: number): void;
  /** The talk key is held; only push to talk transmits on it, and mute still overrides it. */
  talk(pressed: boolean): void;
  /** The shared voice microphone's linear level before any gate, while one is captured. */
  microphoneLevel(): number | undefined;
  setListeningVolume(volume: number): void;
  setVoiceVolume(userId: string, volume: number): void;
  setVoiceMuted(userId: string, muted: boolean): void;
  clearError(): void;
  reconnect(): void;
  canReplaceAttempt(): boolean;
  retryTemporaryAddress?(): Promise<void>;
  replaceTemporaryAddress?(): Promise<void>;
  cancelTemporaryAddress?(): Promise<void>;
  retryTunnelAddress?(joinKey?: string): Promise<void>;
  renewTunnelAddress?(): Promise<void>;
  retireTunnelAddress?(): Promise<void>;
}

export type ChannelController = ChannelView & ChannelActions;

export type OwnerBootstrap = { key: string; parameter?: "launch" | "owner"; restoredOwner?: { domainId: string; userId: string } };

export interface ChannelAccount {
  credential?: string;
  ownerBootstrap?: OwnerBootstrap;
  roomId: string;
}
