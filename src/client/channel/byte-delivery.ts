import { RANGE_BYTES } from "../../shared/core-limits";
import { debugEvent } from "../lib/debug";
import { loadRoomHosting } from "./hosting";
import type { ByteDelivery as Core, OutgoingFrames } from "../../../crates/browser/pkg/piik_browser";
import type { ChannelFileKey, ChannelFilePlan, ChannelPair, WatchBytePlan } from "./protocol";

export interface WatchKey { roomId: string; activityId: string; resourceId: string }
export type ByteKey = ({ kind: "file" } & ChannelFileKey) | ({ kind: "watch" } & WatchKey);
type ByteScope = ({ kind: "file" } & ChannelFileKey) | { kind: "watch"; roomId: string; activityId: string };
export interface ByteReply { mediaType?: string; totalSize?: number; bytes: Uint8Array<ArrayBuffer>; eof: boolean }
interface ControlBody<K> { type: string; key: K; requestId: string }
type Control = { kind: "file"; body: ControlBody<ChannelFileKey> } | { kind: "watch"; body: ControlBody<WatchKey> };
type Effect =
  | { type: "send_control"; peer: string; control: Control }
  | { type: "send_reply"; peer: string; key: ByteKey; requestId: string; frames: OutgoingFrames }
  | { type: "drop_scope"; peer: string; scope: ByteScope }
  | { type: "drop_request"; peer: string; requestId: string }
  | { type: "read"; key: ByteKey; requestId: string; offset: number; length: number | null }
  | { type: "cancel_read"; requestId: string }
  | { type: "received"; requestId: string; result: ByteReply }
  | { type: "failed"; requestId: string; code: string }
  | { type: "write"; key: ChannelFileKey; offset: number; bytes: Uint8Array<ArrayBuffer> }
  | { type: "complete"; key: ChannelFileKey }
  | { type: "download_failed"; key: ChannelFileKey; code: string };
type Hosting = Awaited<ReturnType<typeof loadRoomHosting>>;
interface Runtime { module: Hosting; core: Core; lifetime: AbortController }

/** A pair's control and bulk lanes. A labelled frame waits in the bulk queue until sent or dropped by a label. */
export type LaneData = string | Uint8Array | OutgoingFrames;
/** The writer reports a full queue synchronously, before the send promise settles. */
export interface ControlAdmission { readonly cancel: boolean; busy?: boolean }
export interface ByteLanes {
  send(peer: string, kind: "control" | "chunk", data: LaneData, labels?: readonly string[], control?: ControlAdmission): Promise<void>;
  drop(peer: string, label: string): void;
}
/** The file reader's local side: held files and download sinks. */
export interface FileOwner {
  /** Only the current owner of this exact watch may expose its selected file. */
  watchFile?(roomId: string, activityId: string, resourceId: string): File | undefined;
  /** Rejects when this session no longer holds the file. */
  read(key: ChannelFileKey, offset: number, length: number): Promise<Uint8Array>;
  /** Answered with `written`, or with `cancelDownload` when the sink fails. */
  write(key: ChannelFileKey, offset: number, bytes: Uint8Array<ArrayBuffer>): void;
  complete(key: ChannelFileKey): void;
  failed(key: ChannelFileKey, code: string): void;
}

const scopeLabel = (scope: ByteKey | ByteScope) => JSON.stringify(scope.kind === "file"
  ? ["file", scope.roomId, scope.messageSeq, scope.attachmentId] : ["watch", scope.roomId, scope.activityId]);
const laneClosed = new Set(["data_channel_unavailable", "peer_data_unavailable"]);

function sameDownstream(before: readonly string[], after: readonly string[]): boolean {
  if (before.length !== after.length) return false;
  if (before === after || before.every((peer, i) => peer === after[i])) return true;
  const peers = new Set(before);
  return after.every(peer => peers.has(peer));
}

/** The session's one engine for file and watch bytes: its plans, its lanes and its effects. */
export class ByteDelivery {
  private sessionId: string | null = null;
  private lifetime = new AbortController();
  private runtime: Promise<Runtime> | null = null;
  private projecting = false;
  private readonly retiring: [ChannelFileKey, boolean][] = [];
  private readonly watchSlices = new Map<string, FileReader>();
  private files: ChannelFilePlan[] = [];
  private watch: WatchBytePlan[] = [];
  /** Last notification logged for each watch peer. The engine still receives every notification. */
  private readonly loggedLanes = new Map<string, Map<string, boolean>>();
  private roomPeers: [string, string[]][] = [];
  /** The session's own reads, until `received` or `failed`. */
  private reads = new Map<string, { key: ByteKey; offset: number; length: number | null; settle(outcome: ByteReply | string): void }>();
  diagnosticReads() {
    return [...this.reads].map(([requestId, { key, offset, length }]) => ({ requestId, ...key, offset, length }));
  }
  constructor(private lanes: ByteLanes, private owner: FileOwner) {}

