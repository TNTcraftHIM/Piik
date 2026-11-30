import { applyPlaybackBufferTarget, validatePlaybackBufferTarget, type PlaybackBufferStatus } from "../webrtc/receiver-buffer-target";
import type { SfuSignalMessage } from "../../shared/protocol";
import { RemoteInputChannel } from "../webrtc/remote-input-channel";
import type { ConnectionMetrics } from "../types";
import { debugRtcFailure, debugRtcStats } from "../lib/debug-webrtc";
import {
  collectConnectionMetricsFromReport,
  createStatsAccumulator,
  decodedVideoFrameSamples,
} from "../webrtc/stats";
import { preferScreenAudioStereo } from "../webrtc/opus-receive-sdp";
import { requireReceivingVideo, VideoReceiveRejectedError } from "../webrtc/video-codec";
import { observeDecodedFrameProof } from "../media/decoded-frame-proof";
import { SfuPeer, type SfuConnectionConfig } from "./peer";

interface SubscriberEvents {
  onPlaybackBufferStatus?: (status: PlaybackBufferStatus) => void;
  onInputChanged?: () => void;
  send: (message: SfuSignalMessage) => boolean;
  onStream: (stream: MediaStream | null) => void;
  onVideoAvailability?: (available: boolean) => void;
  onStats?: (metrics: ConnectionMetrics) => void;
  onFirstDecodedFrame?: () => boolean;
  onState?: (state: "connected" | "reconnecting") => void;
  onDisconnected?: (failure?: "VIDEO_REJECTED") => void;
}

interface SubscribedTrack {
  track: MediaStreamTrack;
  receiver: RTCRtpReceiver;
  onEnded: () => void;
}

export class SfuSubscriber {
  private readonly remoteInput = new RemoteInputChannel(() => this.events.onInputChanged?.());
  getRemoteInput(): RTCDataChannel | null { return this.remoteInput.current; }
  private peer: SfuPeer | null = null;
  private video: SubscribedTrack | null = null;
  private audio: SubscribedTrack | null = null;
  private readonly stream = new MediaStream();
  private active = false;
  private closed = false;
  private restartPending = false;
  private streamEmitted = false;
  private stats = createStatsAccumulator();
  private statsInFlight: typeof this.stats | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private proofMode: "fresh" | "progress" | null = null;
  private stopProof: (() => void) | null = null;

  private playbackBufferTargetMs: number | null = null;
  private playbackBufferStatus: PlaybackBufferStatus = null;
  constructor(private readonly events: SubscriberEvents) {}
  setPlaybackBufferTarget(target: number | null): PlaybackBufferStatus {
    validatePlaybackBufferTarget(target);
    this.playbackBufferTargetMs = target;
    return this.applyPlaybackBuffer();
  }
  getPlaybackBufferStatus(): PlaybackBufferStatus { return this.playbackBufferStatus; }
  private applyPlaybackBuffer(): PlaybackBufferStatus {
    const status = applyPlaybackBufferTarget([this.video, this.audio].flatMap(track => track ? [track.receiver] : []), this.playbackBufferTargetMs);
    this.playbackBufferStatus = status;
    this.events.onPlaybackBufferStatus?.(status);
    return status;
  }

  async connect(config: SfuConnectionConfig): Promise<boolean> {
    if (this.peer || this.closed)
      throw new Error("SFU subscriber cannot be connected twice");
    this.peer = new SfuPeer(config, {
      send: this.events.send,
      onTrack: (event) => this.addTrack(event),
      onState: (state) => {
        if (state === "failed") this.fail();
        else if (state === "connected") {
          this.restartPending = false;
          this.events.onState?.("connected");
          this.startProof();
        } else if (state === "disconnected") this.reconnect();
      },
    });
    this.remoteInput.attach(this.peer.pc);
    return true;
  }

  updateConfig(config: SfuConnectionConfig): void {
    this.peer?.updateConfig(config);
  }

  isConnected(): boolean { return this.peer?.pc.connectionState === "connected"; }

  // Reauthentication cannot establish whether a lost offer/answer was applied.
  // Retire that exact subscription through the route owner; do not replay SDP.
  resync(): void {
    if (this.restartPending) this.fail();
  }

  async acceptSignal(message: SfuSignalMessage): Promise<void> {
    const peer = this.peer;
    if (!peer) return;
    try {
      await peer.acceptSignal(message, async (description) => {
        if (description.type !== "offer")
          throw new Error("SFU subscriber expected an offer");
        await peer.waitForOperation(() => peer.pc.setRemoteDescription(description));
        if (this.peer !== peer) return;
        const answer = preferScreenAudioStereo(await peer.waitForOperation(() => peer.pc.createAnswer()));
        requireReceivingVideo(description, answer);
        await peer.sendDescription(answer);
        if (peer.pc.connectionState === "connected") this.restartPending = false;
      });
    } catch (error) {
      if (this.peer === peer) this.fail(error instanceof VideoReceiveRejectedError ? "VIDEO_REJECTED" : undefined);
    }
  }

