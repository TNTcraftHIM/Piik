import init, { attachment_result, project_message, create_room_policy, edit_result, HistoryPage, history_page_size, merge_restored_room_policy, message_retry_key, prepare_confirmation, reaction_result, RoomHost } from "../pkg/piik_browser.js";
import { debugEvent, debugOperation, debugSample, registerDebugCollector } from "../../../src/client/lib/debug";
import { compileVerifiedWasm } from "../../../src/client/lib/verified-asset";
export { AttachmentHash, BackupHistoryImport, CopyHistoryImport, ByteDelivery, DomainArchiveCheck, ForwardingBudget, InputRouting, LimitedCopies, attachment_limits, attachment_media_type, backup_metadata, backup_record_bytes, decode_control, encode_control, verify_conversation } from "../pkg/piik_browser.js";
const browserWasmURL = new URL("../pkg/piik_browser_bg.wasm", import.meta.url).href;
let initialization: Promise<void> | undefined;
let download: AbortController | undefined;

/** A manual reconnect replaces the download, keeping all callers on one initialization. */
export function retryRuntimeDownload(): void {
  download?.abort();
}

export function initializeRuntime(): Promise<void> {
  return initialization ??= (async () => {
    for (;;) {
      download = new AbortController();
      const { signal } = download;
      try {
        const module = typeof window !== "undefined" && window.__PIIK_ASSETS__
          ? await compileVerifiedWasm(browserWasmURL, signal)
          : new Request(browserWasmURL, { signal });
        const core = await init({ module_or_path: module });
        // Instantiation can succeed even if the file lacks the room exports the page needs.
        if (typeof core.verify_conversation !== "function" || typeof core.roomhost_new !== "function") {
          throw new Error("room_runtime_unavailable");
        }
        return;
      } catch (error) {
        if (!signal.aborted) throw error;
      } finally {
        download = undefined;
      }
    }
  })().catch(error => {
    initialization = undefined;
    throw error;
  });
}
import type { ChannelCommand, ChannelMessage, ChatOptions, ConversationAddress, ConversationNotice, ConversationReply, RoomSettings, RoomSummary, ConversationPacket, ReactionEvent, MessageReactions } from "../../../src/client/channel/protocol";
import { validBackupSequence, type BackupHistoryRow, type RetainedMessage, type BrowserRoomSnapshot, type BrowserRoomStage, type HostDispatchOptions, type HostedRoom, type PeerDelivery } from "./hosting-contract";

export interface NewRoomPolicy extends RoomSettings {
  id: string; creatorId: string;
}
interface RoomRecord { id: string; policy: string; historyLineage: string; bindingId?: string; clearedThrough?: number }
function savedRoom(record: RoomRecord, id: string): RoomHost {
  const room = new RoomHost(record.policy);
  if (room.room_id() === id) return room;
  room.free();
  throw new Error("invalid_room_policy");
}
interface ProjectedMessage extends ChannelMessage { reactions: MessageReactions }
type StoredRow = BackupHistoryRow & { roomId: string; retryKey: string };
function indexed(row: BackupHistoryRow) { return "id" in row ? { ...row, retryKey: message_retry_key(row.userId, row.nonce) } : row; }
function portable(row: BackupHistoryRow & { retryKey: string }): BackupHistoryRow {
  if (!("id" in row)) return row;
  const { retryKey: _retryKey, ...message } = row;
  return message;
}
function live(row: StoredRow | undefined) { return row && "id" in row ? row : undefined; }
function storedMessage(row: StoredRow | undefined): RetainedMessage | null {
  const message = live(row);
  if (!message) return null;
  const { roomId: _roomId, nonce: _nonce, retryKey: _retryKey, ...fields } = message;
  return fields;
}
export interface SentResult { type: "sent"; message: ProjectedMessage; inserted: boolean }
type InlineImages = "omit" | "info" | "full";
export interface PageResult {
  type: "page"; inlineImages: InlineImages; messages: ProjectedMessage[]; hasMore: boolean; oldestSeq: number | null; before: number | null;
}
interface AttachmentResult { type: "attachment"; messageSeq: number; attachment: ChannelMessage["attachments"][number] }
interface ReactionResult { type: "reacted"; nonce: number; snapshot: MessageReactions & { messageId: string; messageSeq: number }; event: ReactionEvent | null }
interface EditedResult { type: "message_edited"; messageId: string; messageSeq: number; text: string; mentions: NonNullable<ChatOptions["mentions"]>; editedAt: number }
type HistoryResult = EditedResult | SentResult | PageResult | AttachmentResult | ReactionResult | { type: "message_deleted"; messageSeq: number } | { type: "history_cleared"; throughSeq: number }
  | { type: "media_cleared"; throughSeq: number }
  | { type: "seek"; after: number; seq: number | null };
