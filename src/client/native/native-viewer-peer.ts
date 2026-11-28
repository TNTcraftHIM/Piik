import { validatePlaybackBufferTarget, type PlaybackBufferStatus } from "../webrtc/receiver-buffer-target";
import type { IceConfig, SignalPayload } from "../../shared/protocol";
import { parse, parsePayloads } from "sdp-transform";
import { observeDecodedFrameProof } from "../media/decoded-frame-proof";
import { EMPTY_METRICS, type PeerSnapshot } from "../types";
import {
  createStatsAccumulator,
  type StatsAccumulator,
} from "../webrtc/stats";
import {
  type ViewerMediaPeer,
  VIEWER_AUTOMATIC_RECOVERY_TIMEOUT_MS,
  VIEWER_INITIAL_CONNECTION_TIMEOUT_MS,
  VIEWER_MAX_AUTOMATIC_RECOVERY_REQUESTS,
  VIEWER_MAX_PENDING_CANDIDATES,
  ViewerPeer,
  type ViewerPeerEvents,
  type ViewerPeerOptions,
  type ViewerRecoveryBudget,
  createViewerRecoveryBudget,
} from "../webrtc/viewer-peer";
import {
  iceServersWithNatPrediction,
  isNativeNatSurveyCandidate,
  NatPredictionCandidateEmitter,
  natPredictionSurveyUrls,
  type SignalCandidate,
} from "../webrtc/nat-prediction";
import { NativeClient } from "./client";
import { NativeMediaBridge } from "./media-bridge";
import { nativeRelayCapacity, type NativeClientEvent, type NativeVideoCodec } from "./wire";
import { NativePunchReceiver, punchIceConfig } from "./native-punch";


export interface NativeViewerSource {
  client: NativeClient;
  sessionId: string;
  connectionId: string;
  generation: number;
  codec: NativeVideoCodec;
}

type PeerIceConfig = Pick<RTCConfiguration, "iceServers"> & {
  natPredictionStunUrls?: readonly string[];
};

export class NativeCapableViewerPeer implements ViewerMediaPeer {
  private backend: ViewerMediaPeer | null = null;
  private readonly pendingCandidates = new Map<
    string,
    Array<Extract<SignalPayload, { kind: "candidate" }>>
  >();
  private disposed = false;
  private identity: { parentPeerId: string; connectionId: string } | null = null;
  private signalTail: Promise<void> = Promise.resolve();
  private currentIceConfig: PeerIceConfig;
  private punch: NativePunchReceiver | null = null;

  constructor(
    iceConfig: PeerIceConfig,
    private readonly events: ViewerPeerEvents,
    private options: ViewerPeerOptions,
    private readonly acquireNativeClient: () => Promise<NativeClient | null>,
    private readonly onNativeUnavailable: () => void,
    private readonly nativeSessionId: string,
    private readonly edgeCapacity: number,
  ) {
    this.currentIceConfig = iceConfig;
    this.options = {
      ...options,
      recoveryBudget: options.recoveryBudget ?? createViewerRecoveryBudget(),
    };
  }

  setPlaybackBufferTarget(target: number | null): PlaybackBufferStatus {
    validatePlaybackBufferTarget(target);
    this.options = { ...this.options, playbackBufferTargetMs: target };
    return this.backend?.setPlaybackBufferTarget?.(target) ?? null;
  }
  getPlaybackBufferStatus(): PlaybackBufferStatus { return this.backend?.getPlaybackBufferStatus?.() ?? null; }

