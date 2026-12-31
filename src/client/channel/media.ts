import { keepPlaying, type SoundCount, type SoundCounts } from "../media/live-sound";
import { liveAudioTrack } from "../media/viewer-playback";
import { panelVideoRows, readRtcSample, rememberVideoQp, videoProgressProbe } from "../lib/debug-webrtc";
import { observePicture, samePictureAttempt, watchPictureWithdrawal } from "./picture-proof";
import type { PictureSignal } from "./protocol";
import { voiceKey } from "./room-recovery";
import type { ControlAdmission, LaneData } from "./byte-delivery";
import { currentCandidateGeneration } from "../webrtc/linear-ice-candidate";
import { observeDecodedFrameProof } from "../media/decoded-frame-proof";
import { holdPictureAudio, observeScreenAudio, setPictureAudio } from "../media/screen-audio";
import { collectConnectionMetrics, collectTrackConnectionMetrics, createStatsAccumulator, decodedVideoFrameSamples, decodedVideoMimeType, type LimitedWindow, type StatsAccumulator } from "../webrtc/stats";
import { P2pQualityProbe } from "../media/candidate-quality-probe";
import { VIEWER_QUALITY_EVIDENCE_INTERVAL_MS } from "../../shared/protocol";
import { CHANNEL_EVENT_BYTES, QUALITY_EVIDENCE_MS, SCREEN_PREPARE_MS } from "../../shared/core-limits";
import { hasPeerTransport } from "../webrtc/availability";
import type { ChannelCommand, ChannelPair, ChannelPublication, ChannelSignal, ChannelSnapshot } from "./protocol";
import type { ChannelMediaMetric, ChannelMediaMetrics, ChannelScreenInput, ScreenPresentation, ScreenBufferStatus, ReceiveStage } from "./types";
import { ChannelTransport, configuredScreenCopyCost, type OutgoingMedia, type ReplayCandidates } from "./transport";
import { applyCaptureProfile, QUALITY_PROFILES, screenAudioBitrate, screenContentHint, type QualityProfile } from "../media/quality";
import { automaticVideoCodecPreference, manualVideoCodecPreference, VP8_ONLY_VIDEO_CODEC, type BrowserVideoCodecPreference, type SenderVideoCodec } from "../webrtc/video-codec";
import { preferredVideoCodecForTrack, verifyManualVideoCodec } from "../webrtc/video-codec-preflight";
import { BrowserEncodingPool } from "../media/browser-encoding-pool";
import { browserDebugProbes, debugError, debugEvent } from "../lib/debug";
import { appendSenderRates, externalScreenCopies, sampleSenderRates, type SenderRates, type SenderRateSample } from "./sender-rates";
import { sampleRtcStats, waitForConnectionOperation } from "../webrtc/connection-operation";

interface Peer {
  plan: ChannelPair;
  transport: ChannelTransport;
  inputs: Map<string, MediaInput>;
  relayFailures?: Map<string, { input: MediaInput; strict?: SenderVideoCodec; reported: boolean }>;
  picture?: { binding: PictureSignal; stream: MediaStream; video: MediaStreamTrack; receiver: RTCRtpReceiver; floor: MediaInput;
    proof: ReturnType<typeof observePicture>; foreground: boolean; pendingAck: boolean; releaseAudio?: () => void };
  roomDataReady: Set<string>;
}

interface MediaInput {
  audioSource?: MediaStream;
  releaseAudio?: () => void;
  returningAudio?: { stream: MediaStream; finish: () => void };
  stream: MediaStream;
  video: MediaStreamTrack | undefined;
  audio: MediaStreamTrack | undefined;
  receiver: RTCRtpReceiver | undefined;
  ready: boolean;
  decodedWhileDisconnected?: boolean;
  shown?: boolean;
  presentationReady?: boolean;
  qualityApprovedUntil?: number;
  switchReady?: boolean;
  strict?: SenderVideoCodec;
  // Decode history follows the receiver and track, even through Auto or a new stream wrapper.
  decodedBefore?: boolean;
  /** An established outgoing copy can follow an Auto replacement while this receiver proves itself. */
  previousRelayVideo?: MediaStreamTrack;
  changingUntil?: number;
  failed?: true | "video_unavailable";
  incumbent?: MediaInput;
  stopQuality?: () => void;
  stopProof?: () => void;
  release?: () => void;
  relay?: {
    controller: AbortController;
    strict?: SenderVideoCodec;
    codec?: BrowserVideoCodecPreference;
    refused?: "format" | "unavailable";
  };
  lastDecodeSample?: { framesDecoded: number; observedAtMs: number };
  metrics?: Map<string, StatsAccumulator>;
  viewerProgress?: ReturnType<typeof videoProgressProbe>;
}

function pictureForInput(peer: Peer, flowId: string, input: MediaInput) {
  const picture = peer.picture;
  return picture?.binding.flowId === flowId && picture.floor === input ? picture : undefined;
}

export type VoicePlaybackObservation =
  | { stage: "voice_playing" }
  | { stage: "voice_play_rejected"; exceptionName: "NotAllowedError" | "NotSupportedError" | "AbortError" | "unknown" };

export type ReceiverObservation =
  | { stage: "assigned"; publicationId: string; inputFlowId: string | null }
  | { stage: "associated" | "decoded" | "presented" }
  | { stage: "last_decode_sample"; framesDecoded: number; observedAtMs: number }
  | { stage: "playback_error"; code?: number }
  | { stage: "inbound_stats"; kind: "video" | "audio"; bytesReceived?: number; packetsReceived?: number; framesDecoded?: number }
  | VoicePlaybackObservation;

export interface ReceiverHistory {
  recordReceiver(pairId: string, flowId: string, observation: ReceiverObservation): Promise<void> | void;
  retainReceiverStats(reading: Promise<void>): void;
}

export class CaptureQualityRollbackError extends AggregateError {}

function unsupportedState(codec?: SenderVideoCodec) {
  return codec ? `codec_unsupported_${codec === "h265" ? "hevc" : codec}` as const : "video_unavailable";
}

const isStandby = (plan: ChannelPair) => !plan.rooms.length && !plan.incoming.length && !plan.outgoing.length;

// Cap both sides of a signaling interruption, including many tiny candidates.
export const MAX_PENDING_SIGNALS = 256;

// Covers the observed cold start on Windows while bounding how long a
// speculative pair can wait on an unresponsive capability API.
const STANDBY_PREPARATION_MS = 1_000;

interface InitialStandby {
  session?: { id: string; iceServers: RTCIceServer[] };
  lifetime: AbortController;
  signals: { pairId: string; peerId: string; payload: ChannelSignal }[];
  remaining: number;
  timer: ReturnType<typeof setTimeout>;
}

export class ChannelMedia {
  private initial?: InitialStandby;
  private signalingSuspended = false;
  // A null runtime records that a pair still in the plan has failed. A new attempt comes as a new pair.
  private peers = new Map<string, Peer | null>();
  private publications: ChannelSnapshot["publications"] = [];
  private subscriptions: ChannelSnapshot["subscriptions"] = [];
  private localOutputs?: readonly string[];
  // A selected flow can outlive a failed acquisition of its transport.
  private plans: ChannelPair[] = [];
  private rooms: ChannelSnapshot["channel"]["rooms"] = [];
  /** The voices of rooms that lost their writer a moment ago. Their players and senders wait, silent, for the same voice
   *  under the ID of the new writer. */
  private readonly returning = new Map<string, { shown: ChannelPublication; inputId: string }>();
  private local = new Map<string, { stream: MediaStream; lifetime: AbortController; profile?: QualityProfile; codec?: BrowserVideoCodecPreference;
    paused?: boolean; editingCodec?: (peer: Peer, flowId: string) => boolean }>();
  private streams = new Map<string, MediaStream>();
  private screenInputs = new Map<string, ChannelScreenInput[]>();
  private receiveStages = new Map<string, ReceiveStage | null>();
  // A receiver can keep its RTP counters across an MSID change, even when
  // the old input has already retired before the replacement track arrives.
  private receiverFlows = new WeakMap<RTCRtpReceiver, string>();
  private relayMedia = new Map<string, { tracks: MediaStreamTrack[]; player: HTMLMediaElement; leave(): void }>();
  private videoPool = new BrowserEncodingPool();
  private senderRateSamples = new Map<ChannelTransport, SenderRateSample>();

  constructor(private send: (command: ChannelCommand) => void,
    private changed: (streams: ReadonlyMap<string, MediaStream>, screenInputs: ReadonlyMap<string, readonly ChannelScreenInput[]>) => void,
    private data?: (peer: string, kind: "control" | "chunk", data: string | Uint8Array) => void,
    private dataState?: (peer: string, ready: boolean, canCancel?: () => boolean) => void,
    private input?: (pairId: string, channel: RTCDataChannel | null) => void,
    private buffering?: { target(): number | null; isLocalScreen?(publicationId: string): boolean; changed(status: ScreenBufferStatus): void },
    private receiverHistory?: () => ReceiverHistory | undefined) {}

  private *peerRuntimes(): IterableIterator<Peer> {
    for (const peer of this.peers.values()) if (peer) yield peer;
  }

  refreshScreenBufferTarget(): void {
    const screenTarget = this.buffering?.target() ?? null;
    let status: ScreenBufferStatus = null;
    for (const peer of this.peerRuntimes()) for (const [id, input] of peer.inputs) {
      const publicationId = peer.plan.incoming.find(flow => flow.id === id)?.publicationId;
      const publication = this.publications.find(publication => publication.id === publicationId);
      if (!publication) continue;
      const viewerScreen = publication.kind === "screen" && !this.buffering?.isLocalScreen?.(publication.id);
      const tracks = input.stream.getTracks();
      // Prime the candidate before it takes over playback from the current picture.
      const trial = pictureForInput(peer, id, input);
      for (const receiver of peer.transport.pc.getReceivers()) {
        if (receiver.track !== trial?.video && !tracks.includes(receiver.track)) continue;
        if (!("jitterBufferTarget" in receiver)) {
          if (viewerScreen && status !== "failed") status = "unsupported";
          continue;
        }
        try {
          const buffered = receiver as RTCRtpReceiver & { jitterBufferTarget: number | null };
          // Native forwarding may reuse an audio MID from a screen for room voice.
          const target = viewerScreen ? screenTarget : null;
          if (buffered.jitterBufferTarget !== target) buffered.jitterBufferTarget = target;
          if (viewerScreen) status ??= "supported";
        } catch { if (viewerScreen) status = "failed"; }
      }
    }
    this.buffering?.changed(status);
  }