interface SendRequest { type: "send"; roomId: string; draft: ChatOptions & { userId: string; nonce: string; text: string; time: number; attachments: ChannelMessage["attachments"]; inlineImages?: ChannelMessage["inlineImages"] } }
interface ReadRequest { type: "read"; roomId: string; before: number | null; inlineImages: InlineImages }
interface AttachmentRequest { type: "attachment"; roomId: string; messageSeq: number; attachmentId: string }
interface ReactionRequest { type: "react"; roomId: string; messageSeq: number; nonce: number; event: ReactionEvent | null }
type HistoryRequest = SendRequest | ReadRequest | AttachmentRequest | ReactionRequest
  | { type: "edit_message"; roomId: string; messageSeq: number; messageId: string; authorId: string; text: string; mentions: NonNullable<ChatOptions["mentions"]>; now: number }
  | { type: "clear_media"; roomId: string; historyLineage: string; throughSeq: number }
  | { type: "seek"; roomId: string; after: number; excludeAuthor: string }
  | { type: "delete_message"; roomId: string; messageSeq: number; messageId: string; authorId?: string | null }
  | { type: "clear_history"; roomId: string; throughSeq: number };
type HostUnsupported = Extract<ChannelCommand, { type: "host_unsupported" }>;
interface HostWork { policy: object | null; history: HistoryRequest | null; delete: boolean }
type ConversationWork = { type: "history"; value: HistoryRequest } | { type: "immediate"; value: ConversationReply["record"] };
type ConversationResult = { type: "history"; value: HistoryResult } | { type: "immediate"; value: ConversationReply["record"] };

const failure = (error: unknown): Error => error instanceof Error ? error : new Error(String(error));
const ROOM_SCHEMA_VERSION = 10;
function roomErrorCode(error: unknown): string {
  if (error instanceof DOMException) return error.name === "AbortError" ? error.name : "storage_failed";
  return failure(error).message || "storage_failed";
}
function read<T>(request: IDBRequest<T>, receive: (value: T) => void, abort: (error: Error) => void): void {
  request.onsuccess = () => { try { receive(request.result); } catch (error) { abort(failure(error)); } };
}
function openDatabase(name: string): Promise<IDBDatabase> {
  const complete = debugOperation("storage", "room-database-open", { backend: "indexeddb", supportedSchemaVersion: ROOM_SCHEMA_VERSION });
  return new Promise((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try { request = indexedDB.open(name, ROOM_SCHEMA_VERSION); }
    catch (error) { complete("failed", {}, error); reject(error); return; }
    let unsupported = false;
    let observedVersion: number | undefined;
    request.onupgradeneeded = event => {
      observedVersion = event.oldVersion;
      if (event.oldVersion !== 0) { unsupported = true; request.transaction!.abort(); return; }
      const db = request.result;
      db.createObjectStore("rooms", { keyPath: "id" });
      const messages = db.createObjectStore("messages", { keyPath: ["roomId", "seq"] });
      messages.createIndex("send", ["roomId", "retryKey"], { unique: true });
      messages.createIndex("id", "id", { unique: true });
      const backup = db.createObjectStore("backup", { keyPath: "seq" });
      backup.createIndex("send", "retryKey", { unique: true });
      backup.createIndex("id", "id", { unique: true });
    };
    // VersionError: a newer build already raised the stored version past this one.
    request.onerror = () => {
      const error = unsupported || request.error?.name === "VersionError" ? new Error("unsupported_storage_version", { cause: request.error }) : request.error;
      complete("failed", { observedSchemaVersion: observedVersion ?? null }, error);
      reject(error);
    };
    request.onblocked = () => debugEvent("storage", "room-database-blocked", { backend: "indexeddb", supportedSchemaVersion: ROOM_SCHEMA_VERSION });
    request.onsuccess = () => {
      request.result.onversionchange = () => {
        debugEvent("storage", "room-database-version-changed", { backend: "indexeddb", schemaVersion: request.result.version });
        request.result.close();
      };
      complete("completed", { schemaVersion: request.result.version });
      resolve(request.result);
    };
  });
}

interface RoomTransactionOptions extends IDBTransactionOptions { signal?: AbortSignal; roomId?: string; invalidated?: () => void }

