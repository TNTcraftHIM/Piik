import { RoomSettingsRejected, type ChannelApp } from "./app-link";
import { browserRoomStorage, prepareBrowserWriter, type BrowserHosting } from "./browser-hosting";
import { requestBrowserRoomPersistence } from "./browser-room-persistence";
import { ChannelCommandRejected, canRetryRoomRequest } from "./channel-requests";
import { roomAddress } from "./navigation";
import { createRoomCommand, refusesReading, type ChannelCommand, type ChannelRequest, type ChannelRoom, type HostingMode, type RoomSettings, type RoomSummary } from "./protocol";
import { RoomCreationInterrupted } from "./room-creation";
import type { RoomRecovery } from "./room-recovery";
import type { ChannelView } from "./types";

export type InvitationRefusal = (roomId: string, key: string) => void;

/** What room admission uses from the session, which keeps the connection, the identity, the App link, room recovery, hosting, reading and the view. */
export interface RoomAdmissionPort {
  view(): ChannelView;
  closed(): boolean;
  /** The connection now carrying the session: what an older one started leaves the outcome alone. */
  socket(): WebSocket | null;
  app(): ChannelApp | undefined;
  /** Whether this browser stored the credential the session uses, so the address no longer needs the invitation. */
  credentialStored(): boolean;
  recovery(): Pick<RoomRecovery, "waiting">;
  hosting(): Pick<BrowserHosting, "register">;
  action<T>(key: string, work: () => Promise<T>): Promise<T>;
  /** Hands the page a failure nobody waits for. The next start of the same work takes the notice away. */
  background(key: string, work: Promise<unknown>, stillWanted?: () => boolean): void;
  /** Whether the action with this key is still running. */
  pending(key: string): boolean;
  /** The entry request owns its deadline. Stop waiting when the address changes. */
  until(ready: () => boolean, signal: AbortSignal): Promise<void>;
  /** begin runs as the command is sent, from when the room may act on it. */
  request: ChannelRequest;
  write(command: ChannelCommand): void;
  /** A check that throws once the connection, session, identity or domain it started with changes. */
  context(): () => void;
  stale(check: () => void): { signal: AbortSignal; dispose(): void };
  /** Stops reading a room this page browsed only to open it, unless the page now wants it. */
  stopUnwantedBrowse(roomId: string): void;
  /** This room's invitation no longer admits the page. */
  refused(roomId: string, key: string): void;
  patch(patch: Partial<Pick<ChannelView, "retryInvitation" | "refusedInvitation">>): void;
}

/**
 * Entering rooms by invitation and creating rooms. It owns the invitation this identity was admitted with, until the
 * room refuses the person or ends or another identity is admitted, and the refusal of the address's invitation,
 * which outlives the connection until the page tries another invitation.
 */
export class RoomAdmission {
  private queued?: { current(): boolean; cancel: AbortController };
  // A definitive answer for the current link survives retirement of the site socket.
  private refusedInvite?: { roomId: string; key: string };
  private admittedInvite?: { roomId: string; key: string };

  constructor(private readonly session: RoomAdmissionPort) {}

  /** The invitation this identity was admitted with, while it still holds. */
  admitted(): { roomId: string; key: string } | undefined {
    return this.admittedInvite;
  }

  /** Another identity was admitted, so the invitation the previous one entered with no longer holds. */
  identityChanged(): void {
    const admitted = this.admittedInvite;
    this.admittedInvite = undefined;
    if (!admitted) return;
    // A link still in the address is offered to the new identity on Welcome.
    const current = roomAddress(location.hash);
    if (current.room !== admitted.roomId || current.invite !== admitted.key)
      this.session.refused(admitted.roomId, admitted.key);
  }

  /** Only a refusal or removal ends the admission. Retry a waiting invitation on the same channel. */
  update(rooms: readonly ChannelRoom[], previousRooms: readonly ChannelRoom[] | undefined, sameChannel: boolean, restoring: boolean): void {
    const admitted = this.admittedInvite;
    if (admitted) {
      const own = ({ id }: ChannelRoom) => id === admitted.roomId, room = rooms.find(own);
      if (!sameChannel || (room ? refusesReading(room) : previousRooms?.some(own))) this.retire(admitted);
    }
    // An invitation refused while its host was away enters once the room is back. A Welcome offers the address by itself.
    const retry = restoring || !sameChannel ? undefined : this.session.view().retryInvitation;
    if (retry?.reason === "room_host_offline" && rooms.some(room => room.available && retry.current(room.id)
      && !previousRooms?.find(value => value.id === room.id)?.available)) retry.retry();
  }

