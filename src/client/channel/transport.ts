import type { ReceiverHistory } from "./media";
import { boundedDiagnosticSample, debugError, debugEvent } from "../lib/debug";
import { changeSenderCodec, type SenderCodecOutcome } from "../webrtc/sender-codec";
import type { LaneData } from "./byte-delivery";
import { control_queue_frames, data_frame_bytes } from "../../../crates/browser/pkg/piik_browser";
import { inputFrameFits } from "../remote-control/protocol";
import { candidateGeneration, LinearCandidateAdmission } from "../webrtc/linear-ice-candidate";
import { addRemoteIceCandidate } from "../webrtc/remote-ice-candidate";
import { bandwidthLimited, collectTrackConnectionMetrics, decodedVideoFrameSamples, type LimitedWindow, type OutboundLimitation, type StatsAccumulator } from "../webrtc/stats";
import { debugRemoteTrickle, debugTrackSample, observeDebugConnection, receiveRemoteDescription } from "../lib/debug-webrtc";
import type { ConnectionMetrics } from "../types";
import { preferOpusStereoReceive } from "../webrtc/opus-receive-sdp";
import {
  applyVideoCodecPreference,
  BETTER_VIDEO_CODECS,
  betterCodecPreferences,
  betterVideoFormats,
  floorVideoCodecs,
  matchesVideoCodec,
  normalizeVideoOfferSdp,
  supplyCodecPreferences,
  switchableCodecPreferences,
  type BetterVideoCodec,
  type BrowserVideoCodec,
  type BrowserVideoCodecPreference,
  type SenderVideoCodec,
} from "../webrtc/video-codec";
import type { ChannelPublication, PictureSignal, ChannelSignal } from "./protocol";
import { samePictureAttempt } from "./picture-proof";
import { DEFAULT_ROOM_VOICE_BITRATE, SCREEN_PREPARE_MS } from "../../shared/core-limits";
import { applyVideoCaptureProfile, configureAudioSender, configureVideoSender, lowerLayerBitrate, needsStartupVideoProfile, STARTUP_VIDEO_ENCODED_FRAMES, screenAudioBitrate, screenContentHint, screenShareEncodings, senderCaptureScale, videoQualitySettingsEqual, type VideoSenderProfile } from "../media/quality";
import { BROWSER_CARRIER_SIZE, BrowserEncodingOutput, supportsBrowserEncoding } from "../media/browser-encoding-output";
import { nativeVideoBudget, supportsPoolCodec, videoOutbound } from "../media/browser-encoding-stats";
import type { BrowserEncodingPool, BrowserPooledSender } from "../media/browser-encoding-pool";
import { cloneSenderVideoTrack, senderCaptureTrack, stopSenderVideoTrack } from "../media/sender-video-track";
import { waitForConnectionOperation } from "../webrtc/connection-operation";

// Bound observation work while the binding waits for its first encoded frames.
const STARTUP_FRAME_SAMPLE_MS = 500;
const DATA_SEND_BUFFER_BYTES = 65536;

// Prefer the smaller audio section. If only video offers absolute send time,
// negotiate it there before a crossed video offer can reuse an audio extension ID.
function initialBundleKind(): "audio" | "video" {
  const offersSendTime = (kind: string) => RTCRtpSender.getCapabilities?.(kind)?.headerExtensions
    ?.some(extension => extension.uri === "http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time");
  return typeof RTCRtpSender !== "undefined" && !offersSendTime("audio") && offersSendTime("video")
    ? "video" : "audio";
}

// An App offer can reserve RID and repaired RID on audio without using them.
// Chromium then assigns the same ID to repaired RID and video layers when adding
// a bundled screen. Decline only unused audio mappings before it builds its answer.
function withoutUnusedAudioRids(description: RTCSessionDescriptionInit): RTCSessionDescriptionInit {
  if (description.type !== "offer" || !description.sdp?.includes("rtp-stream-id")) return description;
  const sdp = description.sdp.split(/(?=^m=)/m).map(section => {
    if (!section.startsWith("m=audio ") || /^a=(?:rid|simulcast):/m.test(section)) return section;
    return section.replace(/^a=extmap:\d+(?:\/\w+)?[ \t]+urn:ietf:params:rtp-hdrext:sdes:(?:repaired-)?rtp-stream-id[ \t]*\r?(?:\n|$)/gm, "");
  }).join("");
  return sdp === description.sdp ? description : { type: description.type, sdp };
}

export type ReplayCandidates = (sdp: string, completed: boolean) => void;

export interface OutgoingMedia {
  kind: ChannelPublication["kind"];
  stream: MediaStream | null;
  profile?: VideoSenderProfile;
  audioBitrate?: number;
  voiceBitrate?: number;
  paused?: boolean;
  codec?: BrowserVideoCodecPreference;
  /** A forwarded flow uses its locally selected codec preference without live publisher edits. */
  fixedVideoCodec?: boolean;
  /**
   * Set while the sharer requests an advanced format and the viewer goes on with this flow.
   * "offer": the viewer has proved the flow's picture and the pair compares no other route, so a better picture may be offered beside it.
   * "hold": not now. What the viewer judged of a better picture stands under either, and lapses without them.
   * A receiver that forwards the flow shows nothing and is offered none: under either it is declared the better
   * pictures it may ask for.
   */
  better?: "offer" | "hold";
}

/**
 * The settings of a candidate still on trial: the flow's, under the low layer ceiling of a screen sent at what its
 * floor is granted. The floor and the candidate share the pair's estimate while the trial lasts. The SDK grants a
 * sender no more than its ceiling and splits what a pair cannot carry evenly between senders of one priority, so a
 * ceiling taken from the flow's settings leaves the floor the larger part only on a pair that carries them. The
 * viewer's proof needs frames, not the whole picture.
 */
function trialProfile(profile: VideoSenderProfile, granted: number): VideoSenderProfile {
  const floor = { ...profile, maxBitrate: Math.min(profile.maxBitrate, granted) };
  return { ...profile, maxBitrate: lowerLayerBitrate(floor) };
}

export function configuredScreenCopyCost(stream: MediaStream, profile: VideoSenderProfile, audioBitrate: number | undefined, layered: boolean, forwarded = false): number | undefined {
  const picture = stream.getVideoTracks().find(track => track.readyState === "live");
  if (!picture) return;
  const video = screenShareEncodings(profile, picture.getSettings(), layered, forwarded)
    .reduce((sum, layer) => sum + (layer.active ? layer.maxBitrate! : 0), 0);
  const sound = stream.getAudioTracks().filter(track => track.readyState === "live").length * screenAudioBitrate(audioBitrate);
  return video > 0 ? video + sound : undefined;
}

function sameCaptureCeiling(left: VideoSenderProfile, right: VideoSenderProfile): boolean {
  return left.resolution.width === right.resolution.width
    && left.resolution.height === right.resolution.height
    && left.maxFramerate === right.maxFramerate;
}

interface SenderBinding {
  sender: RTCRtpSender;
  transceiver: RTCRtpTransceiver;
  source: MediaStreamTrack;
  initialCodec?: BrowserVideoCodecPreference;
  codecSelection?: boolean;
  lifetime: AbortController;
  encoded?: BrowserEncodingOutput;
  pooled?: BrowserPooledSender | null;
  /** A pause retires the observer but preserves this source's frame baseline. */
  startup?: { baseline?: Map<string, number>; observer?: AbortController };
  /** Capture ceiling last known on this sender's own cloned video track. */
  capture?: { track: MediaStreamTrack; profile: VideoSenderProfile };
  /** A sender that began as a better picture names a stream of its own, beside its flow's. */
  stream?: MediaStream;
  /** The better family this sender supplies beside its flow's floor, whenever the flow's receiver asks for it. */
  supply?: BetterVideoCodec;
  /**
   * The source and settings for which this floor's viewer refused, failed or left unanswered a better picture, or
   * this side could not make or hold one, and the families so judged. They are not offered or declared again.
   */
  tried?: { source: MediaStreamTrack; profile: VideoSenderProfile; families: BetterVideoCodec[] };
  /** The reading its next window's limitation is measured from, while the sender encodes for itself. */
  limitation?: OutboundLimitation;
  attemptedSize?: { scale: number; lowerRate?: number };
}

function senderSize(binding: SenderBinding, profile: VideoSenderProfile, layers: number) {
  return {
    scale: senderCaptureScale(profile, binding.sender.track),
    lowerRate: layers === 2 ? lowerLayerBitrate(profile, binding.source.getSettings()) : undefined,
  };
}

function finishStartup(binding: SenderBinding): void {
  binding.startup?.observer?.abort();
  binding.startup = undefined;
}

interface OutgoingBinding {
  kind: ChannelPublication["kind"];
  stream: MediaStream;
  senders: SenderBinding[];
  failed: boolean;
  paused: boolean;
  profile?: VideoSenderProfile;
  audioBitrate?: number;
  rejectedTracks?: MediaStreamTrack[];
  replacement?: MediaStreamTrack[];
  metrics?: Map<string, StatsAccumulator>;
  codec?: BrowserVideoCodecPreference;
  fixedVideoCodec?: boolean;
  better?: "offer" | "hold";
  /**
   * Explicit edits of the flow's settings in flight. An edit is not committed until the pool and every sender have
   * taken it, so a better picture is not on trial beside one: a trial is of settings, and its end changes senders.
   */
  editing?: number;
}

/** A better picture on trial beside a flow's floor: the sending twin of the receiver's remotePicture. */
interface PictureTrial {
  flowId: string;
  owner: OutgoingBinding;
  floor: SenderBinding;
  candidate: SenderBinding;
  family: BetterVideoCodec;
  /** What the floor was granted when the candidate was made. The candidate's ceiling follows it for the whole trial. */
  granted: number;
  /** What the latest offer said of it. The viewer's receipts name the same exchange. */
  offered?: PictureSignal;
  accepted: boolean;
  started: boolean;
  deadline: ReturnType<typeof setTimeout>;
}

interface TransportOptions {
  identity?: { sessionId: string; pairId: string; peerId: string };
  receiverHistory?(): ReceiverHistory | undefined;
  polite: boolean;
  iceServers: RTCIceServer[];
  canReceiveVideoLayers?: boolean;
  videoPool?: BrowserEncodingPool;
  send(payload: ChannelSignal): void;
  receive(flowId: string, stream: MediaStream): void;
  picture?(binding: PictureSignal, stream: MediaStream, receiver: RTCRtpReceiver, mid: string, formats: readonly RTCRtpCodecParameters[]): boolean;
  pictureRemoved?(binding: PictureSignal, promoted?: MediaStream): void;
  retire?(flowId: string): void;
  outgoingFailed?(flowId: string): void;
  connected(): void;
  connectionStateChanged?(): void;
  disconnected?(): void;
  roomData(ready: boolean): void;
  failed(resourcesReleased: boolean): void;
  data?(kind: "control" | "chunk", data: string | Uint8Array): void;
  dataState?(ready: boolean): void;
  input?(channel: RTCDataChannel | null): void;
}

/** Whether the last exchange left this section sending. One its receiver declines or gives up keeps its sender, which sends nothing. */
function sectionSends(transceiver: RTCRtpTransceiver): boolean {
  return transceiver.currentDirection === "sendonly" || transceiver.currentDirection === "sendrecv";
}