function transaction<T>(db: IDBDatabase, stores: string[], mode: IDBTransactionMode,
  start: (tx: IDBTransaction, abort: (error: Error) => void) => void,
  complete: () => T, { signal, durability, roomId, invalidated }: RoomTransactionOptions = {}): Promise<T> {
  const outcome = debugOperation("storage", "room-transaction", { backend: "indexeddb", roomId, stores, mode, schemaVersion: db.version });
  let phase = "begin";
  const release = registerDebugCollector("room-transaction", () => {
    debugSample("storage", "room-transaction-pending", () => ({ backend: "indexeddb", roomId, stores, mode, phase, schemaVersion: db.version }));
  });
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) { outcome("cancelled"); reject(new DOMException("Cancelled", "AbortError")); return; }
    let tx: IDBTransaction;
    try { tx = db.transaction(stores, mode, { durability }); }
    catch (error) {
      // Only a closed connection at transaction creation withdraws the writer. A turn can abort independently.
      if (error instanceof DOMException && error.name === "InvalidStateError") invalidated?.();
      outcome("failed", { phase: "begin" }, error); reject(error); return;
    }
    let reason: Error | undefined;
    phase = "transaction";
    const abort = (error: Error) => { reason = error; tx.abort(); };
    const cancelled = () => abort(new DOMException("Cancelled", "AbortError"));
    signal?.addEventListener("abort", cancelled, { once: true });
    const cleanup = () => signal?.removeEventListener("abort", cancelled);
    tx.onabort = () => {
      cleanup(); const error = reason ?? tx.error ?? new Error("storage_failed");
      outcome(error.name === "AbortError" ? "cancelled" : "failed", { phase: "transaction" }, error);
      reject(error);
    };
    tx.oncomplete = () => {
      cleanup();
      try { const value = complete(); outcome("completed", { phase: "commit" }); resolve(value); }
      catch (error) { outcome("failed", { phase: "completion" }, error); reject(failure(error)); }
    };
    try { start(tx, abort); } catch (error) { abort(failure(error)); }
  }).finally(release);
}

interface BackupMarker { seq: 0; stageId: string; roomId: string }

// One replaceable work slot per participant database. Interrupted work leaves
// at most one temporary history, reused by the next operation without a GC owner.
class RoomBackup implements BrowserRoomSnapshot, BrowserRoomStage {
  readonly stageId = crypto.randomUUID();
  private closed: Promise<void> | undefined;
  constructor(private db: IDBDatabase, readonly policy: string, readonly roomId: string, private readonly storedBindingId?: string, private readonly storedPolicy?: string) {}

  private turn<T>(stores: string[], mode: IDBTransactionMode,
    start: (tx: IDBTransaction, abort: (error: Error) => void) => void,
    complete: () => T, options?: RoomTransactionOptions): Promise<T> {
    if (this.closed) return Promise.reject(new Error("closed"));
    return transaction(this.db, stores, mode, (tx, abort) => {
      read<BackupMarker | undefined>(tx.objectStore("backup").get(0), marker => {
        if (marker?.stageId !== this.stageId) throw new Error("stale_backup");
        start(tx, abort);
      }, abort);
    }, complete, { ...options, roomId: this.roomId });
  }

  initialize(tx: IDBTransaction): void {
    const store = tx.objectStore("backup");
    store.clear();
    store.put({ seq: 0, stageId: this.stageId, roomId: this.roomId } satisfies BackupMarker);
  }

  append(row: BackupHistoryRow): Promise<void> {
    if (!validBackupSequence(row.seq)) return Promise.reject(new Error("invalid_backup_history"));
    return this.turn(["backup"], "readwrite", tx => {
      const durable = "id" in row && row.reply ? { ...row, reply: { seq: row.reply.seq, notify: row.reply.notify } } : row;
      tx.objectStore("backup").add(indexed(durable));
    }, () => {});
  }

  get rows(): AsyncIterable<BackupHistoryRow> { return this.readRows(); }
  private async *readRows(): AsyncGenerator<BackupHistoryRow> {
    let after = 0;
    for (;;) {
      const rows: BackupHistoryRow[] = [];
      await this.turn(["backup"], "readonly", (tx, abort) => {
        read(tx.objectStore("backup").openCursor(IDBKeyRange.lowerBound(after, true)), cursor => {
          if (!cursor) return;
          rows.push(portable(cursor.value));
          if (rows.length < history_page_size()) cursor.continue();
        }, abort);
      }, () => {});
      if (!rows.length) return;
      for (const row of rows) { after = row.seq; yield row; }
      // Even the final empty page checks the marker, so superseded streams fail
      // explicitly rather than silently finishing with somebody else's rows.
    }
  }

  replace(signal?: AbortSignal): Promise<void> {
    return this.install({ id: this.roomId, policy: this.policy }, false, signal);
  }

  async createRoom(policy: string, signal?: AbortSignal): Promise<void> {
    const room = new RoomHost(policy);
    try {
      await this.install({ id: room.room_id(), policy: room.policy() }, true, signal);
    } finally { room.free(); }
  }

