import { z } from "zod";
import { absoluteURL } from "../lib/absolute-url";
import { productVersionSchema, type ProductVersion } from "./product-version";
import { applyStatePatch } from "./state-patch";
import { watchFormatSchema } from "../../shared/watch-format";
export type { WatchFormat } from "../../shared/watch-format";
import { videoSettingsSchema, type VideoSettings } from "../../shared/protocol";
import {
  CHANNEL_EVENT_BYTES, CONVERSATION_FRAME_BYTES, MAX_AUDIO_SEND_BITRATE, MAX_NAME_UNITS,
  MAX_SHORT_KEY_BYTES, MAX_WATCH_URL_BYTES, MIN_AUDIO_BITRATE,
} from "../../shared/core-limits";

// This is the experimental channel wire boundary; production room contracts stay separate.
// Readers check structure and values they execute; product policy belongs to the writer.
// ChannelEventDecoder owns the event byte budget.
const utf8 = new TextEncoder();
export const id = z.string().min(1).refine(value => !/\p{Surrogate}/u.test(value), "Invalid wire ID");
export const identityImageSchema = z.string()
  .regex(/^data:image\/(?:png|webp);base64,(?=[A-Za-z0-9+/])(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/);
const shortWireKey = z.string().regex(new RegExp(`^[A-Za-z0-9_-]{1,${MAX_SHORT_KEY_BYTES}}$`));
export const roomIconSchema = shortWireKey;
export const identityIconSchema = z.union([roomIconSchema, identityImageSchema]);
const inputSecret = z.array(z.number().int().min(0).max(255)).length(32);
export const roomCreationPolicySchema = z.enum(["ordinary", "invite_only", "owner_only"]);
export type RoomCreationPolicy = z.infer<typeof roomCreationPolicySchema>;
export const hostingModeSchema = z.enum(["lightweight", "hosted"]);
export type HostingMode = z.infer<typeof hostingModeSchema>;
const conversationPacketSchema = z.object({ roomId: id, bindingId: id, sender: id, recipient: id, requestId: id }).passthrough();
export const roomInvitationSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("missing") }),
  z.object({ state: z.literal("available"), key: id }),
]);
export const userSummarySchema = z.object({
  id, name: z.string(), version: z.string().regex(/^[a-f0-9]{64}$/), unlisted: z.boolean().optional(),
});
export const userSchema = userSummarySchema.extend({ avatar: identityImageSchema.nullable() });
const removableRoomSchema = z.object({ id, name: z.string().optional(), icon: roomIconSchema.optional() });
const removableRoomPageSchema = z.object({ rooms: z.array(removableRoomSchema), nextCursor: id.nullable() });
export type RemovableRoomPage = z.infer<typeof removableRoomPageSchema>;

export const profilePageSchema = z.object({ profiles: z.array(userSchema), total: z.number().int().nonnegative(), nextCursor: id.nullable(),
  /** People who have a picture that this reply leaves out. Everyone else's `avatar` is the whole answer. */
  omittedAvatars: z.array(id).optional() });
export type ProfilePage = z.infer<typeof profilePageSchema>;
/** The room's writer decides reading, management, moderation and leaving. The site decides the rest. */
export type Permission = "read" | "manage" | "moderate" | "leave" | "remove" | "create_room" | "manage_site";
// The set is open: a name this page does not know matches no control.
const permissionsSchema = z.array(shortWireKey).default([]);
export function can(subject: { can: readonly string[] } | null | undefined, permission: Permission): boolean {
  return !!subject?.can.includes(permission);
}
/** The room visible to this reader, including an offline room without a writer. */
export function readableRoom<T extends { id: string; can: readonly string[] }>(rooms: readonly T[] | undefined, id: string | undefined): T | undefined {
  return rooms?.find(room => room.id === id && can(room, "read"));
}
/** Whether the page shows this room as offline. What needs the room's writer asks whether it is available instead. */
export function roomOffline(room: Pick<ChannelRoom, "available" | "returning">): boolean {
  return !room.available && !room.returning;
}
/** Whether the room's writer refuses this person. A row also lacks the right to read before a new writer has answered:
    it is then offline without a reason, or marked unanswered. */