  acceptSignal(parentPeerId: string, payload: SignalPayload): Promise<void> {
    if (payload.kind === "punch") {
      if (this.disposed) return Promise.resolve();
      const survey = this.options.natPredictionEnabled && this.options.recoveryOwner === "route"
        ? punchIceConfig(this.currentIceConfig) : null;
      if (payload.punch.phase === "prepare") {
        if (this.identity?.connectionId === payload.connectionId) return Promise.resolve();
        if (!survey) {
          this.events.sendSignal(parentPeerId, { kind: "punch", connectionId: payload.connectionId, punch: { phase: "ready" } });
        } else if (!this.punch) {
          this.punch = new NativePunchReceiver(parentPeerId, payload.connectionId, this.nativeSessionId,
            survey, this.edgeCapacity, this.acquireNativeClient,
            signal => !this.disposed && this.events.sendSignal(parentPeerId, signal));
          void this.punch.prepare(payload.punch.secret);
        }
      } else if (payload.punch.phase === "start" && this.punch?.peerId === parentPeerId &&
        this.punch.connectionId === payload.connectionId) {
        void this.punch.run(payload.punch.prediction);
      }
      return Promise.resolve();
    }
    const work = async () => {
      if (this.disposed) return;
      if (
        payload.kind === "candidate" &&
        (!this.backend ||
          this.identity?.parentPeerId !== parentPeerId ||
          this.identity.connectionId !== payload.connectionId)
      ) {
        this.queueCandidate(payload);
        return;
      }
      if (payload.kind === "description" && payload.description.type === "offer") {
        const nextIdentity = {
          parentPeerId,
          connectionId: payload.connectionId,
        };
        if (
          !this.identity ||
          this.identity.parentPeerId !== parentPeerId ||
          this.identity.connectionId !== payload.connectionId
        ) {
          this.backend?.dispose();
          this.backend = null;
          if (this.identity && this.identity.parentPeerId !== parentPeerId) {
            this.options = { ...this.options, recoveryBudget: createViewerRecoveryBudget() };
          }
          this.identity = nextIdentity;
        }
        const preparation = this.punch;
        this.punch = null;
        const committed = payload.punched && preparation?.peerId === parentPeerId &&
          preparation.connectionId === payload.connectionId && preparation.commit();
        if (!committed) {
          preparation?.dispose();
          if (payload.punched) {
            // Adopt the offer identity before reporting failure: the route
            // owner ignores reports from a peer that does not own this edge.
            // Expiry does not disable the App's media capability.
            this.events.onRecoveryExhausted?.(parentPeerId, payload.connectionId);
            return;
          }
        }
        if (!this.backend) {
          const client = offerHasNativeVideoCodec(payload.description.sdp)
            ? await this.acquireNativeClient().catch(() => null)
            : null;
          if (this.disposed) return;
          this.backend = client
            ? new NativeViewerPeer(
                this.currentIceConfig,
                this.events,
                this.options,
                client,
                this.nativeSessionId,
                nativeRelayCapacity(this.edgeCapacity, client.health),
                this.onNativeUnavailable,
              )
            : this.newBrowserPeer();
        }
        await this.backend.acceptSignal(parentPeerId, payload);
        const pending = this.pendingCandidates.get(payload.connectionId) ?? [];
        this.pendingCandidates.delete(payload.connectionId);
        for (const candidate of pending) {
          if (this.disposed) return;
          await this.backend.acceptSignal(parentPeerId, candidate);
        }
        return;
      }
      await this.backend?.acceptSignal(parentPeerId, payload);
    };
    const result = this.signalTail.then(work, work);
    this.signalTail = result.catch(() => undefined);
    return result;
  }

  updateIceConfig(iceConfig: IceConfig): void {
    this.currentIceConfig = iceConfig;
    this.backend?.updateIceConfig(iceConfig);
  }

  requestRecovery(rebuild = false): boolean {
    return this.backend?.requestRecovery(rebuild) ?? false;
  }

