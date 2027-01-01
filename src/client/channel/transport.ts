import type { ReceiverHistory } from "./media";
import { anySignal } from "../lib/abort-signal";
import { debugError, debugEvent } from "../lib/debug";
import { changeSenderCodec, type SenderCodecOutcome } from "../webrtc/sender-codec";
import type { ControlAdmission, LaneData } from "./byte-delivery";
import { inputFrameFits } from "../remote-control/protocol";
import { candidateGeneration, currentCandidateGeneration, LinearCandidateAdmission } from "../webrtc/linear-ice-candidate";
import { addRemoteIceCandidate } from "../webrtc/remote-ice-candidate";
import { bandwidthLimited, collectTrackConnectionMetrics, decodedVideoFrameSamples, type LimitedWindow, type OutboundLimitation, type StatsAccumulator } from "../webrtc/stats";
import {
  debugRemoteTrickle, debugScreenProgress, debugTrackSample, interruptScreenProgress, observeDebugConnection,
  panelVideoRows, receiveRemoteDescription, screenStartupSample, videoProgressProbe,
} from "../lib/debug-webrtc";
import type { ConnectionMetrics } from "../types";
import { preferOpusStereoReceive } from "../webrtc/opus-receive-sdp";
import { keepSendingVideo } from "../webrtc/sending-video-offer";
import {
  applyVideoCodecPreference,
  betterVideoFormats,
  floorVideoCodecs,
  lockedCodecPreferences,
  manualVideoCodecPreference,
  matchesVideoCodec,
  normalizeVideoOfferSdp,
  switchableCodecPreferences,
  type BrowserVideoCodecPreference,
  type SenderVideoCodec,
} from "../webrtc/video-codec";
import type { ChannelPublication, PictureSignal, ChannelSignal } from "./protocol";
import { BULK_FRAME_BYTES, CANCEL_QUEUE_FRAMES, CONTROL_FRAME_BYTES, CONTROL_QUEUE_FRAMES, DEFAULT_ROOM_VOICE_BITRATE, SCREEN_PREPARE_MS } from "../../shared/core-limits";
import {
  applyVideoCaptureProfile, configureAudioSender, configureVideoSender, lowerLayerBitrate,
  needsStartupVideoProfile, sameCaptureCeiling, screenAudioBitrate, screenContentHint, screenShareEncodings,
  senderCaptureScale, STARTUP_VIDEO_ENCODED_FRAMES, videoQualitySettingsEqual, type VideoSenderProfile,
} from "../media/quality";
import { BROWSER_CARRIER_SIZE, BrowserEncodingOutput, supportsBrowserEncoding } from "../media/browser-encoding-output";
import { lowStartupTarget, supportsPoolCodec, videoOutbound } from "../media/browser-encoding-stats";
import type { BrowserEncodingPool, BrowserPooledSender } from "../media/browser-encoding-pool";
import { cloneSenderVideoTrack, senderCaptureTrack, stopSenderVideoTrack } from "../media/sender-video-track";
import { sampleRtcStats, waitForConnectionOperation } from "../webrtc/connection-operation";

// Bound observation work while the binding waits for its first encoded frames.
const STARTUP_FRAME_SAMPLE_MS = 500;
const STARTUP_TARGET_WAIT_MS = 2_000;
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

/** The media sections this description stops. A section that only waits for its bundle also carries port zero (RFC 9143, 6). */
function stoppedSections({ sdp }: RTCSessionDescriptionInit): ReadonlySet<string> {
  return new Set((sdp ?? "").split(/(?=^m=)/m).flatMap(section =>
    /^m=\S+ 0 /.test(section) && !/^a=bundle-only\r?$/m.test(section) ? /^a=mid:(\S+)/m.exec(section)?.[1] ?? [] : []));
}

export type ReplayCandidates = (sdp: string, phase: "pending" | "answered" | "flush") => void;

export interface OutgoingMedia {
  kind: ChannelPublication["kind"];
  stream: MediaStream | null;
  /** Whose voice this is, and in which room: the same under every publication ID it is given. */
  voice?: string;
  profile?: VideoSenderProfile;
  audioBitrate?: number;
  voiceBitrate?: number;
  paused?: boolean;
  codec?: BrowserVideoCodecPreference;
  /** An assigned upstream stream is replacing its tracks in a remote description. */
  pendingInput?: boolean;
  /** A forwarded flow uses its locally selected codec preference without live publisher edits. */
  fixedVideoCodec?: boolean;
}

export function configuredScreenCopyCost(stream: MediaStream, profile: VideoSenderProfile, audioBitrate: number | undefined, layered: boolean, forwarded = false): number | undefined {
  const picture = stream.getVideoTracks().find(track => track.readyState === "live");
  if (!picture) return;
  const video = screenShareEncodings(profile, picture.getSettings(), layered, forwarded)
    .reduce((sum, layer) => sum + (layer.active ? layer.maxBitrate! : 0), 0);
  const sound = stream.getAudioTracks().filter(track => track.readyState === "live").length * screenAudioBitrate(audioBitrate);
  return video > 0 ? video + sound : undefined;
}

interface SenderBinding {
  sender: RTCRtpSender;
  transceiver: RTCRtpTransceiver;
  source: MediaStreamTrack;
  initialCodec?: BrowserVideoCodecPreference;
  lockedCodec?: SenderVideoCodec;
  codecSelection?: boolean;
  /** An upstream Auto decision can outlive several projections of this sender. */
  relayEdit?: { target: BrowserVideoCodecPreference; signal: AbortSignal; pending: boolean };
  lifetime: AbortController;
  encoded?: BrowserEncodingOutput;
  pooled?: BrowserPooledSender | null;
  progress?: ReturnType<typeof videoProgressProbe>;
  queuedProfile?: VideoSenderProfile;
  /** A pause retires the observer but preserves this source's frame baseline. */
  startup?: StartupFrames;
  /** Capture ceiling last known on this sender's own cloned video track. */
  capture?: { track: MediaStreamTrack; profile: VideoSenderProfile };
  attemptedSize?: { scale: number; lowerRate?: number };
}

// A sender can keep the same RTP row across source changes and carrier rollbacks.
async function replaceSenderTrack(binding: SenderBinding, track: MediaStreamTrack) {
  await waitForConnectionOperation(binding.lifetime.signal, () => binding.sender.replaceTrack(track));
  interruptProgress(binding);
}

function interruptProgress(binding: SenderBinding) {
  binding.progress = undefined;
  interruptScreenProgress(binding.sender);
}

function senderSize(binding: SenderBinding, profile: VideoSenderProfile, layers: number) {
  return {
    scale: senderCaptureScale(profile, binding.sender.track),
    lowerRate: layers === 2 ? lowerLayerBitrate(profile, binding.source.getSettings()) : undefined,
  };
}

/** Frame progress belongs to one source. A replacement starts with unknown RTP counters. */
class StartupFrames {
  observer?: AbortController;
  /** Once five frames are observed, a pause cannot renew the extra wait. */
  releaseBy?: number;
  private readonly baseline?: Map<string, number>;
  /** The read that fills the baseline. Later reads wait for it. */
  private readonly started?: Promise<RTCStatsReport | undefined>;

  constructor(replaced?: RTCRtpSender) {
    if (replaced) {
      this.baseline = new Map();
      this.started = this.read(replaced);
    }
  }

  stopObserving(): void {
    this.observer?.abort();
    this.observer = undefined;
  }

  /** Only the sample proving enough progress can inform the startup target. */
  async read(sender: RTCRtpSender, signal?: AbortSignal): Promise<RTCStatsReport | undefined> {
    try {
      if (this.started) await this.started;
      if (signal?.aborted) return;
      const report = await sampleRtcStats(sender);
      if (signal?.aborted) return;
      let encoded = 0;
      report.forEach((row, id) => {
        if (row.type !== "outbound-rtp" || row.kind !== "video") return;
        const count = row.framesEncoded;
        if (!Number.isSafeInteger(count) || count < 0) return;
        const before = this.baseline ? this.baseline.get(id) : 0;
        if (before === undefined) {
          this.baseline?.set(id, count);
          return;
        }
        if (count < before) this.baseline?.set(id, 0);
        encoded = Math.max(encoded, count < before ? count : count - before);
      });
      if (encoded >= STARTUP_VIDEO_ENCODED_FRAMES) return report;
    } catch {
      return;
    }
  }
}

function finishStartup(binding: SenderBinding): void {
  binding.startup?.stopObserving();
  binding.startup = undefined;
}

class UnsupportedVideoCodec extends Error {}

interface OutgoingBinding {
  /** The flow this side sends it as, its key in `sending`. */
  id: string;
  readonly lifetime: AbortController;
  kind: ChannelPublication["kind"];
  voice?: string;
  /** Names the flow to its viewer. It holds no track. */
  readonly stream: MediaStream;
  senders: SenderBinding[];
  failed?: "failed" | "capacity_unavailable";
  unsupported?: SenderVideoCodec;
  unconfirmed?: boolean;
  paused: boolean;
  pausingVoice?: boolean;
  profile?: VideoSenderProfile;
  /** A write took effect but has not been reconciled with the committed profile. */
  refreshProfile?: boolean;
  audioBitrate?: number;
  rejectedTracks?: MediaStreamTrack[];
  replacement?: MediaStreamTrack[];
  metrics?: Map<string, StatsAccumulator>;
  /** The reading the next limited window is measured from, of one picture under one set of settings, while its sender encodes for itself. */
  limitation?: { track: MediaStreamTrack | null; profile?: VideoSenderProfile; sample?: OutboundLimitation };
  codec?: BrowserVideoCodecPreference;
  fixedVideoCodec?: boolean;
  /**
   * Explicit edits of the flow's settings in flight. An edit is not committed until the pool and every sender have taken it.
   */
  editing?: number;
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
  outgoingFailed?(flowId: string, state?: "capacity_unavailable"): void;
  outgoingUnsupported?(flowId: string, codec?: SenderVideoCodec): void;
  connected(): void;
  connectionStateChanged?(): void;
  disconnected?(): void;
  roomData(ready: boolean): void;
  failed(resourcesReleased: boolean): void;
  data?(kind: "control" | "chunk", data: string | Uint8Array): void;
  dataState?(ready: boolean, canCancel?: () => boolean): void;
  input?(channel: RTCDataChannel | null): void;
}

