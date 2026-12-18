import { debugError, debugEvent } from "../lib/debug";
import { LONG_WAIT_MS } from "../ui/long-wait";
import { candidateGeneration } from "../webrtc/linear-ice-candidate";
import { CHANNEL_EVENT_BYTES } from "../../shared/core-limits";
import { MAX_PENDING_SIGNALS, type ChannelMedia } from "./media";
import { PRODUCT_VERSION } from "./product-version";
import { ChannelEventDecoder, DomainVersionMismatch, checkDomainVersion, encodeChannelCommand, type ChannelCommand, type ChannelEvent } from "./protocol";
import type { ReplayCandidates } from "./transport";
import type { ChannelView } from "./types";

/** The first delay before reconnecting, which doubles after each failure. */
const reconnectFloorMs = 500;
/** The longest base delay before reconnecting; each wait adds up to as much again at random. */
const reconnectCeilingMs = 4_000;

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
  media(): Pick<ChannelMedia, "currentLocalCandidate" | "resync">;
  /** The session's one entry for requests, which the liveness read goes through like every other owner's. */
  request(command: ChannelCommand, options: { signal: AbortSignal; liveness: boolean }): Promise<void>;
  canReplaceAttempt(): boolean;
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
 * The session's connection to its Domain. It owns the socket, which is also each attempt's generation token, the wait
 * for the room runtime before a socket opens, the reconnect delay after one is lost and the ICE candidates held while
 * the session is not connected. A reconnect replaces the socket, and the session's close retires all of it.
 */
export class ChannelConnection {
  /** The socket now carrying the session; work that started on another socket is stale. */
  socket: WebSocket | null = null;
  /** Whether this connection's server settles every Domain request itself, as its Welcome said. */
  answersEveryRequest = false;
  private pendingRuntime?: Promise<void>;
  private retryFloorMs = reconnectFloorMs;
  /** When the current socket's Welcome came, if it has: a connection that lasted starts the next delay from the first. */
  private welcomedAt?: number;
  /** A reconnect waiting out its delay, which wake() may start at once. */
  private retry: { timer: ReturnType<typeof setTimeout>; connect(): void } | null = null;
  /** The socket whose liveness checkLiveness() is checking, so one check runs at a time. */
  private livenessCheck?: WebSocket;
  /** The open socket that has had no Welcome yet, and since when: nothing can be asked of it before then. */
  private awaitingWelcome?: { socket: WebSocket; since: number };
  private offlineCandidates: Extract<ChannelCommand, { type: "signal" }>[] = [];

  constructor(private readonly session: ChannelConnectionPort) {}

  /** Opens the attempt's socket once the room runtime has loaded; a newer attempt or the close abandons the wait. */
  open(pending: Promise<void> | void, attempt: () => JoinAttempt): Promise<void> | void {
    this.pendingRuntime = pending || undefined;
    if (!pending) return this.openSocket(attempt);
    if (this.session.view().connection === "closed") this.session.patch({ connection: "connecting" });
    return pending.then(() => {
      if (this.pendingRuntime !== pending) return;
      this.pendingRuntime = undefined;
      try { this.openSocket(attempt); }
      catch (error) {
        debugError("channel", "join-initialization-failed", error);
        this.session.close("disconnected");
      }
    }, error => {
      if (this.pendingRuntime !== pending) return;
      debugError("channel", "room-runtime-failed", error);
      const unsupported = typeof WebAssembly === "undefined" || error instanceof WebAssembly.CompileError || error instanceof WebAssembly.LinkError;
      this.session.close(unsupported ? "webassembly_unavailable" : "room_runtime_unavailable");
    });
  }

  private openSocket(attempt: () => JoinAttempt): void {
    const url = new URL("/channel", location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url);
    const decoder = new ChannelEventDecoder();
    const join = attempt();
    this.socket = socket;
    this.welcomedAt = undefined;
    this.awaitingWelcome = { socket, since: performance.now() };
    this.session.patch({ connection: this.session.view().sessionId ? "reconnecting" : "connecting" });
    socket.onopen = async () => {
      if (this.socket !== socket || this.session.closed()) return;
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
      if (event.type === "welcome") {
        this.answersEveryRequest = event.answersEveryRequest === true;
        if (this.awaitingWelcome?.socket === socket) this.awaitingWelcome = undefined;
      }
      try {
        if (join.receive(event, wireBytes)) this.welcomedAt = performance.now();
      } catch (error) {
        debugError("channel", "message-receive-failed", error, { type: event.type });
        try { this.session.close("disconnected"); }
        catch (closeError) { debugError("channel", "message-receive-close-failed", closeError, { type: event.type }); }
      }
    };
    socket.onclose = () => {
      socket.onmessage = null; // Retire this socket's picture decoder.
      if (this.socket !== socket || this.session.closed()) return;
      this.lose();
    };
    socket.onerror = () => { /* The close event owns retry. */ };
  }