/** One physical pair with independent outgoing media and incoming receivers. */
export class ChannelTransport {
  readonly pc: RTCPeerConnection;
  private sending = new Map<string, OutgoingBinding>();
  private pausedEncodings = new WeakMap<RTCRtpSender, boolean[]>();
  private stableSenders: Map<RTCRtpSender, MediaStreamTrack | null> | null = null;
  private remoteIds = new Map<string, string>();
  private frameBaselines = new Map<string, ReadonlyMap<string, number | null> | null>();
  private receiving = new Map<string, MediaStream>();
  private applyingRemote = false;
  private ignoreOffer = false;
  private pendingOffer: { payload: ChannelSignal; senders: Map<RTCRtpSender, MediaStreamTrack | null> } | null = null;
  private pendingStop = new Set<RTCRtpTransceiver>();
  private localOfferFailed = false;
  private answer: ChannelSignal | null = null;
  private replayCandidates?: ReplayCandidates;
  private candidates: NonNullable<ChannelSignal["candidate"]>[] = [];
  private linearCandidates: LinearCandidateAdmission | null = new LinearCandidateAdmission();
  private operations: Promise<void> = Promise.resolve();
  // The pair's life: aborted once by close(), and every wait on the platform ends with it.
  private readonly lifetime = new AbortController();
  private get closed(): boolean { return this.lifetime.signal.aborted; }
  private remotePicture?: PictureSignal;
  private trial?: PictureTrial;
  private established = false;
  private releaseDebug: () => void;
  private rooms = new Set<string>();
  private channel: RTCDataChannel | null = null;
  private bulk: RTCDataChannel | null = null;
  private input: RTCDataChannel | null = null;
  private inputEnabled = false;
  private writers = new Map<"control" | "chunk", ChannelWriter>();
  private dataLifetime = new AbortController();
  private roomDataFailed = false;

  outgoingRateSenders(flowId: string) {
    const output = this.sending.get(flowId);
    if (this.closed || !output || output.failed || output.paused) return [];
    const main = output.kind === "screen" ? "video" : "audio";
    if (!output.senders.some(({ source }) => source.kind === main && source.readyState === "live")) return [];
    // A sender sends, and has a rate, while it carries a track on a section that sends: not a candidate not yet taken,
    // nor a supply or a floor its receiver does not ask for.
    return output.senders.filter(({ sender, transceiver }) => sender.track && sectionSends(transceiver))
      .map(({ sender, source, lifetime }) => ({ sender, source, track: sender.track, lifetime: lifetime.signal }));
  }

  /** Local App copies also need capture size updates, without a route report. */
  refreshScreenSize(flowId: string): boolean {
    const owner = this.sending.get(flowId);
    const binding = owner?.senders.find(item => item.source.kind === "video");
    if (!owner?.profile || owner.paused || owner.fixedVideoCodec || !binding) return false;
    if (!owner.editing && this.pc.connectionState === "connected") {
      this.refreshVideoSize(flowId, owner, owner.profile);
    }
    return true;
  }

  private refreshVideoSize(id: string, owner: OutgoingBinding, profile: VideoSenderProfile): boolean {
    let changed = false;
    for (const binding of owner.senders) {
      const { source, sender } = binding;
      const track = sender.track;
      if (!track || source.kind !== "video" || track === binding.encoded?.track) continue;
      const { encodings } = sender.getParameters();
      const high = encodings.at(-1);
      if (!high) continue;
      // A window can cross the resolution ceiling without changing the low layer's budget.
      // Don't retry a refused or clamped setting until the input changes.
      const size = senderSize(binding, profile, encodings.length);
      if (binding.attemptedSize?.scale === size.scale && binding.attemptedSize.lowerRate === size.lowerRate) continue;
      binding.attemptedSize = size;
      if ((high.scaleResolutionDownBy ?? 1) === size.scale &&
        (size.lowerRate === undefined || encodings[0]!.maxBitrate === size.lowerRate)) continue;
      changed = true;
      binding.limitation = undefined;
      this.enqueue(async () => {
        if (binding.attemptedSize !== size) return;
        if (owner.profile === profile && binding.source === source && sender.track === track && !owner.editing && !owner.paused) {
          await this.applyVideoProfile(id, owner, binding, profile);
        } else binding.attemptedSize = undefined;
      });
    }
    return changed;
  }

  /** The window this screen's sender vouches for since its last reading, for the route owner, or null where it can vouch for none. */
  async screenLimited(flowId: string): Promise<LimitedWindow | null> {
    const owner = this.sending.get(flowId);
    const binding = owner?.senders.find(binding => binding.source.kind === "video");
    if (!owner || !binding) return null;
    if (owner.paused || this.pc.connectionState !== "connected" || !this.ownsSender(flowId, owner, binding)) {
      binding.limitation = undefined;
      return null;
    }
    const pooled = binding.pooled?.limited();
    if (pooled !== undefined) {
      binding.limitation = undefined;
      return pooled;
    }
    const source = binding.source, track = binding.sender.track, profile = owner.profile, previous = binding.limitation;
    const report = await waitForConnectionOperation(binding.lifetime.signal, () => binding.sender.getStats()).catch(() => null);
    if (!this.ownsSender(flowId, owner, binding) || owner.paused || this.pc.connectionState !== "connected"
      || binding.source !== source || binding.sender.track !== track || owner.profile !== profile || binding.limitation !== previous) return null;
    if (!report) { binding.limitation = undefined; return null; }
    if (profile && !owner.fixedVideoCodec && !owner.editing && this.refreshVideoSize(flowId, owner, profile)) return null;
    const { encodings } = binding.sender.getParameters();
    const ceiling = encodings.reduce((sum, encoding) => sum + (encoding.active === false ? 0 : encoding.maxBitrate ?? Infinity), 0);
    const { window, sample } = bandwidthLimited(report, binding.limitation,
      target => Number.isNaN(target) ? null : target < ceiling);
    binding.limitation = sample;
    return window;
  }

  outgoingMetrics(report: RTCStatsReport, flowIds: ReadonlySet<string>): Array<{ flowId: string; metrics: ConnectionMetrics }> {
    return [...this.sending].flatMap(([flowId, binding]) => {
      if (!flowIds.has(flowId)) return [];
      const video = binding.senders.find(value => value.source.kind === "video");
      const track = binding.senders.find(value => value.source.kind === (binding.kind === "screen" ? "video" : "audio"))?.sender.track;
      if (!track) return [];
      // Picture counters belong to the producer while this sender uses its clock.
      if (video && track !== video.encoded?.track) {
        debugTrackSample(video.source, { flowId, role: "source", senderTrackId: track.id });
        debugTrackSample(senderCaptureTrack(track), { flowId, role: "sender-input", senderTrackId: track.id });
      }
      const audio = binding.senders.find(value => value.source.kind === "audio")?.sender.track;
      return collectTrackConnectionMetrics(report, "send", binding.metrics ??= new Map(), {
        kind: binding.kind === "screen" ? "video" : "audio", trackIdentifier: track.id,
        audioTrackIdentifier: audio?.id ?? null,
      }).map(metrics => ({ flowId, metrics: video?.pooled?.metrics(metrics) ?? metrics }));
    });
  }

  constructor(private options: TransportOptions) {
    this.pc = new RTCPeerConnection({ iceServers: options.iceServers, bundlePolicy: "max-bundle" });
    const transport = this;
    const identity = { role: "channel-peer", ...options.identity,
      get outgoing() { return [...transport.sending].map(([flowId, output]) => ({ flowId,
        trackIds: output.senders.flatMap(({ sender }) => sender.track ? [sender.track.id] : []) })); },
      get incoming() { return transport.receiverBindings(); },
    };
    this.releaseDebug = observeDebugConnection(this.pc, identity, sample => {
      this.retainReceiverStats(identity.incoming, () => sample);
    });
    this.pc.onicecandidate = ({ candidate }) => {
      if (!candidate) return;
      const ice = candidate.toJSON();
      ice.usernameFragment ??= candidateGeneration(this.pc.localDescription, ice);
      options.send({ candidate: ice });
    };
    this.pc.onnegotiationneeded = () => { if (!this.localOfferFailed) this.offer(); };
    this.pc.oniceconnectionstatechange = () => {
      if (["connected", "completed"].includes(this.pc.iceConnectionState)) this.linearCandidates = null;
    };
    this.pc.onconnectionstatechange = () => {
      if (this.pc.connectionState !== "connected") {
        for (const owner of this.sending.values()) for (const binding of owner.senders) binding.limitation = undefined;
      }
      if (this.pc.connectionState === "connected") {
        this.established = true;
        if (this.inputEnabled) {
          if (this.input) this.reportInput();
          else this.reopenInput();
        }
        if (!this.rooms.size || this.dataLifetime.signal.aborted) options.dataState?.(false);
        else this.reportFileDataReady();
        options.connected();
        this.reportRoomDataReady();
      } else if (this.pc.connectionState === "failed") this.fail();
      else if (this.pc.connectionState === "disconnected") {
        this.closeInput();
        options.disconnected?.();
      } else if (this.pc.connectionState === "closed") options.input?.(null);
      options.connectionStateChanged?.();
      this.reviewPicture();
    };
    this.pc.ondatachannel = ({ channel }) => {
      if (this.pc.connectionState === "failed") { channel.close(); return; }
      if (channel.label === "piik-input") {
        if (this.input) channel.close(); else this.installInput(channel);
        return;
      }
      // DCEP can precede this endpoint's room projection on a media carrier.
      // Keep at most one physical channel per lane; room leases admit its data.
      if ((channel.label !== "piik-room" && channel.label !== "piik-file") || (channel.label === "piik-room" ? this.channel : this.bulk)) { channel.close(); return; }
      this.installChannel(channel);
    };
    this.pc.ontrack = ({ streams }) => {
      for (const stream of streams) {
        const flowId = this.remoteIds.get(stream.id);
        // Replayed SDP can introduce a receiver before a current flow claims its stream.
        if (!flowId && !this.applyingRemote) continue;
        this.receiving.set(stream.id, stream);
        if (flowId && !this.applyingRemote) options.receive(flowId, stream);
      }
    };
  }

  private receiverBindings(next?: ReadonlyMap<string, string>): Array<{ flowId: string; trackIds: string[] }> {
    return [...this.receiving].flatMap(([streamId, stream]) => {
      const flowId = this.remoteIds.get(streamId);
      return flowId && next?.get(streamId) !== flowId ? [{ flowId, trackIds: stream.getTracks().map(track => track.id) }] : [];
    });
  }

  private retainReceiverStats(bindings: ReturnType<ChannelTransport["receiverBindings"]>, sample: () => Promise<RTCStatsReport>): void {
    const pairId = this.options.identity?.pairId, history = this.options.receiverHistory?.();
    if (!pairId || !bindings.length || !history) return;
    history.retainReceiverStats(boundedDiagnosticSample(sample()).then(async report => {
      const recorded: (Promise<void> | void)[] = [];
      report.forEach(row => {
        if (row.type !== "inbound-rtp" || (row.kind !== "audio" && row.kind !== "video")) return;
        const input = bindings.find(input => input.trackIds.includes(row.trackIdentifier));
        if (input) recorded.push(history.recordReceiver(pairId, input.flowId, { stage: "inbound_stats", kind: row.kind,
          bytesReceived: row.bytesReceived, packetsReceived: row.packetsReceived, framesDecoded: row.framesDecoded }));
      });
      await Promise.all(recorded);
    }));
  }

  /** Input follows selected screens, independently of room data leases. */
  setInputEnabled(enabled: boolean, probe: boolean): void {
    if (this.closed) return;
    const changed = this.inputEnabled !== enabled;
    this.inputEnabled = enabled;
    // An empty pair needs an SCTP offer to start ICE. Input delivery still requires a selected screen.
    if ((enabled || probe) && !this.input && !this.options.polite && !["disconnected", "failed", "closed"].includes(this.pc.connectionState)) {
      let channel: RTCDataChannel;
      try { channel = this.pc.createDataChannel("piik-input", { ordered: true }); }
      catch (error) {
        // Once established, the pair can recover without a new data channel.
        if (this.established && error instanceof DOMException && error.name === "OperationError") {
          debugError("webrtc", "input-channel-create-failed", error, { ...this.options.identity });
          return;
        }
        throw error;
      }
      this.installInput(channel);
      this.retryOffer();
    } else if (changed) this.reportInput();
  }

  private reportInput(): void {
    this.options.input?.(this.inputEnabled && this.pc.connectionState === "connected" ? this.input : null);
  }

  private closeInput(): void {
    const channel = this.input;
    this.input = null;
    this.reportInput();
    channel?.close();
  }

  private installInput(channel: RTCDataChannel): void {
    this.input = channel;
    const current = () => !this.closed && this.input === channel;
    let opened = channel.readyState === "open";
    channel.addEventListener("open", () => {
      opened = true;
      if (current() && this.inputEnabled) this.reportInput();
    });
    const lost = () => {
      if (!current()) return;
      this.closeInput();
      if (opened) queueMicrotask(() => this.reopenInput());
    };
    channel.addEventListener("close", lost);
    channel.addEventListener("error", lost);
    if (this.inputEnabled) this.reportInput();
  }

