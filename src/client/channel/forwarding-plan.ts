import { U32_MAX } from "../../shared/core-limits";
import { debugEvent } from "../lib/debug";
import { readRoomPreferences, saveRoomPreferences } from "../lib/room-preferences";
import { waitForConnectionOperation } from "../webrtc/connection-operation";
import { RTC_STATS_SAMPLE_MS } from "../webrtc/stats";
import type { ChannelApp, NativeRelayCapacity } from "./app-link";
import type { ChannelAttachments } from "./attachments";
import type { ByteDelivery } from "./byte-delivery";
import type { ChannelConversation } from "./conversation";
import type { ChannelMedia } from "./media";
import { can, type ChannelCommand, type ChannelSnapshot } from "./protocol";
import { encodeRoutingSnapshot } from "./routing-snapshot";
import { externalScreenCopies, type SenderRates } from "./sender-rates";
import type { ChannelView } from "./types";

interface LimitedWatch {
  updated?: boolean;
  timer?: ReturnType<typeof setTimeout>;
  retired?: Set<string>;
}

interface PendingScreenCopy {
  pairId: string;
  flowId: string;
  publicationId: string;
  previousFlowId?: string | null;
  checkId?: string;
}

interface PendingScreenReference {
  checkId: string;
  costBps: number;
}

interface ScreenCopyDecision {
  fits: boolean | null;
  /** Price to delegate when the linked sender has no usable local reference. */
  costBps: number | null;
  referenceCostBps?: number | null;
  availableBps?: number;
  sentBps?: number;
}

/** What forwarding uses from the session, which keeps the connection, the App link, the media engines and the view. */
export interface ForwardingPlanPort {
  view(): ChannelView;
  /** The last authority snapshot, before local projection. */
  snapshot(): ChannelSnapshot | undefined;
  app(): ChannelApp | undefined;
  closed(): boolean;
  /** Whether the room lost its writer, or has it back, only a moment ago. */
  settling(roomId: string): boolean;
  /** The shared rules, which exist once the room runtime has loaded. */
  forwardingBudget(): ReturnType<ChannelConversation["forwardingBudget"]>;
  limitedCopies(): ReturnType<ChannelConversation["limitedCopies"]>;
  media(): Pick<ChannelMedia, "update" | "refreshLocalScreenSizes" | "screenCopyLimits" | "forgetScreenLimit" | "senderRates" | "videoSendSamples" | "screenCopyStartupCost" | "screenCopyInputPending">;
  delivery(): Pick<ByteDelivery, "update">;
  attachments(): Pick<ChannelAttachments, "update" | "reset">;
  send(command: ChannelCommand): void;
  write(command: ChannelCommand & { requestId?: string }): void;
  action<T>(key: string, work: () => Promise<T>): Promise<T>;
  /** Runs after every applied plan. */
  planned(): void;
  patch(patch: Partial<Pick<ChannelView, "forwardingLimit" | "appForwarding">>): void;
}

/**
 * The plan while its rules are still loading: neither granted nor refused. What the page would pass on and every
 * screen copy wait in it, since the budget and the copy rule decide both. The person's own voice, which no rule
 * limits, goes out, and everything the page receives arrives.
 */
function withoutRuledOutputs({ publications, pairs, files, watchBytes }: ChannelSnapshot): Pick<ChannelSnapshot, "watchBytes" | "pairs" | "files"> {
  const voices = new Set(publications.filter(publication => publication.kind === "voice").map(publication => publication.id));
  const held = <Plan extends { upstream: string | null; downstream: string[] }>(plan: Plan): Plan =>
    plan.upstream === null ? plan : { ...plan, downstream: [] };
  return {
    pairs: pairs.map(pair => ({ ...pair, outgoing: pair.outgoing.filter(flow => !flow.inputFlowId && voices.has(flow.publicationId)) })),
    files: files.map(held), watchBytes: watchBytes.map(held),
  };
}

/**
 * This page's share of the room's forwarding. It owns the admitted session's forwarding budget and copy
 * rule from the shared runtime, the watch over the screen copies it sends and the one pending measurement
 * of a copy's cost. A session admitted before the runtime has loaded holds its plan and offers no capacity until
 * the rules arrive. A lost connection pauses the watch and the measurement; the session's release frees the rest.
 */
