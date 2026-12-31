import { INPUT_ROUTE_RESUME_MS as ROUTE_RESUME_MS } from "../../shared/core-limits";
import type { InputTransport } from "./input-route";
import { debugError, debugEvent, debugSample, registerDebugCollector } from "../lib/debug";
import { controlRequest, remoteInputStateSchema, remoteTextAvailable, remoteGamepadAvailable, type RemoteInputState, type RemoteGamepadReport } from "./protocol";
export type { RemoteInputState } from "./protocol";
const MAX_QUEUED_PLAINTEXT_BYTES = 8192;
const MAX_COALESCED_GAMEPAD_BYTES = 2048;
const INITIAL_SYNC_DELAYS_MS = [1_000, 2_000, 4_000, 8_000];

// Local virtual inputs have their own source. Physical devices use the default source.
type KeyInput = { type: "key"; code: string; down: boolean; source?: symbol; repeat?: boolean };
type ButtonInput = { type: "button"; button: number; down: boolean; source?: symbol };

export type RemoteInputEvent =
  | { type: "move"; x: number; y: number }
  | { type: "relative"; dx: number; dy: number }
  | KeyInput
  | { type: "text"; text: string }
  | ButtonInput
  | { type: "wheel"; delta: number }
  | { type: "gamepad"; gamepad: RemoteGamepadReport }
  | { type: "gamepad-reset" }
  | { type: "gamepad-stop" }
  | { type: "reset" };

type PointerInput = Extract<RemoteInputEvent, { type: "move" | "relative" }>;
export type RemoteInputInterruption = "request-not-approved" | "request-ended" | "control-ended";

// Owns input intent and its exact Host grant. DOM capture and media routing
// consume this session; neither can revive an old approval after cancellation.
export class RemoteInputSession {
  private static project(state: RemoteInputState | null) {
    return state && { state: state.state, mode: state.mode, requestId: state.intent ?? null,
      reason: state.reason ?? null, inputFailed: state.inputFailed === true };
  }

  state: RemoteInputState | null = null;
  private intent: string | null = null;
  private disposed = false;
  private syncTimer?: ReturnType<typeof setTimeout>;
  private route?: {
    deadline: number;
    timer: ReturnType<typeof setTimeout>;
    aligned: boolean;
    offered: boolean;
    sent: boolean;
  };
  private releaseDiagnostics?: () => void;
  private pointer: PointerInput | null = null;
  private pointerTimer: ReturnType<typeof setTimeout> | null = null;
  private nextPointerAt = 0;
  private wheelFraction = 0;
  private readonly heldInputs = new Map<string | number, Set<symbol | undefined>>();

  private channel?: InputTransport;
  constructor(channel: InputTransport, private readonly changed: (state: RemoteInputState | null) => void,
    private readonly interrupted?: (interruption: RemoteInputInterruption) => void) {
    this.listen(channel);
  }

  private listen(channel: InputTransport): void {
    this.channel = channel;
    const scope = channel.route;
    if (scope) this.releaseDiagnostics = registerDebugCollector("remote-input", () => {
      debugSample("remote-input", "control-snapshot", () => ({ ...scope, control: RemoteInputSession.project(this.state) }));
    });
    channel.addEventListener("message", this.message);
    channel.addEventListener("close", this.closed);
    this.syncInitialState(0);
  }

  private detach(): void {
    this.stopSync();
    this.releaseDiagnostics?.();
    this.releaseDiagnostics = undefined;
    this.channel?.removeEventListener("message", this.message);
    this.channel?.removeEventListener("close", this.closed);
    this.channel = undefined;
  }

  get waitingForRoute(): boolean { return !!this.route; }