  private reopenInput(): void {
    if (!this.inputEnabled || this.pc.connectionState !== "connected") return;
    try { this.setInputEnabled(true, false); }
    catch (error) { debugError("webrtc", "input-channel-reopen-failed", error, { ...this.options.identity }); }
  }

  sendInput(frame: string): boolean {
    const channel = this.input;
    if (!this.inputEnabled || channel?.readyState !== "open" || this.closed || this.pc.connectionState !== "connected") return false;
    if (!inputFrameFits(frame)) { channel.close(); return false; }
    try { channel.send(frame); return true; }
    catch { channel.close(); return false; }
  }

  /** Room leases share one reliable ordered channel on this physical pair. */
  setRooms(rooms: readonly string[]): void {
    if (this.closed) return;
    const added = rooms.some(room => !this.rooms.has(room));
    const changed = added || rooms.length !== this.rooms.size;
    this.rooms = new Set(rooms);
    if (changed && !rooms.length) this.closeData();
    if (added) {
      this.roomDataFailed = false;
      if (this.dataLifetime.signal.aborted) this.dataLifetime = new AbortController();
    }
    if (!rooms.length || this.dataLifetime.signal.aborted) return;
    try {
      if (!this.channel && !this.options.polite) {
        this.installChannel(this.pc.createDataChannel("piik-room", { ordered: true }));
      }
      this.ensureBulkChannel();
    } catch (error) {
      if (!this.established || !(error instanceof DOMException) || error.name !== "OperationError") throw error;
      debugError("webrtc", "room-channels-create-failed", error, { ...this.options.identity });
      this.failRoomData();
      return;
    }
    this.reportRoomDataReady();
    if (added) this.reportFileDataReady();
    if (changed) this.retryOffer();
  }

  isRoomDataReady(): boolean {
    return !this.closed && !this.roomDataFailed && this.rooms.size > 0
      && this.channel?.readyState === "open" && this.pc.connectionState === "connected";
  }

  isFileDataReady(roomId?: string): boolean {
    return (roomId === undefined || this.rooms.has(roomId)) && this.isRoomDataReady() && this.bulk?.readyState === "open";
  }

  private reportFileDataReady(): void {
    if (this.isFileDataReady()) this.options.dataState?.(true);
  }

  private ensureBulkChannel(): void {
    if (!this.bulk && !this.options.polite) this.installChannel(this.pc.createDataChannel("piik-file", { ordered: true }));
  }

  private writer(kind: "control" | "chunk"): ChannelWriter {
    let writer = this.writers.get(kind);
    if (!writer) {
      writer = new ChannelWriter(kind);
      this.writers.set(kind, writer);
    }
    return writer;
  }

  private installChannel(channel: RTCDataChannel): void {
    const bulk = channel.label === "piik-file";
    if (bulk) this.bulk = channel; else this.channel = channel;
    let opened = channel.readyState === "open";
    const kind = bulk ? "chunk" : "control";
    const writer = this.writer(kind);
    writer.install(channel);
    const current = () => !this.closed && (bulk ? this.bulk : this.channel) === channel;
    channel.onopen = () => {
      if (!current()) return;
      opened = true;
      this.reportRoomDataReady();
      this.reportFileDataReady();
    };
    const failed = () => {
      if (!current()) return;
      writer.close();
      this.writers.delete(kind);
      if (bulk) {
        this.bulk = null;
        channel.close();
        if (!["failed", "closed"].includes(this.pc.connectionState)) this.options.dataState?.(false);
        if (opened && this.isRoomDataReady()) {
          try { this.ensureBulkChannel(); }
          catch (error) { debugError("webrtc", "bulk-channel-reopen-failed", error, { ...this.options.identity }); }
        }
        return;
      }
      this.channel = null;
      this.failRoomData();
      channel.close();
    };
    channel.onclose = failed;
    channel.onerror = failed;
    channel.binaryType = "arraybuffer";
    channel.onmessage = ({ data }) => {
      if (!current()) return;
      // A receiver sets no frame size of its own: the transport bounds a message.
      if (bulk && this.rooms.size && !this.dataLifetime.signal.aborted
        && data instanceof ArrayBuffer) this.options.data?.("chunk", new Uint8Array(data));
      // Core may defer control from this pair until the room grant and plan arrive.
      else if (!bulk && typeof data === "string" && new TextEncoder().encode(data).length <= writer.maxFrameBytes) this.options.data?.("control", data);
    };
    this.reportRoomDataReady();
    this.reportFileDataReady();
  }

  cancelChunks(label: string): void { this.writers.get("chunk")?.cancel(label); }

  async sendData(kind: "control" | "chunk", data: LaneData, labels?: readonly string[]): Promise<void> {
    const lifetime = this.dataLifetime.signal;
    if (!this.rooms.size || lifetime.aborted) throw new Error("peer_data_unavailable");
    if (kind === "chunk") this.ensureBulkChannel();
    try { await this.writer(kind).send(data, labels); }
    catch (error) {
      if (lifetime.aborted || ["failed", "closed"].includes(this.pc.connectionState)) throw new Error("peer_data_unavailable");
      throw error;
    }
  }

  private reportRoomDataReady(): void {
    if (this.isRoomDataReady()) this.options.roomData(true);
  }

  private failRoomData(): void {
    if (!this.rooms.size || this.roomDataFailed) return;
    this.roomDataFailed = true;
    this.closeData();
    this.options.roomData(false);
  }

  private closeData(): void {
    this.dataLifetime.abort();
    for (const writer of this.writers.values()) writer.close();
    this.writers.clear();
    const channels = [this.channel, this.bulk];
    this.channel = this.bulk = null;
    for (const channel of channels) channel?.close();
    this.options.dataState?.(false);
  }

  setOutgoing(streams: ReadonlyMap<string, OutgoingMedia>, resourcesReleased = false): boolean {
    if (this.closed) return false;
    if (resourcesReleased || [...this.sending].some(([id, output]) => !output.failed && !streams.has(id)) || [...streams].some(([id, { stream }]) => {
      const output = this.sending.get(id);
      if (output?.failed) return false;
      const previous = output?.rejectedTracks ?? output?.stream.getTracks();
      const tracks = stream?.getTracks() ?? [];
      return !previous || previous.length !== tracks.length || tracks.some(track => !previous.includes(track));
    })) this.retryOffer();
    let released = false;
    for (const [id, previous] of this.sending) {
      if (streams.has(id)) continue;
      released ||= previous.senders.length > 0;
      for (const sender of previous.senders) this.removeSender(sender);
      for (const track of previous.stream.getTracks()) previous.stream.removeTrack(track);
      this.sending.delete(id);
    }
    for (const [id, { kind, stream, profile, audioBitrate, codec, fixedVideoCodec, voiceBitrate, paused = false, better }] of streams) {
      let output = this.sending.get(id);
      if (!output) {
        output = { kind, stream: new MediaStream(), senders: [], failed: false, paused };
        this.sending.set(id, output);
      }
      output.codec = codec;
      output.fixedVideoCodec = fixedVideoCodec;
      output.better = better;
      // A judgement lasts while the viewer goes on with the flow, as Native keeps it: what it takes up again is judged anew.
      if (!better) for (const sender of output.senders) sender.tried = undefined;
      if (output.failed) continue;
      if (profile && (!output.profile || !videoQualitySettingsEqual(output.profile, profile))) {
        output.profile = profile;
        const owner = output;
        for (const sender of owner.senders) if (sender.source.kind === "video") {
          sender.limitation = undefined;
          finishStartup(sender);
          this.enqueue(() => this.applyVideoProfile(id, owner, sender, profile));
        }
      }
      if (output.paused !== paused) {
        output.paused = paused;
        const owner = output;
        for (const sender of owner.senders) {
          // A limited window covers only time the copy was sent.
          sender.limitation = undefined;
          if (sender.sender.track && sender.sender.track !== sender.source) sender.sender.track.enabled = !paused;
          this.observeStartup(id, owner, sender);
          sender.encoded?.setPaused(paused);
          sender.pooled?.setPaused(paused);
          this.enqueue(() => this.applyPaused(id, owner, sender));
        }
      }
      const bitrate = kind === "voice" ? voiceBitrate ?? DEFAULT_ROOM_VOICE_BITRATE : screenAudioBitrate(audioBitrate);
      if (output.audioBitrate !== bitrate) {
        output.audioBitrate = bitrate;
        const owner = output;
        for (const sender of owner.senders) if (sender.source.kind === "audio") {
          this.enqueue(() => this.applyAudioBitrate(id, owner, sender));
        }
      }
      const tracks = stream?.getTracks() ?? [];
      if (output.replacement || output.senders.some(sender => tracks.some(track =>
        track.kind === sender.source.kind && track !== sender.source))) {
        if (output.replacement?.length === tracks.length && tracks.every(track => output.replacement!.includes(track))) continue;
        const owner = output;
        owner.replacement = tracks;
        this.enqueue(async () => {
          if (this.sending.get(id) !== owner || owner.replacement !== tracks || owner.failed) return;
          try {
            const retained: SenderBinding[] = [];
            for (const track of tracks) {
              const sender = owner.senders.find(sender => sender.source.kind === track.kind && !retained.includes(sender));
              if (sender) {
                if (sender.source !== track) await this.replaceSource(id, owner, sender, track);
                if (this.closed || this.sending.get(id) !== owner) return;
                retained.push(sender);
              } else {
                owner.stream.addTrack(track);
                const added = this.addSender(id, owner, track, codec);
                retained.push(added);
                owner.senders.push(added);
                if (track.kind === "audio") {
                  await this.applyAudioBitrate(id, owner, added);
                }
                if (owner.paused) await this.applyPaused(id, owner, added);
              }
            }
            for (const sender of owner.senders) if (!retained.includes(sender)) this.removeSender(sender);
            owner.senders = retained;
            for (const previous of owner.stream.getTracks()) if (!tracks.includes(previous)) owner.stream.removeTrack(previous);
            for (const track of tracks) if (!owner.stream.getTracks().includes(track)) owner.stream.addTrack(track);
          } catch (error) {
            if (!this.closed && this.sending.get(id) === owner && owner.replacement === tracks) {
              this.failOutput(id, owner);
              debugError("webrtc", "sender-replace-failed", error, { ...this.options.identity, flowId: id });
            }
          } finally { if (owner.replacement === tracks) owner.replacement = undefined; }
          this.reviewPicture();
        });
        continue;
      }
      if (output.rejectedTracks?.length === tracks.length && tracks.every(track => output.rejectedTracks!.includes(track))) continue;
      output.rejectedTracks = undefined;
      const previousCount = output.senders.length;
      let attached = true;
      for (const track of tracks) {
        if (!output.senders.some(sender => sender.source === track)) {
          try {
            output.stream.addTrack(track);
            const sender = this.addSender(id, output, track, codec);
            output.senders.push(sender);
            if (track.kind === "audio") {
              const owner = output;
              this.enqueue(() => this.applyAudioBitrate(id, owner, sender));
            }
            if (output.paused) {
              const owner = output;
              this.enqueue(() => this.applyPaused(id, owner, sender));
            }
          } catch (error) {
            attached = false;
            debugError("webrtc", "sender-attach-failed", error, { ...this.options.identity, flowId: id, kind: track.kind });
            this.rejectSenders(id, output, output.senders.slice(previousCount), tracks);
            break;
          }
        }
      }
      if (attached) output.senders = output.senders.filter(sender => {
        if (tracks.includes(sender.source)) return true;
        output.stream.removeTrack(sender.source);
        this.removeSender(sender);
        released = true;
        return false;
      });
    }
    this.reviewPicture();
    return released;
  }

  private ownsSender(id: string, owner: OutgoingBinding, binding: SenderBinding): boolean {
    return !this.closed && this.sending.get(id) === owner && !owner.failed && owner.senders.includes(binding);
  }

