import { debugError, debugOperation } from "../lib/debug";
import { abortable, anySignal } from "../lib/abort-signal";
import { z } from "zod";
import { downloadBlob, type DownloadOutcome, type DownloadProgress } from "../lib/download";
import { FileStore, sameContent, type FileScope, type FileRetentionLimits, type RetainedFile, type SavedReceipt } from "./file-store";
import { loadRoomHosting } from "./hosting";
import type { AttachmentHash } from "../../../crates/browser/pkg/piik_browser";
import type { ByteDelivery, FileOwner } from "./byte-delivery";
import { can, attachmentMediaTypeSchema, attachmentSchema, canPreviewImage, fileKeyString, readableRoom, refusesReading, type ChannelAttachment, type ChannelCommand, type ChannelFileKey, type ChannelFilePlan, type ChannelMessage, type ChannelRoom, type ImageRendition } from "./protocol";
import { roomsById } from "./routing-snapshot";
import { VisibleFileAvailability } from "./file-availability";
import { MAX_ATTACHMENT_NAME_CODE_POINTS } from "../../shared/core-limits";
import { prepareInlineImage } from "./image-preview";
import { HeldPictures, RoomPictures } from "./room-pictures";
import { openTransferStorage, type TransferStorage } from "./transfer-storage";

export const attachmentLimitsSchema = z.object({ maxRetainedBytes: z.number().positive(), maxRetainedFiles: z.number().positive(), maxInlineImageBytes: z.number().int().positive(), maxInlineImageEdge: z.number().int().positive() });
export type AttachmentLimits = z.infer<typeof attachmentLimitsSchema>;

export const attachmentNameTooLong = (file: File) => Array.from(file.name).length > MAX_ATTACHMENT_NAME_CODE_POINTS;
export interface DraftFile { id: string; file: File }
/** A chosen file that was moved, changed or deleted before it was sent. The browser refuses to read it again. */
export class DraftFileUnreadable extends Error {
  constructor(readonly file: File, cause: unknown) { super("attachment_unreadable", { cause }); }
}
async function readDraft(file: File, start: number, end: number): Promise<Uint8Array<ArrayBuffer>> {
  try { return new Uint8Array(await file.slice(start, end).arrayBuffer()); }
  catch (error) { throw new DraftFileUnreadable(file, error); }
}
export interface PreparedFile extends DraftFile { attachment: ChannelAttachment; inlineImage?: ImageRendition }
type Hosting = Awaited<ReturnType<typeof loadRoomHosting>>;
export type FileDelivery = Pick<ByteDelivery, "setFiles" | "cancelDownload"> & {
  suspendDownload?(key: ChannelFileKey): void;
  startDownload(key: ChannelFileKey, current?: () => boolean): Promise<void>;
  written(key: ChannelFileKey, offset: number, length: number, current?: () => boolean): void | Promise<void>;
};
interface Sink {
  lifetime: AbortController;
  file: FileSystemFileHandle; directory: FileSystemDirectoryHandle; name: string;
  writer: FileSystemWritableFileStream; complete: boolean;
  tail: Promise<void>; promise: Promise<File>; resolve(file: File): void; reject(error: Error): void;
}
export interface RoomCache { roomId: string; files: number; bytes: number }
export interface AttachmentProgress { received: number; total: number; state: "waiting" | "connecting" | "waiting-source" | "receiving" | "finishing" }
/** A running download tells the page about new bytes at most this often. A change of state is told at once. */
const PROGRESS_NOTICE_MS = 100;
interface PendingSink {
  key: ChannelFileKey; attachment: ChannelAttachment; ready: Promise<Sink>; consumers: Set<symbol>;
  progress: AttachmentProgress | null; announcedAt?: number; clearing?: boolean; receive?: symbol;
  copy?: { creator: string; lineage: string };
  suspended?: { due?: number; requested?: string };
}
interface FileRecovery {
  changes?: ReadonlySet<string>;
  waiting: ReadonlySet<string> | undefined;
}
export function isNativeSavePending(outcome?: DownloadOutcome): boolean {
  return outcome === "requested" || outcome === "started";
}

export function attachmentDownloadDocument(surface?: Document | null): Document | undefined {
  // The App's room document owns download callbacks and receipts across panel movement.
  if (typeof document !== "undefined" && document.defaultView?.piikNativeDownloads === true
    && typeof document.defaultView.piikRevealDownload === "function") return document;
  return surface?.defaultView && !surface.defaultView.closed ? surface : undefined;
}

interface Download { key: ChannelFileKey; attachment: ChannelAttachment; controller: AbortController; promise: Promise<void>; status: { busy: boolean; error: string | null; outcome?: DownloadOutcome; saveProgress?: DownloadProgress } }
interface Source extends RetainedFile {
  selectedFile?: File; status: typeof idle; storage: "original" | "restored" | "retained" | "session-cache"; offer?: Promise<void>;
  copy?: { creator: string; lineage: string; bindingId?: string };
}
interface CacheClear { revision: number; pending?: Promise<void> }
const idle: Download["status"] = { busy: false, error: null };
const cacheRoom = (scope: FileScope, roomId: string) => JSON.stringify([scope.domainId, scope.userId, roomId]);
const errorOf = (error: unknown) => error instanceof Error ? error : new Error(String(error));
function throwStorageError(error: unknown, fallback?: string): never {
  if (error instanceof DOMException && error.name === "QuotaExceededError") throw new Error("file_storage_full");
  if (fallback) throw new Error(fallback, { cause: error });
  throw error;
}
const aborted = () => new DOMException("Cancelled", "AbortError");
/** The engine's codes as the attachment card names them; the others keep their names. */
const downloadFailures: Readonly<Record<string, string>> = {
  unavailable: "file_source_unavailable", forbidden: "file_source_unavailable", source_failed: "file_source_unavailable",
  busy: "file_transfer_busy", invalid_range: "invalid_file_range", invalid_response: "invalid_file_range",
  interrupted: "file_transfer_interrupted", hash_mismatch: "attachment_hash_mismatch",
};