  setLocal(id: string, stream: MediaStream, profile?: QualityProfile, codec?: BrowserVideoCodecPreference, paused = this.local.get(id)?.paused): void {
    this.takeLocal(id);
    this.local.set(id, { stream, lifetime: new AbortController(), profile, codec, paused });
    this.refresh();
  }

  localProfile(id: string): QualityProfile | undefined {
    return this.local.get(id)?.profile;
  }

  setLocalPaused(id: string, paused: boolean): void {
    const local = this.local.get(id);
    if (!local) return;
    local.paused = paused;
    this.refresh();
  }

  async configureLocalCodec(id: string, codec: BrowserVideoCodecPreference, publish?: () => Promise<void>): Promise<void> {
    const local = this.local.get(id);
    if (!local) throw new Error("capture_unavailable");
    if (local.editingCodec) throw new Error("operation_pending");
    const previous = local.codec ?? VP8_ONLY_VIDEO_CODEC;
    const current = () => this.local.get(id) === local;
    const outputs = [...this.peerRuntimes()].flatMap(peer => peer.plan.outgoing
      .filter(flow => flow.publicationId === id && flow.inputFlowId === null)
      .map(flow => ({ peer, flowId: flow.id })));
    // A viewer joining during the edit must start with the committed family.
    local.editingCodec = (peer, flowId) => outputs.some(output => output.peer === peer && output.flowId === flowId);
    const owns = ({ peer, flowId }: typeof outputs[number]) => this.peers.get(peer.plan.id) === peer &&
      peer.plan.outgoing.some(flow => flow.id === flowId && flow.publicationId === id && flow.inputFlowId === null);
    const apply = async ({ peer, flowId }: typeof outputs[number], next: BrowserVideoCodecPreference) =>
      peer.transport.configureVideoCodec(flowId, next.primary, next.vp8Fallback, !!next.strict, local.lifetime.signal);
    const results = await Promise.allSettled(outputs.map(output => apply(output, codec)));
    try {
      if (!current()) throw new DOMException("Capture replaced", "AbortError");
      for (const [index, result] of results.entries()) {
        if (!owns(outputs[index])) continue;
        if (result.status === "rejected") throw result.reason;
        if (result.value.some(outcome => outcome !== "applied")) throw new Error("capture_codec_not_negotiated");
      }
      await publish?.();
      if (!current()) throw new DOMException("Capture replaced", "AbortError");
      local.codec = codec;
    } catch (error) {
      if (current()) await Promise.all(results.map(async (result, index) => {
        const output = outputs[index];
        if (!owns(output)) return;
        if (result.status === "fulfilled" && !result.value.some(outcome => outcome === "applied" || outcome === "unverified")) return;
        try {
          const restored = await apply(output, previous);
          if (restored.some(outcome => outcome !== "applied")) throw new Error("capture_codec_not_negotiated");
        } catch (failure) {
          debugError("webrtc", "codec-rollback-failed", failure, { publicationId: id, flowId: output.flowId });
        }
      }));
      throw error;
    } finally {
      local.editingCodec = undefined;
      if (current()) this.refresh();
    }
  }

