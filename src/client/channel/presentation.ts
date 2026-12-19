import { memberName } from "./member-name";
import { say, type Copy, type CopyKey } from "../ui/copy";
import type { GlyphName } from "../ui/icons";
import type { ChannelMessage, ChannelPublication, ChannelRoom, ChannelSnapshot, ChannelUser, ChannelUserSummary, ScreenSource, WatchActivity, WatchViewing } from "./protocol";
import type { WatchPlayer } from "./watch-playback";
import { can } from "./protocol";
import { roomCreationPolicyFor } from "./room-creation";
import type { ChannelView } from "./types";

/** How a channel connection that is not up reads: the tone, words and picture each surface states it with. */
export function connectionPresentation(connection: "connecting" | "reconnecting" | "closed") {
  return connection === "closed" ? { tone: "bad", label: "channel.previewPage.disconnected", comic: "signal-failed" } as const
    : connection === "reconnecting" ? { tone: "warn", label: "channel.previewPage.reconnecting", comic: "signal-recovering" } as const
    : { tone: "busy", label: "channel.siteEntry.connecting", comic: "signal-connecting" } as const;
}

/** What a person reads about an offline room, and where this page could host it again. Each line names what its
 *  reader can do: the creator of a lightweight room reopens it, here from a saved copy or on the device that hosted
 *  it; the operator of a hosted channel checks what hosts it; everyone else waits for it. Why the room went offline
 *  changes none of these and stays in the room's state for diagnostics. */
export function offlineRoomStatus({ state, self }: Pick<ChannelView, "state" | "self">,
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
  return { message: site?.hostingMode === "hosted" && can(site, "manage_site") ? "room.offline.operator" : "room.offline.wait" };
}

/** The payloads this room can deliver only through the site's service. */
export function requiredForwarding(room: ChannelRoom | undefined, lang: string, t: Copy["t"]): string {
  const relay = room?.serviceRelay;
  if (!relay) return "";
  const required = (["screen", "voice", "files"] as const)
    .filter(kind => relay.required.includes(kind)).map(kind => t(`room.transit.${kind}`));
  return required.length ? new Intl.ListFormat(lang).format(required) : "";
}

export type StagePeer = "site" | { name: string; sharer: boolean };

