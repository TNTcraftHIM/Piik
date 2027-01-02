import { duplicateMemberNames, memberName } from "./member-name";
import { say, type Copy, type CopyKey } from "../ui/copy";
import type { GlyphName } from "../ui/icons";
import type { ChannelMessage, ChannelPublication, ChannelRoom, ChannelSnapshot, ChannelUser, ChannelUserSummary, ScreenSource, WatchActivity, WatchViewing } from "./protocol";
import { sharedWatchEmbed, watchEmbedNames } from "./watch-embed-source";
import type { WatchPlayer } from "./watch-playback";
import { can } from "./protocol";
import { roomCreationPolicyFor } from "./room-creation";
import { cannotReceiveVideoCodec, VIDEO_CODEC_NAMES } from "../webrtc/video-codec";
import type { ChannelController, ChannelView, ReceiveStage } from "./types";
import type { NativePreparation } from "./app-link";
import type { ScreenPlaybackError } from "../media/viewer-playback";

/** How a channel connection that is not up reads: the tone, words and picture each surface states it with. */
export function connectionPresentation(connection: "connecting" | "reconnecting" | "closed") {
  return connection === "closed" ? { tone: "bad", label: "channel.previewPage.disconnected" } as const
    : connection === "reconnecting" ? { tone: "warn", label: "channel.previewPage.reconnecting" } as const
    : { tone: "busy", label: "channel.siteEntry.connecting" } as const;
}

/** What a person reads about an offline room, and where this page could host it again. Each line names what its
 *  reader can do: the creator of a lightweight room reopens it, here from a saved copy or on the device that hosted
 *  it; the operator of a hosted channel checks what hosts it; everyone else waits for it. Why the room went offline
 *  changes none of these and stays in the room's state for diagnostics. Only a reason that keeps the room from opening
 *  changes what its reader can do, and useRoomClosure puts that in place of this line. */
export function offlineRoomStatus({ state, self, endedShareRooms, endedVoiceRooms }: Pick<ChannelView, "state" | "self" | "endedShareRooms" | "endedVoiceRooms">,
  room: ChannelRoom): { message: CopyKey; localHost?: { channelId: string; userId: string } } {
  const site = state?.channel;
  if (site?.hostingMode === "lightweight" && self?.id === room.creatorId) {
    // A room the creation policy paused is one it no longer permits, which the check below says in the creator's
    // terms. A replaced room may have its accepted copy here, waiting to register, so the channel decides a reopen.
    const policy = roomCreationPolicyFor(site, self.id);
    if (policy === "owner_only" || (policy === "invite_only" && (room.access !== "private" || !room.hidden || room.hasPassword))) {
      return { message: "channel.error.roomCreationRestricted" };
    }
    return { message: "room.offline.owner", localHost: { channelId: site.id, userId: self.id } };
  }
  // A share or a voice that ended does not carry on when the room is back.
  return { message: site?.hostingMode === "hosted" && can(site, "manage_site") ? "room.offline.operator"
    : endedShareRooms?.has(room.id) || endedVoiceRooms?.has(room.id) ? "room.offline.unavailable" : "room.offline.wait" };
}

/** The payloads this room can deliver only through the site's service. */
export function requiredForwarding(room: ChannelRoom | undefined, lang: string, t: Copy["t"]): string {
  const relay = room?.serviceRelay;
  if (!relay) return "";
  const required = (["screen", "voice", "files"] as const)
    .filter(kind => relay.required.includes(kind)).map(kind => t(`room.transit.${kind}`));
  return required.length ? new Intl.ListFormat(lang).format(required) : "";
}

export function forwardingWarning(relay: ChannelRoom["serviceRelay"], kinds: string, t: Copy["t"]): string {
  if (!kinds || !relay || (relay.enabled && relay.available)) return "";
  return t(relay.enabled ? "room.transit.offline" : "room.transit.declined", { kinds });
}

export type StagePeer = "site" | { name: string; sharer: boolean };

function stagePeer(state: ChannelSnapshot, publication: Pick<ChannelPublication, "roomId" | "sessionId" | "userId">, peerId: string): StagePeer | undefined {
  const room = state.channel.rooms.find(room => room.id === publication.roomId);
  const source = peerId === publication.sessionId;
  const writer = peerId === room?.delivery?.hostSessionId;
  // Only a hosted room binds its writer to the site's own endpoint.
  if (!source && writer && state.channel.hostingMode === "hosted") return "site";
  const userId = source ? publication.userId : state.sessions.find(session => session.id === peerId)?.userId;
  const user = state.users.find(user => user.id === userId);
  if (!user) return;
  // The lightweight site's service can share its owner's identity. An unlisted
  // endpoint of that account alone doesn't identify a person or the service.
  if (!source && !writer && state.channel.hostingMode === "lightweight" && userId === state.channel.ownerId
    && !room?.participantSessionIds.includes(peerId)) return;
  return { name: memberName(user.id, user.name), sharer: source };
}