  isRecovering(): boolean { return this.backend?.isRecovering() ?? false; }
  getRemoteInput(): RTCDataChannel | null { return this.backend?.getRemoteInput?.() ?? null; }
  hasConnection(): boolean { return this.backend?.hasConnection() ?? this.identity !== null; }
  hasConnectionId(connectionId: string): boolean {
    return this.backend?.hasConnectionId(connectionId) ??
      this.identity?.connectionId === connectionId;
  }
  getConnectionIdentity(): { parentPeerId: string; connectionId: string } | null {
    return this.backend?.getConnectionIdentity() ?? this.identity;
  }
  isConnected(): boolean { return this.backend?.isConnected() ?? false; }
  get nativeSource(): NativeViewerSource | null {
    return this.backend instanceof NativeViewerPeer
      ? this.backend.source
      : null;
  }
  stopDecodedFrameProof(): void { this.backend?.stopDecodedFrameProof(); }
  activatePreparedRoute(): void {
    // Promotion belongs to this route, including any later replacement backend.
    this.options = { ...this.options, recoveryOwner: "viewer" };
    this.backend?.activatePreparedRoute();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.punch?.dispose();
    this.punch = null;
    this.backend?.dispose();
    this.backend = null;
    this.identity = null;
    this.pendingCandidates.clear();
  }

  private queueCandidate(
    payload: Extract<SignalPayload, { kind: "candidate" }>,
  ): void {
    let queue = this.pendingCandidates.get(payload.connectionId);
    if (!queue) {
      if (this.pendingCandidates.size >= 2) {
        const oldest = this.pendingCandidates.keys().next().value;
        if (oldest) this.pendingCandidates.delete(oldest);
      }
      queue = [];
      this.pendingCandidates.set(payload.connectionId, queue);
    }
    if (queue.length < VIEWER_MAX_PENDING_CANDIDATES) queue.push(payload);
  }

  private newBrowserPeer(): ViewerPeer {
    return new ViewerPeer(this.currentIceConfig, this.events, this.options);
  }
}

class NativeViewerPeer implements ViewerMediaPeer {
  private playbackBufferTargetMs: number | null;
  getRemoteInput(): RTCDataChannel | null { return this.bridge?.getRemoteInput() ?? null; }
  private currentIceConfig: PeerIceConfig;
  private parentPeerId: string | null = null;
  private connectionId: string | null = null;
  private bridge: NativeMediaBridge | null = null;
  private localCandidates: { emitter: NatPredictionCandidateEmitter; iceConfig: IceConfig } | null = null;
  private unsubscribe: (() => void) | null = null;
  private unsubscribeClose: (() => void) | null = null;
  private snapshot: PeerSnapshot | null = null;
  private statsAccumulator: StatsAccumulator = createStatsAccumulator();
  private statsTimer: number | null = null;
  private statsInFlight = false;
  private stopDecodedFrameObserver: (() => void) | null = null;
  private disconnectTimer: number | null = null;
  private initialConnectionTimer: number | null = null;
  private recoveryTimer: number | null = null;
  private readonly recoveryBudget: ViewerRecoveryBudget;
  private state: RTCPeerConnectionState = "new";
  private localCandidateType: RTCIceCandidateType | null = null;
  private remoteCandidateType: RTCIceCandidateType | null = null;
  private natTraversalPath: "unknown" | "ordinary" | "predicted" = "unknown";
  private recoveryOwner: "viewer" | "route";
  private readonly natPredictionEnabled: boolean;
  private disposed = false;
  private failureNotified = false;
  private sourceGeneration = 0;
  private sourceReady = false;
  private sourceCodec: NativeVideoCodec | null = null;
  private pendingOffer: { bridge: NativeMediaBridge | null; bridgeFailed: boolean } | null = null;

  get source(): NativeViewerSource | null {
    return this.connectionId && this.sourceReady && this.sourceCodec
      ? {
          client: this.client,
          sessionId: this.sessionId,
          connectionId: this.connectionId,
          generation: this.sourceGeneration,
          codec: this.sourceCodec,
        }
      : null;
  }

  constructor(
    iceConfig: PeerIceConfig,
    private readonly events: ViewerPeerEvents,
    options: ViewerPeerOptions,
    private readonly client: NativeClient,
    private readonly sessionId: string,
    private readonly edgeCapacity: number,
    private readonly onFailure: () => void,
  ) {
    this.playbackBufferTargetMs = options.playbackBufferTargetMs ?? null;
    this.currentIceConfig = iceConfig;
    this.recoveryOwner = options.recoveryOwner ?? "viewer";
    this.recoveryBudget = options.recoveryBudget ?? createViewerRecoveryBudget();
    this.natPredictionEnabled = options.natPredictionEnabled ?? false;
    this.unsubscribe = client.onEvent((event) => this.onEvent(event));
    this.unsubscribeClose = client.onClose(() => {
      this.handleBridgeFailure(this.connectionId ?? "");
    });
  }