  /**
   * The connection refused these senders. Their flow goes on with the rest while its main kind is still live, and fails otherwise.
   * A better picture has no life without its floor, and refused beside a floor that works it only ends its trial.
   */
  private rejectSenders(id: string, output: OutgoingBinding, rejected: SenderBinding[], attempted = output.stream.getTracks()): void {
    const trial = this.trial;
    if (trial && rejected.includes(trial.floor) && !rejected.includes(trial.candidate)) rejected = [...rejected, trial.candidate];
    else if (trial && rejected.includes(trial.candidate) && !rejected.includes(trial.floor)) {
      this.endTrial(trial, true);
      rejected = rejected.filter(binding => binding !== trial.candidate);
      if (!rejected.length) return;
    }
    // A supply is refused as a candidate is: with its floor, or alone beside a floor that works.
    if (rejected.some(binding => binding.source.kind === "video" && !binding.supply)) {
      rejected = [...rejected, ...output.senders.filter(binding => binding.supply && !rejected.includes(binding))];
    } else if (rejected.some(binding => binding.supply)) {
      for (const binding of rejected) if (binding.supply) this.endSupply(output, binding, true);
      rejected = rejected.filter(binding => !binding.supply);
      if (!rejected.length) return;
    }
    output.rejectedTracks = [...attempted];
    const kept = output.senders.filter(binding => !rejected.includes(binding));
    const main = output.kind === "screen" ? "video" : "audio";
    if (!kept.some(binding => binding.source.kind === main && binding.sender.track?.readyState === "live")) {
      this.failOutput(id, output);
      return;
    }
    for (const binding of rejected) this.removeSender(binding);
    output.senders = kept;
    for (const track of output.stream.getTracks()) if (!kept.some(binding => binding.source === track)) output.stream.removeTrack(track);
  }

  private failOutput(id: string, owner: OutgoingBinding): void {
    if (this.closed || this.sending.get(id) !== owner || owner.failed) return;
    owner.failed = true;
    for (const binding of owner.senders) this.removeSender(binding);
    owner.senders = [];
    for (const track of owner.stream.getTracks()) owner.stream.removeTrack(track);
    this.options.outgoingFailed?.(id);
  }

  /** A sender that cannot go on fails its flow. A better picture on trial or supplied only ends: the floor works. */
  private failSender(id: string, owner: OutgoingBinding, binding: SenderBinding): void {
    if (this.trial?.candidate === binding) this.endTrial(this.trial, true);
    else if (binding.supply) this.endSupply(owner, binding, true);
    else this.failOutput(id, owner);
  }

  private cloneVideo(id: string, owner: OutgoingBinding, source: MediaStreamTrack): MediaStreamTrack {
    const hint = screenContentHint(owner.profile?.degradationPreference, owner.profile?.displaySource);
    const track = cloneSenderVideoTrack(source, hint, ended => {
      const binding = owner.senders.find(binding => binding.sender.track === ended);
      if (binding) this.failSender(id, owner, binding);
    });
    track.enabled = !owner.paused;
    return track;
  }

  private commitSenderTrack(sender: RTCRtpSender): void {
    if (this.stableSenders?.has(sender)) this.stableSenders.set(sender, sender.track);
    if (this.pendingOffer?.senders.has(sender)) this.pendingOffer.senders.set(sender, sender.track);
  }

  private async encodedVideoFrames(binding: SenderBinding, signal = binding.lifetime.signal): Promise<Map<string, number>> {
    const frames = new Map<string, number>();
    try {
      const report = await waitForConnectionOperation(signal, () => binding.sender.getStats());
      report.forEach((row, id) => {
        if (row.type === "outbound-rtp" && row.kind === "video" && Number.isFinite(row.framesEncoded))
          frames.set(id, row.framesEncoded);
      });
    } catch { /* Statistics can be unavailable during negotiation. */ }
    return frames;
  }

  private async replaceSource(id: string, owner: OutgoingBinding, binding: SenderBinding, source: MediaStreamTrack): Promise<void> {
    const previous = binding.sender.track;
    const isolated = !!binding.encoded || previous !== binding.source;
    const profile = source.kind === "video" && owner.profile ? this.held(binding, owner.profile) : undefined;
    const armStartup = !!profile && needsStartupVideoProfile(profile);
    const baseline = armStartup && previous ? await this.encodedVideoFrames(binding) : undefined;
    if (!this.ownsSender(id, owner, binding)) return;
    const next = isolated ? this.cloneVideo(id, owner, source) : source;
    let retained = false;
    try {
      await waitForConnectionOperation(binding.lifetime.signal, () => binding.sender.replaceTrack(next));
      if (!this.ownsSender(id, owner, binding)) return;
      const pooled = binding.pooled;
      binding.pooled = undefined;
      finishStartup(binding);
      binding.source = source;
      binding.attemptedSize = undefined;
      binding.capture = isolated && source.kind === "video" && owner.profile ? { track: next, profile: owner.profile } : undefined;
      binding.limitation = undefined;
      retained = true;
      pooled?.dispose();
      if (isolated && next.readyState === "ended") throw new Error("Replacement video track ended");
      const attached = this.attachPool(id, owner, binding);
      if (armStartup && attached?.carrierScale() === undefined) {
        binding.startup = { baseline };
        this.observeStartup(id, owner, binding);
      }
      if (source.kind === "video" && owner.profile) await this.applyVideoProfile(id, owner, binding, owner.profile);
      if (!this.ownsSender(id, owner, binding)) return;
      this.commitSenderTrack(binding.sender);
    } finally {
      if (isolated) {
        if (!retained) stopSenderVideoTrack(next);
        if ((retained || !this.ownsSender(id, owner, binding)) && previous !== next && previous !== binding.encoded?.track) stopSenderVideoTrack(previous);
      }
    }
  }

  private async applyAudioBitrate(id: string, owner: OutgoingBinding, binding: SenderBinding): Promise<void> {
    if (!this.ownsSender(id, owner, binding)) return;
    const sender = binding.sender;
    const parameters = sender.getParameters();
    if (!parameters.encodings.length) return;
    try { await waitForConnectionOperation(binding.lifetime.signal, () => configureAudioSender(sender, owner.audioBitrate!)); }
    catch (error) { if (this.ownsSender(id, owner, binding)) debugError("webrtc", "audio-bitrate-failed", error, { ...this.options.identity, flowId: id }); }
  }

  private addSender(id: string, owner: OutgoingBinding, source: MediaStreamTrack, codec?: BrowserVideoCodecPreference, allowPool = true): SenderBinding {
    const video = owner.kind === "screen" && source.kind === "video";
    const profile = owner.profile;
    const layered = !!this.options.canReceiveVideoLayers;
    const pooled = video && allowPool && !layered && profile && this.options.videoPool && supportsBrowserEncoding();
    const encodings = video && profile ? screenShareEncodings(profile, source.getSettings(), layered, owner.fixedVideoCodec)
      : layered ? [{ rid: "q", scaleResolutionDownBy: 2 }, { rid: "h", scaleResolutionDownBy: 1 }] : [{}];
    if (!layered) delete encodings[0].rid;
    const switchable = video && codec && !owner.fixedVideoCodec
      ? switchableCodecPreferences(codec.primary) : undefined;
    if (switchable) for (const encoding of encodings) Object.assign(encoding, { codec: switchable[0] });
    const track = video ? this.cloneVideo(id, owner, source) : source;
    let binding: SenderBinding | undefined;
    try {
      const transceiver = this.pc.addTransceiver(track, { direction: "sendonly", streams: [owner.stream],
        ...(video ? { sendEncodings: encodings } : {}) });
      const sender = transceiver.sender;
      const actual = (switchable || pooled) ? sender.getParameters().encodings as Array<RTCRtpEncodingParameters & { codec?: RTCRtpCodec }> : undefined;
      const codecSelection = !!(actual && codec && actual.length === encodings.length && actual.every(e => e.codec && matchesVideoCodec(e.codec, codec.primary)));
      binding = { sender, transceiver, source, codecSelection,
        initialCodec: codecSelection ? codec : undefined, lifetime: new AbortController(),
        ...(video && profile ? { capture: { track, profile } } : {}) };
      if (switchable && codecSelection) transceiver.setCodecPreferences(switchable);
      else if (video && codec && !applyVideoCodecPreference(transceiver, codec)) throw new Error("video_codec_unsupported");
      const selectedCodec = actual?.[0]?.codec;
      // Without per-encoding codec readback, the pool checks the negotiated codec from its stats.
      if (pooled && (!selectedCodec || supportsPoolCodec(selectedCodec))) {
        // Attach synchronously while the encoded stream is still claimable.
        const active = binding;
        try {
          binding.encoded = new BrowserEncodingOutput(sender, () => {
            if (this.ownsSender(id, owner, active)) this.failOutput(id, owner);
          }, { flowId: id });
        } catch (error) {
          this.removeSender(binding);
          binding = undefined;
          debugError("webrtc", "encoding-pool-attach-failed", error, { ...this.options.identity, flowId: id });
          return this.addSender(id, owner, source, codec, false);
        }
        binding.encoded.setPaused(owner.paused);
        this.attachPool(id, owner, binding);
      }
      if (video && profile) {
        const added = binding;
        if (added.pooled?.carrierScale() === undefined && needsStartupVideoProfile(profile)) added.startup = {};
        this.enqueue(() => this.applyVideoProfile(id, owner, added, profile));
      }
      return binding;
    } catch (error) {
      if (binding) this.removeSender(binding);
      else if (video) stopSenderVideoTrack(track);
      throw error;
    }
  }

  /** The better family this sender sends, where the format chosen for it is a better picture's. */
  private betterCodec(binding: SenderBinding): BetterVideoCodec | undefined {
    const encodings = binding.sender.getParameters().encodings as Array<RTCRtpEncodingParameters & { codec?: RTCRtpCodec }>;
    return BETTER_VIDEO_CODECS.find(family => encodings.length > 0
      && encodings.every(encoding => encoding.codec && matchesVideoCodec(encoding.codec, family)));
  }

  /**
   * Ends a trial its flow no longer allows, then offers one where a viewer has proved a floor not yet judged. One trial a pair.
   * A receiver that takes layers is Native: it forwards what it receives and proves nothing itself, so it is declared supplies.
   */
  private reviewPicture(): void {
    if (this.closed) return;
    if (this.options.canReceiveVideoLayers) { this.reviewSupplies(); return; }
    if (this.trial && !(this.pc.connectionState === "connected" && this.trial.owner.better === "offer"
      && !this.trial.owner.editing && this.trial.owner.codec?.better.includes(this.trial.family))) this.endTrial(this.trial, false);
    if (!this.dueFloor()) return;
    // Offered from the queue, where no offer of this side is being made: the next one carries the candidate whole.
    this.enqueue(async () => {
      const initial = this.dueFloor();
      if (!initial) return;
      const [flowId, owner, floor, family, codecs] = initial;
      const source = floor.source, profile = owner.profile!, mode = owner.codec!;
      const stillDue = () => {
        if (this.closed || this.pendingOffer || this.pc.signalingState !== "stable") return false;
        const due = this.dueFloor();
        if (!due) return false;
        if (due[1] === owner && due[2] === floor && due[3] === family && floor.source === source
          && owner.profile === profile && owner.codec?.primary === mode.primary) return true;
        this.reviewPicture();
        return false;
      };
      const granted = await this.granted(floor, profile);
      if (!stillDue()) return;
      this.offerPicture(flowId, owner, floor, family, codecs, granted);
    });
  }

  /**
   * What the SDK grants this floor now, no more than the flow's ceiling. A report that names no grant, or a grant of
   * nothing, measures no pair: the flow's ceiling stands in, and the trial is held to the flow's own low layer.
   */
  private async granted(floor: SenderBinding, profile: VideoSenderProfile): Promise<number> {
    const report = await waitForConnectionOperation(floor.lifetime.signal, () => floor.sender.getStats()).catch(() => undefined);
    return (report && nativeVideoBudget(videoOutbound(report), profile.maxBitrate)) || profile.maxBitrate;
  }

  /**
   * The settings a sender is held to, on its connection and in the pool that may encode for it: the flow's, or the
   * trial's for a candidate that is not the flow's picture yet.
   */
  private held(binding: SenderBinding, profile: VideoSenderProfile): VideoSenderProfile {
    return this.trial?.candidate === binding ? trialProfile(profile, this.trial.granted) : profile;
  }