  private install(target: Pick<RoomRecord, "id" | "policy">, create: boolean, signal?: AbortSignal): Promise<void> {
    const complete = debugOperation("storage", "room-install", { backend: "indexeddb", roomId: target.id, create });
    return this.turn(["backup", "rooms", "messages"], "readwrite", (tx, abort) => {
      const rooms = tx.objectStore("rooms"), messages = tx.objectStore("messages");
      read<RoomRecord | undefined>(rooms.get(target.id), record => {
        if (create ? record !== undefined : record?.bindingId !== this.storedBindingId || record?.policy !== this.storedPolicy) {
          throw new Error("room_host_conflict");
        }
        const policy = !create && record ? merge_restored_room_policy(target.policy, record.policy) : target.policy;
        if (!create) messages.delete(IDBKeyRange.bound([target.id], [target.id, Infinity]));
        let firstLive: number | undefined;
        let lastSeq = 0;
        read(tx.objectStore("backup").openCursor(IDBKeyRange.lowerBound(0, true)), cursor => {
          if (!cursor) {
            const clearedThrough = firstLive === undefined ? lastSeq : firstLive - 1;
            const installed = { ...target, policy, historyLineage: crypto.randomUUID(), clearedThrough };
            // Retire the prior durable write binding in the same commit as the data.
            if (create) rooms.add(installed);
            else rooms.put(installed);
            tx.objectStore("backup").clear();
            return;
          }
          const row: StoredRow = cursor.value;
          lastSeq = row.seq;
          if (live(row)) firstLive ??= row.seq;
          messages.add({ ...row, roomId: target.id });
          cursor.continue();
        }, abort);
      }, abort);
    }, () => {}, { signal, durability: "strict" }).then(() => complete("completed"), error => {
      complete(error instanceof DOMException && error.name === "AbortError" ? "cancelled" : "failed", {}, error);
      throw error;
    });
  }

  close(): Promise<void> {
    return this.closed ??= transaction(this.db, ["backup"], "readwrite", (tx, abort) => {
      read<BackupMarker | undefined>(tx.objectStore("backup").get(0), marker => {
        if (marker?.stageId === this.stageId) tx.objectStore("backup").clear();
      }, abort);
    }, () => {}).finally(() => this.db.close());
  }
}

export async function createRoomPolicy(input: NewRoomPolicy): Promise<string> {
  await initializeRuntime();
  return create_room_policy(JSON.stringify(input));
}

/** One room's serialized authority/storage turn; DOM and network delivery stay with the caller. */
export class BrowserRoomHost implements HostedRoom {
  onInvalidated?: () => void;
  private readonly invalidate = () => {
    const notify = this.onInvalidated;
    this.onInvalidated = undefined;
    notify?.();
  };
  private tail: Promise<void> = Promise.resolve();
  private closing = false;
  private bindingId: string | undefined;
  private storedBindingId: string | undefined;
  private readonly releaseDebug: () => void;
  private constructor(private db: IDBDatabase, private room: RoomHost, readonly installation: string, readonly roomId: string) {
    db.addEventListener("versionchange", this.invalidate, { once: true });
    db.addEventListener("close", this.invalidate, { once: true });
    this.releaseDebug = registerDebugCollector("browser-room-store", () => {
      debugSample("storage", "room-store", () => this.diagnosticState());
    });
  }

  diagnosticState() {
    return { backend: "indexeddb", roomId: this.roomId, schemaVersion: this.db.version,
      supportedSchemaVersion: ROOM_SCHEMA_VERSION, bindingId: this.bindingId ?? null,
      storedBindingId: this.storedBindingId ?? null, closing: this.closing };
  }

  static async storedRoomIds(databaseName: string, roomId?: string): Promise<string[]> {
    const db = await openDatabase(databaseName);
    try {
      let request: IDBRequest<IDBValidKey[]>;
      return await transaction(db, ["rooms"], "readonly", tx => {
        request = tx.objectStore("rooms").getAllKeys(roomId);
      }, () => request.result.filter((key): key is string => typeof key === "string"));
    } finally { db.close(); }
  }

  static async open(databaseName: string, policy: string, beforeCreate?: () => void): Promise<BrowserRoomHost> {
    await initializeRuntime();
    const room = new RoomHost(policy);
    return this.loadRoom(databaseName, room.room_id(), room, beforeCreate);
  }

  static async openExisting(databaseName: string, id: string): Promise<BrowserRoomHost> {
    await initializeRuntime();
    return this.loadRoom(databaseName, id);
  }