export function sameCalendarDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

export function messageDateFormats(lang: string, timeZone: string) {
  // Each language writes a short time its own way (zh-CN 08:05, en 8:05 AM), and a time beside a date keeps its hour.
  const today = new Intl.DateTimeFormat(lang, { timeStyle: "short", timeZone });
  const padded = new Intl.DateTimeFormat(lang, { timeStyle: "short", timeZone: "UTC" }).formatToParts(Date.UTC(2000, 0, 1, 1))
    .find(part => part.type === "hour")?.value.length === 2;
  const withDate = { hour: padded ? "2-digit" : "numeric", minute: "2-digit", month: "short", day: "numeric" } as const;
  const thisYear = new Intl.DateTimeFormat(lang, { ...withDate, timeZone });
  const otherYear = new Intl.DateTimeFormat(lang, { ...withDate, year: "numeric", timeZone });
  return {
    divider: new Intl.DateTimeFormat(lang, { dateStyle: "long", timeZone }).format,
    tooltip: new Intl.DateTimeFormat(lang, { dateStyle: "long", timeStyle: "long", timeZone }).format,
    clock: (date: Date, reference: Date) =>
      (sameCalendarDay(date, reference) ? today : date.getFullYear() === reference.getFullYear() ? thisYear : otherYear).format(date),
  };
}

export function roomHasUnread(room: Pick<ChannelRoom, "can" | "lastMessageSeq">, readThrough?: number): boolean {
  return can(room, "read") && readThrough !== undefined && room.lastMessageSeq > readThrough;
}

/** Room settings serve a reader's own records and Leave as well as a manager's form, so reading is enough to open them. */
export function roomSettingsAvailable(room: Pick<ChannelRoom, "can"> | null | undefined): boolean {
  return can(room, "read") || can(room, "manage") || can(room, "remove");
}

/** A room's name as its row gives it. A room known only by its id says so instead of showing a bare id. */
export function roomName(id: string, state: Pick<ChannelSnapshot, "channel"> | null | undefined): string {
  return state?.channel.rooms.find(room => room.id === id)?.name ?? say("channel.siteSettings.roomId", { id });
}

/** The messages that arrived while nobody was reading: those after `after`, up to and including `through`. */
export interface UnreadRange { after?: number; through?: number }

/** The unread divider starts at another person's message, never our own send. */
export function firstUnreadMessageId(messages: readonly Pick<ChannelMessage, "id" | "seq" | "userId">[], { after, through = 0 }: UnreadRange, selfUserId?: string | null, hasEarlier = false): string | undefined {
  if (after === undefined || hasEarlier && (messages[0]?.seq ?? 0) > after + 1) return undefined;
  return messages.find(message => message.seq > after && message.seq <= through && message.userId !== selfUserId)?.id;
}

export function messageUsers<T extends Pick<ChannelUser, "id" | "name">>(summaries: readonly T[], profiles?: ReadonlyMap<string, T>) {
  const users = new Map(profiles);
  for (const summary of summaries) users.set(summary.id, summary);
  return users;
}

export function messageAuthorName(message: Pick<ChannelMessage, "userId" | "archivedAuthorName">, users: ReadonlyMap<string, Pick<ChannelUser, "name">>): string {
  return memberName(message.userId, message.archivedAuthorName ?? users.get(message.userId)?.name);
}

export function userProfile(state: ChannelSnapshot | null, profiles: ReadonlyMap<string, ChannelUser>, id: string): ChannelUser | undefined {
  return displayProfile(state?.users.find(user => user.id === id), profiles.get(id));
}

/** Snapshot names are current; avatars display only at their matching profile version. */
export function displayProfile(summary: ChannelUserSummary | undefined, profile: ChannelUser | undefined): ChannelUser | undefined {
  return summary ? { ...summary, avatar: profileAvatar(summary, profile) } : profile;
}

export function profileAvatar(summary: Pick<ChannelUser, "version">, profile: ChannelUser | undefined) {
  return profile && profile.version === summary.version ? profile.avatar : null;
}

type TitledScreen = { source: ScreenSource; title: string | null };
const givenTitle = (screen: TitledScreen) => screen.title ?? screen.source.name;

/** Live metadata owns names. A share without one is named after its person, in the viewer's language. */
export function screenTitle(screen: TitledScreen, person: string, t: Copy["t"]): string {
  return titleText(titleOf(screen), person, t);
}

/** `ofPerson`: the title is made from the person's name, so nothing beside it names them again. */
export type ShareDisplayTitle = { text: string; base: string; suffix?: string; ofPerson?: boolean };