  private removeInvitationKey(current: URLSearchParams) {
    current.delete("invite");
    current.delete("i");
    const hash = current.toString();
    try {
      history.replaceState(history.state, "", location.pathname + location.search + (hash ? `#${hash}` : ""));
    } catch { /* The site has answered even when the address cannot be changed. */ }
  }

  /** The invitation no longer admits this identity, so the address stops offering it. */
  retire(invite: { roomId: string; key: string }) {
    this.admittedInvite = undefined;
    this.session.refused(invite.roomId, invite.key);
    const current = roomAddress(location.hash);
    if (current.room !== invite.roomId || current.invite !== invite.key) return;
    this.removeInvitationKey(current.params);
    if (roomAddress(location.hash).invite === invite.key) this.refusedInvite = invite;
    if (this.session.view().retryInvitation) this.session.patch({ retryInvitation: undefined });
  }

  accept = async (): Promise<string | null> => {
    if (this.queued?.current()) return null;
    this.queued?.cancel.abort();
    this.queued = undefined;
    if (this.session.view().retryInvitation) this.session.patch({ retryInvitation: undefined });
    const { room: roomId, invite: key } = roomAddress(location.hash);
    if (!key || !roomId || this.session.view().connection !== "connected") return roomId || null;
    // With storage disabled the admitted link is still in the address bar.
    // A missing directory entry does not authorize another redemption.
    if (this.session.recovery().waiting(roomId) && this.admittedInvite?.roomId === roomId && this.admittedInvite.key === key)
      return roomId;
    const sessionId = this.session.view().sessionId;
    const currentSession = () => !this.session.closed() && this.session.view().sessionId === sessionId;
    const currentInvitation = () => {
      if (!currentSession()) return null;
      const current = roomAddress(location.hash);
      return current.room === roomId && current.invite === key ? current.params : null;
    };
    const wasRefused = () => this.refusedInvite?.roomId === roomId && this.refusedInvite.key === key;
    const entry = `enter:${roomId}`;
    if (this.session.pending(entry)) {
      const checkSession = this.session.context();
      const socket = this.session.socket(), cancel = new AbortController();
      this.queued = { current: () => this.session.socket() === socket && !!currentInvitation(), cancel };
      try { await this.session.until(() => !this.session.pending(entry) || this.session.socket() !== socket, cancel.signal); }
      catch (error) { if (cancel.signal.aborted) return null; throw error; }
      finally { if (this.queued?.cancel === cancel) this.queued = undefined; }
      if (cancel.signal.aborted) return null;
      checkSession();
    }
    const current = currentInvitation();
    if (!current || this.session.pending(entry)) return null;
    const retire = (address: URLSearchParams | null) => {
      if (!currentSession()) return;
      this.session.refused(roomId, key);
      if (!address) return;
      this.refusedInvite = { roomId, key };
      this.removeInvitationKey(address);
      if (this.session.view().refusedInvitation !== roomId) this.session.patch({ refusedInvitation: roomId });
    };
    if (wasRefused()) { retire(current); return roomId; }
    this.refusedInvite = undefined;
    // The previous attempt may have offered a retry while this one waited for its reply.
    if (this.session.view().refusedInvitation !== undefined || this.session.view().retryInvitation)
      this.session.patch({ refusedInvitation: undefined, retryInvitation: undefined });
    const entering = this.session.action(entry, async () => {
      try { await this.session.request({ type: "enter_room", roomId, inviteKey: key }); }
      catch (error) {
        if (error instanceof ChannelCommandRejected && error.message === "room_access_required")
          retire(currentInvitation());
        else if (currentInvitation() && canRetryRoomRequest(error)) {
          const retry = () => {
            if (this.session.view().retryInvitation?.retry !== retry || this.session.pending(entry)
              || this.session.view().connection !== "connected" || !currentInvitation()) return;
            void this.accept().catch(() => {});
          };
          this.session.patch({ retryInvitation: { current: id => id === roomId && !!currentInvitation(), reason: error.message, retry } });
        }
        throw error;
      }
      const current = currentInvitation();
      if (current) {
        this.admittedInvite = { roomId, key };
        if (this.session.credentialStored()) this.removeInvitationKey(current);
      }
    });
    // The link itself asked, so the page says what came of it, and the next link takes that away. The room's entry
    // gives the reason beside its retry.
    this.session.background("invitation", entering, () => !this.session.pending(entry) && !!currentInvitation() && !wasRefused()
      && !this.session.view().retryInvitation?.current(roomId));
    await entering;
    return roomId;
  };

