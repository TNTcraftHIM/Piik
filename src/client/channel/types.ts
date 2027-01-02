import type { DiagnosticApp } from "../lib/diagnostic-export";
import type { NativeCaptureSelection } from "../native/capture-selection";
import type { WatchMediaSources } from "./watch-page-media";
import type { WatchOffer } from "./watch-plan";
import type { NativePageCandidate } from "../native/wire";
import type { WatchMedia } from "./watch-media";
import type { WatchPlayer } from "./watch-playback";
import type { ViewSource, WatchPlayback, WatchMode } from "./protocol";
import type { MissingSource } from "./source-following";
import type { ChannelMessage, ChannelSnapshot, ChannelTopology, ChannelUser, DomainSettings, HostingMode, RoomCreationPolicy, RoomSettings, SourceReactionSnapshot, ChatOptions, ProfilePage, ProfileUpdate, RemovableRoomPage } from "./protocol";
export type { ChatOptions } from "./protocol";
import type { ChannelAttachments, DraftFile } from "./attachments";
import type { FeedbackCue } from "./feedback-audio";
import type { RoomArchiveInspection } from "./backup-archive";
import type { NativeCaptureTarget, EncodingExecution } from "../native/wire";
import type { AppHealth, AppPageMediaSelection, BackgroundVoiceShortcuts, NativeCaptureRequest, NativeCaptureSources, NativeExternalInput, ChannelRemoteControlState, NativeConnectionMetrics, NativeRelayCapacity } from "./app-link";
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
import type { BrowserVideoCodecMode, SenderVideoCodec } from "../webrtc/video-codec";
import type { ScreenPlaybackError } from "../media/viewer-playback";
import type { ChannelMedia } from "./media";
import type { SourceSound } from "./source-following";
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
  /** The connection to that peer is down for the moment. A picture keeps its last frame, or plays on if frames still arrive. */
  interrupted?: true;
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
  /** The sources this page follows that the state no longer lists, each until its successor is confirmed or the person leaves it. */
  missingSources?: readonly MissingSource[];
  /** The watches this page waits to follow and the screens it follows in another's place until the room confirms them,
      each with the last confirmed source it replaces. */
  waitingWatchPages?: ReadonlyMap<string, ViewSource | undefined>;
  watchPlayers: ReadonlyMap<string, WatchPlayer>;
  pendingOwnedWatches?: readonly Pick<import("./protocol").WatchActivity, "id" | "predecessor" | "roomId" | "userId" | "sessionId" | "source" | "playback">[];
  /** The linked App can open a webpage now. */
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
  diagnosticApp?: DiagnosticApp;
  backgroundVoiceShortcuts?: BackgroundVoiceShortcuts;
  browserScreenActive: boolean;
  ownedScreens: ReadonlySet<string>;
  /** Screens this page still captures for a room that went away, until the room lists them again. */
  recoveringShares?: readonly (Pick<Extract<import("./protocol").ChannelPublication, { kind: "screen" }>, "kind" | "id" | "roomId" | "userId" | "source" | "title"> & {
    stream?: MediaStream })[];
  /** The rooms that stayed away so long that this person's share there ended, until the person opens one that is back or
      closes the line about it. */
  endedShareRooms?: ReadonlySet<string>;
  /** The same rooms for this person's voice. */
  endedVoiceRooms?: ReadonlySet<string>;
  /** `returned`: the App put the running share back under this id. */
  nativeShares?: readonly { id: string; roomId: string; roomName: string; title: string; returned?: true }[];
  /** Local playback provenance, independent of this page's capture controls. */
  localScreens: ReadonlySet<string>;
  state: ChannelSnapshot | null;
  sessionId: string | null;
  self: ChannelUser | null;
  profiles: ReadonlyMap<string, ChannelUser>;
  connection: "connecting" | "connected" | "reconnecting" | "closed";
  guestJoinSentAt?: number;
  /** Previously readable rooms awaiting their next writer, after a new session or a lost writer. Grants come only from state. */
  recoveringRooms?: ReadonlySet<string>;
  messagesByRoom: Record<string, ChannelMessage[]>;
  /** This page's chat sends in each room that its room writer has not answered yet, in the order they go out. */
  sendingByRoom: Readonly<Record<string, readonly SendingMessage[]>>;
  historyChangesByRoom: Record<string, RoomHistoryChanges>;
  forwardingLimit: number;
  appForwarding: NativeRelayCapacity | null;
  /** The paging of each room's newest messages, and the older place of each view that left them. */
  historyByRoom: Record<string, HistoryPaging & { places?: ReadonlyMap<string, HistoryPlace> }>;
  readByRoom: Record<string, number>;
  streams: ReadonlyMap<string, MediaStream>;
  screenInputs: ReadonlyMap<string, readonly ChannelScreenInput[]>;
  receiveStage(publicationId: string): ReceiveStage | undefined;
  screenUnwatchPending?(publicationId: string): boolean;
  inputChannels: ReadonlyMap<string, InputTransport>;
  remoteControls: ReadonlyMap<string, ChannelRemoteControlState>;
  error: string | null;
  hostingRestoreFailure?: string;
  /** The room whose invitation link the site refused. Its entry says so in place of its note. */
  refusedInvitation?: string;
  /** An invitation that may still work, with what kept it from opening the room. */
  retryInvitation?: { current(roomId: string): boolean; reason: string; retry(): void };
  /** Rooms this device should host but could not open, owned by its local hosting runtime. */
  roomOpenFailures: ReadonlyMap<string, RoomOpenFailure>;
  siteURL: string | null;
  pending: ReadonlySet<string>;
}

