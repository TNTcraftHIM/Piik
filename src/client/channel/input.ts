import type { InputRouting } from "../../../crates/browser/src/room-host";
import { inputFrameFits } from "../remote-control/protocol";
import { EncryptedInput, type InputPacket, type InputTransport } from "../remote-control/input-route";
import { debugEvent } from "../lib/debug";
import { loadRoomHosting } from "./hosting";
import type { ChannelCommand, ChannelSnapshot } from "./protocol";
import { encodeRoutingSnapshot } from "./routing-snapshot";

type Runtime = Awaited<ReturnType<typeof loadRoomHosting>>;
interface Context { sessionId: string | null; state: ChannelSnapshot | null; connected: boolean }
interface Frame {
  publicationId: string; controllerSessionId: string; routeId: string; flowId: string;
  data?: InputPacket; closed?: true; ready?: true;
}
interface Hop { pairId: string; peerId: string; flowId: string }
interface Binding {
  publicationId: string; controllerSessionId: string; routeId: string;
  upstream: Hop | null; downstream: Hop | null;
}
interface Routed { frame: Frame; route: { nextHop: string | null; binding: Binding } }
interface Endpoint { pairId: string; flowId: string; channel: EncryptedInput; scope?: string }
interface RetryState { flowId: string; attempts: number; timer: ReturnType<typeof setTimeout> | null }

function controlScope(state: ChannelSnapshot, sessionId: string, id: string): string | undefined {
  const screen = state.publications.find(p => p.id === id);
  if (screen?.kind !== "screen" || screen.paused !== false) return;
  const room = state.channel.rooms.find(r => r.id === screen.roomId);
  const controller = state.sessions.find(s => s.id === sessionId);
  if (!controller?.online || !room?.available || !room.delivery || !room.can.includes("read")) return;
  return JSON.stringify([state.channel.id, sessionId, controller.userId, room.id, room.delivery.hostSessionId,
    room.delivery.bindingId, screen.sessionId, screen.userId]);
}

const MAX_REGISTRATION_RETRIES = 5;
const REGISTRATION_RETRY_BASE_MS = 1000;
const REGISTRATION_RETRY_MAX_MS = 8000;

/** Page-owned encrypted endpoints; shared Rust owns every committed hop. */
export class ChannelInput {
  private routing?: { state: ChannelSnapshot; sessionId: string; routes: InputRouting | undefined };
  private channels = new Map<string, { channel: RTCDataChannel; remove(): void }>();
  private endpoints = new Map<string, Endpoint>();
  private retries = new Map<string, RetryState>();
  private bindings = new Map<string, Binding>();
  private runtime: Runtime | undefined;
  private loading: Promise<Runtime> | undefined;

  constructor(private options: {
    context(): Context;
    register(command: Extract<ChannelCommand, { type: "input_register" }>): Promise<void>;
    send(peer: string, frame: string): boolean;
    changed(channels: ReadonlyMap<string, InputTransport>): void;
  }) {}

  diagnosticState() {
    return {
      channels: [...this.channels].map(([pairId, { channel }]) => ({ pairId, state: channel.readyState })),
      endpoints: [...this.endpoints].map(([publicationId, { pairId, flowId, channel }]) => ({
        publicationId, pairId, flowId, state: channel.readyState, bufferedBytes: channel.bufferedAmount,
      })),
      bindings: [...this.bindings.values()],
    };
  }

  setChannel(pairId: string, channel: RTCDataChannel | null): void {
    if (this.channels.get(pairId)?.channel === channel) return;
    if (this.channels.has(pairId)) {
      debugEvent("remote-input", "carrier-retired", { pairId, replacement: Boolean(channel) });
      this.retirePair(pairId);
    }
    this.channels.get(pairId)?.remove();
    this.channels.delete(pairId);
    if (channel) {
      const message = (event: MessageEvent) => {
        if (typeof event.data !== "string" || !inputFrameFits(event.data)) return;
        void this.receive(pairId, channel, event.data).catch(() => { /* Invalid input has no authority. */ });
      };
      const refresh = () => {
        debugEvent("remote-input", "carrier-open", { pairId });
        this.update();
      };
      const closed = () => { if (this.channels.get(pairId)?.channel === channel) this.setChannel(pairId, null); };
      channel.addEventListener("message", message);
      channel.addEventListener("open", refresh);
      channel.addEventListener("close", closed);
      this.channels.set(pairId, { channel, remove: () => {
        channel.removeEventListener("message", message);
        channel.removeEventListener("open", refresh);
        channel.removeEventListener("close", closed);
      } });
      if (channel.readyState === "open") debugEvent("remote-input", "carrier-open", { pairId });
    }
    this.update();
  }