  /** The first flow that may be offered a better picture now, with the family and the formats its candidate would carry. */
  private dueFloor(): [string, OutgoingBinding, SenderBinding, BetterVideoCodec, RTCRtpCodec[]] | undefined {
    if (this.trial || this.pc.connectionState !== "connected") return;
    for (const [id, owner] of this.sending) {
      const floor = owner.senders.find(binding => binding.source.kind === "video");
      // A floor already sending a better picture has moved: its viewer proved that picture.
      if (owner.better !== "offer" || owner.editing || owner.failed || owner.replacement || !owner.profile || !owner.codec || !floor || !floor.codecSelection
        || floor.source.readyState !== "live" || !this.stableSenders?.has(floor.sender) || this.betterCodec(floor)) continue;
      for (const family of this.untried(owner.codec, owner.profile, floor)) {
        const codecs = betterCodecPreferences(owner.codec.primary, family);
        if (codecs) return [id, owner, floor, family, codecs];
      }
    }
  }

  /** The better families a choice tries that this floor's source and these settings are not judged for, in the order they are tried. */
  private untried(codec: BrowserVideoCodecPreference, profile: VideoSenderProfile, floor: SenderBinding): BetterVideoCodec[] {
    const judged = floor.tried?.source === floor.source && videoQualitySettingsEqual(floor.tried.profile, profile) ? floor.tried.families : [];
    return codec.better.filter(family => !judged.includes(family));
  }

  /** Judges a family for a source and settings, beside those already judged for the same. */
  private judge(floor: SenderBinding, source: MediaStreamTrack, profile: VideoSenderProfile, family: BetterVideoCodec): void {
    const judged = floor.tried?.source === source && videoQualitySettingsEqual(floor.tried.profile, profile) ? floor.tried.families : [];
    floor.tried = { source, profile, families: [...judged.filter(other => other !== family), family] };
  }

  /**
   * A sender of a better family beside a floor, on a stream of its own. It carries no track, so sends nothing, until
   * its receiver takes it. Its section is sendonly from the start: a Browser's section names its stream only while it
   * offers to send (RFC 8829, 5.2.1), and a receiver that has not asked for it declines it in its answer.
   */
  private betterSender(profile: VideoSenderProfile, floor: SenderBinding, family: BetterVideoCodec, codecs: RTCRtpCodec[]): SenderBinding {
    const encodings = screenShareEncodings(profile, floor.source.getSettings(), false);
    delete encodings[0].rid;
    Object.assign(encodings[0], { codec: codecs[0] });
    const stream = new MediaStream();
    const transceiver = this.pc.addTransceiver("video", { direction: "sendonly", streams: [stream], sendEncodings: encodings });
    try {
      transceiver.setCodecPreferences(codecs);
      const actual = transceiver.sender.getParameters().encodings as Array<RTCRtpEncodingParameters & { codec?: RTCRtpCodec }>;
      if (actual.length !== 1 || !actual[0].codec || !matchesVideoCodec(actual[0].codec, family)) throw new Error("video_codec_unsupported");
    } catch (error) {
      this.stopTransceiver(transceiver);
      throw error;
    }
    return { sender: transceiver.sender, transceiver, source: floor.source, codecSelection: true, lifetime: new AbortController(), stream };
  }

  private offerPicture(id: string, owner: OutgoingBinding, floor: SenderBinding, family: BetterVideoCodec, codecs: RTCRtpCodec[], granted: number): void {
    let made: SenderBinding | undefined;
    try {
      const candidate = made = this.betterSender(trialProfile(owner.profile!, granted), floor, family, codecs);
      if (this.options.videoPool && supportsBrowserEncoding() && supportsPoolCodec(codecs[0])) candidate.encoded = new BrowserEncodingOutput(candidate.sender, () => {
        if (this.ownsSender(id, owner, candidate)) this.failSender(id, owner, candidate);
      }, { flowId: id });
      owner.senders.push(candidate);
      this.trial = { flowId: id, owner, floor, candidate, family, granted, accepted: false, started: false,
        deadline: setTimeout(() => { if (this.trial?.candidate === candidate) this.endTrial(this.trial, true); }, SCREEN_PREPARE_MS) };
      // After a local offer that failed the connection's own request for one is not heard: the candidate asks.
      this.retryOffer();
    } catch (error) {
      if (made) this.stopTransceiver(made.transceiver);
      this.judge(floor, floor.source, owner.profile!, family);
      debugError("webrtc", "picture-offer-failed", error, { ...this.options.identity, flowId: id, family });
      // No offer of this side follows a candidate that was never made: the next family is looked for here.
      this.reviewPicture();
    }
  }

  /** The answer to the offer that carried the trial: the viewer took it, or the trial is over. */
  private pictureAnswered(payload: ChannelSignal): void {
    const trial = this.trial;
    if (!trial?.offered || trial.offered.exchangeId !== payload.exchangeId) return;
    const { flowId: id, owner, candidate } = trial, receipt = payload.picture;
    if (receipt?.state !== "accepted" || !samePictureAttempt(trial.offered, receipt) || !this.stableSenders?.has(candidate.sender)
      || !candidate.sender.getParameters().codecs.some(codec => matchesVideoCodec(codec, trial.family))) { this.endTrial(trial, true); return; }
    trial.accepted = true;
    if (trial.started) return;
    trial.started = true;
    this.enqueue(async () => {
      if (this.trial !== trial) return;
      // The candidate takes its picture as any sender takes a new source; a copy it did not take is released there.
      try { await this.replaceSource(id, owner, candidate, candidate.source); }
      catch (error) {
        debugError("webrtc", "picture-start-failed", error, { ...this.options.identity, flowId: id });
        this.endTrial(trial, true);
      }
    });
  }

  /** The viewer's word on the picture it accepted: shown, so it becomes the flow's video and the floor retires, or failed. */
  private pictureReceipt(receipt: PictureSignal): void {
    const trial = this.trial;
    if (!trial?.offered || !samePictureAttempt(trial.offered, receipt) || (receipt.state !== "presented" && receipt.state !== "failed")) return;
    if (receipt.state === "failed" || !trial.accepted) { this.endTrial(trial, true); return; }
    clearTimeout(trial.deadline);
    this.trial = undefined;
    // Sound stays on the flow's first stream, and the flow now names both. What its viewer judged stays with the flow's picture.
    trial.candidate.tried = trial.floor.tried;
    trial.owner.senders = trial.owner.senders.filter(binding => binding !== trial.floor);
    this.removeSender(trial.floor);
    // The picture it now is takes the flow's whole ceiling.
    this.enqueue(async () => { if (trial.owner.profile) await this.applyVideoProfile(trial.flowId, trial.owner, trial.candidate, trial.owner.profile); });
    this.offer();
  }

  /** Withdraws the candidate. A trial the viewer judged or that ran out its wait is spent: its family is not offered again, and the next one is. */
  private endTrial(trial: PictureTrial, spent: boolean): void {
    if (this.trial !== trial) return;
    if (spent) this.judge(trial.floor, trial.floor.source, trial.owner.profile!, trial.family);
    trial.owner.senders = trial.owner.senders.filter(binding => binding !== trial.candidate);
    this.removeOptionalSender(trial.candidate);
  }

  /**
   * Declares beside each floor the better pictures its carrier may ask for: one sender a family the flow's choice
   * tries, this Browser can send and this source and settings are not judged for. The carrier asks and stops asking
   * by the direction of that section, and proves the picture with its own page. This side learns only whether it is
   * asked, and a supply lives while its flow, source and choice do.
   */
  private reviewSupplies(): void {
    let changed = false;
    for (const [id, owner] of this.sending) {
      const floor = owner.senders.find(binding => binding.source.kind === "video" && !binding.supply), profile = owner.profile;
      const families = floor && profile && owner.codec && owner.better && !owner.failed && !owner.replacement
        ? this.untried(owner.codec, profile, floor) : [];
      for (const binding of owner.senders) if (binding.supply && !families.includes(binding.supply)) {
        this.endSupply(owner, binding);
        changed = true;
      }
      if (!floor || !profile) continue;
      for (const family of families) {
        const codecs = owner.senders.some(binding => binding.supply === family) ? undefined : supplyCodecPreferences(family);
        if (!codecs) continue;
        try {
          const supply = this.betterSender(profile, floor, family, codecs);
          supply.supply = family;
          owner.senders.push(supply);
          changed = true;
        } catch (error) {
          this.judge(floor, floor.source, profile, family);
          debugError("webrtc", "supply-declare-failed", error, { ...this.options.identity, flowId: id, family });
        }
      }
    }
    // After a local offer that failed the connection's own request for one is not heard: what changed here asks.
    if (changed) this.retryOffer();
  }

  /** A supply its receiver asks for takes its picture as any sender takes a new source. */
  private async startSupply(id: string, owner: OutgoingBinding, supply: SenderBinding): Promise<void> {
    if (!this.ownsSender(id, owner, supply) || supply.sender.track || !sectionSends(supply.transceiver)) return;
    try { await this.replaceSource(id, owner, supply, supply.source); }
    catch (error) {
      debugError("webrtc", "supply-start-failed", error, { ...this.options.identity, flowId: id, family: supply.supply });
      this.endSupply(owner, supply, true);
    }
  }

  /** Withdraws a supply's declaration. One this side could not start or hold is judged, and its family is not declared again. */
  private endSupply(owner: OutgoingBinding, supply: SenderBinding, spent = false): void {
    if (!owner.senders.includes(supply)) return;
    const floor = owner.senders.find(binding => binding.source.kind === "video" && !binding.supply);
    if (spent && floor && owner.profile) this.judge(floor, floor.source, owner.profile, supply.supply!);
    owner.senders = owner.senders.filter(binding => binding !== supply);
    this.removeOptionalSender(supply);
  }

  /** Pool handoffs use the same queue as SDP, without turning a failed handoff into a pair failure. */
  private senderOperation<T>(operation: () => Promise<T>): Promise<T> {
    const work = this.operations.then(operation);
    this.operations = work.then(() => {}, () => {});
    return work;
  }

