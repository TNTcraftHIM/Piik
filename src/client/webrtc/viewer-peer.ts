import { applyPlaybackBufferTarget, validatePlaybackBufferTarget, type PlaybackBufferStatus } from "./receiver-buffer-target";
import type { CopyKey } from "../ui/copy";
import { RemoteInputChannel } from "./remote-input-channel";
import type { IceConfig, SignalPayload } from "../../shared/protocol";
import { debugError } from "../lib/debug";
import { observeDebugConnection } from "../lib/debug-webrtc";
import { waitForConnectionOperation } from "./connection-operation";
import {
  EMPTY_METRICS,
  type PeerSnapshot,
} from "../types";
import {
  collectConnectionMetrics,
  createStatsAccumulator,
  decodedVideoFrameSamples,
  type StatsAccumulator,
} from "./stats";
import { preferScreenAudioStereo } from "./opus-receive-sdp";
import { requireReceivingVideo, VideoReceiveRejectedError } from "./video-codec";
import { observeDecodedFrameProof } from "../media/decoded-frame-proof";
import {
  addRemoteIceCandidate,
  iceServersWithNatPrediction,
  natPredictionSurveyUrls,
  NatPredictionCandidateEmitter,
} from "./nat-prediction";

export const VIEWER_MAX_PENDING_CANDIDATES = 64;
export const VIEWER_MAX_AUTOMATIC_RECOVERY_REQUESTS = 2;
export const VIEWER_INITIAL_CONNECTION_TIMEOUT_MS = 15_000;
export const VIEWER_AUTOMATIC_RECOVERY_TIMEOUT_MS = 3_000;
type PeerIceConfig = Pick<RTCConfiguration, "iceServers"> & {
  natPredictionStunUrls?: readonly string[];
};
type SignalCandidate = Extract<
  SignalPayload,
  { kind: "candidate" }
>["candidate"];

export interface ViewerPeerEvents {
  onPlaybackBufferStatus?: (status: PlaybackBufferStatus) => void;
  sendSignal: (peerId: string, payload: SignalPayload) => boolean;
  sendRestartRequest: (
    peerId: string,
    connectionId: string,
    rebuild: boolean,
  ) => boolean;
  onStream: (stream: MediaStream) => void;
  onUpdate: (snapshot: PeerSnapshot) => void;
  onFirstDecodedFrame?: (connectionId: string) => boolean;
  onRecoveryExhausted?: (
    parentPeerId: string,
    connectionId: string,
  ) => boolean;
}

export interface ViewerPeerOptions {
  playbackBufferTargetMs?: number | null;
  natPredictionEnabled?: boolean;
  recoveryOwner?: "viewer" | "route";
  recoveryBudget?: ViewerRecoveryBudget;
}

// Physical replacement does not make an unreachable parent healthy again.
export interface ViewerRecoveryBudget {
  requests: number;
  exhaustedReported: boolean;
}

export function createViewerRecoveryBudget(): ViewerRecoveryBudget {
  return { requests: 0, exhaustedReported: false };
}

export interface ViewerMediaPeer {
  setPlaybackBufferTarget?(target: number | null): PlaybackBufferStatus;
  getPlaybackBufferStatus?(): PlaybackBufferStatus;
  getRemoteInput?(): RTCDataChannel | null;
  acceptSignal(parentPeerId: string, payload: SignalPayload): Promise<void>;
  updateIceConfig(iceConfig: IceConfig): void;
  requestRecovery(rebuild?: boolean): boolean;
  isRecovering(): boolean;
  hasConnection(): boolean;
  hasConnectionId(connectionId: string): boolean;
  getConnectionIdentity(): {
    parentPeerId: string;
    connectionId: string;
  } | null;
  isConnected(): boolean;
  stopDecodedFrameProof(): void;
  activatePreparedRoute(): void;
  dispose(): void;
}