/** Whether the last exchange left this section sending. One its receiver declines or gives up keeps its sender, which sends nothing. */
function sectionSends(transceiver: RTCRtpTransceiver): boolean {
  return transceiver.currentDirection === "sendonly" || transceiver.currentDirection === "sendrecv";
}

/** The tracks this flow carries. */
function sources(owner: OutgoingBinding): MediaStreamTrack[] {
  return [...new Set(owner.senders.map(binding => binding.source))];
}

/** The picture this flow sends now. */
function sendingPicture(owner: OutgoingBinding): SenderBinding | undefined {
  return owner.senders.find(({ source, sender, transceiver }) => source.kind === "video" && sender.track && sectionSends(transceiver));
}

const NONE: ReadonlySet<string> = new Set();

/** One physical pair with independent outgoing media and incoming receivers. */
export class ChannelTransport {
  readonly pc: RTCPeerConnection;
  private sending = new Map<string, OutgoingBinding>();
  private stableSenders: Set<SenderBinding> | null = null;
  private remoteIds = new Map<string, string>();
  private frameBaselines = new Map<string, ReadonlyMap<string, number | null> | null>();
  private receiving = new Map<string, MediaStream>();
  private applyingRemote?: Array<() => void>;
  private ignoreOffer = false;
  private pendingOffer: { payload: ChannelSignal; senders: ReadonlySet<SenderBinding>; answered?: (accepted: boolean) => void } | null = null;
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
  private established = false;
  private releaseDebug: () => void;
  private rooms = new Set<string>();
  private channel: RTCDataChannel | null = null;
  private bulk: RTCDataChannel | null = null;
  private bulkReopenPending = false;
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
    // A sender sends, and has a rate, while it carries a track on a section that sends.
    return output.senders.filter(({ sender, transceiver }) => sender.track && sectionSends(transceiver))
      .map(({ sender, source, lifetime }) => ({ sender, source, track: sender.track, lifetime: lifetime.signal }));
  }

  /** Local App copies also need capture size updates, without a route report. */
  refreshScreenSize(flowId: string): boolean {
    const owner = this.sending.get(flowId);
    const binding = owner?.senders.find(item => item.source.kind === "video");
    if (!owner?.profile || owner.paused || owner.fixedVideoCodec || !binding) return false;
    if (!owner.editing && this.pc.connectionState === "connected") {
      this.refreshVideoSize(owner, owner.profile);
    }
    return true;
  }

  private refreshVideoSize(owner: OutgoingBinding, profile: VideoSenderProfile): boolean {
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
      owner.limitation = undefined;
      this.enqueue(async () => {
        if (binding.attemptedSize !== size) return;
        if (owner.profile === profile && binding.source === source && sender.track === track && !owner.editing && !owner.paused) {
          await this.applyVideoProfile(owner, binding, profile);
        } else binding.attemptedSize = undefined;
      });
    }
    return changed;
  }

  forgetScreenLimit(flowId: string): void {
    const owner = this.sending.get(flowId);
    if (!owner) return;
    owner.limitation = undefined;
    for (const sender of owner.senders) {
      interruptProgress(sender);
      sender.pooled?.forgetLimitation();
    }
  }

  /** The window this screen's sender vouches for since its last reading, for the route owner, or null where it can vouch for none. */
  async screenLimited(flowId: string): Promise<LimitedWindow | null> {
    const owner = this.sending.get(flowId);
    if (!owner) return null;
    const binding = sendingPicture(owner);
    if (!binding || owner.paused || this.pc.connectionState !== "connected" || !this.ownsSender(owner, binding)) {
      owner.limitation = undefined;
      return null;
    }
    const pooled = binding.pooled?.limited();
    if (pooled !== undefined) {
      owner.limitation = undefined;
      return pooled;
    }
    const source = binding.source, track = binding.sender.track, profile = owner.profile;
    // A first read also needs an identity: a failed handoff can restore the same track before it resolves.
    if (owner.limitation?.track !== track || owner.limitation.profile !== profile) owner.limitation = { track, profile };
    const previous = owner.limitation;
    const report = await waitForConnectionOperation(binding.lifetime.signal, () => sampleRtcStats(binding.sender)).catch(() => null);
    if (!this.ownsSender(owner, binding) || owner.paused || this.pc.connectionState !== "connected"
      || sendingPicture(owner) !== binding || binding.source !== source || binding.sender.track !== track
      || owner.profile !== profile || owner.limitation !== previous) return null;
    debugScreenProgress(binding.sender, source, report);
    if (!report) { owner.limitation = undefined; return null; }
    if (profile && !owner.fixedVideoCodec && !owner.editing && this.refreshVideoSize(owner, profile)) return null;
    const { encodings } = binding.sender.getParameters();
    const ceiling = encodings.reduce((sum, encoding) => sum + (encoding.active === false ? 0 : encoding.maxBitrate ?? Infinity), 0);
    const { window, sample } = bandwidthLimited(report, previous.sample,
      target => Number.isNaN(target) ? null : target < ceiling);
    owner.limitation = sample && { track, profile, sample };
    return window;
  }

  // The same RTP counters can outlive a track replacement. A read belongs
  // to the sender that was active when the panel requested it.
  senderProgress(flowId: string) {
    const output = this.sending.get(flowId);
    if (!output || output.kind !== "screen" || output.paused || output.failed || this.pc.connectionState !== "connected") return;
    const video = sendingPicture(output);
    if (!video || (output.replacement && !output.replacement.includes(video.source))) return;
    return video.progress ??= videoProgressProbe("sender-progress", video.sender);
  }

  outgoingMetrics(report: RTCStatsReport, flowIds: ReadonlySet<string>,
    progress?: ReadonlyMap<string, ReturnType<typeof videoProgressProbe> | undefined>): Array<{ flowId: string; metrics: ConnectionMetrics }> {
    return [...this.sending].flatMap(([flowId, binding]) => {
      if (!flowIds.has(flowId)) return [];
      const video = sendingPicture(binding);
      const audio = binding.senders.find(value => value.source.kind === "audio")?.sender.track;
      const track = binding.kind === "screen" ? video?.sender.track : audio;
      if (!track) return [];
      // Picture counters belong to the producer while this sender uses its clock.
      if (video && track !== video.encoded?.track) {
        debugTrackSample(video.source, { flowId, role: "source", senderTrackId: track.id });
        debugTrackSample(senderCaptureTrack(track), { flowId, role: "sender-input", senderTrackId: track.id });
      }
      const readings = collectTrackConnectionMetrics(report, "send", binding.metrics ??= new Map(), {
        kind: binding.kind === "screen" ? "video" : "audio", trackIdentifier: track.id,
        audioTrackIdentifier: audio?.id ?? null,
      });
      // Pool projection substitutes the encoder's loopback row for picture quality.
      // The packet counters belong to this connection's original outbound row.
      const started = progress?.get(flowId);
      if (started && started === video?.progress) started(report, panelVideoRows(report, readings));
      return readings.map(metrics => ({ flowId, metrics: video?.pooled?.metrics(metrics) ?? metrics }));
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
        for (const owner of this.sending.values()) {
          owner.limitation = undefined;
          for (const sender of owner.senders) interruptProgress(sender);
        }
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
    };
    this.pc.ondatachannel = ({ channel }) => {
      if (this.closed || this.pc.connectionState === "failed" || this.pc.connectionState === "closed"
        || channel.readyState === "closing" || channel.readyState === "closed") { channel.close(); return; }
      if (channel.label === "piik-input") {
        if (this.input) channel.close(); else this.installInput(channel);
        return;
      }
      // DCEP can deliver the replacement before the old bulk channel's close event.
      if (this.options.polite && channel.label === "piik-file" && this.bulk
        && (this.bulk.readyState === "closing" || this.bulk.readyState === "closed")) {
        this.retireBulk(this.bulk, false);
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

  private receiverBindings(next?: ReadonlyMap<string, string>, stopped?: ReadonlySet<MediaStreamTrack>): Array<{ flowId: string; trackIds: string[] }> {
    return [...this.receiving].flatMap(([streamId, stream]) => {
      const flowId = this.remoteIds.get(streamId);
      if (!flowId) return [];
      const withdrawn = next?.get(streamId) !== flowId;
      if (!withdrawn && !stopped) return [];
      const trackIds = stream.getTracks().filter(track => withdrawn || stopped?.has(track)).map(track => track.id);
      return trackIds.length ? [{ flowId, trackIds }] : [];
    });
  }

  private retainReceiverStats(bindings: ReturnType<ChannelTransport["receiverBindings"]>, sample: () => Promise<RTCStatsReport>): void {
    const pairId = this.options.identity?.pairId, history = this.options.receiverHistory?.();
    if (!pairId || !bindings.length || !history) return;
    history.retainReceiverStats(sample().then(async report => {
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
    if (this.bulkReopenPending && this.isRoomDataReady()) {
      this.bulkReopenPending = false;
      try { this.ensureBulkChannel(); }
      catch (error) { debugError("webrtc", "bulk-channel-reopen-failed", error, { ...this.options.identity }); }
      return;
    }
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

  private retireBulk(channel: RTCDataChannel, opened: boolean): void {
    this.writers.get("chunk")?.close();
    this.writers.delete("chunk");
    this.bulk = null;
    // An established lane may close while control is temporarily disconnected.
    this.bulkReopenPending = opened && !this.options.polite;
    channel.close();
    if (!["failed", "closed"].includes(this.pc.connectionState)) {
      // A pull may already be queued before control opens. Only its original
      // queue can order a cancel ahead of the replacement pull.
      const control = this.writers.get("control");
      this.options.dataState?.(false, () => !!control && this.writers.get("control") === control && control.canQueue());
    }
    if (this.bulkReopenPending) this.reportFileDataReady();
  }

  private installChannel(channel: RTCDataChannel): void {
    const bulk = channel.label === "piik-file";
    if (bulk) { this.bulk = channel; this.bulkReopenPending = false; } else this.channel = channel;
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
      if (bulk) return this.retireBulk(channel, opened);
      writer.close();
      this.writers.delete(kind);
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

  async sendData(kind: "control" | "chunk", data: LaneData, labels?: readonly string[], control?: ControlAdmission): Promise<void> {
    const lifetime = this.dataLifetime.signal;
    if (!this.rooms.size || lifetime.aborted) throw new Error("peer_data_unavailable");
    if (kind === "chunk") this.ensureBulkChannel();
    try { await this.writer(kind).send(data, labels, control); }
    catch (error) {
      if (lifetime.aborted) throw new DOMException("peer_data_unavailable", "AbortError");
      if (["failed", "closed"].includes(this.pc.connectionState)) throw new Error("peer_data_unavailable");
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
    this.bulkReopenPending = false;
    for (const channel of channels) channel?.close();
    this.options.dataState?.(false);
  }

  /** Keep an established relay during preflight without starting a copy for a new viewer. */
  negotiatedRelayCodec(flowId: string, stream: MediaStream, previous?: MediaStreamTrack): BrowserVideoCodecPreference | undefined {
    const output = this.sending.get(flowId);
    if (!output?.fixedVideoCodec || !output.codec || output.failed || output.unsupported || output.paused
      || this.pc.connectionState !== "connected") return;
    const video = stream.getVideoTracks().find(track => track.readyState === "live");
    if (!video || output.replacement && !output.replacement.includes(video)) return;
    const picture = sendingPicture(output);
    if (!previous) {
      if (picture && this.stableSenders?.has(picture) && output.codec.strict && picture.lockedCodec === output.codec.primary
        && video === picture.source && picture.sender.track?.readyState === "live") return output.codec;
      return;
    }
    // The new upstream track can have just one frame. Only an existing child
    // with the same negotiated sound can follow it before the new decoder reports.
    const sound = stream.getAudioTracks();
    if (stream.getVideoTracks().length !== 1 || sound.length > 1) return;
    const sent = output.senders.find(binding => binding.source.kind === "audio");
    if (sent ? !this.stableSenders?.has(sent) || !sectionSends(sent.transceiver) ||
      sent.sender.track !== sound[0] || sent.source !== sound[0] || sent.source.readyState !== "live" : sound.length) return;
    // A video-only fallback offer can still be awaiting its answer while sound is live.
    const binding = picture ?? (sent && !output.codec.strict ? output.senders.find(sender =>
      sender.source.kind === "video" && sender.transceiver.direction === "sendonly"
      && sender.transceiver.currentDirection === null && sender.sender.track) : undefined);
    if (!binding || binding.source !== previous && binding.source !== video) return;
    if (!this.stableSenders?.has(binding) && (!sent || output.codec.strict)) return;
    return binding.relayEdit?.target ?? output.codec;
  }

  /** Follow a committed Auto decision on an established relay. A rejected edit falls back
   * to a new video section on the next projection. It cannot roll back the publisher. */
  followRelayAuto(id: string, stream: MediaStream, target: BrowserVideoCodecPreference,
    signal: AbortSignal, refresh: () => void): BrowserVideoCodecPreference {
    const owner = this.sending.get(id);
    const picture = owner && sendingPicture(owner);
    if (!owner?.codec?.strict || !picture || target.strict || signal.aborted) return target;
    const current = picture.relayEdit;
    if (current) return current.pending && current.signal === signal && current.target === target
      && stream.getVideoTracks().includes(picture.source) ? owner.codec : target;
    const previous = this.negotiatedRelayCodec(id, stream);
    if (!previous || owner.replacement || this.pendingOffer || this.pc.signalingState !== "stable") return target;
    const edit = { target, signal, pending: true };
    picture.relayEdit = edit;
    const finish = (applied: boolean) => {
      if (signal.aborted || !this.ownsSender(owner, picture) || picture.relayEdit !== edit) return;
      if (applied) {
        picture.relayEdit = undefined;
        picture.lockedCodec = undefined;
        owner.codec = target;
      } else edit.pending = false;
      refresh();
    };
    void this.configureVideoCodec(id, target.primary, target.vp8Fallback, false, signal).then(
      outcomes => finish(outcomes.length === 1 && outcomes[0] === "applied"), () => finish(false));
    return previous;
  }

  /** `returning`: the voices whose room lost its writer a moment ago. Their senders stay, and send nothing until the room
   *  admits the same voice again. */
  setOutgoing(streams: ReadonlyMap<string, OutgoingMedia>, resourcesReleased = false, returning: ReadonlySet<string> = NONE): boolean {
    if (this.closed) return false;
    for (const [id, { voice, stream }] of streams) {
      if (voice === undefined || !stream || this.sending.get(id)?.senders.length) continue;
      const owner = [...this.sending.values()].find(output => output.voice === voice && !output.failed && !streams.has(output.id));
      if (!owner) continue;
      // The same senders go on. The next offer gives them their new name.
      this.sending.get(id)?.lifetime.abort();
      this.sending.delete(owner.id);
      this.sending.set(owner.id = id, owner);
      this.localOfferFailed = false;
      this.offer(owner);
    }
    const waits = ({ voice, failed }: OutgoingBinding) => !failed && voice !== undefined && returning.has(voice);
    if (resourcesReleased || [...this.sending].some(([id, output]) => !output.failed && !streams.has(id) && !waits(output)) || [...streams].some(([id, { stream, pendingInput }]) => {
      if (pendingInput) return false;
      const output = this.sending.get(id);
      if (output?.failed) return false;
      const previous = output && (output.rejectedTracks ?? sources(output));
      const tracks = output?.unsupported ? stream?.getAudioTracks() ?? [] : stream?.getTracks() ?? [];
      return !previous || previous.length !== tracks.length || tracks.some(track => !previous.includes(track));
    })) this.retryOffer();
    let released = false;
    for (const [id, previous] of this.sending) {
      if (streams.has(id)) continue;
      if (waits(previous)) {
        this.setPaused(previous, true);
        continue;
      }
      released ||= previous.senders.length > 0;
      previous.lifetime.abort();
      for (const sender of previous.senders) this.removeSender(sender);
      this.sending.delete(id);
    }
    for (const [id, { kind, stream, voice, profile, audioBitrate, codec, fixedVideoCodec, voiceBitrate, paused = false, pendingInput }] of streams) {
      if (pendingInput) continue;
      let output = this.sending.get(id);
      // A relay follows the upstream lock even after negotiation. A live publisher
      // changes its sender in place; only an unanswered offer can be replaced.
      const locked = output?.senders.find(binding => binding.lockedCodec);
      const cancelled = locked?.relayEdit && (locked.relayEdit.signal.aborted || paused
        || !stream?.getVideoTracks().includes(locked.source) || codec !== output?.codec);
      // A refused relay has no remaining sender, but its refusal belongs to the old lock.
      const previousLock = output?.failed === "capacity_unavailable" ? output.codec?.primary
        : output?.unsupported ?? locked?.lockedCodec;
      const nextLock = codec?.strict ? codec.primary : undefined;
      const replace = cancelled || output?.pausingVoice && stream && output.senders.some(sender => !stream.getTracks().includes(sender.source))
        || previousLock !== nextLock
        && (fixedVideoCodec || (locked && !this.stableSenders?.has(locked)));
      if (output?.unsupported && output.unsupported !== nextLock) {
        output.unsupported = undefined;
        output.unconfirmed = false;
        output.rejectedTracks = undefined;
        this.retryOffer();
      } else if (output && replace && output.failed !== "failed") {
        // Reopening the same relay picture in Auto need not stop its negotiated sound.
        const tracks = stream?.getTracks();
        if (fixedVideoCodec && locked && !nextLock && !output.replacement && tracks
          && (tracks.includes(locked.source) || codec && locked.relayEdit?.target === codec)
          && output.senders.some(s => s.source.kind === "audio" && s.source.readyState === "live"
            && tracks.includes(s.source) && sectionSends(s.transceiver))) {
          output.senders = output.senders.filter(binding => {
            if (binding.source.kind === "audio") return true;
            this.removeSender(binding);
            return false;
          });
          output.limitation = undefined;
          output.rejectedTracks = undefined;
        } else {
          output.lifetime.abort();
          for (const binding of output.senders) this.removeSender(binding);
          output = undefined;
        }
        this.retryOffer();
      }
      if (!output) {
        output = { id, kind, voice, lifetime: new AbortController(), stream: new MediaStream(), senders: [], paused };
        this.sending.set(id, output);
      }
      output.codec = codec;
      output.fixedVideoCodec = fixedVideoCodec;
      if (output.failed) continue;
      if (profile && (output.refreshProfile || !output.profile || !videoQualitySettingsEqual(output.profile, profile))) {
        output.profile = profile;
        output.refreshProfile = false;
        const owner = output;
        for (const sender of owner.senders) if (sender.source.kind === "video") {
          sender.queuedProfile = profile;
          this.enqueue(() => {
            if (sender.queuedProfile === profile) sender.queuedProfile = undefined;
            return this.applyVideoProfile(owner, sender, profile);
          });
        }
      }
      this.setPaused(output, paused);
      const bitrate = kind === "voice" ? voiceBitrate ?? DEFAULT_ROOM_VOICE_BITRATE : screenAudioBitrate(audioBitrate);
      if (output.audioBitrate !== bitrate) {
        output.audioBitrate = bitrate;
        const owner = output;
        for (const sender of owner.senders) if (sender.source.kind === "audio") {
          this.enqueue(() => this.applyAudioBitrate(owner, sender));
        }
      }
      const tracks = output.unsupported ? stream?.getAudioTracks() ?? [] : stream?.getTracks() ?? [];
      if (output.replacement || output.senders.some(sender => tracks.some(track =>
        track.kind === sender.source.kind && track !== sender.source))) {
        if (output.replacement?.length === tracks.length && tracks.every(track => output.replacement!.includes(track))) continue;
        const owner = output;
        owner.replacement = tracks;
        this.enqueue(async () => {
          if (!this.owns(owner) || owner.replacement !== tracks || owner.failed) return;
          try {
            const retained: SenderBinding[] = [];
            for (const track of tracks) {
              const sender = owner.senders.find(sender => sender.source.kind === track.kind && !retained.includes(sender));
              if (sender) {
                if (sender.source !== track) await this.replaceSource(owner, sender, track);
                if (!this.owns(owner)) return;
                retained.push(sender);
              } else {
                const added = this.addSender(owner, track, codec);
                retained.push(added);
                owner.senders.push(added);
                if (track.kind === "audio") {
                  await this.applyAudioBitrate(owner, added);
                }
                if (owner.paused) await this.applyPaused(owner, added);
              }
            }
            for (const sender of owner.senders) if (!retained.includes(sender)) this.removeSender(sender);
            owner.senders = retained;
            if (owner.voice && owner.replacement === tracks) {
              for (const sender of retained) await this.applyPaused(owner, sender);
            }
          } catch (error) {
            if (this.owns(owner) && owner.replacement === tracks) {
              this.retireOutput(owner, error instanceof UnsupportedVideoCodec ? codec?.primary : undefined);
              debugError("webrtc", "sender-replace-failed", error, { ...this.options.identity, flowId: owner.id });
            }
          } finally { if (owner.replacement === tracks) owner.replacement = undefined; }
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
            const sender = this.addSender(output, track, codec);
            output.senders.push(sender);
            if (track.kind === "audio") {
              const owner = output;
              this.enqueue(() => this.applyAudioBitrate(owner, sender));
            }
            if (output.paused) {
              const owner = output;
              this.enqueue(() => this.applyPaused(owner, sender));
            }
          } catch (error) {
            debugError("webrtc", "sender-attach-failed", error, { ...this.options.identity, flowId: id, kind: track.kind });
            if (error instanceof UnsupportedVideoCodec) {
              this.retireOutput(output, codec?.primary);
              if (output.failed) break;
              continue;
            }
            attached = false;
            this.rejectSenders(output, output.senders.slice(previousCount), tracks);
            break;
          }
        }
      }
      if (attached) output.senders = output.senders.filter(sender => {
        if (tracks.includes(sender.source)) return true;
        this.removeSender(sender);
        released = true;
        return false;
      });
    }
    return released;
  }

  private owns(owner: OutgoingBinding): boolean {
    return !this.closed && this.sending.get(owner.id) === owner;
  }

  private ownsSender(owner: OutgoingBinding, binding: SenderBinding): boolean {
    return this.owns(owner) && !owner.failed && owner.senders.includes(binding);
  }

  /** The connection refused these senders. Their flow goes on with the rest while its main kind is still live, and fails otherwise. */
  private rejectSenders(output: OutgoingBinding, rejected: SenderBinding[], attempted = sources(output)): void {
    output.rejectedTracks = [...attempted];
    const kept = output.senders.filter(binding => !rejected.includes(binding));
    const main = output.kind === "screen" ? "video" : "audio";
    if (!kept.some(binding => binding.source.kind === main && binding.sender.track?.readyState === "live")) {
      this.retireOutput(output);
      return;
    }
    for (const binding of rejected) this.removeSender(binding);
    output.senders = kept;
  }

  private retireOutput(owner: OutgoingBinding, codec?: SenderVideoCodec, origin: "local" | "remote" | "unconfirmed" = "local"): void {
    if (!this.owns(owner) || owner.failed) return;
    // A local relay refusal needs another sender. A viewer refusal keeps the sound on this path.
    if (!codec) owner.failed = "failed";
    else if (owner.fixedVideoCodec && origin === "local") owner.failed = "capacity_unavailable";
    if (owner.failed) owner.lifetime.abort();
    owner.unsupported = owner.failed ? undefined : codec;
    owner.unconfirmed = origin === "unconfirmed";
    owner.senders = owner.senders.filter(binding => {
      if (owner.unsupported && binding.source.kind === "audio" && binding.transceiver.currentDirection !== "stopped") return true;
      this.removeSender(binding);
      return false;
    });
    this.reportOutputFailure(owner);
  }

  private reportOutputFailure(owner: OutgoingBinding): void {
    if (owner.unconfirmed) this.options.outgoingUnsupported?.(owner.id);
    else if (owner.unsupported) this.options.outgoingUnsupported?.(owner.id, owner.unsupported);
    else if (owner.failed === "capacity_unavailable") this.options.outgoingFailed?.(owner.id, owner.failed);
    else this.options.outgoingFailed?.(owner.id);
  }

  private cloneVideo(owner: OutgoingBinding, source: MediaStreamTrack): MediaStreamTrack {
    const hint = screenContentHint(owner.profile?.degradationPreference, owner.profile?.displaySource);
    const track = cloneSenderVideoTrack(source, hint, ended => {
      const binding = owner.senders.find(binding => binding.sender.track === ended);
      if (binding) this.retireOutput(owner);
    });
    track.enabled = !owner.paused;
    return track;
  }

  private async replaceSource(owner: OutgoingBinding, binding: SenderBinding, source: MediaStreamTrack): Promise<void> {
    const previous = binding.sender.track;
    const isolated = !!binding.encoded || previous !== binding.source;
    const profile = source.kind === "video" && owner.profile ? owner.profile : undefined;
    const armStartup = !!profile && needsStartupVideoProfile(profile);
    if (!this.ownsSender(owner, binding)) return;
    const next = isolated ? this.cloneVideo(owner, source) : source;
    let retained = false;
    try {
      await replaceSenderTrack(binding, next);
      if (!this.ownsSender(owner, binding)) return;
      const pooled = binding.pooled;
      binding.pooled = undefined;
      finishStartup(binding);
      // A source can leave and return between polls on the same RTP sender.
      if (previous && owner.metrics) {
        for (const [key, sample] of owner.metrics) {
          if (sample.media?.trackIdentifier === previous.id || sample.sound?.trackIdentifier === previous.id) owner.metrics.delete(key);
        }
      }
      binding.source = source;
      binding.attemptedSize = undefined;
      // The clone inherited the ceiling from before replaceTrack, even if the owner changed it while waiting.
      binding.capture = isolated && profile ? { track: next, profile } : undefined;
      retained = true;
      pooled?.dispose();
      if (isolated && next.readyState === "ended") throw new Error("Replacement video track ended");
      const attached = this.attachPool(owner, binding);
      if (armStartup && attached?.carrierScale() === undefined) {
        // The old source can encode until replaceTrack completes. Sample now without
        // delaying startup protection or the next replacement on this queue.
        binding.startup = new StartupFrames(previous ? binding.sender : undefined);
        this.observeStartup(owner, binding);
      }
      if (source.kind === "video" && owner.profile) await this.applyVideoProfile(owner, binding, owner.profile);
    } finally {
      if (isolated) {
        if (!retained) stopSenderVideoTrack(next);
        if ((retained || !this.ownsSender(owner, binding)) && previous !== next && previous !== binding.encoded?.track) stopSenderVideoTrack(previous);
      }
    }
  }

  private async applyAudioBitrate(owner: OutgoingBinding, binding: SenderBinding): Promise<void> {
    if (!this.ownsSender(owner, binding)) return;
    const sender = binding.sender;
    const parameters = sender.getParameters();
    if (!parameters.encodings.length) return;
    try { await waitForConnectionOperation(binding.lifetime.signal, () => configureAudioSender(sender, owner.audioBitrate!)); }
    catch (error) { if (this.ownsSender(owner, binding)) debugError("webrtc", "audio-bitrate-failed", error, { ...this.options.identity, flowId: owner.id }); }
  }

  private addSender(owner: OutgoingBinding, source: MediaStreamTrack, codec?: BrowserVideoCodecPreference, allowPool = true): SenderBinding {
    const video = owner.kind === "screen" && source.kind === "video";
    const profile = owner.profile;
    const layered = !!this.options.canReceiveVideoLayers;
    const pooled = video && allowPool && !layered && profile && this.options.videoPool && supportsBrowserEncoding();
    const encodings = video && profile ? screenShareEncodings(profile, source.getSettings(), layered, owner.fixedVideoCodec)
      : layered ? [{ rid: "q", scaleResolutionDownBy: 2 }, { rid: "h", scaleResolutionDownBy: 1 }] : [{}];
    if (!layered) delete encodings[0].rid;
    // A strict first offer must not negotiate an alternative before sender readback.
    const lockedCodec = video && codec?.strict ? codec.primary : undefined;
    const switchable = video && codec && !lockedCodec && !owner.fixedVideoCodec
      ? switchableCodecPreferences(codec.primary) : undefined;
    if (switchable) for (const encoding of encodings) Object.assign(encoding, { codec: switchable[0] });
    const track = video ? this.cloneVideo(owner, source) : source;
    let binding: SenderBinding | undefined;
    try {
      // If the first m-section is rejected, Chromium cannot move RTCP mux
      // onto the bundled data channel. Keep an independent, silent RTP section.
      if (owner.kind === "screen" && codec?.strict && !this.pc.localDescription && !this.pc.remoteDescription
        && !this.pc.getTransceivers().length) {
        this.pc.addTransceiver("audio", { direction: "inactive" });
      }
      const transceiver = this.pc.addTransceiver(track, { direction: "sendonly", streams: [owner.stream],
        ...(video ? { sendEncodings: encodings } : {}) });
      const sender = transceiver.sender;
      const actual = (switchable || pooled) ? sender.getParameters().encodings as Array<RTCRtpEncodingParameters & { codec?: RTCRtpCodec }> : undefined;
      const codecSelection = !!(!lockedCodec && actual && codec && actual.length === encodings.length && actual.every(e => e.codec && matchesVideoCodec(e.codec, codec.primary)));
      binding = { sender, transceiver, source, codecSelection, lockedCodec,
        initialCodec: codecSelection ? codec : undefined, lifetime: new AbortController(),
        ...(video && profile ? { capture: { track, profile } } : {}) };
      let offered: RTCRtpCodec[] | undefined;
      if (switchable && codecSelection) transceiver.setCodecPreferences(switchable);
      else if (video && codec) {
        offered = applyVideoCodecPreference(transceiver, codec);
        if (!offered) {
          if (lockedCodec) throw new UnsupportedVideoCodec("video_codec_unsupported");
          throw new Error("video_codec_unsupported");
        }
      }
      const selectedCodec = actual?.[0]?.codec;
      // With no encoding readback, only claim the stream if a pooled format is possible.
      if (pooled && (!offered || offered.some(supportsPoolCodec)) && (!selectedCodec || supportsPoolCodec(selectedCodec))) {
        // Attach synchronously while the encoded stream is still claimable.
        const active = binding;
        try {
          binding.encoded = new BrowserEncodingOutput(sender, () => {
            if (this.ownsSender(owner, active)) this.retireOutput(owner);
          }, { flowId: owner.id });
        } catch (error) {
          this.removeSender(binding);
          binding = undefined;
          debugError("webrtc", "encoding-pool-attach-failed", error, { ...this.options.identity, flowId: owner.id });
          return this.addSender(owner, source, codec, false);
        }
        binding.encoded.setPaused(owner.paused);
        this.attachPool(owner, binding);
      }
      if (video && profile) {
        const added = binding;
        if (added.pooled?.carrierScale() === undefined && needsStartupVideoProfile(profile)) added.startup = new StartupFrames();
        this.enqueue(() => this.applyVideoProfile(owner, added, profile));
      }
      return binding;
    } catch (error) {
      if (binding) this.removeSender(binding);
      else if (video) stopSenderVideoTrack(track);
      throw error;
    }
  }

  /** Pool handoffs use the same queue as SDP, without turning a failed handoff into a pair failure. */
  private senderOperation<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const turn = this.operations;
    const work = turn.then(operation);
    this.operations = work.then(() => {}, () => {});
    // Only the wait for a turn is cancellable here. Once started, the sender owns its write and its errors.
    return signal ? waitForConnectionOperation(signal, () => turn).then(() => work) : work;
  }

  private attachPool(owner: OutgoingBinding, binding: SenderBinding): BrowserPooledSender | null | undefined {
    const encoded = binding.encoded, pool = this.options.videoPool;
    if (!encoded || !pool || !owner.profile) return;
    const source = binding.source, sender = binding.sender;
    let member: BrowserPooledSender | null = null;
    const owns = () => this.ownsSender(owner, binding) && binding.source === source && binding.pooled === member;
    const requestKey = () => this.senderOperation(async () => {
      if (!owns()) return;
      const request = sender.setParameters as (parameters: RTCRtpSendParameters,
        options: { encodingOptions: Array<{ keyFrame: boolean }> }) => Promise<void>;
      await waitForConnectionOperation(binding.lifetime.signal,
        () => request.call(sender, sender.getParameters(), { encodingOptions: [{ keyFrame: true }] }));
    });
    member = pool.create(source, sender, this.pc, owner.profile, encoded,
      () => this.senderOperation(async () => {
        if (!owns()) return false;
        const previous = sender.track!;
        const previousScale = previous === encoded.track
          ? Math.max(1, (previous.getSettings?.().width ?? BROWSER_CARRIER_SIZE) / BROWSER_CARRIER_SIZE)
          : undefined;
        const captureProfile = owner.profile!;
        const useCarrier = member?.carrierScale() !== undefined;
        const next = useCarrier ? encoded.track
          : previous === encoded.track ? this.cloneVideo(owner, source) : previous;
        // A pause can end and resume while the carrier is being configured.
        // Keep the ordinary source's progress off the temporary track until the handoff settles.
        const previousStartup = useCarrier && previous !== next ? binding.startup : undefined;
        if (previousStartup) finishStartup(binding);
        let parametersApplied = false;
        try {
          next.enabled = !owner.paused;
          if (next !== encoded.track && !owner.fixedVideoCodec) await waitForConnectionOperation(binding.lifetime.signal, () => applyVideoCaptureProfile(next, captureProfile));
          if (!owns()) return false;
          if (next !== previous) {
            await replaceSenderTrack(binding, next);
            owner.limitation = undefined;
          }
          const nextScale = member?.carrierScale();
          const nextStartup = nextScale === undefined && !!binding.startup;
          const applied = await waitForConnectionOperation(binding.lifetime.signal,
            () => configureVideoSender(sender, owner.profile!, nextScale, nextStartup));
          parametersApplied = true;
          if (applied.mismatches.length) throw new Error("capture_quality_unsupported");
          if (!owns()) return false;
          if (next.readyState === "ended") throw new Error("Replacement video track ended");
          binding.capture = next !== encoded.track && next !== binding.source ? { track: next, profile: captureProfile } : undefined;
          if (previous !== next && previous !== encoded.track) stopSenderVideoTrack(previous);
          owner.metrics = undefined;
          return true;
        } catch (error) {
          if (owns() && (sender.track !== previous || parametersApplied)) {
            try {
              binding.capture = undefined;
              if (sender.track !== previous) await replaceSenderTrack(binding, previous);
              if (owns() && parametersApplied) {
                const startup = previousScale === undefined && !!(previousStartup ?? binding.startup);
                const restored = await waitForConnectionOperation(binding.lifetime.signal,
                  () => configureVideoSender(sender, owner.profile!, previousScale, startup));
                if (restored.mismatches.length) throw new Error("capture_quality_unsupported");
              }
            } catch { if (owns()) this.retireOutput(owner); }
          }
          if (owns()) debugError("webrtc", "pooled-carrier-failed", error, { ...this.options.identity, flowId: owner.id });
          return false;
        } finally {
          if (previousStartup && owns() && sender.track === previous) {
            binding.startup = previousStartup;
            this.observeStartup(owner, binding);
          }
          if (next !== encoded.track && next !== previous && (!owns() || sender.track !== next)) stopSenderVideoTrack(next);
          if (!owns() && previous !== encoded.track) stopSenderVideoTrack(previous);
        }
      }), requestKey, () => { if (owns()) this.retireOutput(owner); },
      () => !!owner.editing || !!binding.queuedProfile);
    binding.pooled = member;
    if (!member) encoded.passthrough(requestKey);
    member?.setPaused(owner.paused);
    return member;
  }

  private setPaused(owner: OutgoingBinding, paused: boolean): void {
    if (owner.paused === paused) return;
    owner.paused = paused;
    // A limited window covers only time the copy was sent.
    owner.limitation = undefined;
    for (const sender of owner.senders) {
      interruptProgress(sender);
      if (sender.sender.track && sender.sender.track !== sender.source) sender.sender.track.enabled = !paused;
      this.observeStartup(owner, sender);
      sender.encoded?.setPaused(paused);
      sender.pooled?.setPaused(paused);
      this.enqueue(() => this.applyPaused(owner, sender));
    }
  }

  private async applyPaused(owner: OutgoingBinding, binding: SenderBinding): Promise<void> {
    if (!this.ownsSender(owner, binding)) return;
    const sender = binding.sender;
    // A returning voice must not resume its former microphone while replaceTrack is pending.
    const paused = owner.paused || !!(owner.voice && owner.replacement && !owner.replacement.includes(binding.source));
    binding.encoded?.setPaused(paused);
    binding.pooled?.setPaused(paused);
    if (sender.track && sender.track !== binding.source) sender.track.enabled = !paused;
    try {
      const parameters = sender.getParameters();
      if (owner.voice && paused && !parameters.encodings.length) throw new Error("Voice pause has no encoding");
      // An App repeats in every answer the layer states of the first offer it read, and the browser applies them.
      // Compare with what the sender says now: that old pause must not outlast the resume.
      if (parameters.encodings.every(encoding => (encoding.active ?? true) !== paused)) return;
      for (const encoding of parameters.encodings) encoding.active = !paused;
      if (owner.voice && paused) owner.pausingVoice = true;
      await waitForConnectionOperation(binding.lifetime.signal, () => sender.setParameters(parameters));
    } catch (error) {
      if (!this.ownsSender(owner, binding)) return;
      debugError("webrtc", "sender-pause-failed", error, { ...this.options.identity, flowId: owner.id });
      if (owner.voice && paused && owner.paused) this.retireOutput(owner);
    } finally { owner.pausingVoice = false; }
  }

  private async applySenderCaptureProfile(owner: OutgoingBinding, binding: SenderBinding, profile: VideoSenderProfile, restoring = false): Promise<void> {
    const track = binding.sender.track;
    if (owner.fixedVideoCodec || !track || track === binding.source || track === binding.encoded?.track) return;
    if (binding.capture?.track === track && sameCaptureCeiling(binding.capture.profile, profile)) return;
    try {
      await waitForConnectionOperation(binding.lifetime.signal, () => applyVideoCaptureProfile(track, profile));
      if (binding.sender.track === track) binding.capture = { track, profile };
    } catch (error) {
      // A clone may have accepted the edit before its sender refused it. The old
      // output profile alone cannot restore that track on the next refresh.
      if (restoring && binding.capture?.track === track && binding.sender.track === track && this.ownsSender(owner, binding)) {
        debugError("webrtc", "quality-rollback-failed", error, { ...this.options.identity, flowId: owner.id });
        this.retireOutput(owner);
      }
      binding.capture = undefined;
      throw error;
    }
  }

  private async applyVideoProfile(owner: OutgoingBinding, binding: SenderBinding, profile: VideoSenderProfile): Promise<void> {
    const current = () => this.ownsSender(owner, binding);
    // An offered picture already has sendEncodings. replaceSource applies the
    // latest profile once the receiver asks for the track.
    if (!current() || !binding.sender.track) return;
    const sender = binding.sender;
    const layers = sender.getParameters().encodings.length;
    if (!layers) return;
    try {
      // Automatic projection owns no applied-setting acknowledgement. Pool
      // completion may need a carrier handoff on this same sender queue.
      void binding.pooled?.updateProfile(profile).catch(error => {
        if (current()) debugError("webrtc", "video-quality-failed", error, { ...this.options.identity, flowId: owner.id });
      });
      await this.applySenderCaptureProfile(owner, binding, profile);
      if (!current()) return;
      if (!owner.fixedVideoCodec && sender.track && sender.track !== binding.encoded?.track) {
        binding.attemptedSize = senderSize(binding, profile, layers);
      }
      const applied = await waitForConnectionOperation(binding.lifetime.signal,
        () => configureVideoSender(sender, profile, binding.pooled?.carrierScale(), !!binding.startup,
          owner.fixedVideoCodec ? null : binding.source));
      if (current() && applied.mismatches.length) {
        debugEvent("webrtc", "video-quality-mismatch", { ...this.options.identity, flowId: owner.id, parameters: applied.mismatches });
      }
    } catch (error) {
      if (current()) debugError("webrtc", "video-quality-failed", error, { ...this.options.identity, flowId: owner.id });
    }
  }

  private observeStartup(owner: OutgoingBinding, binding: SenderBinding): void {
    const pending = binding.startup;
    if (!pending) return;
    if (owner.paused) {
      pending.stopObserving();
      return;
    }
    if (pending.observer || !this.stableSenders?.has(binding)) return;
    const startup = pending.observer = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    startup.signal.addEventListener("abort", () => {
      clearTimeout(timer);
      clearTimeout(deadline);
      binding.source.removeEventListener("ended", ended);
      track?.removeEventListener("ended", ended);
    }, { once: true });
    const track = binding.sender.track;
    const ended = () => finishStartup(binding);
    binding.source.addEventListener("ended", ended, { once: true });
    track?.addEventListener("ended", ended, { once: true });
    if (binding.source.readyState === "ended" || track?.readyState === "ended") return ended();
    const release = (decision?: ReturnType<typeof screenStartupSample>) => {
      void this.senderOperation(async () => {
        if (startup.signal.aborted || !this.ownsSender(owner, binding)) return;
        if (decision) debugEvent("webrtc", "screen-startup", decision);
        finishStartup(binding);
        if (owner.profile) await this.applyVideoProfile(owner, binding, owner.profile);
      });
    };
    const expired = () => release(screenStartupSample(binding.sender, "deadline"));
    // Switching to balanced can restart initial drops while the target is
    // rising. The deadline survives pause and runs even if getStats stalls.
    const observe = () => {
      if (pending.releaseBy !== undefined && deadline === undefined) {
        const remaining = pending.releaseBy - performance.now();
        if (remaining <= 0) return expired();
        deadline = setTimeout(expired, remaining);
      }
      timer = setTimeout(sample, STARTUP_FRAME_SAMPLE_MS);
    };
    const sample = async () => {
      const progress = this.senderProgress(owner.id);
      const report = await waitForConnectionOperation(startup.signal,
        () => pending.read(binding.sender, startup.signal)).catch(() => undefined);
      if (startup.signal.aborted || !this.ownsSender(owner, binding)) return;
      if (report) {
        // A carrier handoff can still roll back to this track.
        if (binding.sender.track !== track) return observe();
        if (owner.fixedVideoCodec || this.options.canReceiveVideoLayers || owner.profile?.degradationPreference !== "balanced") return release();
        const row = videoOutbound(report, false);
        if (!row || row.active === false) return release();
        const ceiling = owner.profile.maxBitrate;
        const low = lowStartupTarget(report, ceiling, row);
        if (low && pending.releaseBy !== undefined) return observe();
        if (low) pending.releaseBy = performance.now() + STARTUP_TARGET_WAIT_MS;
        // The sender may have stopped and resumed while getStats was pending.
        // Only seed the ordinary copy watch within the same uninterrupted run.
        if (progress && binding.progress === progress) debugScreenProgress(binding.sender, binding.source, report);
        const decision = screenStartupSample(binding.sender, low ? "low-target" : "release", row, ceiling);
        if (!low) return release(decision);
        debugEvent("webrtc", "screen-startup", decision);
      }
      observe();
    };
    const connected = () => {
      if (this.pc.connectionState !== "connected") return;
      this.pc.removeEventListener("connectionstatechange", connected);
      observe();
    };
    this.pc.addEventListener("connectionstatechange", connected, { signal: startup.signal });
    connected();
  }

  // Neither a departed viewer nor an output that already ended and was reported rolls back the source for everyone else.
  private handleEditFailure(owner: OutgoingBinding, error: unknown): void {
    if (owner.failed) return;
    if (this.sending.get(owner.id) !== owner && error instanceof DOMException && error.name === "AbortError") return;
    throw error;
  }

  /** An explicit source edit shares the negotiation queue, but cannot fail the pair. */
  async configureVideo(id: string, settings: VideoSenderProfile, restoring = false): Promise<void> {
    const owner = this.sending.get(id);
    if (!owner || owner.failed) return;
    const profile = { ...settings, displaySource: owner.profile?.displaySource };
    owner.editing = (owner.editing ?? 0) + 1;
    let wrote = false;
    try {
      const bindings = await this.senderOperation(async () => {
        if (!this.owns(owner) || owner.failed) return [];
        return owner.senders.filter(binding => binding.source.kind === "video" && binding.sender.getParameters().encodings.length);
      }, owner.lifetime.signal);
      // A producer replacement commits through configureCarrier on the sender
      // queue. Await its acceptance outside that queue, then apply transport caps.
      await Promise.all(bindings.map(binding => binding.pooled?.updateProfile(profile)));
      await this.senderOperation(async () => {
        if (!this.owns(owner) || owner.failed) return;
        for (const binding of bindings) if (this.ownsSender(owner, binding) && binding.sender.track) {
          binding.attemptedSize = undefined;
          await this.applySenderCaptureProfile(owner, binding, profile, restoring);
          if (!this.ownsSender(owner, binding)) continue;
          const applied = await waitForConnectionOperation(binding.lifetime.signal,
            () => configureVideoSender(binding.sender, profile, binding.pooled?.carrierScale(), !!binding.startup, binding.source));
          // A successful write can be clamped, or a later sender can refuse
          // the edit. Keep the committed profile until every readback agrees.
          if (this.ownsSender(owner, binding)) wrote = true;
          if (applied.mismatches.length) throw new Error("capture_quality_unsupported");
        }
        if (this.owns(owner)) {
          owner.profile = profile;
          owner.refreshProfile = false;
        }
      }, owner.lifetime.signal);
    } catch (error) {
      if (wrote && this.owns(owner)) owner.refreshProfile = true;
      this.handleEditFailure(owner, error);
    } finally {
      owner.editing--;
    }
  }

  configureVideoCodec(id: string, family: SenderVideoCodec, vp8Fallback?: boolean, strict?: boolean, source?: AbortSignal): Promise<SenderCodecOutcome[]> {
    const owner = this.sending.get(id);
    if (!owner) return Promise.resolve([]);
    const manual = strict ?? owner.codec?.strict;
    // A rejected output has no live sender to edit. A new choice will attach
    // one when the publication commits and refreshes the flow.
    if (owner.unsupported) return Promise.resolve(manual && family === owner.unsupported ? ["refused"] : []);
    const allowVp8 = !manual && family === "h264" && (vp8Fallback ?? owner.codec?.vp8Fallback);
    return Promise.all(owner.senders.filter(binding => binding.source.kind === "video").map(async (binding): Promise<SenderCodecOutcome> => {
      // A source replacement can retain the sender and its media section.
      const signal = source ? anySignal([source, binding.lifetime.signal]) : binding.lifetime.signal;
      if (signal.aborted) return "unavailable";
      if (binding.lockedCodec) {
        if (binding.lockedCodec === family || (allowVp8 && binding.lockedCodec === "vp8")) return "applied";
        if (!await this.negotiateVideoCodecs(owner, binding, binding.lockedCodec, signal)) {
          return signal.aborted ? "unavailable" : "refused";
        }
      }
      if (!binding.codecSelection) return "refused";
      // Auto returns to a negotiated compatible format. A refused live edit keeps its working encoding.
      const negotiated = binding.sender.getParameters().codecs;
      const floor = allowVp8
        ? floorVideoCodecs(family).find(candidate => negotiated.some(codec => matchesVideoCodec(codec, candidate))) ?? family
        : family;
      return this.changeCodec(owner, binding, floor, signal);
    }));
  }

  /** A manual first offer named only one family. Keep it sending while the same
   *  section negotiates alternatives. The answer needs the sender queue too. */
  private async negotiateVideoCodecs(owner: OutgoingBinding, binding: SenderBinding, current: SenderVideoCodec, signal: AbortSignal): Promise<boolean> {
    const preferences = switchableCodecPreferences(current);
    if (!preferences || owner.fixedVideoCodec && !binding.relayEdit || !this.stableSenders?.has(binding)) return false;
    try {
      if (await this.changeCodec(owner, binding, current, signal) !== "applied") return false;
      const exchange = await this.senderOperation(async () => {
        if (signal.aborted || !this.ownsSender(owner, binding) || !this.stableSenders?.has(binding) ||
            this.pc.signalingState !== "stable" || this.pendingOffer || this.localOfferFailed) return;
        const senders = new Set([...this.sending.values()].flatMap(output => output.senders));
        const tracks = this.outgoingTracks();
        binding.transceiver.setCodecPreferences(preferences);
        try {
          await this.writeLocalOffer();
        } catch (error) {
          if (this.ownsSender(owner, binding)) applyVideoCodecPreference(binding.transceiver, manualVideoCodecPreference(current));
          throw error;
        }
        if (this.closed) return;
        const answer = new Promise<boolean>(answered => this.sendDescription(senders, tracks, { answered }));
        return { answer };
      }, signal);
      if (!exchange) return false;
      // A publisher can cancel a timed-out edit. A relay already follows a committed
      // decision. While the offer waits for replay, the working section stays in use.
      const waiting = binding.relayEdit ? signal : anySignal([signal, AbortSignal.timeout(SCREEN_PREPARE_MS)]);
      const accepted = await waitForConnectionOperation(waiting, () => exchange.answer);
      if (!accepted || signal.aborted || !this.ownsSender(owner, binding) || !this.stableSenders?.has(binding)) return false;
      const codecs = binding.sender.getParameters().codecs;
      if (!codecs.some(codec => matchesVideoCodec(codec, current))) return false;
      // The relay keeps its old lock until the target parameter has been read back.
      if (!binding.relayEdit) binding.lockedCodec = undefined;
      binding.codecSelection = true;
      return true;
    } catch (error) {
      if (!signal.aborted) debugError("webrtc", "codec-offer-failed", error, { ...this.options.identity, flowId: owner.id });
      return false;
    }
  }

  /** Moves one sender to a family its section negotiated, through the pool where one may encode for it. */
  private async changeCodec(owner: OutgoingBinding, binding: SenderBinding, target: SenderVideoCodec, signal: AbortSignal): Promise<SenderCodecOutcome> {
    const apply = () => this.senderOperation(async (): Promise<SenderCodecOutcome> => {
      if (signal.aborted || !this.ownsSender(owner, binding)) return "unavailable";
      const result = await changeSenderCodec(binding.sender, target, signal);
      if (result === "applied") binding.initialCodec = undefined;
      return result;
    }, signal).catch((error): SenderCodecOutcome => {
      if (signal.aborted && error === signal.reason) return "unavailable";
      throw error;
    });
    if (!binding.pooled) return apply();
    try {
      return await binding.pooled.changeCodec(apply, target);
    } catch {
      return "unavailable";
    }
  }

  configureAudio(id: string, bitrate: number): Promise<void> {
    const owner = this.sending.get(id);
    if (!owner || owner.failed) return Promise.resolve();
    return this.senderOperation(async () => {
      if (!this.owns(owner) || owner.failed) return;
      for (const binding of owner.senders) if (binding.source.kind === "audio" && binding.sender.getParameters().encodings.length) {
        await waitForConnectionOperation(binding.lifetime.signal,
          () => configureAudioSender(binding.sender, bitrate));
      }
      if (this.owns(owner)) owner.audioBitrate = bitrate;
    }, owner.lifetime.signal).catch(error => this.handleEditFailure(owner, error));
  }

  private removeSender(binding: SenderBinding): void {
    const { sender, transceiver, encoded, pooled } = binding;
    finishStartup(binding);
    binding.lifetime.abort();
    encoded?.setPaused(true);
    binding.pooled = undefined;
    pooled?.dispose();
    if (binding.source.kind === "video" && sender.track !== binding.source && sender.track !== encoded?.track) stopSenderVideoTrack(sender.track);
    encoded?.dispose();
    this.stableSenders?.delete(binding);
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
    // A rejected section can lose its MID after the browser has already
    // stopped it. Assigning a direction then throws InvalidStateError.
    if (transceiver.currentDirection === "stopped" || transceiver.direction === "stopped") {
      this.pendingStop.delete(transceiver);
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

  private retryOffer(): void {
    if (!this.localOfferFailed && ![...this.sending.values()].some(output => !output.failed && output.rejectedTracks)) return;
    this.localOfferFailed = false;
    for (const output of this.sending.values()) output.rejectedTracks = undefined;
    this.offer();
  }

  private async writeLocalOffer(): Promise<void> {
    const signal = this.lifetime.signal;
    const offer = preferOpusStereoReceive(await waitForConnectionOperation(signal, () => this.pc.createOffer()));
    await waitForConnectionOperation(signal, () => this.pc.setLocalDescription({ ...offer, sdp: normalizeVideoOfferSdp(offer.sdp!) }));
  }

  private offer(renamed?: OutgoingBinding): void {
    const previousAnswer = this.answer;
    this.enqueue(async () => {
      // A peer offer already in the queue may have carried the new voice name in our answer.
      if (renamed && this.answer !== previousAnswer && this.answer?.tracks?.some(track =>
        track.flowId === renamed.id && track.streamId === renamed.stream.id)) return;
      if (this.localOfferFailed || this.pc.signalingState !== "stable" || this.pendingOffer) return;
      const senders = new Set([...this.sending.values()].flatMap(output => output.senders));
      const tracks = this.outgoingTracks();
      const channel = this.channel, bulk = this.bulk, input = this.input;
      try {
        // Agree on bundled RTP extension IDs before the two peers can race
        // audio-only and video-only offers. No track is sent or requested.
        if (!this.pc.localDescription && !this.pc.remoteDescription && (channel || bulk || this.input)
          && !this.pc.getTransceivers().length) {
          this.pc.addTransceiver(initialBundleKind(), { direction: "inactive" });
        }
        await this.writeLocalOffer();
      } catch (error) {
        if (!this.stableSenders || this.pendingOffer || this.pc.signalingState !== "stable"
          || this.closed || ["failed", "closed"].includes(this.pc.connectionState)) throw error;
        this.localOfferFailed = true;
        const reverted: string[] = [];
        for (const output of this.sending.values()) {
          const rejected = output.senders.filter(binding => senders.has(binding) && !this.stableSenders!.has(binding));
          if (!rejected.length) continue;
          reverted.push(output.id);
          this.rejectSenders(output, rejected);
        }
        debugError("webrtc", "local-offer-failed", error, { ...this.options.identity, flows: reverted });
        if ((this.channel && this.channel !== channel) || (this.bulk && this.bulk !== bulk)
          || (!this.pc.sctp && this.input !== input && this.input?.readyState === "connecting")
          || [...this.sending.values()].some(output => output.senders.some(binding => !senders.has(binding)))) this.retryOffer();
        return;
      }
      if (!this.closed) this.sendDescription(senders, tracks);
    }, () => ({ operation: "local-offer", flows: [...this.sending.keys()] }));
  }

  private confirmSenders(senders: ReadonlySet<SenderBinding>): void {
    const confirmed = this.stableSenders;
    // An exchange that leaves a sender's section sending confirms it. One confirmed before, which its receiver then
    // stops taking, stays confirmed: it sends nothing until it is taken again.
    this.stableSenders = new Set([...this.sending.values()].flatMap(output => output.senders).filter(binding => senders.has(binding)
      && (sectionSends(binding.transceiver) || (binding.transceiver.currentDirection === "inactive" && confirmed?.has(binding)))));
    // An answer can stop a rejected transceiver and remove it from getTransceivers(). Its binding still holds it.
    for (const owner of this.sending.values()) {
      // The receiver may leave and return to the same track between two samples.
      if (owner.limitation && sendingPicture(owner)?.sender.track !== owner.limitation.track) owner.limitation = undefined;
      for (const sender of owner.senders) if (!sectionSends(sender.transceiver)) interruptProgress(sender);
      const first = owner.senders.find(binding => binding.lockedCodec && senders.has(binding) && !confirmed?.has(binding));
      if (first?.lockedCodec) {
        // A stopped section alone cannot tell us why the receiver declined it.
        const stopped = first.transceiver.currentDirection === "stopped" || !first.sender.track;
        const codecs = stopped ? [] : first.sender.getParameters().codecs;
        if (!lockedCodecPreferences(first.lockedCodec, codecs)) {
          this.retireOutput(owner, first.lockedCodec, codecs.length ? "remote" : "unconfirmed");
          continue;
        }
      }
      // A rejected Auto edit falls back on its own video section after the
      // answer settles. Rejecting the whole output here would retire its sound.
      const rejected = owner.senders.filter(binding => senders.has(binding) &&
        binding.transceiver.currentDirection === "stopped" && !binding.relayEdit);
      if (rejected.length) this.rejectSenders(owner, rejected);
    }
    for (const owner of this.sending.values()) for (const sender of owner.senders) if (this.stableSenders.has(sender)) {
      const initial = sender.initialCodec;
      if (initial) {
        this.enqueue(async () => {
          // A successful live edit supersedes the first offer even before
          // the publisher commits the choice across all of its senders.
          if (!this.ownsSender(owner, sender) || sender.initialCodec !== initial) return;
          sender.initialCodec = undefined;
          let result = await changeSenderCodec(sender.sender, initial.primary, sender.lifetime.signal);
          // A switchable answer can include manual formats beside VP8 after dropping H264.
          if (result === "not-negotiated" && initial.vp8Fallback && this.ownsSender(owner, sender)) {
            result = await changeSenderCodec(sender.sender, "vp8", sender.lifetime.signal);
          }
          if (result !== "applied" && this.ownsSender(owner, sender)) {
            this.rejectSenders(owner, [sender]);
          }
        });
      }
      if (sender.source.kind === "audio") this.enqueue(() => this.applyAudioBitrate(owner, sender));
      if (sender.source.kind === "video" && owner.profile) {
        this.enqueue(() => this.applyVideoProfile(owner, sender, owner.profile!));
        this.observeStartup(owner, sender);
      }
      this.enqueue(() => this.applyPaused(owner, sender));
    }
  }

  remoteStreamState(flowId: string, stream: MediaStream): "withdrawn" | "updating" | "current" {
    if (this.remoteIds.get(stream.id) !== flowId) return "withdrawn";
    return this.applyingRemote || this.receiving.get(stream.id) !== stream ? "updating" : "current";
  }

  hasRemoteStream(flowId: string, stream: MediaStream): boolean {
    return this.remoteStreamState(flowId, stream) === "current";
  }

  // A probe may finish between the removal and addition of tracks in SRD.
  // Recheck its owner against the settled bindings, only on success.
  afterRemoteTracks(check: () => void): void {
    if (this.closed) return;
    if (this.applyingRemote) this.applyingRemote.push(check);
    else check();
  }

  frameBaseline(flowId: string): ReadonlyMap<string, number | null> | null {
    return this.frameBaselines.get(flowId) ?? null;
  }

  signal(payload: ChannelSignal): void {
    if (this.closed) return;
    const description = !payload.resync && payload.description ? withoutUnusedAudioRids(payload.description) : undefined;
    const candidate = !payload.resync && !description && !payload.picture ? payload.candidate : undefined;
    const applyDescription = description ? receiveRemoteDescription(this.pc, description) : undefined;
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
        const stopped = stoppedSections(description);
        const stoppedTracks = stopped.size ? new Set(this.pc.getTransceivers().flatMap(({ mid, receiver }) =>
          mid && stopped.has(mid) ? receiver.track : [])) : undefined;
        let beforeApply: Promise<RTCStatsReport> | undefined;
        const sample = () => beforeApply ??= sampleRtcStats(this.pc);
        this.retainReceiverStats(this.receiverBindings(remoteIds, stoppedTracks), sample);
        const flows = new Set(remoteIds.values());
        const added = [...flows].filter(id => !this.frameBaselines.has(id));
        if (added.length) {
          // Before the first video receiver there are no decoded counters to carry over.
          let baseline: ReadonlyMap<string, number | null> | null = new Map();
          if (this.pc.getReceivers().some(receiver => receiver.track.kind === "video")) {
            try {
              const report = await waitForConnectionOperation(this.lifetime.signal, sample);
              baseline = new Map(decodedVideoFrameSamples(report).map(({ id, framesDecoded }) => [id, framesDecoded]));
            } catch { baseline = null; } // Unknown counters require fresh progress.
            if (this.closed) return;
          }
          for (const id of added) this.frameBaselines.set(id, baseline);
        }
        this.remoteIds = remoteIds;
        // SRD can remove a stream's old video before adding its replacement.
        const pending: Array<() => void> = [];
        this.applyingRemote = pending;
        operation = "set-remote-description";
        try {
          if (stoppedTracks) this.freeTracks(stoppedTracks);
          await waitForConnectionOperation(this.lifetime.signal,
            () => applyDescription(keepSendingVideo(description, this.pc, this.stableSenders)));
        } finally { this.applyingRemote = undefined; }
        operation = "apply-remote-tracks";
        if (this.closed) return;
        if (description.type === "answer") {
          this.confirmSenders(offered!.senders);
          this.stopPendingTransceivers();
          const sdp = offered!.payload.description?.sdp;
          if (sdp) this.replayCandidates?.(sdp, "answered");
        }
        if (description.type === "offer" || description.type === "answer") {
          this.pendingOffer = null;
          offered?.answered?.(description.type === "answer");
        }
        const promoted = oldPicture && remoteIds.get(oldPicture.streamId) === oldPicture.flowId;
        // Native announces withdrawal in its offers. Its answers can also confirm a committed stream.
        if (oldPicture && (description.type === "answer" ? promoted
          : oldPicture.streamId !== picture?.streamId || oldPicture.exchangeId !== picture?.exchangeId)) {
          this.remotePicture = undefined;
          this.options.pictureRemoved?.(oldPicture, promoted ? this.receiving.get(oldPicture.streamId) : undefined);
        }
        const retired = new Set(previousIds.values());
        for (const [streamId, stream] of this.receiving) {
          const flowId = this.remoteIds.get(streamId);
          if (flowId) {
            retired.delete(flowId);
            this.options.receive(flowId, stream);
          } else if (!stream.getTracks().some(track => this.pc.getReceivers().some(receiver => receiver.track === track))) this.receiving.delete(streamId);
        }
        for (const id of this.frameBaselines.keys()) if (!flows.has(id)) this.frameBaselines.delete(id);
        // A flow can survive while its new MSID still awaits ontrack.
        for (const id of retired) this.options.retire?.(id);
        for (const check of pending) check();
        for (const candidate of this.candidates.splice(0)) await this.addCandidate(candidate);
        if (description.type === "offer") {
          // Only sections associated by the remote offer can appear in our answer.
          // Rolled-back and newly added streams belong to the next offer.
          const senders = new Set([...this.sending.values()].flatMap(output => output.senders
            .filter(({ transceiver }) => transceiver.mid !== null)));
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
          if (!this.closed) {
            this.confirmSenders(senders);
            this.stopPendingTransceivers();
            this.sendDescription(senders, tracks, { exchangeId: payload.exchangeId, picture: accepted });
          }
          this.offerChangedTracks(tracks, senders);
        } else this.offerChangedTracks(offered!.payload.tracks!, offered!.senders);
        if (!this.closed) this.recordNegotiation(description.type, payload);
      } else if (candidate) {
        // A colliding offer can reuse the current ICE generation. Keep trickle for its accepted sections.
        if (this.ignoreOffer && !currentCandidateGeneration(this.pc, candidate)) {
          debugRemoteTrickle(this.pc, candidate, candidate.origin, "ignoredGlare");
        } else if (this.pc.remoteDescription) await this.addCandidate(candidate);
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
      for (const output of this.sending.values()) if (output.failed || output.unsupported) this.reportOutputFailure(output);
      this.options.send({ resync: true });
      if (this.pendingOffer) this.resendOffer();
      else if (this.replayCandidates && this.pc.localDescription?.type === "answer" && this.answer) {
        // A lost answer can still be requested by a duplicate offer.
        this.replayDescription(this.answer);
      } else if (this.pc.localDescription?.sdp) {
        this.replayCandidates?.(this.pc.localDescription.sdp, "flush");
      }
    });
  }

  // Only the remote signaling socket returned. Its resync asks for a pending offer.
  replayIce(replay: ReplayCandidates): void {
    this.enqueue(async () => {
      this.replayCandidates = replay;
      if (this.pendingOffer) return;
      const local = this.pc.localDescription;
      // A colliding offer can leave the peer ignoring ICE until our answer arrives.
      if (local?.type === "answer" && this.answer) this.replayDescription(this.answer, true);
      else if (local?.sdp) replay(local.sdp, "flush");
    });
  }

  private resendOffer(): void {
    if (this.pendingOffer) this.replayDescription(this.pendingOffer.payload);
  }

  private replayDescription(payload: ChannelSignal, completed = false): void {
    // SDP completes its original exchange; only current flow bindings may travel with it.
    const current = this.outgoingTracks();
    this.options.send({ ...payload,
      tracks: payload.tracks?.filter(track => current.some(value => value.flowId === track.flowId && value.streamId === track.streamId)) });
    if (payload.description?.sdp) this.replayCandidates?.(payload.description.sdp, completed ? "flush" : "pending");
  }

  private outgoingTracks(answer?: ReadonlySet<SenderBinding>): NonNullable<ChannelSignal["tracks"]> {
    return [...this.sending].filter(([, output]) => !output.failed && output.senders.some(binding => !answer || answer.has(binding)))
      .map(([flowId, output]) => ({ flowId, streamId: output.stream.id }));
  }

  private offerChangedTracks(tracks: NonNullable<ChannelSignal["tracks"]>, senders: ReadonlySet<SenderBinding>): void {
    // Screen audio can join an already negotiated video stream without changing its manifest.
    for (const output of this.sending.values()) {
      if (!output.failed && output.senders.some(binding => !senders.has(binding))) return this.offer();
    }
    const current = this.outgoingTracks();
    if (current.length !== tracks.length || current.some(track => !tracks.some(previous =>
      previous.flowId === track.flowId && previous.streamId === track.streamId))) this.offer();
  }

  private sendDescription(senders: ReadonlySet<SenderBinding>, tracks: NonNullable<ChannelSignal["tracks"]>, {
    exchangeId = crypto.randomUUID(), picture, answered,
  }: { exchangeId?: string; picture?: PictureSignal; answered?: (accepted: boolean) => void } = {}): void {
    const description = this.pc.localDescription;
    if (!description || (description.type !== "offer" && description.type !== "answer")) return answered?.(false);
    const payload = { exchangeId, ...(picture && {picture}), description: { type: description.type, sdp: description.sdp }, tracks };
    if (description.type === "offer") this.pendingOffer = { payload, senders, answered };
    else if (description.type === "answer") this.answer = payload;
    this.replayDescription(payload, description.type === "answer");
  }

  private enqueue(action: () => Promise<void>, context?: () => object): void {
    this.operations = this.operations.then(async () => { if (!this.closed) await action(); })
      .catch(error => { if (!this.closed) { debugError("webrtc", "negotiation-failed", error, { ...this.options.identity, ...context?.() }); this.fail(); } });
  }

  /** Takes out received tracks that are about to end. A video still showing an ended track paints a black frame; without
   *  the track it stays on the last one, as with a withdrawn remote track. */
  private freeTracks(stopped?: ReadonlySet<MediaStreamTrack>): void {
    for (const stream of this.receiving.values()) for (const track of stream.getTracks()) {
      if (!stopped || stopped.has(track)) stream.removeTrack(track);
    }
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
    for (const owner of this.sending.values()) {
      owner.lifetime.abort();
      for (const binding of owner.senders) this.removeSender(binding);
    }
    this.freeTracks();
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
  private drainQueued = false;
  private readonly pending = new Set<{
    data: LaneData; size: number; labels?: readonly string[];
    resolve: () => void; reject: (error: unknown) => void;
  }>();
  readonly maxFrameBytes: number;

  constructor(private kind: "control" | "chunk") {
    this.maxFrameBytes = kind === "chunk" ? BULK_FRAME_BYTES : CONTROL_FRAME_BYTES;
  }
  canQueue(): boolean {
    return !this.closed && this.channel?.readyState !== "closing" && this.channel?.readyState !== "closed";
  }
  install(channel: RTCDataChannel): void {
    this.channel = channel;
    channel.bufferedAmountLowThreshold = DATA_SEND_BUFFER_BYTES / 2;
    channel.addEventListener("open", this.drain);
    channel.addEventListener("bufferedamountlow", this.drain);
    channel.addEventListener("closing", this.close);
    this.drain();
  }
  send(data: LaneData, labels?: readonly string[], control?: ControlAdmission): Promise<void> {
    const size = typeof data === "string" ? new TextEncoder().encode(data).length
      : "next_frame" in data ? this.maxFrameBytes : data.byteLength;
    if (size > this.maxFrameBytes) return Promise.reject(new Error(this.kind === "control" ? "control_frame_too_large" : "file_frame_too_large"));
    if (this.closed) return Promise.reject(new Error("data_channel_unavailable"));
    if (this.kind === "control" && this.pending.size >= (control?.cancel ? CANCEL_QUEUE_FRAMES : CONTROL_QUEUE_FRAMES)) {
      if (control) control.busy = true;
      return Promise.reject(new Error("data_channel_busy"));
    }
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
    // One projection may withdraw several scopes. Finish all drops before sending a sibling.
    if (this.pending.size && !this.drainQueued) {
      this.drainQueued = true;
      queueMicrotask(() => { this.drainQueued = false; this.drain(); });
    }
  }
  private drain = (): void => {
    const channel = this.channel;
    if (this.drainQueued || channel?.readyState !== "open" || this.resume !== undefined) return;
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
