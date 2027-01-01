import { anySignal } from "../lib/abort-signal";
import { PRODUCT_VERSION } from "../channel/product-version";
import { DEFAULT_RELAY_CAPACITY, DEFAULT_ROOM_VOICE_BITRATE } from "../../shared/core-limits";
import sampleThumbnail from "../../../public/favicon.png?url&inline";
import { useCallback, useEffect, useRef, useState } from "react";
import type { z } from "zod";
import { ChannelConversation, RoomComposersProvider } from "../channel/components/ChannelConversation";
import { ChannelIdentityMark } from "../channel/components/ChannelIdentity";
import { ChannelRoomSettingsDialog } from "../channel/components/ChannelRoomControls";
import { ChannelRoomItem } from "../channel/components/ChannelRoomItem";
import { ChannelRoomInvitation } from "../channel/components/ChannelRoomInvitation";
import { StartShare } from "../channel/components/ChannelShareControl";
import { WatchSourceDialog } from "../channel/components/WatchSourceDialog";
import { useSettingsAction } from "../ui/use-settings-action";
import { ChannelVoiceDock } from "../channel/components/ChannelVoiceDock";
import { ChannelPersonalSettings, type PersonalSettingsEntry } from "../channel/components/ChannelPersonalSettings";
import type { RoomLayout } from "../lib/room-preferences";
import { useChannelVoiceShortcuts } from "../channel/use-voice-shortcuts";
import { snapshotSchema, viewSourceKey, type ChannelMessage, type ChannelSnapshot, type ChannelTopology, type ChannelUser, type DomainSettings, type ProfileUpdate, type RoomSettings, type SourceReactionSnapshot } from "../channel/protocol";
import { prepareWatchFile, type HTMLVideoMedia } from "../channel/watch-media";
import { messageRemoved, sourceActionKey, type ChannelController, type SendingMessage } from "../channel/types";
import { ChannelAttachments } from "../channel/attachments";
import { inspectRoomArchive } from "../channel/backup-archive";
import { FeedbackAudio, type FeedbackCue } from "../channel/feedback-audio";
import { validateCustomFeedbackClip } from "../channel/feedback-clip";
import { QUALITY_PROFILES, type QualityProfile } from "../media/quality";
import { SPEAKING_LEVEL_DBFS } from "../media/voice-gate";
import { usePreviewInteractions } from "./use-preview-interactions";
import { useCopy } from "../ui/copy";
import type { NativeCaptureSources } from "../channel/app-link";
import type { BrowserVideoCodecMode } from "../webrtc/video-codec";
import { SOURCES, previewCameras, previewSource } from "./preview-sources";
import "./channel-guide-preview.css";

const invitation = "https://friends.example/#room=friday&invite=sample";
const sampleAttachment = {
  id: "sample-thumbnail", size: 11076, mediaType: "image/png" as const,
  sha256: "525b0ef5296cb8e7ecdc0bc8c07e85e7e8dabd2daff3453baf9394548acd01e2",
};
const sampleAttachmentSeq = 3;

class GuideAttachments extends ChannelAttachments {
  override originalAvailability(...args: Parameters<ChannelAttachments["originalAvailability"]>) {
    const [key] = args;
    if (key.roomId === "friday" && key.messageSeq === sampleAttachmentSeq && key.attachmentId === sampleAttachment.id) return false;
    return super.originalAvailability(...args);
  }
  override async roomCaches() { return [{ roomId: "friday", files: 3, bytes: 4_400_000 }]; }
}

const pending = new Set<string>();
const roomBackupAvailable = async () => false;
// A UUID, as the linked group's forwarding state names its App.
export const appSessionId = "00000000-0000-4000-8000-00000000ada0";
const sources: NativeCaptureSources = { ...SOURCES, codecs: ["h264", "vp8"], softwareEncodingCodecs: ["h264", "vp8"], videoAdaptation: true,
  sources: SOURCES.sources.filter(source => source.kind === "display" || source.sourceId === "101" || source.sourceId === "102") };

export async function queryPreviewProfiles(profiles: readonly ChannelUser[], { after, query }: { after?: string; query?: string }) {
  const matches = profiles.filter(user => !query || user.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())).sort((a, b) => a.id.localeCompare(b.id));
  const rows = matches.filter(user => !after || user.id > after), page = rows.slice(0, 32);
  return { profiles: page, total: matches.length, nextCursor: rows.length > page.length ? page.at(-1)!.id : null };
}