  /** Only a committed reroute may transfer the local choice. Never carry a grant or input queue. */
  beginRouteChange(): boolean {
    const state = this.state;
    if (this.disposed || !this.intent || !state || state.intent !== this.intent ||
        (!this.route && (!state.grant || (state.state !== "active" && state.state !== "suspended")))) return false;
    if (!this.route) {
      const deadline = performance.now() + ROUTE_RESUME_MS;
      this.route = { deadline, timer: setTimeout(() => this.release(), ROUTE_RESUME_MS), aligned: false, offered: false, sent: false };
    }
    this.detach();
    this.route.aligned = false;
    this.route.offered = false;
    this.route.sent = false;
    this.set({ state: "suspended", reason: "route", intent: this.intent, mode: state.mode, platform: state.platform });
    return true;
  }

  /** The caller owns publication and viewer continuity, and confirms the new displayed flow separately. */
  attachRoute(channel: InputTransport): boolean {
    if (!this.route || this.disposed || channel.readyState !== "open") return false;
    if (this.channel) return this.channel === channel;
    if (performance.now() >= this.route.deadline) { this.release(); return false; }
    this.listen(channel);
    return true;
  }

  setRouteReady(aligned: boolean): void {
    const route = this.route;
    if (!route || !this.channel) return;
    route.aligned = aligned;
    if (performance.now() >= route.deadline || (!aligned && route.sent)) { this.release(); return; }
    if (!aligned || !route.offered || route.sent) return;
    route.sent = true;
    if (!this.send({ type: "resume", intent: this.intent })) this.release();
  }

  private clearRoute(): void {
    clearTimeout(this.route?.timer);
    this.route = undefined;
  }

  // An open first hop does not mean every relay can forward the query or its reply yet.
  // Retry only the initial state read. Some shares never provide remote control.
  private syncInitialState(attempt: number): void {
    if (this.disposed || (this.state && !this.route) || this.channel?.readyState !== "open") return;
    const delay = INITIAL_SYNC_DELAYS_MS[attempt];
    if (delay !== undefined) {
      this.syncTimer = setTimeout(() => this.syncInitialState(attempt + 1), delay);
    }
    this.send({ type: "sync" });
  }

  private stopSync(): void {
    clearTimeout(this.syncTimer);
    this.syncTimer = undefined;
  }

  private set(state: RemoteInputState | null): void {
    this.stopSync();
    // Capability updates do not retire input belonging to the same active grant.
    if (state?.state !== "active" || this.state?.state !== "active" ||
        state.grant !== this.state.grant || state.intent !== this.state.intent) {
      this.clearPointer();
      this.nextPointerAt = 0;
      this.wheelFraction = 0;
      this.heldInputs.clear();
    }
    const scope = this.channel?.route;
    if (scope && (this.state?.state !== state?.state || this.state?.mode !== state?.mode ||
        this.state?.intent !== state?.intent || this.state?.reason !== state?.reason ||
        Boolean(this.state?.inputFailed) !== Boolean(state?.inputFailed))) {
      debugEvent("remote-input", "control-state", { ...scope,
        control: RemoteInputSession.project(state), previous: RemoteInputSession.project(this.state) });
    }
    this.state = state;
    this.changed(state);
  }

  private clearPointer(): void {
    if (this.pointerTimer !== null) clearTimeout(this.pointerTimer);
    this.pointerTimer = null;
    this.pointer = null;
  }

  private readonly flushPointer = (): void => {
    const pointer = this.pointer;
    this.clearPointer();
    if (pointer) {
      this.nextPointerAt = performance.now() + 4;
      this.sendInput(pointer);
    }
  };