  setPlaybackBufferTarget(target: number | null): PlaybackBufferStatus {
    validatePlaybackBufferTarget(target);
    this.playbackBufferTargetMs = target;
    return this.bridge?.setPlaybackBufferTarget(target) ?? null;
  }
  getPlaybackBufferStatus(): PlaybackBufferStatus { return this.bridge?.getPlaybackBufferStatus() ?? null; }

  async acceptSignal(parentPeerId: string, payload: SignalPayload): Promise<void> {
    if (this.disposed) return;
    if (payload.kind === "punch") return;
    if (payload.kind === "candidate") {
      if (
        this.parentPeerId !== parentPeerId ||
        this.connectionId !== payload.connectionId
      ) {
        return;
      }
      try {
        await this.client.addReceiveCandidate(
          this.sessionId,
          payload.connectionId,
          payload.candidate,
        );
      } catch {
        this.handleBridgeFailure(payload.connectionId);
      }
      return;
    }
    if (payload.description.type !== "offer") return;
    try {
      await this.acceptOffer(parentPeerId, payload);
    } catch {
      if (payload.punched) {
        this.retireFailedConnection(payload.connectionId);
      } else {
        this.handleBridgeFailure(payload.connectionId);
      }
    }
  }

  updateIceConfig(iceConfig: IceConfig): void {
    this.currentIceConfig = iceConfig;
  }