export class ViewerPeer implements ViewerMediaPeer {
  private playbackBufferTargetMs: number | null;
  private playbackBufferStatus: PlaybackBufferStatus = null;
  private readonly remoteInput = new RemoteInputChannel(() => this.emit());
  getRemoteInput(): RTCDataChannel | null { return this.remoteInput.current; }
  private connection: RTCPeerConnection | null = null;
  private connectionLifetime: AbortController | null = null;
  private releaseDebug: (() => void) | null = null;
  private connectionId: string | null = null;
  private parentPeerId: string | null = null;
  private remoteStream = new MediaStream();
  private pendingByConnection = new Map<
    string,
    SignalCandidate[]
  >();
  private statsAccumulator: StatsAccumulator = createStatsAccumulator();
  private statsTimer: number | null = null;
  private statsInFlightConnection: RTCPeerConnection | null = null;
  private stopDecodedFrameObserver: (() => void) | null = null;
  private disconnectTimer: number | null = null;
  private initialConnectionTimer: number | null = null;
  private recoveryTimer: number | null = null;
  private readonly recoveryBudget: ViewerRecoveryBudget;
  private disposed = false;
  private currentIceConfig: PeerIceConfig;
  private localIceCandidates: NatPredictionCandidateEmitter | null = null;
  private snapshot: PeerSnapshot | null = null;
  private descriptionTail: Promise<void> = Promise.resolve();
  private readonly natPredictionEnabled: boolean;
  private recoveryOwner: "viewer" | "route";

  constructor(
    iceConfig: PeerIceConfig,
    private readonly events: ViewerPeerEvents,
    options: ViewerPeerOptions = {},
  ) {
    this.playbackBufferTargetMs = options.playbackBufferTargetMs ?? null;
    this.currentIceConfig = iceConfig;
    this.natPredictionEnabled = options.natPredictionEnabled ?? false;
    this.recoveryOwner = options.recoveryOwner ?? "viewer";
    this.recoveryBudget = options.recoveryBudget ?? createViewerRecoveryBudget();
  }

  setPlaybackBufferTarget(target: number | null): PlaybackBufferStatus {
    validatePlaybackBufferTarget(target);
    this.playbackBufferTargetMs = target;
    return this.applyPlaybackBuffer();
  }
  getPlaybackBufferStatus(): PlaybackBufferStatus { return this.playbackBufferStatus; }
  private applyPlaybackBuffer(): PlaybackBufferStatus {
    const status = applyPlaybackBufferTarget(this.connection?.getReceivers() ?? [], this.playbackBufferTargetMs);
    this.playbackBufferStatus = status;
    this.events.onPlaybackBufferStatus?.(status);
    return status;
  }

