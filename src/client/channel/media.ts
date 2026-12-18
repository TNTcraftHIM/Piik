import { observePicture, samePictureAttempt } from "./picture-proof";
import type { PictureSignal } from "./protocol";
import type { LaneData } from "./byte-delivery";
import { currentCandidateGeneration } from "../webrtc/linear-ice-candidate";
import { observeDecodedFrameProof } from "../media/decoded-frame-proof";
import { collectConnectionMetrics, collectTrackConnectionMetrics, createStatsAccumulator, decodedVideoFrameSamples, type LimitedWindow, type StatsAccumulator } from "../webrtc/stats";
import { P2pQualityProbe } from "../media/candidate-quality-probe";
import { VIEWER_QUALITY_EVIDENCE_INTERVAL_MS } from "../../shared/protocol";
import { CHANNEL_EVENT_BYTES } from "../../shared/core-limits";
import { hasPeerTransport } from "../webrtc/availability";
import type { ChannelCommand, ChannelPair, ChannelSignal, ChannelSnapshot } from "./protocol";
import type { ChannelMediaMetric, ChannelMediaMetrics, ChannelScreenInput, ScreenPresentation, ScreenBufferStatus, ReceiveStage } from "./types";
import { ChannelTransport, configuredScreenCopyCost, type OutgoingMedia, type ReplayCandidates } from "./transport";
import { applyCaptureProfile, QUALITY_PROFILES, screenAudioBitrate, screenContentHint, type QualityProfile } from "../media/quality";
import { automaticVideoCodecPreference, VP8_ONLY_VIDEO_CODEC, type BrowserVideoCodecPreference } from "../webrtc/video-codec";
import { preferredVideoCodecForTrack } from "../webrtc/video-codec-preflight";
import { BrowserEncodingPool } from "../media/browser-encoding-pool";
import { debugError, debugEvent } from "../lib/debug";
import { appendSenderRates, sampleSenderRates, type SenderRates, type SenderRateSample } from "./sender-rates";
import { waitForConnectionOperation } from "../webrtc/connection-operation";

interface Peer {
  plan: ChannelPair;
  transport: ChannelTransport;
  inputs: Map<string, MediaInput>;
  picture?: { binding: PictureSignal; stream: MediaStream; floor: MediaInput;
    proof: ReturnType<typeof observePicture>; foreground: boolean; pendingAck: boolean };
  roomDataReady: Set<string>;
}

interface MediaInput {
  audioSource?: MediaStream;
  stream: MediaStream;
  video: MediaStreamTrack | undefined;
  audio: MediaStreamTrack | undefined;
  receiver: RTCRtpReceiver | undefined;
  ready: boolean;
  shown?: boolean;
  presentationReady?: boolean;
  qualityApproved?: boolean;
  switchReady?: boolean;
  failed?: boolean;
  incumbent?: MediaInput;
  stopQuality?: () => void;
  stopProof?: () => void;
  release?: () => void;
  codec?: BrowserVideoCodecPreference;
  codecProbe?: AbortController;
  lastDecodeSample?: { framesDecoded: number; observedAtMs: number };
  metrics?: Map<string, StatsAccumulator>;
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
  // A null runtime records a failed acquisition for a still-admitted pair.
  private peers = new Map<string, Peer | null>();
  private publications: ChannelSnapshot["publications"] = [];
  private subscriptions: ChannelSnapshot["subscriptions"] = [];
  // A selected flow can outlive a failed acquisition of its transport.
  private plans: ChannelPair[] = [];
  private rooms: ChannelSnapshot["channel"]["rooms"] = [];
  private local = new Map<string, { stream: MediaStream; profile?: QualityProfile; codec?: BrowserVideoCodecPreference; paused?: boolean }>();
  private streams = new Map<string, MediaStream>();
  private screenInputs = new Map<string, ChannelScreenInput[]>();
  private receiveStages = new Map<string, ReceiveStage | null>();
  private relayMedia = new Map<string, { tracks: MediaStreamTrack[]; player: HTMLMediaElement }>();
  private videoPool = new BrowserEncodingPool();
  private senderRateSamples = new Map<ChannelTransport, SenderRateSample>();