/** Participant-owned readable files and active sinks; Rust owns range and route decisions. */
export class ChannelAttachments implements FileOwner {
  private sessionId: string | null = null;
  private lifetime = new AbortController();
  private plans: ChannelFilePlan[] = [];
  private rooms: ChannelRoom[] = [];
  private availability = new VisibleFileAvailability(() => this.rooms, command => this.command(command),
    () => this.changed(), key => this.messageRemoved(key));
  private sources = new Map<string, Source>();
  private scope: FileScope | null = null;
  private store: FileStore | null = null;
  private savedReceipts = new Map<string, SavedReceipt>();
  private cacheRevision = 0;
  private cacheClears = new Map<string, CacheClear>();
  private retainedClears = new Map<string, CacheClear & { throughSeq: number }>();
  private sinks = new Map<string, PendingSink>();
  private transferStorage?: Promise<TransferStorage>;
  private sinkDisposals = new Set<Promise<void>>();
  private downloads = new Map<string, Download>();
  private listeners = new Set<() => void>();
  private heldPictures = new HeldPictures();
  private roomPictures = new Map<string, { pictures: RoomPictures; lineage?: string }>();
  constructor(private command: (command: Extract<ChannelCommand, { type: "observe_files" | "file_offer" | "file_receive" }>) => Promise<void>,
    private delivery: FileDelivery,
    private messageRemoved: (key: Pick<ChannelFileKey, "roomId" | "messageSeq">) => boolean = () => false,
    private confirmedMessage?: (key: Pick<ChannelFileKey, "roomId" | "messageSeq">) => ChannelMessage | undefined,
    private fileDataReady: (peer: string, roomId: string) => boolean = () => false,
    private readPictures: (roomId: string, seq: number, signal: AbortSignal) => Promise<readonly ChannelMessage[]>
      = async () => { throw new Error("room_unavailable"); }) {}

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  status = (key: ChannelFileKey, attachment?: ChannelAttachment) => {
    const id = fileKeyString(key), entry = this.downloads.get(id), holder = this.sources.get(id);
    const download = entry && (!attachment || sameContent(entry.attachment, attachment)) ? entry.status : undefined;
    const source = holder && (!attachment || sameContent(holder.attachment, attachment)) ? holder.status : undefined;
    if (download && (download.busy || download.outcome || download.error)) return download;
    return source?.error ? source : download ?? idle;
  };
  observe(key: ChannelFileKey): () => void { return this.availability.observe(key); }

  /** The pictures this page holds of the room's messages. */
  pictures(roomId: string): RoomPictures {
    let room = this.roomPictures.get(roomId);
    if (!room) this.roomPictures.set(roomId, room = {
      lineage: this.rooms.find(room => room.id === roomId)?.historyLineage,
      pictures: new RoomPictures({
        message: seq => this.confirmedMessage?.({ roomId, messageSeq: seq }),
        read: (seq, signal) => this.readPictures(roomId, seq, signal),
        changed: () => this.changed(),
      }, this.heldPictures),
    });
    return room.pictures;
  }

  /** Retire both the bytes and the old writer's media-clear watermark. */
  retirePictures(roomId: string): void {
    this.roomPictures.get(roomId)?.pictures.close();
    this.roomPictures.delete(roomId);
  }

  private updatePictures(rooms: readonly ChannelRoom[], waiting?: ReadonlySet<string>): void {
    for (const [roomId, held] of this.roomPictures) {
      const room = roomsById(rooms).get(roomId), lineage = room?.historyLineage;
      // Keep the pictures already shown with a room while its writer has yet to answer.
      const shown = room ? !refusesReading(room) : waiting?.has(roomId);
      if (!shown || lineage && held.lineage && lineage !== held.lineage) this.retirePictures(roomId);
      else held.lineage = lineage ?? held.lineage;
    }
  }

  originalAvailability(key: ChannelFileKey, attachment: ChannelAttachment): boolean | undefined {
    if (this.messageRemoved(key) || !this.matchesRead(key, attachment)) return undefined;
    const room = this.rooms.find(room => room.id === key.roomId);
    if (!room || !can(room, "read")) return undefined;
    const id = fileKeyString(key), source = this.sources.get(id);
    if (source && sameContent(source.attachment, attachment)) return true;
    return this.availability.current(key, room);
  }

  hasSavedCopy(key: ChannelFileKey, attachment: ChannelAttachment): boolean {
    return this.savedReceipts.get(fileKeyString(key))?.sha256 === attachment.sha256.toLowerCase();
  }
  async revealSavedCopy(key: ChannelFileKey, attachment: ChannelAttachment, surface: Element): Promise<void> {
    const id = fileKeyString(key), entry = this.savedReceipts.get(id), store = this.store;
    const view = attachmentDownloadDocument(surface.ownerDocument)?.defaultView;
    if (!entry || !store || !this.hasSavedCopy(key, attachment) || !view?.piikRevealDownload) return;
    const previous = this.downloads.get(id);
    const result = await view.piikRevealDownload(entry.receipt);
    if (result === "cancelled") return;
    if (this.store !== store || this.savedReceipts.get(id) !== entry) return;
    if (result === "unavailable") this.savedReceipts.delete(id);
    if (this.downloads.get(id) === previous && !previous?.status.busy && !isNativeSavePending(previous?.status.outcome)) {
      if (result === "revealed") {
        if (previous?.status.error === "reveal_saved_copy_failed") previous.status = { ...previous.status, error: null };
      } else {
        const status = { busy: false, error: result === "failed" ? "reveal_saved_copy_failed" : "saved_copy_missing" };
        if (previous && sameContent(previous.attachment, attachment)) previous.status = status;
        else this.downloads.set(id, { key, attachment, controller: new AbortController(), promise: Promise.resolve(), status });
      }
    }
    this.changed();
    if (result === "unavailable") await store.forgetReceipt(entry);
  }
  diagnosticState() {
    return [...this.sinks.values()].filter(entry => entry.progress).map(({ key, consumers, progress }) => ({
      ...key, consumers: consumers.size, progress,
    }));
  }
  progress = (key: ChannelFileKey): AttachmentProgress | null => this.sinks.get(fileKeyString(key))?.progress ?? null;
  private changed() { for (const listener of this.listeners) listener(); }
  private async module(): Promise<Hosting> { const module = await loadRoomHosting(); await module.initializeRuntime(); return module; }
  limits = async (): Promise<AttachmentLimits> => {
    const module = await this.module();
    return attachmentLimitsSchema.parse(JSON.parse(module.attachment_limits()));
  };

  /** A returning writer hands each unfinished download the remainder of its own wait.
   * A second handoff can introduce new downloads without extending earlier ones. */
  advanceRecovery(now: number, answered?: ReadonlyMap<string, number>): number {
    let next = Infinity;
    for (const entry of this.sinks.values()) {
      const held = entry.suspended;
      if (!held || !entry.progress || !entry.consumers.size) continue;
      const due = held.due ??= answered?.get(entry.key.roomId);
      if (due === undefined) continue;
      if (due <= now) {
        // An accepted request can still be awaiting its first plan.
        const active = held.requested && this.ownsRoomBinding(entry.key.roomId, held.requested);
        void this.stopSink(entry, new Error("file_transfer_interrupted"), !!active);
        continue;
      }
      next = Math.min(next, due);
    }
    return next;
  }

  expireRoomRecovery(rooms: ReadonlySet<string>): void {
    for (const entry of this.sinks.values()) {
      if (entry.suspended && entry.progress && rooms.has(entry.key.roomId))
        void this.stopSink(entry, new Error("file_transfer_interrupted"), false);
    }
    for (const id of rooms) if (!roomsById(this.rooms).has(id)) this.retirePictures(id);
  }

