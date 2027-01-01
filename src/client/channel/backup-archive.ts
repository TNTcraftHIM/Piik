import { loadRoomHosting } from "./hosting";
import type { AttachmentHash } from "../../../crates/browser/pkg/piik_browser";
import { validBackupSequence, type BackupHistoryRow } from "../../../crates/browser/src/hosting-contract";
import type { ChannelAttachment, ChannelCommand, RoomSettings, RoomSummary } from "./protocol";
import type { FileEntry } from "@zip.js/zip.js";

export interface RetainedBackupFile { authorId?: string; messageSeq: number; attachment: ChannelAttachment }
export type RoomCopyInfo = Pick<RoomSettings, "name" | "icon" | "picture"> & { voiceBitrate: number; relayCapacity: number | null };
export type BackupMetadata =
  | { kind: "domain"; version: 4; state: { id: string; name: string; icon: string; ownerId: string; hostedRooms: Record<string, { summary: RoomSummary; installation: string | null }> }; ownerKey: string }
  | { kind: "room"; version: 4; domainId: string; policy: RoomCopyInfo & Record<string, unknown> & { id: string; creatorId: string };
      ownCredential?: { userId: string; credential: string }; retainedFiles: RetainedBackupFile[] }
  | { kind: "room_copy"; version: 2; roomInfo?: RoomCopyInfo; authors: Record<string, string>; retainedFiles: RetainedBackupFile[] };
/** Whether a room backup carries its creator's sign-in, which opens the room on another device. The channel's owner
 *  signs in with the channel key instead, and their sign-in would open the whole channel, so it stays out, as it does
 *  while the owner is not known. */
export const roomBackupSignsIn = (creatorId: string, selfId: string | undefined, ownerId: string | null | undefined) =>
  !!selfId && !!ownerId && creatorId === selfId && selfId !== ownerId;
export interface BackupVisitor {
  copyHistory?: true;
  metadata(value: BackupMetadata): void | Promise<void>;
  row(value: BackupHistoryRow): void | Promise<void>;
  content(digest: string, file: File): void | Promise<void>;
}
/** What room creation can take from a file: a copy fills a new room's draft, a backup restores its own room. */
export type RoomArchiveInspection = { kind: "room" } | { kind: "room_copy"; settings: Partial<RoomCopyInfo>; retainedFileCount: number };
type HostedArchiveTarget =
  | { kind: "room"; domainId: string; roomId?: string }
  | { kind: "room_copy"; settings: Extract<ChannelCommand, { type: "create_room" }> };

type Runtime = Awaited<ReturnType<typeof loadRoomHosting>>;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const manifest = "manifest.json", history = "history.ndjson", users = "users.ndjson";
const zipOptions = { useWebWorkers: false, compressionMethod: 0, level: 0 } as const;

/** `unreadable` names the file that was moved, changed or removed before it was read. */
const backupFailure = (unreadable: "backup_file_unreadable" | "attachment_unavailable") => (error: unknown): never => {
  if (error instanceof DOMException && (error.name === "NotReadableError" || error.name === "NotFoundError"))
    throw new Error(unreadable, { cause: error });
  throw error instanceof Error ? error : new Error(typeof error === "string" ? error : "operation_failed");
};

async function runtime(): Promise<Runtime> {
  const module = await loadRoomHosting();
  // Archive validation uses the writer, file verification uses the participant.
  await Promise.all([module.initializeRuntime(), module.initializeWriter()]);
  return module;
}

function inventory(metadata: BackupMetadata): Map<string, RetainedBackupFile> {
  return new Map(metadata.kind !== "domain"
    ? metadata.retainedFiles.map(file => [file.attachment.sha256.toLowerCase(), file]) : []);
}

/** Inspect metadata; domain records are preflighted before restore, room visitors validate history and content. */
export function readBackup(blob: Blob, visitor?: BackupVisitor): Promise<BackupMetadata> {
  return readArchive(blob, visitor).then(({ metadata }) => metadata).catch(backupFailure("backup_file_unreadable"));
}

export async function inspectRoomArchive(blob: Blob): Promise<RoomArchiveInspection> {
  const metadata = await readBackup(blob);
  if (metadata.kind === "domain") throw new Error("expected_room_archive");
  return metadata.kind === "room" ? { kind: "room" }
    : { kind: "room_copy", settings: metadata.roomInfo ?? {}, retainedFileCount: metadata.retainedFiles.length };
}