export function refusesReading(room: Pick<ChannelRoom, "can" | "available" | "offlineReason" | "unanswered">): boolean {
  return !can(room, "read") && (room.available ? !room.unanswered : !!room.offlineReason);
}
export const roomSchema = z.object({
  id, name: z.string(), icon: roomIconSchema, picture: identityImageSchema.optional(), creatorId: id, access: z.enum(["public", "private"]),
  hidden: z.boolean(), hasPassword: z.boolean(), can: permissionsSchema,
  voiceBitrate: z.uint32(),
  relayCapacity: z.uint32().nullable(),
  relayOverride: z.uint32().nullable().default(null),
  members: z.array(id).optional(),
  participantSessionIds: z.array(id),
  fileActivity: z.array(z.object({ sessionId: id, sending: z.boolean(), receiving: z.boolean() })),
  available: z.boolean(), reading: z.boolean(),
  /** Why an offline room is offline, when the channel knows: an open set, so an unfamiliar reason reads as offline. */
  offlineReason: shortWireKey.optional(),
  historyLineage: z.uuid().optional(),
  /** The channel lists the room before its writer has answered for this session. */
  unanswered: z.boolean().optional(),
  lastMessageSeq: z.number().int().nonnegative(),
  serviceRelay: z.object({ enabled: z.boolean(), available: z.boolean(), required: z.array(shortWireKey) }).optional(),
  capabilities: z.object({
    attachments: z.boolean(), inviteCode: z.boolean().optional(),
  }),
  fileAvailability: z.object({ observationId: z.uuid(), available: z.array(z.boolean()) }).optional(),
  delivery: z.object({ hostSessionId: id, bindingId: id }).optional(),
});
export const roomSummarySchema = roomSchema.pick({ id: true, name: true, icon: true, creatorId: true, access: true, hidden: true, hasPassword: true, voiceBitrate: true, relayCapacity: true });
export const screenSourceSchema = z.object({ kind: shortWireKey, name: z.string().nullable() });
export type ScreenSource = z.infer<typeof screenSourceSchema>;
export interface ScreenDescription { source: ScreenSource; videoSettings: VideoSettings }
const viewSourceSchema = z.object({ kind: z.enum(["screen", "watch"]), id });
export type ViewSource = z.infer<typeof viewSourceSchema>;
export const viewSourceKey = ({ kind, id }: ViewSource) => `${kind}:${id}`;
function readPredecessor(value: unknown) {
  if (!record(value) || !record(value.predecessor)) return value;
  const kind = value.predecessor.kind;
  if (typeof kind !== "string" || viewSourceSchema.shape.kind.options.some(known => known === kind)) return value;
  const { predecessor, ...source } = value;
  return source;
}
const publicationBaseSchema = z.object({
  id, roomId: id, sessionId: id, userId: id,
  paused: z.boolean(),
  audience: z.array(z.object({ sessionId: id, state: shortWireKey, controlling: z.boolean().optional(), helperSessionId: id.optional(), waitingReason: shortWireKey.optional() })),
});
export const publicationSchema = z.preprocess(readPredecessor, z.discriminatedUnion("kind", [
  publicationBaseSchema.extend({ kind: z.literal("screen"), predecessor: viewSourceSchema.optional(), directLimit: z.uint32().optional(), videoSettings: videoSettingsSchema.optional(), source: screenSourceSchema, title: z.string().nullable() }),
  publicationBaseSchema.extend({ kind: z.literal("voice"), directLimit: z.never().optional(), videoSettings: z.never().optional(), source: z.never().optional(), title: z.never().optional(), audience: z.array(z.never()).max(0) }),
]));
// RFC 6838 section 4.2 type/subtype names. Inline renditions have their own decoder contract.
export const attachmentMediaTypeSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9!#$&^_.+\-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+\-]{0,126}$/);
const rasterMediaTypeSchema = z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]);
export function canPreviewImage(mediaType: string): boolean {
  return rasterMediaTypeSchema.options.some(type => type === mediaType.toLowerCase());
}
export const attachmentSchema = z.object({
  id, name: z.string().min(1), size: z.number().int().nonnegative().safe(),
  mediaType: attachmentMediaTypeSchema,
  sha256: z.string().regex(/^[a-fA-F0-9]{64}$/),
});
export const fileKeySchema = z.object({ roomId: id, messageSeq: z.number().int().positive(), attachmentId: id });
export const filePlanSchema = z.object({
  roomId: id, messageSeq: z.number().int().positive(), attachment: attachmentSchema, authorId: z.uuid(),
  sourceId: id.nullable(), upstream: id.nullable(), downstream: z.array(id), receiving: z.boolean(),
});
const mentionSchema = z.object({ userId: id, start: z.number().int().nonnegative(), end: z.number().int().positive() });
export const inlineImageSchema = z.object({ data: z.string(), mediaType: rasterMediaTypeSchema,
  width: z.number().int().positive(), height: z.number().int().positive() });