export class ForwardingPlan {
  private forwardingBudget: ReturnType<ChannelConversation["forwardingBudget"]>;
  /** Room binding to pending capacity request until the shared budget takes over. */
  private readonly pendingCapacity = new Map<string, string>();
  private limitedCopies: ReturnType<ChannelConversation["limitedCopies"]>;
  private limitedWatch?: LimitedWatch;
  private screenCopyRead?: { pending: PendingScreenCopy | PendingScreenReference; localOutputs: Set<string>; controller: AbortController };

  constructor(private readonly session: ForwardingPlanPort) {}

  /** Starts the rules for an admitted session, or tells them it resumed, and returns its forwarding limit. */
  admit(identityKey: string, resumed: boolean): number {
    const forwardingLimit = resumed ? this.session.view().forwardingLimit : readRoomPreferences("forwardingLimitByIdentity")[identityKey] ?? -1;
    this.pendingCapacity.clear();
    this.takeRules();
    if (resumed) this.forwardingBudget?.reconnected();
    return forwardingLimit;
  }

  private takeRules(): void {
    this.forwardingBudget ??= this.session.forwardingBudget();
    if (this.forwardingBudget) this.pendingCapacity.clear();
    this.limitedCopies ??= this.session.limitedCopies();
  }

  /** The runtime has loaded: a plan held until now applies under its rules. */
  rulesLoaded(): void {
    this.takeRules();
    this.reapply();
  }

  /** Applies the current plan again while the session is connected, where it is still needed. */
  reapply(needed: (state: ChannelSnapshot) => boolean = () => true): void {
    const { sessionId, self, connection } = this.session.view(), state = this.session.snapshot();
    if (this.session.closed() || !sessionId || !self || !state || connection !== "connected") return;
    if (needed(state)) this.apply(sessionId, state, self.id);
  }

  capacityReply(requestId: string): void {
    this.forwardingBudget?.capacity_reply(requestId);
    for (const [binding, pending] of this.pendingCapacity) {
      if (pending === requestId) this.pendingCapacity.delete(binding);
    }
  }

  // Like the loaded budget, keep one outstanding request per live room binding.
  private noCapacity(sessionId: string, { channel }: ChannelSnapshot): (ChannelCommand & { requestId: string })[] {
    const updates: (ChannelCommand & { requestId: string })[] = [];
    const active = new Set<string>();
    for (const room of channel.rooms) {
      if (!room.available || !room.delivery || !can(room, "read") || room.relayOverride === 0
        || !(room.reading || room.participantSessionIds.includes(sessionId))) continue;
      const { bindingId } = room.delivery;
      active.add(bindingId);
      if (this.pendingCapacity.has(bindingId)) continue;
      const requestId = crypto.randomUUID();
      this.pendingCapacity.set(bindingId, requestId);
      updates.push({ type: "relay_capacity", roomId: room.id, capacity: 0, requestId });
    }
    for (const id of this.pendingCapacity.keys()) if (!active.has(id)) this.pendingCapacity.delete(id);
    return updates;
  }

  forgetDeselected(previous: ChannelSnapshot | undefined, state: ChannelSnapshot): void {
    if (!previous?.pairs.length || !this.limitedCopies) return;
    const sent = externalScreenCopies(previous.publications, new Set(previous.linkedOutputs?.localMedia));
    const sending = externalScreenCopies(state.publications, new Set(state.linkedOutputs?.localMedia));
    const current = new Map<string, string>();
    for (const pair of state.pairs) for (const flow of pair.outgoing) {
      if (sending(flow)) current.set(flow.id, pair.id);
    }
    for (const pair of previous.pairs) for (const flow of pair.outgoing) {
      if (!sent(flow) || current.get(flow.id) === pair.id) continue;
      // A finished read can still be waiting for another sender in the same batch.
      this.limitedWatch?.retired?.add(flow.id);
      this.session.media().forgetScreenLimit(pair.id, flow.id);
      this.limitedCopies.forget(pair.id, flow.id);
    }
  }

  endpointsChanged(): void {
    this.cancelScreenCopyRead();
  }

  /** A received flow that this page forwards became usable, so the plan can now send its copies. */
  flowReady(command: ChannelCommand): void {
    if (command.type === "flow_state" && (command.state === "decoded" || command.state === "forwardable")) queueMicrotask(() =>
      this.reapply(state => state.pairs.some(pair => pair.outgoing.some(flow => flow.inputFlowId === command.flowId))));
  }