  /** The current socket is lost, closed or given up: what waited on it fails, the wait shows, and the next attempt
   *  waits out the reconnect delay, which starts again from the first after a connection that lasted. */
  private lose(): void {
    // Count only the connection lifetime, excluding recovery and cleanup.
    if (this.welcomedAt !== undefined && performance.now() - this.welcomedAt >= 5_000) this.retryFloorMs = reconnectFloorMs;
    this.socket = null;
    this.session.lost();
    this.retryLater();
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

  /** Writes on the open socket; with none open the command is dropped. */
  write(command: ChannelCommand & { requestId?: string }): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    this.socket.send(encodeChannelCommand(command));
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
  }

  private candidateReplay(pairId: string): ReplayCandidates | undefined {
    if (!this.offlineCandidates.some(command => command.pairId === pairId)) return;
    const socket = this.socket;
    return (sdp, completed) => {
      if (this.socket !== socket || socket?.readyState !== WebSocket.OPEN || this.session.view().connection !== "connected") return;
      this.offlineCandidates = this.offlineCandidates.filter(command => {
        if (command.pairId !== pairId) return true;
        const candidate = command.payload.candidate;
        if (!candidate || !this.session.media().currentLocalCandidate(pairId, candidate)) return false;
        if (candidateGeneration({sdp}, candidate) !== candidate.usernameFragment) return true;
        this.write(command);
        // Keep a pending offer's ICE through glare until an answer completes the exchange.
        return !completed;
      });
    };
  }

  /** Sends while connected; meanwhile an ICE candidate is held for a resumed session, which may still use it. */
  send(command: ChannelCommand): void {
    if (this.session.view().connection === "connected") this.write(command);
    else if (command.type === "signal" && command.payload.candidate && this.offlineCandidates.length < MAX_PENDING_SIGNALS) this.offlineCandidates.push(command);
  }

  /** The resumed session keeps its pairs: each renegotiates and replays the held candidates that are still current. */
  resync(): void {
    this.offlineCandidates = this.offlineCandidates.filter(({pairId, payload}) =>
      payload.candidate && this.session.media().currentLocalCandidate(pairId, payload.candidate));
    this.session.media().resync(pairId => this.candidateReplay(pairId));
  }

  /** A released session's pairs are gone, and with them the candidates held for them. */
  forgetCandidates(): void {
    this.offlineCandidates = [];
  }

  reconnect = (): void => {
    if (this.retry) clearTimeout(this.retry.timer);
    this.retry = null;
    const old = this.socket;
    this.socket = null;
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
      return;
    }
    const socket = this.socket, unwelcomed = this.awaitingWelcome;
    if (socket && unwelcomed?.socket === socket && !document.hidden && performance.now() - unwelcomed.since >= LONG_WAIT_MS
      && this.session.canReplaceAttempt()) {
      this.reconnect();
      return;
    }
    this.checkLiveness();
  };

  /** An open connection must answer a read that changes nothing within that read's own deadline, which already allows
   *  for the server's largest frames ahead of the reply. Frames that keep arriving show only the way down, so a
   *  connection that leaves the read unanswered is lost and joins again after the reconnect delay. One check runs at a
   *  time and only while the page is shown, so a timer that a hidden or frozen page fires late condemns nothing; queued
   *  sends defer it, as the read would only wait behind them. */
  checkLiveness = (): void => {
    const socket = this.socket;
    if (!socket || this.livenessCheck === socket || this.session.view().connection !== "connected" || socket.bufferedAmount > 0 || document.hidden) return;
    this.livenessCheck = socket;
    const hiding = new AbortController();
    const hidden = () => { if (document.hidden) hiding.abort(); };
    document.addEventListener("visibilitychange", hidden);
    void this.session.request({ type: "profiles", ids: [] }, { signal: hiding.signal, liveness: true }).catch((error: unknown) => {
      if (error instanceof Error && error.message === "request_timeout" && this.socket === socket) {
        this.lose();
        socket.close();
      }
    }).finally(() => {
      document.removeEventListener("visibilitychange", hidden);
      if (this.livenessCheck === socket) this.livenessCheck = undefined;
    });
  };

  /** Ends the connection for the session's close: no further attempt starts, and an open socket says leave first. */
  leave(): void {
    this.pendingRuntime = undefined;
    if (this.retry) clearTimeout(this.retry.timer);
    this.retry = null;
    this.write({ type: "leave" });
    const socket = this.socket;
    this.socket = null;
    socket?.close();
  }
}
