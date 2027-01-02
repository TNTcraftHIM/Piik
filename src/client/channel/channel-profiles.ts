import { PROFILE_PAGE_SIZE } from "../../shared/core-limits";
import { messageUsers, roomProfileIds } from "./presentation";
import type { ChannelRequest, ChannelSnapshot, ChannelUser, ChannelUserSummary, ProfilePage } from "./protocol";
import type { ChannelView } from "./types";

/** A reply with pictures holds back what the channel says after it, so one read keeps within about this long. */
const PICTURE_READ_MS = 1_000;
const FIRST_PICTURES = 1;
const MAX_PICTURES = 8;

/** What profiles use from the session, which keeps the connection, the request correlator, the room histories and the view. */
export interface ChannelProfilesPort {
  view(): ChannelView;
  request: ChannelRequest;
  /** The connection now carrying the session: a read answered on an earlier one records no misses. */
  socket(): WebSocket | null;
  /** Pending screen negotiation takes priority over a new picture reply on the same socket. */
  beforePictures(current: () => boolean): Promise<void> | undefined;
  /** The authors in the rooms' loaded histories. */
  historyIds(): string[];
  patch(patch: Pick<ChannelView, "profiles" | "self">): void;
}

/**
 * The people this page has read. It owns the cache kept for one identity across sessions, the reads in
 * flight and the ids the domain did not return. Names come first, many at a time. Pictures follow one short read after
 * another, the latest wanted first. Each Welcome restarts the reads, a Welcome for another
 * identity also drops the cache, and the session's close retires all of it.
 */
export class ChannelProfiles {
  private profileCache = new Map<string, ChannelUser>();
  private readonly summaries = new WeakMap<ChannelSnapshot["users"], Map<string, ChannelUserSummary>>();
  private profileLoads = new Map<string, Promise<void>>();
  private missingProfiles = new Set<string>();
  /** Authors who are away, shown over a Welcome as they were last known until they are read again. */
  private recalled = new Set<string>();
  private revocations = 0;
  /** Latest demand first. Any open view or a room participant can keep a request alive. */
  private wanted = new Map<string, Set<AbortSignal> | "room">();
  private readingPictures = false;
  private pictures = FIRST_PICTURES;
  private roomProfileRead?: { refresh: boolean };

  constructor(private readonly session: ChannelProfilesPort) {}

  // Each state replaces its summaries. A reply may arrive against a newer list than its request.
  private profileVersion(id: string): string | undefined {
    const users = this.session.view().state?.users;
    if (!users) return;
    let index = this.summaries.get(users);
    if (!index) {
      index = messageUsers(users);
      this.summaries.set(users, index);
    }
    return index.get(id)?.version;
  }

  private mergeProfiles(users: readonly ChannelUser[], omitted: readonly string[] = []): void {
    if (!users.length) return;
    const profiles = new Map(this.session.view().profiles);
    for (let user of users) {
      const version = this.profileVersion(user.id);
      if (version === undefined || version === user.version) {
        if (omitted.includes(user.id)) {
          const known = profiles.get(user.id) ?? this.profileCache.get(user.id);
          // A name without its picture says nothing about the picture this page already has.
          user = known?.version === user.version && !known.avatarUnread ? { ...user, avatar: known.avatar }
            : { ...user, avatarUnread: known?.version === user.version ? known.avatarUnread : "waiting" };
        }
        profiles.set(user.id, user);
        // A new connection can try again even if the same people stay in view.
        this.profileCache.set(user.id, user.avatarUnread === "failed" ? { ...user, avatarUnread: "waiting" } : user);
        this.recalled.delete(user.id);
      }
    }
    const selfId = this.session.view().state?.sessions.find(session => session.id === this.session.view().sessionId)?.userId ?? this.session.view().self?.id;
    this.session.patch({ profiles, self: profiles.get(selfId ?? "") ?? this.session.view().self });
  }
  private profileKey(id: string): string {
    return `${id}:${this.profileVersion(id) ?? "offline"}`;
  }
  private profileFresh(id: string): boolean {
    const user = this.session.view().profiles.get(id), version = this.profileVersion(id);
    return !!user && (version === undefined ? !this.recalled.has(id) : user.version === version);
  }
  private visibleIds(state = this.session.view().state, self = this.session.view().self?.id) {
    const visible = new Set(state?.users.map(summary => summary.id));
    if (self) visible.add(self);
    for (const id of this.session.historyIds()) visible.add(id);
    return visible;
  }
  private async readProfiles(query: { ids?: string[]; after?: string; query?: string }, signal?: AbortSignal,
    pictures?: ReadonlyMap<string, string>): Promise<ProfilePage> {
    const started = this.revocations, loads = this.profileLoads;
    const page = await this.session.request({ type: "profiles", ...query, ...(!pictures && { omitAvatars: true }) }, { signal });
    if (loads !== this.profileLoads) return { profiles: [], total: 0, nextCursor: null };
    // A profile request belongs to the channel and survives loss of a room.
    // Keep only current summaries, self and authors still referenced by history.
    const visible = started === this.revocations ? undefined : this.visibleIds();
    // An offline author may have a newer directory entry without a summary to compare against.
    const profiles = page.profiles.filter(user => (!visible || visible.has(user.id))
      && (!pictures || pictures.get(user.id) === this.waitingVersion(user.id)));
    this.mergeProfiles(profiles, page.omittedAvatars);
    return { profiles, total: page.total, nextCursor: page.nextCursor };
  }
  query = (query: { after?: string; query?: string }, signal?: AbortSignal): Promise<ProfilePage> => this.readProfiles(query, signal);