  rememberApp(next: NativeRelayCapacity): void {
    const current = this.session.view().appForwarding;
    if (current && current.sessionId === next.sessionId && next.seq < current.seq) return;
    if (current && current.sessionId === next.sessionId && current.seq === next.seq
      && current.minValidSeq === next.minValidSeq
      && current.relayOverride === next.relayOverride
      && JSON.stringify(current.retained) === JSON.stringify(next.retained)) return;
    this.session.patch({ appForwarding: next });
    const { sessionId, self } = this.session.view(), state = this.session.snapshot();
    if (sessionId && self && state && state.linkedForwarding?.appSessionId === next.sessionId) {
      this.apply(sessionId, state, self.id);
    }
  }

  apply(sessionId: string, state: ChannelSnapshot, userId: string | undefined, changedWriters?: ReadonlySet<string>): void {
    const connected = this.session.view().connection === "connected";
    if (connected && this.session.view().appForwarding) {
      const linked = state.linkedForwarding?.appSessionId;
      if (linked && linked !== this.session.view().appForwarding!.sessionId
        || !linked && this.session.app()?.admittedEndpoint !== this.session.view().appForwarding!.sessionId) {
        this.session.patch({ appForwarding: null });
      }
    }
    const appForwarding = this.session.view().appForwarding;
    const localApp = appForwarding && state.linkedForwarding?.appSessionId === appForwarding.sessionId
      ? JSON.stringify({
        appSessionId: appForwarding.sessionId,
        limit: appForwarding.relayOverride,
        seq: appForwarding.seq,
        minValidSeq: appForwarding.minValidSeq,
        retained: appForwarding.retained,
      }) : undefined;
    const limit = this.session.view().forwardingLimit;
    const budget = this.forwardingBudget;
    const result = userId && budget
      ? JSON.parse(budget.apply(limit < 0 ? undefined : limit, sessionId, encodeRoutingSnapshot(state),
        connected, localApp)) as {
        snapshot: Pick<ChannelSnapshot, "watchBytes" | "pairs" | "files">;
        commands: ChannelCommand[];
        capacity: (ChannelCommand & { requestId: string })[];
        pending?: PendingScreenCopy | null;
        pendingReference?: PendingScreenReference | null;
      } : { snapshot: budget ? state : withoutRuledOutputs(state), commands: [], capacity: connected && !budget ? this.noCapacity(sessionId, state) : [],
        pending: null, pendingReference: null };
    const { pairs, files, watchBytes } = result.snapshot;
    this.session.delivery().update(sessionId, watchBytes, pairs);
    this.session.media().update(sessionId, { ...state, pairs }, connected, roomId => this.session.settling(roomId));
    if (userId) this.session.attachments().update(sessionId, { domainId: state.channel.id, userId }, files, state.channel.rooms,
      { changes: changedWriters, waiting: this.session.view().recoveringRooms });
    else this.session.attachments().reset();
    for (const update of result.capacity) this.session.write(update);
    for (const command of result.commands) this.session.send(command);
    this.observeScreenCopy(sessionId, result.pending, result.pendingReference);
    this.watchLimitedCopies();
    this.session.planned();
  }

  /**
   * While this page sends screen copies, each window of them goes to the shared run rule and its reports to the
   * room. The watch rests when the page sends none or is disconnected, and the next plan starts it again.
   */
  private watchLimitedCopies(): void {
    const rule = this.limitedCopies;
    if (!rule || this.session.view().connection !== "connected") return;
    if (this.limitedWatch) {
      this.limitedWatch.updated = true;
      return;
    }
    const watch: LimitedWatch = this.limitedWatch = {};
    const read = async () => {
      watch.updated = false;
      const local = new Set(this.session.snapshot()?.linkedOutputs?.localMedia);
      const resizing = this.session.media().refreshLocalScreenSizes(local);
      const retired = watch.retired = new Set<string>();
      const readings = await this.session.media().screenCopyLimits(local);
      if (this.limitedWatch !== watch) return;
      watch.retired = undefined;
      const copies = retired.size ? readings.filter(([, id]) => !retired.has(id)) : readings;
      if (this.session.view().connection === "connected") {
        for (const command of JSON.parse(rule.observe(JSON.stringify(copies))) as ChannelCommand[]) this.session.send(command);
        if (copies.length || resizing || watch.updated) {
          watch.timer = setTimeout(read, RTC_STATS_SAMPLE_MS);
          return;
        }
      }
      this.limitedWatch = undefined;
    };
    watch.timer = setTimeout(read, RTC_STATS_SAMPLE_MS);
  }

