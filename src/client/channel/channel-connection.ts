import { debugError, debugEvent } from "../lib/debug";
import { LONG_WAIT_MS } from "../ui/long-wait";
import { channelReplyTimeout } from "./channel-requests";
import { candidateGeneration } from "../webrtc/linear-ice-candidate";
import { CHANNEL_EVENT_BYTES } from "../../shared/core-limits";
import { MAX_PENDING_SIGNALS, type ChannelMedia } from "./media";
import { PRODUCT_VERSION } from "./product-version";
import { ChannelEventDecoder, type ChannelRequest, DomainVersionMismatch, checkDomainVersion, encodeChannelCommand, type ChannelCommand, type ChannelSnapshot, type ChannelEvent } from "./protocol";
import type { ReplayCandidates } from "./transport";
import type { ChannelView } from "./types";

/** The first delay before reconnecting, which doubles after each failure. */
const reconnectFloorMs = 500;
/** The longest base delay before reconnecting; each wait adds up to as much again at random. */
const reconnectCeilingMs = 4_000;

type LocalSignal = Extract<ChannelCommand, { type: "signal" }>;
/** Measure the opening socket first, then give the actual Join its own reply time. */
interface WelcomeWait {
  readonly since: number;
  sent?: { at: number; identified: boolean };
  woken: boolean;
}
const waitingForWelcome = (wait: WelcomeWait) => performance.now() - (wait.sent?.at ?? wait.since);
type ConnectionLoss = "closed" | "unanswered" | "stalled";

/** One socket's join, which the session builds from the identity it holds as the socket is created. */
export interface JoinAttempt {
  /** Sends the join once the socket opens; current() tells whether this socket still carries the session. */
  open(current: () => boolean): Promise<void>;
  /** Hands the session an event from this socket; true when it was the Welcome the session admitted. */
  receive(event: ChannelEvent, wireBytes: number): boolean;
}

/** What the connection uses from the session, which keeps the identity, the page lifetime, recovery, the media engine and the view. */
export interface ChannelConnectionPort {
  view(): ChannelView;
  closed(): boolean;
  media(): Pick<ChannelMedia, "currentLocalCandidate" | "resync" | "replayIce">;
  /** The session's one entry for requests, which the liveness read goes through like every other owner's. */
  request: ChannelRequest;
  canRetryJoin(wait: Readonly<WelcomeWait>): boolean;
  /** Starts the next attempt through the session's page-lifetime entry. */
  connect(): void;
  /** The socket closed under the session, which fails what waited on it, shows the wait and begins recovery. */
  lost(): void;
  /** The socket was replaced at once, so the session fails what waited on it and begins recovery. */
  replaced(): void;
  /** Closes the session with the error the person sees. */
  close(error: string): void;
  patch(patch: Partial<Pick<ChannelView, "connection" | "error">>): void;
}

/**
 * The session's connection to its Domain. It owns the socket, which is also each attempt's generation token, the
 * reconnect delay after one is lost and the ICE candidates held while the session is not connected. A reconnect
 * replaces the socket, and the session's close retires all of it.
 */
export class ChannelConnection {
  /** The socket now carrying the session; work that started on another socket is stale. */
  socket: WebSocket | null = null;
  /** Whether this connection's server settles every Domain request itself, as its Welcome said. */
  answersEveryRequest = false;
  private retryFloorMs = reconnectFloorMs;
  /** When the current socket's Welcome came, if it has: a connection that lasted starts the next delay from the first. */
  private welcomedAt?: number;
  /** A reconnect waiting out its delay, which wake() may start at once. */
  private retry: { timer: ReturnType<typeof setTimeout>; connect(): void } | null = null;
  /** At most one read probe per socket. */
  private livenessCheck?: WebSocket;
  /** During backpressure, watch the outstanding sends in place of a read probe. */
  private queued?: { since: number; bytes: number };
  /** One attempt from its socket to its Welcome. */
  private awaitingWelcome?: WelcomeWait;
  /** One automatic replacement until the next Welcome. */
  private retriedWelcome = false;
  // Live trickle (including an end marker) cannot overtake a queued replay.
  private readonly awaitingReplay = new Set<string>();
  private offlinePeers = new Set<string>();
  // A gathering burst on one pair must not consume another pair's trickle budget.
  private readonly offlineCandidates = new Map<string, LocalSignal[]>();

  constructor(private readonly session: ChannelConnectionPort) {}

  /** Opens the attempt's socket, which replaces the one before it. */
  open(attempt: () => JoinAttempt): void {
    let socket: WebSocket | undefined;
    try {
      const url = new URL("/channel", location.href);
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      socket = new WebSocket(url);
      this.socket = socket;
      this.openSocket(socket, attempt);
    } catch (error) {
      if (socket && this.socket !== socket) return;
      debugError("channel", "join-initialization-failed", error);
      this.session.close("disconnected");
    }
  }