  requestRecovery(rebuild = false): boolean {
    if (
      this.recoveryOwner !== "viewer" ||
      this.recoveryTimer !== null ||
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

  isRecovering(): boolean { return this.recoveryTimer !== null; }
  hasConnection(): boolean { return this.connectionId !== null; }
  hasConnectionId(connectionId: string): boolean {
    return this.connectionId === connectionId;
  }
  getConnectionIdentity(): { parentPeerId: string; connectionId: string } | null {
    return this.parentPeerId && this.connectionId
      ? { parentPeerId: this.parentPeerId, connectionId: this.connectionId }
      : null;
  }
  isConnected(): boolean { return this.state === "connected"; }
  stopDecodedFrameProof(): void {
    this.stopDecodedFrameObserver?.();
    this.stopDecodedFrameObserver = null;
  }
  activatePreparedRoute(): void {
    if (this.recoveryOwner === "viewer") return;
    this.recoveryOwner = "viewer";
    this.handleConnectionState(this.state);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearTimers();
    this.disposeBridge();
    this.localCandidates?.emitter.discard();
    this.localCandidates = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.unsubscribeClose?.();
    this.unsubscribeClose = null;
    const connectionId = this.connectionId;
    this.connectionId = null;
    this.parentPeerId = null;
    this.sourceReady = false;
    this.sourceCodec = null;
    if (connectionId) {
      void this.client.closeReceiver(this.sessionId, connectionId).catch(
        () => undefined,
      );
    }
  }

  private async acceptOffer(
    parentPeerId: string,
    payload: Extract<SignalPayload, { kind: "description" }>,
  ): Promise<void> {
    const connectionId = payload.connectionId;
    const identityChanged =
      this.parentPeerId !== parentPeerId || this.connectionId !== connectionId;
    const retainSource = !identityChanged && this.sourceReady && !this.failureNotified &&
      this.client.health?.nativeMedia.receiverReuse === true;
    if (identityChanged) {
      const previous = this.connectionId;
      this.disposeBridge();
      this.localCandidates?.emitter.discard();
      this.localCandidates = null;
      if (previous) {
        await this.client.closeReceiver(this.sessionId, previous).catch(
          () => undefined,
        );
      }
      this.parentPeerId = parentPeerId;
      this.connectionId = connectionId;
    } else if (!retainSource) {
      this.disposeBridge();
    }
    if (!retainSource) {
      this.state = "connecting";
      this.failureNotified = false;
      this.sourceGeneration += 1;
      this.sourceReady = false;
      this.sourceCodec = null;
      this.statsAccumulator = createStatsAccumulator();
      this.snapshot = {
        peerId: parentPeerId,
        connectionId,
        connectionState: "connecting",
        iceConnectionState: "checking",
        metrics: { ...EMPTY_METRICS },
        error: null,
      };
    }
    const predictionEnabled =
      this.natPredictionEnabled &&
      natPredictionSurveyUrls(
        this.currentIceConfig.iceServers,
        this.currentIceConfig.natPredictionStunUrls,
      ).size > 0;
    const nativeIceConfig: IceConfig = {
      natPredictionStunUrls: this.currentIceConfig.natPredictionStunUrls
        ? [...this.currentIceConfig.natPredictionStunUrls]
        : undefined,
      iceServers: iceServersWithNatPrediction(
        this.currentIceConfig.iceServers,
        predictionEnabled,
        this.currentIceConfig.natPredictionStunUrls,
      ),
    };
    const sendCandidate = (candidate: SignalCandidate) => {
      if (
        this.disposed ||
        this.connectionId !== connectionId ||
        this.parentPeerId !== parentPeerId
      ) {
        return;
      }
      this.events.sendSignal(parentPeerId, {
        kind: "candidate",
        connectionId,
        candidate,
      });
    };
    if (!this.localCandidates) {
      this.localCandidates = {
        emitter: new NatPredictionCandidateEmitter(this.natPredictionEnabled, sendCandidate),
        iceConfig: nativeIceConfig,
      };
    } else this.localCandidates.iceConfig = nativeIceConfig;
    this.emit();
    const pending = { bridge: retainSource ? this.bridge : null, bridgeFailed: false };
    this.pendingOffer = pending;
    let result: Awaited<ReturnType<NativeClient["receiveOffer"]>>;
    try {
      result = await this.client.receiveOffer(
        this.sessionId, connectionId, payload.description, nativeIceConfig, this.edgeCapacity,
        payload.punched === true,
      );
    } finally {
      if (this.pendingOffer === pending) this.pendingOffer = null;
    }
    if (
      this.disposed ||
      this.failureNotified ||
      this.connectionId !== connectionId ||
      this.parentPeerId !== parentPeerId
    ) {
      await this.client.closeReceiver(this.sessionId, connectionId).catch(
        () => undefined,
      );
      return;
    }
    if (retainSource && result.reused) {
      // Renegotiation belongs to the current receiver. Network ICE recovery
      // may pause upstream RTP, but it does not retire playback or relay edges.
      if (pending.bridgeFailed) {
        this.handleBridgeFailure(connectionId);
      } else if (!this.events.sendSignal(parentPeerId, {
        kind: "description", connectionId, description: result.answer,
      })) {
        this.scheduleRecoveryDeadline();
      }
      return;
    }
    if (retainSource) {
      // The App replaced an incompatible media shape. Old bridge failure
      // during that decision must not close the newly installed receiver.
      this.disposeBridge();
      this.sourceGeneration += 1;
      this.statsAccumulator = createStatsAccumulator();
      if (this.snapshot) this.snapshot = { ...this.snapshot, metrics: { ...EMPTY_METRICS } };
    }
    this.sourceCodec = result.codec;
    this.sourceReady = true;
    if (!this.events.sendSignal(parentPeerId, {
      kind: "description",
      connectionId,
      description: result.answer,
    })) {
      // A room-signaling outage is not evidence the local Native capability is
      // unavailable: close only this receiver and use the ordinary recovery
      // path, like the Browser peer's "signal send rejected" handling.
      this.retireFailedConnection(connectionId);
      return;
    }
    this.scheduleInitialConnectionDeadline(connectionId);
    const bridge = new NativeMediaBridge(
      this.sessionId,
      this.client,
      () => this.handlePlaybackFailure(bridge, connectionId),
      connectionId,
      () => { if (this.bridge === bridge) this.emit(); },
      { target: this.playbackBufferTargetMs, changed: status => { if (this.bridge === bridge) this.events.onPlaybackBufferStatus?.(status); } },
    );
    this.bridge = bridge;
    void bridge.start(result.audio).then((stream) => {
      if (this.disposed || this.bridge !== bridge || this.connectionId !== connectionId) {
        bridge.dispose();
        return;
      }
      this.events.onStream(stream);
      this.startObservation(bridge, connectionId);
    }).catch(() => {
      this.handlePlaybackFailure(bridge, connectionId);
    });
  }

  private handlePlaybackFailure(bridge: NativeMediaBridge, connectionId: string): void {
    if (this.bridge !== bridge) return;
    if (this.pendingOffer?.bridge === bridge) this.pendingOffer.bridgeFailed = true;
    else this.handleBridgeFailure(connectionId);
  }

  private retireFailedConnection(connectionId: string): void {
    if (this.disposed || this.connectionId !== connectionId) return;
    this.sourceReady = false;
    this.sourceCodec = null;
    void this.client.closeReceiver(this.sessionId, connectionId).catch(() => undefined);
    if (this.recoveryOwner === "route") this.reportRecoveryExhausted();
    else this.attemptAutomaticRecovery(true);
  }

  private onEvent(event: NativeClientEvent): void {
    if (this.disposed || this.failureNotified || event.shareId !== this.sessionId) {
      return;
    }
    if (event.type === "share-ended") {
      this.handleBridgeFailure(this.connectionId ?? "");
      return;
    }
    if (!("connectionId" in event) || event.connectionId !== this.connectionId) {
      return;
    }
    if (event.type === "edge-candidate") {
      if (this.localCandidates) {
        const { emitter, iceConfig } = this.localCandidates;
        emitter.addSignal(event.candidate,
          isNativeNatSurveyCandidate(event.candidate, iceConfig.iceServers, iceConfig.natPredictionStunUrls));
      } else if (this.parentPeerId && this.connectionId) {
        this.events.sendSignal(this.parentPeerId, {
          kind: "candidate",
          connectionId: this.connectionId,
          candidate: event.candidate,
        });
      }
      return;
    }
    if (event.type === "edge-path") {
      this.localCandidateType = event.localType;
      this.remoteCandidateType = event.remoteType;
      this.natTraversalPath = event.natTraversalPath;
      this.emit();
      return;
    }
    if (event.type === "edge-state") {
      this.state = event.state;
      this.handleConnectionState(event.state);
      this.emit();
    }
  }

  private startObservation(bridge: NativeMediaBridge, connectionId: string): void {
    this.stopDecodedFrameProof();
    this.stopDecodedFrameObserver = observeDecodedFrameProof({
      readFramesDecoded: () => bridge.decodedVideoFrameSamples(),
      owns: () =>
        !this.disposed && this.bridge === bridge && this.connectionId === connectionId,
      onProof: () => this.isConnected() &&
        (this.events.onFirstDecodedFrame?.(connectionId) ?? true),
    });
    this.statsTimer = window.setInterval(() => {
      void this.updateStats(bridge, connectionId);
    }, 2_000);
    void this.updateStats(bridge, connectionId);
  }

  private async updateStats(bridge: NativeMediaBridge, connectionId: string): Promise<void> {
    if (
      this.disposed ||
      this.bridge !== bridge ||
      this.connectionId !== connectionId ||
      this.statsInFlight
    ) {
      return;
    }
    this.statsInFlight = true;
    try {
      const metrics = await bridge.collectMetrics(this.statsAccumulator);
      if (this.bridge !== bridge || this.connectionId !== connectionId || !this.snapshot) return;
      this.snapshot = {
        ...this.snapshot,
        metrics: {
          ...metrics,
          path: this.localCandidateType && this.remoteCandidateType ? "direct" : metrics.path,
          natTraversalPath: this.natTraversalPath,
          selectedCandidatePairId: null,
          iceProtocol:
            this.localCandidateType && this.remoteCandidateType ? "udp" : null,
          localCandidateType: this.localCandidateType,
          remoteCandidateType: this.remoteCandidateType,
          localCandidateAddress: null,
          localCandidatePort: null,
          remoteCandidateAddress: null,
          remoteCandidatePort: null,
          rttMs: null,
          jitterMs: null,
          audioJitterMs: null,
        },
      };
      this.emit();
    } catch {
      // Metrics are observational and never own the media connection.
    } finally {
      this.statsInFlight = false;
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
      if (state === "failed") this.reportRecoveryExhausted();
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
        if (this.state === "disconnected") this.attemptAutomaticRecovery();
      }, 3_000);
    }
  }

