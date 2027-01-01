import { PROFILE_PAGE_SIZE } from "../../shared/core-limits";
import { messageUsers, roomProfileIds } from "./presentation";
import type { ChannelRequest, ChannelSnapshot, ChannelUser, ChannelUserSummary, ProfilePage } from "./protocol";
import type { ChannelView } from "./types";

/** What profiles use from the session, which keeps the connection, the request correlator, the room histories and the view. */
export interface ChannelProfilesPort {
  view(): ChannelView;
  request: ChannelRequest;
  /** The connection now carrying the session: a read answered on an earlier one records no misses. */
  socket(): WebSocket | null;
  /** The authors in the rooms' loaded histories. */
  historyIds(): string[];
  patch(patch: Pick<ChannelView, "profiles" | "self">): void;
}

/**
 * The people this page has read. It owns the cache kept for one identity across sessions, the reads in
 * flight and the ids the domain did not return. Each Welcome restarts the reads, a Welcome for another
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

  private mergeProfiles(users: readonly ChannelUser[]): void {
    if (!users.length) return;
    const profiles = new Map(this.session.view().profiles);
    for (const user of users) {
      const version = this.profileVersion(user.id);
      if (version === undefined || version === user.version) {
        profiles.set(user.id, user);
        this.profileCache.set(user.id, user);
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
  private async readProfiles(query: { ids?: string[]; after?: string; query?: string }, signal?: AbortSignal): Promise<ProfilePage> {
    const started = this.revocations, loads = this.profileLoads;
    const page = await this.session.request({ type: "profiles", ...query }, { signal });
    if (loads !== this.profileLoads) return { profiles: [], total: 0, nextCursor: null };
    // A profile request belongs to the channel and survives loss of a room.
    // Keep only current summaries, self and authors still referenced by history.
    const visible = started === this.revocations ? undefined : this.visibleIds();
    const profiles = visible ? page.profiles.filter(user => visible.has(user.id)) : page.profiles;
    this.mergeProfiles(profiles);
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
    const history = this.session.historyIds();
    // applyState has already evicted cached profiles with an older version.
    const ids = [...roomProfileIds(state, sessionId), ...history].filter(id => !this.profileFresh(id));
    if (!ids.length) return;
    const read = this.roomProfileRead = { refresh: false };
    void this.load(ids).catch(() => {}).finally(() => {
      if (this.roomProfileRead !== read) return;
      this.roomProfileRead = undefined;
      if (read.refresh) this.refreshRoom();
    });
  }

  load = async (requested: readonly string[]): Promise<ChannelUser[]> => {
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
    this.roomProfileRead = undefined;
    this.profileLoads = new Map(); this.missingProfiles.clear(); this.recalled.clear();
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

  /** A disconnect abandons the room read; the next state starts another. */
  cancelRead(): void {
    this.roomProfileRead = undefined;
  }

  close(): void {
    this.profileCache.clear();
    this.profileLoads = new Map(); this.missingProfiles.clear(); this.recalled.clear();
  }
}