/** Local samples have identities, but no measured or simulated network paths. */
export function sampleRoomTopology(state: ChannelSnapshot, roomId: string, publicationId?: string): ChannelTopology {
  const room = state.channel.rooms.find(room => room.id === roomId)!;
  const delivery = room.delivery!;
  const screen = state.publications.find(value => value.roomId === roomId && value.id === publicationId && value.kind === "screen");
  const sessionIds = [...new Set([delivery.hostSessionId, ...room.participantSessionIds])].sort();
  return {
    bindingId: delivery.bindingId, transitSession: null, sessionIds, pairs: [],
    screen: screen ? { publicationId: screen.id, sourceSessionId: screen.sessionId, edges: [] } : null };
}

/** Guide and room previews share local sample props, never a Session or backend. */
export function useChannelGuideSample({ multiRoom = false, multiVoice = false, showSampleAttachment = false, unnamedGuest = false } = {}) {
  const { lang } = useCopy(), zh = lang === "zh";
  const [site, setSite] = useState<DomainSettings>({ name: "Friends", icon: "couch", askUnnamedMemberName: unnamedGuest });
  const [settingsByRoom, setSettingsByRoom] = useState<Record<string, Partial<RoomSettings>>>({});
  const [forwardingLimit, setForwardingLimit] = useState(-1);
  const [screenBufferTargetMs, setScreenBufferTarget] = useState<ChannelController["screenBufferTargetMs"]>(null);
  const [appRelayLimit, setAppRelayLimit] = useState<number | null>(null);
  const [appRelaySeq, setAppRelaySeq] = useState(0);
  const appRelayCapacity = useCallback<ChannelController["appRelayCapacity"]>(async signal => {
    signal?.throwIfAborted();
    return { sessionId: appSessionId, relayOverride: appRelayLimit, seq: appRelaySeq, minValidSeq: 0, retained: null };
  }, [appRelayLimit, appRelaySeq]);
  const [profile, setProfile] = useState<{ name: string; avatar: string | null }>({ name: unnamedGuest ? "" : "Ada", avatar: null });
  const settings = settingsByRoom.friday ?? {};
  const roomName = settings.name ?? (zh ? "周五小聚" : "Friday with friends");
  const [quality, setQuality] = useState<QualityProfile>(QUALITY_PROFILES["1080p30"]);
  const [encodingExecution, setEncodingExecution] = useState<ChannelController["encodingExecution"]>("auto");
  const [captureOptions, setCaptureOptions] = useState<ChannelController["captureOptions"]>({});
  const [codec, setCodec] = useState<BrowserVideoCodecMode>("auto");
  const [feedbackSound, setFeedbackSound] = useState<ChannelController["feedbackSound"]>({ enabled: true, volume: 0.7 });
  const feedbackCurrent = useRef(feedbackSound), feedbackImport = useRef(0);
  const [feedbackAudio] = useState(() => new FeedbackAudio());
  useEffect(() => {
    feedbackAudio.configure(feedbackCurrent.current);
    return () => { feedbackImport.current++; feedbackAudio.close(); };
  }, [feedbackAudio]);
  function updateFeedback(patch: Partial<typeof feedbackSound>) {
    const next = { ...feedbackCurrent.current, ...patch,
      ...(patch.muted && { muted: { ...feedbackCurrent.current.muted, ...patch.muted } }) };
    feedbackCurrent.current = next; setFeedbackSound(next); feedbackAudio.configure(next);
    if (next.enabled) feedbackAudio.activate();
  }
  const [voiceByRoom, setVoiceByRoom] = useState<Record<string, { muted: boolean; deafened: boolean }>>({
    friday: { muted: false, deafened: false },
    ...(multiRoom && multiVoice ? { studio: { muted: true, deafened: false } } : {}),
  });
  const [voiceLevel, setVoiceLevel] = useState<number>();
  const voiceActivity = useCallback(async () => new Map(voiceLevel === undefined ? [] : [
    ["sample-ada-session", voiceLevel], ["sample-bo-session", voiceLevel / 2],
  ]), [voiceLevel]);
  const [voiceInput, setVoiceInput] = useState<ChannelController["voiceInput"]>({ deviceId: "", processing: "standard", volume: 1 });
  const [voiceTransmission, setVoiceTransmission] = useState<ChannelController["voiceTransmission"]>({ mode: "open", activationThreshold: SPEAKING_LEVEL_DBFS });
  const [listeningVolume, setListeningVolume] = useState(1);
  const [invites, setInvites] = useState<Record<string, string>>({ friday: invitation });
  const [notice, setNotice] = useState("");
  const [unlistedUsers, setUnlistedUsers] = useState<ReadonlySet<string>>(() => new Set());
  const [directoryVersion, setDirectoryVersion] = useState(0);
  const received = () => setNotice(zh ? "预览已收到操作，不会采集设备或改变真实房间。" : "Preview action received. No device capture or live room was changed.");
  const [messagesByRoom, setMessagesByRoom] = useState<Record<string, ChannelMessage[]>>({});
  const [historyChangesByRoom, setHistoryChangesByRoom] = useState<ChannelController["historyChangesByRoom"]>({});
  // No session or FileStore is attached: these confirmed sample bytes stay in this page, and nothing is delivered.
  const [attachments] = useState(() => new GuideAttachments(async () => {},
    { setFiles() {}, startDownload: async () => {}, cancelDownload() {}, written() {} }));
  const nextMessage = useRef(showSampleAttachment ? sampleAttachmentSeq + 1 : 3);
  useEffect(() => () => attachments.reset(), [attachments]);
  // `slow-send=<ms>` holds each send unconfirmed that long; `fails=chat` then rejects it as unconfirmed.
  const query = new URLSearchParams(globalThis.location?.search), sendDelayMs = Number(query.get("slow-send")) || 0;
  const [sendingByRoom, setSendingByRoom] = useState<ChannelController["sendingByRoom"]>({});
  const sampleTime = (seq: number) => new Date(2020, 0, 1, 20, seq).getTime();
  // Like the session's, this entry draws the prepared pictures and retires in the render that shows the sample
  // confirmation or failure.
  const onSend: ChannelController["sendMessage"] = async (roomId, { id, text, files = [], mentions, reply }, signal, preparation) => {
    const show = (row?: SendingMessage) => setSendingByRoom(previous => ({ ...previous,
      [roomId]: [...(previous[roomId] ?? []).filter(sending => sending.id !== id), ...(row ? [row] : [])].sort((a, b) => Number(a.preparing) - Number(b.preparing)) }));
    const sending: SendingMessage = { id, text, mentions, reply, attachments: files.map(({ id, file }) => ({ id, name: file.name, size: file.size })),
      preparing: files.length > 0, submittedAt: sampleTime(nextMessage.current) };
    show(sending);
    try {
      const preparationSignal = preparation && signal ? anySignal([preparation.signal, signal]) : preparation?.signal ?? signal;
      const prepared = files.length ? await attachments.describe(files, preparationSignal, preparation?.progress) : [];
      preparationSignal?.throwIfAborted();
      const inlineImages = Object.fromEntries(prepared.flatMap(file => file.inlineImage ? [[file.id, file.inlineImage]] : []));
      if (files.length) show({ ...sending, inlineImages, preparing: false });
      preparation?.progress(null);
      if (sendDelayMs) await new Promise(resolve => setTimeout(resolve, sendDelayMs));
      if (query.get("fails") === "chat") throw new Error("request_timeout");
      const seq = nextMessage.current++;
      const target = reply && [...(messagesByRoom[roomId] ?? []), ...sampleMessages].find(message => message.seq === reply.seq && message.id === reply.messageId);
      if (reply && !target) throw new Error("message_unavailable");
      const message: ChannelMessage = { id: `sample-${roomId}-${seq}`, seq, userId: "sample-ada", text, mentions,
        ...(target && reply ? { reply: { seq: target.seq, userId: target.userId, text: target.text.slice(0, 160), notify: reply.notify } } : {}),
        time: sampleTime(seq), attachments: prepared.map(file => file.attachment), inlineImages };
      attachments.confirmed(roomId, message, prepared);
      setMessagesByRoom(previous => ({ ...previous, [roomId]: [...(previous[roomId] ?? []), message] }));
    } finally { show(); }
  };
  const [messageReactions, setMessageReactions] = useState<Record<string, import("../channel/protocol").MessageReactions>>({});
  const [sourceReactions, setSourceReactions] = useState(new Map<string, SourceReactionSnapshot>());
  const interaction = usePreviewInteractions({ peerId: "sample-ada", displayName: "Ada" }, (reaction, target) => {
    if ("messageSeq" in target) setMessageReactions(previous => ({ ...previous, [target.messageId]: {
      revision: (previous[target.messageId]?.revision ?? 0) + 1,
      counts: { ...previous[target.messageId]?.counts, [reaction]: (previous[target.messageId]?.counts[reaction] ?? 0) + 1 },
    } }));
    else setSourceReactions(previous => {
      const key = viewSourceKey(target.source), snapshot = previous.get(key);
      return new Map(previous).set(key, { source: target.source, revision: (snapshot?.revision ?? 0) + 1,
        counts: { ...snapshot?.counts, [reaction]: (snapshot?.counts[reaction] ?? 0) + 1 } });
    });
  });
  const [sampleEdits, setSampleEdits] = useState<Record<string, Pick<ChannelMessage, "text" | "mentions" | "editedAt">>>({});
  const editMessage: ChannelController["editMessage"] = async (_roomId, _seq, id, text, mentions) => {
    setSampleEdits(current => ({ ...current, [id]: { text, mentions, editedAt: Date.now() } }));
  };
  const sampleMessages = visibleMessages("friday", [
    { id: "hello", seq: 1, userId: "sample-ada", text: zh ? "晚上好！先在这里聊聊。" : "Hi! We can chat here first.", time: new Date(2020, 0, 1, 20, 0).getTime(), attachments: [] },
    { id: "ready", seq: 2, userId: "sample-bo", text: zh ? "我也加入语音了，随时可以开始。" : "I've joined voice too. Ready when you are.", time: new Date(2020, 0, 1, 20, 1).getTime(), attachments: [] },
    ...(showSampleAttachment ? [{
      id: "sample-image", seq: sampleAttachmentSeq, userId: "sample-bo", text: "",
      time: new Date(2020, 0, 1, 20, 2).getTime(),
      attachments: [{ ...sampleAttachment, name: zh ? "皮克图标.png" : "Piik icon.png" }],
      inlineImages: { [sampleAttachment.id]: { data: sampleThumbnail.split(",")[1], mediaType: "image/png" as const, width: 96, height: 96 } },
    }] : []),
    ...(messagesByRoom.friday ?? []),
  ]);
  function visibleMessages(roomId: string, messages: ChannelMessage[]): ChannelMessage[] {
    const changes = historyChangesByRoom[roomId];
    if (!changes) return messages;
    return messages.filter(message => !messageRemoved(changes, message.seq))
      .map(message => message.reply && messageRemoved(changes, message.reply.seq) ? { ...message, reply: { seq: message.reply.seq, notify: false as const } } : message);
  }
  const users = (multiRoom ? ["Ada", "Bo", "Coco", "Dora", "Eli", "Finn", "Gia", "Hana", "Iris"] : ["Ada", "Bo"])
    .map(name => ({ id: `sample-${name.toLowerCase()}`, name, avatar: null, ...(name === "Ada" ? profile : {}), version: "0".repeat(64) }));
  const rooms = [{ id: "friday", name: roomName, icon: "couch" },
    ...(multiRoom ? [{ id: "studio", name: zh ? "创作小屋" : "Creative studio", icon: "star" }] : [])]
    // `codes=public|private|password` gives the rooms that access, and so that room code.
    .map(room => ({ creatorId: "sample-ada", access: query.get("codes") === "public" ? "public" as const : "private" as const, hidden: false, hasPassword: query.get("codes") === "password",
      can: ["read", "manage", "moderate", "remove"], available: true, reading: true, lastMessageSeq: room.id === "friday" ? sampleMessages.at(-1)?.seq ?? 0 : messagesByRoom[room.id]?.at(-1)?.seq ?? 0,
      delivery: { hostSessionId: appSessionId, bindingId: `sample-binding-${room.id}` },
      serviceRelay: { enabled: settingsByRoom[room.id]?.allowServiceRelay ?? true, available: false, required: [] },
      fileActivity: [],
      participantSessionIds: room.id === "studio" ? ["sample-coco-session", ...(voiceByRoom.studio ? ["sample-ada-session"] : [])]
        : ["sample-ada-session", "sample-bo-session", ...(multiRoom ? ["sample-dora-session"] : [])], capabilities: { attachments: true, inviteCode: true },
      ...room, ...settingsByRoom[room.id], picture: settingsByRoom[room.id]?.picture ?? undefined,
      voiceBitrate: settingsByRoom[room.id]?.voiceBitrate ?? DEFAULT_ROOM_VOICE_BITRATE,
      relayCapacity: settingsByRoom[room.id]?.relayCapacity ?? DEFAULT_RELAY_CAPACITY }));
  const listedUsers = users.filter(user => !unlistedUsers.has(user.id));
  const state = snapshotSchema.parse({ channel: { id: "sample", ...site, ownerId: "sample-ada", roomCreationPolicy: "ordinary", hostingMode: "lightweight", historyWindow: 1000, userCount: listedUsers.length, directoryVersion, roomInviteCodes: true,
    rooms, can: ["create_room", "manage_site"] }, users: users.map(({ avatar: _avatar, ...user }) => ({ ...user, ...(unlistedUsers.has(user.id) ? { unlisted: true } : {}) })),
    sessions: [...users.filter(user => user.id !== "sample-iris").map(user => ({ id: `${user.id}-session`, userId: user.id, online: true, ...PRODUCT_VERSION })),
      { id: appSessionId, userId: "sample-ada", online: true, ...PRODUCT_VERSION }],
    publications: Object.keys(voiceByRoom).map(roomId => ({ audience: [], id: `voice-${roomId}`, kind: "voice", roomId,
      sessionId: "sample-ada-session", userId: "sample-ada", paused: false })),
    voice: [...Object.entries(voiceByRoom).map(([roomId, voice]) => ({ sessionId: "sample-ada-session", roomId, ...voice })),
      { sessionId: "sample-bo-session", roomId: "friday", muted: false, deafened: false }],
    subscriptions: [], watchActivities: [], watchSubscriptions: [], watchBytes: [], files: [], pairs: [], iceServers: [],
    linkedForwarding: { appSessionId, limitSeq: appRelaySeq, limit: appRelayLimit, admitted: [], wake: {} },
  } satisfies z.input<typeof snapshotSchema>);
  const preparing = useRef<AbortController | undefined>(undefined);
  const samplePreview = useRef<{ roomId: string; key?: string; media: HTMLVideoMedia; mediaUrl?: string } | undefined>(undefined);
  const [, redrawPreview] = useState(0);
  const clearPreview = () => {
    preparing.current?.abort();
    preparing.current = undefined;
    samplePreview.current?.media.close();
    samplePreview.current = undefined;
  };
  useEffect(() => clearPreview, []);
  const releasePreview = () => {
    clearPreview();
    redrawPreview(value => value + 1);
  };
  const watchFile: ChannelController["watchFile"] = async (roomId, target, file) => {
    releasePreview();
    const controller = preparing.current = new AbortController();
    try {
      const media = await prepareWatchFile(file, controller.signal);
      if (controller.signal.aborted) {
        media.close();
        throw controller.signal.reason;
      }
      media.video.muted = true;
      samplePreview.current = { roomId, key: sourceActionKey(roomId, target), media };
      redrawPreview(value => value + 1);
      return "choosing";
    } finally {
      if (preparing.current === controller) preparing.current = undefined;
    }
  };
  const watchPreview: ChannelController["watchPreview"] = (roomId, target) => {
    const pending = samplePreview.current;
    return pending?.roomId === roomId && (!pending.key || pending.key === sourceActionKey(roomId, target))
      ? pending.media : undefined;
  };
  const discardWatchPreview: ChannelController["discardWatchPreview"] = async (roomId, target, media) => {
    if (watchPreview(roomId, target) !== media) throw new Error("watch_source_unavailable");
    releasePreview();
  };
  const loadProfiles = async (ids: readonly string[]) => users.filter(user => ids.includes(user.id));
  const channel = {
    inspectRoomArchive,
    exportRoomCopy: async () => { received(); throw new Error("preview_only"); },
    clearLocalRoomCache: async () => received(),
    hostMediaTargets: async () => [],
    clearHostMedia: async () => { throw new Error("preview_only"); },
    importRoomCopy: async () => { received(); throw new Error("preview_only"); },
    setConversationPopout: () => {},
    feedbackSound, setFeedbackSound: updateFeedback,
    setFeedbackClip: async (cue: FeedbackCue, file: File | null) => {
      const current = ++feedbackImport.current;
      const clip = file ? await validateCustomFeedbackClip(file) : undefined;
      if (current !== feedbackImport.current) return;
      const clips = { ...feedbackCurrent.current.clips };
      if (clip) clips[cue] = clip; else delete clips[cue];
      updateFeedback({ clips });
    },
    previewFeedbackSound: feedbackAudio.preview,
    updateDomain: async (changes: Partial<DomainSettings>) => setSite(previous => ({
      name: changes.name ?? previous.name, icon: changes.icon ?? previous.icon,
      askUnnamedMemberName: changes.askUnnamedMemberName ?? previous.askUnnamedMemberName,
    })),
    updateProfile: async (value: ProfileUpdate) => setProfile(previous => ({
      name: value.name ?? previous.name, avatar: value.avatar === undefined ? previous.avatar : value.avatar,
    })),
    hideOfflineMember: async (userId: string) => {
      if (userId !== "sample-iris") throw new Error("user_online");
      setUnlistedUsers(previous => previous.has(userId) ? previous : new Set(previous).add(userId));
      setDirectoryVersion(previous => previous + 1);
      received();
    },
    state, siteURL: new URL(invitation).origin, self: users[0], profiles: new Map(users.map(user => [user.id, user])),
    profileNames: loadProfiles, loadProfiles,
    queryProfiles: query => queryPreviewProfiles(listedUsers, query),
    sessionId: "sample-ada-session", connection: "connected", appConnected: true, attachments, sendMessage: onSend, sendingByRoom,
    pending,
    readByRoom: {}, roomOpenFailures: new Map(), markRead: () => {}, loadMessage: async () => {},
    quality, setQuality, encodingExecution, setEncodingExecution, captureOptions,
    setCaptureOptions: change => setCaptureOptions(current => ({ ...current, ...change })), screenEncodingExecution: () => undefined, videoCodecMode: codec, setVideoCodecMode: setCodec, browserScreenActive: false, ownedScreens: new Set<string>(), localScreens: new Set<string>(), streams: new Map<string, MediaStream>(),
    editMessage,
    messagesByRoom: { ...Object.fromEntries(Object.entries(messagesByRoom).map(([roomId, messages]) => [roomId, visibleMessages(roomId, messages)])),
      friday: sampleMessages.map(message => ({ ...message, ...sampleEdits[message.id], reactions: messageReactions[message.id] })) },
    historyChangesByRoom,
    deleteMessage: async (roomId, seq, messageId) => {
      const messages = roomId === "friday" ? sampleMessages : messagesByRoom[roomId] ?? [];
      if (!visibleMessages(roomId, messages).some(message => message.seq === seq && message.id === messageId)) throw new Error("message_unavailable");
      setHistoryChangesByRoom(previous => ({ ...previous, [roomId]: { clearedThrough: previous[roomId]?.clearedThrough ?? 0,
        deleted: new Set([...(previous[roomId]?.deleted ?? []), seq]) } }));
    },
    purgeRoomHistory: async roomId => {
      setHistoryChangesByRoom(previous => ({ ...previous, [roomId]: { clearedThrough: nextMessage.current - 1, deleted: new Set() } }));
    },
    interactionsByRoom: new Map(interaction ? [["friday", interaction]] : []), sourceReactions, roomBackupAvailable, nativeRoomOpenFailure: async () => undefined,
    getRoomInvite: async (roomId: string) => invites[roomId] ?? `https://friends.example/#room=${roomId}&invite=sample`,
    issueRoomCode: async (_roomId: string, requirePassword: boolean) => requirePassword ? "482913" : "318604",
    createRoomInvite: async (roomId: string) => {
      const next = `${invites[roomId] ?? `https://friends.example/#room=${roomId}&invite=sample`}-new`;
      setInvites(previous => ({ ...previous, [roomId]: next })); received(); return next;
    },
    updateRoom: async (roomId: string, next: Partial<RoomSettings>) => { setSettingsByRoom(previous => ({ ...previous, [roomId]: { ...previous[roomId], ...next } })); received(); },
    deleteRoom: async () => received(),
    forwardingLimit, setForwardingLimit, appRelayCapacity,
    appForwarding: { sessionId: appSessionId, relayOverride: appRelayLimit, seq: appRelaySeq, minValidSeq: 0, retained: appRelayLimit === 0 ? [] : null },
    screenBufferTargetMs, screenBufferStatus: null, setScreenBufferTarget,
    setAppRelayOverride: async (previous, capacity) => {
      const seq = Math.max(previous.seq, appRelaySeq) + 1;
      setAppRelayLimit(capacity);
      setAppRelaySeq(seq);
      return { ...previous, relayOverride: capacity, seq, minValidSeq: capacity === 0 ? seq : previous.minValidSeq, retained: capacity === 0 ? [] : null };
    },
    shareTargets: () => [], soundCarrier: () => undefined,
    nativeCaptureRequest: () => undefined, nativeCaptureSelection: () => undefined,
    screenPreviewFailure: () => undefined, clearScreenPreviewFailure: () => {},
    sourceSelectionCommitting: () => false,
    browserCapturePreparation: () => undefined,
    pagePlayer: false, externalScreenInputAvailable: false, watchPage: () => undefined, watchPreview,
    watchTogether: async () => { received(); return "started"; },
    watchFile, discardWatchPreview,
    confirmWatchPreview: async (roomId, target, media) => {
      await discardWatchPreview(roomId, target, media);
      received();
    },
    cancelScreenSelection: async () => releasePreview(),
    externalInput: () => undefined, startExternalScreen: async () => received(),
    nativeSources: async () => sources, nativePreview: previewSource, cameraPreviews: previewCameras,
    setScreenTitle: async () => received(),
    sourceMicrophones: async () => [], startScreen: async () => received(), startNativeScreen: async () => received(),
    voiceInput, voiceTransmission, listeningVolume, voiceActivity,
    roomTopology: async (roomId: string, publicationId?: string) => sampleRoomTopology(state, roomId, publicationId),
    connectionMetrics: async () => ({ samples: [], unavailable: false }),
    appConnectionMetrics: async roomId => ({ sessionId: appSessionId, bindingId: `sample-binding-${roomId}`, connections: [] }),
    canUnmute: () => true, voiceMicrophonePending: () => false, voiceBusy: () => false,
    toggleVoiceShortcut: () => { received(); return true; },
    setMuted: async (roomId: string, muted: boolean) => setVoiceByRoom(previous => previous[roomId]
      ? { ...previous, [roomId]: { ...previous[roomId], muted } } : previous),
    setDeafened: async (roomId: string, deafened: boolean) => setVoiceByRoom(previous => previous[roomId]
      ? { ...previous, [roomId]: { ...previous[roomId], deafened } } : previous),
    leaveVoice: async (roomId: string) => setVoiceByRoom(previous => { const next = { ...previous }; delete next[roomId]; return next; }),
    joinVoice: async (roomId: string, listenOnly = false) => setVoiceByRoom(previous => ({
      ...previous, [roomId]: previous[roomId] ?? { muted: listenOnly, deafened: false },
    })),
    setInputVolume: (volume: number) => setVoiceInput(previous => ({ ...previous, volume })), setListeningVolume,
    microphones: async () => [{ id: "sample-microphone", label: zh ? "示例麦克风" : "Sample microphone" }],
    configureVoiceInput: async (next: Partial<typeof voiceInput>) => setVoiceInput(previous => ({ ...previous, ...next })),
    setMicrophoneMode: async (mode: ChannelController["voiceTransmission"]["mode"]) => setVoiceTransmission(previous => ({ ...previous, mode })),
    setActivationThreshold: (activationThreshold: number) => setVoiceTransmission(previous => ({ ...previous, activationThreshold })),
    talk: () => {}, microphoneLevel: () => voiceLevel,
  } satisfies Partial<ChannelController> as unknown as ChannelController;
  return { channel, samplePreview, releasePreview, roomName, sampleMessages, messageReactions, settingsByRoom, notice, received, onSend, voiceLevel, setVoiceLevel };
}