  private handleBridgeFailure(connectionId: string): void {
    if (this.disposed || this.failureNotified || this.connectionId !== connectionId) return;
    this.failureNotified = true;
    this.disposeBridge();
    this.sourceReady = false;
    this.sourceCodec = null;
    this.state = "failed";
    this.clearDisconnectTimer();
    // A retired local receiver cannot remain connected or regain that fact
    // from an already queued App event. Existing recovery owns the next edge.
    this.emit();
    void this.client.closeReceiver(this.sessionId, connectionId).catch(
      () => undefined,
    );
    this.onFailure();
    if (this.recoveryOwner === "route") {
      this.reportRecoveryExhausted();
      return;
    }
    this.attemptAutomaticRecovery(true);
  }

  private attemptAutomaticRecovery(forceRebuild = false): void {
    this.clearInitialConnectionTimer();
    if (
      this.disposed ||
      this.recoveryTimer !== null ||
      this.recoveryBudget.exhaustedReported ||
      !this.connectionId ||
      !this.parentPeerId
    ) {
      return;
    }
    if (
      this.recoveryBudget.requests >=
      VIEWER_MAX_AUTOMATIC_RECOVERY_REQUESTS
    ) {
      this.reportRecoveryExhausted();
      return;
    }
    const rebuild = forceRebuild || this.recoveryBudget.requests > 0;
    if (!this.events.sendRestartRequest(this.parentPeerId, this.connectionId, rebuild)) {
      this.reportRecoveryExhausted();
      return;
    }
    this.recoveryBudget.requests = rebuild
      ? VIEWER_MAX_AUTOMATIC_RECOVERY_REQUESTS
      : this.recoveryBudget.requests + 1;
    this.scheduleRecoveryDeadline();
  }