  private static async loadRoom(databaseName: string, id: string, room?: RoomHost, beforeCreate?: () => void): Promise<BrowserRoomHost> {
    const complete = debugOperation("storage", "room-open", { backend: "indexeddb", roomId: id, create: !!room });
    let db: IDBDatabase | undefined;
    try {
      db = await openDatabase(databaseName);
      let saved: RoomRecord | undefined;
      let installation: string | undefined;
      await transaction(db, ["rooms"], room ? "readwrite" : "readonly", (tx, abort) => {
        const rooms = tx.objectStore("rooms");
        read(rooms.get(id), value => {
          saved = value;
          installation = saved?.historyLineage;
          if (!saved && room) {
            beforeCreate?.();
            installation = crypto.randomUUID();
            rooms.add({ id, policy: room.policy(), historyLineage: installation } satisfies RoomRecord);
          }
        }, abort);
      }, () => {}, { durability: room ? "strict" : undefined, roomId: id });
      if (saved) { const previous = room; room = savedRoom(saved, id); previous?.free(); }
      if (!room) throw new Error("room_not_found");
      if (!installation) throw new Error("invalid_room_installation");
      const host = new BrowserRoomHost(db, room, installation, id);
      host.storedBindingId = saved?.bindingId;
      complete("completed", { schemaVersion: db.version });
      return host;
    } catch (error) { complete("failed", {}, error); room?.free(); db?.close(); throw error; }
  }

  summary(): Promise<RoomSummary> { return this.enqueue(() => JSON.parse(this.room.summary())); }
  invitationKey(bindingId: string, userId: string): Promise<string | undefined> {
    // The queue waits for the preceding commit. The transaction fences a different tab's claim.
    return this.enqueue(() => this.roomTransaction(["rooms"], "readonly", () => {}, () => {
      if (this.bindingId !== bindingId) throw new Error("stale_room_host");
      const policy = JSON.parse(this.room.policy());
      if (policy.creatorId !== userId || policy.access !== "private") throw new Error("forbidden");
      return policy.inviteKey;
    }));
  }
  broadcastRecipients(requester: string): Promise<string[]> {
    return this.enqueue(() => JSON.parse(this.room.broadcast_recipients(requester)));
  }

  /** The host queue holds this room still while other rooms can write between pages. */
  snapshot(signal?: AbortSignal): Promise<BrowserRoomSnapshot> {
    const complete = debugOperation("storage", "room-snapshot", { backend: "indexeddb", roomId: this.roomId });
    return this.enqueue(async () => {
      const db = await openDatabase(this.db.name);
      let snapshot: RoomBackup | undefined;
      try {
        const size = history_page_size();
        let after: number | undefined;
        do {
          let next: number | undefined;
          await transaction(db, ["rooms", "messages", "backup"], "readwrite", (tx, abort) => {
            read<RoomRecord | undefined>(tx.objectStore("rooms").get(this.roomId), record => {
              if (!record) throw new Error("storage_failed");
              if (record.historyLineage !== this.installation || record.bindingId !== this.storedBindingId) throw new Error("stale_room_host");
              const owner = snapshot ??= new RoomBackup(db, record.policy, this.roomId);
              if (record.policy !== owner.policy) throw new Error("stale_room_host");
              if (after === undefined) owner.initialize(tx);
              const backup = tx.objectStore("backup");
              read<BackupMarker | undefined>(backup.get(0), marker => {
                if (marker?.stageId !== owner.stageId || marker.roomId !== this.roomId) throw new Error("stale_backup");
                const lower = after === undefined ? [this.roomId] : [this.roomId, after];
                const range = IDBKeyRange.bound(lower, [this.roomId, Infinity], true);
                read<StoredRow[]>(tx.objectStore("messages").getAll(range, size), rows => {
                  for (const { roomId: _roomId, ...row } of rows) {
                    if (signal?.aborted) return;
                    backup.add(row);
                  }
                  if (rows.length === size) next = rows.at(-1)!.seq;
                }, abort);
              }, abort);
            }, abort);
          }, () => {}, { signal, roomId: this.roomId });
          after = next;
        } while (after !== undefined);
        signal?.throwIfAborted();
        return snapshot!;
      } catch (error) {
        // The slot may already belong to another tab. close checks the marker before clearing it.
        if (snapshot) await snapshot.close().catch(() => {});
        else db.close();
        throw error;
      }
    }).then(result => { complete("completed"); return result; }, error => {
      complete(error instanceof DOMException && error.name === "AbortError" ? "cancelled" : "failed", {}, error);
      throw error;
    });
  }

  /** The archive owner supplies a Core-validated policy and canonical rows. */
  static async stage(databaseName: string, policy: string): Promise<BrowserRoomStage> {
    await initializeRuntime();
    const roomId: string = JSON.parse(policy).id;
    const complete = debugOperation("storage", "room-stage", { backend: "indexeddb", roomId });
    let db: IDBDatabase | undefined;
    let stage: RoomBackup | undefined;
    try {
      const opened = db = await openDatabase(databaseName);
      await transaction(opened, ["rooms", "backup"], "readwrite", (tx, abort) => {
        read<RoomRecord | undefined>(tx.objectStore("rooms").get(roomId), record => {
          const effective = record ? merge_restored_room_policy(policy, record.policy) : policy;
          stage = new RoomBackup(opened, effective, roomId, record?.bindingId, record?.policy);
          stage.initialize(tx);
        }, abort);
      }, () => {}, { roomId });
      complete("completed");
      return stage!;
    } catch (error) { complete("failed", {}, error); db?.close(); throw error; }
  }