  private retirePair(pairId: string): void {
    const { sessionId, state } = this.options.context();
    for (const [key, binding] of this.bindings) {
      const hops = [binding.upstream, binding.downstream].filter((hop): hop is Hop => hop !== null);
      if (!hops.some(hop => hop.pairId === pairId)) continue;
      if (sessionId && state && this.runtime && this.routes(this.runtime, state, sessionId)?.binding_current(JSON.stringify(binding))) {
        for (const hop of hops) if (hop.pairId !== pairId && this.channels.get(hop.pairId)?.channel.readyState === "open") {
          this.options.send(hop.peerId, JSON.stringify({ publicationId: binding.publicationId,
            controllerSessionId: binding.controllerSessionId, routeId: binding.routeId, flowId: hop.flowId, closed: true } satisfies Frame));
        }
      }
      this.bindings.delete(key);
    }
    for (const [id, endpoint] of this.endpoints) if (endpoint.pairId === pairId) this.retireEndpoint(id, endpoint);
  }

  private retireEndpoint(id: string, endpoint: Endpoint): void {
    const { sessionId, state, connected } = this.options.context();
    // Media can retire the old carrier before update(), or before its replacement opens.
    if (connected && state && sessionId && endpoint.scope && !globalThis.document?.hidden
      && state.subscriptions.includes(id) && endpoint.scope === controlScope(state, sessionId, id)) {
      const selected = state.pairs.flatMap(pair => pair.incoming.filter(flow => flow.publicationId === id && flow.selected));
      if (selected.length === 1 && selected[0].id !== endpoint.flowId) {
        endpoint.channel.closeForRouteChange();
        return;
      }
    }
    endpoint.channel.close();
  }

  update(): void {
    const { sessionId, state, connected } = this.options.context();
    this.retainRouting(state, sessionId);
    let changed = false;
    const selected = new Map<string, { pairId: string; flowId: string }>();
    if (sessionId && state) for (const pair of state.pairs) {
      if (this.channels.get(pair.id)?.channel.readyState !== "open") continue;
      for (const flow of pair.incoming) if (flow.selected && state.subscriptions.includes(flow.publicationId)
        && state.publications.some(publication => publication.id === flow.publicationId && publication.kind === "screen")) {
        selected.set(flow.publicationId, { pairId: pair.id, flowId: flow.id });
      }
    }
    for (const [id, retry] of this.retries) {
      const flow = selected.get(id);
      if (!connected || !flow || flow.flowId !== retry.flowId) this.clearRetry(id);
    }
    for (const [id, endpoint] of this.endpoints) {
      const flow = selected.get(id);
      if (flow?.pairId === endpoint.pairId && flow.flowId === endpoint.flowId && endpoint.channel.readyState !== "closed") {
        if (!state || !sessionId || endpoint.scope !== controlScope(state, sessionId, id)) endpoint.scope = undefined;
        continue;
      }
      this.retireEndpoint(id, endpoint);
      this.endpoints.delete(id);
      changed = true;
    }
    for (const [publicationId, flow] of selected) if (connected && globalThis.crypto?.subtle && !this.endpoints.has(publicationId)) {
      const retry = this.retries.get(publicationId);
      if (retry?.flowId === flow.flowId && (retry.timer !== null || retry.attempts >= MAX_REGISTRATION_RETRIES)) continue;
      const secret = crypto.getRandomValues(new Uint8Array(32));
      const identity = { endpointId: sessionId!.replaceAll("-", ""),
        secret: Array.from(secret, byte => byte.toString(16).padStart(2, "0")).join("") };
      const channel = new EncryptedInput(identity, { sent: 0n }, packet => {
        this.transmit({ publicationId, controllerSessionId: sessionId!, routeId: flow.flowId, flowId: flow.flowId,
          ...(packet.closed ? { closed: true as const } : { data: packet }) },
        () => this.endpoints.get(publicationId)?.channel === channel);
      }, flow.flowId.replaceAll("-", ""), { publicationId, ...flow });
      this.endpoints.set(publicationId, { ...flow, channel, scope: controlScope(state!, sessionId!, publicationId) });
      const details = { publicationId, ...flow };
      debugEvent("remote-input", "registration-started", details);
      channel.addEventListener("close", () => debugEvent("remote-input", "endpoint-closed", details), { once: true });
      void this.options.register({ type: "input_register", publicationId, flowId: flow.flowId, secret: Array.from(secret) })
        .then(() => {
          if (this.endpoints.get(publicationId)?.channel !== channel) return;
          this.clearRetry(publicationId);
          debugEvent("remote-input", "registration-accepted", details);
          // Only a previously accepted registration can refresh on close.
          const refresh = () => queueMicrotask(() => {
            if (this.endpoints.get(publicationId)?.channel === channel) this.update();
          });
          if (channel.readyState === "closed") refresh();
          else channel.addEventListener("close", refresh, { once: true });
        }, () => {
          debugEvent("remote-input", "registration-rejected", details);
          channel.close();
          if (this.endpoints.get(publicationId)?.channel === channel) {
            this.endpoints.delete(publicationId);
            this.options.changed(new Map([...this.endpoints].map(([id, endpoint]) => [id, endpoint.channel])));
            if (this.options.context().connected) this.scheduleRetry(publicationId, flow.flowId);
          }
        });
      changed = true;
    }
    if (sessionId && state && this.runtime) for (const [key, binding] of this.bindings) {
      if (!this.routes(this.runtime, state, sessionId)?.binding_current(JSON.stringify(binding))) this.bindings.delete(key);
    }
    if (changed) this.options.changed(new Map([...this.endpoints].map(([id, endpoint]) => [id, endpoint.channel])));
  }

