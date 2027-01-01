import { z } from "zod";
import type { BrowserRoomSnapshot, BrowserRoomStage } from "../../../crates/browser/src/hosting-contract";
import { PROFILE_PAGE_SIZE } from "../../shared/core-limits";
import { anySignal } from "../lib/abort-signal";
import { debugError, debugOperation } from "../lib/debug";
import type { ChannelApp } from "./app-link";
import type { ChannelAttachments } from "./attachments";
import { prepareHostedRoomArchive, readBackup, roomBackupSignsIn, writeBackup, type BackupMetadata, type RetainedBackupFile } from "./backup-archive";
import { browserRoomStorage, prepareBrowserWriter, type BrowserHosting } from "./browser-hosting";
import { requestBrowserRoomPersistence } from "./browser-room-persistence";
import type { ChannelConversation } from "./conversation";
import type { RetainedFile } from "./file-store";
import { loadRoomHosting, roomDatabaseName } from "./hosting";
import { NativeDomainHosting, NativeRoomHosting, roomRestoreRecovery } from "./hosting-api";
import { can, createRoomCommand, readableRoom, roomSummarySchema, userSchema, type ChannelRequest, type ChannelUser, type HostingMode, type RoomSettings, type RoomSummary } from "./protocol";
import { RoomCreationInterrupted } from "./room-creation";
import type { ChannelAccount, ChannelActions, ChannelView, HostMediaTarget } from "./types";

type RoomBackupMetadata = Extract<BackupMetadata, { kind: "room" }>;
type RoomHistorySource =
  | { kind: "copy"; stage: BrowserRoomStage; app: ChannelApp | undefined }
  | { kind: "restore"; archive: Blob; stage?: BrowserRoomStage; owner?: {
      current(): void; native?: Pick<NativeRoomHosting, "restore">;
    } };

export interface ArchivedIdentity {
  domainId: string;
  userId: string;
  credential?: string;
  ownerKey?: string;
  skipRoom?: string;
}

type RestoredRoom = { roomId: string; cached: boolean };
export type RestoreAsCreator = (identity: ArchivedIdentity,
  install: (session: { readonly archives: RoomArchives; getSnapshot(): ChannelView }, committed: () => void) => Promise<RestoredRoom>) => Promise<RestoredRoom>;

/** What archives use from the session, which keeps the connection, the identity, the App link, the room readings and the view. */
export interface RoomArchivesPort {
  view(): ChannelView;
  app(): ChannelApp | undefined;
  credential(): string | undefined;
  /** A check that throws once the connection, session, identity or domain it started with changes. */
  context(): () => void;
  /** A signal that aborts with the check's error once a view change makes the check throw. */
  stale(check: () => void): { signal: AbortSignal; dispose: () => void };
  until(ready: () => boolean): Promise<void>;
  action<T>(key: string, work: () => Promise<T>): Promise<T>;
  request: ChannelRequest;
  hosting(): Pick<BrowserHosting, "host" | "hasBoundRooms" | "clearMedia" | "replace" | "register">;
  attachments(): Pick<ChannelAttachments, "retained" | "clearRetainedFor" | "restoreRetained">;
  conversation(): Pick<ChannelConversation, "sendHostReplies">;
  /** Selects the room, which starts reading it. */
  browse(roomId: string): void;
  /** The room's read in flight, which settles once the domain answers it. */
  reading(roomId: string): Promise<void> | undefined;
  allocateRoom(settings: RoomSettings, hostingMode: HostingMode): Promise<{ room: RoomSummary; cancel(): void }>;
  loadProfiles(ids: readonly string[]): Promise<ChannelUser[]>;
  /** Aborts when the session releases its resources. */
  lifetime(): AbortSignal;
}

/** Records one export or restore for the report, with the cause that the person's short message leaves out. */
export async function recordArchive<T>(kind: "room-export" | "room-copy-export" | "room-copy-import" | "room-restore" | "channel-export" | "channel-restore",
  roomId: string | undefined, work: () => Promise<T>): Promise<T> {
  const finish = debugOperation("storage", "archive", { kind, ...(roomId && { roomId }) });
  try {
    const value = await work();
    finish("completed");
    return value;
  } catch (error) {
    finish(error instanceof DOMException && error.name === "AbortError" ? "cancelled" : "failed", {}, error);
    throw error;
  }
}