  private reportRecoveryExhausted(): void {
    if (
      this.recoveryBudget.exhaustedReported ||
      !this.parentPeerId ||
      !this.connectionId
    ) return;
    this.clearRecoveryTimer();
    const reported = this.events.onRecoveryExhausted?.(
      this.parentPeerId,
      this.connectionId,
    ) ?? true;
    if (reported) this.recoveryBudget.exhaustedReported = true;
    else this.scheduleRecoveryDeadline();
  }

  private scheduleInitialConnectionDeadline(connectionId: string): void {
    if (this.recoveryOwner !== "viewer") return;
    this.clearInitialConnectionTimer();
    const timer = window.setTimeout(() => {
      if (this.initialConnectionTimer !== timer) return;
      this.initialConnectionTimer = null;
      if (this.connectionId === connectionId && this.state !== "connected") {
        this.attemptAutomaticRecovery();
      }
    }, VIEWER_INITIAL_CONNECTION_TIMEOUT_MS);
    this.initialConnectionTimer = timer;
  }

  private scheduleRecoveryDeadline(): void {
    this.clearRecoveryTimer();
    this.recoveryTimer = window.setTimeout(() => {
      this.recoveryTimer = null;
      if (this.state !== "connected") this.attemptAutomaticRecovery();
      this.emit();
    }, VIEWER_AUTOMATIC_RECOVERY_TIMEOUT_MS);
  }