  private attachPool(id: string, owner: OutgoingBinding, binding: SenderBinding): BrowserPooledSender | null | undefined {
    const encoded = binding.encoded, pool = this.options.videoPool;
    if (!encoded || !pool || !owner.profile) return;
    const source = binding.source, sender = binding.sender;
    let member: BrowserPooledSender | null = null;
    const owns = () => this.ownsSender(id, owner, binding) && binding.source === source && binding.pooled === member;
    const requestKey = () => this.senderOperation(async () => {
      if (!owns()) return;
      const request = sender.setParameters as (parameters: RTCRtpSendParameters,
        options: { encodingOptions: Array<{ keyFrame: boolean }> }) => Promise<void>;
      await waitForConnectionOperation(binding.lifetime.signal,
        () => request.call(sender, sender.getParameters(), { encodingOptions: [{ keyFrame: true }] }));
    });
    member = pool.create(source, sender, this.pc, this.held(binding, owner.profile), encoded,
      () => this.senderOperation(async () => {
        if (!owns()) return false;
        const previous = sender.track!;
        const previousScale = previous === encoded.track
          ? Math.max(1, (previous.getSettings?.().width ?? BROWSER_CARRIER_SIZE) / BROWSER_CARRIER_SIZE)
          : undefined;
        const useCarrier = member?.carrierScale() !== undefined;
        const next = useCarrier ? encoded.track
          : previous === encoded.track ? this.cloneVideo(id, owner, source) : previous;
        const switchingToCarrier = next === encoded.track && previous !== encoded.track;
        let parametersApplied = false;
        try {
          next.enabled = !owner.paused;
          if (next !== encoded.track && !owner.fixedVideoCodec) await waitForConnectionOperation(binding.lifetime.signal, () => applyVideoCaptureProfile(next, owner.profile!));
          if (!owns()) return false;
          if (switchingToCarrier) encoded.beginCarrierSwitch();
          if (next !== previous) await waitForConnectionOperation(binding.lifetime.signal, () => sender.replaceTrack(next));
          const nextScale = member?.carrierScale();
          const nextStartup = nextScale === undefined && !!binding.startup;
          const applied = await waitForConnectionOperation(binding.lifetime.signal,
            () => configureVideoSender(sender, this.held(binding, owner.profile!), nextScale, nextStartup));
          parametersApplied = true;
          if (applied.mismatches.length) throw new Error("capture_quality_unsupported");
          if (!owns()) return false;
          if (next.readyState === "ended") throw new Error("Replacement video track ended");
          if (next === encoded.track) finishStartup(binding);
          binding.capture = next !== encoded.track && next !== binding.source ? { track: next, profile: owner.profile! } : undefined;
          this.commitSenderTrack(sender);
          if (previous !== next && previous !== encoded.track) stopSenderVideoTrack(previous);
          owner.metrics = undefined;
          return true;
        } catch (error) {
          if (switchingToCarrier) encoded.cancelCarrierSwitch();
          if (owns() && (sender.track !== previous || parametersApplied)) {
            try {
              binding.capture = undefined;
              if (sender.track !== previous) await waitForConnectionOperation(binding.lifetime.signal, () => sender.replaceTrack(previous));
              if (owns() && parametersApplied) {
                const startup = previousScale === undefined && !!binding.startup;
                const restored = await waitForConnectionOperation(binding.lifetime.signal,
                  () => configureVideoSender(sender, this.held(binding, owner.profile!), previousScale, startup));
                if (restored.mismatches.length) throw new Error("capture_quality_unsupported");
              }
            } catch { if (owns()) this.failSender(id, owner, binding); }
          }
          if (owns()) debugError("webrtc", "pooled-carrier-failed", error, { ...this.options.identity, flowId: id });
          return false;
        } finally {
          if (next !== encoded.track && next !== previous && (!owns() || sender.track !== next)) stopSenderVideoTrack(next);
          if (!owns() && previous !== encoded.track) stopSenderVideoTrack(previous);
        }
      }), requestKey, () => { if (owns()) this.failSender(id, owner, binding); });
    binding.pooled = member;
    if (!member) encoded.passthrough(requestKey);
    member?.setPaused(owner.paused);
    return member;
  }

  private async applyPaused(id: string, owner: OutgoingBinding, binding: SenderBinding): Promise<void> {
    if (!this.ownsSender(id, owner, binding)) return;
    const sender = binding.sender;
    const paused = owner.paused;
    binding.encoded?.setPaused(paused);
    binding.pooled?.setPaused(paused);
    if (sender.track && sender.track !== binding.source) sender.track.enabled = !paused;
    try {
      const parameters = sender.getParameters();
      if (!parameters.encodings.length) return;
      let active = this.pausedEncodings.get(sender);
      if (paused && !active) {
        active = parameters.encodings.map(encoding => encoding.active ?? true);
        this.pausedEncodings.set(sender, active);
      }
      if (!active) return;
      parameters.encodings.forEach((encoding, index) => { encoding.active = !paused && (active![index] ?? true); });
      await waitForConnectionOperation(binding.lifetime.signal, () => sender.setParameters(parameters));
      if (!paused) this.pausedEncodings.delete(sender);
    } catch (error) { if (this.ownsSender(id, owner, binding)) debugError("webrtc", "sender-pause-failed", error, { ...this.options.identity, flowId: id }); }
  }

  private async applySenderCaptureProfile(owner: OutgoingBinding, binding: SenderBinding, profile: VideoSenderProfile): Promise<void> {
    const track = binding.sender.track;
    if (owner.fixedVideoCodec || !track || track === binding.source || track === binding.encoded?.track) return;
    if (binding.capture?.track === track && sameCaptureCeiling(binding.capture.profile, profile)) return;
    try {
      await waitForConnectionOperation(binding.lifetime.signal, () => applyVideoCaptureProfile(track, profile));
      if (binding.sender.track === track) binding.capture = { track, profile };
    } catch (error) {
      binding.capture = undefined;
      throw error;
    }
  }

  private async applyVideoProfile(id: string, owner: OutgoingBinding, binding: SenderBinding, profile: VideoSenderProfile): Promise<void> {
    const current = () => this.ownsSender(id, owner, binding);
    if (!current()) return;
    const sender = binding.sender;
    const layers = sender.getParameters().encodings.length;
    if (!layers) return;
    try {
      // Automatic projection owns no applied-setting acknowledgement. Pool
      // completion may need a carrier handoff on this same sender queue.
      void binding.pooled?.updateProfile(this.held(binding, profile)).catch(error => {
        if (current()) debugError("webrtc", "video-quality-failed", error, { ...this.options.identity, flowId: id });
      });
      await this.applySenderCaptureProfile(owner, binding, profile);
      if (!current()) return;
      if (!owner.fixedVideoCodec && sender.track && sender.track !== binding.encoded?.track) {
        binding.attemptedSize = senderSize(binding, profile, layers);
      }
      const applied = await waitForConnectionOperation(binding.lifetime.signal,
        () => configureVideoSender(sender, this.held(binding, profile), binding.pooled?.carrierScale(), !!binding.startup,
          owner.fixedVideoCodec ? null : binding.source));
      if (current() && applied.mismatches.length) {
        debugEvent("webrtc", "video-quality-mismatch", { ...this.options.identity, flowId: id, parameters: applied.mismatches });
      }
    } catch (error) {
      if (current()) debugError("webrtc", "video-quality-failed", error, { ...this.options.identity, flowId: id });
    }
  }

  private observeStartup(id: string, owner: OutgoingBinding, binding: SenderBinding): void {
    const pending = binding.startup;
    if (!pending) return;
    if (owner.paused) {
      pending.observer?.abort();
      pending.observer = undefined;
      return;
    }
    if (pending.observer || !this.stableSenders?.has(binding.sender)) return;
    const { baseline } = pending;
    const startup = pending.observer = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    startup.signal.addEventListener("abort", () => {
      clearTimeout(timer);
      binding.source.removeEventListener("ended", ended);
      track?.removeEventListener("ended", ended);
    }, { once: true });
    const track = binding.sender.track;
    const ended = () => finishStartup(binding);
    binding.source.addEventListener("ended", ended, { once: true });
    track?.addEventListener("ended", ended, { once: true });
    if (binding.source.readyState === "ended" || track?.readyState === "ended") return ended();
    const sample = async () => {
      if (startup.signal.aborted) return;
      const frames = await this.encodedVideoFrames(binding, startup.signal);
      if (startup.signal.aborted) return;
      let encoded = 0;
      for (const [stream, count] of frames) {
        // A new sender starts at zero. replaceTrack can retain each RTP stream's
        // counter, so an unknown one needs a first sample before counting progress.
        const before = baseline ? baseline.get(stream) : 0;
        if (before === undefined) {
          baseline?.set(stream, count);
          continue;
        }
        if (count < before) baseline?.set(stream, 0);
        encoded = Math.max(encoded, count < before ? count : count - before);
      }
      if (encoded < STARTUP_VIDEO_ENCODED_FRAMES) {
        timer = setTimeout(sample, STARTUP_FRAME_SAMPLE_MS);
        return;
      }
      void this.senderOperation(async () => {
        if (startup.signal.aborted || !this.ownsSender(id, owner, binding)) return;
        finishStartup(binding);
        if (owner.profile) await this.applyVideoProfile(id, owner, binding, owner.profile);
      });
    };
    const connected = () => {
      if (this.pc.connectionState !== "connected") return;
      this.pc.removeEventListener("connectionstatechange", connected);
      timer = setTimeout(sample, STARTUP_FRAME_SAMPLE_MS);
    };
    this.pc.addEventListener("connectionstatechange", connected, { signal: startup.signal });
    connected();
  }

  /**
   * An explicit source edit shares the negotiation queue, but cannot fail the pair. A better picture on trial is
   * withdrawn unjudged before it, and the review after it offers one at the settings the edit leaves.
   */
  async configureVideo(id: string, settings: VideoSenderProfile): Promise<void> {
    const owner = this.sending.get(id);
    if (!owner) return;
    const profile = { ...settings, displaySource: owner.profile?.displaySource };
    owner.editing = (owner.editing ?? 0) + 1;
    this.reviewPicture();
    try {
      const bindings = await this.senderOperation(async () => {
        if (this.closed || this.sending.get(id) !== owner || owner.failed) return [];
        return owner.senders.filter(binding => binding.source.kind === "video" && binding.sender.getParameters().encodings.length);
      });
      // A producer replacement commits through configureCarrier on the sender
      // queue. Await its acceptance outside that queue, then apply transport caps.
      await Promise.all(bindings.map(binding => binding.pooled?.updateProfile(profile)));
      await this.senderOperation(async () => {
        if (this.closed || this.sending.get(id) !== owner || owner.failed) return;
        for (const binding of bindings) if (this.ownsSender(id, owner, binding)) {
          binding.limitation = undefined;
          binding.attemptedSize = undefined;
          finishStartup(binding);
          await this.applySenderCaptureProfile(owner, binding, profile);
          if (!this.ownsSender(id, owner, binding)) continue;
          const applied = await waitForConnectionOperation(binding.lifetime.signal,
            () => configureVideoSender(binding.sender, profile, binding.pooled?.carrierScale(), false, binding.source));
          if (applied.mismatches.length) throw new Error("capture_quality_unsupported");
        }
        if (this.sending.get(id) === owner) owner.profile = profile;
      });
    } finally {
      owner.editing--;
      this.reviewPicture();
    }
  }

  configureVideoCodec(id: string, family: BrowserVideoCodec, better: readonly BetterVideoCodec[] = []): Promise<SenderCodecOutcome[]> {
    const owner = this.sending.get(id);
    if (!owner) return Promise.resolve([]);
    // A candidate on trial and a supply are not the flow's picture, and a choice that no longer allows one has already ended it.
    return Promise.all(owner.senders.filter(binding => binding.source.kind === "video" && binding !== this.trial?.candidate && !binding.supply).map(async (binding): Promise<SenderCodecOutcome> => {
      if (!binding.codecSelection) return "refused";
      // A choice that still tries the better family a viewer proved leaves that picture. Otherwise return to the
      // negotiated floor (allowing VP8 fallback when Auto/advanced permits it); a refused live edit keeps its working encoding.
      const proved = this.betterCodec(binding);
      if (proved && better.includes(proved)) return this.changeCodec(id, owner, binding, proved);
      const negotiated = binding.sender.getParameters().codecs;
      const floor = family === "h264" && owner.codec?.vp8Fallback
        ? floorVideoCodecs(family).find(candidate => negotiated.some(codec => matchesVideoCodec(codec, candidate))) ?? family
        : family;
      return this.changeCodec(id, owner, binding, floor);
    }));
  }

  /** Moves one sender to a family its section negotiated, through the pool where one may encode for it. */
  private async changeCodec(id: string, owner: OutgoingBinding, binding: SenderBinding, target: SenderVideoCodec): Promise<SenderCodecOutcome> {
    const apply = () => this.senderOperation(async (): Promise<SenderCodecOutcome> =>
      this.ownsSender(id, owner, binding) ? changeSenderCodec(binding.sender, target, binding.lifetime.signal) : "unavailable");
    if (!binding.pooled) return apply();
    try {
      return await binding.pooled.changeCodec(apply, target);
    } catch {
      return "unavailable";
    }
  }

  configureAudio(id: string, bitrate: number): Promise<void> {
    const owner = this.sending.get(id);
    return this.senderOperation(async () => {
      if (this.closed || !owner || this.sending.get(id) !== owner || owner.failed) return;
      for (const binding of owner.senders) if (binding.source.kind === "audio" && binding.sender.getParameters().encodings.length) {
        await waitForConnectionOperation(binding.lifetime.signal,
          () => configureAudioSender(binding.sender, bitrate));
      }
      if (this.sending.get(id) === owner) owner.audioBitrate = bitrate;
    });
  }