  update(sessionId: string, watch: WatchBytePlan[], pairs: Pick<ChannelPair, "peerId" | "rooms">[]): void {
    if (this.sessionId !== sessionId) this.reset();
    this.sessionId = sessionId;
    if (watch.length || this.watch.length) {
      const prior = new Map(this.watch.map(plan => [plan.activityId, plan]));
      for (const plan of watch) {
        const previous = prior.get(plan.activityId);
        prior.delete(plan.activityId);
        const downstreamChanged = !!previous && !sameDownstream(previous.downstream, plan.downstream);
        const upstreamChanged = !!previous && previous.upstream !== plan.upstream;
        if (!previous || upstreamChanged || downstreamChanged || previous.receiving !== plan.receiving) {
          const logged = this.loggedLanes.get(plan.activityId);
          if (logged && (upstreamChanged || downstreamChanged)) {
            const retained = new Set(plan.downstream);
            for (const peer of logged.keys()) {
              if (peer !== plan.upstream && !retained.has(peer)) logged.delete(peer);
            }
          }
          debugEvent("watch", "delivery-changed", { activityId: plan.activityId, receiving: plan.receiving,
            upstreamChanged, downstreamChanged, downstreamCount: plan.downstream.length,
            input: !plan.upstream ? "none" : plan.upstream === plan.source.sessionId ? "source" : "peer" });
        }
      }
      for (const activityId of prior.keys()) {
        this.loggedLanes.delete(activityId);
        debugEvent("watch", "delivery-ended", { activityId });
      }
    }
    this.watch = watch;
    this.roomPeers = pairs.map(pair => [pair.peerId, pair.rooms]);
    this.project();
  }
  /** The file plans the attachment owner admits: readable rooms, messages not removed. */
  setFiles(plans: ChannelFilePlan[]): void {
    this.files = plans;
    this.project();
  }
  control(peer: string, frame: string): void { this.demand(core => core.control(peer, frame)); }
  chunk(peer: string, frame: Uint8Array): void { this.demand(core => core.chunk(peer, frame)); }
  /** Both lanes of the pair are open, or one of them closed. */
  lane(peer: string, ready: boolean, canCancel?: () => boolean): void {
    for (const plan of this.watch) {
      const input = plan.upstream === peer;
      if (!input && !plan.downstream.includes(peer)) continue;
      let logged = this.loggedLanes.get(plan.activityId);
      if (!logged) {
        logged = new Map();
        this.loggedLanes.set(plan.activityId, logged);
      }
      if (logged.get(peer) === ready) continue;
      logged.set(peer, ready);
      debugEvent("watch", "lane-notified", { activityId: plan.activityId, input, ready });
    }
    this.current(core => ready ? core.peer_ready(peer) : canCancel?.() ? core.bulk_lost(peer) : core.peer_lost(peer));
  }

  /** Resolves with the read's id once the engine has it. `settle` gets its reply or code once, unless cancelled. */
  async read(key: ByteKey, offset: number, length: number | null, settle: (outcome: ByteReply | string) => void): Promise<string> {
    const runtime = await this.ensure();
    if (!this.live(runtime)) throw new Error("disconnected");
    const id = crypto.randomUUID();
    this.reads.set(id, { key, offset, length, settle });
    this.invoke(runtime, core => core.read(JSON.stringify(key), id, BigInt(offset), length ?? undefined));
    return id;
  }
  cancel(id: string): void {
    if (this.reads.delete(id)) this.current(core => core.cancel(id));
  }
  /** The session schedules projection before the attachment owner supplies its plans. Retire
   * in-flight pulls in that same projection, before the engine sees the withdrawn plan. */
  suspendDownload(key: ChannelFileKey): void {
    if (!this.runtime) return;
    this.retiring.push([key, true]);
    this.project();
  }
  async startDownload(key: ChannelFileKey, current?: () => boolean): Promise<void> {
    const runtime = await this.ensure();
    if (!this.live(runtime)) throw new Error("disconnected");
    if (current && !current()) return;
    this.invoke(runtime, core => core.start_download(JSON.stringify(key)));
  }
  cancelDownload(key: ChannelFileKey): void {
    if (!this.runtime) return;
    this.retiring.push([key, false]);
    this.project();
  }
  async written(key: ChannelFileKey, offset: number, length: number, current?: () => boolean): Promise<void> {
    const runtime = await this.runtime;
    if (!runtime || !this.live(runtime)) throw new Error("disconnected");
    if (current && !current()) return;
    this.invoke(runtime, core => core.written(JSON.stringify(key), BigInt(offset), length));
  }