/** Guide images use these production controls with local sample props. */
export function ChannelGuidePreview() {
  const { lang } = useCopy(), zh = lang === "zh";
  const voiceView = new URLSearchParams(location.search).get("voice");
  const voiceRooms = voiceView === "rooms" || voiceView === "rail";
  const { channel, roomName, notice, received, onSend } = useChannelGuideSample({
    multiRoom: voiceRooms, multiVoice: voiceRooms, showSampleAttachment: true,
  });
  const shortcuts = useChannelVoiceShortcuts(channel);
  const [personalSettings, setPersonalSettings] = useState<PersonalSettingsEntry>();
  const [layout, setLayout] = useState<RoomLayout>("full");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [watchTarget, setWatchTarget] = useState<import("../channel/types").SourceTarget>();
  const shareStart = useSettingsAction();
  const roomRemoval = useSettingsAction();
  const [watchPage, setWatchPage] = useState<ReturnType<ChannelController["watchPage"]>>();
  const watchChannel: ChannelController = {
    ...channel, pagePlayer: true, watchPage: () => watchPage,
    prepareWatchPage: async (_roomId, _target, url) => setWatchPage({ pageId: crypto.randomUUID(), url, candidates: [
      { id: "10000000-0000-4000-8000-000000000001", pageURL: url, title: zh ? "山径漫步完整版" : "Mountain trail walk — full film",
        url: "https://media.example/films/mountain-trail.mp4", duration: 1480 },
      { id: "10000000-0000-4000-8000-000000000002", pageURL: url, title: zh ? "幕后花絮" : "Behind the scenes",
        url: null, duration: 206 },
    ] }),
    watchTogether: async (roomId, target, url) => {
      await watchChannel.prepareWatchPage(roomId, target, url);
      return "choosing";
    },
    startPageWatch: async () => received(),
    selectWatchPage: async (_roomId, _target, candidateId) => {
      const candidate = watchPage?.candidates.find(item => item.id === candidateId);
      if (!watchPage || !candidate) throw new Error("watch_page_unavailable");
      setWatchPage({ ...watchPage, watchSources: { candidateId, choices: [
        { id: "20000000-0000-4000-8000-000000000001", name: candidate.title, format: "file",
          order: 0, displayURL: candidate.url ?? "https://media.example/films/behind-the-scenes.mp4" },
        { id: "20000000-0000-4000-8000-000000000002", name: zh ? "自适应高清播放列表" : "Adaptive HD playback",
          order: 1, format: "hls", displayURL: "https://media.example/films/adaptive-hd/master.m3u8" },
      ], indexed: [], mpd: [] } });
    },
    selectWatchSource: async () => received(),
    focusWatchPage: async () => received(),
    cancelScreenSelection: async (roomId, target) => {
      setWatchPage(undefined);
      await channel.cancelScreenSelection(roomId, target);
    },
  };
  const state = channel.state!;
  return <section id="channel-guide-preview" className="cp-card">
    <header><h2>{zh ? "3.0 房间与分享" : "3.0 rooms and sharing"}</h2></header>
    <p>{zh ? "正式组件与示例房间，不连接服务、不采集设备。文件仅保留在本页，邀请链接为示例。" : "Production components with a sample room. No service or device capture. Files stay in this page; invitations are examples."}</p>
    <div className="c3-guide-room">
      <aside className="c3-guide-navigation" aria-label={zh ? "房间" : "Rooms"}>
        <ChannelRoomItem room={state.channel.rooms[0]} selected settingsOpen={settingsOpen}
          voice={state.voice.some(voice => voice.roomId === state.channel.rooms[0].id && voice.sessionId === channel.sessionId)}
          onSelect={() => {}} onManage={() => setSettingsOpen(true)} />
      </aside>
      <div className="c3-guide-main">
      <header className="c3-guide-heading"><div className="c3-guide-title"><ChannelIdentityMark icon="couch" /><strong>{roomName}</strong>
        <ChannelRoomInvitation channel={channel} room={state.channel.rooms[0]} onManageAccess={() => setSettingsOpen(true)} />
        </div>
        <StartShare channel={channel} roomId="friday" disabled={false} onWatch={setWatchTarget}
          action={{ clearError: shareStart.clearError, run: (_target, operation) => { void shareStart.run(operation); } }} /></header>
      <RoomComposersProvider onSend={onSend}><ChannelConversation directoryVersion={state.channel.directoryVersion} selfUserId={channel.self?.id} roomId="friday" messages={channel.messagesByRoom.friday} users={state.users} profiles={channel.profiles} queryProfiles={channel.queryProfiles} loadProfiles={channel.loadProfiles}
        authorized canSend sendingMessages={channel.sendingByRoom.friday} hidden={false} available attachments={channel.attachments}
        history={{ hasMore: false, atLatest: true }} loadingHistory={false} onHistory={async () => {}} onLatest={async () => {}}
        interaction={channel.interactionsByRoom.get("friday") ?? null}
        onEditMessage={(id, message, text, mentions) => channel.editMessage(id, message.seq, message.id, text, mentions)} /></RoomComposersProvider>
      <ChannelVoiceDock channel={channel} shortcuts={shortcuts} browsingRoomId="friday"
        onSettings={trigger => setPersonalSettings({ section: "audio", microphone: true, trigger })}
        renderingBySpeaker={new Map()} density={voiceView === "rail" ? "rail" : "rows"} onBrowse={received} />
      </div>
    </div>
    {personalSettings && <ChannelPersonalSettings channel={channel} layout={layout} onLayout={setLayout}
      shortcuts={shortcuts} entry={personalSettings} onClose={() => setPersonalSettings(undefined)} />}
    {settingsOpen && <ChannelRoomSettingsDialog channel={channel} room={state.channel.rooms[0]} onClose={() => setSettingsOpen(false)}
      removalError={roomRemoval.error} onDelete={deleteData => roomRemoval.run(() => channel.deleteRoom("friday", deleteData), () => setSettingsOpen(false))} />}
    {watchTarget && <WatchSourceDialog channel={watchChannel} roomId="friday" target={watchTarget} onClose={() => { setWatchPage(undefined); setWatchTarget(undefined); }} />}
    <p role="status">{notice}</p>
  </section>;
}