  private removeSender(binding: SenderBinding): void {
    const { sender, transceiver, encoded, pooled } = binding;
    // A trial lives while both its senders do, and whoever retires its floor retires the candidate with it.
    if (this.trial && (this.trial.floor === binding || this.trial.candidate === binding)) {
      clearTimeout(this.trial.deadline);
      this.trial = undefined;
    }
    finishStartup(binding);
    binding.lifetime.abort();
    encoded?.setPaused(true);
    binding.pooled = undefined;
    pooled?.dispose();
    if (sender.track !== binding.source && sender.track !== encoded?.track) stopSenderVideoTrack(sender.track);
    encoded?.dispose();
    this.stableSenders?.delete(sender);
    this.pendingOffer?.senders.delete(sender);
    // A local output owns its send-only m-section, not the physical pair.
    // Stopping removes the old SSRCs from the next offer.
    this.stopTransceiver(transceiver);
  }

  private stopTransceiver(transceiver: RTCRtpTransceiver): void {
    if (this.closed) return;
    if (transceiver.mid !== null) {
      this.pendingStop.delete(transceiver);
      transceiver.stop();
      return;
    }
    // Stopping an unassociated transceiver (mid === null) leaves Chromium stuck in
    // stopping && !stopped, firing negotiationneeded after every answer forever.
    transceiver.direction = "inactive";
    try { this.pc.removeTrack(transceiver.sender); } catch { /* already detached */ }
    try { transceiver.setCodecPreferences?.([]); } catch { /* default codec list */ }
    this.pendingStop.add(transceiver);
  }

  private stopPendingTransceivers(): void {
    if (this.closed || !this.pendingStop.size) return;
    for (const transceiver of [...this.pendingStop]) {
      if (transceiver.mid === null) continue;
      this.pendingStop.delete(transceiver);
      transceiver.stop();
    }
  }

  private removeOptionalSender(binding: SenderBinding): void {
    const confirmed = this.stableSenders?.has(binding.sender);
    this.removeSender(binding);
    // A confirmed sender must be retired at the peer even if a different offer failed.
    // A sender removed while rolling back its first offer must not retry that failure.
    if (confirmed) this.retryOffer();
  }

  private retryOffer(): void {
    if (!this.localOfferFailed && ![...this.sending.values()].some(output => !output.failed && output.rejectedTracks)) return;
    this.localOfferFailed = false;
    for (const output of this.sending.values()) output.rejectedTracks = undefined;
    this.offer();
  }

  private offer(): void {
    this.enqueue(async () => {
      if (this.localOfferFailed || this.pc.signalingState !== "stable" || this.pendingOffer) return;
      const senders = new Map([...this.sending.values()].flatMap(output => output.senders.map(({ sender }) => [sender, sender.track] as const)));
      const tracks = this.outgoingTracks();
      const channel = this.channel, bulk = this.bulk;
      try {
        const signal = this.lifetime.signal;
        // Agree on bundled RTP extension IDs before the two peers can race
        // audio-only and video-only offers. No track is sent or requested.
        if (!this.pc.localDescription && !this.pc.remoteDescription && (channel || bulk || this.input)
          && !this.pc.getTransceivers().length) {
          this.pc.addTransceiver(initialBundleKind(), { direction: "inactive" });
        }
        const offer = preferOpusStereoReceive(await waitForConnectionOperation(signal, () => this.pc.createOffer()));
        await waitForConnectionOperation(signal, () => this.pc.setLocalDescription({ ...offer, sdp: normalizeVideoOfferSdp(offer.sdp!) }));
      } catch (error) {
        if (!this.stableSenders || this.pendingOffer || this.pc.signalingState !== "stable"
          || this.closed || ["failed", "closed"].includes(this.pc.connectionState)) throw error;
        this.localOfferFailed = true;
        const reverted: string[] = [];
        for (const [id, output] of this.sending) {
          // A supply its receiver declined was confirmed as it is: this offer carried nothing new of it.
          const rejected = output.senders.filter(({ sender, supply, transceiver }) => senders.has(sender) && senders.get(sender) === sender.track
            && this.stableSenders!.get(sender) !== sender.track && !(supply && transceiver.currentDirection === "inactive"));
          if (!rejected.length) continue;
          reverted.push(id);
          this.rejectSenders(id, output, rejected);
        }
        debugError("webrtc", "local-offer-failed", error, { ...this.options.identity, flows: reverted });
        if ((this.channel && this.channel !== channel) || (this.bulk && this.bulk !== bulk)
          || [...this.sending.values()].some(output => output.senders.some(({ sender }) => !senders.has(sender) || senders.get(sender) !== sender.track))) this.retryOffer();
        return;
      }
      if (!this.closed) this.sendDescription(senders, tracks);
    }, () => ({ operation: "local-offer", flows: [...this.sending.keys()] }));
  }

  private confirmSenders(senders: ReadonlyMap<RTCRtpSender, MediaStreamTrack | null>): void {
    const confirmed = this.stableSenders;
    // An exchange that leaves a sender's section sending confirms it. One confirmed with this track, which its receiver
    // then stops taking, is the same sender on the same section: it sends nothing until it is taken again.
    this.stableSenders = new Map(this.pc.getTransceivers()
      .filter(transceiver => senders.has(transceiver.sender) && senders.get(transceiver.sender) === transceiver.sender.track
        && (sectionSends(transceiver)
          || (transceiver.currentDirection === "inactive" && confirmed?.get(transceiver.sender) === transceiver.sender.track)))
      .map(transceiver => [transceiver.sender, transceiver.sender.track]));
    // An answer can stop and remove a rejected transceiver from getTransceivers().
    // The binding still identifies the exact sender included in this exchange.
    for (const [id, owner] of this.sending) {
      const rejected = owner.senders.filter(({ sender, transceiver }) => senders.has(sender) && senders.get(sender) === sender.track
        && transceiver.currentDirection === "stopped");
      if (rejected.length) this.rejectSenders(id, owner, rejected);
    }
    for (const [id, owner] of this.sending) for (const sender of owner.senders) if (this.stableSenders.has(sender.sender)) {
      if (sender.supply && !sender.sender.track) this.enqueue(() => this.startSupply(id, owner, sender));
      const initial = sender.initialCodec;
      if (initial) {
        sender.initialCodec = undefined;
        this.enqueue(async () => {
          if (!this.ownsSender(id, owner, sender)) return;
          const result = await changeSenderCodec(sender.sender, initial.primary, sender.lifetime.signal);
          if (result !== "applied" && !(result === "not-negotiated" && initial.vp8Fallback) && this.ownsSender(id, owner, sender)) {
            this.rejectSenders(id, owner, [sender]);
          }
        });
      }
      if (sender.source.kind === "audio") this.enqueue(() => this.applyAudioBitrate(id, owner, sender));
      if (sender.source.kind === "video" && owner.profile) {
        this.enqueue(() => this.applyVideoProfile(id, owner, sender, owner.profile!));
        this.observeStartup(id, owner, sender);
      }
      this.enqueue(() => this.applyPaused(id, owner, sender));
    }
  }

  hasRemoteStream(flowId: string, stream: MediaStream): boolean {
    return !this.applyingRemote && this.remoteIds.get(stream.id) === flowId && this.receiving.get(stream.id) === stream;
  }

  frameBaseline(flowId: string): ReadonlyMap<string, number | null> | null {
    return this.frameBaselines.get(flowId) ?? null;
  }

  signal(payload: ChannelSignal): void {
    if (this.closed) return;
    const description = !payload.resync ? payload.description : undefined;
    const candidate = !payload.resync && !description && !payload.picture ? payload.candidate : undefined;
    const applyDescription = description ? receiveRemoteDescription(this.pc, withoutUnusedAudioRids(description)) : undefined;
    if (candidate) debugRemoteTrickle(this.pc, candidate, candidate.origin, "received");
    let operation = "signal";
    this.enqueue(async () => {
      if (payload.resync) { this.resendOffer(); return; }
      if (description && applyDescription) {
        if (description.type === "answer" && (!this.pendingOffer || payload.exchangeId !== this.pendingOffer.payload.exchangeId)) return;
        if (description.type === "offer" && this.answer && payload.exchangeId === this.answer.exchangeId) { this.replayDescription(this.answer, true); return; }
        const collision = description.type === "offer" && this.pc.signalingState !== "stable";
        this.ignoreOffer = !this.options.polite && collision;
        if (this.ignoreOffer) return;
        const previousIds = this.remoteIds;
        const offered = this.pendingOffer;
        const picture = description.type === "offer" && payload.picture?.state === "offered"
          && payload.picture.exchangeId === payload.exchangeId ? payload.picture : undefined;
        const oldPicture = this.remotePicture;
        const remoteIds = new Map((payload.tracks ?? [])
          .filter(track => track.family === undefined)
          .map(track => [track.streamId, track.flowId]));
        // Freeze withdrawn receiver identities before SDP can remove or reassign their tracks.
        this.retainReceiverStats(this.receiverBindings(remoteIds), async () => this.pc.getStats());
        const flows = new Set(remoteIds.values());
        const added = [...flows].filter(id => !this.frameBaselines.has(id));
        if (added.length) {
          let baseline: ReadonlyMap<string, number | null> | null = null;
          try {
            const samples = decodedVideoFrameSamples(await waitForConnectionOperation(this.lifetime.signal, () => this.pc.getStats()));
            baseline = new Map(samples.map(({ id, framesDecoded }) => [id, framesDecoded]));
          } catch { /* An unknown baseline requires observed progress, not transport failure. */ }
          if (this.closed) return;
          for (const id of added) this.frameBaselines.set(id, baseline);
        }
        this.remoteIds = remoteIds;
        // SRD can remove a stream's old video before adding its replacement.
        this.applyingRemote = true;
        operation = "set-remote-description";
        try { await waitForConnectionOperation(this.lifetime.signal, applyDescription); }
        finally { this.applyingRemote = false; }
        operation = "apply-remote-tracks";
        if (this.closed) return;
        if (description.type === "answer") {
          this.confirmSenders(offered!.senders);
          this.stopPendingTransceivers();
          const sdp = offered!.payload.description?.sdp;
          if (sdp) this.replayCandidates?.(sdp, true);
        }
        if (description.type === "offer" || description.type === "answer") this.pendingOffer = null;
        // The offer this side gave way on named the trial's exchange, and the viewer never read it. The trial ends unjudged, as Native's does.
        if (collision && this.trial) this.endTrial(this.trial, false);
        if (description.type === "answer") this.pictureAnswered(payload);
        const promoted = oldPicture && remoteIds.get(oldPicture.streamId) === oldPicture.flowId;
        // Native announces withdrawal in its offers. Its answers can also confirm a committed stream.
        if (oldPicture && (description.type === "answer" ? promoted
          : oldPicture.streamId !== picture?.streamId || oldPicture.exchangeId !== picture?.exchangeId)) {
          this.remotePicture = undefined;
          this.options.pictureRemoved?.(oldPicture, promoted ? this.receiving.get(oldPicture.streamId) : undefined);
        }
        for (const [streamId, stream] of this.receiving) {
          const flowId = this.remoteIds.get(streamId);
          if (flowId) this.options.receive(flowId, stream);
          else if (!stream.getTracks().some(track => this.pc.getReceivers().some(receiver => receiver.track === track))) this.receiving.delete(streamId);
        }
        for (const id of this.frameBaselines.keys()) if (!flows.has(id)) this.frameBaselines.delete(id);
        for (const id of new Set(previousIds.values())) {
          if (!flows.has(id)) this.options.retire?.(id);
        }
        for (const candidate of this.candidates.splice(0)) await this.addCandidate(candidate);
        if (description.type === "offer") {
          // Only sections associated by the remote offer can appear in our answer.
          // Rolled-back and newly added streams belong to the next offer.
          const senders = new Map([...this.sending.values()].flatMap(output => output.senders
            .filter(({ transceiver }) => transceiver.mid !== null)
            .map(({ sender }) => [sender, sender.track] as const)));
          const tracks = this.outgoingTracks(senders);
          let accepted: PictureSignal | undefined;
          operation = "create-answer";
          const answer = await waitForConnectionOperation(this.lifetime.signal, () => this.pc.createAnswer());
          operation = "set-local-answer";
          await waitForConnectionOperation(this.lifetime.signal, () => this.pc.setLocalDescription(preferOpusStereoReceive(answer)));
          if (!this.closed && picture) {
            let reason: string | undefined;
            if (![...remoteIds.values()].includes(picture.flowId)) {
              reason = "unmapped-flow";
            } else {
              const stream = this.receiving.get(picture.streamId), track = stream?.getVideoTracks()[0];
              const tr = track && this.pc.getTransceivers().find(t => t.receiver.track === track);
              // The signal names no format and a section may negotiate several: the sender chooses among them, and the
              // proof reads which one arrives.
              const formats = betterVideoFormats(tr?.receiver.getParameters().codecs ?? []);
              if (!stream || !tr?.mid) reason = "missing-receiver";
              else if (!formats.length) reason = "picture-not-negotiated";
              else if (tr.currentDirection !== "recvonly") reason = "unexpected-direction";
              else if (!this.options.picture?.(picture, stream, tr.receiver, tr.mid, formats)) reason = "picture-admission-declined";
              else {
                this.remotePicture = picture;
                accepted = { ...picture, state: "accepted" };
              }
            }
            if (reason) debugEvent("webrtc", "picture-answer-declined", {
              ...this.options.identity, exchangeId: payload.exchangeId,
              flowId: picture.flowId, streamId: picture.streamId, reason,
            });
          }
          if (!this.closed) { this.confirmSenders(senders); this.stopPendingTransceivers(); this.sendDescription(senders, tracks, payload.exchangeId!, accepted); }
          this.offerChangedTracks(tracks, senders);
        } else this.offerChangedTracks(offered!.payload.tracks!, offered!.senders);
        if (!this.closed) this.recordNegotiation(description.type, payload);
        this.reviewPicture();
      } else if (payload.picture) {
        this.pictureReceipt(payload.picture);
      } else if (candidate) {
        if (this.ignoreOffer) debugRemoteTrickle(this.pc, candidate, candidate.origin, "ignoredGlare");
        else if (this.pc.remoteDescription) await this.addCandidate(candidate);
        else this.candidates.push(candidate);
      }
    }, () => ({ operation, exchangeId: payload.exchangeId, sdpType: payload.description?.type, flows: payload.tracks?.map(track => track.flowId) }));
  }