export type ImageRendition = z.infer<typeof inlineImageSchema>;
export const messageSchema = z.object({
  id, userId: id, text: z.string(), time: z.number(), seq: z.number().int().positive(), attachments: z.array(attachmentSchema),
  archivedAuthorName: z.string().optional(),
  mentions: z.array(mentionSchema).optional(),
  editedAt: z.number().int().nonnegative().safe().optional(),
  reply: z.union([z.object({ seq: z.number().int().positive(), userId: id, archivedAuthorName: z.string().optional(), text: z.string().optional(), notify: z.boolean(), editedAt: z.number().int().nonnegative().safe().optional() }), z.object({ seq: z.number().int().positive(), notify: z.literal(false),
    userId: z.never().optional(), archivedAuthorName: z.never().optional(), text: z.never().optional(), editedAt: z.never().optional(),
  }).transform(({ seq, notify }) => ({ seq, notify }))]).optional(),
  // A page of history can name a picture without its bytes.
  inlineImages: z.record(id, inlineImageSchema.partial({ data: true })).optional(),
});
export const watchPlaybackSchema = z.object({
  timeline: z.enum(["media", "program"]), position: z.number().nonnegative().finite(),
  paused: z.boolean(), buffering: z.boolean().optional(), rate: z.number().positive(), anchorTime: z.number().int().nonnegative().safe(),
});
export type WatchPlayback = z.infer<typeof watchPlaybackSchema>;
export type WatchTimeline = WatchPlayback["timeline"];
// A page opens only an absolute HTTP(S) address that carries no credentials, whoever names it.
const watchURLSchema = z.string().url().refine(value => {
  try {
    const url = new URL(value);
    return value.trim() === value && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
  } catch { return false; }
});
export const watchSourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("media"), url: watchURLSchema }),
  z.object({ kind: z.literal("website"), url: watchURLSchema.optional(), mediaUrl: watchURLSchema.optional() }),
]);
export type WatchSource = z.infer<typeof watchSourceSchema>;
const watchURLTooLong = (url: string) => utf8.encode(url).byteLength > MAX_WATCH_URL_BYTES;
/** Validate a locally authored media address before submission. */
export const sharableWatchURL = (url: string) => !watchURLTooLong(url) && watchURLSchema.safeParse(url).success;
const WATCH_EXPLICIT_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const WATCH_HOST_PORT_PREFIX = /^[a-zA-Z0-9.-]+:\d+(?:[/?#]|$)/;
/** True when the entered text begins with an explicit non-HTTP(S) scheme rather than a host:port prefix. */
export function hasUnsupportedWatchScheme(rawURL: string): boolean {
  const address = rawURL.trim();
  return WATCH_EXPLICIT_SCHEME.test(address) && !WATCH_HOST_PORT_PREFIX.test(address) && !/^https?:/i.test(address);
}
/** Parse a person-entered watch address, defaulting a bare host/path to HTTPS while keeping full path, query, hash and explicit HTTP. */
export function parseWatchAddress(rawURL: string): URL | "too_long" | null {
  const address = rawURL.trim();
  if (!address || address.startsWith("/")) return null;
  const hasScheme = WATCH_EXPLICIT_SCHEME.test(address) && !WATCH_HOST_PORT_PREFIX.test(address);
  const url = absoluteURL(hasScheme ? address : `https://${address}`);
  if (!url || !watchURLSchema.safeParse(url.href).success) return null;
  if (!hasScheme && !url.hostname.includes(".") && url.hostname !== "localhost" && !url.hostname.startsWith("[")) return null;
  return watchURLTooLong(url.href) ? "too_long" : url;
}
export function watchEntryURL(rawURL: string): URL | null {
  const result = parseWatchAddress(rawURL);
  return result === "too_long" ? null : result;
}
/** Complete a bare watch address with HTTPS on blur without altering explicit schemes or invalid entries. */
export function completeWatchURL(rawURL: string): string {
  const address = rawURL.trim();
  if (!address || (WATCH_EXPLICIT_SCHEME.test(address) && !WATCH_HOST_PORT_PREFIX.test(address))) return rawURL;
  return watchEntryURL(address)?.href ?? rawURL;
}
/** The media source an address a person entered names, in canonical form. */
export function watchMediaSource(rawURL: string): Extract<WatchSource, { kind: "media" }> {
  const url = watchEntryURL(rawURL)?.href ?? "";
  if (!url) throw new Error("invalid_watch_url");
  return { kind: "media", url };
}
export const watchByteSourceSchema = z.object({ sessionId: z.uuid(), resourceId: z.uuid(), format: watchFormatSchema });
export type WatchByteSource = z.infer<typeof watchByteSourceSchema>;
export type WatchMode = "direct" | "peer";
export const watchBytePlanSchema = z.object({ roomId: id, activityId: z.uuid(), source: watchByteSourceSchema, upstream: z.uuid().nullable(), downstream: z.array(z.uuid()), receiving: z.boolean() });
export type WatchBytePlan = z.infer<typeof watchBytePlanSchema>;
export type WatchViewing = "joined" | "preparing" | "active" | "failed";
export const watchActivitySchema = z.preprocess(readPredecessor, z.object({ id, predecessor: viewSourceSchema.optional(), roomId: id, userId: id, sessionId: id, source: watchSourceSchema, playback: watchPlaybackSchema, viewers: z.array(z.object({ sessionId: id, state: shortWireKey })), byteSource: watchByteSourceSchema.optional() }));
export type WatchActivity = z.infer<typeof watchActivitySchema> & ReturningShare;
const flowBindingSchema = z.object({ id, publicationId: id, selected: z.boolean(), inputFlowId: id.nullable(), presentation: z.boolean().optional() });
const forwardingKinds = ["file", "voice", "screen"] as const;
const screenCheck = z.discriminatedUnion("role", [
  z.object({ role: z.literal("candidate"), flowId: z.uuid(), checkId: z.uuid() }),
  z.object({ role: z.literal("reference"), checkId: z.uuid(), costBps: z.number().int().positive() }),
]);
const byteTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("file"), messageSeq: z.number().int().positive(), attachmentId: z.uuid(), sourceId: z.uuid() }),
  z.object({ kind: z.literal("watch"), activityId: z.uuid(), source: watchByteSourceSchema }),
]);
const linkedBytes = z.array(z.tuple([id, byteTarget, z.uuid()]));