  /** Fold arrivals during a profile read into the next page, using the latest room membership. */
  refreshRoom(): void {
    const { state, sessionId } = this.session.view();
    if (!state || !sessionId) return;
    if (this.roomProfileRead) {
      this.roomProfileRead.refresh = true;
      return;
    }
    // Background histories need names for replies and mentions. Each open conversation
    // asks for the pictures it shows. Room participants are also shown outside chat.
    const participants = roomProfileIds(state, sessionId)
      .filter(id => !this.profileFresh(id) || this.waitingVersion(id) !== undefined);
    const ids = [...participants, ...this.session.historyIds().filter(id => !this.profileFresh(id))];
    if (!ids.length) return;
    const read = this.roomProfileRead = { refresh: false };
    void this.names(ids).then(() => {
      if (read === this.roomProfileRead) this.readPictures(participants);
    }).catch(() => {}).finally(() => {
      if (this.roomProfileRead !== read) return;
      this.roomProfileRead = undefined;
      if (read.refresh) this.refreshRoom();
    });
  }

  /** Resolves once the names are known. The pictures follow by themselves, those not yet asked for only until `inView` ends. */
  load = async (requested: readonly string[], inView?: AbortSignal): Promise<ChannelUser[]> => {
    // Only a view asking again can reopen a failed read. Keep background refreshes quiet.
    if (inView && !inView.aborted) {
      const { profiles, self } = this.session.view();
      let retry: Map<string, ChannelUser> | undefined;
      for (const id of requested) {
        const user = profiles.get(id);
        if (user?.avatarUnread === "failed") (retry ??= new Map(profiles)).set(id, { ...user, avatarUnread: "waiting" });
      }
      if (retry) this.session.patch({ profiles: retry, self });
    }
    const loads = this.profileLoads, users = await this.names(requested);
    if (loads === this.profileLoads && !inView?.aborted) this.readPictures(requested, inView);
    return users;
  };

  private waitingVersion(id: string): string | undefined {
    const user = this.session.view().profiles.get(id);
    return user?.avatarUnread === "waiting" ? user.version : undefined;
  }

  private readPictures(requested: readonly string[], inView?: AbortSignal): void {
    const next = new Map<string, Set<AbortSignal> | "room">();
    for (const id of requested) {
      if (this.waitingVersion(id) === undefined) continue;
      const views = this.wanted.get(id);
      if (!inView || views === "room") next.set(id, "room");
      else {
        const active = views ?? new Set<AbortSignal>();
        for (const view of active) if (view.aborted) active.delete(view);
        next.set(id, active.add(inView));
      }
    }
    if (!next.size) return;
    for (const [id, views] of this.wanted) if (!next.has(id)) next.set(id, views);
    this.wanted = next;
    if (!this.readingPictures) void this.drainPictures();
  }

  private async drainPictures(): Promise<void> {
    const loads = this.profileLoads;
    const current = () => loads === this.profileLoads;
    this.readingPictures = true;
    try {
      while (current()) {
        const versions = new Map<string, string>();
        for (const [id, views] of this.wanted) {
          const version = this.waitingVersion(id);
          if (version === undefined || (views !== "room" && [...views].every(view => view.aborted))) this.wanted.delete(id);
          else versions.set(id, version);
          if (versions.size === this.pictures) break;
        }
        if (!versions.size) return;
        // The set of visible people, their versions and the connection can all change during negotiation.
        const wait = this.session.beforePictures(current);
        if (wait) { await wait; continue; }
        const batch = [...versions.keys()];
        const asked = performance.now();
        try { await this.readProfiles({ ids: batch }, undefined, versions); }
        catch { /* Settled below: nothing asks again by itself. */ }
        if (loads !== this.profileLoads) return;
        const took = performance.now() - asked;
        if (took > PICTURE_READ_MS) this.pictures = Math.max(1, Math.floor(batch.length * PICTURE_READ_MS / took));
        else if (took < PICTURE_READ_MS / 2 && batch.length === this.pictures) this.pictures = Math.min(MAX_PICTURES, this.pictures * 2);
        const unread = batch.filter(id => versions.get(id) === this.waitingVersion(id));
        if (unread.length) {
          const profiles = new Map(this.session.view().profiles);
          for (const id of unread) profiles.set(id, { ...profiles.get(id)!, avatarUnread: "failed" });
          this.session.patch({ profiles, self: this.session.view().self });
        }
      }
    } finally {
      if (loads === this.profileLoads) this.readingPictures = false;
    }
  }