/** A holder that did not answer leaves the question to the next, and its error to the report. */
function unanswered(holder: "app" | "site") {
  return (error: unknown): undefined => { debugError("storage", "room-holder-unanswered", error, { holder }); };
}

/** The site's room service, with this identity's sign-in. */
function nativeRoomHosting(credential: string): NativeRoomHosting {
  return new NativeRoomHosting("/channel/rooms", { Authorization: `Bearer ${credential}` }, "/channel/hosting");
}

/** Who holds a closed room and tells this person why it did not open: their own App, for a room they made, and the
 *  site, for its operator and for the creator of a room it hosts. */
export function roomHolders({ state, self, appConnected }: Pick<ChannelView, "state" | "self" | "appConnected">, roomId: string): ("app" | "site")[] {
  const site = state?.channel, hosted = site?.hostingMode === "hosted";
  const room = readableRoom(site?.rooms, roomId);
  if (!room || room.available || !self) return [];
  const creator = room.creatorId === self.id, holders: ("app" | "site")[] = [];
  if (creator && !hosted && appConnected) holders.push("app");
  if (can(site, "manage_site") || creator && hosted) holders.push("site");
  return holders;
}

/**
 * Room and domain backups, room copies and their restores. It keeps no state: each operation checks as it
 * goes that the session, identity and room it started with are still current.
 */
export class RoomArchives {
  constructor(private readonly session: RoomArchivesPort) {}

  /** Snapshots require a live binding. An offline room can be restored by its creator
   *  through the server writer, or from the creator's device in a lightweight channel. */
  private async backupOwner(roomId: string, restoring = false) {
    const check = this.session.context(), state = this.session.view().state!, self = this.session.view().self!;
    const room = state.channel.rooms.find(room => room.id === roomId), delivery = room?.delivery;
    const hosted = state.channel.hostingMode === "hosted";
    if (!room || (!restoring && !(room.available && delivery))) throw new Error("room_unavailable");
    if (room.creatorId !== self.id) throw new Error("room_host_unavailable");
    const current = () => {
      check();
      const next = this.session.view().state?.channel.rooms.find(room => room.id === roomId);
      if (next?.creatorId !== self.id || next.available !== room.available
        || next.delivery?.bindingId !== delivery?.bindingId || next.delivery?.hostSessionId !== delivery?.hostSessionId) throw new Error("room_host_conflict");
    };
    if (hosted || (!room.available && can(state.channel, "manage_site"))) {
      if (!this.session.credential()) throw new Error("room_host_unavailable");
      const native = nativeRoomHosting(this.session.credential()!);
      // Lightweight servers can own an operator's room, but an App-hosted
      // channel has no embedded room service. Confirm it before choosing a writer.
      const description = hosted ? undefined : await native.describe(undefined, roomId).catch(error => {
        if (error instanceof Error && error.message === "hosting_not_configured") return undefined;
        throw new Error("room_host_unavailable", { cause: error });
      });
      current();
      if (hosted || description?.roomIds.includes(roomId) || description?.unavailable?.some(entry => entry.roomId === roomId)) {
        return { current, native: { snapshot: (signal?: AbortSignal) => native.snapshot(roomId, signal), restore: (blob: Blob) => native.restore(blob, roomId) } };
      }
    }
    if (!room.available) return { current };
    if (!delivery) throw new Error("room_unavailable");
    const host = this.session.hosting().host(roomId, delivery.bindingId);
    if (host && delivery.hostSessionId === this.session.view().sessionId) return { current, snapshot: (signal?: AbortSignal) => host.snapshot(signal) };
    const app = this.session.app()?.connected ? this.session.app() : undefined;
    if (app) {
      const description = await app.describeHosting().catch(unanswered("app")); current();
      if (description && this.session.app() === app && app.connected && description.sessionId === delivery.hostSessionId && description.roomIds.includes(roomId)) {
        return { current: () => { current(); if (this.session.app() !== app || !app.connected) throw new Error("app_disconnected"); },
          native: { snapshot: (signal?: AbortSignal) => app.snapshotRoom(roomId, signal), restore: (blob: Blob) => app.restoreRoom(blob) } };
      }
    }
    if (can(state.channel, "manage_site") && this.session.credential()) {
      const native = nativeRoomHosting(this.session.credential()!);
      const description = await native.describe().catch(unanswered("site")); current();
      if (description && description.sessionId === delivery.hostSessionId && description.roomIds.includes(roomId)) {
        return { current, native: { snapshot: (signal?: AbortSignal) => native.snapshot(roomId, signal), restore: (blob: Blob) => native.restore(blob) } };
      }
    }
    throw new Error("room_host_unavailable");
  }