export async function prepareHostedRoomArchive(blob: Blob, target: HostedArchiveTarget, current: () => void) {
  const contents = new Map<string, File>();
  const { metadata, archive } = await readArchive(blob, {
    metadata(value) {
      current();
      if (target.kind === "room_copy") {
        if (value.kind !== "room_copy") throw new Error("expected_room_copy");
      } else if (value.kind !== "room" || value.domainId !== target.domainId || (target.roomId !== undefined && value.policy.id !== target.roomId)) {
        throw new Error("backup_room_mismatch");
      }
    },
    row(row) {
      current();
      if (target.kind === "room" && !validBackupSequence(row.seq)) throw new Error("invalid_backup_history");
    },
    content(digest, file) { current(); contents.set(digest, file); },
  }, target).catch(backupFailure("backup_file_unreadable"));
  current();
  if (metadata.kind === "domain" || !archive) throw new Error("invalid_backup");
  return { metadata, archive, contents };
}

async function readArchive(blob: Blob, visitor?: BackupVisitor, hosted?: HostedArchiveTarget): Promise<{ metadata: BackupMetadata; archive?: Blob }> {
  const [module, zip] = await Promise.all([runtime(), import("@zip.js/zip.js/lib/zip-core-native.js")]);
  const reader = new zip.ZipReader(new zip.BlobReader(blob), { useWebWorkers: false });
  try {
    const limit = module.backup_record_bytes();
    const limits = JSON.parse(module.attachment_limits()) as { maxRetainedFiles: number };
    const entries = new Map<string, FileEntry>();
    for await (const entry of reader.getEntriesGenerator()) {
      if (entry.directory || entry.encrypted || entry.compressionMethod !== 0) throw new Error("unsupported_backup_entry");
      if (entries.has(entry.filename) || entries.size >= limits.maxRetainedFiles + 2) throw new Error("invalid_backup_entries");
      entries.set(entry.filename, entry);
    }
    const entry = entries.get(manifest);
    if (!entry) throw new Error("invalid_backup_entries");
    const metadata = JSON.parse(module.backup_metadata(await readRecord(entry, limit))) as BackupMetadata;
    const files = inventory(metadata);
    const expected = new Set([manifest, metadata.kind === "domain" ? users : history, ...Array.from(files.keys(), hash => `content/${hash}`)]);
    if (entries.size !== expected.size || Array.from(entries.keys()).some(name => !expected.has(name))) throw new Error("invalid_backup_entries");
    if (metadata.kind === "domain") {
      const check = new module.DomainArchiveCheck(JSON.stringify(metadata));
      try {
        await readRecords(entries.get(users)!, limit, line => check.accept(line));
        check.finish();
      } finally { check.free(); }
    }
    if (!visitor) return { metadata };
    await visitor.metadata(metadata);
    if (metadata.kind !== "domain") {
      const input = JSON.stringify(metadata);
      const importer = visitor.copyHistory ? new module.CopyHistoryImport(input) : new module.BackupHistoryImport(input);
      try {
        // Obtain authorship from the same validated history the writer restores.
        const authors = new Map<number, string | undefined>(metadata.retainedFiles.map(file => [file.messageSeq, undefined]));
        await readRecords(entries.get(history)!, limit, line => {
          const row = JSON.parse(importer.accept(line)) as BackupHistoryRow;
          if (metadata.kind === "room" && "attachments" in row && authors.has(row.seq)) authors.set(row.seq, row.userId);
          return visitor.row(row);
        });
        importer.finish();
        for (const entry of metadata.retainedFiles) entry.authorId = authors.get(entry.messageSeq);
      } finally { importer.free(); }
      for (const [hash, retained] of files) {
        const descriptor = retained.attachment;
        const content = entries.get(`content/${hash}`)!;
        const output = new zip.BlobWriter(descriptor.mediaType);
        const check = verifiedContent(module, descriptor);
        try {
          await Promise.all([content.getData(check.stream.writable, { useWebWorkers: false, checkSignature: true }),
            check.stream.readable.pipeTo(output.writable)]);
          await visitor.content(hash, new File([await output.getData()], descriptor.name, { type: descriptor.mediaType }));
        } finally { check.free(); }
      }
      if (hosted) {
        if (!files.size && hosted.kind === "room") return { metadata, archive: blob };
        const output = new zip.BlobWriter("application/zip");
        const writer = new zip.ZipWriter(output, zipOptions);
        try {
          await writer.add(manifest, new zip.Uint8ArrayReader(encoder.encode(JSON.stringify({ ...metadata, retainedFiles: [] }))));
          if (hosted.kind === "room_copy") {
            await writer.add("settings.json", new zip.Uint8ArrayReader(encoder.encode(JSON.stringify(hosted.settings))));
          }
          const stream = new TransformStream<Uint8Array, Uint8Array>();
          await Promise.all([writer.add(history, stream.readable),
            entries.get(history)!.getData(stream.writable, { useWebWorkers: false, checkSignature: true })]);
          return { metadata, archive: await writer.close() };
        } catch (error) { await writer.close().catch(() => {}); throw error; }
      }
    }
    return { metadata };
  } catch (error) {
    if (error instanceof Error && (error.message === zip.ERR_BAD_FORMAT || error.message === zip.ERR_EOCDR_NOT_FOUND))
      throw new Error("invalid_backup", { cause: error });
    throw error;
  } finally { await reader.close(); }
}