  reset(): void {
    const runtime = this.runtime, reads = [...this.reads.values()];
    this.lifetime.abort(); this.lifetime = new AbortController();
    for (const reader of this.watchSlices.values()) reader.abort();
    this.watchSlices.clear();
    this.sessionId = null; this.runtime = null; this.projecting = false;
    this.retiring.length = 0;
    this.files = []; this.watch = []; this.loggedLanes.clear(); this.roomPeers = []; this.reads.clear();
    for (const read of reads) read.settle("disconnected");
    if (runtime) void runtime.then(value => value.core.free()).catch(() => {});
  }

  private plan(core: Core): Effect[] {
    const retiring = this.retiring.length ? JSON.stringify(this.retiring.splice(0)) : undefined;
    return core.update(JSON.stringify(this.files), JSON.stringify(this.watch), JSON.stringify(this.roomPeers), retiring);
  }
  /** Resolves once the engine can read. A player waits here before it starts the clocks of its own reads. */
  async ready(): Promise<void> { await this.ensure(); }
  private ensure(): Promise<Runtime> {
    if (!this.sessionId) return Promise.reject(new Error("disconnected"));
    if (this.runtime) return this.runtime;
    const sessionId = this.sessionId, lifetime = this.lifetime;
    const runtime = loadRoomHosting().then(async module => {
      await module.initializeRuntime();
      lifetime.signal.throwIfAborted();
      const runtime = { module, core: new module.ByteDelivery(sessionId), lifetime };
      try { this.effects(runtime, this.plan(runtime.core)); }
      catch (error) { runtime.core.free(); throw error; }
      return runtime;
    });
    // A failed load is not a runtime; the next demand loads again.
    runtime.catch(() => { if (this.runtime === runtime) this.runtime = null; });
    return this.runtime = runtime;
  }
  /** One projection per turn, after every plan of the snapshot has arrived. */
  private project(): void {
    if (!this.sessionId) return;
    if (!this.runtime) {
      if (this.files.length || this.watch.length) void this.ensure().catch(() => {});
      return;
    }
    if (this.projecting) return;
    this.projecting = true;
    const pending = this.runtime;
    void pending.then(runtime => {
      if (this.live(runtime)) this.flushPlan(runtime);
    }).catch(() => { if (this.runtime === pending) this.projecting = false; });
  }
  private demand(work: (core: Core) => Effect[]): void {
    void this.ensure().then(runtime => this.invoke(runtime, work)).catch(() => {});
  }
  private current(work: (core: Core) => Effect[]): void {
    if (this.runtime) void this.runtime.then(runtime => this.invoke(runtime, work)).catch(() => {});
  }
  private live(runtime: Runtime): boolean { return runtime.lifetime === this.lifetime && !runtime.lifetime.signal.aborted; }
  // A read, write or lane callback can already be queued when the room
  // withdraws its grants. Apply the latest snapshot before consuming it.
  private flushPlan(runtime: Runtime): void {
    if (!this.projecting) return;
    this.projecting = false;
    this.effects(runtime, this.plan(runtime.core));
  }
  private invoke(runtime: Runtime, work: (core: Core) => Effect[]): void {
    if (this.live(runtime)) this.flushPlan(runtime);
    if (this.live(runtime)) this.effects(runtime, work(runtime.core));
  }

  private watchFile(key: WatchKey): File | undefined {
    // Core authorizes the activity, including child resources of multi-file sources.
    // A selected local file admits only its own root.
    if (!this.watch.some(plan => plan.roomId === key.roomId && plan.activityId === key.activityId &&
      plan.source.sessionId === this.sessionId && plan.source.format === "file" && plan.source.resourceId === key.resourceId))
      return undefined;
    try { return this.owner.watchFile?.(key.roomId, key.activityId, key.resourceId); }
    catch { return undefined; }
  }