  nativeRoomOpenFailure: ChannelActions["nativeRoomOpenFailure"] = async (roomId, signal) => {
    const current = this.session.context();
    for (const holder of roomHolders(this.session.view(), roomId)) {
      const app = this.session.app(), credential = this.session.credential();
      const description = await (holder === "app" ? app?.describeHosting(signal)
        : credential === undefined ? undefined : nativeRoomHosting(credential).describe(signal, roomId))
        // A holder that cannot answer leaves the question to the next.
        ?.catch(() => undefined);
      current();
      signal.throwIfAborted();
      const reason = description?.unavailable?.find(entry => entry.roomId === roomId)?.reason;
      if (reason && roomHolders(this.session.view(), roomId).includes(holder)
        && (holder === "app" ? app === this.session.app() : credential === this.session.credential())) return { holder, reason };
    }
  };

  roomBackupAvailable = async (roomId: string): Promise<boolean> => {
    try { await this.backupOwner(roomId, true); return true; } catch { return false; }
  };

  private async writeRoomSnapshot(snapshot: BrowserRoomSnapshot, metadata: Exclude<BackupMetadata, { kind: "domain" }>, retained: RetainedFile[], check: () => void, signal: AbortSignal): Promise<Blob> {
    const files = new Map<string, File>(), inventory: RetainedBackupFile[] = [];
    const authors = new Set<string>();
    const readAuthors = async () => {
      if (metadata.kind !== "room_copy" || !authors.size) return;
      const profiles = await this.session.loadProfiles([...authors]); check();
      for (const profile of profiles) metadata.authors[profile.id] = profile.name;
      authors.clear();
    };
    const byKey = new Map(retained.map(file => [JSON.stringify([file.key.messageSeq, file.key.attachmentId]), file]));
    const inventoryRows = metadata.kind === "room_copy" || retained.length > 0 ? snapshot.rows : [];
    for await (const row of inventoryRows) {
      check();
      if (!("attachments" in row)) continue;
      if (metadata.kind === "room_copy" && row.archivedAuthorName === undefined) {
        authors.add(row.userId);
        if (authors.size >= PROFILE_PAGE_SIZE) await readAuthors();
      }
      for (const attachment of row.attachments) {
        const entry = byKey.get(JSON.stringify([row.seq, attachment.id]));
        if (entry && entry.attachment.sha256.toLowerCase() === attachment.sha256.toLowerCase()
          && entry.attachment.id === attachment.id && entry.attachment.name === attachment.name && entry.attachment.mediaType === attachment.mediaType && entry.attachment.size === attachment.size && entry.file.size === attachment.size) {
          inventory.push({ messageSeq: row.seq, attachment }); files.set(attachment.sha256.toLowerCase(), entry.file);
        }
      }
    }
    await readAuthors();
    const archive = await writeBackup({ ...metadata, retainedFiles: inventory }, snapshot.rows,
      async entry => { check(); return files.get(entry.attachment.sha256.toLowerCase())!; }, signal);
    check(); return archive;
  }

  roomArchiveAction = <T>(roomId: string | undefined, work: () => Promise<T>): Promise<T> =>
    this.session.action("room-backup", () => this.session.action(roomId ? `room:${roomId}` : "create-room", work));