async function readRecord(entry: FileEntry, limit: number): Promise<string> {
  if (entry.uncompressedSize > limit) throw new Error("backup_record_too_large");
  const bytes = new Uint8Array(limit);
  let size = 0;
  await entry.getData(new WritableStream<Uint8Array>({ write(chunk) {
    if (size + chunk.length > limit) throw new Error("backup_record_too_large");
    bytes.set(chunk, size); size += chunk.length;
  } }), { useWebWorkers: false, checkSignature: true });
  return decoder.decode(bytes.subarray(0, size));
}

async function readRecords(entry: FileEntry, limit: number, accept: (line: string) => void | Promise<void>): Promise<void> {
  const bytes = new Uint8Array(limit + 2);
  let size = 0;
  const row = async () => {
    const length = size > 0 && bytes[size - 1] === 13 ? size - 1 : size;
    if (length > limit) throw new Error("backup_record_too_large");
    await accept(decoder.decode(bytes.subarray(0, length))); size = 0;
  };
  await entry.getData(new WritableStream<Uint8Array>({ async write(chunk) {
    let start = 0;
    for (let index = 0; index <= chunk.length; index++) {
      if (index !== chunk.length && chunk[index] !== 10) continue;
      const part = chunk.subarray(start, index);
      if (size + part.length > bytes.length) throw new Error("backup_record_too_large");
      bytes.set(part, size); size += part.length;
      if (index !== chunk.length) await row();
      start = index + 1;
    }
  }, async close() { if (size) await row(); } }), { useWebWorkers: false, checkSignature: true });
}

function verifiedContent(module: Runtime, descriptor: ChannelAttachment) {
  let hash: AttachmentHash | null = new module.AttachmentHash();
  let size = 0;
  return {
    stream: new TransformStream<Uint8Array, Uint8Array>({
      transform(bytes, controller) {
        size += bytes.length;
        if (size > descriptor.size) throw new Error("backup_content_mismatch");
        hash!.update(bytes); controller.enqueue(bytes);
      },
      flush() {
        const finished = hash!; hash = null;
        if (finished.finish().toLowerCase() !== descriptor.sha256.toLowerCase() || size !== descriptor.size) throw new Error("backup_content_mismatch");
      },
    }),
    free() { hash?.free(); hash = null; },
  };
}

/** The caller supplies a stable snapshot; no live storage or file authority is changed here. */
export function writeBackup(metadata: Exclude<BackupMetadata, { kind: "domain" }>, rows: AsyncIterable<BackupHistoryRow>, open?: (file: RetainedBackupFile) => Promise<Blob>, signal?: AbortSignal): Promise<Blob> {
  return writeArchive(metadata, rows, open, signal).catch(backupFailure("attachment_unavailable"));
}

async function writeArchive(metadata: Exclude<BackupMetadata, { kind: "domain" }>, rows: AsyncIterable<BackupHistoryRow>, open?: (file: RetainedBackupFile) => Promise<Blob>, signal?: AbortSignal): Promise<Blob> {
  const [module, zip] = await Promise.all([runtime(), import("@zip.js/zip.js/lib/zip-core-native.js")]);
  const canonical = module.backup_metadata(JSON.stringify(metadata));
  metadata = JSON.parse(canonical) as typeof metadata;
  const limit = module.backup_record_bytes();
  const manifestBytes = encoder.encode(canonical);
  if (manifestBytes.length > limit) throw new Error("backup_record_too_large");
  const output = new zip.BlobWriter("application/zip");
  const writer = new zip.ZipWriter(output, { ...zipOptions, signal });
  try {
    await writer.add(manifest, new zip.Uint8ArrayReader(manifestBytes));
    const importer = new module.BackupHistoryImport(canonical);
    const iterator = rows[Symbol.asyncIterator]();
    try {
      await writer.add(history, new ReadableStream<Uint8Array>({ async pull(controller) {
        const next = await iterator.next();
        signal?.throwIfAborted();
        if (next.done) { importer.finish(); controller.close(); }
        else {
          const bytes = encoder.encode(`${importer.accept(JSON.stringify(next.value))}\n`);
          if (bytes.length > limit + 1) throw new Error("backup_record_too_large");
          controller.enqueue(bytes);
        }
      } }));
    } finally { importer.free(); await iterator.return?.(); }
    for (const [hash, retained] of inventory(metadata)) {
      if (!open) throw new Error("backup_content_mismatch");
      const blob = await open(retained);
      const check = verifiedContent(module, retained.attachment);
      try { await writer.add(`content/${hash}`, blob.stream().pipeThrough(check.stream, { signal })); }
      finally { check.free(); }
    }
    return await writer.close();
  } catch (error) { await output.writable.abort(error).catch(() => {}); throw error; }
}