  private cancelScreenCopyRead(): void {
    this.screenCopyRead?.controller.abort();
    this.screenCopyRead = undefined;
  }

  private observeScreenCopy(sessionId: string, copy?: PendingScreenCopy | null, reference?: PendingScreenReference | null): void {
    const pending = copy ?? reference;
    const readInProgress = this.screenCopyRead;
    const local = this.session.snapshot()?.linkedOutputs?.localMedia ?? [];
    if (pending && readInProgress && readInProgress.localOutputs.size === local.length
      && local.every(id => readInProgress.localOutputs.has(id))) {
      const active = readInProgress.pending;
      if ("pairId" in pending && "pairId" in active && active.flowId === pending.flowId && active.pairId === pending.pairId
        && active.previousFlowId === pending.previousFlowId && active.checkId === pending.checkId) return;
      if ("costBps" in pending && "costBps" in active && active.checkId === pending.checkId && active.costBps === pending.costBps) return;
    }
    this.cancelScreenCopyRead();
    const budget = this.forwardingBudget;
    if (!pending || !budget || this.session.view().connection !== "connected") return;
    const controller = new AbortController();
    const localOutputs = new Set(local);
    this.screenCopyRead = { pending, controller, localOutputs };
    const signal = controller.signal;
    const nextWindow = async (): Promise<SenderRates | null> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await waitForConnectionOperation(signal, () => new Promise<void>(resolve => {
          timer = setTimeout(resolve, RTC_STATS_SAMPLE_MS);
        }));
      } finally { clearTimeout(timer); }
      return this.session.media().senderRates(localOutputs, signal);
    };
    const media = this.session.media();
    let baseline: ReadonlySet<string> | undefined;
    const read = async () => {
      if (await media.senderRates(localOutputs, signal) === null || signal.aborted) return null;
      if ("pairId" in pending && !pending.checkId) baseline = media.videoSendSamples();
      return nextWindow();
    };
    const decide = (rates: SenderRates | null): void => {
      const state = this.session.snapshot(), userId = this.session.view().self?.id;
      if (signal.aborted || this.forwardingBudget !== budget || this.session.view().sessionId !== sessionId
        || this.session.view().connection !== "connected" || !state || !userId) return;
      if ("costBps" in pending) {
        this.screenCopyRead = undefined;
        const fits = rates
          ? JSON.parse(budget.screen_reference_fits(encodeRoutingSnapshot(state), JSON.stringify(rates), pending.costBps)) as boolean | null
          : null;
        if (budget.resolve_screen_reference(JSON.stringify(pending), fits ?? undefined)) this.apply(sessionId, state, userId);
        return;
      }
      const target = state.pairs.find(pair => pair.id === pending.pairId);
      const request = target?.outgoing.find(flow => flow.id === pending.flowId && flow.publicationId === pending.publicationId);
      if (!target || !request) { this.screenCopyRead = undefined; return; }
      const measuredCost = rates && state.pairs.some(pair => rates.paths[pair.id] && pair.outgoing.some(flow =>
        flow.publicationId === pending.publicationId && !flow.presentation && (rates.outputs[flow.id] ?? 0) > 0));
      const cost = rates && !measuredCost ? media.screenCopyStartupCost(target, request) : undefined;
      if (rates && !measuredCost && cost === undefined && media.screenCopyInputPending(request)) {
        this.screenCopyRead = undefined;
        return;
      }
      if (rates && cost !== undefined) rates.copyCosts[pending.publicationId] = cost;
      const candidate = JSON.stringify(pending);
      const decision: ScreenCopyDecision | null = rates
        ? JSON.parse(budget.screen_copy_decision(encodeRoutingSnapshot(state), JSON.stringify(rates), candidate))
        : null;
      // A first RTP counter cannot establish a rate. Allow one more window only when a
      // real sender just started and Core could not decide. Keep the same cancellable check.
      if (rates && baseline && decision?.fits === null) {
        const previous = pending.previousFlowId, before = baseline;
        // Only the previous copy can restart under the same flow id.
        const sent = media.videoSendSamples(!!previous && before.has(previous));
        const started = (id: string) => sent.has(id) && (id === previous || !before.has(id)) && !rates.sentOutputs.includes(id);
        const fresh = previous ? started(previous) : cost && state.pairs.some(pair =>
          rates.paths[pair.id]?.availableBps !== undefined && pair.outgoing.some(flow =>
            flow.selected && !flow.presentation && !localOutputs.has(flow.id) && started(flow.id)));
        if (fresh) {
          baseline = undefined;
          void nextWindow().catch(() => null).then(decide);
          return;
        }
      }
      this.screenCopyRead = undefined;
      const resolved = decision?.fits == null && pending.checkId
        ? budget.resolve_screen_copy_without_reference(candidate, decision?.costBps ?? undefined)
        : budget.resolve_screen_copy(candidate, decision?.fits === true);
      if (!resolved) return;
      debugEvent("forwarding", "screen-copy-checked", {
        outcome: decision === null ? "no-sample" : decision.fits === null ? "unknown" : decision.fits ? "fits" : "insufficient",
        availableBps: decision?.availableBps ?? null, sentBps: decision?.sentBps ?? null,
        costBps: decision?.referenceCostBps ?? decision?.costBps ?? null, linked: !!pending.checkId,
      });
      this.apply(sessionId, state, userId);
    };
    void read().catch(() => null).then(decide);
  }

  setLimit = (forwardingLimit: number): void => {
    const { self, sessionId } = this.session.view(), state = this.session.snapshot();
    if (!self || !sessionId || !state || !Number.isInteger(forwardingLimit) || forwardingLimit < -1 || forwardingLimit > U32_MAX) return;
    const key = JSON.stringify([state.channel.id, self.id]);
    saveRoomPreferences({ forwardingLimitByIdentity: { ...readRoomPreferences("forwardingLimitByIdentity"), [key]: forwardingLimit } });
    this.session.patch({ forwardingLimit });
    this.apply(sessionId, state, self.id);
  };
  appRelayCapacity = async (signal?: AbortSignal): Promise<NativeRelayCapacity> => {
    signal?.throwIfAborted();
    const app = this.session.app();
    const owner = this.session.snapshot()?.linkedForwarding?.appSessionId;
    if (!app?.connected) throw new Error("app_disconnected");
    const result = await app.relayCapacity(signal);
    signal?.throwIfAborted();
    if (this.session.app() !== app || !app.connected) throw new Error("app_disconnected");
    if (this.session.snapshot()?.linkedForwarding?.appSessionId !== owner
        || owner !== undefined && result.sessionId !== owner) throw new Error("app_context_changed");
    this.rememberApp(result);
    return result;
  };
  setAppRelayOverride = (previous: NativeRelayCapacity, capacity: number | null): Promise<NativeRelayCapacity> =>
    this.session.action("app-relay", async () => {
      const app = this.session.app();
      const owner = this.session.snapshot()?.linkedForwarding?.appSessionId;
      if (!app?.connected) throw new Error("app_disconnected");
      if (owner !== undefined && previous.sessionId !== owner) throw new Error("app_context_changed");
      const result = await app.setRelayCapacity(previous, capacity);
      if (this.session.app() !== app || !app.connected || result.sessionId !== previous.sessionId) throw new Error("app_disconnected");
      if (this.session.snapshot()?.linkedForwarding?.appSessionId !== owner) throw new Error("app_context_changed");
      this.rememberApp(result);
      return result;
    });

  suspend(): void {
    this.cancelScreenCopyRead();
    clearTimeout(this.limitedWatch?.timer);
    this.limitedWatch = undefined;
    if (!this.limitedCopies) return;
    const copies = this.session.snapshot()?.pairs.flatMap(pair => pair.outgoing.map(flow => {
      this.session.media().forgetScreenLimit(pair.id, flow.id);
      return [pair.id, flow.id, null];
    })) ?? [];
    this.limitedCopies.observe(JSON.stringify(copies));
  }

  release(readmit: boolean): void {
    this.pendingCapacity.clear();
    this.cancelScreenCopyRead();
    this.forwardingBudget?.free();
    this.forwardingBudget = undefined;
    if (!readmit && this.session.view().appForwarding !== null) this.session.patch({ appForwarding: null });
    clearTimeout(this.limitedWatch?.timer);
    this.limitedWatch = undefined;
    this.limitedCopies?.free();
    this.limitedCopies = undefined;
  }
}