  exportRoomBackup = (roomId: string, includeFiles = true, signal?: AbortSignal): Promise<Blob> =>
    this.roomArchiveAction(roomId, () => recordArchive("room-export", roomId, () => this.exportRoomArchive(roomId, includeFiles, signal)));

  exportRoomCopy = (roomId: string, includeRoomInfo: boolean, includeFiles = true, signal?: AbortSignal): Promise<Blob> =>
    this.roomArchiveAction(roomId, () => recordArchive("room-copy-export", roomId, () => this.exportRoomArchive(roomId, includeFiles, signal, { includeRoomInfo })));

  private async exportRoomArchive(roomId: string, includeFiles: boolean, surface?: AbortSignal, copy?: { includeRoomInfo: boolean }): Promise<Blob> {
    const owner = await this.backupOwner(roomId);
    const lifetime = this.session.stale(owner.current);
    let snapshot: BrowserRoomSnapshot | undefined;
    try {
      const signal = surface ? anySignal([surface, lifetime.signal]) : lifetime.signal;
      const current = () => { signal.throwIfAborted(); owner.current(); };
      current();
      const retained = includeFiles ? await this.session.attachments().retained(roomId) : [];
      current();
      let metadata: Extract<BackupMetadata, { kind: "room" }>;
      if (owner.native) {
        const archive = await owner.native.snapshot(signal); current();
        // The App or Server wrote this backup by its own version's rule; one older than 3.2 still includes the
        // channel owner's sign-in.
        if (!retained.length && !copy) return archive;
        let stage: BrowserRoomStage | undefined;
        try {
          const value = await readBackup(archive, {
            metadata: async value => {
              current();
              if (value.kind !== "room" || value.policy.id !== roomId || value.domainId !== this.session.view().state!.channel.id) throw new Error("invalid_backup");
              stage = await (await loadRoomHosting()).BrowserRoomHost.stage(roomDatabaseName(value.domainId, this.session.view().self!.id), JSON.stringify(value.policy));
            }, row: row => { current(); return stage!.append(row); }, content() {},
          });
          if (value.kind !== "room") throw new Error("invalid_backup");
          snapshot = stage; metadata = value;
        } catch (error) { await stage?.close(); throw error; }
      } else {
        snapshot = await owner.snapshot!(signal); current();
        metadata = { kind: "room", version: 4, domainId: this.session.view().state!.channel.id,
          policy: JSON.parse(snapshot.policy), retainedFiles: [] };
      }
      if (copy) {
        const { name, icon, picture, voiceBitrate, relayCapacity } = metadata.policy;
        return await this.writeRoomSnapshot(snapshot!, { kind: "room_copy", version: 2,
          roomInfo: copy.includeRoomInfo ? { name, icon, picture, voiceBitrate, relayCapacity } : undefined,
          authors: {}, retainedFiles: [] }, retained, current, signal);
      }
      const self = this.session.view().self!;
      if (roomBackupSignsIn(metadata.policy.creatorId, self.id, this.session.view().state!.channel.ownerId) && this.session.credential())
        metadata.ownCredential = { userId: self.id, credential: this.session.credential()! };
      else delete metadata.ownCredential;
      return await this.writeRoomSnapshot(snapshot!, metadata, retained, current, signal);
    } finally { lifetime.dispose(); await snapshot?.close(); }
  }

  private async archivedCreator(metadata: RoomBackupMetadata): Promise<ArchivedIdentity | undefined> {
    if (metadata.policy.creatorId === this.session.view().self?.id) return;
    const check = this.session.context(), archived = metadata.ownCredential;
    if (!archived || archived.userId !== metadata.policy.creatorId) throw new Error("backup_identity_required");
    const response = await fetch("/channel/identity", { headers: { Authorization: `Bearer ${archived.credential}` }, cache: "no-store" });
    if (!response.ok) throw new Error("backup_identity_required");
    const identity = z.object({ domainId: z.string(), user: userSchema }).parse(await response.json()); check();
    if (identity.domainId !== metadata.domainId || identity.user.id !== archived.userId) throw new Error("backup_identity_required");
    return { domainId: metadata.domainId, userId: archived.userId, credential: archived.credential, skipRoom: metadata.policy.id };
  }

