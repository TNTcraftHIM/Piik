import { U32_MAX } from "../../shared/core-limits";
import { readRoomPreferences, saveRoomPreferences } from "../lib/room-preferences";
import { waitForConnectionOperation } from "../webrtc/connection-operation";
import { RTC_STATS_SAMPLE_MS } from "../webrtc/stats";
import type { ChannelApp, NativeRelayCapacity } from "./app-link";
import type { ChannelAttachments } from "./attachments";
import type { ByteDelivery } from "./byte-delivery";
import type { ChannelConversation } from "./conversation";
import type { ChannelMedia } from "./media";
import type { ChannelCommand, ChannelSnapshot } from "./protocol";
import { encodeRoutingSnapshot } from "./routing-snapshot";
import type { SenderRates } from "./sender-rates";
import type { ChannelView } from "./types";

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

/** What forwarding uses from the session, which keeps the connection, the App link, the media engines and the view. */
export interface ForwardingPlanPort {
  view(): ChannelView;
  /** The last authority snapshot, before local projection. */
  snapshot(): ChannelSnapshot | undefined;
  app(): ChannelApp | undefined;
  closed(): boolean;
  /** The shared rules, which exist once the room runtime has loaded. */
  forwardingBudget(): ReturnType<ChannelConversation["forwardingBudget"]>;
  limitedCopies(): ReturnType<ChannelConversation["limitedCopies"]>;
  media(): Pick<ChannelMedia, "update" | "refreshLocalScreenSizes" | "screenCopyLimits" | "senderRates" | "screenCopyStartupCost" | "screenCopyInputPending">;
  delivery(): Pick<ByteDelivery, "update">;
  attachments(): Pick<ChannelAttachments, "update" | "reset">;
  send(command: ChannelCommand): void;
  write(command: ChannelCommand & { requestId?: string }): void;
  action<T>(key: string, work: () => Promise<T>, reportError?: boolean): Promise<T>;
  /** Runs after every applied plan. */
  planned(): void;
  patch(patch: Partial<Pick<ChannelView, "forwardingLimit" | "appForwarding">>): void;
}

/**
 * This page's share of the room's forwarding. It owns the admitted session's forwarding budget and copy
 * rule from the shared runtime, the watch over the screen copies it sends and the one pending measurement
 * of a copy's cost. A lost connection pauses the watch and the measurement; the session's release frees
 * the rest.
 */
export class ForwardingPlan {
  private forwardingBudget: ReturnType<ChannelConversation["forwardingBudget"]>;
  private limitedCopies: ReturnType<ChannelConversation["limitedCopies"]>;
  private limitedWatch?: { timer?: ReturnType<typeof setTimeout> };
  private screenCopyRead?: { pending: PendingScreenCopy | PendingScreenReference; controller: AbortController };

  constructor(private readonly session: ForwardingPlanPort) {}

  /** Starts the rules for an admitted session, or tells them it resumed, and returns its forwarding limit. */
  admit(identityKey: string, resumed: boolean): number {
    const forwardingLimit = resumed ? this.session.view().forwardingLimit : readRoomPreferences("forwardingLimitByIdentity")[identityKey] ?? -1;
    this.forwardingBudget ??= this.session.forwardingBudget();
    this.limitedCopies ??= this.session.limitedCopies();
    if (resumed) this.forwardingBudget?.reconnected();
    return forwardingLimit;
  }

  capacityReply(requestId: string): void {
    this.forwardingBudget?.capacity_reply(requestId);
  }

  forgetDeselected(previous: ChannelSnapshot | undefined, state: ChannelSnapshot): void {
    if (previous && this.limitedCopies) {
      const active = new Set(state.publications.filter(publication => !publication.paused).map(publication => publication.id));
      const current = new Map(state.pairs.map(pair => [pair.id, new Set(pair.outgoing
        .filter(flow => flow.selected && active.has(flow.publicationId)).map(flow => flow.id))]));
      for (const pair of previous.pairs) for (const flow of pair.outgoing) {
        if (flow.selected && !current.get(pair.id)?.has(flow.id)) this.limitedCopies.forget(pair.id, flow.id);
      }
    }
  }

  endpointsChanged(): void {
    this.cancelScreenCopyRead();
  }