  private readWatchFile(runtime: Runtime, requestId: string, key: WatchKey, offset: number, length: number | null): void {
    const fail = (code = "source_failed") => this.invoke(runtime, core => core.read_failed(requestId, code));
    try {
      const file = this.watchFile(key);
      if (!file || !Number.isSafeInteger(file.size) || file.size <= 0 ||
        (file.type !== "video/mp4" && file.type !== "video/webm")) return fail();
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > file.size || length === null ||
        !Number.isSafeInteger(length) || length <= 0 || length > RANGE_BYTES) return fail("invalid_range");
      const end = offset + Math.min(length, file.size - offset);
      const reader = new FileReader();
      this.watchSlices.set(requestId, reader);
      reader.onloadend = () => {
        if (!this.live(runtime) || !this.watchSlices.delete(requestId)) return;
        const bytes = reader.result;
        if (!(bytes instanceof ArrayBuffer) || bytes.byteLength !== end - offset || this.watchFile(key) !== file) return fail();
        const description = JSON.stringify({ mediaType: file.type, totalSize: file.size, eof: end === file.size });
        this.invoke(runtime, core => core.read_result(requestId, new Uint8Array(bytes), description));
      };
      reader.readAsArrayBuffer(file.slice(offset, end));
    } catch {
      this.watchSlices.delete(requestId);
      fail();
    }
  }

  private effects(runtime: Runtime, effects: Effect[]): void {
    const sendFailed = (to: string, key: ByteKey, requestId: string, reply = false) => (error: unknown) => {
      const code = error instanceof Error ? error.message : String(error);
      // A closing bulk writer rejects before the lane reports its loss. Only that
      // notification knows whether the original control lane can still cancel.
      if (reply && code === "data_channel_unavailable") return;
      // closeData already reported this lifetime. Its pending sends can reject after readmission.
      if (code === "peer_data_unavailable" && error instanceof DOMException && error.name === "AbortError") return;
      if (laneClosed.has(code)) return this.invoke(runtime, core => core.peer_lost(to));
      this.lanes.drop(to, requestId);
      this.invoke(runtime, core => core.send_failed(to, JSON.stringify(key), requestId, code === "data_channel_busy" ? "busy" : code));
    };
    // Failing one file range can cancel other pulls from this batch. Keep only
    // refusals still awaiting Core, including any pulls it dispatches in turn.
    let refused: Map<string, () => Effect[]> | undefined;
    let index = 0;
    while (this.live(runtime)) {
      if (index === effects.length) {
        if (!refused?.size) return;
        const [id, fail] = refused.entries().next().value!;
        refused.delete(id);
        effects = fail();
        index = 0;
        continue;
      }
      const effect = effects[index++];
      switch (effect.type) {
        case "send_control": {
          const { kind, body } = effect.control;
          if (body.type === "cancel" && refused?.delete(body.requestId)) break;
          const control: ControlAdmission = { cancel: body.type === "cancel" };
          const frame = new TextDecoder().decode(runtime.module.encode_control(JSON.stringify(effect.control)));
          const sent = this.lanes.send(effect.peer, "control", frame, undefined, control);
          if (control.busy && body.type === "pull") {
            refused ??= new Map();
            refused.set(body.requestId, () => runtime.core.send_failed(effect.peer, JSON.stringify({ kind, ...body.key }), body.requestId, "busy"));
          }
          // A failed error or cancel is not reported: its peer learns from its own plan or lane.
          void sent.catch(body.type === "pull" && !control.busy ? sendFailed(effect.peer, { kind, ...body.key } as ByteKey, body.requestId) : () => {});
          break;
        }
        case "send_reply":
          void this.lanes.send(effect.peer, "chunk", effect.frames, [effect.requestId, scopeLabel(effect.key)])
            .finally(() => effect.frames.free()).catch(sendFailed(effect.peer, effect.key, effect.requestId, true));
          break;
        case "drop_scope": this.lanes.drop(effect.peer, scopeLabel(effect.scope)); break;
        case "drop_request": this.lanes.drop(effect.peer, effect.requestId); break;
        case "read": {
          const { requestId, key } = effect;
          if (key.kind === "watch") {
            this.readWatchFile(runtime, requestId, key, effect.offset, effect.length);
            break;
          }
          if (effect.length === null) { this.invoke(runtime, core => core.read_failed(requestId, "source_failed")); break; }
          const { kind: _kind, ...file } = key;
          void this.owner.read(file, effect.offset, effect.length).then(
            bytes => this.invoke(runtime, core => core.read_result(requestId, bytes)),
            () => this.invoke(runtime, core => core.read_failed(requestId, "unavailable")));
          break;
        }
        case "cancel_read": {
          const reader = this.watchSlices.get(effect.requestId);
          this.watchSlices.delete(effect.requestId);
          reader?.abort();
          break;
        }
        case "received": case "failed": {
          const read = this.reads.get(effect.requestId);
          this.reads.delete(effect.requestId);
          read?.settle(effect.type === "received" ? effect.result : effect.code);
          break;
        }
        case "write": this.owner.write(effect.key, effect.offset, effect.bytes); break;
        case "complete": this.owner.complete(effect.key); break;
        case "download_failed": this.owner.failed(effect.key, effect.code); break;
      }
    }
  }
}