  private domainBackupOwner(): { current(): void; native: NativeDomainHosting } {
    const current = this.session.context();
    if (!can(this.session.view().state!.channel, "manage_site") || !this.session.credential()) throw new Error("forbidden");
    return { current, native: new NativeDomainHosting({ Authorization: `Bearer ${this.session.credential()}` }) };
  }

  private async nativeMediaHosts(target?: HostMediaTarget, signal?: AbortSignal) {
    const current = this.session.context(), { state } = this.session.view(), credential = this.session.credential();
    const hosted = state!.channel.hostingMode === "hosted";
    const site = can(state!.channel, "manage_site") && credential ? nativeRoomHosting(credential) : undefined;
    const app = target !== "domain" && !hosted && this.session.app()?.connected ? this.session.app() : undefined;
    const [siteDescription, appDescription] = await Promise.all([
      !hosted && site ? site.describe(signal).catch(() => undefined) : undefined,
      app?.describeHosting(signal).catch(() => undefined),
    ]);
    current();
    signal?.throwIfAborted();
    // A Native host can hold stored rooms even while its directory has no active room bindings.
    const domain = hosted || siteDescription ? site : undefined;
    return {
      domain,
      app: app === this.session.app() && app?.connected && appDescription
        && siteDescription?.sessionId !== appDescription.sessionId ? app : undefined,
    };
  }

  hostMediaTargets: ChannelActions["hostMediaTargets"] = async signal => {
    if (this.session.view().connection !== "connected" || !this.session.view().state || !this.session.view().self) return [];
    const { domain, app } = await this.nativeMediaHosts(undefined, signal);
    const targets: HostMediaTarget[] = [];
    if (domain) targets.push("domain");
    if (app) targets.push("app");
    if (this.session.hosting().hasBoundRooms()) targets.push("browser");
    return targets;
  };

  clearHostMedia: ChannelActions["clearHostMedia"] = target => this.session.action(`host-media:${target}`, async () => {
    const current = this.session.context();
    if (target !== "browser") {
      const hosts = await this.nativeMediaHosts(target);
      if (target === "domain" && hosts.domain) return hosts.domain.clearMedia();
      if (target === "app" && hosts.app) return hosts.app.clearHostMedia();
      throw new Error("host_media_unavailable");
    }
    if (!this.session.hosting().hasBoundRooms()) throw new Error("host_media_unavailable");
    return this.session.hosting().clearMedia(
      async (host, replies) => { current(); await this.session.conversation().sendHostReplies(host, replies); },
      async (id, lineage, through) => { current(); await this.session.attachments().clearRetainedFor(id, lineage, through); });
  });

  exportDomainBackup = (surface?: AbortSignal): Promise<Blob> => this.session.action("domain-backup", () => recordArchive("channel-export", undefined, async () => {
    const owner = this.domainBackupOwner(), lifetime = this.session.lifetime();
    const signal = surface ? anySignal([surface, lifetime]) : lifetime;
    const archive = await owner.native.snapshot(signal); signal.throwIfAborted(); owner.current();
    return archive;
  }));

  withDomainBackup = <T>(work: () => Promise<T>): Promise<T> => this.session.action("domain-backup", work);

  prepareDomainRestore = async (archive: Blob) => {
    const owner = this.domainBackupOwner();
    const metadata = await readBackup(archive);
    owner.current();
    if (metadata.kind !== "domain") throw new Error("expected_domain_backup");
    const identity: ArchivedIdentity = { domainId: metadata.state.id, userId: metadata.state.ownerId, ownerKey: metadata.ownerKey };
    const account: ChannelAccount = { roomId: "", ownerBootstrap: { key: metadata.ownerKey, restoredOwner: { domainId: identity.domainId, userId: identity.userId } } };
    return { identity, account, submit: async () => {
      try {
        const domainId = await owner.native.restore(archive);
        if (domainId !== identity.domainId) throw new Error("domain_restore_unconfirmed");
      } catch (error) {
        if (!(error instanceof Error && error.message === "domain_restored_connection_failed")) throw error;
      }
    } };
  };