  async acceptSignal(
    parentPeerId: string,
    payload: SignalPayload,
  ): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (payload.kind === "punch") {
      if (payload.punch.phase === "prepare") this.events.sendSignal(parentPeerId, {
        kind: "punch", connectionId: payload.connectionId, punch: { phase: "ready" },
      });
      return;
    }
    if (payload.kind === "description") {
      if (payload.description.type !== "offer") {
        return;
      }
      if (
        !this.connection ||
        this.connectionId !== payload.connectionId ||
        this.parentPeerId !== parentPeerId
      ) {
        try {
          this.replaceConnection(parentPeerId, payload.connectionId);
        } catch (error) {
          this.failOffer(error, parentPeerId, payload.connectionId);
          return;
        }
      }
      const connection = this.connection;
      if (!connection) {
        return;
      }
      return this.enqueueDescription(() =>
        this.acceptDescription(parentPeerId, connection, payload),
      );
    }
    await this.acceptCandidate(parentPeerId, payload);
  }

  updateIceConfig(iceConfig: IceConfig): void {
    this.currentIceConfig = iceConfig;
    if (!this.connection) {
      return;
    }
    try {
      this.connection.setConfiguration({
        iceServers: iceServersWithNatPrediction(
          iceConfig.iceServers,
          this.natPredictionEnabled,
          iceConfig.natPredictionStunUrls,
        ),
      });
      this.localIceCandidates?.setSurveyUrls(
        natPredictionSurveyUrls(
          iceConfig.iceServers,
          iceConfig.natPredictionStunUrls,
        ),
      );
    } catch (error) {
      this.setError(error, "host.fail.connection");
    }
  }

  requestRecovery(rebuild = false): boolean {
    if (
      this.recoveryOwner !== "viewer" ||
      this.recoveryTimer !== null ||
      !this.connection ||
      !this.connectionId ||
      !this.parentPeerId
    ) {
      return false;
    }
    const sent = this.events.sendRestartRequest(
      this.parentPeerId,
      this.connectionId,
      rebuild,
    );
    if (sent) {
      this.clearInitialConnectionTimer();
      this.recoveryBudget.exhaustedReported = false;
      this.recoveryBudget.requests = Math.max(
        this.recoveryBudget.requests,
        rebuild ? VIEWER_MAX_AUTOMATIC_RECOVERY_REQUESTS : 1,
      );
      this.scheduleRecoveryDeadline();
    }
    return sent;
  }

  isRecovering(): boolean {
    return this.recoveryTimer !== null;
  }

  hasConnection(): boolean {
    return this.connection !== null;
  }

  hasConnectionId(connectionId: string): boolean {
    return this.connectionId === connectionId;
  }

  getConnectionIdentity(): {
    parentPeerId: string;
    connectionId: string;
  } | null {
    return this.parentPeerId && this.connectionId
      ? { parentPeerId: this.parentPeerId, connectionId: this.connectionId }
      : null;
  }

  isConnected(): boolean {
    return this.connection?.connectionState === "connected";
  }

  stopDecodedFrameProof(): void {
    this.stopDecodedFrameObserver?.();
    this.stopDecodedFrameObserver = null;
  }

  activatePreparedRoute(): void {
    if (this.recoveryOwner === "viewer") {
      return;
    }
    this.recoveryOwner = "viewer";
    if (this.connection) {
      this.handleConnectionState(this.connection.connectionState);
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.disposeConnection();
    this.pendingByConnection.clear();
  }

  private replaceConnection(parentPeerId: string, connectionId: string): void {
    const parentChanged =
      this.parentPeerId !== null && this.parentPeerId !== parentPeerId;
    this.disposeConnection();
    if (parentChanged) {
      this.resetAutomaticRecovery();
    }
    this.parentPeerId = parentPeerId;
    this.connectionId = connectionId;
    this.descriptionTail = Promise.resolve();
    this.remoteStream = new MediaStream();
    this.statsAccumulator = createStatsAccumulator();

    const connection = new RTCPeerConnection({
      iceServers: iceServersWithNatPrediction(
        this.currentIceConfig.iceServers,
        this.natPredictionEnabled,
        this.currentIceConfig.natPredictionStunUrls,
      ),
    });
    this.releaseDebug = observeDebugConnection(connection, { connectionId, parentPeerId, role: "receive" });
    const localIceCandidates = new NatPredictionCandidateEmitter(
      this.natPredictionEnabled,
      (candidate) => {
        if (this.connection !== connection) {
          return;
        }
        this.events.sendSignal(parentPeerId, {
          kind: "candidate",
          connectionId,
          candidate,
        });
      },
      natPredictionSurveyUrls(
        this.currentIceConfig.iceServers,
        this.currentIceConfig.natPredictionStunUrls,
      ),
    );
    this.connection = connection;
    this.remoteInput.attach(connection);
    const lifetime = this.connectionLifetime = new AbortController();
    this.localIceCandidates = localIceCandidates;
    this.snapshot = {
      peerId: parentPeerId,
      connectionId,
      connectionState: connection.connectionState,
      iceConnectionState: connection.iceConnectionState,
      metrics: { ...EMPTY_METRICS },
      error: null,
    };

    connection.addEventListener("icecandidate", (event) => {
      if (this.connection !== connection) {
        return;
      }
      localIceCandidates.add(event.candidate);
    });
    connection.addEventListener("icegatheringstatechange", () => {
      if (
        this.connection === connection &&
        connection.iceGatheringState === "complete"
      ) {
        localIceCandidates.gatheringComplete();
      }
    });
    connection.addEventListener("track", (event) => {
      if (this.connection !== connection) {
        return;
      }
      // Browsers may associate audio and video with different stream objects.
      // Keep one Peer-owned stream so a late audio track cannot replace the
      // already-presented video stream.
      if (!this.remoteStream.getTrackById(event.track.id)) {
        this.remoteStream.addTrack(event.track);
        if (event.track.kind === "video") event.track.addEventListener("ended", () => {
          if (!this.isCurrentConnection(connection, connectionId) ||
              this.remoteStream.getVideoTracks().some(track => track.readyState === "live")) return;
          this.stopDecodedFrameProof();
          this.reportRecoveryExhausted();
        }, { once: true, signal: lifetime.signal });
      }
      this.applyPlaybackBuffer();
      this.events.onStream(this.remoteStream);
    });
    connection.addEventListener("connectionstatechange", () => {
      if (this.connection !== connection) {
        return;
      }
      this.handleConnectionState(connection.connectionState);
      this.emit();
    });
    connection.addEventListener("iceconnectionstatechange", () => {
      if (this.connection === connection) {
        this.emit();
      }
    });

    this.statsTimer = window.setInterval(() => {
      void this.updateStats(connection, connectionId);
    }, 2_000);
    if (this.events.onFirstDecodedFrame) {
      this.stopDecodedFrameObserver = observeDecodedFrameProof({
        readFramesDecoded: async () => {
          const track = this.remoteStream.getVideoTracks()[0];
          const samples = decodedVideoFrameSamples(
            await this.waitForOperation(connection, () => connection.getStats()),
            track ? { trackIdentifier: track.id } : null,
          );
          return track || samples.length === 1 ? samples : [];
        },
        owns: () => this.isCurrentConnection(connection, connectionId),
        onProof: () => connection.connectionState === "connected" &&
          (this.events.onFirstDecodedFrame?.(connectionId) ?? true),
      });
    }
    this.emit();
  }

  private enqueueDescription(work: () => Promise<void>): Promise<void> {
    const result = this.descriptionTail.then(work, work);
    this.descriptionTail = result.catch(() => undefined);
    return result;
  }

  private async acceptDescription(
    parentPeerId: string,
    connection: RTCPeerConnection,
    payload: Extract<SignalPayload, { kind: "description" }>,
  ): Promise<void> {
    const connectionId = payload.connectionId;
    try {
      await this.waitForOperation(connection, () => connection.setRemoteDescription(payload.description));
      if (!this.isCurrentConnection(connection, connectionId)) {
        return;
      }
      await this.flushCandidates(connection, connectionId);
      if (!this.isCurrentConnection(connection, connectionId)) {
        return;
      }
      const answer = preferScreenAudioStereo(await this.waitForOperation(connection, () => connection.createAnswer()));
      if (!this.isCurrentConnection(connection, connectionId)) {
        return;
      }
      requireReceivingVideo(payload.description, answer);
      if (this.snapshot) this.snapshot = { ...this.snapshot, error: null };
      await this.waitForOperation(connection, () => connection.setLocalDescription(answer));
      if (!this.isCurrentConnection(connection, connectionId)) {
        return;
      }
      if (!connection.localDescription) {
        throw new Error("Local description was not created");
      }
      if (!this.events.sendSignal(parentPeerId, {
        kind: "description",
        connectionId,
        description: {
          type: "answer",
          sdp: connection.localDescription.sdp,
        },
      })) {
        throw new Error("signal send rejected");
      }
      this.clearRecoveryTimer();
      this.scheduleInitialConnectionDeadline(connection, connectionId);
    } catch (error) {
      if (!this.isCurrentConnection(connection, connectionId)) {
        return;
      }
      this.failOffer(error, parentPeerId, connectionId);
    }
  }

  private failOffer(error: unknown, parentPeerId: string, connectionId: string): void {
    this.setError(error, error instanceof VideoReceiveRejectedError
      ? "viewer.msg.videoRejected" : "host.fail.connection");
    if (
      this.recoveryOwner === "viewer" &&
      !this.recoveryBudget.exhaustedReported &&
      this.recoveryBudget.requests < VIEWER_MAX_AUTOMATIC_RECOVERY_REQUESTS &&
      this.events.sendRestartRequest(parentPeerId, connectionId, true)
    ) {
      this.recoveryBudget.requests = VIEWER_MAX_AUTOMATIC_RECOVERY_REQUESTS;
      this.scheduleRecoveryDeadline();
    } else {
      this.reportRecoveryExhausted();
    }
  }

  private async acceptCandidate(
    parentPeerId: string,
    payload: Extract<SignalPayload, { kind: "candidate" }>,
  ): Promise<void> {
    if (
      !this.connection ||
      this.parentPeerId !== parentPeerId ||
      this.connectionId !== payload.connectionId ||
      !this.connection.remoteDescription
    ) {
      this.queueCandidate(payload.connectionId, payload.candidate);
      return;
    }
    const connection = this.connection;
    const connectionId = payload.connectionId;
    try {
      await this.waitForOperation(connection, () => addRemoteIceCandidate(connection, payload.candidate));
    } catch (error) {
      if (this.isCurrentConnection(connection, connectionId)) {
        this.setError(error, "host.fail.connection");
      }
    }
  }

  private handleConnectionState(state: RTCPeerConnectionState): void {
    if (state === "connected") {
      this.clearDisconnectTimer();
      this.clearInitialConnectionTimer();
      this.resetAutomaticRecovery();
      return;
    }
    if (this.recoveryOwner === "route") {
      this.clearDisconnectTimer();
      if (state === "failed") {
        this.reportRecoveryExhausted();
      }
      return;
    }
    if (state === "failed") {
      this.clearDisconnectTimer();
      this.attemptAutomaticRecovery();
      return;
    }
    if (state === "disconnected" && this.disconnectTimer === null) {
      this.disconnectTimer = window.setTimeout(() => {
        this.disconnectTimer = null;
        if (this.connection?.connectionState === "disconnected") {
          this.attemptAutomaticRecovery();
        }
      }, 3_000);
    }
  }

  private attemptAutomaticRecovery(): void {
    this.clearInitialConnectionTimer();
    if (
      this.disposed ||
      this.recoveryTimer !== null ||
      this.recoveryBudget.exhaustedReported ||
      this.connection?.connectionState === "connected" ||
      !this.connectionId ||
      !this.parentPeerId
    ) {
      return;
    }
    if (this.recoveryBudget.requests >= VIEWER_MAX_AUTOMATIC_RECOVERY_REQUESTS) {
      this.reportRecoveryExhausted();
      return;
    }
    const rebuild = this.recoveryBudget.requests > 0;
    if (
      !this.events.sendRestartRequest(
        this.parentPeerId,
        this.connectionId,
        rebuild,
      )
    ) {
      this.reportRecoveryExhausted();
      return;
    }
    this.recoveryBudget.requests += 1;
    this.scheduleRecoveryDeadline();
  }

  private scheduleInitialConnectionDeadline(
    connection: RTCPeerConnection,
    connectionId: string,
  ): void {
    if (
      this.recoveryOwner !== "viewer" ||
      !this.isCurrentConnection(connection, connectionId)
    ) {
      return;
    }
    this.clearInitialConnectionTimer();
    if (connection.connectionState === "connected") {
      return;
    }
    const timer = window.setTimeout(() => {
      if (this.initialConnectionTimer !== timer) {
        return;
      }
      this.initialConnectionTimer = null;
      if (
        this.isCurrentConnection(connection, connectionId) &&
        connection.connectionState !== "connected"
      ) {
        this.attemptAutomaticRecovery();
      }
    }, VIEWER_INITIAL_CONNECTION_TIMEOUT_MS);
    this.initialConnectionTimer = timer;
  }

  private scheduleRecoveryDeadline(): void {
    this.clearRecoveryTimer();
    this.recoveryTimer = window.setTimeout(() => {
      this.recoveryTimer = null;
      if (this.connection?.connectionState !== "connected") {
        this.attemptAutomaticRecovery();
      }
      this.emit();
    }, VIEWER_AUTOMATIC_RECOVERY_TIMEOUT_MS);
  }

  private reportRecoveryExhausted(): void {
    if (
      this.recoveryBudget.exhaustedReported ||
      !this.parentPeerId ||
      !this.connectionId
    ) {
      return;
    }
    this.clearRecoveryTimer();
    const reported =
      this.events.onRecoveryExhausted?.(
        this.parentPeerId,
        this.connectionId,
      ) ?? true;
    if (reported) {
      this.recoveryBudget.exhaustedReported = true;
    } else {
      this.scheduleRecoveryDeadline();
    }
  }

  private resetAutomaticRecovery(): void {
    this.clearRecoveryTimer();
    this.recoveryBudget.requests = 0;
    this.recoveryBudget.exhaustedReported = false;
  }

  private queueCandidate(
    connectionId: string,
    candidate: SignalCandidate,
  ): void {
    let queue = this.pendingByConnection.get(connectionId);
    if (!queue) {
      if (this.pendingByConnection.size >= 2) {
        const oldestKey = this.pendingByConnection.keys().next().value as
          | string
          | undefined;
        if (oldestKey) {
          this.pendingByConnection.delete(oldestKey);
        }
      }
      queue = [];
      this.pendingByConnection.set(connectionId, queue);
    }
    if (queue.length < VIEWER_MAX_PENDING_CANDIDATES) {
      queue.push(candidate);
    }
  }

  private async flushCandidates(
    connection: RTCPeerConnection,
    connectionId: string,
  ): Promise<void> {
    if (!this.isCurrentConnection(connection, connectionId)) {
      return;
    }
    const candidates = this.pendingByConnection.get(connectionId) ?? [];
    this.pendingByConnection.delete(connectionId);
    for (const candidate of candidates) {
      await this.waitForOperation(connection, () => addRemoteIceCandidate(connection, candidate));
      if (!this.isCurrentConnection(connection, connectionId)) {
        return;
      }
    }
  }

  private async updateStats(
    connection: RTCPeerConnection,
    connectionId: string,
  ): Promise<void> {
    if (!this.isCurrentConnection(connection, connectionId)) {
      return;
    }
    if (this.statsInFlightConnection === connection) {
      return;
    }
    this.statsInFlightConnection = connection;
    const statsAccumulator = this.statsAccumulator;
    try {
      const metrics = await this.waitForOperation(connection, () => collectConnectionMetrics(
        connection,
        "receive",
        statsAccumulator,
      ));
      if (!this.isCurrentConnection(connection, connectionId)) {
        return;
      }
      if (this.snapshot) {
        this.snapshot = { ...this.snapshot, metrics };
        this.emit();
      }
    } catch {
      // Stats are observational and must never disrupt a healthy media path.
    } finally {
      if (this.statsInFlightConnection === connection) {
        this.statsInFlightConnection = null;
      }
    }
  }

  private waitForOperation<T>(connection: RTCPeerConnection, operation: () => Promise<T>): Promise<T> {
    const lifetime = this.connectionLifetime;
    if (this.connection !== connection || !lifetime) {
      return Promise.reject(new DOMException("Retired Viewer connection", "AbortError"));
    }
    return waitForConnectionOperation(lifetime.signal, operation);
  }

  private isCurrentConnection(
    connection: RTCPeerConnection,
    connectionId: string,
  ): boolean {
    return (
      !this.disposed &&
      this.connection === connection &&
      this.connectionId === connectionId
    );
  }

  private setError(error: unknown, key: CopyKey): void {
    debugError("webrtc", "receiver-failed", error, { connectionId: this.connectionId, reason: key });
    if (!this.snapshot) {
      return;
    }
    this.snapshot = { ...this.snapshot, error: { key } };
    this.emit();
  }

  private emit(): void {
    if (this.disposed || !this.connection || !this.snapshot) {
      return;
    }
    this.snapshot = {
      ...this.snapshot,
      connectionState: this.connection.connectionState,
      iceConnectionState: this.connection.iceConnectionState,
    };
    this.events.onUpdate({
      ...this.snapshot,
      metrics: { ...this.snapshot.metrics },
    });
  }

  private clearDisconnectTimer(): void {
    if (this.disconnectTimer !== null) {
      window.clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }
  }

  private clearRecoveryTimer(): void {
    if (this.recoveryTimer !== null) {
      window.clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
  }

  private clearInitialConnectionTimer(): void {
    if (this.initialConnectionTimer !== null) {
      window.clearTimeout(this.initialConnectionTimer);
      this.initialConnectionTimer = null;
    }
  }

  private disposeConnection(): void {
    this.releaseDebug?.();
    this.releaseDebug = null;
    this.remoteInput.dispose();
    this.clearDisconnectTimer();
    this.clearInitialConnectionTimer();
    this.clearRecoveryTimer();
    this.stopDecodedFrameProof();
    if (this.statsTimer !== null) {
      window.clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    this.localIceCandidates?.discard();
    this.localIceCandidates = null;
    this.connectionLifetime?.abort();
    this.connectionLifetime = null;
    this.connection?.close();
    this.connection = null;
    this.applyPlaybackBuffer();
    this.connectionId = null;
    this.parentPeerId = null;
    this.snapshot = null;
  }
}