  update(sessionId: string, scope: FileScope, plans: ChannelFilePlan[], rooms: ChannelRoom[], recovery?: FileRecovery): void {
    const samePerson = !this.scope || (this.scope.domainId === scope.domainId && this.scope.userId === scope.userId);
    if (!samePerson || (this.sessionId && this.sessionId !== sessionId)) this.reset(samePerson);
    this.sessionId = sessionId;
    const opening = !this.store;
    this.scope = scope;
    const store = this.store ??= new FileStore(scope);
    const previous = this.rooms;
    const authorized = new Set(rooms.filter(room => can(room, "read")).map(room => room.id));
    plans = plans.filter(plan => authorized.has(plan.roomId) && !this.messageRemoved(plan));
    this.rooms = rooms; this.plans = plans;
    this.updatePictures(rooms, recovery?.waiting);
    let changed = this.availability.update(scope, previous);
    // Room recovery alone decides how long a room whose writer left is awaited. Until then nothing here is given up.
    const awaited = (roomId: string) => !!recovery?.waiting?.has(roomId);
    // Suspend before the byte engine observes a missing plan; restart after the verified plan.
    const restart: PendingSink[] = [];
    for (const [id, entry] of this.sinks) {
      // The temporary file of a finished download lives as long as the source read from it, below.
      if (!entry.progress && !entry.clearing && this.sources.has(id)) continue;
      const { key, copy } = entry;
      const room = rooms.find(r => r.id === key.roomId);
      const pending = room && (!room.available || room.unanswered || !room.historyLineage);
      const lost = recovery?.changes?.has(key.roomId) || awaited(key.roomId);
      // A disconnected writer keeps its delivery and can resume it.
      const retired = !room || !room.available && !room.delivery && !awaited(key.roomId)
        || copy && (room.creatorId !== copy.creator || room.historyLineage && room.historyLineage !== copy.lineage);
      if (retired || this.messageRemoved(key)) {
        void this.stopSink(entry, new Error("room_unavailable"), false);
        changed = true;
        continue;
      }
      const plan = this.filePlan(key);
      if (plan && !sameContent(plan.attachment, entry.attachment)) {
        void this.stopSink(entry, new Error("attachment_unavailable"), false);
        continue;
      }
      if (entry.progress?.state === "finishing") {
        // A verified file still being stored shares the room wait, but needs no more reads.
        if (awaited(key.roomId)) {
          entry.suspended ??= {};
          continue;
        }
        entry.suspended = undefined;
      } else if (lost && entry.progress && !entry.suspended && !plan?.receiving) {
        this.delivery.suspendDownload?.(key);
        entry.receive = undefined;
        entry.suspended = {};
      }
      if (entry.suspended) {
        const disconnected = room.offlineReason === "disconnected" && !room.available && entry.suspended.due !== undefined
          && !!entry.suspended.requested && room.delivery?.bindingId === entry.suspended.requested;
        if (disconnected || pending && awaited(key.roomId) && (!room.available || room.unanswered || can(room, "read"))) {
          entry.receive = undefined;
        } else if (copy && room.available && !room.unanswered && room.delivery && can(room, "read")
          && room.historyLineage === copy.lineage && this.matchesRead(key, entry.attachment)) {
          if (plan?.receiving) {
            entry.suspended = undefined;
            entry.receive = undefined;
            restart.push(entry);
          } else {
            this.requestReceive(entry);
          }
        } else {
          void this.stopSink(entry, new Error("room_unavailable"), false);
          changed = true;
          continue;
        }
      } else if (!authorized.has(key.roomId) && !awaited(key.roomId)) {
        void this.stopSink(entry, new Error("room_unavailable"));
        changed = true;
        continue;
      }
      if (!entry.progress || entry.progress.state === "finishing") continue;
      const state = this.transferState(plan, entry.progress.received);
      if (state !== entry.progress.state) { entry.progress = { ...entry.progress, state }; changed = true; }
    }
    this.delivery.setFiles(plans);
    for (const entry of restart) {
      const { key } = entry;
      const generation = entry.receive = Symbol();
      const current = () => this.sinks.get(fileKeyString(key)) === entry && entry.receive === generation
        && !entry.suspended && !!this.filePlan(key)?.receiving;
      void this.delivery.startDownload(key, current).catch(error => {
        if (current()) void this.stopSink(entry, errorOf(error));
      });
    }
    for (const [id, download] of this.downloads) {
      if (authorized.has(download.key.roomId) || awaited(download.key.roomId) || this.sinks.get(id)?.suspended) continue;
      this.downloads.delete(id);
      download.controller.abort();
      changed = true;
    }
    for (const [id, source] of this.sources) {
      if (!authorized.has(source.key.roomId)) {
        // A listed private room has no read permission until the writer answers.
        if (rooms.some(room => room.id === source.key.roomId && room.available && !room.unanswered)) this.sources.delete(id);
        changed = true;
      } else if (!this.matchesPlan(source)) this.withdraw(source, true);
      else if (this.uploaderCopy(source)) {
        // A public summary can carry read and the new binding before the writer answers.
        const before = previous.find(room => room.id === source.key.roomId);
        const room = rooms.find(room => room.id === source.key.roomId);
        if (before?.available && can(before, "read") && !before.historyLineage && room?.historyLineage
          && before.delivery?.bindingId === room.delivery?.bindingId) this.reofferKey(source.key);
      }
    }
    for (const [id, entry] of this.sinks) {
      if (!entry.progress && !entry.clearing && !this.sources.has(id)) void this.stopSink(entry, new Error("room_unavailable"), false);
    }
    for (const [id, { key }] of this.savedReceipts) {
      if (!authorized.has(key.roomId)) {
        this.savedReceipts.delete(id); changed = true;
      }
    }
    if (changed) this.changed();
    const cacheRooms = rooms.filter(room => can(room, "read") && (opening || !previous.some(old => old.id === room.id && can(old, "read")))).map(room => room.id);
    if (cacheRooms.length) {
      const revision = this.cacheRevision;
      let receiptsLoaded: Promise<void> | undefined;
      if (typeof window !== "undefined" && typeof window.piikRevealDownload === "function") {
        receiptsLoaded = store.receipts(cacheRooms).then(entries => {
          if (this.store !== store) return;
          let changed = false;
          for (const entry of entries) {
            const { key } = entry, id = fileKeyString(key);
            if (this.messageRemoved(key) || this.savedReceipts.has(id)
              || !readableRoom(this.rooms, key.roomId)) continue;
            this.savedReceipts.set(id, entry); changed = true;
          }
          if (changed) this.changed();
        }).catch(() => {});
      }
      void this.listCachedFiles(store, scope, cacheRooms).then(async files => {
        // A rejected offer can retire the saved receipt as soon as a source is installed.
        if (receiptsLoaded) await receiptsLoaded;
        if (this.store !== store) return;
        for (const { key, attachment, file, authorId } of files) if (this.cacheReadable(scope, key, revision)
          && (this.cacheClears.get(cacheRoom(scope, key.roomId))?.revision ?? 0) <= revision
          && !this.messageRemoved(key) && readableRoom(this.rooms, key.roomId) && !this.sources.has(fileKeyString(key))) {
          this.installSource({ key, attachment, file, authorId, status: idle, storage: "retained" });
        }
      }).catch(() => {});
    }
    for (const room of rooms) if (can(room, "read") && room.available && !previous.some(old => old.id === room.id
      && old.available && can(old, "read") && old.delivery?.bindingId === room.delivery?.bindingId)) this.resume(room.id);
  }
  private filePlan(key: ChannelFileKey): ChannelFilePlan | undefined {
    return this.plans.find(plan => plan.roomId === key.roomId && plan.messageSeq === key.messageSeq && plan.attachment.id === key.attachmentId);
  }