  private resetAutomaticRecovery(): void {
    this.clearRecoveryTimer();
    this.recoveryBudget.requests = 0;
    this.recoveryBudget.exhaustedReported = false;
  }

  private disposeBridge(): void {
    this.stopDecodedFrameProof();
    if (this.statsTimer !== null) {
      window.clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    this.statsInFlight = false;
    this.bridge?.dispose();
    this.bridge = null;
  }

  private emit(): void {
    if (!this.snapshot) return;
    this.snapshot = {
      ...this.snapshot,
      connectionState: this.state,
      iceConnectionState:
        this.state === "connected"
          ? "connected"
          : this.state === "failed"
            ? "failed"
            : this.state === "closed"
              ? "closed"
              : this.state === "disconnected"
                ? "disconnected"
                : "checking",
      error: this.state === "failed" ? { key: "native.fail.receiver" } : null,
    };
    this.events.onUpdate({
      ...this.snapshot,
      metrics: { ...this.snapshot.metrics },
    });
  }

  private clearTimers(): void {
    this.clearDisconnectTimer();
    this.clearInitialConnectionTimer();
    this.clearRecoveryTimer();
  }
  private clearDisconnectTimer(): void {
    if (this.disconnectTimer === null) return;
    window.clearTimeout(this.disconnectTimer);
    this.disconnectTimer = null;
  }
  private clearInitialConnectionTimer(): void {
    if (this.initialConnectionTimer === null) return;
    window.clearTimeout(this.initialConnectionTimer);
    this.initialConnectionTimer = null;
  }
  private clearRecoveryTimer(): void {
    if (this.recoveryTimer === null) return;
    window.clearTimeout(this.recoveryTimer);
    this.recoveryTimer = null;
  }

}

export function offerHasNativeVideoCodec(sdp: string): boolean {
  try {
    const session = parse(sdp);
    const video = session.media.filter((media) => {
      const direction = media.direction ?? session.direction ?? "sendrecv";
      const bundled = media.bundleOnly && (session.groups ?? []).some(group =>
        group.type === "BUNDLE" && String(group.mids).split(" ").includes(String(media.mid)));
      return media.type === "video" && (media.port > 0 || bundled) &&
        (direction === "sendonly" || direction === "sendrecv");
    });
    if (video.length !== 1) return false;
    const media = video[0]!;
    const payloads = new Set(parsePayloads(media.payloads ?? ""));
    return media.rtp.some((codec) => {
      if (!payloads.has(codec.payload) || codec.rate !== 90_000) return false;
      if (codec.codec.toLowerCase() === "vp8") return true;
      if (codec.codec.toLowerCase() !== "h264") return false;
      return nativeH264Format(media.fmtp?.find(fmtp => fmtp.payload === codec.payload)?.config ?? "");
    });
  } catch {
    return false;
  }
}

function nativeH264Format(fmtp: string): boolean {
  // Preflight the same encoded-forwarding subset as mediaedge.forwardableH264;
  // a MIME-only match must not turn unsupported media into an App failure.
  const parameters = new Map(fmtp.split(";").map(part => {
    const [key, value] = part.split(/=(.*)/, 2);
    return [key?.trim().toLowerCase(), value?.trim().toLowerCase()] as const;
  }));
  const profile = parameters.get("profile-level-id") ?? "";
  if (parameters.get("packetization-mode") !== "1" || !/^[0-9a-f]{6}$/.test(profile)) return false;
  const idc = parseInt(profile.slice(0, 2), 16);
  const constraints = parseInt(profile.slice(2, 4), 16);
  const level = parseInt(profile.slice(4), 16);
  // RFC 6184 Table 5: equivalent Constrained Baseline coding-tool subsets.
  return ((idc === 0x42 && (constraints & 0x4f) === 0x40) ||
    (idc === 0x4d && (constraints & 0x8f) === 0x80) ||
    (idc === 0x58 && (constraints & 0xcf) === 0xc0)) &&
    [10, 11, 12, 13, 20, 21, 22, 30, 31, 32, 40, 41, 42, 50, 51, 52].includes(level);
}
