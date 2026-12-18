import { RoomSettingsRejected, type ChannelApp } from "./app-link";
import { browserRoomStorage, type BrowserHosting } from "./browser-hosting";
import { requestBrowserRoomPersistence } from "./browser-room-persistence";
import { ChannelCommandRejected, canRetryRoomRequest } from "./channel-requests";
import { loadRoomHosting } from "./hosting";
import { roomAddress } from "./navigation";
import { can, createRoomCommand, type ChannelCommand, type ChannelReply, type ChannelSnapshot, type RoomSettings, type RoomSummary } from "./protocol";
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
  action<T>(key: string, work: () => Promise<T>, reportError?: boolean | (() => boolean)): Promise<T>;
  /** Whether the action with this key is still running. */
  pending(key: string): boolean;
  /** Settles once ready() holds, and fails when the session closes or the wait runs out. */
  until(ready: () => boolean): Promise<void>;
  /** begin runs as the command is sent, from when the room may act on it. */
  request(command: ChannelCommand, result?: (event: ChannelReply) => void, begin?: () => void): Promise<void>;
  write(command: ChannelCommand): void;
  /** A check that throws once the connection, session, identity or domain it started with changes. */
  context(): () => void;
  /** Stops reading a room this page browsed only to open it, unless the page now wants it. */
  stopUnwantedBrowse(roomId: string): void;
  /** This room's invitation no longer admits the page. */
  refused(roomId: string, key: string): void;
  patch(patch: Partial<Pick<ChannelView, "retryInvitation" | "refusedInvitation">>): void;
}

/**
 * Entering rooms by invitation and creating rooms. It owns the invitation this identity was admitted with, until the
 * room's access is lost or revoked or another identity is admitted, and the refusal of the address's invitation,
 * which outlives the connection until the page tries another invitation.
 */
export class RoomAdmission {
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
    this.admittedInvite = undefined;
  }

  /** Follows an authority snapshot: once its room is no longer awaited, an admission whose room is no longer readable retires. */
  update(state: ChannelSnapshot, previousRooms: ChannelSnapshot["channel"]["rooms"] | undefined,
    recoveringRooms: ReadonlyMap<string, string> | undefined, sameChannel: boolean, restoring: boolean): void {
    const admitted = this.admittedInvite;
    if (admitted && !recoveringRooms?.has(admitted.roomId)) {
      const room = state.channel.rooms.find(value => value.id === admitted.roomId);
      const lostAccess = can(previousRooms?.find(value => value.id === admitted.roomId), "read");
      // A writer can explicitly refuse access even after the recovery wait ended.
      if ((!sameChannel || !can(room, "read")) && (restoring || room?.available || lostAccess))
        this.retire(admitted);
    }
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
      await this.session.until(() => !this.session.pending(entry));
      checkSession();
    }
    const current = currentInvitation();
    if (!current) return null;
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
    if (this.session.view().refusedInvitation !== undefined) this.session.patch({ refusedInvitation: undefined });
    await this.session.action(entry, async () => {
      try { await this.session.request({ type: "enter_room", roomId, inviteKey: key }); }
      catch (error) {
        if (error instanceof ChannelCommandRejected && (error.message === "room_access_required" || error.message === "room_forbidden"))
          retire(currentInvitation());
        else if (currentInvitation() && canRetryRoomRequest(error)) {
          const retry = () => {
            if (this.session.view().retryInvitation?.retry !== retry || this.session.pending(entry)
              || this.session.view().connection !== "connected" || !currentInvitation()) return;
            void this.accept().catch(() => {});
          };
          this.session.patch({ retryInvitation: { current: id => id === roomId && !!currentInvitation(), retry } });
        }
        throw error;
      }
      const current = currentInvitation();
      if (current) {
        this.admittedInvite = { roomId, key };
        if (this.session.credentialStored()) this.removeInvitationKey(current);
      }
    }, () => !!currentInvitation() && !wasRefused());
    return roomId;
  };

  /** Reserves a room in the domain; cancel releases the reservation while the connection that made it lasts. */
  async allocate(settings: RoomSettings) {
    const current = this.session.context(), socket = this.session.socket();
    const hostingMode = this.session.view().state!.channel.hostingMode, serverHosted = hostingMode === "hosted";
    let room: RoomSummary | undefined;
    let dispatched = false;
    try {
      // A switch in flight refuses the request instead of storing the room the other way.
      await this.session.request({ ...createRoomCommand(settings, serverHosted), hostingMode }, event => {
        if (event.type === "room_created") room = event.room;
      }, () => { dispatched = true; });
    } catch (error) {
      if (error instanceof Error && error.message === "room_created_connection_failed") throw new RoomCreationInterrupted(undefined, true);
      if (error instanceof Error && (error.message === "unknown_outcome" || error.message === "room_creation_unconfirmed")
        || serverHosted && dispatched && !(error instanceof ChannelCommandRejected)) throw new RoomCreationInterrupted(undefined, false);
      throw error;
    }
    try { current(); } catch (error) {
      if (room && serverHosted) throw new RoomCreationInterrupted(room.id, true);
      throw error;
    }
    if (!room) throw new Error("invalid_response");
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
    const { room, cancel } = await this.allocate(settings);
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
      const runtime = await loadRoomHosting();
      const policy = await runtime.createRoomPolicy({ ...settings, id: room.id, creatorId: self.id });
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
  }, false);
}