  /** A written byte is evidence that bytes arrive; the plan and the upstream's lane say whether more can. */
  private transferState(plan: ChannelFilePlan | undefined, received: number): AttachmentProgress["state"] {
    if (!plan?.sourceId) return "waiting-source";
    if (!plan.upstream || !this.fileDataReady(plan.upstream, plan.roomId)) return "connecting";
    return received > 0 ? "receiving" : "waiting";
  }

  private matchesPlan(source: Pick<Source, "key" | "attachment">): boolean {
    const plan = this.filePlan(source.key);
    return !plan || sameContent(source.attachment, plan.attachment);
  }
  private listCachedFiles(store: FileStore, scope: FileScope, roomIds?: string[]): Promise<RetainedFile[]> {
    const clears = roomIds ? roomIds.map(roomId => this.cacheClears.get(cacheRoom(scope, roomId))) : [...this.cacheClears.values()];
    const clearing = clears.flatMap(clear => clear?.pending ?? []);
    return clearing.length ? Promise.allSettled(clearing).then(() => store.list(roomIds)) : store.list(roomIds);
  }
  private cacheReadable(scope: FileScope, key: ChannelFileKey, revision: number): boolean {
    const clear = this.retainedClears.get(cacheRoom(scope, key.roomId));
    return !clear || key.messageSeq > clear.throughSeq || (!clear.pending && clear.revision <= revision);
  }

  async clearRetainedFor(roomId: string, lineage: string, throughSeq: number): Promise<void> {
    const store = this.store, scope = this.scope;
    const current = () => this.store === store && readableRoom(this.rooms, roomId)?.historyLineage === lineage;
    if (!scope || !store || !current()) throw new Error("room_unavailable");
    const id = cacheRoom(scope, roomId), previous = this.retainedClears.get(id);
    if (previous?.pending) {
      await previous.pending;
      if (!current()) throw new Error("room_unavailable");
      return this.clearRetainedFor(roomId, lineage, throughSeq);
    }
    const clear: CacheClear & { throughSeq: number } = { throughSeq, revision: ++this.cacheRevision };
    this.retainedClears.set(id, clear);
    const matches = (key: ChannelFileKey) => key.roomId === roomId && key.messageSeq <= throughSeq;
    clear.pending = store.clearRetained(roomId, throughSeq, current).then(async () => {
      if (!current()) throw new Error("room_unavailable");
      for (const source of this.sources.values()) {
        if (!matches(source.key)) continue;
        this.releaseCachedSource(source);
      }
      await this.clearSinks(entry => matches(entry.key));
    }, error => {
      if (this.retainedClears.get(id) === clear) {
        if (previous) this.retainedClears.set(id, previous);
        else this.retainedClears.delete(id);
      }
      throw error;
    }).finally(() => { clear.pending = undefined; });
    return clear.pending;
  }

  /** What this device keeps for each room that has any, whether or not the room can still be read. */
  async roomCaches(): Promise<RoomCache[]> {
    const store = this.store, scope = this.scope;
    if (!store || !scope) return [];
    const caches = new Map<string, RoomCache>();
    const cached = await this.listCachedFiles(store, scope);
    // A received file the cache did not take stays in the temporary folder for this session.
    const temporary = [...this.sinks.keys()].flatMap(id => {
      const source = this.sources.get(id);
      return source?.storage === "session-cache" && !source.selectedFile ? [source] : [];
    });
    for (const { key: { roomId }, file } of [...cached, ...temporary]) {
      const { files, bytes } = caches.get(roomId) ?? { files: 0, bytes: 0 };
      caches.set(roomId, { roomId, files: files + 1, bytes: bytes + file.size });
    }
    return [...caches.values()];
  }

  get cacheLifetime(): AbortSignal { return this.lifetime.signal; }

  async clearLocalCache(roomId: string, owner = this.cacheLifetime): Promise<void> {
    if (owner !== this.cacheLifetime || owner.aborted) throw new Error("disconnected");
    const store = this.store, scope = this.scope;
    if (!store || !scope) throw new Error("disconnected");
    const id = cacheRoom(scope, roomId), previous = this.cacheClears.get(id);
    if (previous?.pending) return previous.pending;
    const clear: CacheClear = { revision: ++this.cacheRevision };
    this.cacheClears.set(id, clear);
    clear.pending = store.clearRetained(roomId).then(async () => {
      if (!this.scope || cacheRoom(this.scope, roomId) !== id) return;
      for (const source of this.sources.values()) {
        if (source.key.roomId === roomId && source.storage !== "restored") this.releaseCachedSource(source);
      }
      await this.clearSinks(entry => entry.key.roomId === roomId && !entry.progress);
    }, error => {
      if (previous) this.cacheClears.set(id, previous);
      else this.cacheClears.delete(id);
      throw error;
    }).finally(() => { clear.pending = undefined; });
    return clear.pending;
  }
  private async clearSinks(matches: (entry: PendingSink) => boolean): Promise<void> {
    const disposals = [];
    for (const entry of this.sinks.values()) {
      if (matches(entry)) disposals.push(this.stopSink(entry, "clear"));
    }
    this.changed();
    const results = await Promise.allSettled(disposals);
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }

  removeMessages(roomId: string, removed: (seq: number) => boolean): void {
    const matches = (key: Pick<ChannelFileKey, "roomId" | "messageSeq">) => key.roomId === roomId && removed(key.messageSeq);
    this.plans = this.plans.filter(plan => !matches(plan));
    for (const [id, entry] of this.savedReceipts) if (matches(entry.key)) this.savedReceipts.delete(id);
    for (const [id, source] of this.sources) if (matches(source.key)) this.sources.delete(id);
    for (const [id, download] of this.downloads) {
      if (!matches(download.key)) continue;
      download.controller.abort();
      this.downloads.delete(id);
    }
    for (const entry of this.sinks.values()) {
      if (matches(entry.key)) void this.stopSink(entry, new Error("attachment_unavailable"));
    }
    this.delivery.setFiles(this.plans);
    void this.store?.removeMessages(roomId, removed).catch(() => {});
    this.changed();
  }
  private releaseCachedSource(source: Source): void {
    if (source.selectedFile) {
      source.file = source.selectedFile;
      source.storage = "original";
    } else if (source.storage !== "original") this.withdraw(source, false);
  }
  private withdraw(source: Source, removeStored = source.storage === "retained"): void {
    const key = source.key;
    if (this.sources.get(fileKeyString(key)) !== source) return;
    this.sources.delete(fileKeyString(key));
    if (source.offer) void this.command({ type: "file_offer", ...key, sha256: source.attachment.sha256, available: false }).catch(() => {});
    if (removeStored) void this.store?.remove(key, source.attachment).catch(() => {});
    this.changed();
  }
  private async retain({ key, attachment, file, authorId }: RetainedFile, ownsFile: () => boolean): Promise<File | null> {
    const store = this.store, scope = this.scope;
    if (!store || !scope) return null;
    const revision = this.cacheRevision;
    const id = cacheRoom(scope, key.roomId), clear = this.cacheClears.get(id);
    if (clear?.pending) return null;
    const allowed = () => this.store === store && this.cacheClears.get(id) === clear
      && this.cacheReadable(scope, key, revision) && ownsFile()
      && !!readableRoom(this.rooms, key.roomId)
      && !this.messageRemoved(key) && this.matchesPlan({ key, attachment });
    try {
      const limits: FileRetentionLimits = await this.limits();
      if (!allowed()) return null;
      const retained = await store.retain({ key, attachment, file, authorId }, limits, allowed);
      if (this.messageRemoved(key)) { await store.remove(key, attachment); return null; }
      if (this.store !== store) return null;
      for (const key of retained.evicted) {
        const source = this.sources.get(fileKeyString(key));
        if (source?.storage === "retained") this.releaseCachedSource(source);
      }
      return allowed() ? retained.file : null;
    } catch { return null; } // Optional retention cannot fail a confirmed send/download.
  }
  async retained(roomId: string): Promise<RetainedFile[]> {
    const store = this.store, scope = this.scope, lifetime = this.lifetime;
    if (!store || !scope || !readableRoom(this.rooms, roomId)) return [];
    const revision = this.cacheRevision;
    const files = await this.listCachedFiles(store, scope, [roomId]);
    if (this.store !== store || this.lifetime !== lifetime || lifetime.signal.aborted
      || !readableRoom(this.rooms, roomId)) return [];
    const fresh = (this.cacheClears.get(cacheRoom(scope, roomId))?.revision ?? 0) <= revision;
    const available = new Map((fresh ? files : []).filter(file => file.key.roomId === roomId && this.cacheReadable(scope, file.key, revision) && !this.messageRemoved(file.key)).map(file => [fileKeyString(file.key), file]));
    for (const { key, attachment, file, storage } of this.sources.values()) {
      if (key.roomId === roomId && (storage === "original" || this.cacheReadable(scope, key, this.cacheRevision)) && !this.cacheClears.get(cacheRoom(scope, roomId))?.pending) available.set(fileKeyString(key), { key, attachment, file });
    }
    return [...available.values()].map(({ key, attachment, file }) => ({ key, attachment, file }));
  }
  /** Called after authority commit with archive-verified bytes; cache failure keeps live sources. */
  async restoreRetained(roomId: string, files: RetainedFile[]): Promise<boolean> {
    const store = this.store, lifetime = this.lifetime, scope = this.scope, revision = this.cacheRevision;
    const current = () => this.store === store && this.lifetime === lifetime && !lifetime.signal.aborted
      && !!readableRoom(this.rooms, roomId);
    if (!store || !scope || !current() || files.some(file => file.key.roomId !== roomId)) return false;
    let saved = true;
    for (const { key, attachment, file, authorId } of files) {
      if (!current()) return false;
      if (!this.cacheReadable(scope, key, revision) || this.messageRemoved(key)) { saved = false; continue; }
      const previous = this.sources.get(fileKeyString(key));
      const selectedFile = previous && sameContent(previous.attachment, attachment) ? previous.selectedFile : undefined;
      const source: Source = { key, attachment, file, authorId, selectedFile, status: idle, storage: "restored" };
      this.installSource(source);
      const retained = await this.retain(source, () => this.sources.get(fileKeyString(key)) === source);
      if (!current()) return false;
      if (this.sources.get(fileKeyString(key)) !== source) { saved = false; continue; }
      if (retained) { source.file = retained; source.storage = "retained"; }
      else saved = false;
    }
    return saved && files.every(({ key }) => this.sources.get(fileKeyString(key))?.storage === "retained");
  }
  resume(roomId?: string): void {
    for (const source of this.sources.values()) if (!roomId || source.key.roomId === roomId) this.reofferKey(source.key);
    const receiving = new Map<string, ChannelFileKey>();
    for (const plan of this.plans) {
      if (!plan.receiving || (roomId && plan.roomId !== roomId)) continue;
      const key = { roomId: plan.roomId, messageSeq: plan.messageSeq, attachmentId: plan.attachment.id };
      receiving.set(fileKeyString(key), key);
    }
    for (const [id, entry] of this.sinks) {
      if (!entry.consumers.size || (roomId && entry.key.roomId !== roomId)) continue;
      if (!receiving.delete(id) && entry.progress && entry.progress.state !== "finishing") this.requestReceive(entry);
    }
    for (const key of receiving.values()) {
      void this.command({ type: "file_receive", ...key, enabled: false }).catch(() => {});
    }
  }
  private ownsRoomBinding(roomId: string, bindingId: string | undefined): boolean {
    const room = readableRoom(this.rooms, roomId);
    return !!room?.available && room.delivery?.bindingId === bindingId;
  }
  private requestReceive(entry: PendingSink): void {
    const { key } = entry, id = fileKeyString(key);
    const room = this.rooms.find(room => room.id === key.roomId);
    const bindingId = room?.delivery?.bindingId;
    if (entry.suspended) {
      if (!bindingId || !room?.available || room.unanswered || !can(room, "read") || !entry.copy
        || room.historyLineage !== entry.copy.lineage || room.creatorId !== entry.copy.creator) return;
      if (entry.suspended.requested === bindingId) return;
      entry.suspended.requested = bindingId;
    }
    const request = entry.receive = Symbol();
    const current = () => this.sinks.get(id) === entry && entry.receive === request && !entry.clearing
      && entry.consumers.size > 0 && this.ownsRoomBinding(key.roomId, bindingId);
    void entry.ready.then(async () => {
      if (!current()) return;
      if (entry.suspended && (this.messageRemoved(key) || !this.matchesRead(key, entry.attachment))) {
        await this.stopSink(entry, new Error("attachment_unavailable"), false);
        return;
      }
      try { await this.command({ type: "file_receive", ...key, enabled: true }); }
      catch (error) {
        if (current()) await this.stopSink(entry, errorOf(error));
      }
    }, () => this.stopSink(entry, "released")); // Local storage errors are delivered to the sink's consumers.
  }
  private installSource(source: Source): void {
    const id = fileKeyString(source.key), download = this.downloads.get(id);
    // A confirmed send or restored original supersedes transfers for the previous content.
    // A retained cache candidate still awaits the writer's verification.
    if (source.storage === "original" || source.storage === "restored") {
      if (download && !sameContent(download.attachment, source.attachment)) {
        this.downloads.delete(id);
        download.controller.abort();
      }
      const sink = this.sinks.get(id);
      if (sink && !sameContent(sink.attachment, source.attachment)) void this.stopSink(sink, new Error("attachment_unavailable"));
    }
    this.sources.set(id, source);
    this.reofferKey(source.key);
    this.changed();
  }
  private uploaderCopy(source: Source): boolean {
    return !!source.authorId && source.authorId === this.scope?.userId;
  }
  private canSupply(source: Source, room: ChannelRoom): boolean {
    if (!this.uploaderCopy(source) || room.unanswered || !can(room, "read")) return false;
    const plan = this.filePlan(source.key);
    if (plan && plan.authorId !== source.authorId) return false;
    const copy = source.copy;
    if (!copy) return true;
    if (room.creatorId !== copy.creator) return false;
    // A disconnected writer can still project the same binding and its existing file plan.
    return room.historyLineage === copy.lineage || !room.available && !room.historyLineage && !!plan
      && !!copy.bindingId && room.delivery?.bindingId === copy.bindingId;
  }
  private reofferKey(key: ChannelFileKey) {
    if (this.messageRemoved(key)) return;
    const id = fileKeyString(key), source = this.sources.get(id);
    if (source && !this.matchesPlan(source)) { this.withdraw(source, true); return; }
    const room = this.rooms.find(room => room.id === key.roomId);
    if (!source || !room?.available || !this.canSupply(source, room) || !this.matchesRead(key, source.attachment)) return;
    const bindingId = room.delivery?.bindingId;
    if (room.historyLineage) source.copy = { creator: room.creatorId, lineage: room.historyLineage, bindingId };
    const offer = source.offer = this.command({ type: "file_offer", ...key, sha256: source.attachment.sha256, available: true });
    const current = () => this.sources.get(id) === source && source.offer === offer
      && this.rooms.some(value => value.id === key.roomId && value.available && value.delivery?.bindingId === bindingId && this.canSupply(source, value));
    void offer.then(() => {
      if (current()) { source.status = idle; this.changed(); }
    }).catch(error => {
      if (!current()) return;
      if (source.storage === "retained" && errorOf(error).message === "attachment_unavailable") {
        this.sources.delete(id);
        if (this.hasSavedCopy(key, source.attachment)) this.savedReceipts.delete(id);
        void this.store?.remove(key, source.attachment, { forgetReceipt: true }).catch(() => {});
      } else source.status = { busy: false, error: "file_offer_failed" };
      this.changed();
    });
  }