export const snapshotSchema = z.object({
  recipientOwners: z.record(z.uuid(), z.uuid()).optional(),
  linkedForwarding: z.object({
    appSessionId: z.uuid(),
    limitSeq: z.number().int().nonnegative(),
    screen: z.object({
      granted: z.array(z.uuid()),
      checking: z.preprocess(value => record(value) && typeof value.role === "string"
        && !screenCheck.options.some(option => option.shape.role.value === value.role) ? null : value, screenCheck.nullable()),
    }).optional(),
    limit: z.uint32().nullable(),
    admitted: z.array(z.tuple([z.enum(forwardingKinds), z.uuid()])),
    wake: z.partialRecord(z.enum(forwardingKinds), z.number().int().nonnegative()),
  }).optional(),
  linkedOutputs: z.object({
    localMedia: z.array(z.uuid()).optional(),
    sourceMedia: z.array(z.uuid()).optional(),
    bytes: z.preprocess(value => Array.isArray(value) ? value.filter(entry => {
      const target = Array.isArray(entry) ? entry[1] : null;
      return !record(target) || typeof target.kind !== "string"
        || byteTarget.options.some(option => option.shape.kind.value === target.kind);
    }) : value, linkedBytes).optional(),
  }).optional(),
  channel: z.object({
    id, name: z.string(), icon: identityIconSchema, ownerId: id.nullable(), rooms: z.array(roomSchema), historyWindow: z.number().int().positive(), userCount: z.number().int().nonnegative(), directoryVersion: z.number().int().nonnegative().optional(),
    roomInviteCodes: z.boolean().optional(), roomCreationPolicy: roomCreationPolicySchema, askUnnamedMemberName: z.boolean(), hostingMode: hostingModeSchema,
    // This Domain sends one notice on to each reader the room's writer names with it.
    conversationFanout: z.boolean().optional(),
    // For whoever manages the site while it has a room service: whether rooms can move to the other host now, or what holds them.
    hostingModeChange: z.string().optional(),
    can: permissionsSchema,
    // Keep the operator's inventory in the channel state, including the base for subsequent patches.
    managedRoomIds: z.array(id).default([]),
    // What the site lets this viewer remove and shows no row for: a name where the site holds one, else only the identifier.
    removableRooms: z.array(removableRoomSchema).default([]),
    removableRoomCount: z.number().int().nonnegative().safe().optional(),
  }),
  users: z.array(userSummarySchema),
  sessions: z.array(z.object({ id, userId: id, online: z.boolean(), helperSessionId: id.optional(), ...productVersionSchema.shape })),
  publications: z.array(publicationSchema),
  voice: z.array(z.object({ sessionId: id, roomId: id, muted: z.boolean(), deafened: z.boolean() })),
  subscriptions: z.array(id),
  watchActivities: z.array(watchActivitySchema),
  watchSubscriptions: z.array(z.object({ id, mode: z.enum(["direct", "peer"]) })),
  watchBytes: z.array(watchBytePlanSchema),
  files: z.array(filePlanSchema),
  pairs: z.array(z.object({ id, peerId: id, canReceiveVideoLayers: z.boolean().default(false), canReceiveLargeH264: z.boolean().optional(), rooms: z.array(id), outgoing: z.array(flowBindingSchema), incoming: z.array(flowBindingSchema) })),
  iceServers: z.array(z.object({ urls: z.union([z.string(), z.array(z.string())]), username: z.string().optional(), credential: z.string().optional() })),
  // Where people outside this site are invited to. Absent while the site has no such address:
  // the page's own address is not a substitute, since nobody else may be able to open it.
  invitationOrigin: z.string().url().optional(),
  invitationStatus: z.string().optional(),
});
const pictureState = z.enum(["offered","accepted","presented","failed"]);
export const signalSchema = z.object({
  picture: z.object({ flowId: id, streamId: id, exchangeId: z.string().uuid(), state: pictureState }).optional(),
  udp: z.never().optional(),
  resync: z.boolean().optional(),
  exchangeId: z.string().uuid().optional(),
  description: z.object({ type: z.enum(["offer", "answer"]), sdp: z.string().optional() }).optional(),
  candidate: z.object({ candidate: z.string().optional(), sdpMid: z.string().nullable().optional(), sdpMLineIndex: z.number().nullable().optional(), usernameFragment: z.string().nullable().optional(), origin: shortWireKey.optional() })
    .refine(value => value.origin === undefined || !!value.candidate?.trim() && !!value.usernameFragment?.trim())
    .transform(({ origin, ...candidate }) => {
      if (origin === undefined || origin === "linear")
        return { ...candidate, ...(origin && { origin } as const) };
      return undefined;
    }).optional(),
  tracks: z.array(z.object({ flowId: id, streamId: id, family: shortWireKey.optional() })).optional(),
}).refine(signal => Boolean(signal.description) === Boolean(signal.exchangeId), { message: "SDP requires an exchange", path: ["exchangeId"] });
const receivedSignalSchema = z.union([
  z.looseObject({ udp: z.unknown(), exchangeId: z.string().uuid() })
    .refine(payload => Object.keys(payload).every(key => key === "udp" || key === "exchangeId" || !Object.hasOwn(signalSchema.shape, key)))
    .transform(() => null),
  // Keep the whole exchange together. Its SDP alone would start a different negotiation.
  z.object({ picture: z.object({ state: shortWireKey.refine(state =>
    !pictureState.options.some(known => known === state)) }), udp: z.never().optional() })
    .transform(() => null),
  signalSchema,
]);
export const channelTopologySchema = z.object({
  bindingId: id,
  transitSession: id.nullable(),
  sessionIds: z.array(id),
  pairs: z.array(z.object({ first: id, second: id, confirmed: z.boolean() })
    .refine(pair => pair.first < pair.second)),
  screen: z.object({ publicationId: id, sourceSessionId: id, edges: z.array(z.object({
    sender: id, receiver: id, selected: z.boolean(), proof: z.string().nullable(),
    presentation: z.boolean(),
  })) }).nullable(),
});
export type ChannelTopology = z.infer<typeof channelTopologySchema>;
/** `answersEveryRequest`: the server settles every Domain request it receives with a result, an error or an unknown outcome. */
export const channelWelcomeSchema = z.object({ type: z.literal("welcome"), ...productVersionSchema.shape, credential: id, selfProfile: userSchema, sessionId: id,
  answersEveryRequest: z.boolean().optional(), state: snapshotSchema });

const typeHeaderSchema = z.object({ type: z.string() });

export class DomainVersionMismatch extends Error {
  constructor(readonly update: "participant" | "domain") {
    super(update === "participant" ? "Update this Piik client." : "Update the Piik App or Server that hosts this site.");
  }
}