  private readonly message = (event: MessageEvent): void => {
    if (this.disposed || typeof event.data !== "string") return;
    let decoded: unknown;
    try { decoded = JSON.parse(event.data); } catch { return; }
    const parsed = remoteInputStateSchema.safeParse(decoded);
    if (!parsed.success) return;
    const state = parsed.data;
    const route = this.route;
    if (route) {
      if (performance.now() >= route.deadline) {
        this.release();
        return;
      }
      if (state.state === "ready" && state.mode === this.state?.mode && state.reason === undefined &&
          state.capabilities?.includes("route-resume") && (!route.sent || state.intent === undefined)) {
        // Registration and sync can each offer the same route before the grant arrives.
        if (route.sent) return;
        this.stopSync();
        route.offered = true;
        this.setRouteReady(route.aligned);
        return;
      }
      if (state.intent && state.intent !== this.intent && (state.state === "active" || state.state === "suspended" || state.state === "pending")) return;
      const approved = route.sent && state.intent === this.intent && state.grant && state.mode === this.state?.mode &&
        (state.state === "active" || state.state === "suspended");
      this.clearRoute();
      if (!approved) {
        this.intent = null;
        this.reportInterruption();
        if (state.state === "active" || state.state === "suspended" || state.state === "pending") {
          this.send({ type: "release", intent: state.intent });
          this.set(null);
          return;
        }
      }
    }
    // Source availability is authoritative for every request. Pause/off may
    // reach us before the Host receives our new intent; it still ends it.
    const requested = this.intent !== null;
    if (state.state === "unavailable") this.intent = null;
    if (this.intent !== null && state.intent !== this.intent) return;
    if (this.intent === null && (state.state === "active" || state.state === "suspended" || state.state === "pending")) {
      this.send({ type: "release", intent: state.intent });
      return;
    }
    if (state.state !== "pending" && state.state !== "active" && state.state !== "suspended") {
      this.intent = null;
      if (requested && !state.reason && state.state !== "failed") this.reportInterruption(state);
    }
    this.set(state);
  };

  private readonly closed = (): void => {
    if (this.channel?.routeChanging && this.beginRouteChange()) return;
    this.clearRoute();
    if (this.intent !== null) this.reportInterruption();
    this.intent = null;
    this.set(null);
  };

  private reportInterruption(next?: RemoteInputState): void {
    if (this.state?.state === "active" || this.state?.state === "suspended") {
      this.interrupted?.("control-ended");
    } else if (this.state?.state === "pending") {
      const awaitingApproval = this.state.mode === "ask" && next?.mode === "ask" && next.state === "ready" && next.reason === undefined;
      this.interrupted?.(awaitingApproval ? "request-not-approved" : "request-ended");
    }
  }

  private send(event: object): boolean {
    if (this.disposed || this.channel?.readyState !== "open") return false;
    try {
      // A stalled input queue must not replay seconds of old actions later.
      if (this.channel.bufferedAmount > MAX_QUEUED_PLAINTEXT_BYTES) throw new Error("input queue stalled");
      this.channel.send(JSON.stringify(event));
      return true;
    } catch (error) {
      debugError("remote-input", "send-failed", error, { ...this.channel.route, state: this.state?.state, readyState: this.channel.readyState, bufferedAmount: this.channel.bufferedAmount });
      this.set(this.state && { ...this.state, state: "failed", grant: undefined });
      this.channel.close();
      return false;
    }
  }

  request(password?: string): boolean {
    if (this.route) return false;
    const intent = crypto.randomUUID().replaceAll("-", "");
    const command = controlRequest(intent, password);
    if (!command) return false;
    if (this.intent !== null) this.release();
    const state = this.state;
    if (!state) return false;
    this.intent = intent;
    if (!this.send(command)) return false;
    this.set({ ...state, state: "pending", grant: undefined, reason: undefined, inputFailed: undefined, intent });
    return true;
  }

  release(): void {
    if (this.route) {
      const offered = this.route.offered;
      this.clearRoute();
      const intent = this.intent;
      this.intent = null;
      this.send({ type: "release", intent });
      this.set(offered && this.state ? { ...this.state, state: "ready", reason: undefined, intent: undefined } : null);
      if (!offered) this.syncInitialState(0);
      return;
    }
    if (this.intent === null || !this.state) {
      if (this.state?.reason) this.set({ ...this.state, reason: undefined });
      return;
    }
    const intent = this.intent;
    const state = this.state;
    this.intent = null;
    if (this.send({ type: "release", intent })) this.set({ ...state, state: "ready", grant: undefined, intent: undefined, inputFailed: undefined });
  }