  constructor(private send: (command: ChannelCommand) => void,
    private changed: (streams: ReadonlyMap<string, MediaStream>, screenInputs: ReadonlyMap<string, readonly ChannelScreenInput[]>) => void,
    private data?: (peer: string, kind: "control" | "chunk", data: string | Uint8Array) => void,
    private dataState?: (peer: string, ready: boolean) => void,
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
      for (const receiver of peer.transport.pc.getReceivers()) {
        if (!input.stream.getTracks().includes(receiver.track)) continue;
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
    this.local.set(id, { stream, profile, codec, paused });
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

  configureLocalCodec(id: string, codec: BrowserVideoCodecPreference): Promise<void> {
    const local = this.local.get(id);
    if (!local) throw new Error("capture_unavailable");
    local.codec = codec;
    // Each pair learns what the choice allows before it changes a sender's codec.
    this.refresh();
    const updates = [...this.peerRuntimes()].flatMap(peer => peer.plan.outgoing
      .filter(flow => flow.publicationId === id && flow.inputFlowId === null)
      .map(flow => peer.transport.configureVideoCodec(flow.id, codec.primary, codec.better)));
    return Promise.all(updates).then(results => {
      if (results.some(outcomes => outcomes.some(outcome => outcome !== "applied"))) throw new Error("capture_codec_not_negotiated");
    });
  }

  async configureLocal(id: string, profile: QualityProfile, publish?: () => Promise<void>): Promise<void> {
    const local = this.local.get(id);
    if (!local?.profile) throw new Error("capture_unavailable");
    const previous = local.profile;
    const current = () => this.local.get(id) === local;
    const senders = (settings: QualityProfile) => [...this.peerRuntimes()].flatMap(peer => peer.plan.outgoing
      .filter(flow => flow.publicationId === id && flow.inputFlowId === null)
      .map(flow => peer.transport.configureVideo(flow.id, settings)));
    try {
      await applyCaptureProfile(local.stream, profile);
      if (!current()) throw new DOMException("Capture cancelled", "AbortError");
      const applied = await Promise.allSettled(senders(profile));
      const failure = applied.find(result => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
      if (!current()) throw new DOMException("Capture cancelled", "AbortError");
      local.profile = profile;
      this.refresh();
      await publish?.();
    } catch (error) {
      if (current()) {
        local.profile = previous;
        const restored = await Promise.allSettled([applyCaptureProfile(local.stream, previous), ...senders(previous)]);
        const failures = restored.flatMap(result => result.status === "rejected" ? [result.reason] : []);
        if (failures.length) throw new CaptureQualityRollbackError([error, ...failures],
          error instanceof Error ? error.message : "operation_failed", { cause: error });
        if (current()) this.refresh();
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

  takeLocal(id: string): boolean { return this.local.delete(id); }

  removeLocal(id: string): void {
    const stream = this.local.get(id)?.stream;
    this.local.delete(id);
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

  update(sessionId: string, state: ChannelSnapshot, connected = true): void {
    this.rooms = state.channel.rooms;
    this.publications = state.publications;
    this.subscriptions = state.subscriptions;
    this.plans = state.pairs;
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
                if (held) { picture.proof.stop(); peer.picture = undefined; }
                this.promotePicture(peer, binding.flowId, promoted);
              } else if (held) this.dropPicture(peer);
              else return;
              this.refresh();
            },
            retire: flowId => this.retire(plan.id, flowId),
            outgoingFailed: flowId => {
              if (this.peers.get(plan.id)?.plan.outgoing.some(flow => flow.id === flowId)) {
                this.send({ type: "flow_state", flowId, pairId: plan.id, state: "failed" });
              }
            },
            data: (kind, data) => {
              const current = this.peers.get(plan.id);
              if (current?.transport === transport && (kind === "control" || current.plan.rooms.length)) this.data?.(plan.peerId, kind, data);
            },
            dataState: ready => this.dataState?.(plan.peerId, ready),
            input: channel => this.input?.(plan.id, channel),
            connected: () => {
              const current = this.peers.get(plan.id);
              if (current?.transport === transport) this.reportConnected(current);
            },
            connectionStateChanged: () => this.publishChanges(),
            disconnected: () => {
              if (this.peers.get(plan.id)?.transport === transport) {
                this.send({ type: "link_state", pairId: plan.id, state: "disconnected" });
              }
            },
            failed: released => {
              const current = this.peers.get(plan.id);
              if (current?.transport !== transport) return;
              this.closePeer(current);
              this.send({ type: "link_state", pairId: plan.id, state: "failed" });
              this.refresh(released);
            },
            roomData: ready => {
              const current = this.peers.get(plan.id);
              if (current) this.reportRoomData(current, ready);
            },
          });
        } catch (error) {
          this.peers.set(plan.id, null);
          debugError("webrtc", "peer-create-failed", error, { sessionId, pairId: plan.id, peerId: plan.peerId,
            incoming: plan.incoming.map(flow => flow.id), outgoing: plan.outgoing.map(flow => flow.id) });
          this.send({ type: "link_state", pairId: plan.id, state: "failed" });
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
        released = this.closePeer(peer) || released;
        this.send({ type: "link_state", pairId: plan.id, state: "failed" });
        continue;
      }
      if (peer.transport.isRoomDataReady()) this.reportRoomData(peer, true);
      if (peer.picture) {
        const attempt = peer.picture, flow = plan.incoming.find(f => f.id === attempt.binding.flowId && f.selected);
        if (!flow || !this.subscriptions.includes(flow.publicationId) || this.publications.find(p=>p.id===flow.publicationId)?.paused
          || plan.incoming.some(f=>f.publicationId===flow.publicationId && !f.selected)
          || [...this.peerRuntimes()].some(p=>p.plan.outgoing.some(f=>f.inputFlowId===flow.id))) {
          this.dropPicture(peer, !!flow);
        }
      }
      for (const [flowId, input] of peer.inputs) {
        if (!plan.incoming.some(flow => flow.id === flowId)) {
          input.release?.();
          peer.inputs.delete(flowId);
        } else {
          const flow = plan.incoming.find(flow => flow.id === flowId)!;
          if (this.publications.find(publication => publication.id === flow.publicationId)?.paused) {
            input.stopProof?.(); input.stopProof = undefined;
            input.stopQuality?.(); input.ready = false;
            input.codecProbe?.abort(); input.codecProbe = undefined;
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
    this.peers.get(pairId)?.transport.signal(payload);
  }

  currentLocalCandidate(pairId: string, candidate: RTCIceCandidateInit): boolean {
    const peer = this.peers.get(pairId);
    return !!peer && currentCandidateGeneration(peer.transport.pc, candidate, "localDescription");
  }

  resync(candidates?: (pairId: string) => ReplayCandidates | undefined): void {
    for (const [pairId, peer] of this.peers) {
      if (!peer || ["failed", "closed"].includes(peer.transport.pc.connectionState)) {
        this.send({ type: "link_state", pairId, state: "failed" });
      } else {
        peer.roomDataReady.clear();
        if (peer.transport.pc.connectionState === "connected") this.reportConnected(peer);
        else {
          if (peer.transport.pc.connectionState === "disconnected") {
            this.send({ type: "link_state", pairId: peer.plan.id, state: "disconnected" });
          }
          for (const [id, input] of peer.inputs) this.reportInput(peer, id, input);
        }
        peer.transport.resync(candidates?.(pairId));
      }
    }
  }

  fileDataReady(peerId: string, roomId: string): boolean {
    return [...this.peerRuntimes()].some(peer => peer.plan.peerId === peerId && peer.transport.isFileDataReady(roomId));
  }

  sendData(peerId: string, kind: "control" | "chunk", data: LaneData, labels?: readonly string[]): Promise<void> {
    const peer = [...this.peerRuntimes()].find(peer => peer.plan.peerId === peerId && peer.plan.rooms.length);
    if (!peer) return Promise.reject(new Error("peer_data_unavailable"));
    return peer.transport.sendData(kind, data, labels).catch(error => {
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
    if (peer.inputs.get(flowId)?.audioSource === stream) return;
    this.prove(peer, flowId, stream);
    this.refresh();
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
    if (!peer || !floor?.video || floor.failed) return decline("floor-not-ready");
    if (!flow || !this.subscriptions.includes(flow.publicationId)
      || this.publications.find(p => p.id === flow.publicationId)?.paused) return decline("flow-unavailable");
    if ([...this.peerRuntimes()].some(p => p.plan.outgoing.some(f => f.inputFlowId === flow.id))
      || peer.plan.incoming.some(f => f.publicationId === flow.publicationId && !f.selected)) return decline("flow-in-use");
    if (!this.ownsInput(peer, flow.id, floor)) return decline("obsolete-binding");
    if (stream.id !== binding.streamId || floor.stream === stream || stream.getVideoTracks().length !== 1
      || stream.getVideoTracks()[0] !== receiver.track || stream.getAudioTracks().length) return decline("invalid-trial-tracks");
    if (peer.picture && samePictureAttempt(peer.picture.binding,binding)) return true;
    this.dropPicture(peer);
    const owns = () => this.peers.get(pairId) === peer && peer.inputs.get(flow.id) === floor
      && peer.picture?.stream === stream && samePictureAttempt(peer.picture.binding,binding)
      && peer.plan.incoming.some(f=>f.id===flow.id && f.selected) && this.subscriptions.includes(flow.publicationId)
      && this.ownsInput(peer,flow.id,floor) && receiver.track.readyState === "live";
    const picture = {binding,stream,floor,foreground:false,pendingAck:false,proof: {composited() {},stop() {}}};
    peer.picture = picture;
    picture.proof = observePicture(receiver,mid,formats,owns,() => {
      if (!owns()) return;
      peer.picture!.foreground = true;
      peer.picture!.pendingAck = true;
      for (const track of floor.stream.getAudioTracks()) if (!stream.getAudioTracks().includes(track)) stream.addTrack(track);
      this.refresh();
    });
    this.refresh();
    return true;
  }

  /** A withdrawn picture gives its borrowed audio tracks back to the original stream. */
  private dropPicture(peer: Peer, report = false): void {
    const picture = peer.picture;
    if (!picture) return;
    picture.proof.stop();
    peer.picture = undefined;
    for (const track of picture.stream.getAudioTracks()) picture.stream.removeTrack(track);
    if (report) this.send({ type: "signal", pairId: peer.plan.id, payload: { picture: { ...picture.binding, state: "failed" } } });
  }

  /** The sender can commit a presented picture after local playback has already rejected it. */
  private promotePicture(peer: Peer, flowId: string, stream: MediaStream): void {
    const floor = peer.inputs.get(flowId);
    this.prove(peer, flowId, stream);
    const current = peer.inputs.get(flowId);
    if (!floor || current === floor || current?.stream !== stream) return;
    const original = floor.audioSource ?? floor.stream;
    const sync = () => {
      const live = original.getAudioTracks().filter(track => track.readyState === "live");
      for (const track of stream.getAudioTracks()) if (!live.includes(track)) stream.removeTrack(track);
      for (const track of live) if (!stream.getAudioTracks().includes(track)) stream.addTrack(track);
    };
    current.audioSource = original;
    sync();
    original.addEventListener("addtrack", sync);
    original.addEventListener("removetrack", sync);
    const release = current.release;
    current.release = () => {
      original.removeEventListener("addtrack", sync);
      original.removeEventListener("removetrack", sync);
      release?.();
    };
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

  private prove(peer: Peer, id: string, stream: MediaStream): void {
    if (!peer.transport.hasRemoteStream(id, stream)) return;
    const publicationId = peer.plan.incoming.find(flow => flow.id === id)?.publicationId;
    const publication = this.publications.find(publication => publication.id === publicationId);
    const kind = publication?.kind;
    if (!kind) return;
    const video = kind === "screen" ? stream.getVideoTracks().find(track => track.readyState !== "ended") : undefined;
    const audio = kind === "voice" ? stream.getAudioTracks().find(track => track.readyState === "live") : undefined;
    const track = video ?? audio;
    const receiver = video ? peer.transport.pc.getReceivers().find(candidate => candidate.track === video) : undefined;
    const previous = peer.inputs.get(id);
    const input: MediaInput = previous && previous.stream === stream && previous.video === video && previous.audio === audio && previous.receiver === receiver
      ? previous : { stream, video, audio, receiver, ready: false };
    if (input !== previous) {
      previous?.release?.();
      if (peer.picture?.binding.flowId === id && peer.picture.floor !== input) this.dropPicture(peer, true);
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
        if (input.lastDecodeSample !== undefined) {
          this.observeReceiver(peer.plan.id, id, { stage: "last_decode_sample", ...input.lastDecodeSample });
          delete input.lastDecodeSample;
        }
        input.codecProbe?.abort();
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
      if (!owned()) return true;
      if (peer.transport.pc.connectionState !== "connected") return false;
      input.ready = true;
      if (video) this.observeReceiver(peer.plan.id, id, { stage: "decoded" });
      input.stopProof = undefined;
      this.reportInput(peer, id, input);
      this.refresh();
      return true;
    };
    if (kind === "voice") {
      if (audio) ready();
      return;
    }
    if (!video || !receiver) return;
    const baseline = peer.transport.frameBaseline(id);
    input.stopProof = observeDecodedFrameProof({
      owns: owned,
      requireProgress: baseline === null || previous?.receiver === receiver,
      baseline,
      readFramesDecoded: async () => {
        const samples = decodedVideoFrameSamples(await receiver.getStats());
        // A receiver can have several inbound rows. Keep an unambiguous counter for teardown.
        if (owned() && samples.length === 1 && samples[0].framesDecoded !== null) {
          input.lastDecodeSample = { framesDecoded: samples[0].framesDecoded, observedAtMs: Date.now() };
        }
        return samples;
      },
      onProof: ready,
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
    if (input.failed) state = "failed";
    else {
      if (!input.ready || peer.transport.pc.connectionState !== "connected") return;
      state = kind === "screen" ? "decoded" : "forwardable";
      input.switchReady = false;
      input.qualityApproved = false;
    }
    this.send({ type: "flow_state", flowId, pairId: peer.plan.id, state });
  }

  private reportConnected(peer: Peer): void {
    this.send({ type: "link_state", pairId: peer.plan.id, state: "connected" });
    for (const [id, input] of peer.inputs) {
      this.reportInput(peer, id, input);
      this.prove(peer, id, input.stream);
    }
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
      if (input?.ready || input?.shown) return { step: "ready", ...route };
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
        ? previous : { ...stage, since: performance.now() });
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
        if (state === "prepared") picture.proof.composited();
        if (state === "shown" && picture.foreground && picture.pendingAck) {
          picture.pendingAck = false;
          this.observeReceiver(peer.plan.id, flowId, { stage: "presented" });
          this.send({type:"signal",pairId:peer.plan.id,payload:{picture:{...picture.binding,state:"presented"}}});
        }
        if (state === "failed") {
          this.observeReceiver(peer.plan.id, flowId, { stage: "playback_error", code });
          this.dropPicture(peer, true);
          this.refresh();
        }
        return;
      }
      if (!flow || !input || input.stream !== stream || input.failed || !this.subscriptions.includes(flow.publicationId)
        || !this.ownsInput(peer, flowId, input)) continue;
      if (state === "shown") {
        if (flow.selected && !input.shown) {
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
      } else if (!flow.selected && !input.switchReady) {
        input.presentationReady = state === "prepared";
        this.switchReady(peer, flowId, input);
      }
      return;
    }
  }

  private switchReady(peer: Peer, flowId: string, input: MediaInput): void {
    const flow = peer.plan.incoming.find(flow => flow.id === flowId && !flow.selected);
    if (input.failed || !input.ready || !input.qualityApproved || !input.presentationReady
      || !flow || !this.subscriptions.includes(flow.publicationId) || !this.ownsInput(peer, flowId, input) || this.selectedInput(flow.publicationId)?.input !== input.incumbent
      || peer.transport.pc.connectionState !== "connected") return;
    const alreadyReady = input.switchReady;
    input.switchReady = true;
    this.send({ type: "flow_state", flowId, pairId: peer.plan.id, state: "switch_ready" });
    if (!alreadyReady) this.refresh();
  }

  private compareCandidate(peer: Peer, flowId: string, publicationId: string, input: MediaInput): void {
    if (input.failed || !input.ready || !input.video || !input.receiver) return;
    const current = this.selectedInput(publicationId);
    if (!current?.input.video || !current.input.receiver) return;
    if (input.stopQuality && input.incumbent === current.input) return;
    input.stopQuality?.();
    if (input.switchReady) this.reportInput(peer, flowId, input);
    input.incumbent = current.input;
    input.qualityApproved = false;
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
          input.qualityApproved = result === "approved";
        }
      } else {
        // Missing observation remains pending under the room's operation deadline.
        input.qualityApproved = false;
        probe.reset();
      }
      // Only new quality evidence renews readiness; unchanged stats expire at the room owner.
      if (fresh) {
        if (input.qualityApproved) this.switchReady(peer, flowId, input);
        else if (input.switchReady) { this.reportInput(peer, flowId, input); this.refresh(); }
      }
      if (owns()) timer = setTimeout(() => { timer = null; void poll(); }, VIEWER_QUALITY_EVIDENCE_INTERVAL_MS);
    };
    void poll();
  }

  private refresh(released = false): void {
    this.refreshScreenBufferTarget();
    const streams = new Map([...this.local].map(([id, local]) => [id, local.stream]));
    const relayMedia = new Map<string, MediaStreamTrack[]>();
    for (const publication of this.publications) {
      if (this.local.has(publication.id)) continue;
      const current = this.selectedInput(publication.id);
      if (!current) continue;
      streams.set(publication.id, current.input.stream);
    }
    const outgoingByPeer = new Map<ChannelTransport, Map<string, OutgoingMedia>>();
    for (const peer of this.peerRuntimes()) {
      const outgoing = new Map<string, OutgoingMedia>();
      for (const flow of peer.plan.outgoing) {
        const publication = this.publications.find(publication => publication.id === flow.publicationId);
        if (!publication) continue;
        const local = flow.inputFlowId === null ? this.local.get(flow.publicationId) : undefined;
        const profile = this.outgoingProfile(publication, local?.profile);
        let stream = local?.stream;
        let codec = local?.codec ?? VP8_ONLY_VIDEO_CODEC;
        if (flow.inputFlowId !== null) for (const source of this.peerRuntimes()) {
          if (!source.plan.incoming.some(input => input.id === flow.inputFlowId && input.publicationId === flow.publicationId)) continue;
          const input = source.inputs.get(flow.inputFlowId);
          if (input && !input.failed) {
            const tracks = input.stream.getTracks().filter(track => track.readyState !== "ended");
            if (tracks.length) relayMedia.set(flow.inputFlowId, tracks);
            stream = publication.kind !== "screen" || input.codec ? input.stream : undefined;
            if (publication.kind === "screen" && input.ready && !publication.paused && input.video && !input.codec && !input.codecProbe) {
              const probe = input.codecProbe = new AbortController();
              void preferredVideoCodecForTrack(input.video, probe.signal, screenContentHint(profile?.degradationPreference, profile?.displaySource)).then(value => {
                if (input.codecProbe !== probe || probe.signal.aborted || !this.ownsInput(source, flow.inputFlowId!, input)) return;
                input.codec = automaticVideoCodecPreference(value);
                this.refresh();
              }).catch(() => {});
            }
            if (input.codec) codec = input.codec;
          }
          break;
        }
        // A better picture is for a viewer that goes on with this flow under a choice that tries one. It is offered once
        // the viewer has proved this picture, while the pair compares no other route.
        const better = !local?.codec?.better.length || publication.kind !== "screen" || !flow.selected || (local.paused ?? publication.paused) ? undefined
          : peer.plan.outgoing.every(other => other.selected)
            && publication.audience.some(viewer => viewer.sessionId === peer.plan.peerId && viewer.state === "active") ? "offer" : "hold";
        outgoing.set(flow.id, { kind: publication.kind, stream: stream ?? null,
          profile, better, fixedVideoCodec: flow.inputFlowId !== null,
          audioBitrate: local?.profile?.maxAudioBitrate, codec, paused: local?.paused ?? publication.paused,
          voiceBitrate: this.rooms.find(room => room.id === publication.roomId)?.voiceBitrate });
      }
      outgoingByPeer.set(peer.transport, outgoing);
      released = peer.transport.setOutgoing(outgoing) || released;
    }
    // All pairs share this participant's actual resources. Failure rollback
    // does not report a release; only normal retirement permits another try.
    if (released) for (const [transport, outgoing] of outgoingByPeer) transport.setOutgoing(outgoing, true);
    for (const sample of this.senderRateSamples.values()) {
      for (const [id, output] of sample.outputs) {
        if (output.senders.some(sender => sender.lifetime.aborted)) sample.outputs.delete(id);
      }
    }
    this.syncRelayMedia(relayMedia);
    const streamsChanged = streams.size !== this.streams.size || [...streams].some(([id, stream]) => this.streams.get(id) !== stream);
    const screenInputs = new Map<string, ChannelScreenInput[]>();
    for (const peer of this.peerRuntimes()) for (const flow of peer.plan.incoming) {
      const publication = this.publications.find(publication => publication.id === flow.publicationId);
      if (publication?.kind !== "screen") continue;
      const input = peer.inputs.get(flow.id);
      if (!input || input.failed) continue;
      if (!flow.selected && !this.subscriptions.includes(flow.publicationId)) { input.stopQuality?.(); continue; }
      const values = screenInputs.get(flow.publicationId) ?? [];
      const picture = peer.picture?.binding.flowId === flow.id ? peer.picture : undefined;
      if (!picture?.foreground) values.push({ flowId: flow.id, stream: input.stream, selected: flow.selected, switchReady: !!input.switchReady });
      if (picture) values.push({ flowId: flow.id, stream: picture.stream, selected: picture.foreground, switchReady: picture.foreground });
      screenInputs.set(flow.publicationId, values);
      if (flow.selected || publication.paused) { input.stopQuality?.(); input.incumbent = undefined; }
      else this.compareCandidate(peer, flow.id, flow.publicationId, input);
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
    if (streamsChanged) this.streams = streams;
    if (inputsChanged) this.screenInputs = screenInputs;
    this.publishChanges(streamsChanged || inputsChanged);
  }

  private syncRelayMedia(needed: ReadonlyMap<string, MediaStreamTrack[]>): void {
    for (const [id, binding] of this.relayMedia) {
      const tracks = needed.get(id);
      if (tracks?.length === binding.tracks.length && tracks.every((track, index) => track === binding.tracks[index])) continue;
      binding.player.pause();
      binding.player.srcObject = null;
      binding.player.remove();
      this.relayMedia.delete(id);
    }
    for (const [id, tracks] of needed) if (!this.relayMedia.has(id)) {
      // Received media needs a playback consumer independent of local watching.
      const video = tracks.some(track => track.kind === "video");
      const player = video ? document.createElement("video") : new Audio();
      if (video) (player as HTMLVideoElement).playsInline = true;
      player.autoplay = true; player.hidden = true; player.muted = true;
      player.srcObject = new MediaStream(tracks);
      this.relayMedia.set(id, { tracks, player });
      document.body.append(player);
      void player.play().catch(error => {
        if (this.relayMedia.get(id)?.player === player && error?.name !== "AbortError") {
          debugError("webrtc", "relay-play-failed", error, { flowId: id, kind: video ? "video" : "audio" });
        }
      });
    }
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
      const stats = await peer.transport.pc.getStats().catch(() => null);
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

  /** The window each selected screen copy this page sends to another runtime vouches for, for the shared run rule. */
  screenCopyLimits(localOutputs: ReadonlySet<string>): Promise<Array<[pairId: string, flowId: string, window: LimitedWindow | null]>> {
    const screens = new Set(this.publications.filter(publication => publication.kind === "screen" && !publication.paused).map(publication => publication.id));
    return Promise.all([...this.peerRuntimes()].flatMap(peer => peer.plan.outgoing
      .filter(flow => flow.selected && !flow.presentation && !localOutputs.has(flow.id) && screens.has(flow.publicationId))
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

  async connectionMetrics(roomId: string, publicationId?: string): Promise<ChannelMediaMetrics> {
    const inScope = (publication: ChannelSnapshot["publications"][number]) => publication.roomId === roomId
      && (publication.kind === "voice" || publicationId === undefined || publication.id === publicationId);
    const requested = new Set(this.publications.filter(inScope).map(publication => publication.id));
    const samples = await Promise.allSettled([...this.peerRuntimes()].map(async (peer): Promise<ChannelMediaMetric[]> => {
      const current = () => this.peers.get(peer.plan.id) === peer
        && [...peer.plan.incoming, ...peer.plan.outgoing].some(flow => flow.selected && requested.has(flow.publicationId));
      if (!current()) return [];
      const report = await peer.transport.pc.getStats().catch(error => { if (current()) throw error; return null; });
      if (!report || !current()) return [];
      const plan = peer.plan;
      const publications = new Map(this.publications.filter(inScope).map(publication => [publication.id, publication]));
      const incoming = plan.incoming.filter(flow => flow.selected && publications.has(flow.publicationId));
      const outgoing = plan.outgoing.filter(flow => flow.selected && publications.has(flow.publicationId));
      const sample = (flowId: string, direction: "send" | "receive", metrics: ChannelMediaMetric["metrics"]): ChannelMediaMetric => {
        const flow = (direction === "send" ? outgoing : incoming).find(flow => flow.id === flowId)!;
        return { pairId: plan.id, peerId: plan.peerId, flowId, publicationId: flow.publicationId, direction,
          media: publications.get(flow.publicationId)!.kind === "screen" ? "video" : "audio", metrics };
      };
      return [
        ...incoming.flatMap(flow => {
          const input = peer.inputs.get(flow.id);
          const kind = publications.get(flow.publicationId)!.kind === "screen" ? "video" : "audio";
          const track = kind === "video" ? input?.video : input?.stream.getAudioTracks()[0];
          if (!input || !track) return [];
          return collectTrackConnectionMetrics(report, "receive", input.metrics ??= new Map(), {
            kind, trackIdentifier: track.id, audioTrackIdentifier: input.stream.getAudioTracks()[0]?.id ?? null,
          }).map(metrics => sample(flow.id, "receive", metrics));
        }),
        ...peer.transport.outgoingMetrics(report, new Set(outgoing.map(flow => flow.id)))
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

  private closePeer(peer: Peer): boolean {
    this.senderRateSamples.delete(peer.transport);
    this.dropPicture(peer);
    for (const input of peer.inputs.values()) input.release?.();
    peer.inputs.clear();
    return peer.transport.close();
  }

  reset(): void {
    this.cancelStandby();
    this.senderRateSamples = new Map();
    this.plans = [];
    this.subscriptions = [];
    for (const peer of this.peerRuntimes()) this.closePeer(peer);
    this.peers.clear();
    this.videoPool.dispose();
    this.videoPool = new BrowserEncodingPool();
    for (const id of [...this.local.keys()]) this.removeLocal(id);
    this.refresh();
  }
}