  /** Reserves a room in the domain; cancel releases the reservation while the connection that made it lasts. */
  async allocate(settings: RoomSettings, hostingMode: HostingMode) {
    const current = this.session.context(), socket = this.session.socket();
    // A local draft must never become a server-hosted command while preparing it.
    if (this.session.view().state!.channel.hostingMode !== hostingMode) throw new Error("hosting_mode_unavailable");
    const serverHosted = hostingMode === "hosted";
    let room: RoomSummary;
    let dispatched = false;
    try {
      // A switch in flight refuses the request instead of storing the room the other way.
      ({ room } = await this.session.request({ ...createRoomCommand(settings, serverHosted), hostingMode }, { begin: () => { dispatched = true; } }));
    } catch (error) {
      if (error instanceof Error && error.message === "room_created_connection_failed") throw new RoomCreationInterrupted(undefined, true);
      if (error instanceof Error && (error.message === "unknown_outcome" || error.message === "room_creation_unconfirmed")
        || serverHosted && dispatched && !(error instanceof ChannelCommandRejected)) throw new RoomCreationInterrupted(undefined, false);
      throw error;
    }
    try { current(); } catch (error) {
      if (serverHosted) throw new RoomCreationInterrupted(room.id, true);
      throw error;
    }
    const roomId = room.id;
    return { room, cancel: () => {
      if (this.session.socket() === socket) this.session.write({ type: "cancel_room_creation", roomId });
    } };
  }

  create = (settings: RoomSettings, stillOpening = () => true): Promise<string> => this.session.action("create-room", async () => {
    const open = async (roomId: string) => {
      const socket = this.session.socket();
      let admitted = false;
      try {
        await this.session.request({ type: "browse", roomId, active: true });
        admitted = true;
        return roomId;
      } finally {
        // The page takes over on navigation. A dismissed form still creates the room.
        if ((!admitted || !stillOpening()) && this.session.socket() === socket) this.session.stopUnwantedBrowse(roomId);
      }
    };
    const app = this.session.app()?.admittedEndpoint ? this.session.app() : undefined;
    const current = this.session.context(), state = this.session.view().state!, self = this.session.view().self!;
    // Download the writer before reserving a room. A reservation lives with
    // the session and can survive a reconnect during a long download.
    const browser = !app && state.channel.hostingMode === "lightweight" ? await prepareBrowserWriter(this.session, current) : undefined;
    current();
    const { room, cancel } = await this.allocate(settings, state.channel.hostingMode);
    if (state.channel.hostingMode === "hosted") {
      try { return await open(room.id); }
      catch { throw new RoomCreationInterrupted(room.id, true); }
    }
    let creation: "reserved" | "dispatched" | "committed" = "reserved";
    try {
      current();
      if (app) {
        if (this.session.app() !== app || !app.admittedEndpoint) throw new Error("app_disconnected");
        creation = "dispatched";
        const opened = await app.open({ ...settings, id: room.id });
        creation = "committed";
        current();
        return await open(opened.id);
      }
      const policy = await browser!.createRoomPolicy({ ...settings, id: room.id, creatorId: self.id });
      current();
      const storage = await browserRoomStorage(state.channel.id, self.id);
      current();
      const host = await storage.open(policy, current);
      creation = "committed";
      requestBrowserRoomPersistence();
      await this.session.hosting().register(room.id, host, current);
      return await open(room.id);
    } catch (error) {
      if (creation === "reserved" || (creation === "dispatched" && error instanceof RoomSettingsRejected)) { cancel(); throw error; }
      throw new RoomCreationInterrupted(room.id, creation === "committed");
    }
  });
}