// Check the handshake header before reading the body owned by its major version.
export function checkDomainVersion(raw: unknown, localVersion: ProductVersion): void {
  if (!record(raw) || (raw.type !== "welcome" && raw.type !== "incompatible_version")) return;
  const { major } = productVersionSchema.parse(raw);
  if (major !== localVersion.major)
    throw new DomainVersionMismatch(major > localVersion.major ? "participant" : "domain");
  if (raw.type === "incompatible_version") throw new Error("invalid_response");
}
const errorCode = z.string().transform(code => code || "operation_failed");
const replyResultSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("done") }),
  z.object({ type: z.literal("error"), code: errorCode }),
  removableRoomPageSchema.extend({ type: z.literal("removable_rooms") }),
  profilePageSchema.extend({ type: z.literal("profiles") }),
  z.object({ type: z.literal("room_created"), room: roomSummarySchema }),
  z.object({ type: z.literal("watch_ready"), serverTime: z.number().int().nonnegative() }),
  z.object({ type: z.literal("deleted"), dataRemoved: z.boolean() }),
  z.object({ type: z.literal("topology"), topology: channelTopologySchema }),
  z.object({ type: z.literal("room_code"), code: z.string().regex(/^[0-9]{6}$/) }),
  z.object({ type: z.literal("invite"), key: id }),
  z.object({ type: z.literal("invite_state"), invitation: roomInvitationSchema }),
  z.object({ type: z.literal("unknown_outcome") }),
]);
const replyResultTypes = new Set<string>(replyResultSchema.options.map(option => option.shape.type.value));
const invitationStates = new Set<string>(roomInvitationSchema.options.map(option => option.shape.state.value));
const replySchema = z.object({
  type: z.literal("reply"),
  requestId: id,
  roomId: id.optional(),
  result: typeHeaderSchema.passthrough().transform(result => {
    if (!replyResultTypes.has(result.type)) return { type: "unknown_outcome" };
    const invitation = result.invitation;
    if (result.type === "invite_state" && record(invitation) && typeof invitation.state === "string"
      && !invitationStates.has(invitation.state)) return { type: "unknown_outcome" };
    return result;
  }).pipe(replyResultSchema),
});
export const eventSchema = z.discriminatedUnion("type", [
  channelWelcomeSchema,
  replySchema,
  z.object({ type: z.literal("conversation"), packet: conversationPacketSchema }),
  z.object({ type: z.literal("state"), state: snapshotSchema }),
  z.object({ type: z.literal("input_state"), registrations: z.array(z.object({ publicationId: id, controllerSessionId: id, flowId: id, secret: inputSecret })) }),
  z.object({ type: z.literal("host_bound"), roomId: id, bindingId: id }),
  z.object({ type: z.literal("host_input"), roomId: id, input: z.object({ bindingId: id, hostSessionId: id }).passthrough() }),
  z.object({ type: z.literal("signal"), pairId: id, payload: receivedSignalSchema }),
  z.object({ type: z.literal("error"), code: errorCode, roomId: id.optional() }),
]);

export type ChannelSnapshot = Omit<z.infer<typeof snapshotSchema>, "publications" | "watchActivities"> & {
  publications: ChannelPublication[]; watchActivities: WatchActivity[] };
export type ChannelPublication = z.infer<typeof publicationSchema> & ReturningShare;
interface ReturningShare {
  /** Set by this page: its room was lost a moment ago and has not listed it again, so it only looks as it did. */
  returning?: true;
}
export interface MessageReactions { revision: number; counts: Record<string, number> }
export interface MessageReactionSnapshot extends MessageReactions { messageId: string; messageSeq: number }
export interface SourceReactionSnapshot extends MessageReactions { source: ViewSource }
export type ReactionTarget = { type: "message"; messageSeq: number; messageId: string } | { type: "source"; source: ViewSource }
  | { type: "person"; userId: string };
export interface ReactionEvent { id: string; occurredAt: number; senderUserId: string; target: ReactionTarget; reaction: string }
export type ReactionSnapshot = ({ type: "message" } & MessageReactionSnapshot) | ({ type: "source" } & SourceReactionSnapshot);
export type ChannelMessage = z.infer<typeof messageSchema> & { reactions?: MessageReactions };
export type StoredMessage = ChannelMessage & { reactions: MessageReactions };
export interface ChatOptions { mentions?: z.infer<typeof mentionSchema>[]; reply?: { seq: number; messageId: string; notify: boolean } }
export type ChannelAttachment = z.infer<typeof attachmentSchema>;
export type ChannelFileKey = z.infer<typeof fileKeySchema>;
export const fileKeyString = (key: ChannelFileKey) => JSON.stringify([key.roomId, key.messageSeq, key.attachmentId]);
export type ChannelFilePlan = z.infer<typeof filePlanSchema>;
export type ChannelUser = z.infer<typeof userSchema> & {
  /** Set by this page: the person has a picture which is still to be read, or could not be. */
  avatarUnread?: "waiting" | "failed";
};
export type ChannelUserSummary = z.infer<typeof userSummarySchema>;
export type ChannelRoom = z.infer<typeof roomSchema> & {
  /** Set by this page: the room was lost a moment ago, so it still looks as it did. */
  returning?: true;
};

export type ConversationCommand = Extract<ChannelCommand, { type: "chat" | "history" | "history_seek" | "edit_message" | "delete_message" | "clear_history" | "react" | "interaction_ready" }>;

export function conversationCommandPacket(
  command: ConversationCommand, delivery: NonNullable<ChannelRoom["delivery"]>, sender: string, requestId: string,
) {
  const { roomId, ...body } = command;
  return { roomId, bindingId: delivery.bindingId, sender, recipient: delivery.hostSessionId, requestId, command: body } satisfies ConversationPacket;
}