  private openSocket(socket: WebSocket, attempt: () => JoinAttempt): void {
    this.clearQueueWait();
    const decoder = new ChannelEventDecoder();
    const join = attempt();
    if (this.socket !== socket) return;
    this.welcomedAt = undefined;
    this.awaitingWelcome = { since: performance.now(), woken: false };
    this.session.patch({ connection: this.session.view().sessionId ? "reconnecting" : "connecting" });
    socket.onopen = async () => {
      if (this.socket !== socket || this.session.closed()) return;
      debugEvent("channel", "connection-opened", { waitedMs: this.diagnosticState()?.waitedMs });
      await join.open(() => this.socket === socket && !this.session.closed());
    };
    socket.onmessage = ({ data }) => {
      if (this.socket !== socket) return;
      let event: ChannelEvent | undefined;
      let wireBytes: number;
      try {
        const text = String(data);
        wireBytes = new TextEncoder().encode(text).byteLength;
        if (wireBytes > CHANNEL_EVENT_BYTES) throw new Error("Channel event exceeds frame limit");
        const raw = JSON.parse(text);
        checkDomainVersion(raw, PRODUCT_VERSION);
        event = decoder.decode(raw, wireBytes);
      } catch (error) {
        if (error instanceof DomainVersionMismatch) {
          this.session.close(error.update === "participant" ? "page_update_required" : "domain_update_required");
          return;
        }
        debugError("channel", "message-decode-failed", error);
        this.session.patch({ error: "invalid_response" });
        // Later frames may omit pictures or members. Recovery needs a complete Welcome.
        socket.close();
        return;
      }
      if (!event) return;
      this.clearQueueWait();
      if (event.type === "welcome") {
        this.retriedWelcome = false;
        this.answersEveryRequest = event.answersEveryRequest === true;
        debugEvent("channel", "connection-welcomed", { waitedMs: this.diagnosticState()?.waitedMs });
        this.awaitingWelcome = undefined;
      }
      try {
        if (join.receive(event, wireBytes) && this.socket === socket) this.welcomedAt = performance.now();
      } catch (error) {
        if (this.socket !== socket) return;
        debugError("channel", "message-receive-failed", error, { type: event.type });
        try { this.session.close("disconnected"); }
        catch (closeError) { debugError("channel", "message-receive-close-failed", closeError, { type: event.type }); }
      }
    };
    socket.onclose = ({ code, wasClean }) => {
      socket.onmessage = null; // Retire this socket's picture decoder.
      if (this.socket !== socket || this.session.closed()) return;
      this.lose("closed", { code, wasClean });
    };
    socket.onerror = () => { /* The close event owns retry. */ };
  }

  /** The current socket is lost, closed or given up: what waited on it fails, the wait shows, and the next attempt
   *  waits out the reconnect delay, which starts again from the first after a connection that lasted. */
  private lose(cause: ConnectionLoss, close?: { code: number; wasClean: boolean }): void {
    this.recordLoss(cause, close);
    // Count only the connection lifetime, excluding recovery and cleanup.
    if (this.welcomedAt !== undefined && performance.now() - this.welcomedAt >= 5_000) this.retryFloorMs = reconnectFloorMs;
    this.clearQueueWait();
    this.socket = null;
    this.awaitingWelcome = undefined;
    // A listener notified of the loss can immediately close or replace this connection.
    this.retryLater();
    this.session.lost();
  }

  get anonymousJoinSentAt(): number | undefined {
    const sent = this.awaitingWelcome?.sent;
    return sent?.identified ? undefined : sent?.at;
  }

  /** For the report: how long this attempt has waited for its Welcome, and whether its socket has opened. */
  diagnosticState(): { waitedMs: number; opened: boolean } | null {
    return this.awaitingWelcome
      ? { waitedMs: performance.now() - this.awaitingWelcome.since, opened: this.socket?.readyState === WebSocket.OPEN } : null;
  }

  /** For the report: a connection that had its Welcome, or an attempt that never got one. */
  private recordLoss(cause: ConnectionLoss | "replaced", close?: { code: number; wasClean: boolean }): void {
    if (this.welcomedAt === undefined) debugEvent("channel", "connection-attempt-failed", { cause, ...close });
    else debugEvent("channel", "connection-lost", { cause, ...close, lastedMs: performance.now() - this.welcomedAt });
  }

  /** Starts the next attempt after the current delay, which doubles for the one after. */
  private retryLater(): void {
    const delay = this.retryFloorMs * (1 + Math.random());
    this.retryFloorMs = Math.min(this.retryFloorMs * 2, reconnectCeilingMs);
    const retry = { timer: setTimeout(() => retry.connect(), delay), connect: () => {
      clearTimeout(retry.timer);
      this.retry = null;
      this.session.connect();
    } };
    this.retry = retry;
  }