  async describe(files: DraftFile[], signal?: AbortSignal, onProgress?: (percent: number) => void): Promise<PreparedFile[]> {
    const lifetime = this.lifetime;
    const preparation = signal ? anySignal([signal, lifetime.signal]) : lifetime.signal;
    preparation.throwIfAborted();
    const module = await abortable(this.module(), preparation);
    preparation.throwIfAborted();
    const limits = attachmentLimitsSchema.parse(JSON.parse(module.attachment_limits()));
    // Validate upload metadata before reading and hashing the files.
    if (files.some(entry => attachmentNameTooLong(entry.file))) throw new Error("invalid_attachments");
    const prepared: PreparedFile[] = [];
    let inlineBytes = 0;
    const totalBytes = files.reduce((total, entry) => total + entry.file.size, 0);
    let hashedBytes = 0, reportedPercent = 0;
    const mediaTypes: string[] = [];
    let remainingImages = 0;
    for (const { file } of files) {
      const bytes = await readDraft(file, 0, 12);
      preparation.throwIfAborted();
      const detected = module.attachment_media_type(bytes);
      if (canPreviewImage(detected)) {
        mediaTypes.push(detected);
        remainingImages++;
      } else {
        const declared = attachmentMediaTypeSchema.safeParse(file.type.split(";", 1)[0].trim());
        mediaTypes.push(declared.success && !canPreviewImage(declared.data) ? declared.data : "application/octet-stream");
      }
    }
    for (const [index, entry] of files.entries()) {
      let hash: AttachmentHash | null = new module.AttachmentHash();
      try {
        for (let offset = 0; offset < entry.file.size; offset += 65536) {
          preparation.throwIfAborted();
          const bytes = await readDraft(entry.file, offset, offset + 65536);
          preparation.throwIfAborted(); hash.update(bytes);
          if (onProgress) {
            hashedBytes += bytes.byteLength;
            // Leave room for image renditions and metadata after the original bytes are hashed.
            const percent = Math.min(99, Math.floor(hashedBytes / totalBytes * 100));
            if (percent !== reportedPercent) {
              reportedPercent = percent;
              onProgress(percent);
            }
          }
        }
        const finished = hash; hash = null;
        const sha256 = finished.finish();
        const mediaType = mediaTypes[index];
        preparation.throwIfAborted();
        let inlineImage: ImageRendition | undefined;
        if (canPreviewImage(mediaType)) {
          const budget = Math.floor((limits.maxInlineImageBytes - inlineBytes) / remainingImages--);
          inlineImage = await prepareInlineImage(entry.file, mediaType, budget, limits.maxInlineImageEdge, preparation);
          preparation.throwIfAborted();
          if (inlineImage) inlineBytes += Math.floor(inlineImage.data.length / 4) * 3 - (inlineImage.data.endsWith("==") ? 2 : inlineImage.data.endsWith("=") ? 1 : 0);
        }
        prepared.push({ ...entry, attachment: attachmentSchema.parse({ id: entry.id, name: entry.file.name, size: entry.file.size, mediaType, sha256 }),
          ...(inlineImage !== undefined ? { inlineImage } : {}) });
      } finally { hash?.free(); }
    }
    return prepared;
  }
  confirmed(roomId: string, message: ChannelMessage, files: PreparedFile[]): void {
    for (const attachment of message.attachments) {
      const selected = files.find(file => file.attachment.id === attachment.id && sameContent(file.attachment, attachment));
      if (!selected) continue;
      const key = { roomId, messageSeq: message.seq, attachmentId: attachment.id };
      const source: Source = { key, attachment, authorId: message.userId, file: selected.file, selectedFile: selected.file, status: idle, storage: "original" };
      this.installSource(source);
      void this.retain(source, () => this.sources.get(fileKeyString(key)) === source).then(copy => {
        // The page keeps its live offer even if this saved copy is later evicted.
        if (copy && this.sources.get(fileKeyString(key)) === source) {
          source.file = copy;
          source.storage = "session-cache";
        }
      });
    }
  }
  /** A lane of the pair opened or closed: the progress of the files it supplies says so. */
  peerState(peer: string): void {
    for (const plan of this.plans.filter(plan => plan.upstream === peer)) {
      const entry = this.sinks.get(fileKeyString({ roomId: plan.roomId, messageSeq: plan.messageSeq, attachmentId: plan.attachment.id }));
      if (!entry?.progress || entry.progress.state === "finishing") continue;
      const state = this.transferState(plan, entry.progress.received);
      if (state !== entry.progress.state) { entry.progress = { ...entry.progress, state }; this.changed(); }
    }
  }
  private matchesRead(key: ChannelFileKey, attachment: ChannelAttachment): boolean {
    if (!this.matchesPlan({ key, attachment })) return false;
    const message = this.confirmedMessage?.(key);
    if (message) return message.attachments.some(file => file.id === key.attachmentId && sameContent(file, attachment));
    const id = fileKeyString(key), local = this.sources.get(id) ?? this.sinks.get(id);
    return !local || sameContent(local.attachment, attachment);
  }
  download(key: ChannelFileKey, attachment: ChannelAttachment, surface?: Element): Promise<void> {
    if (!this.matchesRead(key, attachment)) return Promise.reject(new Error("attachment_unavailable"));
    const id = fileKeyString(key), previous = this.downloads.get(id), store = this.store, scope = this.scope;
    if (previous && sameContent(previous.attachment, attachment) && !previous.controller.signal.aborted
      && (previous.status.busy || isNativeSavePending(previous.status.outcome))) return previous.promise;
    previous?.controller.abort();
    const download: Download = { key, attachment, controller: new AbortController(), promise: Promise.resolve(), status: { busy: true, error: null } };
    this.downloads.set(id, download); this.changed();
    download.promise = this.content(key, attachment, download.controller.signal).then(file => {
      download.controller.signal.throwIfAborted();
      const rememberSaved = store && scope ? (receipt: string) => {
        if (this.store !== store || this.downloads.get(id) !== download || download.controller.signal.aborted
          || this.messageRemoved(key) || !readableRoom(this.rooms, key.roomId)) return;
        const entry = { key, sha256: attachment.sha256.toLowerCase(), receipt };
        this.savedReceipts.set(id, entry);
        void store.saveReceipt(entry, () => this.savedReceipts.get(id) === entry).catch(() => {
          if (this.savedReceipts.get(id) !== entry || this.downloads.get(id) !== download) return;
          download.status = { ...download.status, error: "saved_receipt_not_stored" };
          this.changed();
        });
      } : undefined;
      downloadBlob(file, attachment.name, { document: attachmentDownloadDocument(surface?.ownerDocument), signal: download.controller.signal, rememberSaved, outcome: outcome => {
        if (this.downloads.get(id) !== download) return;
        download.status = { busy: false, error: outcome === "failed" ? "download_failed" : null, outcome,
          saveProgress: outcome === "started" ? download.status.saveProgress : undefined };
        this.changed();
      }, progress: saveProgress => {
        if (this.downloads.get(id) !== download) return;
        download.status = { busy: false, error: null, outcome: "started", saveProgress };
        this.changed();
      } });
    })
      .catch(error => {
        if (this.downloads.get(id) === download && !download.controller.signal.aborted) {
          download.status = { busy: false, error: errorOf(error).message };
          this.changed();
        }
        throw error;
      });
    return download.promise;
  }
  cancelDownload(key: ChannelFileKey): void {
    const download = this.downloads.get(fileKeyString(key));
    if (!download?.status.busy) return;
    download.status = { busy: false, error: null, outcome: "cancelled" };
    download.controller.abort();
    this.changed();
  }
  async content(key: ChannelFileKey, attachment: ChannelAttachment, signal: AbortSignal): Promise<File> {
    signal.throwIfAborted();
    if (this.messageRemoved(key)) throw new Error("attachment_unavailable");
    if (this.sessionId && !readableRoom(this.rooms, key.roomId)) throw new Error("room_unavailable");
    if (!this.matchesRead(key, attachment)) throw new Error("attachment_unavailable");
    const id = fileKeyString(key), source = this.sources.get(id);
    if (source && sameContent(source.attachment, attachment)) return source.file;
    if (!this.sessionId) throw new Error("disconnected");
    if (this.scope && !this.cacheReadable(this.scope, key, this.cacheRevision)) throw new Error("attachment_unavailable");
    const room = this.rooms.find(room => room.id === key.roomId);
    if (!room || !can(room, "read")) throw new Error("room_unavailable");
    if (source && room.available) this.withdraw(source, true);
    let entry = this.sinks.get(id);
    if (entry?.clearing) throw new Error("attachment_unavailable");
    if (entry && !sameContent(entry.attachment, attachment)) {
      void this.stopSink(entry, new Error("attachment_unavailable"));
      entry = undefined;
    }
    if (!entry) {
      if (!room.available) throw new Error("room_host_offline");
      const consumers = new Set<symbol>();
      const plan = this.filePlan(key);
      entry = { key, attachment, consumers, ready: this.createSink(key, consumers),
        copy: room.historyLineage ? { creator: room.creatorId, lineage: room.historyLineage } : undefined,
        progress: { received: 0, total: attachment.size, state: plan ? this.transferState(plan, 0) : "waiting" } };
      this.sinks.set(id, entry);
      const finish = debugOperation("files", "receive", { ...key, size: attachment.size });
      void entry.ready.then(sink => sink.promise).then(
        file => finish("completed", { ...key, bytes: file.size }),
        error => finish(error instanceof DOMException && error.name === "AbortError" ? "cancelled" : "failed", key, error),
      );
      this.requestReceive(entry);
    }
    const active = entry, consumer = Symbol();
    active.consumers.add(consumer); this.changed();
    return new Promise<File>((resolve, reject) => {
      const cleanup = () => { signal.removeEventListener("abort", cancel); active.consumers.delete(consumer); };
      const cancel = () => {
        cleanup(); reject(aborted());
        if (!active.consumers.size) void this.stopSink(active, aborted());
      };
      signal.addEventListener("abort", cancel, { once: true });
      active.ready.then(sink => sink.promise).then(file => { cleanup(); resolve(file); }, error => { cleanup(); reject(error); });
      if (signal.aborted) cancel();
    });
  }
  private async createSink(key: ChannelFileKey, consumers: Set<symbol>): Promise<Sink> {
    const lifetime = this.lifetime;
    const storage = this.transferStorage ??= openTransferStorage();
    const { directory } = await storage.catch(error => {
      if (this.transferStorage === storage) this.transferStorage = undefined;
      return throwStorageError(error, "file_storage_unavailable");
    });
    lifetime.signal.throwIfAborted();
    const name = crypto.randomUUID(), file = await directory.getFileHandle(name, { create: true }).catch(throwStorageError);
    let writer: FileSystemWritableFileStream;
    try { writer = await file.createWritable(); }
    catch (error) { await directory.removeEntry(name).catch(() => {}); throwStorageError(error); }
    let resolve!: (file: File) => void, reject!: (error: Error) => void;
    const promise = new Promise<File>((yes, no) => { resolve = yes; reject = no; });
    void promise.catch(() => {});
    const sink: Sink = { lifetime: new AbortController(), directory, name, file, writer, complete: false, tail: Promise.resolve(), promise, resolve, reject };
    if (lifetime.signal.aborted || !consumers.size || this.sinks.get(fileKeyString(key))?.consumers !== consumers) {
      await this.disposeSink(sink, aborted()); throw aborted();
    }
    try {
      await this.delivery.startDownload(key, () => {
        const current = this.sinks.get(fileKeyString(key));
        return current?.consumers === consumers && !current.suspended && !current.clearing;
      });
      return sink;
    } catch (error) {
      if (this.sinks.get(fileKeyString(key))?.consumers === consumers) this.delivery.cancelDownload(key);
      await this.disposeSink(sink, errorOf(error)); throw error;
    }
  }
  /** Reads a held file for the engine. A file this session can no longer read is withdrawn. */
  async read(key: ChannelFileKey, offset: number, length: number): Promise<Uint8Array> {
    const id = fileKeyString(key), source = this.sources.get(id);
    const room = this.rooms.find(room => room.id === key.roomId);
    if (!source || !room || !this.canSupply(source, room)) throw new Error("file_source_unavailable");
    const original = source.file;
    const read = async (file: File) => new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
    try { return await read(original); }
    catch (error) {
      if (source.selectedFile === original) source.selectedFile = undefined;
      // Retention can adopt a readable copy while the selected file's read is pending.
      if (this.sources.get(id) === source && source.file !== original) {
        try { return await read(source.file); } catch { /* Withdrawn below. */ }
      }
      debugError("files", "supply-failed", error, { ...key, storage: source.storage });
      this.withdraw(source);
      throw error;
    }
  }
  /** One write at a time, in file order; the sink answers with `written`, or fails and cancels the download. */
  write(key: ChannelFileKey, offset: number, bytes: Uint8Array<ArrayBuffer>): void {
    this.sinkWork(key, async (entry, sink) => {
      await sink.writer.write({ type: "write", position: offset, data: bytes }).catch(throwStorageError);
      sink.lifetime.signal.throwIfAborted();
      if (this.sinks.get(fileKeyString(key)) !== entry || !entry.progress) return;
      // Count the completed write even when the selected upstream is no longer live.
      const received = offset + bytes.length;
      const state = this.transferState(this.filePlan(key), received), now = performance.now();
      const due = state !== entry.progress.state || entry.announcedAt === undefined || now - entry.announcedAt >= PROGRESS_NOTICE_MS;
      entry.progress = { ...entry.progress, received, state };
      if (due) {
        entry.announcedAt = now;
        this.changed();
      }
      // A write already dispatched to this sink may settle once during suspension.
      // Cancellation and a new reader at the same offset must fence it out.
      await this.delivery.written(key, offset, bytes.length, () =>
        this.sinks.get(fileKeyString(key)) === entry && !!entry.progress && !sink.lifetime.signal.aborted);
    });
  }
  /** Emitted only after the shared Rust reader has verified the digest of every written byte. */
  complete(key: ChannelFileKey): void {
    this.sinkWork(key, async (entry, sink) => {
      entry.receive = undefined;
      entry.progress = { ...entry.progress!, state: "finishing" }; this.changed();
      await sink.writer.close().catch(throwStorageError); sink.lifetime.signal.throwIfAborted();
      const file = await sink.file.getFile();
      sink.lifetime.signal.throwIfAborted();
      if (this.sinks.get(fileKeyString(key)) !== entry) return;
      if (file.size !== entry.attachment.size) throw new Error("file_size_mismatch");
      sink.complete = true;
      const copy = { key, file, attachment: entry.attachment, authorId: this.filePlan(key)?.authorId };
      const retained = await this.retain(copy, () => this.sinks.get(fileKeyString(key)) === entry);
      sink.lifetime.signal.throwIfAborted();
      if (this.sinks.get(fileKeyString(key)) !== entry || entry.clearing || this.messageRemoved(key)) return;
      const readable = retained ?? file;
      entry.progress = null;
      this.installSource({ ...copy, file: readable, status: idle, storage: retained ? "retained" : "session-cache" });
      void this.command({ type: "file_receive", ...key, enabled: false }).catch(() => {}); sink.resolve(readable);
      if (retained) {
        try {
          await sink.directory.removeEntry(sink.name);
          await this.stopSink(entry, "released");
        }
        catch { /* The existing temporary owner retries cleanup on reset. */ }
      }
    });
  }
  failed(key: ChannelFileKey, code: string): void {
    const entry = this.sinks.get(fileKeyString(key));
    void entry?.ready.then(sink => {
      if (!entry.clearing && !sink.complete) return this.stopSink(entry, new Error(downloadFailures[code] ?? code));
    }).catch(() => {});
  }
  /** Queues work on the download's sink; a failure stops the sink, which cancels the download. */
  private sinkWork(key: ChannelFileKey, work: (entry: PendingSink, sink: Sink) => Promise<void>): void {
    const entry = this.sinks.get(fileKeyString(key));
    if (!entry) return;
    const sinkFailed = (error: unknown) => { void this.stopSink(entry, errorOf(error)); };
    void entry.ready.then(sink => {
      if (entry.clearing) return;
      sink.tail = sink.tail.then(async () => {
        if (this.sinks.get(fileKeyString(key)) !== entry || !entry.progress) return;
        sink.lifetime.signal.throwIfAborted();
        await work(entry, sink);
      }).catch(sinkFailed);
    }).catch(sinkFailed);
  }
  private async stopSink(entry: PendingSink, reason: Error | "clear" | "released", notify = true): Promise<void> {
    const { key } = entry, id = fileKeyString(key);
    if (this.sinks.get(id) !== entry) return;
    const clearFile = reason === "clear";
    if (clearFile) {
      entry.clearing = true;
      entry.progress = null;
    } else this.sinks.delete(id);
    const authorized = !!readableRoom(this.rooms, key.roomId);
    if (authorized) this.changed(); // Room loss and reset publish the whole update.
    if (reason === "released") return;
    this.delivery.cancelDownload(key);
    if (authorized && notify) void this.command({ type: "file_receive", ...key, enabled: false }).catch(() => {});
    const disposals = this.sinkDisposals;
    const disposal = entry.ready.then(sink => this.disposeSink(sink, clearFile ? aborted() : reason, clearFile), () => {});
    disposals.add(disposal);
    try { await disposal; } finally { disposals.delete(disposal); }
    if (clearFile && this.sinks.get(id) === entry) this.sinks.delete(id);
  }
  private async disposeSink(sink: Sink, error: Error, clearFile = false): Promise<void> {
    sink.lifetime.abort(); sink.reject(error);
    try { await sink.writer.abort(); } catch { /* A completed writer is already closed. */ }
    await sink.tail;
    try { await sink.directory.removeEntry(sink.name); } catch (error) {
      if (clearFile && !(error instanceof DOMException && error.name === "NotFoundError")) throw error;
    }
  }
  /** Ends the session's work. A new session of the same person keeps the files this page was given: chosen or restored. */
  reset(samePerson = false): void {
    this.lifetime.abort();
    this.delivery.setFiles([]);
    const downloads = [...this.downloads.values()];
    this.availability.disconnect();
    this.retainedClears.clear();
    if (!samePerson) this.updatePictures([]);
    this.savedReceipts.clear(); this.downloads.clear(); this.plans = []; this.rooms = []; this.sessionId = null; this.store = null;
    if (!samePerson) this.scope = null;
    for (const [id, source] of this.sources) {
      if (samePerson && (source.selectedFile || source.storage === "restored")) { source.offer = undefined; source.status = idle; }
      else this.sources.delete(id);
    }
    // Abort handlers run synchronously and must not send cancellation for the retired session.
    for (const entry of this.sinks.values()) void this.stopSink(entry, aborted());
    for (const download of downloads) download.controller.abort();
    const storage = this.transferStorage, disposals = this.sinkDisposals;
    this.transferStorage = undefined;
    this.sinkDisposals = new Set();
    if (storage) void storage.then(async lease => {
      await Promise.allSettled(disposals);
      await lease.close();
    }).catch(() => {});
    this.lifetime = new AbortController(); this.changed();
  }
}

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KiB`;
  return `${Math.round(bytes / (1024 * 1024) * 10) / 10} MiB`;
}