  importRoomCopy = (archive: Blob, settings: RoomSettings): Promise<{ roomId: string; cached: boolean }> =>
    this.roomArchiveAction(undefined, () => recordArchive("room-copy-import", undefined, () => this.importCopy(archive, settings)));

  private async importCopy(archive: Blob, settings: RoomSettings): Promise<{ roomId: string; cached: boolean }> {
    const current = this.session.context(), state = this.session.view().state!, self = this.session.view().self!;
    if (state.channel.hostingMode === "hosted") return this.importHostedRoomCopy(archive, settings, current);
    const app = this.session.app()?.admittedEndpoint ? this.session.app() : undefined;
    const runtime = await prepareBrowserWriter(this.session, current);
    const policy = await runtime.createRoomPolicy({ ...settings, id: crypto.randomUUID(), creatorId: self.id });
    current();
    let stage: BrowserRoomStage | undefined;
    let cancelReservation: (() => void) | undefined;
    const contents = new Map<string, File>();
    try {
      const metadata = await readBackup(archive, {
        copyHistory: true,
        metadata: async value => {
          current();
          if (value.kind !== "room_copy") throw new Error("expected_room_copy");
          stage = await runtime.BrowserRoomHost.stage(roomDatabaseName(state.channel.id, self.id), policy);
        },
        row: row => { current(); return stage!.append(row); },
        content: (digest, file) => { current(); contents.set(digest, file); },
      });
      current();
      if (metadata.kind !== "room_copy" || !stage) throw new Error("expected_room_copy");
      const { room, cancel } = await this.session.allocateRoom(settings, state.channel.hostingMode);
      cancelReservation = cancel;
      current();
      return await this.installRoomHistory({ kind: "room", version: 4, domainId: state.channel.id,
        policy: { ...JSON.parse(policy), id: room.id }, retainedFiles: metadata.retainedFiles }, contents, { kind: "copy", stage, app });
    } catch (error) {
      if (!roomRestoreRecovery(error)) cancelReservation?.();
      throw error;
    } finally {
      await stage?.close().catch(() => {});
    }
  }

  private async importHostedRoomCopy(archive: Blob, settings: RoomSettings, current: () => void): Promise<{ roomId: string; cached: boolean }> {
    const credential = this.session.credential(), sessionId = this.session.view().sessionId;
    if (!credential || !sessionId) throw new Error("disconnected");
    const creatorId = this.session.view().self!.id;
    const command = createRoomCommand(settings, true);
    const { metadata, archive: writerArchive, contents } = await prepareHostedRoomArchive(archive, { kind: "room_copy", settings: command }, current);
    const hosted = nativeRoomHosting(credential);
    const room = await hosted.importCopy(writerArchive, creatorId, sessionId);
    try {
      current();
      await this.session.until(() => {
        const restored = readableRoom(this.session.view().state?.channel.rooms, room.id);
        return !!restored?.available && !!restored.delivery;
      });
      current();
      this.session.browse(room.id);
      await this.session.reading(room.id);
      current();
      const cached = await this.cacheRoomBackupFiles(room.id, metadata.retainedFiles, contents);
      current();
      return { roomId: room.id, cached };
    } catch (cause) {
      throw new RoomCreationInterrupted(room.id, true, { cause });
    }
  }

  installRoomBackup = (archive: Blob, roomId: string | undefined, restoreAsCreator: RestoreAsCreator): Promise<RestoredRoom> =>
    this.roomArchiveAction(roomId, () => this.restoreRoomArchive(archive, roomId, restoreAsCreator));