  /** Claim only the stored owner observed by this instance, then reload its policy. */
  bind(bindingId: string): Promise<void> {
    const complete = debugOperation("storage", "room-bind", { backend: "indexeddb", roomId: this.roomId, bindingId });
    return this.enqueue(async () => {
      let replacement: RoomHost | undefined;
      try {
        await this.transaction(["rooms", "messages"], "readwrite", (tx, abort) => {
          const rooms = tx.objectStore("rooms");
          read<RoomRecord | undefined>(rooms.get(this.roomId), record => {
            if (!record) throw new Error("storage_failed");
            if (record.historyLineage !== this.installation || record.bindingId !== this.storedBindingId) throw new Error("room_host_conflict");
            if (this.bindingId !== bindingId) {
              replacement = savedRoom(record, this.roomId);
              read(tx.objectStore("messages").openCursor(IDBKeyRange.bound([this.roomId], [this.roomId, Infinity]), "prev"), cursor => {
                replacement!.seed_history(record.historyLineage, BigInt(cursor?.value.seq ?? 0));
              }, abort);
            }
            if (record.bindingId !== bindingId) rooms.put({ ...record, bindingId });
          }, abort);
        }, () => {
          if (replacement) {
            const previous = this.room;
            this.room = replacement;
            replacement = undefined;
            previous.free();
          }
          this.bindingId = bindingId;
          this.storedBindingId = bindingId;
        });
      } catch (error) {
        this.bindingId = undefined;
        replacement?.free();
        throw error;
      }
    }).then(() => complete("completed"), error => { complete("failed", {}, error); throw error; });
  }

  private enqueue<T>(work: () => T | Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new Error("closed"));
    const result = this.tail.then(work).catch(error => { throw failure(error); });
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  private transaction<T>(stores: string[], mode: IDBTransactionMode,
    start: (tx: IDBTransaction, abort: (error: Error) => void) => void,
    complete: () => T, signal?: AbortSignal): Promise<T> {
    return transaction(this.db, stores, mode, start, complete, { signal, roomId: this.roomId, invalidated: this.invalidate, durability: mode === "readwrite" ? "strict" : undefined });
  }

  /** Read the owner and execute all work in one transaction with a competing claim. */
  private roomTransaction<T>(stores: string[], mode: IDBTransactionMode,
    start: (tx: IDBTransaction, abort: (error: Error) => void, record: RoomRecord) => void,
    complete: () => T, signal?: AbortSignal): Promise<T> {
    return this.transaction(stores, mode, (tx, abort) => {
      read<RoomRecord | undefined>(tx.objectStore("rooms").get(this.roomId), record => {
        if (!this.bindingId || record?.bindingId !== this.bindingId) throw new Error("stale_room_host");
        start(tx, abort, record);
      }, abort);
    }, complete, signal);
  }

  dispatch(input: unknown, { current, signal }: HostDispatchOptions = {}): Promise<unknown> {
    return this.enqueue(async () => {
      if (current?.() === false || !this.bindingId || (input as { bindingId?: string } | null)?.bindingId !== this.bindingId) {
        throw new Error("stale_room_host");
      }
      const work: HostWork | HostUnsupported = JSON.parse(this.room.dispatch(JSON.stringify(input)));
      if ("type" in work) return work;
      let result: HistoryResult | undefined;
      try {
        if (work.delete) {
          await this.roomTransaction(["rooms", "messages", "backup"], "readwrite", (tx, abort) => {
            const backup = tx.objectStore("backup");
            read<BackupMarker | undefined>(backup.get(0), marker => {
              if (marker?.roomId === this.roomId) backup.clear();
            }, abort);
            tx.objectStore("rooms").delete(this.roomId);
            tx.objectStore("messages").delete(IDBKeyRange.bound([this.roomId], [this.roomId, Infinity]));
          }, () => {}, signal);
          this.bindingId = undefined;
        } else if (work.history) result = await this.executeHistory(work.history, work.policy, signal);
        else await this.roomTransaction(["rooms"], work.policy ? "readwrite" : "readonly", (tx, _abort, record) => {
          this.savePolicy(tx, record, work.policy);
        }, () => {}, signal);
      } catch (error) {
        return JSON.parse(this.room.abort(roomErrorCode(error)));
      }
      return JSON.parse(this.room.finish(result && JSON.stringify(result)));
    });
  }