export function requireConversationDelivery(
  room: Pick<ChannelRoom, "can" | "available" | "delivery"> | undefined,
): NonNullable<ChannelRoom["delivery"]> {
  if (!room) throw new Error("room_unavailable");
  if (!can(room, "read")) throw new Error("room_access_required");
  if (!room.available) throw new Error("room_host_offline");
  if (!room.delivery) throw new Error("room_unavailable");
  return room.delivery;
}

export type RoomSummary = z.infer<typeof roomSummarySchema>;
export type ChannelPair = ChannelSnapshot["pairs"][number];
export type PictureSignal = NonNullable<z.infer<typeof signalSchema>["picture"]>;
export type ChannelSignal = z.infer<typeof signalSchema>;
export type ChannelEvent = z.infer<typeof eventSchema>;

const eventTypes = new Set<string>(eventSchema.options.map(option => option.shape.type.value));
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** One physical socket's last validated snapshot supplies omitted pictures. */
export class ChannelEventDecoder {
  private channelId: string | null = null;
  private channelIcon: string | undefined;
  private roomPictures = new Map<string, string>();
  /** The complete state as the server last sent it on this socket, which its next patch applies to. */
  private patchBase?: string;

  decode(frame: unknown, wireBytes: number): ChannelEvent | undefined {
    if (wireBytes > CHANNEL_EVENT_BYTES) throw new Error("Channel event exceeds frame limit");
    const { type } = typeHeaderSchema.parse(frame);
    let raw = frame, fullBytes = wireBytes, patchBase = this.patchBase;
    if (type === "state_patch") {
      // A patch rebuilds a complete state, so nothing below is inherited from the last one.
      if (patchBase === undefined || !record(frame)) throw new Error("Channel state patch without a base");
      const state = applyStatePatch(JSON.parse(patchBase), frame.patch);
      if (!record(state)) throw new Error("Invalid channel state patch");
      patchBase = JSON.stringify(state);
      fullBytes = utf8.encode(patchBase).byteLength;
      raw = { type: "state", state };
    } else if (!eventTypes.has(type)) return;
    // The base is the state as sent, before the pictures below are dropped: the server diffs against what it sent.
    // A server that patches never sends a State after its Welcome, so a State ends patching on this socket.
    else if (type === "welcome" || type === "state")
      patchBase = type === "welcome" && record(frame) && record(frame.state) ? JSON.stringify(frame.state) : undefined;
    if (record(raw) && (raw.type === "welcome" || raw.type === "state") && record(raw.state)) {
      const channel = raw.state.channel;
      const sameDomain = type === "state" && record(channel) && channel.id === this.channelId;
      const inherit = (subject: Record<string, unknown>, field: "icon" | "picture", previous: string | undefined) => {
        if (Object.hasOwn(subject, field) || previous === undefined) return;
        subject[field] = previous;
        // Pictures are ASCII. These objects already contain their ids.
        fullBytes += field.length + previous.length + 6;
      };
      if (record(channel)) {
        if (sameDomain) inherit(channel, "icon", this.channelIcon);
        if (Array.isArray(channel.rooms)) for (const room of channel.rooms) {
          if (!record(room)) continue;
          const reads = Array.isArray(room.can) && room.can.includes("read");
          if (!reads || room.available !== true || room.reading !== true || room.picture === null) delete room.picture;
          else if (sameDomain && typeof room.id === "string") inherit(room, "picture", this.roomPictures.get(room.id));
        }
      }
    }
    if (fullBytes > CHANNEL_EVENT_BYTES) throw new Error("Expanded channel event exceeds frame limit");
    const event = eventSchema.parse(raw);
    this.patchBase = patchBase;
    if (event.type === "welcome" || event.type === "state") {
      const { channel } = event.state;
      this.channelId = channel.id; this.channelIcon = channel.icon;
      this.roomPictures = new Map(channel.rooms.flatMap(room => room.picture ? [[room.id, room.picture] as const] : []));
    }
    return event;
  }
}
export type DomainReplyResult = Extract<ChannelEvent, { type: "reply" }>["result"];
/** The reply each command waits for; `done` answers the others. */
const replyTypes = {
  create_room: "room_created", removable_rooms: "removable_rooms", profiles: "profiles", issue_room_code: "room_code",
  room_invite: "invite", get_room_invite: "invite_state", room_topology: "topology", delete_room: "deleted",
  start_watch: "watch_ready", join_watch: "watch_ready",
} as const satisfies Partial<Record<ChannelCommand["type"], DomainReplyResult["type"]>>;
/** Leaving a watched activity uses the command that joins it, and starts nothing the reply could describe. */
export const replyType = (command: ChannelCommand): DomainReplyResult["type"] => command.type === "join_watch" && command.mode === null
  ? "done" : replyTypes[command.type as keyof typeof replyTypes] ?? "done";
/** What a command's caller reads from its checked reply. A room code is answered by the room it opens. */
export type ReplyFor<C extends ChannelCommand> = C extends { type: "join_watch"; mode: null } ? void
  : C extends { type: "enter_room_code" } ? { roomId?: string }
  : C["type"] extends keyof typeof replyTypes ? Extract<DomainReplyResult, { type: (typeof replyTypes)[C["type"]] }> & { roomId?: string } : void;