  /** A received flow that this page forwards became usable, so the plan can now send its copies. */
  flowReady(command: ChannelCommand): void {
    if (command.type === "flow_state" && (command.state === "decoded" || command.state === "forwardable")) queueMicrotask(() => {
      const { sessionId, self, connection } = this.session.view(), state = this.session.snapshot();
      if (this.session.closed() || !sessionId || !self || !state || connection !== "connected") return;
      if (state.pairs.some(pair => pair.outgoing.some(flow => flow.inputFlowId === command.flowId))) {
        this.apply(sessionId, state, self.id);
      }
    });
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

  apply(sessionId: string, state: ChannelSnapshot, userId: string | undefined): void {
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
      } : { snapshot: state, commands: [], capacity: [], pending: null, pendingReference: null };
    const { pairs, files, watchBytes } = result.snapshot;
    this.session.delivery().update(sessionId, watchBytes, pairs);
    this.session.media().update(sessionId, { ...state, pairs }, connected);
    if (userId) this.session.attachments().update(sessionId, { domainId: state.channel.id, userId }, files, state.channel.rooms);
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
    if (!rule || this.limitedWatch || this.session.view().connection !== "connected") return;
    const watch: { timer?: ReturnType<typeof setTimeout> } = this.limitedWatch = {};
    const read = async () => {
      const local = new Set(this.session.snapshot()?.linkedOutputs?.localMedia);
      const resizing = this.session.media().refreshLocalScreenSizes(local);
      const copies = await this.session.media().screenCopyLimits(local);
      if (this.limitedWatch !== watch) return;
      if (this.session.view().connection === "connected") {
        for (const command of JSON.parse(rule.observe(JSON.stringify(copies))) as ChannelCommand[]) this.session.send(command);
        if (copies.length || resizing) {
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
    const active = this.screenCopyRead?.pending;
    if (pending && active) {
      if ("pairId" in pending && "pairId" in active && active.flowId === pending.flowId && active.pairId === pending.pairId
        && active.previousFlowId === pending.previousFlowId && active.checkId === pending.checkId) return;
      if ("costBps" in pending && "costBps" in active && active.checkId === pending.checkId && active.costBps === pending.costBps) return;
    }
    this.cancelScreenCopyRead();
    const budget = this.forwardingBudget;
    if (!pending || !budget || this.session.view().connection !== "connected") return;
    const controller = new AbortController();
    this.screenCopyRead = { pending, controller };
    const signal = controller.signal;
    const localOutputs = new Set(this.session.snapshot()?.linkedOutputs?.localMedia);
    const read = async (): Promise<SenderRates | null> => {
      if (await this.session.media().senderRates(localOutputs, signal) === null) return null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await waitForConnectionOperation(signal, () => new Promise<void>(resolve => {
          timer = setTimeout(resolve, RTC_STATS_SAMPLE_MS);
        }));
      } finally { clearTimeout(timer); }
      return this.session.media().senderRates(localOutputs, signal);
    };
    void read().catch(() => null).then(rates => {
      const state = this.session.snapshot(), userId = this.session.view().self?.id;
      if (signal.aborted || this.forwardingBudget !== budget || this.session.view().sessionId !== sessionId
        || this.session.view().connection !== "connected" || !state || !userId) return;
      this.screenCopyRead = undefined;
      const activePairs = rates ? state.pairs.filter(pair => {
        const path = rates.paths[pair.id];
        return path?.availableBps !== undefined && path.sentBps !== undefined
          && (path.sentBps > 0 || pair.outgoing.some(flow => rates.sentOutputs.includes(flow.id)));
      }) : [];
      if ("costBps" in pending) {
        const reference = activePairs[0];
        const fits = reference && rates
          ? JSON.parse(budget.screen_reference_fits(encodeRoutingSnapshot(state), JSON.stringify(rates), reference.id, pending.costBps)) as boolean | null
          : null;
        if (budget.resolve_screen_reference(JSON.stringify(pending), fits ?? undefined)) this.apply(sessionId, state, userId);
        return;
      }
      const target = state.pairs.find(pair => pair.id === pending.pairId);
      const request = target?.outgoing.find(flow => flow.id === pending.flowId && flow.publicationId === pending.publicationId);
      if (!target || !request) return;
      const reference = activePairs.find(pair => pair.outgoing.some(flow => flow.publicationId === pending.publicationId
        && (rates?.outputs[flow.id] ?? 0) > 0)) ?? activePairs[0];
      const measuredCost = rates && state.pairs.some(pair => rates.paths[pair.id] && pair.outgoing.some(flow =>
        flow.publicationId === pending.publicationId && !flow.presentation && (rates.outputs[flow.id] ?? 0) > 0));
      const cost = rates && (!reference || !measuredCost) ? this.session.media().screenCopyStartupCost(target, request) : undefined;
      if (rates && !measuredCost && cost === undefined && this.session.media().screenCopyInputPending(request)) return;
      if (!reference && pending.checkId) {
        if (budget.resolve_screen_copy_without_reference(JSON.stringify(pending), cost)) this.apply(sessionId, state, userId);
        return;
      }
      if (reference && rates && !measuredCost && cost !== undefined) rates.copyCosts[pending.publicationId] = cost;
      const fits = reference && rates
        ? JSON.parse(budget.screen_copy_fits(encodeRoutingSnapshot(state), JSON.stringify(rates), JSON.stringify(pending), reference.id)) as boolean | null
        : null;
      const resolved = fits === null && pending.checkId
        ? budget.resolve_screen_copy_without_reference(JSON.stringify(pending))
        : budget.resolve_screen_copy(JSON.stringify(pending), fits === true);
      if (resolved) this.apply(sessionId, state, userId);
    });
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
    }, false);

  suspend(): void {
    this.cancelScreenCopyRead();
    clearTimeout(this.limitedWatch?.timer);
    this.limitedWatch = undefined;
    const copies = this.session.snapshot()?.pairs.flatMap(pair => pair.outgoing.map(flow => [pair.id, flow.id, null])) ?? [];
    this.limitedCopies?.observe(JSON.stringify(copies));
  }

  release(readmit: boolean): void {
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