export function stagePeer(state: ChannelSnapshot, publication: Pick<ChannelPublication, "roomId" | "sessionId" | "userId">, peerId: string): StagePeer | undefined {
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

/** A room's name as the channel last confirmed it: its row's, or while a fresh session recovers the room, the one its row
    had. A room known only by its id says so instead of showing a bare id. */
export function roomName(id: string, state: Pick<ChannelSnapshot, "channel"> | null | undefined, recovering?: ReadonlyMap<string, string>): string {
  return state?.channel.rooms.find(room => room.id === id)?.name ?? recovering?.get(id) ?? say("channel.siteSettings.roomId", { id });
}

/** A visit's unread divider starts at another person's message, never our own send. */
export function firstUnreadMessageId(messages: readonly Pick<ChannelMessage, "id" | "seq" | "userId">[], after: number | undefined, selfUserId?: string | null, hasEarlier = false): string | undefined {
  if (after !== undefined && hasEarlier && (messages[0]?.seq ?? 0) > after + 1) return undefined;
  return after === undefined ? undefined : messages.find(message => message.seq > after && message.userId !== selfUserId)?.id;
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

/** Live metadata owns names; generic source labels belong to the viewer's locale. */
export function screenTitle(screen: { source: ScreenSource; title: string | null }, t: Copy["t"]): string {
  return screen.title ?? screen.source.name ?? (screen.source.kind === "camera"
    ? t("host.device.camera")
    : t("channel.screen.shared"));
}

type ShareMetadata = Extract<ChannelPublication, { kind: "screen" }> | WatchActivity;
export type ShareDisplayTitle = { text: string; base: string; suffix?: string };

export function shareTitleKey(kind: "screen" | "watch", id: string): string {
  return `${kind}:${id}`;
}

export function compareShareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function shareTitle(source: Pick<WatchActivity, "playback" | "source"> | Exclude<ShareMetadata, WatchActivity>, t: Copy["t"]): string {
  if (!("playback" in source)) return screenTitle(source, t);
  if (!source.source.url) return t("watch.video");
  const url = new URL(source.source.url);
  return url.host + url.pathname;
}

/** Only equal titles from the same person in the same room get a number. */
export function shareTitles(state: Pick<ChannelSnapshot, "publications" | "watchActivities"> | null, t: Copy["t"]): ReadonlyMap<string, ShareDisplayTitle> {
  const groups = new Map<string, { title: string; keys: string[] }>();
  for (const source of [...state?.publications.filter(publication => publication.kind === "screen") ?? [], ...state?.watchActivities ?? []]) {
    const title = shareTitle(source, t);
    const groupKey = JSON.stringify([source.roomId, source.userId, title]);
    const key = shareTitleKey("playback" in source ? "watch" : "screen", source.id);
    const group = groups.get(groupKey);
    if (group) group.keys.push(key);
    else groups.set(groupKey, { title, keys: [key] });
  }
  const titles = new Map<string, ShareDisplayTitle>();
  for (const { title, keys } of groups.values()) {
    keys.sort(compareShareKeys).forEach((key, index) => {
      const number = String(index + 1);
      titles.set(key, keys.length === 1 ? { text: title, base: title } : {
        text: t("screen.numberedTitle", { title, number }),
        base: title, suffix: t("screen.numberedTitle", { title: "", number }).trimStart(),
      });
    });
  }
  return titles;
}

export function receivingUdpPreparation(state: ChannelSnapshot, publication: Pick<ChannelPublication, "roomId" | "id">,
  attempts: readonly import("./app-link").NativePreparation[] = []) {
  if (!attempts.length) return;
  for (const pair of state.pairs) {
    const flow = pair.incoming.find(flow => flow.selected && flow.publicationId === publication.id);
    if (!flow?.inputFlowId) continue;
    const attempt = attempts.find(attempt => attempt.direction === "receive" && attempt.roomId === publication.roomId
      && attempt.publicationId === publication.id && attempt.flowId === flow.inputFlowId);
    if (attempt) return attempt.state;
  }
}

export const udpPreparationCopy = {
  running: "connection.preparingUdp", prepared: "connection.udpPrepared",
  selected: "connection.udpSelected", unsuccessful: "connection.udpUnsuccessful",
} as const;

export interface AudiencePerson {
  udpPreparation?: import("./app-link").NativePreparation["state"];
  /** Preparing only because the sender has no room for another copy. */
  waitingForCapacity?: true;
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
  failedPictures?: { name: string; title: string }[];
  sendingFiles: boolean;
  receivingFiles: boolean;
}
interface LocalWatchPresentation {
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

function takesViewingPriority(next: ParticipantViewing, current?: ParticipantViewing): boolean {
  return current === undefined || viewingAppearance[next].rank > viewingAppearance[current].rank;
}

/** The room reports delivery to this endpoint in its own audience entry: one person can watch from several endpoints. */
export function screenDeliveryFailed(publication: ChannelPublication, sessionId: string | null): boolean {
  return publication.audience.some(entry => entry.sessionId === sessionId && entry.state === "failed");
}

/** The navigation row describes this endpoint. A person's row can combine several endpoints. */
export function roomSessionViewing(screens: readonly ChannelPublication[], watches: readonly WatchActivity[],
  subscriptions: readonly string[], local: LocalWatchPresentation): ParticipantViewing | undefined {
  const { sessionId } = local;
  if (!sessionId) return;
  let result: ParticipantViewing | undefined;
  for (const screen of screens) {
    if (!subscriptions.includes(screen.id)) continue;
    const viewer = screen.audience.find(entry => entry.sessionId === sessionId);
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

/** Each person's best receiving endpoint describes this source only. */
function sourceViewers(endpoints: ReadonlyMap<string, string>, entries: readonly AudienceEntry[]) {
  const viewers = new Map<string, { receivingSessionId: string; viewing: ParticipantViewing; waitingForCapacity: boolean }>();
  for (const entry of entries) {
    const userId = endpoints.get(entry.sessionId);
    if (userId === undefined) continue;
    const viewing = screenAudienceViewing(entry.state);
    if (takesViewingPriority(viewing, viewers.get(userId)?.viewing)) viewers.set(userId, { receivingSessionId: entry.helperSessionId ?? entry.sessionId, viewing,
      waitingForCapacity: viewing === "preparing" && entry.waitingReason === "capacity" });
  }
  return viewers;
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
        const title = titles.get(key)!.text;
        const name = memberName(source.userId, state.users.find(user => user.id === source.userId)?.name);
        (row.failedPictures ??= []).push({ name, title });
      }
    }
  }
  for (const publication of state.publications) {
    if (publication.roomId !== roomId || publication.kind !== "screen") continue;
    person(publication.userId).sharing = true;
    view(publication, publication.audience);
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
  for (const [userId, { receivingSessionId, viewing, waitingForCapacity }] of viewers) {
    const user = userProfile(state, profiles, userId);
    const udpPreparation = preparation?.get(receivingSessionId);
    if (user) people.push({ userId, name: user.name, avatar: user.avatar ?? undefined, state: viewing,
      ...(udpPreparation && { udpPreparation }), ...(waitingForCapacity && { waitingForCapacity }) });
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
  preparation: readonly import("./app-link").NativePreparation[] = []) {
  const attempts = new Map(preparation.filter(attempt => attempt.roomId === publication.roomId
    && attempt.publicationId === publication.id && attempt.direction === "send" )
     .map(attempt => [attempt.peerId, attempt.state]));
  return sourceAudience(state, publication, publication.audience, profiles, attempts);
}

/** Remote voice streams played by this endpoint, independently of the browsed room. */
export function listeningVoicePublications(state: ChannelSnapshot | null, sessionId: string | null, streams: ReadonlyMap<string, MediaStream>) {
  return state?.publications.filter(value => value.kind === "voice" && value.sessionId !== sessionId &&
    state.voice.some(member => member.sessionId === sessionId && member.roomId === value.roomId && !member.deafened) &&
    state.subscriptions.includes(value.id) && streams.has(value.id)) ?? [];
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

/** Room membership persists through signaling recovery when media participation does. */
export function roomPresentUserIds(state: ChannelSnapshot, roomId: string, activity = roomActivities(state, roomId)) {
  const sessions = new Set(state.channel.rooms.find(room => room.id === roomId)?.participantSessionIds);
  return new Set(state.sessions.filter(session => {
    if (!sessions.has(session.id)) return false;
    const person = activity.get(session.userId);
    return session.online || !!(person?.voice || person?.sharing || person?.viewing);
  }).map(session => session.userId));
}

export function roomPeople(state: ChannelSnapshot, roomId: string, profiles: ReadonlyMap<string, ChannelUser> = new Map(), local?: LocalWatchPresentation) {
  const room = state.channel.rooms.find(value => value.id === roomId);
  if (!room) return [];
  const activity = roomActivities(state, roomId, local);
  const users = roomPresentUserIds(state, roomId, activity);
  const online = onlineUserIds(state);
  return state.users.filter(user => users.has(user.id)).map(user => ({
    userId: user.id, name: user.name, avatar: profileAvatar(user, profiles.get(user.id)) ?? undefined, owner: user.id === room.creatorId,
    channelOwner: user.id === state.channel.ownerId,
    online: online.has(user.id),
    ...(activity.get(user.id) ?? idleActivity()),
  }));
}