  dispatchPeer(packet: ConversationPacket, now: number, signal?: AbortSignal, publish?: (output: unknown) => void): Promise<PeerDelivery> {
    return this.enqueue(async () => {
      if (!this.bindingId) throw new Error("stale_room_host");
      const prepared: { address: ConversationAddress; work: { Ok: ConversationWork } | { Err: string } } = JSON.parse(this.room.prepare_peer(JSON.stringify(packet), BigInt(now)));
      const work = prepared.work;
      let result: { Ok: ConversationResult } | { Err: string };
      try {
        if ("Err" in work) {
          await this.roomTransaction(["rooms"], "readonly", () => {}, () => {}, signal);
          result = work;
        } else if (work.Ok.type === "immediate") {
          await this.roomTransaction(["rooms"], "readonly", () => {}, () => {}, signal);
          result = { Ok: work.Ok };
        } else result = { Ok: { type: "history", value: await this.executeHistory(work.Ok.value, null, signal) } };
      } catch (error) {
        result = { Err: roomErrorCode(error) };
      }
      const { replies, broadcast, projectionUpdate }: PeerDelivery & { projectionUpdate: unknown } = JSON.parse(
        this.room.finish_peer(JSON.stringify(prepared.address), JSON.stringify(result)));
      if (projectionUpdate) publish?.(projectionUpdate);
      return { replies, broadcast };
    });
  }

  clearMedia(bindingId: string) {
    return this.enqueue(async () => {
      if (bindingId !== this.bindingId) throw new Error("stale_room_host");
      const request: Extract<HistoryRequest, { type: "clear_media" }> = JSON.parse(this.room.media_clear_request());
      const result = await this.executeHistory(request, null) as Extract<HistoryResult, { type: "media_cleared" }>;
      const replies: ConversationNotice[] = JSON.parse(this.room.media_clear_replies(BigInt(result.throughSeq)));
      return { historyLineage: request.historyLineage, throughSeq: result.throughSeq, replies };
    });
  }

  private savePolicy(tx: IDBTransaction, record: RoomRecord, policy: object | null, clearedThrough = record.clearedThrough): void {
    if (policy || clearedThrough !== record.clearedThrough) {
      tx.objectStore("rooms").put({ ...record, policy: policy ? JSON.stringify(policy) : record.policy, clearedThrough });
    }
  }