  /** The names alone, for what shows no picture. */
  names = async (requested: readonly string[]): Promise<ChannelUser[]> => {
    let ids = [...new Set(requested)];
    const loads = this.profileLoads;
    let started = this.revocations;
    for (let offset = 0; offset < ids.length; offset += PROFILE_PAGE_SIZE) {
      if (loads !== this.profileLoads) return [];
      if (started !== this.revocations) {
        const visible = this.visibleIds();
        ids = ids.filter((id, index) => index < offset || visible.has(id));
        started = this.revocations;
      }
      const page = ids.slice(offset, offset + PROFILE_PAGE_SIZE);
      const waiting = new Set(page.flatMap(id => this.profileLoads.get(this.profileKey(id)) ?? []));
      const batch = page.filter(id => !this.profileFresh(id) && !this.missingProfiles.has(this.profileKey(id)) && !this.profileLoads.has(this.profileKey(id)));
      if (!batch.length) { await Promise.all(waiting); continue; }
      const keys = batch.map(id => this.profileKey(id));
      const socket = this.session.socket();
      const pending = this.readProfiles({ ids: batch }).then(page => {
        if (loads !== this.profileLoads || this.session.socket() !== socket || started !== this.revocations) return;
        const missing = batch.filter((id, index) => this.profileKey(id) === keys[index] && !page.profiles.some(profile => profile.id === id));
        for (const id of missing) this.missingProfiles.add(this.profileKey(id));
        this.forget(missing.filter(id => this.recalled.has(id)));
      }).finally(() => { for (const key of keys) if (this.profileLoads.get(key) === pending) this.profileLoads.delete(key); });
      for (const key of keys) this.profileLoads.set(key, pending);
      await Promise.all([...waiting, pending]);
    }
    if (loads !== this.profileLoads) return [];
    return ids.flatMap(id => this.profileFresh(id) ? [this.session.view().profiles.get(id)!] : []);
  };

  /** The domain no longer knows these people. */
  private forget(ids: readonly string[]): void {
    if (!ids.length) return;
    const profiles = new Map(this.session.view().profiles);
    for (const id of ids) { profiles.delete(id); this.profileCache.delete(id); this.recalled.delete(id); }
    this.session.patch({ profiles, self: this.session.view().self });
  }

  /** Restarts the reads for a Welcome and returns the profiles it restores: its own, and the cached ones still current. */
  welcome(selfProfile: ChannelUser, users: ChannelSnapshot["users"], sameIdentity: boolean): Map<string, ChannelUser> {
    this.cancelRead();
    this.missingProfiles.clear(); this.recalled.clear();
    if (!sameIdentity) this.profileCache.clear();
    this.profileCache.set(selfProfile.id, selfProfile);
    const restoredProfiles = new Map<string, ChannelUser>([[selfProfile.id, selfProfile]]);
    if (sameIdentity) {
      for (const summary of users) {
        if (summary.id === selfProfile.id) continue;
        const cached = this.profileCache.get(summary.id);
        if (!cached) continue;
        if (cached.version === summary.version) restoredProfiles.set(summary.id, cached);
        else this.profileCache.delete(summary.id);
      }
    }
    return restoredProfiles;
  }

  /**
   * Follows a snapshot's versions, and after a lost room keeps only the people still visible. Returns the
   * view's profiles when they change.
   */
  update(state: ChannelSnapshot, revoked: boolean | undefined, userId: string | undefined): Map<string, ChannelUser> | undefined {
    let updatedProfiles: Map<string, ChannelUser> | undefined;
    const editProfiles = () => updatedProfiles ??= new Map(this.session.view().profiles);
    for (const summary of state.users) {
      this.recalled.delete(summary.id);
      const cached = this.session.view().profiles.get(summary.id);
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
    // A Welcome names only the people who are here now.
    for (const id of this.session.historyIds()) {
      const known = this.profileCache.get(id);
      if (!known || (updatedProfiles ?? this.session.view().profiles).has(id)) continue;
      editProfiles().set(id, known);
      this.recalled.add(id);
    }
    if (revoked) {
      this.revocations++;
      const visible = this.visibleIds(state, userId);
      for (const id of [...(updatedProfiles ?? this.session.view().profiles).keys()]) {
        if (!visible.has(id)) editProfiles().delete(id);
      }
      for (const id of [...this.profileCache.keys()]) {
        if (!visible.has(id)) this.profileCache.delete(id);
      }
    }
    return updatedProfiles;
  }

  /** Retire the old connection before its rejected requests can mark the next one's pictures as failed. */
  cancelRead(): void {
    this.roomProfileRead = undefined;
    this.profileLoads = new Map();
    this.wanted.clear();
    this.readingPictures = false;
    this.pictures = FIRST_PICTURES;
  }

  close(): void {
    this.cancelRead();
    this.profileCache.clear();
    this.missingProfiles.clear(); this.recalled.clear();
  }
}