  private async restoreRoomArchive(archive: Blob, roomId: string | undefined, restoreAsCreator: RestoreAsCreator): Promise<RestoredRoom> {
    const initial = this.session.context(), owner = roomId ? await this.backupOwner(roomId, true) : undefined;
    initial();
    const { hostingMode, id: domainId } = this.session.view().state!.channel;
    if (!owner || owner.native) {
      const { metadata, contents, archive: history } = await prepareHostedRoomArchive(archive, { kind: "room", domainId, roomId }, initial);
      if (metadata.kind !== "room") throw new Error("invalid_backup");
      if (owner) return this.installRoomHistory(metadata, contents, { kind: "restore", archive: history, owner });
      if (this.session.view().state!.channel.rooms.some(room => room.id === metadata.policy.id && room.available)) throw new Error("room_host_conflict");
      // A new browser may not see the offline room until it rejoins as its creator.
      const creator = await this.archivedCreator(metadata);
      initial();
      const recover = async (receiver: RoomArchives, view: ChannelView, retainCreator?: () => void) => {
        const channel = view.state!.channel;
        const room = channel.rooms.find(entry => entry.id === metadata.policy.id);
        if (channel.hostingMode !== hostingMode || (!room && hostingMode === "hosted")) throw new Error("backup_room_not_admitted");
        if (room?.available) throw new Error("room_host_conflict");
        // A lightweight channel can also have rooms stored on its Server.
        const writer = room && await receiver.backupOwner(room.id, true);
        return receiver.installRoomHistory(metadata, contents, { kind: "restore", archive: history,
          owner: writer?.native ? writer : undefined }, retainCreator);
      };
      return creator ? restoreAsCreator(creator, (next, retainCreator) => recover(next.archives, next.getSnapshot(), retainCreator))
        : recover(this, this.session.view());
    }
    let stage: BrowserRoomStage | undefined;
    const contents = new Map<string, File>();
    try {
      const metadata = await readBackup(archive, {
        metadata: async value => {
          initial();
          if (value.kind !== "room" || value.domainId !== this.session.view().state!.channel.id || (roomId && value.policy.id !== roomId)) throw new Error("backup_room_mismatch");
          const runtime = await loadRoomHosting(); initial();
          stage = await runtime.BrowserRoomHost.stage(roomDatabaseName(value.domainId, value.policy.creatorId), JSON.stringify(value.policy));
        },
        row: row => { initial(); return stage!.append(row); },
        content: (digest, file) => { initial(); contents.set(digest, file); },
      });
      owner.current();
      if (metadata.kind !== "room") throw new Error("invalid_backup");
      if (metadata.policy.creatorId !== this.session.view().self!.id) throw new Error("backup_identity_required");
      return await this.installRoomHistory(metadata, contents, { kind: "restore", archive, stage, owner: owner.snapshot ? owner : undefined });
    } finally {
      await stage?.close().catch(() => {});
    }
  }

