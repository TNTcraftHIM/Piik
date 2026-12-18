import { PROFILE_PAGE_SIZE } from "../../shared/core-limits";
import { roomProfileIds } from "./presentation";
import type { ChannelCommand, ChannelReply, ChannelSnapshot, ChannelUser, ProfilePage } from "./protocol";
import type { ChannelView } from "./types";

/** What profiles use from the session, which keeps the connection, the request correlator, the room histories and the view. */
export interface ChannelProfilesPort {
  view(): ChannelView;
  request(command: Extract<ChannelCommand, { type: "profiles" }>, result: (event: ChannelReply) => void, signal?: AbortSignal): Promise<void>;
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
  private profileLoads = new Map<string, Promise<void>>();
  private missingProfiles = new Set<string>();
  private roomProfileRead?: { refresh: boolean };

  constructor(private readonly session: ChannelProfilesPort) {}

  private mergeProfiles(users: readonly ChannelUser[]): void {
    if (!users.length) return;
    const profiles = new Map(this.session.view().profiles);
    for (const user of users) {
      const summary = this.session.view().state?.users.find(value => value.id === user.id);
      if (!summary || summary.version === user.version) {
        profiles.set(user.id, user);
        this.profileCache.set(user.id, user);
      }
    }
    const selfId = this.session.view().state?.sessions.find(session => session.id === this.session.view().sessionId)?.userId ?? this.session.view().self?.id;
    this.session.patch({ profiles, self: profiles.get(selfId ?? "") ?? this.session.view().self });
  }
  private profileKey(id: string): string {
    return `${id}:${this.session.view().state?.users.find(user => user.id === id)?.version ?? "offline"}`;
  }
  private profileFresh(id: string): boolean {
    const user = this.session.view().profiles.get(id), summary = this.session.view().state?.users.find(user => user.id === id);
    return !!user && (!summary || user.version === summary.version);
  }
  private async readProfiles(query: { ids?: string[]; after?: string; query?: string }, signal?: AbortSignal): Promise<ProfilePage> {
    let page: ProfilePage | undefined;
    await this.session.request({ type: "profiles", ...query }, event => {
      if (event.type !== "profiles") return;
      this.mergeProfiles(event.profiles);
      page = { profiles: event.profiles, total: event.total, nextCursor: event.nextCursor };
    }, signal);
    if (!page) throw new Error("invalid_response");
    return page;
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
    const ids = [...roomProfileIds(state, sessionId), ...history].filter(id => !this.session.view().profiles.has(id));
    if (!ids.length) return;
    const read = this.roomProfileRead = { refresh: false };
    void this.load(ids).catch(() => {}).finally(() => {
      if (this.roomProfileRead !== read) return;
      this.roomProfileRead = undefined;
      if (read.refresh) this.refreshRoom();
    });
  }

  load = async (requested: readonly string[]): Promise<ChannelUser[]> => {
    const ids = [...new Set(requested)];
    for (let offset = 0; offset < ids.length; offset += PROFILE_PAGE_SIZE) {
      const page = ids.slice(offset, offset + PROFILE_PAGE_SIZE);
      const waiting = new Set(page.flatMap(id => this.profileLoads.get(this.profileKey(id)) ?? []));
      const batch = page.filter(id => !this.profileFresh(id) && !this.missingProfiles.has(this.profileKey(id)) && !this.profileLoads.has(this.profileKey(id)));
      if (!batch.length) { await Promise.all(waiting); continue; }
      const keys = batch.map(id => this.profileKey(id));
      const socket = this.session.socket();
      const pending = this.readProfiles({ ids: batch }).then(page => {
        if (this.session.socket() !== socket) return;
        for (let index = 0; index < batch.length; index++) if (!page.profiles.some(profile => profile.id === batch[index])) this.missingProfiles.add(keys[index]);
      }).finally(() => { for (const key of keys) if (this.profileLoads.get(key) === pending) this.profileLoads.delete(key); });
      for (const key of keys) this.profileLoads.set(key, pending);
      await Promise.all([...waiting, pending]);
    }
    return ids.flatMap(id => this.profileFresh(id) ? [this.session.view().profiles.get(id)!] : []);
  };

  /** Restarts the reads for a Welcome and returns the profiles it restores: its own, and the cached ones still current. */
  welcome(selfProfile: ChannelUser, users: ChannelSnapshot["users"], sameIdentity: boolean): Map<string, ChannelUser> {
    this.roomProfileRead = undefined;
    this.profileLoads.clear(); this.missingProfiles.clear();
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
    if (revoked) {
      const visible = new Set<string>(state.users.map(summary => summary.id));
      if (userId) visible.add(userId);
      for (const id of this.session.historyIds()) visible.add(id);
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
    this.profileLoads.clear(); this.missingProfiles.clear();
  }
}