  async configureLocal(id: string, profile: QualityProfile, publish?: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const local = this.local.get(id);
    if (!local?.profile) throw new Error("capture_unavailable");
    const previous = local.profile;
    const { signal } = local.lifetime;
    const capture = (next: QualityProfile, from: QualityProfile) =>
      waitForConnectionOperation(signal, () => applyCaptureProfile(local.stream, next, from));
    const senders = (settings: QualityProfile, restoring = false) => [...this.peerRuntimes()].flatMap(peer => peer.plan.outgoing
      .filter(flow => flow.publicationId === id && flow.inputFlowId === null)
      .map(flow => peer.transport.configureVideo(flow.id, settings, restoring)));
    try {
      await capture(profile, previous);
      signal.throwIfAborted();
      const applied = await Promise.allSettled(senders(profile));
      const failure = applied.find(result => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
      signal.throwIfAborted();
      local.profile = profile;
      this.refresh();
      signal.throwIfAborted();
      await publish?.(signal);
    } catch (error) {
      if (!signal.aborted) {
        local.profile = previous;
        const [source, ...outputs] = await Promise.allSettled([capture(previous, profile), ...senders(previous, true)]);
        signal.throwIfAborted();
        if (source.status === "rejected") throw new CaptureQualityRollbackError([error, source.reason],
          error instanceof Error ? error.message : "operation_failed", { cause: error });
        // One viewer's sender does not end the share. Where it took the new settings, the refresh sends the old ones again.
        for (const output of outputs) if (output.status === "rejected") debugError("webrtc", "quality-rollback-failed", output.reason, { publicationId: id });
        this.refresh();
      }
      throw error;
    }
  }

  async configureLocalAudio(id: string, bitrate: number): Promise<void> {
    const local = this.local.get(id);
    if (!local?.profile) throw new Error("capture_unavailable");
    if (local.profile.maxAudioBitrate === bitrate) return;
    const previous = screenAudioBitrate(local.profile.maxAudioBitrate);
    const current = () => this.local.get(id) === local;
    const senders = (value: number) => [...this.peerRuntimes()].flatMap(peer => peer.plan.outgoing
      .filter(flow => flow.publicationId === id && flow.inputFlowId === null)
      .map(flow => peer.transport.configureAudio(flow.id, value)));
    try {
      const applied = await Promise.allSettled(senders(bitrate));
      const failure = applied.find(result => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
      if (!current()) throw new DOMException("Capture cancelled", "AbortError");
      local.profile = { ...local.profile, maxAudioBitrate: bitrate };
      this.refresh();
    } catch (error) {
      if (current()) {
        const restored = await Promise.allSettled(senders(previous));
        for (const result of restored) if (result.status === "rejected") debugError("webrtc", "audio-rollback-failed", result.reason, { publicationId: id });
      }
      throw error;
    }
  }

  hasLocal(id: string): boolean { return this.local.has(id); }

  // A retained stream can outlive its publication. Cancel the old owner's
  // waits even when the capture itself is moving to a new session.
  takeLocal(id: string): void {
    const local = this.local.get(id);
    this.local.delete(id);
    local?.lifetime.abort();
  }

  removeLocal(id: string): void {
    const stream = this.local.get(id)?.stream;
    this.takeLocal(id);
    this.refresh();
    // Only the capture owner stops tracks. Forwarders close their sender, never the source.
    stream?.getTracks().forEach(track => track.stop());
  }

  // The first PeerConnection can block the renderer while the GPU reports
  // encoder support. Ask asynchronously alongside channel startup. The result
  // never chooses a codec or decides whether the person can join.
  prepareStandby(): void {
    if (this.initial || this.peers.size || !hasPeerTransport()) return;
    const { resolution, maxFramerate, maxBitrate } = QUALITY_PROFILES["720p30"];
    let capabilities: MediaCapabilities;
    try {
      capabilities = globalThis.navigator?.mediaCapabilities;
      if (!capabilities?.encodingInfo) return;
    } catch { return; }
    const ready = () => {
      if (this.initial === pending) this.startStandby();
    };
    const pending: InitialStandby = {
      lifetime: new AbortController(), signals: [], remaining: CHANNEL_EVENT_BYTES,
      timer: setTimeout(ready, STANDBY_PREPARATION_MS),
    };
    this.initial = pending;
    void waitForConnectionOperation(pending.lifetime.signal, () => capabilities.encodingInfo({ type: "webrtc",
      video: { contentType: "video/H264", ...resolution, framerate: maxFramerate, bitrate: maxBitrate } }))
      .then(ready, ready);
  }

  cancelStandby(): void {
    const pending = this.initial;
    if (!pending) return;
    this.initial = undefined;
    clearTimeout(pending.timer);
    pending.lifetime.abort();
  }

  private startStandby(): void {
    const pending = this.initial;
    if (!pending) return;
    this.cancelStandby();
    if (!pending.session) return;
    this.syncPeers(pending.session.id, pending.session.iceServers);
    for (const { pairId, peerId, payload } of pending.signals) {
      const peer = this.peers.get(pairId);
      if (peer?.plan.peerId === peerId) peer.transport.signal(payload);
    }
  }

  private voicePlans(state: ChannelSnapshot, settling: (roomId: string) => boolean): ChannelPair[] {
    for (const old of this.publications) {
      if (old.kind !== "voice" || !settling(old.roomId) || state.publications.some(({ id }) => id === old.id)) continue;
      const key = voiceKey(old);
      if (!this.returning.has(key) || this.selectedInput(old.id)?.input.ready) this.returning.set(key, { shown: old, inputId: old.id });
    }
    if (!this.returning.size) return state.pairs;

    // A writer can go away again after naming a voice but before its audio arrives.
    const owners = new Map<string, string | undefined>();
    for (const publication of state.publications) {
      const owner = publication.kind === "voice" ? voiceKey(publication) : undefined;
      owners.set(publication.id, owner);
      const voice = owner && this.returning.get(owner);
      if (voice) voice.shown = publication;
    }
    const waiting = new Set<string>();
    for (const [key, { shown, inputId }] of this.returning) {
      const taken = (id: string) => owners.has(id) && owners.get(id) !== key;
      if (taken(inputId) || taken(shown.id) || !settling(shown.roomId) || !state.sessions.some(({ id }) => id === shown.sessionId)) {
        this.returning.delete(key);
      } else if (!owners.has(inputId)) waiting.add(inputId);
    }
    return !waiting.size ? state.pairs : state.pairs.map(pair => ({ ...pair, incoming: [...pair.incoming,
      ...this.plans.find(({ id }) => id === pair.id)?.incoming.filter(flow => waiting.has(flow.publicationId)) ?? []] }));
  }

  /** `settling`: whether the room lost its writer, or has it back, only a moment ago. */
  update(sessionId: string, state: ChannelSnapshot, connected = true, settling: (roomId: string) => boolean = () => false): void {
    // A relay probe can finish while the socket is down, before a sender exists.
    // Let the first connected plan report only failures that still apply.
    if (connected && this.signalingSuspended) {
      for (const peer of this.peerRuntimes()) {
        for (const failure of peer.relayFailures?.values() ?? []) failure.reported = false;
      }
      this.signalingSuspended = false;
    }
    this.rooms = state.channel.rooms;
    this.plans = this.voicePlans(state, settling);
    this.publications = state.publications;
    this.subscriptions = state.subscriptions;
    this.localOutputs = state.linkedOutputs?.localMedia;
    if (!connected) this.cancelStandby();
    const pending = this.initial;
    if (pending) {
      pending.session = this.plans.length ? { id: sessionId, iceServers: state.iceServers } : undefined;
      if (pending.signals.length) {
        const peers = new Map(this.plans.map(plan => [plan.id, plan.peerId]));
        pending.signals = pending.signals.filter(signal => peers.get(signal.pairId) === signal.peerId);
      }
      if (this.plans.every(isStandby)) this.refresh();
      else this.startStandby();
      return;
    }
    this.syncPeers(sessionId, state.iceServers, connected);
  }

  private syncPeers(sessionId: string, iceServers: RTCIceServer[], connected = true): void {
    const plans = new Map(this.plans.map(plan => [plan.id, plan]));
    let released = false;
    for (const [id, peer] of this.peers) {
      if (!plans.has(id)) {
        this.peers.delete(id);
        if (peer) {
          this.recordAssignments(peer.plan);
          released = this.closePeer(peer) || released;
        }
      }
    }
    for (const plan of this.plans) {
      let peer = this.peers.get(plan.id);
      if (peer === null) continue;
      if (!peer) {
        // Offline preference edits can update live peers, but cannot admit a
        // missing one until Welcome confirms the current plan.
        if (!connected) continue;
        this.recordAssignments(undefined, plan);
        let transport: ChannelTransport;
        try {
          transport = new ChannelTransport({
            identity: { sessionId, pairId: plan.id, peerId: plan.peerId },
            receiverHistory: this.receiverHistory,
            polite: sessionId > plan.peerId,
            iceServers,
            canReceiveVideoLayers: plan.canReceiveVideoLayers,
            videoPool: this.videoPool,
            send: payload => this.send({ type: "signal", pairId: plan.id, payload }),
            receive: (flowId, stream) => this.receive(plan.id, flowId, stream),
            picture: (binding, stream, receiver, mid, format) => this.preparePicture(plan.id, binding, stream, receiver, mid, format),
            pictureRemoved: (binding, promoted) => {
              const peer = this.peers.get(plan.id);
              if (!peer) return;
              const picture = peer.picture;
              const held = picture && samePictureAttempt(picture.binding, binding);
              if (promoted) {
                if (held) this.releasePicture(peer, picture);
                this.prove(peer, binding.flowId, promoted, { picture: held ? picture : undefined });
              } else if (held) this.dropPicture(peer);
              else return;
              this.refresh();
            },
            retire: flowId => this.retire(plan.id, flowId),
            outgoingUnsupported: (flowId, codec) => {
              const current = this.peers.get(plan.id);
              if (current?.transport === transport && current.plan.outgoing.some(flow => flow.id === flowId)) {
                this.send({ type: "flow_state", flowId, pairId: plan.id, state: unsupportedState(codec) });
              }
            },
            outgoingFailed: (flowId, state) => {
              const current = this.peers.get(plan.id);
              if (current?.transport === transport && current.plan.outgoing.some(flow => flow.id === flowId)) {
                this.send({ type: "flow_state", flowId, pairId: plan.id, state: state ?? "failed" });
              }
            },
            data: (kind, data) => {
              const current = this.peers.get(plan.id);
              if (current?.transport === transport && (kind === "control" || current.plan.rooms.length)) this.data?.(plan.peerId, kind, data);
            },
            dataState: (ready, canCancel) => this.dataState?.(plan.peerId, ready, canCancel),
            input: channel => this.input?.(plan.id, channel),
            connected: () => {
              const current = this.peers.get(plan.id);
              if (current?.transport === transport) this.reportConnected(current);
            },
            connectionStateChanged: () => this.publishChanges(),
            disconnected: () => {
              const current = this.peers.get(plan.id);
              if (current?.transport === transport) this.reportDisconnected(current);
            },
            failed: released => {
              const current = this.peers.get(plan.id);
              if (current?.transport !== transport) return;
              this.failPair(plan.id, current);
              this.refresh(released);
            },
            roomData: ready => {
              const current = this.peers.get(plan.id);
              if (current) this.reportRoomData(current, ready);
            },
          });
        } catch (error) {
          debugError("webrtc", "peer-create-failed", error, { sessionId, pairId: plan.id, peerId: plan.peerId,
            incoming: plan.incoming.map(flow => flow.id), outgoing: plan.outgoing.map(flow => flow.id) });
          this.failPair(plan.id);
          continue;
        }
        peer = { plan, transport, inputs: new Map(), roomDataReady: new Set() };
        this.peers.set(plan.id, peer);
      } else {
        this.recordAssignments(peer.plan, plan);
        peer.plan = plan;
      }
      for (const room of peer.roomDataReady) if (!plan.rooms.includes(room)) peer.roomDataReady.delete(room);
      try {
        peer.transport.setRooms(plan.rooms);
        peer.transport.setInputEnabled([...plan.incoming, ...plan.outgoing].some(flow => flow.selected
          && this.publications.some(publication => publication.id === flow.publicationId && publication.kind === "screen")), isStandby(plan));
      } catch (error) {
        // Browser RTC setup is a pair failure, not an invalid Domain frame.
        debugError("webrtc", "peer-channels-failed", error, { sessionId, pairId: plan.id, peerId: plan.peerId });
        released = this.failPair(plan.id, peer) || released;
        continue;
      }
      if (peer.transport.isRoomDataReady()) this.reportRoomData(peer, true);
      if (peer.picture) {
        const attempt = peer.picture, flow = plan.incoming.find(f => f.id === attempt.binding.flowId && f.selected);
        if (!flow || !this.subscriptions.includes(flow.publicationId) || this.publications.find(p=>p.id===flow.publicationId)?.paused
          || this.pictureFlowInUse(flow)) {
          this.dropPicture(peer, flow ? "failed" : undefined);
        }
      }
      for (const [flowId, input] of peer.inputs) {
        if (!plan.incoming.some(flow => flow.id === flowId)) {
          input.release?.();
          peer.inputs.delete(flowId);
        } else {
          const flow = plan.incoming.find(flow => flow.id === flowId)!;
          const paused = this.publications.find(publication => publication.id === flow.publicationId)?.paused;
          if (!flow.selected || paused || !this.subscriptions.includes(flow.publicationId)) input.returningAudio?.finish();
          if (paused) {
            input.stopProof?.(); input.stopProof = undefined;
            input.stopQuality?.(); input.ready = false; input.decodedWhileDisconnected = false;
            input.previousRelayVideo = undefined;
            if (!input.relay?.codec) { input.relay?.controller.abort(); input.relay = undefined; }
          } else this.prove(peer, flowId, input.stream);
        }
      }
    }
    this.refresh(released);
  }

  private reportRoomData(peer: Peer, ready: boolean): void {
    for (const roomId of peer.plan.rooms) {
      if (ready && peer.roomDataReady.has(roomId)) continue;
      if (ready) peer.roomDataReady.add(roomId); else peer.roomDataReady.delete(roomId);
      this.send({ type: "room_data_state", roomId, pairId: peer.plan.id, ready });
    }
  }

  signal(pairId: string, payload: ChannelSignal, wireBytes?: number): void {
    const pending = this.initial;
    if (pending) {
      const plan = this.plans.find(plan => plan.id === pairId);
      if (!plan) return;
      // Bound all early offers and ICE together to one channel frame. On
      // overflow start now and hand every signal to the usual negotiation queue.
      if (wireBytes && wireBytes <= pending.remaining && pending.signals.length < MAX_PENDING_SIGNALS) {
        pending.remaining -= wireBytes;
        pending.signals.push({ pairId, peerId: plan.peerId, payload });
        return;
      }
      this.startStandby();
    }
    const peer = this.peers.get(pairId);
    if (peer && payload.resync) this.reportPresented(peer);
    peer?.transport.signal(payload);
  }

  replayIce(pairId: string, replay: ReplayCandidates): void {
    this.peers.get(pairId)?.transport.replayIce(replay);
  }

  currentLocalCandidate(pairId: string, candidate: RTCIceCandidateInit): boolean {
    const peer = this.peers.get(pairId);
    return !!peer && currentCandidateGeneration(peer.transport.pc, candidate, "localDescription");
  }

  suspendSignaling(): void {
    this.signalingSuspended = true;
    this.cancelStandby();
  }

  private reportPresented(peer: Peer): void {
    const picture = peer.picture;
    if (picture?.foreground && !picture.pendingAck && picture.video.readyState === "live"
      && picture.stream.getVideoTracks().includes(picture.video) && peer.transport.pc.getReceivers().includes(picture.receiver)) {
      this.send({ type: "signal", pairId: peer.plan.id, payload: { picture: { ...picture.binding, state: "presented" } } });
    }
  }

  resync(candidates?: (pairId: string) => ReplayCandidates | undefined): void {
    for (const [pairId, peer] of this.peers) {
      if (!peer) {
        this.send({ type: "link_state", pairId, state: "failed" });
      } else {
        peer.roomDataReady.clear();
        if (peer.transport.pc.connectionState === "connected") this.reportConnected(peer);
        else {
          if (peer.transport.pc.connectionState === "disconnected") this.reportDisconnected(peer);
          for (const [id, input] of peer.inputs) this.reportInput(peer, id, input);
        }
        peer.transport.resync(candidates?.(pairId));
        this.reportPresented(peer);
      }
    }
  }

  fileDataReady(peerId: string, roomId: string): boolean {
    return [...this.peerRuntimes()].some(peer => peer.plan.peerId === peerId && peer.transport.isFileDataReady(roomId));
  }

  sendData(peerId: string, kind: "control" | "chunk", data: LaneData, labels?: readonly string[], control?: ControlAdmission): Promise<void> {
    const peer = [...this.peerRuntimes()].find(peer => peer.plan.peerId === peerId && peer.plan.rooms.length);
    if (!peer) return Promise.reject(new Error("peer_data_unavailable"));
    return peer.transport.sendData(kind, data, labels, control).catch(error => {
      // Retiring this exact pair already notified the delivery owner. A late
      // send rejection must not retire a replacement to the same participant.
      if (this.peers.get(peer.plan.id) === peer) throw error;
    });
  }

  cancelChunks(peerId: string, label: string): void {
    for (const peer of this.peerRuntimes()) if (peer.plan.peerId === peerId) peer.transport.cancelChunks(label);
  }

  sendInput(peerId: string, frame: string): boolean {
    const peer = [...this.peerRuntimes()].find(peer => peer.plan.peerId === peerId);
    return peer?.transport.sendInput(frame) ?? false;
  }

  private receive(pairId: string, flowId: string, stream: MediaStream): void {
    const peer = this.peers.get(pairId);
    if (!peer?.plan.incoming.some(flow => flow.id === flowId)) return;
    const input = peer.inputs.get(flowId);
    // The audio MSID may be recreated with an old video track. It supplies only
    // sound until the promoted stream is no longer mapped to this flow.
    if (input?.audioSource && input.audioSource.id === stream.id && peer.transport.hasRemoteStream(flowId, input.stream)) {
      if (input.audioSource === stream) return;
      input.releaseAudio?.();
      input.audioSource = stream;
      input.releaseAudio = this.followPictureAudio(stream, input.stream);
      this.refresh();
      return;
    }
    this.prove(peer, flowId, stream);
    this.refresh();
  }

  // The snapshot includes routes whose peers have not been updated yet.
  private pictureFlowInUse(flow: ChannelPair["incoming"][number]): boolean {
    return this.plans.some(plan => plan.incoming.some(other => other.publicationId === flow.publicationId && !other.selected)
      || plan.outgoing.some(other => other.inputFlowId === flow.id));
  }

  private preparePicture(pairId: string, binding: PictureSignal, stream: MediaStream, receiver: RTCRtpReceiver, mid: string, formats: readonly RTCRtpCodecParameters[]): boolean {
    const peer = this.peers.get(pairId), floor = peer?.inputs.get(binding.flowId);
    const flow = peer?.plan.incoming.find(f => f.id === binding.flowId && f.selected);
    const decline = (reason: string): false => {
      debugEvent("channel", "picture-admission-declined", {
        pairId, exchangeId: binding.exchangeId, flowId: binding.flowId, streamId: binding.streamId, reason,
      });
      return false;
    };
    if (!peer || !floor?.video || floor.failed || floor.strict) return decline("floor-not-ready");
    const publication = this.publications.find(p => p.id === flow?.publicationId);
    if (!flow || !this.subscriptions.includes(flow.publicationId) || publication?.paused) return decline("flow-unavailable");
    if (this.pictureFlowInUse(flow)) return decline("flow-in-use");
    if (!this.ownsInput(peer, flow.id, floor)) return decline("obsolete-binding");
    if (stream.id !== binding.streamId || floor.stream === stream || receiver.track.readyState !== "live" || stream.getVideoTracks().length !== 1
      || stream.getVideoTracks()[0] !== receiver.track) return decline("invalid-trial-tracks");
    if (floor.returningAudio?.stream === stream) floor.returningAudio.finish();
    if (stream.getAudioTracks().length) return decline("invalid-trial-tracks");
    if (peer.picture && samePictureAttempt(peer.picture.binding,binding)) return true;
    this.dropPicture(peer);
    const video = receiver.track;
    const attached = () => video.readyState === "live" && stream.getVideoTracks().includes(video);
    const retained = () => peer.picture === picture && attached();
    const owns = () => retained() && peer.transport.pc.getReceivers().includes(receiver)
      && peer.plan.incoming.some(f => f.id === flow.id && f.selected) && this.subscriptions.includes(flow.publicationId)
      && this.ownsInput(peer, flow.id, floor);
    const picture: NonNullable<Peer["picture"]> = {
      binding, stream, video, receiver, floor, foreground: false, pendingAck: false,
      proof: { setComposited() {}, stop() {} },
    };
    peer.picture = picture;
    const withdraw = (reason: "failed" | "returning") => {
      if (peer.picture !== picture) return;
      this.dropPicture(peer, reason);
      this.refresh();
    };
    const detached = () => { if (!attached()) withdraw("failed"); };
    stream.addEventListener("removetrack", detached);
    video.addEventListener("ended", detached);
    const stopWithdrawal = watchPictureWithdrawal(peer.transport.pc, floor.video.id, video.id,
      () => picture.foreground && owns(), () => withdraw("returning"));
    const ceiling = publication?.videoSettings?.ceiling;
    const comparison = ceiling && { floorTrack: floor.video.id, maxFramerate: ceiling.maxFramerate, read: () => sampleRtcStats(peer.transport.pc) };
    const proof = observePicture(receiver, mid, formats, retained, () => {
      if (!owns()) return;
      picture.foreground = true;
      picture.pendingAck = true;
      picture.releaseAudio = this.followPictureAudio(floor.stream, stream);
      this.refresh();
    }, comparison, check => peer.transport.afterRemoteTracks(check));
    picture.proof = {
      setComposited: proof.setComposited,
      stop() {
        proof.stop();
        stopWithdrawal();
        stream.removeEventListener("removetrack", detached);
        video.removeEventListener("ended", detached);
      },
    };
    this.refresh();
    return true;
  }

  private followPictureAudio(source: MediaStream, picture: MediaStream): () => void {
    // Both callers refresh once after installing the initial audio binding.
    let installed = false;
    const release = observeScreenAudio(source, tracks => {
      setPictureAudio(picture, tracks);
      if (installed) this.refreshScreenBufferTarget();
    });
    installed = true;
    return release;
  }

  private releasePicture(peer: Peer, picture: NonNullable<Peer["picture"]>): void {
    peer.picture = undefined;
    picture.proof.stop();
    picture.releaseAudio?.();
  }

  /** A withdrawn picture gives its borrowed audio tracks back to the original stream. */
  private dropPicture(peer: Peer, report?: "failed" | "returning"): void {
    const picture = peer.picture;
    if (!picture) return;
    this.releasePicture(peer, picture);
    const { floor, stream } = picture;
    // The floor is decoding, but its player still needs to composite a frame.
    if (report === "returning" && !picture.pendingAck) {
      floor.returningAudio?.finish();
      const finish = holdPictureAudio(floor.stream, stream, () => { delete floor.returningAudio; });
      if (finish) floor.returningAudio = { stream, finish };
    }
    if (floor.returningAudio?.stream !== stream) setPictureAudio(stream, []);
    if (report) this.send({ type: "signal", pairId: peer.plan.id, payload: { picture: { ...picture.binding, state: "failed" } } });
  }

  private retire(pairId: string, id: string): void {
    const peer = this.peers.get(pairId), input = peer?.inputs.get(id);
    if (!peer || !input) return;
    if (peer.picture?.binding.flowId === id) this.dropPicture(peer);
    input.release?.();
    peer.inputs.delete(id);
    // SDP withdrawal retires this media input, not the authority-owned flow.
    this.refresh();
  }

  private prove(peer: Peer, id: string, stream: MediaStream, promotion?: { picture: Peer["picture"] }): void {
    if (!peer.transport.hasRemoteStream(id, stream)) return;
    const flow = peer.plan.incoming.find(flow => flow.id === id);
    const publication = this.publications.find(publication => publication.id === flow?.publicationId);
    const kind = publication?.kind;
    if (!kind) return;
    const video = kind === "screen" ? stream.getVideoTracks().find(track => track.readyState !== "ended") : undefined;
    // A strict offer can lose just its video section in the answer. Keep the
    // share's audio mounted without treating it as proof of the picture.
    const audio = kind === "voice" || (!video && publication.videoSettings?.strictCodec)
      ? liveAudioTrack(stream) : undefined;
    const track = video ?? audio;
    const receiver = video ? peer.transport.pc.getReceivers().find(candidate => candidate.track === video) : undefined;
    const previous = peer.inputs.get(id);
    const strict = publication.videoSettings?.strictCodec;
    const same = previous && previous.stream === stream && previous.video === video && previous.audio === audio
      && previous.receiver === receiver ? previous : undefined;
    // Unlocking adds no new decode requirement to an already proven input.
    // Keep its picture, but never use the old lock to approve a switch or start another encoder.
    if (same?.strict && !strict && same.ready && !same.failed && flow?.selected && !publication.paused
      && !promotion && video?.readyState === "live" && receiver && peer.transport.pc.connectionState === "connected") {
      same.strict = undefined;
      same.changingUntil = undefined;
      same.stopQuality?.();
      same.qualityApprovedUntil = undefined;
      same.switchReady = same.presentationReady = false;
      same.relay?.controller.abort();
      same.relay = undefined;
    }
    const input: MediaInput = same && same.strict === strict
      ? same : { stream, video, audio, receiver, strict, ready: false };
    if (input !== previous) {
      if (receiver && previous?.receiver === receiver && previous.video === video && !previous.failed) {
        input.decodedBefore = previous.ready || previous.decodedBefore;
        if (strict && input.decodedBefore) {
          input.changingUntil = previous.strict === strict ? previous.changingUntil : performance.now() + SCREEN_PREPARE_MS;
        }
      }
      if (!strict && !promotion && flow?.selected && !publication.paused && video && receiver
        && previous?.ready && !previous.failed && !previous.strict && previous.video !== video
        && previous.stream.id === stream.id && previous.relay && !previous.relay.refused
        && peer.transport.pc.connectionState === "connected") {
        input.previousRelayVideo = previous.video;
      }
      previous?.release?.();
      if (peer.picture?.binding.flowId === id && peer.picture.floor !== input) this.dropPicture(peer, "failed");
      // A new codec proof on the same picture still follows the original sound stream.
      if (previous?.stream === stream) input.audioSource = previous.audioSource;
      else if (promotion) input.audioSource = previous?.audioSource ?? previous?.stream;
      input.releaseAudio = input.audioSource && this.followPictureAudio(input.audioSource, stream);
      peer.inputs.set(id, input);
      if (track) this.observeReceiver(peer.plan.id, id, { stage: "associated" });
      const changed = () => {
        if (this.peers.get(peer.plan.id) !== peer || peer.inputs.get(id) !== input) return;
        this.prove(peer, id, stream);
        this.refresh();
      };
      stream.addEventListener("removetrack", changed);
      track?.addEventListener("ended", changed);
      input.release = () => {
        input.releaseAudio?.();
        input.returningAudio?.finish();
        if (input.lastDecodeSample !== undefined) {
          this.observeReceiver(peer.plan.id, id, { stage: "last_decode_sample", ...input.lastDecodeSample });
          delete input.lastDecodeSample;
        }
        input.relay?.controller.abort();
        input.stopProof?.();
        input.stopQuality?.();
        stream.removeEventListener("removetrack", changed);
        track?.removeEventListener("ended", changed);
      };
      if (!track && previous?.stream === stream && (previous.video || previous.audio)) {
        const counts = (tracks: MediaStreamTrack[]) => ({
          live: tracks.filter(track => track.readyState === "live").length,
          ended: tracks.filter(track => track.readyState === "ended").length,
        });
        debugEvent("channel", "flow-track-lost", { flowId: id, expectedKind: kind === "screen" ? "video" : "audio",
          video: counts(stream.getVideoTracks()), audio: counts(stream.getAudioTracks()) });
        input.failed = true;
        this.reportInput(peer, id, input);
      }
    }
    if (publication?.paused || input.ready || input.stopProof || input.failed) return;
    const owned = () => this.ownsInput(peer, id, input);
    const ready = () => {
      if (!owned()) return false;
      input.stopProof = undefined;
      if (peer.transport.pc.connectionState !== "connected") {
        if (video) input.decodedWhileDisconnected = true;
        return true;
      }
      input.decodedWhileDisconnected = false;
      input.ready = true;
      input.changingUntil = undefined;
      // A new upstream can arrive before the old one retires. Never fall back two writers
      // if that upstream leaves during a second recovery.
      if (this.returning.size && kind === "voice" && peer.plan.incoming.some(flow => flow.id === id && flow.selected)) {
        const voice = this.returning.get(voiceKey(publication));
        if (voice && voice.inputId !== publication.id) {
          const old = voice.inputId;
          voice.inputId = publication.id;
          for (const prior of this.peerRuntimes()) for (const flow of prior.plan.incoming) {
            if (flow.publicationId !== old) continue;
            prior.inputs.get(flow.id)?.release?.();
            prior.inputs.delete(flow.id);
          }
        }
      }
      if (video) this.observeReceiver(peer.plan.id, id, { stage: "decoded" });
      this.reportInput(peer, id, input);
      this.refresh();
      return true;
    };
    if (kind === "voice") {
      if (audio) ready();
      return;
    }
    if (!video || !receiver) return;
    const reused = previous?.receiver === receiver || this.receiverFlows.get(receiver) === id;
    this.receiverFlows.set(receiver, id);
    // Only the exact presented trial has proved this picture. Its counters can
    // restart at zero on commit and stay there while the screen is still.
    const picture = promotion?.picture;
    if (picture?.foreground && !picture.pendingAck && picture.floor === previous && picture.stream === stream
      && picture.video === video && picture.receiver === receiver && !strict) {
      input.shown = true;
      ready();
      return;
    }
    if (input.decodedWhileDisconnected) { ready(); return; }
    // A live lock can reach the same receiver ahead of its new codec's first frame.
    // Buffered pictures must neither prove the new lock nor retire it prematurely.
    const baseline = peer.transport.frameBaseline(id);
    let report: RTCStatsReport;
    const progress = videoProgressProbe("decode-progress");
    input.stopProof = observeDecodedFrameProof({
      // Preserve the sampling history while a remote description is being applied.
      owns: () => peer.inputs.get(id) === input,
      requireProgress: !!promotion || baseline === null || reused,
      baseline,
      readFramesDecoded: async () => {
        report = await sampleRtcStats(receiver);
        const samples = decodedVideoFrameSamples(report, strict ? { trackIdentifier: video.id } : null);
        if (!owned()) return samples;
        progress(report, samples);
        // A receiver can have several inbound rows. Keep an unambiguous counter for teardown.
        if (samples.length === 1 && samples[0].framesDecoded !== null) {
          input.lastDecodeSample = { framesDecoded: samples[0].framesDecoded, observedAtMs: Date.now() };
        }
        return samples;
      },
      onProof: row => {
        if (!owned()) return false;
        if (strict) {
          const mime = decodedVideoMimeType(report, row);
          // A missing link or repair payload says nothing about the decoded picture.
          if (!mime || !/^video\/(av1|h265|h264|vp8|vp9)$/.test(mime)) return "wait-for-progress";
          if (mime !== "video/" + strict) {
            if (input.changingUntil !== undefined && performance.now() < input.changingUntil) return "wait-for-progress";
            debugEvent("channel", "decoded-codec-mismatch", { pairId: peer.plan.id, flowId: id, expected: strict, observed: mime.slice(6) });
            input.failed = "video_unavailable";
            input.release?.();
            this.reportInput(peer, id, input);
            this.refresh();
            return true;
          }
        }
        return ready();
      },
    });
  }

  private ownsInput(peer: Peer, flowId: string, input: MediaInput): boolean {
    return this.peers.get(peer.plan.id) === peer && peer.plan.incoming.some(flow => flow.id === flowId)
      && peer.inputs.get(flowId) === input && peer.transport.hasRemoteStream(flowId, input.stream)
      && (!input.audio || (input.audio.readyState === "live" && input.stream.getAudioTracks().includes(input.audio)))
      && (!input.video || (input.receiver !== undefined
        && input.stream.getVideoTracks().find(track => track.readyState === "live") === input.video
        && peer.transport.pc.getReceivers().includes(input.receiver)));
  }

  private reportInput(peer: Peer, flowId: string, input: MediaInput): void {
    const flow = peer.plan.incoming.find(flow => flow.id === flowId);
    const kind = this.publications.find(publication => publication.id === flow?.publicationId)?.kind;
    if (!flow || !kind || !this.ownsInput(peer, flowId, input)) return;
    let state: Extract<ChannelCommand, { type: "flow_state" }>["state"];
    if (input.failed === "video_unavailable") {
      if (!flow.selected) return;
      state = input.failed;
    } else if (input.failed) state = "failed";
    else {
      // A trial that lost its link can still withdraw a prior switch permission.
      if (!input.ready || (peer.transport.pc.connectionState !== "connected" && (flow.selected || !input.switchReady))) return;
      state = kind === "screen" ? "decoded" : "forwardable";
      input.switchReady = false;
      input.qualityApprovedUntil = undefined;
    }
    this.send({ type: "flow_state", flowId, pairId: peer.plan.id, state });
  }

  private reportDisconnected(peer: Peer): void {
    this.send({ type: "link_state", pairId: peer.plan.id, state: "disconnected" });
    let revoked = false;
    for (const flow of peer.plan.incoming) {
      const input = peer.inputs.get(flow.id);
      if (flow.selected || !input || input.failed) continue;
      // Invalidate an outstanding quality read as well as its last verdict.
      input.stopQuality?.();
      input.qualityApprovedUntil = undefined;
      if (input.switchReady) {
        this.reportInput(peer, flow.id, input);
        revoked = true;
      }
    }
    if (revoked) this.publishScreenInputs("replay");
  }

  private reportConnected(peer: Peer): void {
    // A writer can switch on the connected report. Replay only the trial
    // withdrawals first, including those that signaling loss may have hidden.
    const trials = new Set<string>();
    for (const flow of peer.plan.incoming) {
      const input = peer.inputs.get(flow.id);
      if (flow.selected || !input?.ready || input.failed || !input.video) continue;
      this.reportInput(peer, flow.id, input);
      trials.add(flow.id);
    }
    this.send({ type: "link_state", pairId: peer.plan.id, state: "connected" });
    for (const [id, input] of peer.inputs) {
      if (!trials.has(id)) this.reportInput(peer, id, input);
      this.prove(peer, id, input.stream);
    }
    if (trials.size) this.publishScreenInputs("refresh");
  }

  private selectedInput(publicationId: string): { peer: Peer; flowId: string; input: MediaInput } | null {
    for (const peer of this.peerRuntimes()) {
      const flow = peer.plan.incoming.find(flow => flow.publicationId === publicationId && flow.selected);
      const input = flow && peer.inputs.get(flow.id);
      if (flow && input && !input.failed) return { peer, flowId: flow.id, input };
    }
    return null;
  }

  receiveStage(publicationId: string, requested: boolean): ReceiveStage | undefined {
    const subscribed = this.receiveStages.get(publicationId);
    if (requested && subscribed === undefined) return { step: "requesting" };
    return subscribed ?? undefined;
  }

  private subscribedStage(publicationId: string): ReceiveStage | undefined {
    for (const plan of this.plans) {
      const flow = plan.incoming.find(flow => flow.publicationId === publicationId && flow.selected);
      if (!flow) continue;
      const peer = this.peers.get(plan.id), input = peer?.inputs.get(flow.id);
      const route = { peerId: plan.peerId, flowId: flow.id };
      if (input?.failed) return;
      if (input?.ready || (input?.shown && !input.strict))
        return { step: "ready", ...route, ...(peer!.transport.pc.connectionState === "disconnected" && { interrupted: true as const }) };
      switch (peer?.transport.pc.connectionState) {
        case "new": case "connecting": return { step: "connecting", ...route };
        case "connected": return { step: "connected", ...route };
        default: return;
      }
    }
    return { step: "routing" };
  }

  private publishChanges(mediaChanged = false): void {
    const stages = new Map<string, ReceiveStage | null>();
    for (const publication of this.publications) {
      if (!this.subscriptions.includes(publication.id)) continue;
      const stage = this.subscribedStage(publication.id);
      if (!stage) { stages.set(publication.id, null); continue; }
      const previous = this.receiveStages.get(publication.id);
      // Mounting the video for an arriving track keeps the age of the same step and flow.
      stages.set(publication.id, previous?.step === stage.step && previous.flowId === stage.flowId && previous.peerId === stage.peerId
        && previous.interrupted === stage.interrupted ? previous : { ...stage, since: performance.now() });
    }
    if (!mediaChanged && stages.size === this.receiveStages.size && [...stages].every(([id, stage]) => this.receiveStages.get(id) === stage)) return;
    this.receiveStages = stages;
    this.changed(this.streams, this.screenInputs);
  }

  voicePlaybackObservation(publicationId: string, stream: MediaStream, track: MediaStreamTrack, observation: VoicePlaybackObservation): void {
    const current = this.selectedInput(publicationId);
    if (!current || !this.subscriptions.includes(publicationId)) return;
    const { peer, flowId, input } = current;
    if (input.stream !== stream || input.audio !== track || !this.ownsInput(peer, flowId, input)) return;
    this.observeReceiver(peer.plan.id, flowId, observation);
  }

  screenPresentation(flowId: string, stream: MediaStream, state: ScreenPresentation, onSelectedFailure?: (id: string) => void, code?: number): void {
    for (const peer of this.peerRuntimes()) {
      const flow = peer.plan.incoming.find(flow => flow.id === flowId);
      const input = peer.inputs.get(flowId);
      const picture = peer.picture;
      if (picture?.binding.flowId === flowId && picture.stream === stream) {
        if (state === "prepared" || state === "waiting") picture.proof.setComposited(state === "prepared");
        if (state === "shown" && picture.foreground && picture.pendingAck) {
          picture.pendingAck = false;
          this.observeReceiver(peer.plan.id, flowId, { stage: "presented" });
          this.reportPresented(peer);
        }
        if (state === "failed") {
          this.observeReceiver(peer.plan.id, flowId, { stage: "playback_error", code });
          this.dropPicture(peer, "failed");
          this.refresh();
        }
        return;
      }
      if (!flow || !input || input.stream !== stream || input.failed || !this.subscriptions.includes(flow.publicationId)
        || !this.ownsInput(peer, flowId, input)) continue;
      if (state === "shown") {
        if (flow.selected && !input.shown && (!input.strict || input.ready)) {
          input.shown = true;
          this.observeReceiver(peer.plan.id, flowId, { stage: "presented" });
          this.publishChanges();
        }
      } else if (state === "failed") {
        this.observeReceiver(peer.plan.id, flowId, { stage: "playback_error", code });
        if (onSelectedFailure && this.selectedInput(flow.publicationId)?.input === input) onSelectedFailure(flow.publicationId);
        input.failed = true;
        input.release?.();
        this.reportInput(peer, flowId, input);
        this.refresh();
      } else if (!flow.selected && input.switchReady && state === "waiting") {
        input.presentationReady = false;
        this.reportInput(peer, flowId, input);
        this.publishScreenInputs("replay");
      } else if (!flow.selected && !input.switchReady) {
        input.presentationReady = state === "prepared";
        this.switchReady(peer, flowId, input);
      }
      return;
    }
  }

  private switchReady(peer: Peer, flowId: string, input: MediaInput): void {
    const flow = peer.plan.incoming.find(flow => flow.id === flowId && !flow.selected);
    if (input.failed || !input.ready || !input.presentationReady
      || input.qualityApprovedUntil === undefined || performance.now() >= input.qualityApprovedUntil
      || !flow || !this.subscriptions.includes(flow.publicationId) || !this.ownsInput(peer, flowId, input) || this.selectedInput(flow.publicationId)?.input !== input.incumbent
      || peer.transport.pc.connectionState !== "connected") return;
    const alreadyReady = input.switchReady;
    input.switchReady = true;
    this.send({ type: "flow_state", flowId, pairId: peer.plan.id, state: "switch_ready" });
    if (!alreadyReady) this.refresh();
  }

  private compareCandidate(peer: Peer, flowId: string, publicationId: string, input: MediaInput): void {
    if (input.failed || !input.ready || !input.video || !input.receiver || peer.transport.pc.connectionState !== "connected") return;
    const current = this.selectedInput(publicationId);
    if (!current?.input.video || !current.input.receiver) return;
    if (input.stopQuality && input.incumbent === current.input) return;
    input.stopQuality?.();
    if (input.switchReady) this.reportInput(peer, flowId, input);
    input.incumbent = current.input;
    input.qualityApprovedUntil = undefined;
    const probe = new P2pQualityProbe(), candidateStats = createStatsAccumulator(), currentStats = createStatsAccumulator();
    const video = input.video, incumbentVideo = current.input.video;
    let lastCurrentTimestamp: number | null = null, lastCandidateTimestamp: number | null = null;
    let active = true, timer: ReturnType<typeof setTimeout> | null = null;
    const owns = () => active && this.ownsInput(peer, flowId, input) && this.ownsInput(current.peer, current.flowId, current.input)
      && peer.plan.incoming.some(flow => flow.id === flowId && !flow.selected)
      && this.selectedInput(publicationId)?.input === current.input && input.video === video
      && video.readyState === "live" && incumbentVideo.readyState === "live";
    const stop = () => {
      active = false;
      if (timer !== null) clearTimeout(timer);
      if (input.stopQuality === stop) input.stopQuality = undefined;
    };
    input.stopQuality = stop;
    const poll = async () => {
      if (!owns()) { stop(); return; }
      const sampledAt = performance.now();
      const samples = await Promise.all([
          collectConnectionMetrics(current.peer.transport.pc, "receive", currentStats, { trackIdentifier: incumbentVideo.id }),
          collectConnectionMetrics(peer.transport.pc, "receive", candidateStats, { trackIdentifier: video.id }),
      ]).catch(() => null);
      if (!owns()) { stop(); return; }
      let fresh = true;
      if (samples) {
        const [incumbent, candidate] = samples;
        fresh = incumbent.sampleTimestampMs === null || candidate.sampleTimestampMs === null
          || incumbent.sampleTimestampMs !== lastCurrentTimestamp || candidate.sampleTimestampMs !== lastCandidateTimestamp;
        if (fresh) {
          lastCurrentTimestamp = incumbent.sampleTimestampMs; lastCandidateTimestamp = candidate.sampleTimestampMs;
          const result = probe.observe(current.peer.transport.pc.connectionState === "connected" && peer.transport.pc.connectionState === "connected"
            ? incumbent : null, candidate);
          input.qualityApprovedUntil = result === "approved" ? sampledAt + QUALITY_EVIDENCE_MS : undefined;
        }
      } else {
        // Missing observation remains pending under the room's operation deadline.
        input.qualityApprovedUntil = undefined;
        probe.reset();
      }
      // Duplicate samples cannot renew readiness or keep the player's controls blocked past expiry.
      if (input.qualityApprovedUntil !== undefined && performance.now() < input.qualityApprovedUntil) {
        if (fresh) this.switchReady(peer, flowId, input);
      } else if (input.switchReady) {
        this.reportInput(peer, flowId, input);
        this.refresh();
      }
      if (owns()) timer = setTimeout(() => { timer = null; void poll(); }, VIEWER_QUALITY_EVIDENCE_INTERVAL_MS);
    };
    void poll();
  }

  // All children of this input share one proof. A new lock invalidates even a still-running Auto probe.
  private relayCodec(source: Peer, flowId: string, input: MediaInput, strict: SenderVideoCodec | undefined,
    paused: boolean, hint: string): MediaInput["relay"] {
    if (input.relay && input.relay.strict !== strict) {
      input.relay.controller.abort();
      input.relay = undefined;
    }
    if (strict && (!input.ready || input.strict !== strict)) return;
    if (input.relay || !input.ready || paused || !input.video) return input.relay;
    const relay: NonNullable<MediaInput["relay"]> = { controller: new AbortController(), strict };
    input.relay = relay;
    const { signal } = relay.controller;
    const selected = strict
      ? verifyManualVideoCodec(input.video, strict, signal, hint).then(() => manualVideoCodecPreference(strict))
      : preferredVideoCodecForTrack(input.video, signal, hint).then(value => automaticVideoCodecPreference(value));
    const settle = (apply: () => void) => source.transport.afterRemoteTracks(() => {
      if (signal.aborted || !this.ownsInput(source, flowId, input)) return;
      apply();
      this.refresh();
      // Each current assignment now owns its refusal. A later assignment can
      // retry an inconclusive probe without restarting it on every refresh.
      if (relay.refused === "unavailable" && input.relay === relay) input.relay = undefined;
    });
    void selected.then(value => settle(() => {
      relay.codec = value;
      input.previousRelayVideo = undefined;
    }), error => settle(() => {
      input.previousRelayVideo = undefined;
      relay.refused = error instanceof Error && error.message === "capture_unavailable" ? "unavailable" : "format";
      debugEvent("channel", "relay-encode-probe-failed", { pairId: source.plan.id, flowId, requested: strict ?? "auto", reason: relay.refused });
    }));
    return relay;
  }

  private refresh(released = false): void {
    this.refreshScreenBufferTarget();
    const streams = new Map([...this.local].map(([id, local]) => [id, local.stream]));
    const relayMedia = new Map<string, MediaStreamTrack[]>();
    const relayDemand = new Set<MediaInput>();
    for (const { shown, inputId } of this.returning.values()) {
      const input = this.selectedInput(inputId)?.input;
      if (input?.audio?.readyState === "live") streams.set(shown.id, input.stream);
    }
    for (const publication of this.publications) {
      if (streams.has(publication.id)) continue;
      const stream = this.selectedInput(publication.id)?.input.stream;
      if (stream) streams.set(publication.id, stream);
    }
    const returning = this.returning.size ? new Set(this.returning.keys()) : undefined;
    const outgoingByPeer = new Map<ChannelTransport, Map<string, OutgoingMedia>>();
    for (const peer of this.peerRuntimes()) {
      const outgoing = new Map<string, OutgoingMedia>();
      let relayFailures: Peer["relayFailures"];
      for (const flow of peer.plan.outgoing) {
        const publication = this.publications.find(publication => publication.id === flow.publicationId);
        if (!publication) continue;
        const local = flow.inputFlowId === null ? this.local.get(flow.publicationId) : undefined;
        if (local?.editingCodec && !local.editingCodec(peer, flow.id)) continue;
        const profile = this.outgoingProfile(publication, local?.profile);
        let stream = local?.stream;
        let pendingInput = false;
        let codec = local?.codec ?? VP8_ONLY_VIDEO_CODEC;
        if (flow.inputFlowId !== null) for (const source of this.peerRuntimes()) {
          const upstream = source.plan.incoming.find(input => input.id === flow.inputFlowId && input.publicationId === flow.publicationId);
          if (!upstream) continue;
          const input = source.inputs.get(flow.inputFlowId);
          if (input && !input.failed) {
            // A callback on another pair can refresh the room between removing a
            // video and installing its replacement. Keep just this assignment
            // unchanged until receive/retire projects the settled input.
            const binding = source.transport.remoteStreamState(flow.inputFlowId, input.stream);
            if (binding === "withdrawn") break;
            const strict = publication.videoSettings?.strictCodec;
            const failed = peer.relayFailures?.get(flow.id);
            const priorFailure = !publication.paused && failed?.input === input && failed.strict === strict ? failed : undefined;
            if (!priorFailure && input.video && !publication.paused) relayDemand.add(input);
            if (input.video && upstream.selected && flow.selected && !publication.paused
              && input.strict === strict
              && (binding === "updating" || input.stream.getVideoTracks().find(track => track.readyState === "live") !== input.video)) {
              const prior = this.relayMedia.get(flow.inputFlowId);
              if (prior) relayMedia.set(flow.inputFlowId, prior.tracks);
              if (priorFailure) (relayFailures ??= new Map()).set(flow.id, priorFailure);
              pendingInput = true;
              break;
            }
            const tracks = input.stream.getTracks().filter(track => track.readyState !== "ended");
            if (tracks.length) relayMedia.set(flow.inputFlowId, tracks);
            if (publication.kind === "screen") {
              const relay = priorFailure ? undefined : this.relayCodec(source, flow.inputFlowId, input, strict,
                publication.paused, screenContentHint(profile?.degradationPreference, profile?.displaySource));
              if (relay?.codec) {
                stream = input.stream;
                codec = !relay.strict && upstream.selected && flow.selected && !publication.paused
                  ? peer.transport.followRelayAuto(flow.id, stream, relay.codec, relay.controller.signal, () => this.refresh())
                  : relay.codec;
              } else if (priorFailure || relay?.refused) {
                const failure = priorFailure ?? { input, strict, reported: false };
                (relayFailures ??= new Map()).set(flow.id, failure);
                if (!failure.reported && !this.signalingSuspended) {
                  failure.reported = true;
                  this.send({ type: "flow_state", flowId: flow.id, pairId: peer.plan.id, state: "capacity_unavailable" });
                }
              } else if (upstream.selected && flow.selected && !publication.paused && !strict
                && source.transport.pc.connectionState === "connected" && (relay || input.previousRelayVideo)) {
                const negotiated = peer.transport.negotiatedRelayCodec(flow.id, input.stream, input.previousRelayVideo);
                if (negotiated) { codec = negotiated; stream = input.stream; }
              }
            } else stream = input.stream;
          }
          break;
        }
        outgoing.set(flow.id, { kind: publication.kind, stream: stream ?? null, pendingInput,
          voice: publication.kind === "voice" ? voiceKey(publication) : undefined,
          profile, fixedVideoCodec: flow.inputFlowId !== null,
          audioBitrate: local?.profile?.maxAudioBitrate, codec, paused: local?.paused ?? publication.paused,
          voiceBitrate: this.rooms.find(room => room.id === publication.roomId)?.voiceBitrate });
      }
      peer.relayFailures = relayFailures;
      outgoingByPeer.set(peer.transport, outgoing);
      released = peer.transport.setOutgoing(outgoing, false, returning) || released;
    }
    // All pairs share this participant's actual resources. Failure rollback
    // does not report a release; only normal retirement permits another try.
    if (released) for (const [transport, outgoing] of outgoingByPeer) transport.setOutgoing(outgoing, true, returning);
    for (const sample of this.senderRateSamples.values()) {
      for (const [id, output] of sample.outputs) {
        if (output.senders.some(sender => sender.lifetime.aborted)) sample.outputs.delete(id);
      }
    }
    this.syncRelayMedia(relayMedia);
    const streamsChanged = streams.size !== this.streams.size || [...streams].some(([id, stream]) => this.streams.get(id) !== stream);
    if (streamsChanged) this.streams = streams;
    this.publishScreenInputs("refresh", streamsChanged, relayDemand);
  }

  private publishScreenInputs(mode: "refresh" | "replay", streamsChanged = false, relayDemand?: ReadonlySet<MediaInput>): void {
    const screenInputs = new Map<string, ChannelScreenInput[]>();
    for (const peer of this.peerRuntimes()) for (const flow of peer.plan.incoming) {
      const publication = this.publications.find(publication => publication.id === flow.publicationId);
      if (publication?.kind !== "screen") continue;
      const input = peer.inputs.get(flow.id);
      if (!input || input.failed) continue;
      // Only refresh() sees all downstream assignments. A refused viewer can still
      // need the playback sink without needing an encoder probe.
      if (relayDemand && input.relay && !input.relay.codec && !input.relay.refused && !relayDemand.has(input)) {
        input.relay.controller.abort();
        input.relay = undefined;
        input.previousRelayVideo = undefined;
      }
      const watched = this.subscriptions.includes(flow.publicationId);
      if (mode === "refresh") {
        if (!flow.selected && !watched) input.stopQuality?.();
        else if (flow.selected || publication.paused) { input.stopQuality?.(); input.incumbent = undefined; }
        else this.compareCandidate(peer, flow.id, flow.publicationId, input);
      }
      if (!flow.selected && !watched) continue;
      const values = screenInputs.get(flow.publicationId) ?? [];
      const picture = pictureForInput(peer, flow.id, input);
      if (!picture?.foreground) values.push({ flowId: flow.id, stream: input.stream, selected: flow.selected, switchReady: !!input.switchReady });
      if (picture) values.push({ flowId: flow.id, stream: picture.stream, selected: picture.foreground, switchReady: picture.foreground });
      screenInputs.set(flow.publicationId, values);
    }
    let inputsChanged = screenInputs.size !== this.screenInputs.size;
    for (const [id, inputs] of screenInputs) {
      const previous = this.screenInputs.get(id);
      if (previous?.length === inputs.length && inputs.every((input, index) => {
        const last = previous[index];
        return input.flowId === last.flowId && input.stream === last.stream
          && input.selected === last.selected && input.switchReady === last.switchReady;
      })) screenInputs.set(id, previous);
      else inputsChanged = true;
    }
    if (inputsChanged) this.screenInputs = screenInputs;
    this.publishChanges(streamsChanged || inputsChanged);
  }

  private syncRelayMedia(needed: ReadonlyMap<string, MediaStreamTrack[]>): void {
    for (const [id, binding] of this.relayMedia) {
      const tracks = needed.get(id);
      if (tracks?.length === binding.tracks.length && tracks.every((track, index) => track === binding.tracks[index])) continue;
      this.relayMedia.delete(id);
      binding.player.onerror = binding.player.onloadedmetadata = null;
      binding.leave();
      binding.player.pause();
      binding.player.srcObject = null;
      binding.player.remove();
    }
    for (const [id, tracks] of needed) if (!this.relayMedia.has(id)) {
      // Received media needs a playback consumer independent of local watching.
      const video = tracks.some(track => track.kind === "video");
      const player = video ? document.createElement("video") : new Audio();
      if (video) (player as HTMLVideoElement).playsInline = true;
      player.autoplay = true; player.hidden = true; player.muted = true;
      const whole = new MediaStream(tracks);
      const play = (stream: MediaStream) => {
        player.srcObject = stream;
        void player.play().catch(error => {
          if (this.relayMedia.get(id)?.player === player && error?.name !== "AbortError") {
            debugError("webrtc", "relay-play-failed", error, { flowId: id, kind: video ? "video" : "audio" });
          }
        });
      };
      const sound = keepPlaying(player, whole, play);
      player.onerror = () => { if (player.error && liveAudioTrack(player.srcObject as MediaStream)) sound.broken(); };
      player.onloadedmetadata = () => sound.ready();
      this.relayMedia.set(id, { tracks, player, leave: sound.leave });
      document.body.append(player);
      play(whole);
    }
  }

  /** What arrived of these received sounds and what the page's output took. A browser that counts neither is left out. */
  async soundCounts(tracks: ReadonlySet<string>): Promise<SoundCounts> {
    const counts = new Map<string, SoundCount | undefined>();
    await Promise.all([...this.peerRuntimes()].map(async ({ transport: { pc } }) => {
      if (!pc.getReceivers().some(receiver => tracks.has(receiver.track.id))) return;
      const stats = await sampleRtcStats(pc).catch(() => null);
      for (const row of stats?.values() ?? []) if (row.type === "inbound-rtp" && row.kind === "audio" && tracks.has(row.trackIdentifier)) {
        const { trackIdentifier, id, ssrc, packetsReceived: arrived, jitterBufferEmittedCount: taken } = row;
        // Multiple inbound rows can overlap during a source change. None represents the track alone.
        counts.set(trackIdentifier, !counts.has(trackIdentifier) && Number.isFinite(arrived) && Number.isFinite(taken)
          ? { pc, id, ssrc, arrived, taken } : undefined);
      }
    }));
    return counts;
  }

  async voiceActivity(roomId: string): Promise<ReadonlyMap<string, number>> {
    const levels = new Map<string, number>();
    const incoming = (peer: Peer) => peer.plan.incoming.flatMap(flow => {
      const publication = this.publications.find(value => value.id === flow.publicationId && value.roomId === roomId
        && value.kind === "voice" && !value.paused && this.subscriptions.includes(value.id));
      const input = peer.inputs.get(flow.id), track = input?.audio;
      return flow.selected && publication && input?.ready && track && this.ownsInput(peer, flow.id, input)
        ? [{ flowId: flow.id, publication, input, track }] : [];
    });
    const samples = await Promise.all([...this.peerRuntimes()].map(async peer => {
      const bindings = peer.transport.pc.connectionState === "connected" ? incoming(peer) : [];
      if (!bindings.length) return null;
      const stats = await sampleRtcStats(peer.transport.pc).catch(() => null);
      return stats ? { peer, bindings, stats } : null;
    }));
    for (const sample of samples) {
      if (!sample) continue;
      const { peer, bindings, stats } = sample;
      if (this.peers.get(peer.plan.id) !== peer || peer.transport.pc.connectionState !== "connected") continue;
      for (const current of incoming(peer)) {
        if (!bindings.some(binding => binding.flowId === current.flowId && binding.input === current.input && binding.track === current.track)) continue;
        for (const row of stats.values()) if (row.type === "inbound-rtp" && row.kind === "audio" && row.trackIdentifier === current.track.id
          && Number.isFinite(row.audioLevel)) {
          levels.set(current.publication.sessionId, Math.max(levels.get(current.publication.sessionId) ?? 0, Math.min(1, Math.max(0, row.audioLevel))));
        }
      }
    }
    return levels;
  }

  /** Live video senders with a first RTP counter, including those too new to have a rate. */
  videoSendSamples(newSendersOnly = false): ReadonlySet<string> {
    const sent = new Set<string>();
    for (const sample of this.senderRateSamples.values()) for (const [id, output] of sample.outputs) {
      if (newSendersOnly && output.continued) continue;
      if ([...output.video.values()].some(counter => (counter.bytes ?? 0) > 0)) sent.add(id);
    }
    return sent;
  }

  async senderRates(localOutputs: ReadonlySet<string>, signal?: AbortSignal): Promise<SenderRates | null> {
    const isInternal = (plan: ChannelPair) => plan.outgoing.length > 0 && plan.outgoing.every(flow => localOutputs.has(flow.id));
    const externalPeers = [...this.peerRuntimes()].filter(({ plan, transport }) =>
      !isInternal(plan) && transport.pc.connectionState === "connected");
    const screenIds = new Set(this.publications.filter(publication => publication.kind === "screen").map(publication => publication.id));
    const senders = ({ plan, transport }: Peer) => new Map(plan.outgoing.filter(flow => !flow.presentation && !localOutputs.has(flow.id) && screenIds.has(flow.publicationId)).flatMap(flow => {
      const leases = transport.outgoingRateSenders(flow.id);
      return leases.length ? [[flow.id, leases] as const] : [];
    }));
    const previous = this.senderRateSamples;
    const sample = () => Promise.all(externalPeers.map(async peer =>
      [peer.transport, await sampleSenderRates(peer.transport.pc, senders(peer))] as const));
    const reports = new Map(await (signal ? waitForConnectionOperation(signal, sample) : sample()));
    if (this.senderRateSamples !== previous) return null;
    if (reports.size && [...reports.values()].every(report => report === null)) return null;

    const next = new Map<ChannelTransport, SenderRateSample>();
    const rates: SenderRates = { paths: {}, outputs: {}, copyCosts: {}, sentOutputs: [] };
    for (const plan of this.plans) {
      if (isInternal(plan)) continue;
      rates.paths[plan.id] = {};
      const peer = this.peers.get(plan.id);
      if (!peer || peer.transport.pc.connectionState !== "connected") continue;
      const { transport } = peer;
      const report = reports.get(transport);
      if (report) {
        appendSenderRates(rates, plan.id, report, previous.get(transport), senders(peer));
        next.set(transport, report);
      }
    }
    this.senderRateSamples = next;
    return rates;
  }

  refreshLocalScreenSizes(localOutputs: ReadonlySet<string>): boolean {
    let active = false;
    if (localOutputs.size) for (const peer of this.peerRuntimes()) {
      for (const flow of peer.plan.outgoing) {
        if (localOutputs.has(flow.id) && peer.transport.refreshScreenSize(flow.id)) active = true;
      }
    }
    return active;
  }

  forgetScreenLimit(pairId: string, flowId: string): void {
    this.peers.get(pairId)?.transport.forgetScreenLimit(flowId);
  }

  /** The window each selected screen copy this page sends to another runtime vouches for, for the shared run rule. */
  screenCopyLimits(localOutputs: ReadonlySet<string>): Promise<Array<[pairId: string, flowId: string, window: LimitedWindow | null]>> {
    const external = externalScreenCopies(this.publications, localOutputs);
    return Promise.all([...this.peerRuntimes()].flatMap(peer => peer.plan.outgoing
      .filter(external)
      .map(async (flow): Promise<Array<[string, string, LimitedWindow | null]>> => {
        const window = await peer.transport.screenLimited(flow.id);
        return this.peers.get(peer.plan.id) === peer && peer.plan.outgoing.some(current => current.id === flow.id
          && current.publicationId === flow.publicationId && current.inputFlowId === flow.inputFlowId && current.selected && !current.presentation)
          && this.publications.some(publication => publication.id === flow.publicationId && !publication.paused)
          ? [[peer.plan.id, flow.id, window]] : [];
      }))).then(copies => copies.flat());
  }

  private outgoingProfile(publication: ChannelSnapshot["publications"][number], local?: QualityProfile) {
    const settings = local ?? (publication.videoSettings && { ...publication.videoSettings.ceiling, degradationPreference: publication.videoSettings.degradationPreference });
    return settings && { ...settings, displaySource: publication.source?.kind === "screen" };
  }

  private screenCopyInputPeer(flow: ChannelPair["outgoing"][number]): Peer | undefined {
    if (!flow.inputFlowId) return;
    return [...this.peerRuntimes()].find(peer => peer.plan.incoming.some(input =>
      input.id === flow.inputFlowId && input.publicationId === flow.publicationId));
  }

  screenCopyInputPending(flow: ChannelPair["outgoing"][number]): boolean {
    const source = this.screenCopyInputPeer(flow);
    if (!source) return false;
    const input = source.inputs.get(flow.inputFlowId!);
    return !input || !input.ready && !input.failed;
  }

  screenCopyStartupCost(pair: ChannelPair, flow: ChannelPair["outgoing"][number]): number | undefined {
    const publication = this.publications.find(value => value.id === flow.publicationId && value.kind === "screen");
    if (!publication || publication.paused || flow.presentation) return;
    const local = flow.inputFlowId === null ? this.local.get(flow.publicationId) : undefined;
    const profile = this.outgoingProfile(publication, local?.profile);
    if (!profile || local?.paused) return;
    const input = this.screenCopyInputPeer(flow)?.inputs.get(flow.inputFlowId!);
    const stream = local?.stream ?? (input?.ready && !input.failed ? input.stream : undefined);
    return stream ? configuredScreenCopyCost(stream, profile, local?.profile?.maxAudioBitrate, pair.canReceiveVideoLayers, !local) : undefined;
  }

  async connectionMetrics(roomId: string, publicationId?: string, signal?: AbortSignal): Promise<ChannelMediaMetrics> {
    const inScope = (publication: ChannelSnapshot["publications"][number]) => publication.roomId === roomId
      && (publication.kind === "voice" || publicationId === undefined || publication.id === publicationId);
    const requested = new Set(this.publications.filter(inScope).map(publication => publication.id));
    const screensAtStart = this.screenInputs;
    const subscriptionsAtStart = this.subscriptions;
    const samples = await Promise.allSettled([...this.peerRuntimes()].map(async (peer): Promise<ChannelMediaMetric[]> => {
      const current = () => !signal?.aborted && this.peers.get(peer.plan.id) === peer
        && [...peer.plan.incoming, ...peer.plan.outgoing].some(flow => flow.selected && requested.has(flow.publicationId));
      if (!current()) return [];
      const external = (flow: ChannelPair["outgoing"][number]) =>
        flow.selected && !flow.presentation && !this.localOutputs?.includes(flow.id) && requested.has(flow.publicationId);
      const senders = browserDebugProbes ? new Map(peer.plan.outgoing.filter(external)
        .map(flow => [flow.id, peer.transport.senderProgress(flow.id)])) : undefined;
      const report = await readRtcSample(peer.transport.pc).catch(error => { if (current()) throw error; return null; });
      if (!report || !current()) return [];
      rememberVideoQp(peer.transport.pc, report);
      const plan = peer.plan;
      const publications = new Map(this.publications.filter(inScope).map(publication => [publication.id, publication]));
      const incoming = plan.incoming.filter(flow => flow.selected && publications.has(flow.publicationId));
      const outgoing = plan.outgoing.filter(flow => flow.selected && publications.has(flow.publicationId));
      if (senders) for (const flow of outgoing) if (!external(flow)) senders.delete(flow.id);
      const sample = (flowId: string, direction: "send" | "receive", metrics: ChannelMediaMetric["metrics"]): ChannelMediaMetric => {
        const flow = (direction === "send" ? outgoing : incoming).find(flow => flow.id === flowId)!;
        return { pairId: plan.id, peerId: plan.peerId, flowId, publicationId: flow.publicationId, direction,
          media: publications.get(flow.publicationId)!.kind === "screen" ? "video" : "audio", metrics };
      };
      return [
        ...incoming.flatMap(flow => {
          const input = peer.inputs.get(flow.id);
          if (!input) return [];
          const kind = publications.get(flow.publicationId)!.kind === "screen" ? "video" : "audio";
          // A report spanning a picture switch cannot describe either playback interval.
          if (kind === "video" && screensAtStart !== this.screenInputs) {
            const selected = (screens: typeof screensAtStart) => screens.get(flow.publicationId)
              ?.find(screen => screen.flowId === flow.id && screen.selected)?.stream;
            if (selected(screensAtStart) !== selected(this.screenInputs)) return [];
          }
          const picture = pictureForInput(peer, flow.id, input);
          const video = picture?.foreground ? picture.video : input.video;
          const audio = kind === "audio" ? input.audio : liveAudioTrack(input.stream);
          const track = kind === "video" ? video : audio;
          if (!track) return [];
          const readings = collectTrackConnectionMetrics(report, "receive", input.metrics ??= new Map(), {
            kind, trackIdentifier: track.id, audioTrackIdentifier: audio?.id ?? null,
          });
          if (browserDebugProbes && kind === "video" && input.ready
            && subscriptionsAtStart.includes(flow.publicationId) && this.subscriptions.includes(flow.publicationId)) {
            const progress = input.viewerProgress ??= videoProgressProbe("viewer-progress");
            progress(report, panelVideoRows(report, readings));
          }
          return readings.map(metrics => sample(flow.id, "receive", metrics));
        }),
        ...peer.transport.outgoingMetrics(report, new Set(outgoing.map(flow => flow.id)), senders)
          .map(({ flowId, metrics }) => sample(flowId, "send", metrics)),
      ];
    }));
    return { samples: samples.flatMap(result => result.status === "fulfilled" ? result.value : []),
      unavailable: samples.some(result => result.status === "rejected") };
  }

  private observeReceiver(pairId: string, flowId: string, observation: ReceiverObservation): void {
    debugEvent("channel", "receiver-observed", { pairId, flowId, observation });
    this.receiverHistory?.()?.recordReceiver(pairId, flowId, observation);
  }

  private recordAssignments(previous: ChannelPair | undefined, next?: ChannelPair): void {
    for (const direction of ["incoming", "outgoing"] as const) {
      for (const flow of previous?.[direction] ?? []) {
        if (!next?.[direction].some(current => current.id === flow.id)) {
          debugEvent("channel", "flow-assignment-removed", { pairId: previous!.id, flowId: flow.id, direction });
        }
      }
      for (const flow of next?.[direction] ?? []) {
        const before = previous?.[direction].find(current => current.id === flow.id);
        const details = { pairId: next!.id, peerId: next!.peerId, flowId: flow.id, publicationId: flow.publicationId,
          inputFlowId: flow.inputFlowId, direction };
        if (!before && direction === "incoming") this.observeReceiver(next!.id, flow.id, {
          stage: "assigned", publicationId: flow.publicationId, inputFlowId: flow.inputFlowId,
        });
        if (!before) debugEvent("channel", "flow-assignment-added", details);
        if (flow.selected && !before?.selected) debugEvent("channel", "flow-assignment-selected", details);
      }
    }
  }

  private failPair(pairId: string, peer?: Peer): boolean {
    const released = !!peer && this.closePeer(peer);
    this.peers.set(pairId, null);
    this.send({ type: "link_state", pairId, state: "failed" });
    return released;
  }

  private closePeer(peer: Peer): boolean {
    this.senderRateSamples.delete(peer.transport);
    this.dropPicture(peer);
    for (const input of peer.inputs.values()) input.release?.();
    peer.inputs.clear();
    return peer.transport.close();
  }

  reset(): void {
    this.signalingSuspended = false;
    this.cancelStandby();
    this.senderRateSamples = new Map();
    this.plans = [];
    this.rooms = [];
    this.publications = [];
    this.returning.clear();
    this.subscriptions = [];
    this.localOutputs = undefined;
    for (const peer of this.peerRuntimes()) this.closePeer(peer);
    this.peers.clear();
    this.videoPool.dispose();
    this.videoPool = new BrowserEncodingPool();
    for (const id of [...this.local.keys()]) this.removeLocal(id);
    this.refresh();
  }
}