  activate(): boolean {
    if (!this.peer || this.closed) return false;
    if (this.active) return true;
    this.active = true;
    this.statsTimer = setInterval(() => void this.updateStats(), 2_000);
    this.emitStream();
    this.startProof();
    return true;
  }

  deactivate(): boolean {
    void this.disconnect();
    return true;
  }

  reconnect(): boolean {
    if (
      !this.active ||
      this.restartPending || !this.peer
    )
      return false;
    const sent = this.peer.send({ kind: "subscribe" });
    // An unsent manual request cannot retire media that is still connected.
    // A disconnected transport still needs reconciliation after signaling returns.
    if (sent || this.peer.pc.connectionState !== "connected") {
      this.restartPending = true;
      this.events.onState?.("reconnecting");
    }
    return sent;
  }

  armDecodedFrameProof(requireProgress = false): void {
    this.proofMode = requireProgress ? "progress" : "fresh";
    this.startProof();
  }

  stopDecodedFrameProof(): void {
    this.proofMode = null;
    this.stopProof?.();
    this.stopProof = null;
  }

  async disconnect(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.remoteInput.dispose();
    this.active = false;
    const peer = this.peer;
    this.peer = null;
    peer?.close();
    this.stopDecodedFrameProof();
    if (this.statsTimer !== null) clearInterval(this.statsTimer);
    this.statsTimer = null;
    const hadVideo = this.video !== null;
    this.detach(this.video);
    this.detach(this.audio);
    this.video = null;
    this.audio = null;
    this.applyPlaybackBuffer();
    this.stats = createStatsAccumulator();
    if (hadVideo) this.events.onVideoAvailability?.(false);
    if (this.streamEmitted) this.events.onStream(null);
    this.streamEmitted = false;
  }

  private fail(failure?: "VIDEO_REJECTED"): void {
    if (this.closed) return;
    void this.disconnect();
    this.events.onDisconnected?.(failure);
  }

  private addTrack({ track, receiver }: RTCTrackEvent): void {
    if (track.kind !== "video" && track.kind !== "audio") return;
    const isVideo = track.kind === "video";
    const previous = isVideo ? this.video : this.audio;
    if (previous?.track === track) return;
    this.detach(previous);
    const subscribed: SubscribedTrack = {
      track,
      receiver,
      onEnded: () => {
        if ((isVideo ? this.video : this.audio) !== subscribed) return;
        this.detach(subscribed);
        if (isVideo) {
          this.video = null;
          this.stopProof?.();
          this.stopProof = null;
          this.events.onVideoAvailability?.(false);
        } else this.audio = null;
        this.applyPlaybackBuffer();
        this.stats = createStatsAccumulator();
        this.emitStream();
      },
    };
    track.addEventListener("ended", subscribed.onEnded, { once: true });
    this.stream.addTrack(track);
    if (isVideo) this.video = subscribed;
    else this.audio = subscribed;
    this.applyPlaybackBuffer();
    this.stats = createStatsAccumulator();
    this.emitStream();
    if (isVideo) {
      this.events.onVideoAvailability?.(true);
      this.startProof();
    }
  }

  private detach(subscribed: SubscribedTrack | null): void {
    if (!subscribed) return;
    subscribed.track.removeEventListener("ended", subscribed.onEnded);
    this.stream.removeTrack(subscribed.track);
  }

  private emitStream(): void {
    if (!this.active || !this.video) return;
    this.streamEmitted = true;
    this.events.onStream(this.stream);
  }

  private startProof(): void {
    this.stopProof?.();
    this.stopProof = null;
    const peer = this.peer;
    const video = this.video;
    const mode = this.proofMode;
    if (!peer || !video || !mode || !this.active) return;
    this.stopProof = observeDecodedFrameProof({
      readFramesDecoded: async () =>
        decodedVideoFrameSamples(await video.receiver.getStats()),
      owns: () =>
        this.peer === peer &&
        this.active &&
        this.video === video &&
        this.proofMode === mode,
      requireProgress: mode === "progress",
      onProof: () => {
        if (!this.isConnected()) return false;
        const accepted = this.events.onFirstDecodedFrame?.() ?? true;
        if (accepted) {
          this.proofMode = null;
          this.stopProof = null;
        }
        return accepted;
      },
    });
  }

  private async updateStats(): Promise<void> {
    const peer = this.peer;
    const video = this.video;
    const stats = this.stats;
    if (!peer || !this.active) return;
    if (!video || this.statsInFlight === stats) return;
    this.statsInFlight = stats;
    try {
      const report = await peer.pc.getStats();
      debugRtcStats(peer.pc, report);
      if (this.peer !== peer || this.video !== video || this.stats !== stats)
        return;
      const metrics = collectConnectionMetricsFromReport(
        report,
        "receive",
        stats,
      );
      this.events.onStats?.(metrics);
    } catch (error) {
      debugRtcFailure(peer.pc, error);
    } finally {
      if (this.statsInFlight === stats) this.statsInFlight = null;
    }
  }
}