/** What the page knows about a room's loaded messages. Before is where the next earlier page ends. */
export interface HistoryPaging { hasMore: boolean; before?: number; atLatest: boolean; refreshFailed?: boolean; emptyThrough?: number }

/** An older place in a room's history that one view went to. */
export interface HistoryPlace { messages: ChannelMessage[]; history: HistoryPaging }

export interface RoomHistoryChanges {
  clearedThrough: number;
  deleted: ReadonlySet<number>;
}

export function messageRemoved(changes: RoomHistoryChanges | undefined, seq: number): boolean {
  return !!changes && (seq <= changes.clearedThrough || changes.deleted.has(seq));
}

/** A message this page sends. The id is its identity until the room writer confirms it: a retry repeats the id. */
export interface ChatSubmission extends ChatOptions {
  id: string;
  text: string;
  files?: DraftFile[];
  /** The view it is sent from, which then returns to the newest messages. */
  view?: string;
  /** The writer confirmed the message after its send had failed on this page. */
  confirmedLate?(): void;
}

/** A message this page submitted, as its sender's row draws it until the room writer confirms the message. */
export interface SendingMessage extends ChatOptions {
  id: string;
  text: string;
  attachments: readonly { id: string; name: string; size: number }[];
  /** Its files are still being read, so what is ready to send goes out before it. */
  preparing: boolean;
  /** The pictures the message carries, once its files are prepared: the sending row draws what the confirmed message will. */
  inlineImages?: ChannelMessage["inlineImages"];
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

export const voiceInputKey = "voice-input";

/** Whether the session runs an action, for the whole channel or for one ID. */
export function actionPending(pending: ReadonlySet<string>, action: string, id?: string): boolean {
  return pending.has(action) || pending.has(`${action}:${id}`);
}

/** A webpage open in this person's App and the videos found on it. */
export interface OpenedPage { pageId: string; url: string; candidates: readonly NativePageCandidate[] }

export interface ChannelActions {
  shareTargets(roomId: string): SourceTarget[];
  soundCarrier(roomId: string, target: SourceTarget, source?: NativeCaptureTarget, options?: Pick<NativeCaptureSelection, "renderEndpointId" | "excludeAudio">): string | undefined;
  /** Starts from one address; "choosing" means its page or embedded player now asks its sharer which video. */
  watchTogether(roomId: string, target: SourceTarget, url: string): Promise<"started" | "choosing">;
  /** Opens a video from this device. It always asks first: "choosing" means its private preview is up. */
  watchFile(roomId: string, target: SourceTarget, file: File): Promise<"started" | "choosing">;
  confirmWatchPreview(roomId: string, target: SourceTarget, preview: WatchMedia): Promise<void>;
  discardWatchPreview(roomId: string, target: SourceTarget, preview: WatchMedia): Promise<void>;
  /** Prepares the first playable offer; an unassociated resource requires preview confirmation. */
  startPageWatch(roomId: string, target: SourceTarget, candidateId: string): Promise<void>;
  watchPreview(roomId: string, target: SourceTarget): WatchMedia | undefined;
  prepareWatchPage(roomId: string, target: SourceTarget, url: string): Promise<void>;
  chooseCurrentWatchPage(roomId: string, id: string): Promise<void>;
  watchPage(roomId: string, target: SourceTarget): OpenedPage & { sharesVideoLink?: boolean; watchSources?: WatchMediaSources & { candidateId: string } } | undefined;
  selectWatchPage(roomId: string, target: SourceTarget, candidateId: string): Promise<void>;
  selectWatchSource(roomId: string, target: SourceTarget, offer: WatchOffer): Promise<void>;
  focusWatch(id: string): Promise<void>;
  focusWatchPage(roomId: string, target: SourceTarget): Promise<void>;
  /** Opens a shared webpage in this viewer's own App, whose video follows the sharer once chosen. */
  openOriginalPage(id: string): Promise<void>;
  originalPage(id: string): OpenedPage | undefined;
  chooseOriginalPageVideo(id: string, candidateId: string): Promise<void>;
  focusOriginalPage(id: string): Promise<void>;
  joinWatch(id: string, mode?: WatchMode): Promise<void>;
  /** Publishes what a shared webpage offers until the signal ends, and can open one of its manifests for its tracks. */
  watchMediaChoices(id: string, signal: AbortSignal, onChange: (sources: WatchMediaSources) => void): Promise<{ inspectMpd(choiceId: string, cancel: AbortSignal): Promise<void> }>;
  inspectWatchMpdSource(roomId: string, target: SourceTarget, choiceId: string, signal: AbortSignal): Promise<void>;
  setWatchByteSource(id: string, choice: AppPageMediaSelection | null, signal?: AbortSignal): Promise<void>;
  watchEmbedPreparation(id: string): import("./watch-media").WatchMedia | undefined;
  watchSwitching(id: string): boolean;
  /** Gives up what is being prepared in this video's place, and goes on with what plays. */
  cancelWatchPage(id: string): void;
  leaveWatch(id: string): Promise<void>;
  stopWatch(id: string): Promise<void>;
  setWatchPlayback(id: string, patch: Partial<Pick<WatchPlayback, "paused" | "position" | "rate">>): Promise<void>;
  resumeWatch(id: string): Promise<void>;
  setScreenBufferTarget(target: number | null): void;
  loadRemovableRooms(after?: string, signal?: AbortSignal): Promise<RemovableRoomPage>;
  queryProfiles(query: { after?: string; query?: string }, signal?: AbortSignal): Promise<ProfilePage>;
  profileNames(ids: readonly string[]): Promise<ChannelUser[]>;
  /** Resolves with the names. Pictures follow, and those not yet asked for are dropped when `inView` ends. */
  loadProfiles(ids: readonly string[], inView?: AbortSignal): Promise<ChannelUser[]>;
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
  screenCodec(publicationId: string): { mode: BrowserVideoCodecMode; primary?: SenderVideoCodec; formats?: readonly SenderVideoCodec[]; editable?: boolean } | undefined;
  setScreenCodec(id: string, mode: BrowserVideoCodecMode): Promise<void>;
  setScreenQuality(publicationId: string, profile: QualityProfile): Promise<void>;
  setScreenPaused(publicationId: string, paused: boolean): Promise<void>;
  setScreenDirectLimit(publicationId: string, limit: number | null): Promise<void>;
  setScreenTitle(publicationId: string, title: string | null): Promise<void>;
  /** What a share of one's own sends as sound. `audible` is what its viewers can hear: the source or the microphone, at a level above none. */
  sourceAudio(publicationId: string): { level: number; muted: boolean; bitrate: number; sourceAudioAvailable: boolean; hasAudio: boolean; audible: boolean; available: boolean; canMute: boolean; busy: boolean } | undefined;
  setSourceAudio(publicationId: string, settings: { bitrate?: number; level?: number; muted?: boolean }): Promise<void>;
  sourceMicrophone(publicationId: string): SourceMicrophoneConfiguration & { browser: boolean; canDisable: boolean; available: boolean; requested: SourceMicrophoneConfiguration } | undefined;
  setSourceMicrophone(publicationId: string, settings: SourceMicrophoneSettings): Promise<void>;
  sourceMicrophones(publicationId: string, signal?: AbortSignal): Promise<CaptureDevice[]>;
  activateApp(verified?: AppHealth, signal?: AbortSignal): Promise<void>;
  browse(roomId: string): void;
  /** The person has read that their share or voice in this room ended. */
  dismissEnded?(roomId: string): void;
  reopenRoom(roomId: string): Promise<void>;
  /** Tries the rooms of this browser that did not open again, after `hostingRestoreFailure`. */
  restoreHostedRooms(): Promise<void>;
  roomTopology(roomId: string, publicationId?: string, signal?: AbortSignal): Promise<ChannelTopology>;
  connectionMetrics(roomId: string, publicationId?: string, signal?: AbortSignal): Promise<ChannelMediaMetrics>;
  appConnectionMetrics(roomId: string, publicationId?: string, signal?: AbortSignal): Promise<NativeConnectionMetrics>;
  discardMessageRetry(submissionId: string): void;
  sendMessage(roomId: string, submission: ChatSubmission, signal?: AbortSignal, preparation?: ChatAttachmentPreparation): Promise<void>;
  editMessage(roomId: string, messageSeq: number, messageId: string, text: string, mentions: NonNullable<ChatOptions["mentions"]>): Promise<void>;
  deleteMessage(roomId: string, messageSeq: number, messageId: string): Promise<void>;
  purgeRoomHistory(roomId: string): Promise<void>;
  clearLocalRoomCache(roomId: string): Promise<void>;
  markRead(roomId: string, seq: number): void;
  findUnreadMessage(roomId: string, view: string, after: number, signal: AbortSignal): Promise<ChannelMessage | null>;
  loadMessage(roomId: string, view: string, seq: number): Promise<void>;
  /** Reads the next earlier page for a view. A read the page starts itself leaves notices and a send's return to the latest
      messages alone, and can keep the newest messages where a full reading window has to drop some. */
  loadHistory(roomId: string, view: string, automatic?: { keepLatest: boolean }): Promise<void>;
  loadLatestHistory(roomId: string, view: string): Promise<void>;
  /** The view is gone, and its older place with it. */
  leaveHistory(roomId: string, view: string): void;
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
  /** Also rejects when the room is removed but the deletion of its data, asked for with it, is not confirmed. */
  deleteRoom(roomId: string, deleteData: boolean): Promise<void>;
  revokeRoomRestore(roomId: string): Promise<void>;
  setForwardingLimit(capacity: number): void;
  appRelayCapacity(signal?: AbortSignal): Promise<NativeRelayCapacity>;
  setAppRelayOverride(current: NativeRelayCapacity, capacity: number | null): Promise<NativeRelayCapacity>;
  /** The reason a closed room's App or site gives this person, and which of them gave it. */
  nativeRoomOpenFailure(roomId: string, signal: AbortSignal): Promise<{ holder: "app" | "site"; reason: import("./hosting-api").NativeRoomOpenReason } | undefined>;
  roomBackupAvailable(roomId: string): Promise<boolean>;
  exportRoomBackup(roomId: string, includeFiles?: boolean, signal?: AbortSignal): Promise<Blob>;
  exportRoomCopy(roomId: string, includeRoomInfo: boolean, includeFiles?: boolean, signal?: AbortSignal): Promise<Blob>;
  inspectRoomArchive(archive: Blob): Promise<RoomArchiveInspection>;
  importRoomCopy(archive: Blob, settings: RoomSettings): Promise<{ roomId: string; cached: boolean }>;
  restoreRoomBackup(archive: Blob, roomId?: string): Promise<{ roomId: string; cached: boolean }>;
  /** The room's one code; asking again returns the same code. */
  issueRoomCode(roomId: string, requirePassword: boolean): Promise<string>;
  enterRoomCode(code: string, password?: string): Promise<string>;
  enterRoom(roomId: string, password: string): Promise<void>;
  createRoomInvite(roomId: string): Promise<string | null>;
  getRoomInvite(roomId: string, signal?: AbortSignal): Promise<string | null>;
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
  /** The sound this page's person set for a screen they watch, for its next player to start at. */
  sourceSound(id: string): SourceSound | undefined;
  setSourceSound(id: string, sound: SourceSound): void;
  screenPreviewFailure(publicationId: string): string | undefined;
  clearScreenPreviewFailure(publicationId: string): void;
  inputPolicy(publicationId: string, mode: RemoteControlMode, password?: string): Promise<void>;
  inputDecide(publicationId: string, requestId: string, allow: boolean): Promise<void>;
  inputSimultaneous(publicationId: string, enabled: boolean): Promise<void>;
  inputShortcut(publicationId: string, key: number): Promise<RemoteStopShortcut>;
  joinVoice(roomId: string, listenOnly?: boolean): Promise<void>;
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
  configureVoiceInput(settings: Partial<Pick<RoomPreferences["voiceInput"], "deviceId" | "processing">>): Promise<void>;
  setMicrophoneMode(mode: MicrophoneMode): Promise<void>;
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
  /** Starts the download of the room runtime again, while one still runs. */
  runtimeRetry(): (() => void) | undefined;
  retryTemporaryAddress?(): Promise<void>;
  replaceTemporaryAddress?(): Promise<void>;
  cancelTemporaryAddress?(): Promise<void>;
  retryTunnelAddress?(joinKey?: string): Promise<void>;
  renewTunnelAddress?(): Promise<void>;
}

export type ChannelController = ChannelView & ChannelActions;

export type OwnerBootstrap = {
  key: string;
  parameter?: "launch" | "owner";
  /** A one-time launch can be spent even if the connection loses the Welcome. */
  launch?: "sent" | "recovering";
  restoredOwner?: { domainId: string; userId: string };
};

export interface ChannelAccount {
  credential?: string;
  ownerBootstrap?: OwnerBootstrap;
  roomId: string;
}