  /** True once the open socket accepts the command. The peer has yet to confirm it. */
  write(command: ChannelCommand & { requestId?: string }): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    // A new send can conceal progress between heartbeats. Compare before adding it, then include its bytes.
    if (this.queued && this.socket.bufferedAmount < this.queued.bytes) this.clearQueueWait();
    this.socket.send(encodeChannelCommand(command));
    if (command.type === "join" && this.awaitingWelcome) {
      this.awaitingWelcome.sent = { at: performance.now(), identified: command.credential !== undefined };
    }
    if (this.queued) this.queued.bytes = this.socket.bufferedAmount;
    if (command.type === "flow_state") {
      const { pairId, flowId, state } = command;
      debugEvent("channel", "flow-state-sent", { pairId, flowId, state });
    } else if (command.type === "link_state") {
      debugEvent("channel", "link-state-sent", { pairId: command.pairId, state: command.state });
    } else if (command.type === "create_room" && command.requestId) {
      debugEvent("channel", "create-room-sent", {
        requestId: command.requestId, hostingMode: command.hostingMode,
      });
    }
    return true;
  }

  // Presence may be room-scoped. Only an explicit offline row rules out delivery.
  updatePeers(state: ChannelSnapshot, restoring: boolean): void {
    const offline = new Set(state.sessions.filter(s => !s.online).map(s => s.id));
    const previous = this.offlinePeers;
    this.offlinePeers = new Set(state.pairs.filter(p => offline.has(p.peerId)).map(p => p.id));
    if (restoring || !this.offlineCandidates.size) return;
    const admitted = new Set(state.pairs.map(p => p.id));
    for (const pair of this.awaitingReplay) if (!admitted.has(pair)) this.awaitingReplay.delete(pair);
    for (const pair of this.offlineCandidates.keys()) if (!admitted.has(pair)) this.offlineCandidates.delete(pair);
    for (const pair of previous) if (!this.offlinePeers.has(pair)) this.resumePeer(pair);
  }

  peerResumed(pairId: string): void {
    if (this.offlinePeers.delete(pairId)) this.resumePeer(pairId);
  }

  private resumePeer(pairId: string): void {
    const replay = this.candidateReplay(pairId);
    if (replay) this.session.media().replayIce(pairId, replay);
  }

  private candidateReplay(pairId: string): ReplayCandidates | undefined {
    if (!this.offlineCandidates.has(pairId)) return;
    this.awaitingReplay.add(pairId);
    const socket = this.socket;
    const sentWithOffer = new WeakSet<ChannelCommand>();
    return (sdp, phase) => {
      if (this.offlinePeers.has(pairId) || this.socket !== socket || socket?.readyState !== WebSocket.OPEN || this.session.view().connection !== "connected") return;
      this.awaitingReplay.delete(pairId);
      this.retainCandidates(pairId, command => {
        const candidate = command.payload.candidate;
        if (!candidate || !this.session.media().currentLocalCandidate(pairId, candidate)) return false;
        if (candidateGeneration({sdp}, candidate) !== candidate.usernameFragment) return true;
        // A matching answer settles this offer. Its already replayed ICE (including EOC)
        // does not go out again. A new socket or a glare answer still gets its own replay.
        if (phase === "answered" && sentWithOffer.has(command)) return false;
        if (!this.write(command)) return true;
        if (phase === "pending") sentWithOffer.add(command);
        return phase === "pending";
      });
    };
  }

  /** Sends while connected; meanwhile an ICE candidate is held for a resumed session, which may still use it. */
  send(command: ChannelCommand): void {
    const ice = command.type === "signal" && !!command.payload.candidate;
    const held = ice && (this.offlinePeers.has(command.pairId) || this.awaitingReplay.has(command.pairId));
    if (this.session.view().connection === "connected" && !held && this.write(command)) return;
    if (ice) this.holdCandidate(command);
  }

  private retainCandidates(pairId: string, keep: (command: LocalSignal) => boolean): void {
    const remaining = this.offlineCandidates.get(pairId)?.filter(keep);
    if (remaining?.length) this.offlineCandidates.set(pairId, remaining);
    else this.offlineCandidates.delete(pairId);
  }

  private holdCandidate(command: LocalSignal): void {
    const ice = command.payload.candidate;
    if (!ice) return;
    const { pairId } = command;
    let queue = this.offlineCandidates.get(pairId) ?? [];
    // A cached answer can retain its trickle across another interruption.
    const held = queue.some(previous => {
      const prior = previous.payload.candidate;
      return prior && prior.usernameFragment === ice.usernameFragment
        && prior.sdpMid === ice.sdpMid && prior.sdpMLineIndex === ice.sdpMLineIndex
        && prior.origin === ice.origin && prior.candidate === ice.candidate;
    });
    if (held) return;
    // A restart may have replaced a full generation before the signaling socket returns.
    if (queue.length >= MAX_PENDING_SIGNALS) {
      if (queue.every(previous => previous.payload.candidate?.usernameFragment === ice.usernameFragment)) return;
      queue = queue.filter(this.currentCandidate);
      if (queue.length >= MAX_PENDING_SIGNALS) return;
    }
    queue.push(command);
    this.offlineCandidates.set(pairId, queue);
  }

  private readonly currentCandidate = ({ pairId, payload }: LocalSignal): boolean => {
    return !!payload.candidate && this.session.media().currentLocalCandidate(pairId, payload.candidate);
  };

  /** The resumed session keeps its pairs: each renegotiates and replays the held candidates that are still current. */
  resync(): void {
    this.awaitingReplay.clear();
    for (const pair of this.offlineCandidates.keys()) this.retainCandidates(pair, this.currentCandidate);
    this.session.media().resync(pairId => this.candidateReplay(pairId));
  }

  /** A released session's pairs are gone, and with them the candidates held for them. */
  forgetCandidates(): void {
    this.awaitingReplay.clear();
    this.offlinePeers.clear();
    this.offlineCandidates.clear();
  }

  reconnect = (): void => {
    if (this.retry) clearTimeout(this.retry.timer);
    this.retry = null;
    const old = this.socket;
    this.clearQueueWait();
    this.socket = null;
    if (old) this.recordLoss("replaced");
    old?.close();
    this.session.replaced();
    this.session.connect();
  };

  /** The network came back or the page is shown again, when the socket may have died without a close. A reconnect
   *  waiting out its delay starts now from the first delay, and an open connection is checked. A socket still waiting
   *  for its Welcome can be asked nothing, so once its wait is long it is replaced instead, where its attempt may be. */
  wake = (): void => {
    if (this.retry) {
      this.retryFloorMs = reconnectFloorMs;
      this.retry.connect();
    }
    const pending = this.awaitingWelcome;
    if (pending && !document.hidden) {
      pending.woken = true;
      if (waitingForWelcome(pending) >= LONG_WAIT_MS && this.session.canRetryJoin(pending)) {
        this.retriedWelcome = true;
        this.reconnect();
      }
      return;
    }
    this.checkLiveness();
  };

  private clearQueueWait = (): void => {
    if (!this.queued) return;
    this.queued = undefined;
    document.removeEventListener("visibilitychange", this.clearQueueWait);
  };

  /** A visible page probes an empty queue. For a backed-up socket, allow the same
   *  reply window for either a received event or bytes leaving the browser queue.
   *  Once a probe goes out, only its own reply can satisfy it. */
  checkLiveness = (): void => {
    const socket = this.socket;
    if (!socket || document.hidden) return;
    const pending = this.awaitingWelcome;
    // A wake keeps its own recovery path. Otherwise only replace a safe attempt once.
    if (pending && waitingForWelcome(pending) >= channelReplyTimeout
      && (pending.woken || !this.retriedWelcome)
      && this.session.canRetryJoin(pending)) {
      this.retriedWelcome = true;
      this.lose("unanswered");
      socket.close();
      return;
    }
    if (this.livenessCheck === socket || this.session.view().connection !== "connected" || socket.readyState !== WebSocket.OPEN) return;
    const bytes = socket.bufferedAmount;
    if (bytes > 0) {
      const now = performance.now();
      if (!this.queued || bytes < this.queued.bytes) {
        if (!this.queued) document.addEventListener("visibilitychange", this.clearQueueWait);
        this.queued = { since: now, bytes };
      } else if (now - this.queued.since >= channelReplyTimeout) {
        this.lose("stalled");
        socket.close();
      }
      return;
    }
    this.clearQueueWait();
    this.livenessCheck = socket;
    const hiding = new AbortController();
    const hidden = () => { if (document.hidden) hiding.abort(); };
    document.addEventListener("visibilitychange", hidden);
    void this.session.request({ type: "profiles", ids: [] }, { signal: hiding.signal, liveness: true }).catch((error: unknown) => {
      if (error instanceof Error && error.message === "request_timeout" && this.socket === socket) {
        this.lose("unanswered");
        socket.close();
      }
    }).finally(() => {
      document.removeEventListener("visibilitychange", hidden);
      if (this.livenessCheck === socket) this.livenessCheck = undefined;
    });
  };

  /** Ends the connection for the session's close: no further attempt starts, and an open socket says leave first. */
  leave(): void {
    this.retriedWelcome = false;
    this.awaitingWelcome = undefined;
    if (this.retry) clearTimeout(this.retry.timer);
    this.retry = null;
    this.write({ type: "leave" });
    const socket = this.socket;
    this.clearQueueWait();
    this.socket = null;
    socket?.close();
  }
}