  /** True when this session accepted the event for sending or coalescing. */
  input(event: RemoteInputEvent): boolean {
    if ((event.type === "gamepad" || event.type === "gamepad-reset" || event.type === "gamepad-stop") && (!this.state || !remoteGamepadAvailable(this.state))) return false;
    if (this.state && event.type === "text" && !remoteTextAvailable(this.state)) return false;
    if (event.type === "move" || event.type === "relative") {
      if (this.state?.state !== "active") return false;
      // Absolute samples replace one another; relative samples accumulate.
      // Flush before a button/key transition to preserve drag and game input order.
      if (this.pointer && this.pointer.type !== event.type) this.flushPointer();
      this.pointer = event.type === "relative" && this.pointer?.type === "relative"
        ? { type: "relative", dx: this.pointer.dx + event.dx, dy: this.pointer.dy + event.dy }
        : event;
      // Send idle motion immediately; batch only inside the last send's interval.
      // This remains independent of rendering and owns no idle timer.
      if (this.pointerTimer === null) {
        const delay = this.nextPointerAt - performance.now();
        if (delay <= 0) this.flushPointer();
        else this.pointerTimer = setTimeout(this.flushPointer, delay);
      }
      return true;
    }
    if (event.type === "reset") {
      this.clearPointer();
      this.wheelFraction = 0;
      this.heldInputs.clear();
    } else this.flushPointer();
    return this.sendInput(event);
  }

  scroll(deltaY: number, deltaMode: number): void {
    if (this.state?.state !== "active") return;
    // Normalize browser pixel/line/page units to wheel ticks (120 per notch).
    // Common defaults: 100 px or 3 lines per notch; retain precision-pad fractions.
    this.wheelFraction -= deltaY * (deltaMode === 1 ? 40 : deltaMode === 2 ? 120 : 1.2);
    const delta = Math.trunc(this.wheelFraction);
    this.wheelFraction -= delta;
    if (delta) this.input({ type: "wheel", delta: Math.max(-1200, Math.min(1200, delta)) });
  }

  private sendInput(event: RemoteInputEvent): boolean {
    const state = this.state;
    if (!this.intent || !state?.grant || state.intent !== this.intent ||
        (state.state !== "active" && !((event.type === "reset" || event.type === "gamepad-reset" || event.type === "gamepad-stop") && state.state === "suspended"))) return false;
    if (event.type === "key") {
      const { type, code, down } = event;
      return this.holdTransition(code, down, event.source, event.repeat) && this.send({ type, code, down, grant: state.grant });
    } else if (event.type === "button") {
      const { type, button, down } = event;
      return this.holdTransition(button, down, event.source) && this.send({ type, button, down, grant: state.grant });
    } else if (event.type === "gamepad" && this.channel && this.channel.bufferedAmount > MAX_COALESCED_GAMEPAD_BYTES) {
      // Complete gamepad snapshots are level-triggered; drop under backpressure
      // so a brief transport hiccup never trips the stall cutoff.
      return false;
    }
    return this.send({ ...event, grant: state.grant });
  }

  private holdTransition(input: string | number, down: boolean, source?: symbol, repeat?: boolean): boolean {
    const holders = this.heldInputs.get(input);
    if (repeat) return down && holders?.has(source) === true;
    if (down) {
      if (holders) {
        holders.add(source);
        return false;
      }
      this.heldInputs.set(input, new Set([source]));
      return true;
    }
    if (!holders?.delete(source) || holders.size) return false;
    this.heldInputs.delete(input);
    return true;
  }

  dispose(): void {
    this.release();
    this.clearPointer();
    this.disposed = true;
    this.detach();
  }
}