  private recordNegotiation(sdpType: RTCSdpType, payload: ChannelSignal): void {
    const pc = this.pc;
    debugEvent("webrtc", "description-applied", { ...this.options.identity, sdpType, exchangeId: payload.exchangeId,
      flows: payload.tracks?.map(track => track.flowId), get transceivers() {
        return pc.getTransceivers().map(tr => ({ mid: tr.mid, direction: tr.direction, currentDirection: tr.currentDirection,
          kind: tr.receiver.track.kind, receiverState: tr.receiver.track.readyState, senderState: tr.sender.track?.readyState ?? null,
          receiveCodecs: tr.receiver.getParameters?.().codecs?.map(({ mimeType, payloadType, sdpFmtpLine }) => ({ mimeType, payloadType, sdpFmtpLine })) }));
      } });
  }

  private async addCandidate(candidate: NonNullable<ChannelSignal["candidate"]>): Promise<void> {
    if (this.closed) return;
    if (candidate.origin === "linear" && !this.linearCandidates?.admit(this.pc, candidate)) {
      debugRemoteTrickle(this.pc, candidate, candidate.origin, "declinedLinear");
      return;
    }
    const { origin, ...ice } = candidate;
    await waitForConnectionOperation(this.lifetime.signal, () => addRemoteIceCandidate(this.pc, { ...ice, candidate: ice.candidate ?? "" }, origin));
  }

  resync(candidates?: ReplayCandidates): void {
    this.enqueue(async () => {
      this.replayCandidates = candidates;
      if (this.roomDataFailed) this.options.roomData(false);
      else this.reportRoomDataReady();
      for (const [id, output] of this.sending) if (output.failed) this.options.outgoingFailed?.(id);
      this.options.send({ resync: true });
      if (this.pendingOffer) this.resendOffer();
      else if (this.replayCandidates && this.pc.localDescription?.type === "answer" && this.answer) {
        // A lost answer can still be requested by a duplicate offer.
        this.replayDescription(this.answer);
      } else if (this.pc.localDescription?.sdp) {
        this.replayCandidates?.(this.pc.localDescription.sdp, true);
      }
    });
  }

  private resendOffer(): void {
    if (this.pendingOffer) this.replayDescription(this.pendingOffer.payload);
  }

  private replayDescription(payload: ChannelSignal, completed = false): void {
    // SDP completes its original exchange; only current flow bindings, and a trial still on, may travel with it.
    const current = this.outgoingTracks(), { picture, ...exchange } = payload;
    this.options.send({ ...exchange, ...(picture && (picture.state !== "offered" || picture === this.trial?.offered) && { picture }),
      tracks: payload.tracks?.filter(track => current.some(value => value.flowId === track.flowId && value.streamId === track.streamId)) });
    if (payload.description?.sdp) this.replayCandidates?.(payload.description.sdp, completed);
  }

  /**
   * A flow names its stream, and a better picture's stream once that picture is its video. Each supply's stream is
   * named with its family, in the order this side would have them asked for: the order its choice tries them.
   */
  private outgoingTracks(answer?: ReadonlyMap<RTCRtpSender, MediaStreamTrack | null>): NonNullable<ChannelSignal["tracks"]> {
    return [...this.sending].filter(([, output]) => !output.failed).flatMap(([flowId, output]) => {
      const senders = answer ? output.senders.filter(binding => answer.has(binding.sender)) : output.senders;
      const streams = new Set(senders.filter(binding => binding !== this.trial?.candidate && !binding.supply).map(binding => binding.stream ?? output.stream));
      if (!streams.size && !answer) streams.add(output.stream);
      const supplies = (output.codec?.better ?? []).flatMap(family => senders.filter(binding => binding.supply === family));
      return [...[...streams].map(stream => ({ flowId, streamId: stream.id })),
        ...supplies.map(binding => ({ flowId, streamId: binding.stream!.id, family: binding.supply }))];
    });
  }

  private offerChangedTracks(tracks: NonNullable<ChannelSignal["tracks"]>, senders: ReadonlyMap<RTCRtpSender, MediaStreamTrack | null>): void {
    // Screen audio can join an already negotiated video stream without changing its manifest.
    for (const output of this.sending.values()) {
      if (!output.failed && output.senders.some(({ sender }) => !senders.has(sender))) return this.offer();
    }
    const current = this.outgoingTracks();
    if (current.length !== tracks.length || current.some(track => !tracks.some(previous =>
      previous.flowId === track.flowId && previous.streamId === track.streamId))) this.offer();
  }

  private sendDescription(senders: Map<RTCRtpSender, MediaStreamTrack | null>, tracks: NonNullable<ChannelSignal["tracks"]>, exchangeId: string = crypto.randomUUID(), picture?: PictureSignal): void {
    const description = this.pc.localDescription;
    if (!description || (description.type !== "offer" && description.type !== "answer")) return;
    const trial = description.type === "offer" ? this.trial : undefined;
    // Each offer that carries the candidate opens a new exchange for it: the viewer keys its proof to that.
    if (trial?.candidate.transceiver.mid) {
      trial.accepted = false;
      picture = trial.offered = { flowId: trial.flowId, streamId: trial.candidate.stream!.id, exchangeId, state: "offered" };
    }
    const payload = { exchangeId, ...(picture && {picture}), description: { type: description.type, sdp: description.sdp }, tracks };
    if (description.type === "offer") this.pendingOffer = { payload, senders };
    else if (description.type === "answer") this.answer = payload;
    this.replayDescription(payload, description.type === "answer");
  }

  private enqueue(action: () => Promise<void>, context?: () => object): void {
    this.operations = this.operations.then(async () => { if (!this.closed) await action(); })
      .catch(error => { if (!this.closed) { debugError("webrtc", "negotiation-failed", error, { ...this.options.identity, ...context?.() }); this.fail(); } });
  }

  private fail(): void {
    if (this.closed) return;
    this.failRoomData();
    this.options.failed(this.close());
  }

  close(): boolean {
    if (this.closed) return false;
    const released = [...this.sending.values()].some(output => output.senders.length > 0);
    this.lifetime.abort();
    this.candidates.length = 0;
    this.releaseDebug();
    this.closeData();
    this.closeInput();
    this.pc.onicecandidate = null;
    this.pc.ontrack = null;
    this.pc.onnegotiationneeded = null;
    this.pc.oniceconnectionstatechange = null;
    this.pc.onconnectionstatechange = null;
    this.pc.ondatachannel = null;
    for (const owner of this.sending.values()) for (const binding of owner.senders) this.removeSender(binding);
    // Closing ends received tracks, and a video still showing an ended track paints a black frame.
    // Emptied streams leave their consumers on the last frame, as a withdrawn remote track does.
    for (const stream of this.receiving.values()) for (const track of stream.getTracks()) stream.removeTrack(track);
    this.pc.close();
    this.sending.clear();
    this.receiving.clear();
    this.frameBaselines.clear();
    this.pendingOffer = null;
    this.pendingStop.clear();
    this.stableSenders = null;
    this.answer = null;
    this.replayCandidates = undefined;
    return released;
  }
}

/** One bounded writer per SCTP stream; producers own their application work. */
class ChannelWriter {
  private channel?: RTCDataChannel;
  private closed = false;
  private resume?: ReturnType<typeof setTimeout>;
  private readonly pending = new Set<{
    data: LaneData; size: number; labels?: readonly string[];
    resolve: () => void; reject: (error: unknown) => void;
  }>();
  readonly maxFrameBytes: number;

  constructor(private kind: "control" | "chunk") {
    this.maxFrameBytes = data_frame_bytes(kind === "chunk");
  }
  install(channel: RTCDataChannel): void {
    this.channel = channel;
    channel.bufferedAmountLowThreshold = DATA_SEND_BUFFER_BYTES / 2;
    channel.addEventListener("open", this.drain);
    channel.addEventListener("bufferedamountlow", this.drain);
    channel.addEventListener("closing", this.close);
    this.drain();
  }
  send(data: LaneData, labels?: readonly string[]): Promise<void> {
    const size = typeof data === "string" ? new TextEncoder().encode(data).length
      : "next_frame" in data ? this.maxFrameBytes : data.byteLength;
    if (size > this.maxFrameBytes) return Promise.reject(new Error(this.kind === "control" ? "control_frame_too_large" : "file_frame_too_large"));
    if (this.closed) return Promise.reject(new Error("data_channel_unavailable"));
    if (this.kind === "control" && this.pending.size >= control_queue_frames()) return Promise.reject(new Error("data_channel_busy"));
    return new Promise((resolve, reject) => {
      this.pending.add({ data, size, labels, resolve, reject });
      this.drain();
    });
  }
  /** Drops the queued frames that carry the label. */
  cancel(label: string): void {
    for (const frame of this.pending) {
      if (!frame.labels?.includes(label)) continue;
      this.pending.delete(frame);
      frame.resolve();
    }
    this.drain();
  }
  private drain = (): void => {
    const channel = this.channel;
    if (channel?.readyState !== "open" || this.resume !== undefined) return;
    for (const frame of this.pending) {
      if (channel.bufferedAmount + frame.size > DATA_SEND_BUFFER_BYTES) break;
      this.pending.delete(frame);
      try {
        if (typeof frame.data === "string") channel.send(frame.data);
        else if ("next_frame" in frame.data) {
          const bytes = frame.data.next_frame();
          if (bytes) channel.send(bytes as Uint8Array<ArrayBuffer>);
          if (!frame.data.finished()) {
            this.pending.add(frame);
            continue;
          }
        } else channel.send(frame.data as Uint8Array<ArrayBuffer>);
        frame.resolve();
      } catch (error) {
        frame.reject(error);
        // Application owners retire the failed response in their promise handlers.
        this.resume = setTimeout(() => { this.resume = undefined; this.drain(); }, 0);
        break;
      }
    }
  };
  close = (): void => {
    this.closed = true;
    clearTimeout(this.resume);
    this.channel?.removeEventListener("open", this.drain);
    this.channel?.removeEventListener("bufferedamountlow", this.drain);
    this.channel?.removeEventListener("closing", this.close);
    for (const frame of this.pending) frame.reject(new Error("data_channel_unavailable"));
    this.pending.clear();
  };
}