  private executeHistory(request: HistoryRequest, policy: object | null, signal?: AbortSignal): Promise<HistoryResult> {
    let page = request.type === "read" ? new HistoryPage(JSON.stringify(request.inlineImages)) : undefined;
    let oldest: number | undefined, result: HistoryResult;
    return this.roomTransaction(["rooms", "messages"], request.type === "send" || request.type === "edit_message" || request.type === "delete_message" || request.type === "clear_history" || request.type === "clear_media" || request.type === "react" && request.event !== null || policy ? "readwrite" : "readonly", (tx, abort, record) => {
      const clearedThrough = record.clearedThrough ?? 0;
      this.savePolicy(tx, record, policy, request.type === "clear_history"
        ? Math.max(clearedThrough, request.throughSeq) : record.clearedThrough);
      const messages = tx.objectStore("messages");
      function withTarget(message: RetainedMessage, receive: (target?: string) => void) {
        if (!message.reply) { receive(); return; }
        read<StoredRow | undefined>(messages.get([request.roomId, message.reply.seq]), row => {
          const target = storedMessage(row);
          receive(target ? JSON.stringify(target) : undefined);
        }, abort);
      }
      if (request.type === "send") {
        const retryKey = message_retry_key(request.draft.userId, request.draft.nonce);
        const prepare = (input: object) => {
          const confirmation: SentResult = JSON.parse(prepare_confirmation(JSON.stringify(request.draft), JSON.stringify(input)));
          const { reply, ...body } = confirmation.message;
          const message: RetainedMessage = reply ? { ...body, reply: { seq: reply.seq, notify: reply.notify } } : body;
          if (confirmation.inserted) messages.add({ ...message, roomId: request.roomId, nonce: request.draft.nonce, retryKey });
          withTarget(message, target => {
            if (message.reply) confirmation.message = JSON.parse(project_message(JSON.stringify(message), target));
            result = confirmation;
          });
        };
        read<StoredRow | undefined>(messages.index("send").get([request.roomId, retryKey]), previous => {
          if (previous && !live(previous)) throw new Error("message_unavailable");
          if (previous) { prepare({ type: "existing", message: storedMessage(previous) }); return; }
          read(messages.openCursor(IDBKeyRange.bound([request.roomId], [request.roomId, Infinity]), "prev"), cursor => {
            const lastSeq = cursor?.value.seq ?? 0;
            if (request.draft.reply) {
              read<StoredRow | undefined>(messages.get([request.roomId, request.draft.reply.seq]), reply => {
                prepare({ type: "new", lastSeq, reply: storedMessage(reply) });
              }, abort);
            } else prepare({ type: "new", lastSeq });
          }, abort);
        }, abort);
      } else if (request.type === "clear_media") {
        const range = IDBKeyRange.bound([record.id], [record.id, request.throughSeq]);
        read(messages.openCursor(range), cursor => {
          if (!cursor) return;
          const message = live(cursor.value);
          if (message?.inlineImages) {
            delete message.inlineImages;
            cursor.update(message);
          }
          cursor.continue();
        }, abort);
        result = { type: "media_cleared", throughSeq: request.throughSeq };
      } else if (request.type === "delete_message" || request.type === "clear_history") {
        const single = request.type === "delete_message";
        const through = single ? request.messageSeq : request.throughSeq;
        result = single ? { type: "message_deleted", messageSeq: through } : { type: "history_cleared", throughSeq: through };
        if (!single && through <= clearedThrough) return;
        const range = IDBKeyRange.bound([request.roomId, single ? through : clearedThrough], [request.roomId, through], !single);
        let found = false;
        read(messages.openCursor(range), cursor => {
          if (!cursor) {
            if (single && !found) throw new Error("message_unavailable");
            return;
          }
          const row: StoredRow = cursor.value;
          found = true;
          const message = live(row);
          if (single && message?.id !== request.messageId) throw new Error("message_unavailable");
          if (message) {
            if (single && request.authorId && request.authorId !== message.userId) throw new Error("forbidden");
            cursor.update({ roomId: row.roomId, seq: row.seq, retryKey: row.retryKey });
          }
          cursor.continue();
        }, abort);
      } else if (request.type === "edit_message") {
        read<StoredRow | undefined>(messages.get([request.roomId, request.messageSeq]), previous => {
          const edited: EditedResult = JSON.parse(edit_result(JSON.stringify(request), JSON.stringify(storedMessage(previous))));
          messages.put({ ...previous, text: edited.text, mentions: edited.mentions, editedAt: edited.editedAt });
          result = edited;
        }, abort);
      } else if (request.type === "react") {
        read<StoredRow | undefined>(messages.get([request.roomId, request.messageSeq]), previous => {
          const confirmation: ReactionResult = JSON.parse(reaction_result(JSON.stringify(request), JSON.stringify(storedMessage(previous))));
          if (confirmation.event) messages.put({ ...previous!, reactions: {
            revision: confirmation.snapshot.revision, counts: confirmation.snapshot.counts,
          } });
          result = confirmation;
        }, abort);
      } else if (request.type === "attachment") {
        read<StoredRow | undefined>(messages.get([request.roomId, request.messageSeq]), value => {
          result = JSON.parse(attachment_result(JSON.stringify(request), JSON.stringify(storedMessage(value))));
        }, abort);
      } else if (request.type === "seek") {
        const range = IDBKeyRange.bound([request.roomId, Math.max(request.after, clearedThrough)], [request.roomId, Infinity], true);
        read(messages.openCursor(range), cursor => {
          const message = live(cursor?.value);
          if (cursor && (!message || message.userId === request.excludeAuthor)) cursor.continue();
          else result = { type: "seek", after: request.after, seq: message?.seq ?? null };
        }, abort);
      } else {
        const lower = [request.roomId, clearedThrough];
        if (request.before === null || request.before > clearedThrough) {
          const range = IDBKeyRange.bound(lower, [request.roomId, request.before ?? Infinity], true, request.before !== null);
          read(messages.openCursor(range, "prev"), value => {
            if (!value) return;
            const message = storedMessage(value.value);
            if (!message) return value.continue();
            if (request.inlineImages === "omit") delete message.inlineImages;
            else for (const image of Object.values(message.inlineImages ?? {})) {
              // Only a projected page may name an image without its stored bytes.
              if (typeof image?.data !== "string" || !image.data) throw new Error("storage_failed");
              if (request.inlineImages === "info") delete image.data;
            }
            withTarget(message, target => {
              if (page!.push(JSON.stringify(message), target)) value.continue();
            });
          }, abort);
        }
        read(messages.openCursor(IDBKeyRange.bound(lower, [request.roomId, Infinity], true)), value => {
          if (value && !live(value.value)) value.continue();
          else oldest = value?.value.seq;
        }, abort);
      }
    }, () => {
      if (request.type !== "read") return result;
      const current = page!; page = undefined;
      return JSON.parse(current.finish(oldest === undefined ? undefined : BigInt(oldest), request.before === null ? undefined : BigInt(request.before)));
    }, signal).finally(() => page?.free());
  }

  async close(): Promise<void> {
    if (this.closing) return this.tail;
    this.closing = true;
    this.onInvalidated = undefined;
    const complete = debugOperation("storage", "room-store-close", { backend: "indexeddb", roomId: this.roomId });
    try { await this.tail; this.db.close(); this.room.free(); complete("completed"); }
    catch (error) { complete("failed", {}, error); throw error; }
    finally { this.releaseDebug(); }
  }
}