  private retainRouting(state: ChannelSnapshot | null, sessionId: string | null): void {
    if (this.routing && (this.routing.state !== state || this.routing.sessionId !== sessionId)) {
      this.routing.routes?.free();
      this.routing = undefined;
    }
  }

  private routes(runtime: Runtime, state: ChannelSnapshot, sessionId: string) {
    this.retainRouting(state, sessionId);
    this.routing ??= { state, sessionId, routes: runtime.InputRouting.from_snapshot(sessionId, encodeRoutingSnapshot(state)) };
    return this.routing.routes;
  }

  private ready(): Promise<Runtime> {
    if (this.loading) return this.loading;
    const loading = this.loading = loadRoomHosting().then(async runtime => {
      await runtime.initializeRuntime();
      return this.runtime = runtime;
    });
    // A failed load is not a runtime; the next frame loads again.
    loading.catch(() => { if (this.loading === loading) this.loading = undefined; });
    return loading;
  }

  private key(frame: Frame): string { return `${frame.publicationId}:${frame.controllerSessionId}`; }

  private route(runtime: Runtime, frame: Frame, from?: string): Routed | null {
    const { sessionId, state } = this.options.context();
    if (!sessionId || !state) return null;
    const key = this.key(frame), binding = this.bindings.get(key);
    const routes = this.routes(runtime, state, sessionId);
    if (!routes) return null;
    const routed = JSON.parse(routes.route(JSON.stringify(frame), from,
      binding === undefined ? undefined : JSON.stringify(binding))) as Routed;
    if (routed.route.binding) this.bindings.set(key, routed.route.binding);
    if (frame.closed) this.bindings.delete(key);
    return routed;
  }

  private transmit(frame: Frame, owns: () => boolean): void {
    const send = (runtime: Runtime) => {
      if (!owns()) return;
      try {
        const routed = this.route(runtime, frame);
        if (routed?.route.nextHop) this.options.send(routed.route.nextHop, JSON.stringify(routed.frame));
      } catch { /* A retired route cannot send input. */ }
    };
    if (this.runtime) send(this.runtime);
    else void this.ready().then(send).catch(() => {});
  }

  private async receive(pairId: string, channel: RTCDataChannel, data: string): Promise<void> {
    const runtime = await this.ready();
    const context = this.options.context();
    if (this.channels.get(pairId)?.channel !== channel) return;
    const pair = context.state?.pairs.find(pair => pair.id === pairId);
    if (!pair) return;
    const frame = JSON.parse(data) as Frame;
    const routed = this.route(runtime, frame, pair.peerId);
    if (!routed) return;
    if (routed.route.nextHop) {
      this.options.send(routed.route.nextHop, JSON.stringify(routed.frame));
      return;
    }
    const endpoint = this.endpoints.get(frame.publicationId);
    if (!endpoint || frame.controllerSessionId !== context.sessionId || frame.routeId !== endpoint.flowId) return;
    if (frame.ready) endpoint.channel.send(JSON.stringify({ type: "sync" }));
    else if (frame.closed) endpoint.channel.close();
    else if (frame.data) {
      const packet = frame.data;
      if (packet.id === context.sessionId?.replaceAll("-", "") && packet.epoch === endpoint.channel.epoch && packet.data) endpoint.channel.receive(packet.data);
    }
  }

  private clearRetry(publicationId: string): void {
    const retry = this.retries.get(publicationId);
    if (!retry) return;
    if (retry.timer !== null) clearTimeout(retry.timer);
    this.retries.delete(publicationId);
  }

  private scheduleRetry(publicationId: string, flowId: string): void {
    const previous = this.retries.get(publicationId);
    const attempts = previous?.flowId === flowId ? previous.attempts + 1 : 1;
    if (previous?.timer) clearTimeout(previous.timer);
    if (attempts >= MAX_REGISTRATION_RETRIES) {
      this.retries.set(publicationId, { flowId, attempts, timer: null });
      return;
    }
    const delay = Math.min(REGISTRATION_RETRY_BASE_MS * (1 << (attempts - 1)), REGISTRATION_RETRY_MAX_MS);
    const timer = setTimeout(() => {
      const current = this.retries.get(publicationId);
      if (!current || current.timer !== timer) return;
      current.timer = null;
      this.update();
    }, delay);
    this.retries.set(publicationId, { flowId, attempts, timer });
  }

  close(publicationId: string): void {
    this.endpoints.get(publicationId)?.channel.close();
  }

  reset(): void {
    for (const id of [...this.retries.keys()]) this.clearRetry(id);
    for (const endpoint of this.endpoints.values()) endpoint.channel.close();
    this.endpoints.clear();
    for (const [pairId, channel] of this.channels) {
      debugEvent("remote-input", "carrier-retired", { pairId, replacement: false });
      channel.remove();
    }
    this.channels.clear();
    this.bindings.clear();
    this.retainRouting(null, null);
    this.options.changed(new Map());
  }
}