/** A writer's answer that joins the room's records, so it is received at its place among them. */
export type WriterReply = Extract<ConversationReply["record"], { type: "confirmed" | "history_seek_result" | "history_page" }>;
/** Sends a command and resolves with its reply. A command that does not name its room takes it from `roomId`. */
export type ChannelRequest = <C extends ChannelCommand>(command: C, options?: {
  roomId?: string; signal?: AbortSignal; bindingId?: string; begin?: (requestId: string) => void; liveness?: boolean; receive?: (record: WriterReply) => void;
}) => Promise<ReplyFor<C>>;
export const HISTORY_INLINE_IMAGES = "inlineImages";
/** Each row's pictures by media type and size. A writer that does not know this part answers with the full one. */
export const HISTORY_INLINE_IMAGE_INFO = "inlineImageInfo";
export function encodeChannelCommand(command: ChannelCommand & { requestId?: string }): string {
  const frame = JSON.stringify(command);
  const limit = command.type === "conversation" || command.type === "conversation_fanout" ? CONVERSATION_FRAME_BYTES : command.type === "observe_files" ? CHANNEL_EVENT_BYTES : undefined;
  if (limit !== undefined && utf8.encode(frame).byteLength > limit)
    throw new Error("control_frame_too_large");
  return frame;
}

/** How many readers one fanned-out notice may name: its frame keeps to a conversation frame's limit, and the copies the
 *  Domain makes of it to a Domain message's. */
export function noticeFanout(packet: ConversationPacket): number {
  const bytes = (value: object) => utf8.encode(JSON.stringify(value)).byteLength;
  // Match Core's notice_batch_limit. Each UUID costs 39 bytes except the first comma.
  const size = bytes(packet) - 2;
  const single = size + bytes({ type: "conversation", packet: {} });
  const batch = size + bytes({ type: "conversation_fanout", packet: {}, recipients: [] });
  return Math.max(1, Math.floor(Math.min(CHANNEL_EVENT_BYTES / single, (CONVERSATION_FRAME_BYTES + 1 - batch) / 39)));
}

export type ConversationPacket = ConversationAddress & { command?: unknown; record?: unknown; notice?: unknown };
export interface MessageEdit { messageSeq: number; messageId: string; text: string; mentions: NonNullable<ChatOptions["mentions"]>; editedAt: number }
export interface ConversationAddress { roomId: string; bindingId: string; sender: string; recipient: string; requestId: string }
export type ConversationReply = ConversationAddress & { record:
  | { type: "reaction"; nonce: number; event: ReactionEvent | null; snapshot: ReactionSnapshot | null }
  | { type: "interaction_ready"; serverTime: number; reactionIds: string[]; sourceReactions: SourceReactionSnapshot[] }
  | { type: "confirmed"; message: StoredMessage; inserted: boolean }
  | { type: "live_message"; message: ChannelMessage }
  | ({ type: "message_edited" } & MessageEdit)
  | { type: "message_deleted"; messageSeq: number }
  | { type: "history_cleared"; throughSeq: number }
  | { type: "room_media_cleared"; throughSeq: number }
  | { type: "history_seek_result"; after: number; seq: number | null }
  | { type: "history_page"; parts?: string[]; messages: StoredMessage[]; hasMore: boolean; oldestSeq: number | null; before: number | null }
  | { type: "error"; code: string }
};
export type ConversationNotice = ConversationAddress & { notice: ConversationReply["record"] };
export type ReceivedRecord =
  | (ConversationReply & { role: "record" })
  | (ConversationNotice & { role: "notice" })
  | (ConversationAddress & { role: "unknown_record" });
export type ReceivedConversation = ReceivedRecord | (ConversationAddress & { role: "command" }) | { role: "ignored" };
export interface DomainSettings { name: string; icon: string; askUnnamedMemberName: boolean }
export interface RoomSettings extends Pick<DomainSettings, "name" | "icon"> {
  picture?: string | null;
  access: "public" | "private"; hidden: boolean; password?: string | null;
  voiceBitrate?: number;
  relayCapacity?: number | null;
  allowServiceRelay?: boolean;
}
const roomCreationSettingsSchema = roomSummarySchema.pick({
  icon: true, access: true, hidden: true,
}).extend({
  name: z.string().max(MAX_NAME_UNITS),
  voiceBitrate: z.uint32().min(MIN_AUDIO_BITRATE).max(MAX_AUDIO_SEND_BITRATE).optional(),
  relayCapacity: z.uint32().positive().nullable().optional(),
});

export function createRoomCommand(settings: RoomSettings, serverHosted: boolean): Extract<ChannelCommand, { type: "create_room" }> {
  const password = settings.access === "private" && settings.password ? settings.password : undefined;
  return {
    type: "create_room", room: roomCreationSettingsSchema.parse(settings),
    ...(serverHosted ? { picture: settings.picture ?? undefined, password, allowServiceRelay: settings.allowServiceRelay }
      : { hasPassword: Boolean(password) }),
  };
}