  private async installRoomHistory(metadata: RoomBackupMetadata, contents: ReadonlyMap<string, File>, source: RoomHistorySource, retainCreator?: () => void): Promise<RestoredRoom> {
    const owner = source.kind === "restore" ? source.owner : undefined;
    owner?.current();
    const target = metadata.policy.id;
    if (owner && metadata.policy.creatorId !== this.session.view().self!.id) throw new Error("backup_identity_required");
    let committed: "local" | "accepted" | undefined;
    let localStage: BrowserRoomStage | undefined;
    try {
      const check = this.session.context();
      const beforeInstall = owner?.current ?? (() => {
        check();
        if (this.session.view().state!.channel.rooms.some(room => room.id === target && room.available)) throw new Error("room_host_conflict");
      });
      const app = source.kind === "copy" ? source.app : this.session.app()?.connected ? this.session.app() : undefined;
      const native = owner?.native ?? (!owner && app ? { restore: (blob: Blob) => app.restoreRoom(blob) } : undefined);
      const previous = this.session.view().state?.channel.rooms.find(room => room.id === target);
      const oldBinding = previous?.delivery?.bindingId;
      // A Hosted room that was not live has no host to hold the new binding to: the site is its only writer.
      let expectedHost = owner?.native ? previous?.available ? previous.delivery?.hostSessionId : undefined : this.session.view().sessionId;
      beforeInstall();
      if (native) {
        // A portable import can acquire its App writer after switching to the archived identity.
        const archive = source.kind === "restore" && (!source.stage || !metadata.retainedFiles.length)
          ? source.archive : await writeBackup({ ...metadata, retainedFiles: [] }, source.stage!.rows);
        beforeInstall();
        if (!owner && (this.session.app() !== app || !(source.kind === "copy" ? app?.admittedEndpoint : app?.connected))) {
          throw new Error("app_disconnected");
        }
        const restored = await native.restore(archive);
        committed = "accepted"; retainCreator?.();
        check();
        if (restored.id !== target) throw new Error("backup_room_mismatch");
        if (!owner && app) {
          const description = await app.describeHosting(); check();
          if (this.session.app() !== app || !app.connected || !description.roomIds.includes(target)) throw new Error("app_disconnected");
          expectedHost = description.sessionId;
        }
      }
      else {
        // Portable backups are checked before switching accounts. Only a Browser
        // writer needs IndexedDB; replay the validated history without originals.
        if (source.kind === "restore" && !source.stage) {
          const runtime = await loadRoomHosting();
          beforeInstall();
          localStage = await runtime.BrowserRoomHost.stage(roomDatabaseName(metadata.domainId, metadata.policy.creatorId), JSON.stringify(metadata.policy));
          const writer = localStage;
          await readBackup(source.archive, {
            metadata: beforeInstall,
            row: row => { beforeInstall(); return writer.append(row); },
            content: () => { throw new Error("invalid_backup"); },
          });
          beforeInstall();
        }
        const stage = source.stage ?? localStage;
        if (!stage) throw new Error("invalid_backup");
        const admittedPolicy = source.kind === "copy" ? metadata.policy : JSON.parse(stage.policy);
        await this.session.request({ type: "admit_room", room: roomSummarySchema.parse({ ...admittedPolicy, hasPassword: admittedPolicy.passwordHash != null }) });
        beforeInstall();
        // The transaction retires the durable writer. Keep the old host alive
        // until commit so a storage rollback needs no competing registration.
        await this.session.hosting().replace(target, async () => {
          const cancel = this.session.stale(beforeInstall);
          try {
            if (source.kind === "copy") await stage.createRoom(JSON.stringify(metadata.policy), cancel.signal);
            else await stage.replace(cancel.signal);
            committed = source.kind === "restore" ? "local" : "accepted";
            retainCreator?.();
            if (!owner) requestBrowserRoomPersistence();
          }
          finally { cancel.dispose(); }
        });
        const host = await (await browserRoomStorage(metadata.domainId, metadata.policy.creatorId)).openExisting(target);
        if (source.kind === "restore") {
          try {
            check();
            await this.session.request({ type: "accept_room_installation", roomId: target, installation: host.installation });
            committed = "accepted";
          } catch (error) {
            await host.close();
            throw error;
          }
        }
        await this.session.hosting().register(target, host, check);
      }
      await this.session.until(() => {
        const room = this.session.view().state?.channel.rooms.find(room => room.id === target);
        return !!room?.available && !!room.delivery && (!expectedHost || room.delivery.hostSessionId === expectedHost) && room.delivery.bindingId !== oldBinding;
      });
      check();
      this.session.browse(target);
      await this.session.reading(target); check();
      const cached = await this.cacheRoomBackupFiles(target, metadata.retainedFiles, contents);
      check();
      return { roomId: target, cached };
    } catch (error) {
      if (committed) throw new Error(committed === "local" ? "room_restore_acceptance_unconfirmed" : "room_restored_connection_failed", { cause: error });
      if (roomRestoreRecovery(error)) {
        retainCreator?.();
        throw error;
      }
      if (error instanceof Error && error.message === "room_not_in_domain") throw new Error("backup_room_not_admitted");
      throw error;
    } finally {
      await localStage?.close().catch(() => {});
    }
  }

  private cacheRoomBackupFiles(roomId: string, retainedFiles: RetainedBackupFile[], contents: ReadonlyMap<string, File>): Promise<boolean> {
    const entries = retainedFiles.map(({ messageSeq, attachment, authorId }) => ({
      authorId,
      key: { roomId, messageSeq, attachmentId: attachment.id },
      attachment,
      file: contents.get(attachment.sha256.toLowerCase())!,
    }));
    return this.session.attachments().restoreRetained(roomId, entries);
  }
}
