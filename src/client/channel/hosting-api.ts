import { z } from "zod";
import { roomSchema, roomSummarySchema, type RoomSummary } from "./protocol";
import { RoomCreationInterrupted } from "./room-creation";

const mediaClearResult = z.object({
  clearedRooms: z.number().int().nonnegative(),
  failedRooms: z.number().int().nonnegative(),
  compactionFailures: z.number().int().nonnegative(),
  cacheFailures: z.number().int().nonnegative(),
});
export type MediaClearResult = z.infer<typeof mediaClearResult>;

const nativeRoomOpenReasonSchema = z.enum(["in_use", "ambiguous", "installation_mismatch"]);
export type NativeRoomOpenReason = z.infer<typeof nativeRoomOpenReasonSchema>;

// The reason is descriptive. Even a future reason still identifies the writer's room.
const unavailableRoomsSchema = z.array(z.object({
  roomId: roomSchema.shape.id,
  reason: z.string().min(1).transform(reason => nativeRoomOpenReasonSchema.safeParse(reason).data),
}));

const descriptionSchema = z.object({
  sessionId: z.uuid(),
  roomIds: z.array(roomSchema.shape.id),
  unavailable: unavailableRoomsSchema.optional(),
});
export type NativeHostingDescription = z.infer<typeof descriptionSchema>;

export type RoomRestoreRecovery = "room_restore_unconfirmed" | "room_restore_acceptance_unconfirmed" | "room_restored_connection_failed";
export function roomRestoreRecovery(error: unknown): RoomRestoreRecovery | null {
  if (!(error instanceof Error)) return null;
  switch (error.message) {
    case "room_restore_unconfirmed":
    case "room_restore_acceptance_unconfirmed":
    case "room_restored_connection_failed": return error.message;
    default: return null;
  }
}

/** Every host answers a restore without disk space with one code. The caller knows whose disk that is. */
export const noRestoreSpace = (code: "app_storage_full" | "domain_storage_full") => (error: unknown): never => {
  throw error instanceof Error && error.message === "restore_scratch_limit" ? new Error(code, { cause: error }) : error;
};

/** The Native operator reports its live identity; a connected App alone is not room ownership. */
export class NativeRoomHosting {
  constructor(private readonly roomsURL: string, private readonly authorization: HeadersInit,
    private readonly descriptionURL = `${roomsURL}/hosting`) {}

  async clearMedia(): Promise<MediaClearResult> {
    const response = await fetch(`${this.roomsURL}/media/clear`, { method: "POST", headers: this.authorization });
    const value: unknown = await response.json().catch(() => null);
    if (!response.ok) throw new Error(failureSchema.safeParse(value).data?.error ?? "host_media_unavailable");
    return mediaClearResult.parse(value);
  }

  /** With a room, the description is that room's alone, and the site also answers the room's creator where it hosts the room. */
  async describe(signal?: AbortSignal, roomId?: string): Promise<NativeHostingDescription> {
    const url = roomId === undefined ? this.descriptionURL : `${this.descriptionURL}?room=${encodeURIComponent(roomId)}`;
    return descriptionSchema.parse(await (await hostingRequest(url, this.authorization, signal)).json());
  }

  async snapshot(roomId: string, signal?: AbortSignal): Promise<Blob> {
    return snapshot(`${this.roomsURL}/${encodeURIComponent(roomId)}/backup`, this.authorization, signal);
  }

  async restore(archive: Blob, roomId?: string): Promise<RoomSummary> {
    const url = roomId === undefined ? `${this.roomsURL}/backup` : `${this.roomsURL}/${encodeURIComponent(roomId)}/backup`;
    const result = await restoreRequest(url, this.authorization, archive, z.object({ room: roomSummarySchema }), "room_restore_unconfirmed");
    return result.room;
  }