export function shareTitleKey(kind: "screen" | "watch", id: string): string {
  return `${kind}:${id}`;
}

export function compareShareKeys(a: string, b: string): number {
  const left = a.slice(a.indexOf(":") + 1), right = b.slice(b.indexOf(":") + 1);
  if (left !== right) return left < right ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** What the place of a share that is gone says: its room is awaited, then the share, or it has ended. */
export function goneShareText({ name, title, displayTitle, recovering, roomAway }: {
  name: string; title: string; displayTitle?: ShareDisplayTitle; recovering?: boolean; roomAway?: boolean;
}, t: Copy["t"]): string {
  return roomAway ? t("screen.waitingForRoom")
    : displayTitle?.ofPerson ? t(recovering ? "screen.waitingForTitle" : "screen.titleEnded", { title })
    : t(recovering ? "screen.waitingForShare" : "screen.namedShareEnded", { name, title });
}

type ShareMetadata = Extract<ChannelPublication, { kind: "screen" }> | WatchActivity;
type ListedScreen = NonNullable<ChannelView["recoveringShares"]>[number];
type ListedWatch = NonNullable<ChannelView["pendingOwnedWatches"]>[number];

/** Whether this page keeps the share of its own for a room that went away. Its id is already the one it returns under. */
export function keptForRoom(channel: Pick<ChannelView, "recoveringShares" | "pendingOwnedWatches">, id: string): boolean {
  return [...channel.recoveringShares ?? [], ...channel.pendingOwnedWatches ?? []].some(share => share.id === id);
}

/** Whether a share of this person's has this id because it returns by itself, not because they started it. */
export function returnsByItself(channel: Pick<ChannelView, "recoveringShares" | "pendingOwnedWatches" | "nativeShares">, id: string): boolean {
  return keptForRoom(channel, id) || !!channel.nativeShares?.some(share => share.id === id && share.returned);
}

type ShareList = { publications: readonly (ChannelPublication | ListedScreen)[]; watchActivities: readonly ListedWatch[]; users: ChannelSnapshot["users"] };
type TitleSource = Pick<ListedScreen, "source" | "title"> | Pick<ListedWatch, "playback" | "source">;
type Title = string | { label: "watch.video" | "screen.personCamera" | "screen.personPicture" };

function titleOf(source: TitleSource): Title {
  if (!("playback" in source)) return givenTitle(source) ?? { label: source.source.kind === "camera" ? "screen.personCamera" : "screen.personPicture" };
  if (!source.source.url) return { label: "watch.video" };
  const embed = sharedWatchEmbed(source.source);
  if (embed) return watchEmbedNames[embed.provider];
  const url = new URL(source.source.url);
  return url.host + url.pathname;
}

function titleText(title: Title, person: string, t: Copy["t"]): string {
  return typeof title === "string" ? title : title.label === "watch.video" ? t(title.label) : t(title.label, { name: person });
}

export function shareTitle(source: TitleSource, person: string, t: Copy["t"]): string {
  return titleText(titleOf(source), person, t);
}

/** Only this person's shares in this room can change the number, including after a language change. */
export interface ShareGroup {
  user?: ChannelUserSummary;
  distinguish: boolean;
  titles: { key: string; title: Title }[];
}

export function shareGroups(state: ShareList): Map<string, ShareGroup> {
  const sources = [...state.publications.filter(publication => publication.kind === "screen"), ...state.watchActivities];
  const owners = new Set(sources.map(source => source.userId));
  const sharers = new Map(state.users.filter(user => owners.has(user.id)).map(user => [user.id, user]));
  const duplicates = duplicateMemberNames([...sharers.values()]);
  const groups = new Map<string, ShareGroup>(), bySource = new Map<string, ShareGroup>();
  for (const source of sources) {
    const user = sharers.get(source.userId);
    const key = shareTitleKey("playback" in source ? "watch" : "screen", source.id);
    const owner = JSON.stringify([source.roomId, source.userId]);
    const group = groups.get(owner) ?? { user: user && { id: user.id, name: user.name, version: user.version }, distinguish: !!user && duplicates.has(user.name), titles: [] };
    group.titles.push({ key, title: titleOf(source) });
    groups.set(owner, group);
    bySource.set(key, group);
  }
  return bySource;
}

export function groupTitles(group: ShareGroup, t: Copy["t"], titles = new Map<string, ShareDisplayTitle>()) {
  const person = memberName(group.user?.id ?? "", group.user?.name, group.distinguish);
  const groups = new Map<string, { ofPerson: boolean; keys: string[] }>();
  for (const { key, title } of group.titles) {
    const text = titleText(title, person, t);
    const prior = groups.get(text);
    if (prior) prior.keys.push(key);
    else groups.set(text, { ofPerson: typeof title !== "string" && title.label !== "watch.video", keys: [key] });
  }
  for (const [title, { ofPerson, keys }] of groups) {
    keys.sort(compareShareKeys).forEach((key, index) => {
      const number = String(index + 1);
      titles.set(key, keys.length === 1 ? { text: title, base: title, ofPerson } : {
        text: t("screen.numberedTitle", { title, number }),
        base: title, ofPerson, suffix: t("screen.numberedTitle", { title: "", number }).trimStart(),
      });
    });
  }
  return titles;
}

export function shareTitles(state: ShareList | null, t: Copy["t"]): ReadonlyMap<string, ShareDisplayTitle> {
  const titles = new Map<string, ShareDisplayTitle>();
  if (state) for (const group of new Set(shareGroups(state).values())) groupTitles(group, t, titles);
  return titles;
}

/** Resolve the displayed peer, connection step and UDP status from the same selected input.
 * A connection to this device's App alone says nothing about the upstream connection. */
export function receiveStageRoute(state: ChannelSnapshot, publication: Pick<ChannelPublication, "roomId" | "id" | "sessionId" | "userId">,
  stage: ReceiveStage | undefined, attempts: readonly NativePreparation[] = []): {
    peer?: StagePeer; udpPreparation?: NativePreparation["state"]; step?: "connecting";
  } {
  for (const pair of state.pairs) {
    if (stage?.peerId && stage.peerId !== pair.peerId) continue;
    const flow = pair.incoming.find(input => input.selected && input.publicationId === publication.id
      && (!stage?.flowId || stage.flowId === input.id));
    if (!flow) continue;
    const binding = state.channel.rooms.find(room => room.id === publication.roomId)?.delivery?.bindingId;
    const attempt = flow.inputFlowId && (!flow.presentation || binding) ? attempts.find(input => input.direction === "receive"
      && input.roomId === publication.roomId && input.publicationId === publication.id
      && input.flowId === flow.inputFlowId && (!binding || input.bindingId === binding)) : undefined;
    const peerId = flow.presentation ? attempt?.peerId : pair.peerId;
    return {
      peer: stage?.peerId && peerId ? stagePeer(state, publication, peerId) : undefined,
      udpPreparation: attempt?.state,
      ...(flow.presentation && stage?.step === "connected" && attempt?.state !== "selected" && { step: "connecting" }),
    };
  }
  return {};
}

/** The step a watched screen is at, with what is known of its route and whether the room still has no place for it. */
export type ScreenStageStatus = ReceiveStage & { peer?: StagePeer; udpPreparation?: NativePreparation["state"]; waitingForCapacity?: boolean };

export function screenStageStatus(state: ChannelSnapshot, publication: ChannelPublication, sessionId: string | null,
  stage: ReceiveStage | undefined, attempts?: readonly NativePreparation[]): ScreenStageStatus | undefined {
  return stage && { ...stage, ...receiveStageRoute(state, publication, stage, attempts),
    // A retry can reuse a connected pair before its sender admits the copy.
    waitingForCapacity: stage.step !== "requesting" && stage.step !== "ready" && publication.audience.some(entry =>
      entry.sessionId === sessionId && entry.state === "preparing" && entry.waitingReason === "capacity") };
}

/** The route of a connection being made, or of one that waits for its first picture, while its peer is known. */
export function receiveRouteLabel(t: Copy["t"], step: ReceiveStage["step"], peer: StagePeer | undefined): string | undefined {
  if (!peer) return;
  if (step === "connecting") return peer === "site" ? t("screen.stage.connectingSite")
    : t(peer.sharer ? "screen.stage.connecting" : "screen.stage.connectingThrough", { name: peer.name });
  if (step === "connected") return t("screen.stage.connectedVia", { route: peer === "site" ? t("connection.siteForwarding")
    : t(peer.sharer ? "voice.details.receiveFrom" : "screen.stage.through", { name: peer.name }) });
}

export const udpPreparationCopy = {
  running: "connection.preparingUdp", prepared: "connection.udpPrepared",
  selected: "connection.udpSelected", unsuccessful: "connection.udpUnsuccessful",
} as const;

/** A selected path only confirms the peer on the receiving end of this connection. */
export function receivePreparationLabel(t: Copy["t"], peer?: StagePeer, state?: NativePreparation["state"]): string | undefined {
  if (!state) return;
  if (state !== "selected") return t(udpPreparationCopy[state]);
  const name = peer === "site" ? t("room.unopened.siteServer") : peer?.name;
  return name ? t("connection.udpSelectedPeer", { name }) : undefined;
}

export interface AudiencePerson {
  udpPreparation?: import("./app-link").NativePreparation["state"];
  /** Preparing only because the sender has no room for another copy. */
  waitingForCapacity?: true;
  unsupportedCodec?: string;
  userId: string;
  name: string;
  avatar?: string;
  state: ParticipantViewing | "notWatching";
}
export type ParticipantViewing = WatchViewing;
export interface ParticipantActivity {
  sharing: boolean;
  controlling?: boolean;
  viewing?: ParticipantViewing;
  /** Pictures that failed; a title that names its person comes without the name. */
  failedPictures?: { name?: string; title: string }[];
  sendingFiles: boolean;
  receivingFiles: boolean;
}
interface LocalWatchPresentation extends Partial<Pick<ChannelController,
  "receiveStage" | "screenPlaybackError" | "ownedScreens" | "localScreens" | "screenUnwatchPending">> {
  sessionId: string | null;
  watchPlayers: ReadonlyMap<string, Pick<WatchPlayer, "blocked" | "waitingForPicture" | "hasUsablePicture" | "error">>;
}
export const viewingAppearance = {
  joined: { icon: "eye", label: "watch.joined", rank: 0 },
  failed: { icon: "alert", label: "screen.pictureFailed", rank: 1 },
  preparing: { icon: "loader", label: "screen.waitingPicture", rank: 2 },
  active: { icon: "eye", label: "screen.pictureReceived", rank: 3 },
} as const satisfies Record<ParticipantViewing, { icon: GlyphName; label: CopyKey; rank: number }>;

export function participantViewingLabel(state: ParticipantViewing, t: Copy["t"]): string {
  return t(viewingAppearance[state].label);
}

function screenAudienceViewing(state: string): ParticipantViewing {
  return Object.hasOwn(viewingAppearance, state) ? state as ParticipantViewing : "joined";
}

export function playerViewing(player: Pick<WatchPlayer, "blocked" | "waitingForPicture" | "hasUsablePicture" | "error">): ParticipantViewing {
  if (player.error) return "failed";
  if (player.blocked) return "joined";
  if (player.waitingForPicture) return "preparing";
  return player.hasUsablePicture ? "active" : "joined";
}

function watchViewers(watch: WatchActivity, local?: LocalWatchPresentation) {
  return watch.viewers.map(viewer => {
    const player = viewer.sessionId === local?.sessionId ? local.watchPlayers.get(watch.id) : undefined;
    return player ? { ...viewer, state: playerViewing(player) } : viewer;
  });
}

/** The room keeps a route failure until the replacement's decode report
 *  arrives. Only this receiver sees its selected input before that round trip.
 *  Keep the wire snapshot intact for routing and for every other endpoint. */
function screenViewers(screen: ChannelPublication, subscriptions: readonly string[], local?: LocalWatchPresentation) {
  const { audience, id } = screen;
  if (!local?.sessionId || !local.receiveStage || screen.paused || screen.returning
    || local.ownedScreens?.has(id) || local.localScreens?.has(id) || !subscriptions.includes(id)) return audience;
  const viewer = audience.find(entry => entry.sessionId === local.sessionId);
  if (!viewer || viewer.waitingReason || (viewer.state !== "failed" && viewer.state !== "preparing")
    || local.screenUnwatchPending?.(id)) return audience;
  const picture = pictureState({ paused: screen.paused, deliveryFailed: viewer.state === "failed",
    playbackError: local.screenPlaybackError?.(id), stage: local.receiveStage(id) });
  const state = picture === "playing" ? "active" : picture === "redelivering" || picture === "interrupted" ? "preparing" : viewer.state;
  return state === viewer.state ? audience : audience.map(entry => entry === viewer ? { ...entry, state } : entry);
}

function takesViewingPriority(next: ParticipantViewing, current?: ParticipantViewing): boolean {
  return current === undefined || viewingAppearance[next].rank > viewingAppearance[current].rank;
}

/** The room reports delivery to this endpoint in its own audience entry: one person can watch from several endpoints. */
export function screenDeliveryStatus(publication: ChannelPublication, sessionId: string | null) {
  const failed = publication.audience.find(entry => entry.sessionId === sessionId && entry.state === "failed");
  if (failed?.waitingReason === "video_unavailable") {
    const locked = publication.videoSettings?.strictCodec;
    return locked && cannotReceiveVideoCodec(locked)
      ? { deliveryFailed: true, unsupportedCodec: VIDEO_CODEC_NAMES[locked] }
      : { deliveryFailed: true, videoUnavailable: true };
  }
  return { deliveryFailed: !!failed, unsupportedCodec: failed && unsupportedCodec(failed) };
}

export type PictureState = "paused" | "playbackFailed" | "noRoute" | "redelivering" | "waiting" | "interrupted" | "playing";

/** What a watched picture is doing, for its tile and the connection panel alike. After a failed delivery the room keeps
 *  looking for a route, and only while a new one is connecting is the picture on its way back. The result of a retry is
 *  the operation's own and stays beside this. */
export function pictureState({ paused, playbackError, deliveryFailed, videoUnavailable, unsupportedCodec, stage }: {
  paused: boolean; playbackError?: ScreenPlaybackError; deliveryFailed?: boolean; videoUnavailable?: boolean; unsupportedCodec?: string; stage?: ReceiveStage;
}): PictureState {
  if (paused) return "paused";
  // An explicit video failure keeps its lease. Its connected peer is not a new delivery attempt.
  if (playbackError !== undefined || videoUnavailable || unsupportedCodec) return "playbackFailed";
  // The writer can still report the failed route while the selected input proves its replacement.
  if (stage?.step === "ready") return stage.interrupted ? "interrupted" : "playing";
  if (deliveryFailed) return stage?.step === "connecting" || stage?.step === "connected" ? "redelivering" : "noRoute";
  return "waiting";
}

/** The navigation row describes this endpoint. A person's row can combine several endpoints. */
export function roomSessionViewing(screens: readonly ChannelPublication[], watches: readonly WatchActivity[],
  subscriptions: readonly string[], local: LocalWatchPresentation): ParticipantViewing | undefined {
  const { sessionId } = local;
  if (!sessionId) return;
  let result: ParticipantViewing | undefined;
  for (const screen of screens) {
    if (!subscriptions.includes(screen.id)) continue;
    const viewer = screenViewers(screen, subscriptions, local).find(entry => entry.sessionId === sessionId);
    if (!viewer) continue;
    const viewing = screenAudienceViewing(viewer.state);
    if (takesViewingPriority(viewing, result)) result = viewing;
  }
  for (const watch of watches) {
    if (watch.sessionId === sessionId) continue;
    const viewer = watchViewers(watch, local).find(value => value.sessionId === sessionId);
    if (!viewer) continue;
    const status = screenAudienceViewing(viewer.state);
    if (takesViewingPriority(status, result)) result = status;
  }
  return result;
}

type VoiceAppearance = { microphone: boolean; deafened: boolean; level?: number };
type RoomActivity = ParticipantActivity & { voice?: VoiceAppearance };
const idleActivity = (): RoomActivity => ({ sharing: false, sendingFiles: false, receivingFiles: false });

type AudienceEntry = { sessionId: string; state: string; helperSessionId?: string; waitingReason?: string };

// Only an explicit failure names an unsupported format. A timeout or an unknown reason says nothing about codecs.
function unsupportedCodec(entry: AudienceEntry) {
  if (entry.state !== "failed") return;
  switch (entry.waitingReason) {
    case "codec_unsupported_av1": return VIDEO_CODEC_NAMES.av1;
    case "codec_unsupported_hevc": return VIDEO_CODEC_NAMES.h265;
    case "codec_unsupported_h264": return VIDEO_CODEC_NAMES.h264;
    case "codec_unsupported_vp8": return VIDEO_CODEC_NAMES.vp8;
  }
}

/** Each person's best receiving endpoint describes this source only. */
function sourceViewers(endpoints: ReadonlyMap<string, string>, entries: readonly AudienceEntry[]) {
  const viewers = new Map<string, { receivingSessionId: string; viewing: ParticipantViewing; entry: AudienceEntry }>();
  for (const entry of entries) {
    const userId = endpoints.get(entry.sessionId);
    if (userId === undefined) continue;
    const viewing = screenAudienceViewing(entry.state);
    const current = viewers.get(userId);
    if (takesViewingPriority(viewing, current?.viewing)
      || current?.viewing === "failed" && unsupportedCodec(entry) && !unsupportedCodec(current.entry)) {
      viewers.set(userId, { receivingSessionId: entry.helperSessionId ?? entry.sessionId, viewing, entry });
    }
  }
  return viewers;
}

/** Count people from the room's own audience, even when a profile has not loaded yet. */
export function otherViewerCounts(endpoints: ReadonlyMap<string, string>, source: ChannelPublication) {
  const counts: Record<ParticipantViewing, number> = { active: 0, preparing: 0, failed: 0, joined: 0 };
  for (const [person, { viewing }] of sourceViewers(endpoints, source.audience)) {
    if (person !== source.userId) counts[viewing]++;
  }
  return counts;
}

function roomActivities(state: ChannelSnapshot, roomId: string, local?: LocalWatchPresentation) {
  const people = new Map<string, RoomActivity>();
  const endpoints = new Map(state.sessions.map(session => [session.id, session.userId]));
  let titles: ReturnType<typeof shareTitles> | undefined;
  function person(id: string) {
    let row = people.get(id);
    if (!row) {
      row = idleActivity();
      people.set(id, row);
    }
    return row;
  }
  function endpoint(id: string) {
    const user = endpoints.get(id);
    return user === undefined ? undefined : person(user);
  }
  function view(source: ShareMetadata, entries: readonly AudienceEntry[]) {
    for (const [userId, { viewing }] of sourceViewers(endpoints, entries)) {
      const row = person(userId);
      if (takesViewingPriority(viewing, row.viewing)) row.viewing = viewing;
      if (viewing === "failed") {
        titles ??= shareTitles(state, say);
        const key = shareTitleKey("playback" in source ? "watch" : "screen", source.id);
        const { text: title, ofPerson } = titles.get(key)!;
        const name = ofPerson ? undefined : memberName(source.userId, state.users.find(user => user.id === source.userId)?.name);
        (row.failedPictures ??= []).push({ name, title });
      }
    }
  }
  for (const publication of state.publications) {
    if (publication.roomId !== roomId || publication.kind !== "screen") continue;
    person(publication.userId).sharing = true;
    view(publication, screenViewers(publication, state.subscriptions, local));
    for (const viewer of publication.audience) {
      const row = viewer.controlling && endpoint(viewer.sessionId);
      if (row) row.controlling = true;
    }
  }
  for (const watch of state.watchActivities) {
    if (watch.roomId !== roomId) continue;
    person(watch.userId).sharing = true;
    view(watch, watchViewers(watch, local));
  }
  for (const file of state.channel.rooms.find(room => room.id === roomId)?.fileActivity ?? []) {
    if (!file.sending && !file.receiving) continue;
    const row = endpoint(file.sessionId);
    if (row) {
      row.sendingFiles ||= file.sending;
      row.receivingFiles ||= file.receiving;
    }
  }
  for (const voice of state.voice) {
    if (voice.roomId !== roomId) continue;
    const row = endpoint(voice.sessionId);
    if (row) row.voice = mergeVoice(row.voice, voice);
  }
  return people;
}

function sourceAudience(state: ChannelSnapshot, source: { roomId: string; userId: string },
  entries: readonly AudienceEntry[], profiles: ReadonlyMap<string, ChannelUser>,
  preparation?: ReadonlyMap<string, NonNullable<AudiencePerson["udpPreparation"]>>): AudiencePerson[] {
  const endpoints = new Map(state.sessions.map(session => [session.id, session.userId]));
  const viewers = sourceViewers(endpoints, entries);
  viewers.delete(source.userId);
  const people: AudiencePerson[] = [];
  // An established watch can outlive signaling presence.
  for (const [userId, { receivingSessionId, viewing, entry }] of viewers) {
    const user = userProfile(state, profiles, userId);
    const codec = unsupportedCodec(entry);
    const udpPreparation = codec ? undefined : preparation?.get(receivingSessionId);
    if (user) people.push({ userId, name: user.name, avatar: user.avatar ?? undefined, state: viewing,
      ...(udpPreparation && { udpPreparation }), ...(codec && { unsupportedCodec: codec }),
      ...(viewing === "preparing" && entry.waitingReason === "capacity" && { waitingForCapacity: true }) });
  }
  for (const { userId, name, avatar } of roomPeople(state, source.roomId, profiles)) {
    if (userId !== source.userId && !viewers.has(userId)) people.push({ userId, name, avatar, state: "notWatching" });
  }
  return people;
}

export function watchAudience(state: ChannelSnapshot, activity: WatchActivity, profiles: ReadonlyMap<string, ChannelUser> = new Map(), local?: LocalWatchPresentation) {
  return sourceAudience(state, activity, watchViewers(activity, local), profiles);
}

export function screenAudience(state: ChannelSnapshot, publication: ChannelPublication, profiles: ReadonlyMap<string, ChannelUser> = new Map(),
  preparation: readonly NativePreparation[] = [], local?: LocalWatchPresentation) {
  const attempts = new Map(preparation.filter(attempt => attempt.roomId === publication.roomId
    && attempt.publicationId === publication.id && attempt.direction === "send" )
     .map(attempt => [attempt.peerId, attempt.state]));
  return sourceAudience(state, publication, screenViewers(publication, state.subscriptions, local), profiles, attempts);
}

/** The voices this session receives in the rooms it talks in, including while it does not listen there. */
export function receivedVoicePublications(state: ChannelSnapshot | null, sessionId: string | null, streams: ReadonlyMap<string, MediaStream>) {
  return state?.publications.filter(value => value.kind === "voice" && value.sessionId !== sessionId &&
    state.voice.some(member => member.sessionId === sessionId && member.roomId === value.roomId) &&
    state.subscriptions.includes(value.id) && streams.has(value.id)) ?? [];
}

/** Remote voice streams played by this endpoint, independently of the browsed room. */
export function listeningVoicePublications(state: ChannelSnapshot | null, sessionId: string | null, streams: ReadonlyMap<string, MediaStream>) {
  return receivedVoicePublications(state, sessionId, streams).filter(value =>
    state!.voice.some(member => member.sessionId === sessionId && member.roomId === value.roomId && !member.deafened));
}

/** The people whose voice this session hears in a room: each of them gets the listening controls wherever they appear. */
export function listeningUserIds(state: ChannelSnapshot | null, sessionId: string | null, streams: ReadonlyMap<string, MediaStream>, roomId: string) {
  return new Set(listeningVoicePublications(state, sessionId, streams).filter(publication => publication.roomId === roomId).map(publication => publication.userId));
}

function mergeVoice(previous: VoiceAppearance | undefined, voice: ChannelSnapshot["voice"][number], level?: number): VoiceAppearance {
  const appearance = previous ?? { microphone: false, deafened: true };
  appearance.microphone ||= !voice.muted;
  appearance.deafened &&= voice.deafened;
  if (!voice.muted && level !== undefined) appearance.level = Math.max(appearance.level ?? level, level);
  return appearance;
}

export function roomVoicePeople(state: ChannelSnapshot, roomId: string, levels: ReadonlyMap<string, number>) {
  const endpoints = new Map(state.sessions.map(session => [session.id, session.userId]));
  const people = new Map<string, VoiceAppearance>();
  for (const voice of state.voice) {
    if (voice.roomId !== roomId) continue;
    const user = endpoints.get(voice.sessionId);
    if (user !== undefined) people.set(user, mergeVoice(people.get(user), voice, levels.get(voice.sessionId)));
  }
  return people;
}

/** A person is online while any of their sessions is online. */
export function onlineUserIds(state: ChannelSnapshot | null) {
  return new Set(state?.sessions.filter(session => session.online).map(session => session.userId));
}

/** A site manager may hide a member with no session from the people list until they return. The site's owner and
 *  the viewer stay listed. */
export function canHideFromPeople(state: ChannelSnapshot | null, viewerId: string | undefined,
  user: Pick<ChannelUser, "id" | "unlisted">): boolean {
  return !!state && can(state.channel, "manage_site") && !user.unlisted && user.id !== state.channel.ownerId
    && user.id !== viewerId && !state.sessions.some(session => session.userId === user.id);
}

/** The room list shows participants across rooms. Media can outlive the writer's presence list. */
export function roomProfileIds(state: ChannelSnapshot, selfSession: string) {
  const participants = new Set([selfSession]);
  const users: string[] = [];
  for (const room of state.channel.rooms) {
    if (!can(room, "read")) continue;
    for (const id of room.participantSessionIds) participants.add(id);
    if (!room.available) users.push(...roomActivities(state, room.id).keys());
  }
  for (const session of state.sessions) if (participants.has(session.id)) users.push(session.userId);
  return users;
}

/** The people the room lists. A page that leaves says so and is gone at once, so a session that is only offline has lost
 *  its connection: the person keeps their place, shown as offline, until they return or the channel gives them up. */
export function roomPresentUserIds(state: ChannelSnapshot, roomId: string) {
  const sessions = new Set(state.channel.rooms.find(room => room.id === roomId)?.participantSessionIds);
  return new Set(state.sessions.filter(session => sessions.has(session.id)).map(session => session.userId));
}

/** People as every list of them stands: those in the room, the others online, then the rest. */
export function presenceGroups<User extends Pick<ChannelUser, "id">>(state: ChannelSnapshot | null, roomId: string, users: readonly User[]) {
  const inRoom = state ? roomPresentUserIds(state, roomId) : new Set<string>(), online = onlineUserIds(state);
  const groups: [User[], User[], User[]] = [[], [], []];
  for (const user of users) groups[inRoom.has(user.id) ? 0 : online.has(user.id) ? 1 : 2].push(user);
  return groups;
}

export function roomPeople(state: ChannelSnapshot, roomId: string, profiles: ReadonlyMap<string, ChannelUser> = new Map(), local?: LocalWatchPresentation) {
  const room = state.channel.rooms.find(value => value.id === roomId);
  if (!room) return [];
  const activity = roomActivities(state, roomId, local);
  const users = roomPresentUserIds(state, roomId);
  const online = onlineUserIds(state);
  return state.users.filter(user => users.has(user.id)).map(user => ({
    userId: user.id, name: user.name, avatar: profileAvatar(user, profiles.get(user.id)) ?? undefined, owner: user.id === room.creatorId,
    channelOwner: user.id === state.channel.ownerId,
    online: online.has(user.id),
    ...(activity.get(user.id) ?? idleActivity()),
  }));
}