export type ChannelCommand =
  | { type: "start_watch"; replaceId?: string; previousId?: string; roomId: string; id: string; source: WatchSource; playback: WatchPlayback; byteSource?: WatchByteSource }
  | { type: "update_watch"; roomId: string; id: string; playback: WatchPlayback }
  | { type: "report_watch_viewing"; roomId: string; id: string; mode: WatchMode; state: WatchViewing }
  | { type: "join_watch"; roomId: string; id: string; mode: WatchMode | null }
  | { type: "set_watch_byte_source"; roomId: string; id: string; byteSource: WatchByteSource | null }
  | { type: "stop_watch"; successorScreenId?: string; roomId: string; id: string }
  | (ProductVersion & { type: "join"; snapshotForm?: "conversation"; canUsePeerTransport?: boolean; canForwardStrictVideo?: boolean; canPatchState?: boolean; canPageRoomRemovals?: boolean; name: string; avatar?: string; credential?: string; ownerKey?: string; sessionId?: string })
  | { type: "conversation"; packet: ConversationPacket }
  | { type: "conversation_fanout"; packet: ConversationPacket; recipients: string[] }
  | { type: "set_profile"; name?: string; avatar?: string | null }
  | ({ type: "update_domain" } & Partial<DomainSettings>)
  | { type: "set_room_creation_policy"; policy: RoomCreationPolicy }
  | { type: "set_hosting_mode"; mode: HostingMode }
  | { type: "removable_rooms"; after?: string }
  | { type: "profiles"; ids?: string[]; after?: string; query?: string; omitAvatars?: boolean }
  | { type: "hide_offline_member"; userId: string }
  | { type: "input_register"; publicationId: string; flowId: string; secret: number[] }
  | { type: "accept_room_installation"; roomId: string; installation: string }
  | { type: "host_register"; installation: string; room: RoomSummary; resumeBinding?: string }
  | { type: "create_room"; room: z.infer<typeof roomCreationSettingsSchema>; hostingMode?: HostingMode; hasPassword?: boolean; picture?: string; password?: string; allowServiceRelay?: boolean }
  | { type: "cancel_room_creation"; roomId: string }
  | { type: "admit_room"; room: RoomSummary }
  | { type: "delete_room"; roomId: string; deleteData: boolean }
  | { type: "revoke_room_restore"; roomId: string }
  | { type: "host_output"; roomId: string; output: unknown }
  | { type: "host_unsupported"; roomId: string; bindingId: string; revision: number }
  | { type: "host_stop"; roomId: string; bindingId: string }
  | { type: "browse"; roomId: string; active: boolean }
  | { type: "relay_capacity"; roomId: string; capacity: number | null }
  | { type: "interaction_ready"; roomId: string }
  | { type: "react"; roomId: string; reaction: string; target: ReactionTarget; nonce: number }
  | { type: "history_seek"; roomId: string; after: number }
  | { type: "history"; roomId: string; before?: number; parts?: readonly string[] }
  | { type: "edit_message"; roomId: string; messageSeq: number; messageId: string; text: string; mentions: NonNullable<ChatOptions["mentions"]> }
  | { type: "delete_message"; roomId: string; messageSeq: number; messageId: string }
  | { type: "clear_history"; roomId: string; throughSeq: number }
  | ({ type: "chat"; roomId: string; text: string; nonce: string; attachments: ChannelAttachment[]; inlineImages?: Record<string, ImageRendition> } & ChatOptions)
  | ({ type: "file_offer"; sha256: string; available: boolean } & ChannelFileKey)
  | ({ type: "file_receive"; enabled: boolean } & ChannelFileKey)
  | { type: "observe_files"; roomId: string; observationId: string; keys: [number, string][] }
  | { type: "byte_branch_refused"; roomId: string; downstreamId: string; target:
      | { kind: "file"; messageSeq: number; attachmentId: string; sourceId: string }
      | { kind: "watch"; activityId: string; source: WatchByteSource } }
  | { type: "forwarding_available"; roomId: string; kind?: "voice" | "file" | "screen" }
  | ({ type: "update_room"; roomId: string } & Partial<RoomSettings>)
  | { type: "issue_room_code"; roomId: string; requirePassword: boolean }
  | { type: "enter_room_code"; code: string; password?: string }
  | { type: "enter_room"; roomId: string; password?: string; inviteKey?: string }
  | { type: "room_invite"; roomId: string }
  | { type: "get_room_invite"; roomId: string }
  | { type: "room_topology"; roomId: string; publicationId?: string }
  | { type: "revoke_room_access"; roomId: string; userId: string }
  | { type: "publish"; publication: { id: string; roomId: string; kind: "screen" | "voice"; videoSettings?: VideoSettings; source?: ScreenSource; previousId?: string } }
  | { type: "reconcile_screen"; publicationId: string; bindingId: string; expected: ScreenDescription; restore: ScreenDescription }
  | { type: "set_screen_direct_limit"; publicationId: string; limit: number | null }
  | { type: "set_title"; publicationId: string; title: string | null }
  | { type: "unpublish"; successorWatchId?: string; publicationId: string }
  | { type: "set_paused"; publicationId: string; paused: boolean }
  | { type: "transfer_source"; publicationId: string; toSessionId: string }
  | { type: "set_helper"; helperSessionId: string | null }
  | { type: "subscribe"; publicationId: string; enabled: boolean }
  | { type: "voice"; roomId: string; joined: boolean; muted: boolean; deafened: boolean }
  | { type: "signal"; pairId: string; payload: ChannelSignal }
  | { type: "link_state"; pairId: string; state: "connected" | "disconnected" | "failed" }
  | { type: "screen_copy_checked"; checkId: string; answer:
    | { kind: "candidate"; pairId: string; flowId: string; fits: boolean }
    | { kind: "needs_reference"; pairId: string; flowId: string; costBps: number }
    | { kind: "unavailable"; pairId: string; flowId: string }
    | { kind: "reference"; fits: boolean | null } }
  | { type: "flow_state"; flowId: string; pairId: string; state: "failed" | "forwardable" | "decoded" | "switch_ready" | "capacity_unavailable" | "limited" | "clear"
    | "codec_unsupported_av1" | "codec_unsupported_hevc" | "codec_unsupported_vp8" | "codec_unsupported_h264" | "video_unavailable" }
  | { type: "room_data_state"; roomId: string; pairId: string; ready: boolean }
  | { type: "leave" };
export type ProfileUpdate = Omit<Extract<ChannelCommand, { type: "set_profile" }>, "type">;