  async importCopy(archive: Blob, creatorId: string, sessionId: string): Promise<RoomSummary> {
    const headers = new Headers(this.authorization);
    headers.set("X-Piik-Session", sessionId);
    headers.set("Content-Type", "application/zip");
    const { response, value, cause } = await submission(fetch(`${this.roomsURL}/copy`, { method: "POST", headers, body: archive }));
    if (response?.ok) {
      const result = z.object({ room: roomSummarySchema }).safeParse(value);
      if (result.success && result.data.room.creatorId === creatorId) return result.data.room;
    } else if (response) {
      const failure = failureSchema.extend({ roomId: roomSchema.shape.id.optional() }).safeParse(value);
      if (failure.success) {
        if (failure.data.error === "room_created_connection_failed")
          throw new RoomCreationInterrupted(failure.data.roomId, true, { cause });
        if (failure.data.error === "room_creation_unconfirmed")
          throw new RoomCreationInterrupted(failure.data.roomId, false, { cause });
        if (submissionRejected(response.status, failure.data.error))
          throw new Error(failure.data.error, { cause });
        throw new RoomCreationInterrupted(failure.data.roomId, false, { cause });
      }
    }
    throw new RoomCreationInterrupted(undefined, false, { cause });
  }
}

/** Domain authority is restored by its same-origin service, independently of room hosts. */
export class NativeDomainHosting {
  constructor(private readonly authorization: HeadersInit) {}

  async snapshot(signal?: AbortSignal): Promise<Blob> {
    return snapshot("/channel/backup", this.authorization, signal);
  }

  async restore(archive: Blob): Promise<string> {
    const result = await restoreRequest("/channel/backup", this.authorization, archive, z.object({ domainId: z.uuid() }),
      "domain_restore_unconfirmed").catch(noRestoreSpace("domain_storage_full"));
    return result.domainId;
  }
}

/** One submitted archive's answer. The cause keeps what a report needs and the person's message leaves out: the network's
 *  error, or the status with the writer's own code. */
async function submission(sent: Promise<Response>): Promise<{ response: Response | null; value: unknown; cause: unknown }> {
  let response: Response;
  try { response = await sent; } catch (cause) { return { response: null, value: null, cause }; }
  const value: unknown = await response.json().catch(() => null);
  return { response, value, cause: answered(response.status, value) };
}

function answered(status: number, value: unknown): Error {
  return new Error(`http_${status}`, { cause: failureSchema.safeParse(value).data?.error });
}

async function restoreRequest<T>(url: string, authorization: HeadersInit, archive: Blob, success: z.ZodType<T>,
  unconfirmed: string): Promise<T> {
  const { response, value, cause } = await submission(fetchHosting(url, authorization, archive));
  if (response?.ok) {
    const result = success.safeParse(value);
    if (result.success) return result.data;
  } else if (response && response.status >= 400) {
    const failure = failureSchema.safeParse(value);
    if (failure.success && submissionRejected(response.status, failure.data.error))
      throw new Error(failure.data.error, { cause });
  }
  throw new Error(unconfirmed, { cause });
}

// Both room submission endpoints distinguish an unavailable command queue from a lost writer reply.
function submissionRejected(status: number, error: string): boolean {
  return (status >= 400 && status < 500) || (status === 503 && error === "hosting_unavailable")
    || (status === 507 && error === "restore_scratch_limit");
}

// Both Native writers start the ZIP with a local file header. A successful HTTP response can still be
// empty or contain a substitute page. Leave archive versions and record validation to the importer.
async function snapshot(url: string, authorization: HeadersInit, signal?: AbortSignal): Promise<Blob> {
  const response = await hostingRequest(url, authorization, signal);
  const archive = await response.blob();
  if (await archive.slice(0, 4).text() !== "PK\x03\x04") throw new Error("backup_failed");
  return archive;
}

async function hostingRequest(url: string, authorization: HeadersInit, signal?: AbortSignal): Promise<Response> {
  const response = await fetchHosting(url, authorization, undefined, signal);
  if (response.status !== 200) {
    const value: unknown = await response.json().catch(() => null);
    const failure = failureSchema.safeParse(value);
    throw new Error(failure.success ? failure.data.error : "backup_failed", { cause: answered(response.status, value) });
  }
  return response;
}

const failureSchema = z.object({ error: z.string().min(1) });

function fetchHosting(url: string, authorization: HeadersInit, archive?: Blob, signal?: AbortSignal): Promise<Response> {
  const headers = new Headers(authorization);
  if (archive) headers.set("Content-Type", "application/zip");
  return fetch(url, { method: archive ? "PUT" : "GET", headers, body: archive, signal });
}
