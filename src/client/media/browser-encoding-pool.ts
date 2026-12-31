import { debugScreenProgress } from "../lib/debug-webrtc";
import { debugError, debugEvent, debugSample } from "../lib/debug";
import { EMPTY_METRICS, type ConnectionMetrics } from "../types";
import { bandwidthLimited, captureMetrics, collectConnectionMetricsFromReport, createStatsAccumulator, type LimitedWindow, type OutboundLimitation } from "../webrtc/stats";
import type { SenderCodecOutcome } from "../webrtc/sender-codec";
import { matchesVideoCodec, type SenderVideoCodec } from "../webrtc/video-codec";
import { sampleRtcStats, waitForConnectionOperation } from "../webrtc/connection-operation";
import { BrowserEncodingProducer } from "./browser-encoding-producer";
import { BROWSER_CARRIER_SIZE, type BrowserEncodingOutput } from "./browser-encoding-output";
import { codecIdentity, fits, nativeVideoBudget, negotiatedCodec, noRegression, observeVideo,
  projectEncodingMetrics, videoOutbound, type Observation } from "./browser-encoding-stats";
import { videoQualitySettingsEqual, type VideoSenderProfile } from "./quality";

export interface BrowserPooledSender {
  changeCodec(apply: () => Promise<SenderCodecOutcome>, family: SenderVideoCodec): Promise<SenderCodecOutcome>;
  updateProfile(profile: VideoSenderProfile): Promise<void>;
  carrierScale(): number | undefined;
  setPaused(paused: boolean): void;
  metrics(transport: ConnectionMetrics): ConnectionMetrics;
  /**
   * The window this member vouches for since it last answered: whether the network held its picture below what its
   * encoder had to send. undefined while the sender encodes for itself, and null where the member can vouch for none.
   */
  limited(): LimitedWindow | null | undefined;
  forgetLimitation(): void;
  dispose(): void;
}

type Output = ReturnType<BrowserEncodingOutput["snapshot"]>;
type Group = {
  producer: BrowserEncodingProducer; source: MediaStreamTrack; profile: VideoSenderProfile;
  codecKey: string; budget: number; ready: boolean; failed: boolean;
  report?: RTCStatsReport; output?: Observation;
  updating?: Promise<void>;
};
type Pending = { group: Group; selecting?: boolean; readySince?: number };
type WarmAdmission = { group: Group; groupBudget: number; budget: number; output: Observation; selectedDuring?: symbol };
type JoinRearm = WarmAdmission | {
  codecKey: string; profile: VideoSenderProfile; budget: number;
  width: number | null; height: number | null; fps: number | null; peers: number;
};
type Member = {
  id: string; source: MediaStreamTrack; sender: RTCRtpSender; connection: RTCPeerConnection;
  profile: VideoSenderProfile; encoded: BrowserEncodingOutput;
  configureCarrier: () => Promise<boolean>;
  requestKey: () => Promise<void>; onFatal: () => void; editing?: () => boolean;
  paused: boolean; disabled: boolean; readonly disposed: boolean; abort: AbortController; carrier: boolean;
  codec?: RTCRtpCodec; codecKey?: string; budget?: number; raw?: RTCOutboundRtpStreamStats;
  encoderStats: ReturnType<typeof createStatsAccumulator>;
  current?: Group; pending?: Pending; rearm?: JoinRearm;
  output?: Output; previousOutput?: Output; replacement?: Promise<void>;
  /** Last completed poll and the baseline consumed by the route observer. */
  limitation?: { group: Group; held: boolean; sample?: OutboundLimitation; read: boolean };
  profileChange?: { promise: Promise<void>; resolve(): void; reject(error: Error): void };
};

function resetMeasurements(member: Member): void {
  member.encoderStats = createStatsAccumulator();
  member.previousOutput = undefined;
  member.limitation = undefined;
}

function selectedCodec(parameters: RTCRtpSendParameters): RTCRtpCodec | undefined {
  return (parameters.encodings[0] as (RTCRtpEncodingParameters & { codec?: RTCRtpCodec }) | undefined)?.codec;
}

// M152 exposes BWE through getStats, not a bandwidth callback. The paired
// weak-entry probe bounds observation lag at this cadence; it is not a retry.
const BUDGET_SAMPLE_MS = 500;
// Bound how long an unconsumed ready candidate producer can remain preparing
// before retiring it independently of admission eligibility.
const OPTIONAL_JOIN_TIMEOUT_MS = 5_000;

/** One owner per captured source tree; connections retain their own RTP and transport. */
export class BrowserEncodingPool {
  private readonly members = new Set<Member>();
  private readonly groups = new Set<Group>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private polling?: symbol;
  private disposed = false;

  create(source: MediaStreamTrack, sender: RTCRtpSender, connection: RTCPeerConnection,
    profile: VideoSenderProfile, encoded: BrowserEncodingOutput, configureCarrier: Member["configureCarrier"], requestKey: Member["requestKey"],
    onFatal: () => void, editing?: () => boolean): BrowserPooledSender | null {
    if (this.disposed || source.kind !== "video" || source.readyState !== "live") return null;
    const member: Member = { id: crypto.randomUUID(), source, sender, connection, profile: { ...profile }, encoded, configureCarrier, requestKey, onFatal, editing,
      paused: !source.enabled, disabled: false, abort: new AbortController(),
      get disposed() { return this.abort.signal.aborted; }, carrier: false,
      encoderStats: createStatsAccumulator() };
    this.members.add(member);
    // Start on ordinary direct encoding; only pay for a loopback producer once
    // at least two compatible same-budget members can share it.
    encoded.passthrough(requestKey);
    if (!this.timer) this.timer = setInterval(() => void this.poll(), BUDGET_SAMPLE_MS);
    return {
      carrierScale: () => {
        if (!member.carrier) return;
        const track = member.sender.track;
        const width = track?.getSettings?.().width ??
          (track && track === member.encoded.track ? BROWSER_CARRIER_SIZE : member.profile.resolution.width);
        return Math.max(1, width / BROWSER_CARRIER_SIZE);
      },
      changeCodec: (apply, family) => this.changeCodec(member, apply, family),
      updateProfile: next => this.updateProfile(member, next),
      setPaused: (paused) => {
        if (member.disposed || member.paused === paused) return;
        member.paused = paused;
        resetMeasurements(member);
        // Pause is not evidence of a failed preparation; never charge paused
        // wall time against an uncommitted candidate's expiry bound.
        if (paused && member.pending) {
          member.pending.readySince = undefined;
          if (member.pending.selecting && member.encoded.cancelSelection(member.pending.group.producer.id)) {
            member.pending.selecting = false;
          }
        }
        if (paused) member.rearm = undefined;
        this.updatePauses();
      },
      metrics: (transport) => this.metrics(member, transport),
      limited: () => this.limited(member),
      forgetLimitation: () => { member.limitation = undefined; },
      dispose: () => this.remove(member),
    };
  }

  dispose(): void {
    this.disposed = true;
    for (const member of [...this.members]) this.remove(member);
    this.prune();
  }

  private async changeCodec(member: Member, apply: () => Promise<SenderCodecOutcome>, family: SenderVideoCodec): Promise<SenderCodecOutcome> {
    const signal = member.abort.signal;
    while (member.replacement) await waitForConnectionOperation(signal, () => member.replacement!);
    signal.throwIfAborted();
    if (member.profileChange) throw new Error("operation_pending");
    const parameters = member.sender.getParameters();
    const target = parameters.codecs.find(codec => matchesVideoCodec(codec, family));
    if (!target) return "not-negotiated";
    const previous = selectedCodec(parameters);
    if (previous && codecIdentity(previous) === codecIdentity(target)) return "applied";
    if (member.pending && !member.encoded.cancelSelection(member.pending.group.producer.id)) {
      throw new Error("operation_pending");
    }
    member.pending = undefined;
    member.rearm = undefined;
    this.prune();
    const change = async () => {
      if (member.disabled) {
        const outcome = await apply();
        const next = selectedCodec(member.sender.getParameters());
        if (outcome === "applied" && previous && next && codecIdentity(previous) !== codecIdentity(next) &&
          !member.disposed && member.source.readyState === "live") {
          member.disabled = false;
          member.codec = undefined; member.codecKey = undefined; member.budget = undefined;
        }
        return outcome;
      }
      if (member.current && !await this.leaveProducer(member)) throw new Error("capture_quality_unsupported");
      member.codec = undefined; member.codecKey = undefined; member.budget = undefined;
      this.prune();
      return apply();
    };
    resetMeasurements(member);
    const operation = waitForConnectionOperation(signal, change);
    const replacement = operation.then(() => {}, () => {});
    member.replacement = replacement;
    try { return await operation; }
    finally { if (member.replacement === replacement) member.replacement = undefined; }
  }

  private updateProfile(member: Member, next: VideoSenderProfile): Promise<void> {
    if (member.disposed) return Promise.reject(new DOMException("Browser encoding member retired", "AbortError"));
    if (videoQualitySettingsEqual(member.profile, next)) return member.profileChange?.promise ?? member.replacement ?? Promise.resolve();
    this.finishProfile(member, new DOMException("Browser encoding profile replaced", "AbortError"));
    member.profile = { ...next };
    member.rearm = undefined;
    resetMeasurements(member);
    // Before first output there is only accepted source intent. A quality edit
    // must not wait for a new connection, a paused share or unknown allocation.
    if (member.disabled || !member.current) return member.replacement ?? Promise.resolve();
    let resolve!: () => void, reject!: (error: Error) => void;
    const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    member.profileChange = { promise, resolve, reject };
    // The existing reconciliation batches all members' intent. Its producer
    // completion or handoff accepts the request; the carrier cannot prove it.
    return promise;
  }

  private finishProfile(member: Member, error?: Error): void {
    const change = member.profileChange;
    member.profileChange = undefined;
    if (error) change?.reject(error);
    else change?.resolve();
  }

  private compatible(member: Member, group: Group): boolean {
    return member.source === group.source && member.codecKey === group.codecKey &&
      videoQualitySettingsEqual(member.profile, group.profile) && !group.failed;
  }

  private isFresh(member: Member): boolean {
    return member.encoded.snapshot().frames === 0;
  }

  private ordinaryBaseline(member: Member): { width: number | null; height: number | null; fps: number | null } {
    const actual = member.encoded.snapshot();
    return actual.frames > 0 && actual.lastProducerId === null
      ? { width: actual.width, height: actual.height, fps: member.raw?.framesPerSecond ?? null }
      : { width: null, height: null, fps: null };
  }

  private canEvaluateOrdinary(member: Member): boolean {
    if (member.current || this.isFresh(member)) return true;
    const actual = member.encoded.snapshot();
    return actual.lastProducerId === null && actual.width !== null && actual.height !== null &&
      member.raw?.frameWidth != null && member.raw?.frameHeight != null && member.raw?.framesPerSecond != null;
  }

  private hasCurrentConsumer(group: Group): boolean {
    for (const member of this.members) if (member.current === group) return true;
    return false;
  }

  private mustLeaveCurrent(member: Member): boolean {
    const current = member.current;
    if (!current || current.updating) return false;
    if (!this.compatible(member, current)) return true;
    return !!current.output && current.output.bitrate > 0 && current.output.fps > 0 &&
      !fits(current.output, member.budget) && this.hasHigherDemand(member, current);
  }

  private matchingPeers(member: Member): Member[] {
    if (!member.codecKey || member.budget === undefined) return [];
    const peers: Member[] = [];
    for (const other of this.members) {
      if (other.disposed || other.disabled || other.paused || other.replacement) continue;
      if (other.source === member.source && other.codecKey === member.codecKey &&
        other.budget === member.budget && videoQualitySettingsEqual(other.profile, member.profile) &&
        (other.current ? this.mustLeaveCurrent(other) : this.canEvaluateOrdinary(other))) {
        peers.push(other);
      }
    }
    return peers;
  }

  private deferJoin(member: Member): void {
    if ((member.current && !this.mustLeaveCurrent(member)) || !member.codecKey || member.budget === undefined) return;
    const peers = this.matchingPeers(member).length;
    if (peers < 2) return;
    member.rearm = {
      codecKey: member.codecKey,
      profile: { ...member.profile },
      budget: member.budget,
      ...this.ordinaryBaseline(member),
      peers,
    };
  }

  private settlingOrdinary(member: Member): boolean {
    return !member.disposed && !member.disabled && !member.paused && !member.carrier &&
      (!!member.replacement || (!member.current && member.encoded.snapshot().lastProducerId !== null));
  }

  private missedFirstKey(member: Member, group: Group): boolean {
    const wait = member.rearm;
    return !!wait && "group" in wait && wait.group === group && !!this.polling && this.polling !== wait.selectedDuring &&
      this.compatible(member, group) && member.budget !== undefined && member.budget < wait.budget && group.budget === wait.groupBudget &&
      !!group.output?.key && group.output.bitrate > wait.budget;
  }

  private waitingToRearm(member: Member, peers?: Member[]): boolean {
    const wait = member.rearm;
    if (!wait) return false;
    if ("group" in wait) {
      // An attached member still owns its first sample. Only an actual exit defers a retry.
      if (member.current) return false;
      const { group, output: admitted } = wait;
      const own = this.ordinaryBaseline(member);
      const reduced = own.width !== null && own.height !== null && own.width > BROWSER_CARRIER_SIZE &&
        own.height > BROWSER_CARRIER_SIZE && (own.width < admitted.width || own.height < admitted.height);
      // A quiet interval does not show that a fresh key now fits.
      if (!this.groups.has(group) || reduced || !this.compatible(member, group) || (member.budget !== undefined && member.budget > wait.budget) ||
        (group.output?.key && fits(group.output, wait.budget))) {
        member.rearm = undefined;
        return false;
      }
      const output = group.output;
      // Selection follows demand, which may already have changed while the applied rate catches up.
      return member.budget === wait.budget && this.demand(group) === wait.groupBudget &&
        (!output || !output.width || !output.height || (output.width === admitted.width && output.height === admitted.height));
    }
    if (member.disposed || member.disabled || member.paused || member.budget === undefined ||
      wait.codecKey !== member.codecKey || !videoQualitySettingsEqual(wait.profile, member.profile) ||
      member.budget > wait.budget) {
      member.rearm = undefined;
      return false;
    }
    if (this.settlingOrdinary(member)) return true;
    let cohort = (peers ?? this.matchingPeers(member)).length;
    for (const other of this.members) {
      if (this.settlingOrdinary(other) &&
        other.source === member.source && other.codecKey === member.codecKey &&
        other.budget === member.budget && videoQualitySettingsEqual(other.profile, member.profile)) {
        cohort++;
      }
    }
    if (member.current || cohort < 2 || cohort > wait.peers) {
      member.rearm = undefined;
      return false;
    }
    const baseline = this.ordinaryBaseline(member);
    if ((baseline.width !== null && wait.width !== null && baseline.width < wait.width) ||
      (baseline.height !== null && wait.height !== null && baseline.height < wait.height) ||
      (baseline.fps !== null && wait.fps !== null && Math.round(baseline.fps) < Math.round(wait.fps))) {
      member.rearm = undefined;
      return false;
    }
    return true;
  }

  private sharablePeers(member: Member): number {
    const peers = this.matchingPeers(member);
    if (this.waitingToRearm(member, peers)) return 0;
    return peers.filter((other) => !this.waitingToRearm(other, peers)).length;
  }

  private references(group: Group): Member[] {
    return [...this.members].filter((member) => member.current === group || member.pending?.group === group);
  }

  private demand(group: Group, except?: Member): number | undefined {
    const budgets = this.references(group).flatMap((member) => member !== except &&
      this.compatible(member, group) && member.budget !== undefined ? [member.budget] : []);
    return budgets.length ? Math.max(...budgets) : undefined;
  }

  private hasHigherDemand(member: Member, group: Group): boolean {
    return (this.demand(group) ?? 0) > member.budget!;
  }

  private canJoin(member: Member, group: Group): boolean {
    // A pending newcomer cannot prove compatibility with its own demand or
    // raise the incumbent owner's allocation merely to reuse its encoder.
    const demand = this.demand(group, member);
    return demand === undefined || demand === member.budget;
  }

  private canReuse(member: Member, group: Group, current: Group): boolean {
    const output = group.output, previous = current.output;
    // A quiet scene does not make a higher rate owner compatible. Check both
    // allocations before pending membership can raise the candidate's budget.
    return this.compatible(member, group) && this.canJoin(member, group) &&
      group.budget <= member.budget! && group.budget >= current.budget &&
      fits(output, member.budget) && output?.reason === "none" && !!previous &&
      noRegression(output, previous.width, previous.height, previous.fps, member.profile);
  }

  private acceptsFrame(member: Member, group: Group, metadata: RTCEncodedVideoFrameMetadata): boolean | "wait" {
    if (member.disabled || member.paused || !this.compatible(member, group) || group.updating ||
      member.budget === undefined || group.budget > member.budget || !this.canJoin(member, group)) return false;
    const current = member.current;
    const optional = current && this.compatible(member, current) &&
      !this.hasHigherDemand(member, current);
    // Initial output and necessary downgrades have no healthy picture to beat.
    const actual = member.encoded.snapshot();
    if (current ? !optional : actual.frames === 0) return true;
    if (actual.lastProducerId !== (current?.producer.id ?? null)) return false;
    const dimensionsFit = !!metadata.width && !!metadata.height && actual.width !== null && actual.height !== null &&
      metadata.width >= actual.width && metadata.height >= actual.height;
    if (dimensionsFit && (current ? this.canReuse(member, group, current) : fits(group.output, member.budget) &&
      noRegression(group.output!, actual.width, actual.height, member.raw?.framesPerSecond ?? null, member.profile))) return true;
    // An ordinary newcomer can keep playing while the warm producer supplies another key.
    if (!current && this.hasCurrentConsumer(group)) return "wait";
    if (!dimensionsFit) group.output = undefined;
    return false;
  }

  private async poll(): Promise<void> {
    if (this.polling || this.disposed) return;
    this.polling = Symbol();
    const sampled = new Set<Member["encoderStats"]>();
    const reports = new Map<Group, RTCStatsReport>();
    try {
      await Promise.allSettled([
        ...[...this.members].map(async (member) => {
          if (member.disposed || member.disabled || member.connection.connectionState !== "connected") { member.budget = undefined; return; }
          if (member.replacement) return;
          const accumulator = member.encoderStats;
          const report = await waitForConnectionOperation(member.abort.signal, () => sampleRtcStats(member.sender)).catch(() => null);
          if (member.disposed || member.replacement || member.encoderStats !== accumulator) return;
          if (!report) { member.budget = undefined; return; }
          const codec = negotiatedCodec(report);
          // A setter may already have accepted the new format while RTP stats
          // still describe the previous encoder. Keep that member on raw input.
          const selected = selectedCodec(member.sender.getParameters());
          if (selected && codec && codecIdentity(selected) !== codecIdentity(codec)) {
            member.budget = undefined;
            return;
          }
          if (!codec) {
            if (member.current || member.pending) this.fallback(member);
            else { member.codec = undefined; member.codecKey = undefined; member.budget = undefined; }
            return;
          }
          const key = codecIdentity(codec);
          if (member.codecKey && member.codecKey !== key && (member.current || member.pending)) {
            this.fallback(member); return;
          }
          member.codec = codec; member.codecKey = key;
          sampled.add(accumulator);
          member.raw = videoOutbound(report);
          member.budget = nativeVideoBudget(member.raw, member.profile.maxBitrate);
        }),
        ...[...this.groups].map(async (group) => {
          if (!group.ready || group.failed) return;
          const report = await group.producer.report().catch(() => null);
          if (report) reports.set(group, report);
        }),
      ]);
      if (this.disposed) return;
      // Publish producer reports only when both halves of this poll have settled.
      for (const group of this.groups) {
        const report = reports.get(group);
        if (!report) { group.output = undefined; continue; }
        group.output = observeVideo(videoOutbound(report), group.report && videoOutbound(group.report));
        group.report = report;
      }
      this.reconcile();
      for (const member of this.members) {
        member.output = member.encoded.snapshot();
        const group = sampled.has(member.encoderStats) && this.supplier(member);
        // Only the first full window after selection can implicate a key. Without
        // a valid handoff baseline the next delta can include an earlier key.
        const trial = member.rearm;
        if (member.carrier && trial && "group" in trial &&
          (trial.selectedDuring !== this.polling || trial.group.output?.key === undefined)) member.rearm = undefined;
        const held = member.budget !== undefined && member.budget < member.profile.maxBitrate;
        const previous = member.limitation;
        member.limitation = group && member.budget !== undefined ? {
          group, held, read: false,
          sample: previous?.group === group && previous.held === held ? previous.sample : undefined,
        } : undefined;
      }
      debugSample("encoding-pool", "sample", () => ({
        members: [...this.members].map((member) => ({ memberId: member.id, trackId: member.source.id,
          rtpStatsId: member.raw?.id, ssrc: member.raw?.ssrc,
          producerId: member.current?.producer.id, pendingProducerId: member.pending?.group.producer.id,
          budget: member.budget, carrier: member.carrier, paused: member.paused, disabled: member.disabled, output: member.output })),
        groups: [...this.groups].map((group) => ({ producerId: group.producer.id, budget: group.budget,
          ready: group.ready, failed: group.failed, output: group.output })),
      }));
    } finally { this.polling = undefined; }
  }

  private reconcile(): void {
    // Retire obsolete or expired unconsumed preparations independently of
    // admission eligibility (including when targetBitrate disappears or a peer
    // disconnects). Applied rates may still belong to the previous stats sample.
    const expiredLeaving: Member[] = [];
    for (const member of this.members) {
      if (member.disposed) continue;
      if (member.pending) {
        const pending = member.pending;
        if (member.paused) {
          pending.readySince = undefined;
        } else {
          if (member.budget === undefined && pending.selecting &&
            member.encoded.cancelSelection(pending.group.producer.id)) {
            pending.selecting = false;
          }
          if (pending.group.ready) {
            const boundPending = member.budget === undefined || !this.hasCurrentConsumer(pending.group);
            if (boundPending) {
              pending.readySince ??= performance.now();
              if (performance.now() - pending.readySince >= OPTIONAL_JOIN_TIMEOUT_MS &&
                member.encoded.cancelSelection(pending.group.producer.id)) {
                member.pending = undefined;
                if (member.budget !== undefined) {
                  if (!member.current) {
                    this.deferJoin(member);
                  } else if (this.mustLeaveCurrent(member)) {
                    this.deferJoin(member);
                    expiredLeaving.push(member);
                  }
                }
                continue;
              }
            } else {
              pending.readySince = undefined;
            }
          }
        }
        if (member.budget !== undefined && !this.canJoin(member, pending.group) &&
          member.encoded.cancelSelection(pending.group.producer.id)) {
          member.pending = undefined;
          continue;
        }
      }
      if (member.rearm) this.waitingToRearm(member);
    }
    for (const member of expiredLeaving) this.returnToOrdinary(member, true);
    const changing = new Set<Group>();
    for (const group of this.groups) {
      const references = this.references(group);
      // One broadcast reaches the pool through independent sender queues.
      // Let a sibling already editing submit its intent before splitting.
      const edit = references.find(member => member.profileChange && !this.compatible(member, group));
      if (edit && references.some(member => !member.profileChange &&
        !videoQualitySettingsEqual(member.profile, edit.profile) && member.editing?.())) {
        changing.add(group);
        continue;
      }
      const profile = references[0]?.profile;
      if (!profile || group.failed || videoQualitySettingsEqual(profile, group.profile) ||
        !references.every((member) => member.source === group.source && member.codecKey === group.codecKey &&
          videoQualitySettingsEqual(member.profile, profile))) continue;
      changing.add(group);
      if (!group.ready || group.updating) continue;
      for (const member of references) if (member.current === group && member.pending && !member.pending.selecting) member.pending = undefined;
      const next = { ...profile };
      const budget = Math.min(next.maxBitrate, Math.max(...references.map((member) => member.budget ?? group.budget)));
      group.budget = budget;
      group.updating = group.producer.update(next, budget).then(() => {
        if (!this.groups.has(group)) return;
        group.profile = next;
        for (const member of this.members) if (member.current === group || member.pending?.group === group) {
          resetMeasurements(member);
        }
      }).catch(() => {
        if (this.groups.has(group)) this.failGroup(group);
      }).finally(() => {
        group.updating = undefined;
        if (!this.disposed && this.groups.has(group)) this.reconcile();
      });
    }
    // Cancel pending memberships invalidated by real admission changes before
    // sweeping orphaned unconsumed groups so selection cannot commit solo.
    for (const member of this.members) {
      if (member.disposed || member.disabled || member.paused || member.replacement || !member.codec || member.budget === undefined) continue;
      const pending = member.pending;
      if (!pending) continue;
      if ([member.current, pending.group].some((group) => group && (group.updating || changing.has(group)))) continue;
      // A shared producer can outgrow a waiting child's native allocation.
      // Replan that membership; never wait forever for its budget to catch up.
      const outgrown = pending.group.budget > member.budget &&
        (this.demand(pending.group) ?? 0) > member.budget;
      const optionalDisqualified = !!member.current && this.compatible(member, member.current) &&
        !this.hasHigherDemand(member, member.current) && !this.canReuse(member, pending.group, member.current);
      if ((outgrown || optionalDisqualified || !this.compatible(member, pending.group)) &&
        (!pending.selecting || member.encoded.cancelSelection(pending.group.producer.id))) {
        member.pending = undefined;
      }
    }
    for (const group of this.groups) {
      if (this.hasCurrentConsumer(group)) continue;
      const refs = this.references(group);
      if (refs.length >= 2) continue;
      for (const member of refs) {
        if (member.pending?.group === group && member.encoded.cancelSelection(group.producer.id)) {
          member.pending = undefined;
        }
      }
    }
    for (const member of this.members) {
      if (member.disposed || member.disabled || member.replacement || !member.codec) continue;
      if ([member.current, member.pending?.group].some((group) => group && (group.updating || changing.has(group)))) continue;
      if (member.paused || member.budget === undefined) {
        // A split edit can use the ordinary sender without a shared allocation.
        // Leave a key already being written to its current handoff.
        if (member.profileChange && member.current && !this.compatible(member, member.current) &&
          (!member.pending || member.encoded.cancelSelection(member.pending.group.producer.id))) {
          this.returnToOrdinary(member);
        }
        continue;
      }
      if (member.pending) {
        const pending = member.pending;
        const fresh = this.isFresh(member);
        const ownedBudget = pending.group.budget <= member.budget;
        // The output already waits for a real recovery frame. A rate-owned
        // downgrade need not wait another statistics window while the old
        // high-rate output keeps congesting the same path.
        if (!pending.selecting && pending.group.ready &&
          (fits(pending.group.output, member.budget) || ((member.current || fresh) && ownedBudget))) {
          const output = pending.group.output;
          // A fresh sender has delivered no picture. It has no baseline to beat
          // before the first real shared output arrives.
          if (member.current || fresh || (output && noRegression(output, member.raw?.frameWidth ?? null,
            member.raw?.frameHeight ?? null, member.raw?.framesPerSecond ?? null, member.profile))) {
            pending.selecting = true;
            pending.readySince = performance.now();
            member.encoded.select(pending.group.producer.id, () => pending.group.producer.requestKey(), () => {
              if (member.disposed || member.disabled || member.pending !== pending) return;
              const admitted = pending.group.output;
              member.rearm = !member.current && !fresh && this.hasCurrentConsumer(pending.group) &&
                member.budget !== undefined && admitted?.width && admitted.height
                ? { group: pending.group, groupBudget: pending.group.budget, budget: member.budget, output: admitted,
                  selectedDuring: this.polling } : undefined;
              member.current = pending.group;
              pending.group.producer.beginOutput();
              member.pending = undefined;
              resetMeasurements(member);
              member.carrier = true;
              this.replace(member, async () => {
                if (!await member.configureCarrier().catch(() => false)) this.fallback(member);
              });
              this.prune();
            }, (metadata) => {
              if (member.disposed || member.pending !== pending) return false;
              const decision = this.acceptsFrame(member, pending.group, metadata);
              if (decision !== false) return decision;
              member.pending = undefined;
              if (!member.current) this.deferJoin(member);
              this.prune();
              return false;
            }, () => this.fallback(member));
          }
        }
        continue;
      }
      const current = member.current;
      if (current && this.compatible(member, current) &&
        (!current.output || current.output.bitrate === 0 || current.output.fps === 0)) continue;
      if (current?.output && this.compatible(member, current) && fits(current.output, member.budget)) {
        // Equal outputs converge to the earlier owner. A strictly better healthy
        // output is also reusable when this encoder has not recovered itself.
        let earlier = true;
        for (const group of this.groups) {
          if (group === current) { earlier = false; continue; }
          // A newer output must improve within the same Host ceilings used below.
          const improves = group.output && current.output && !noRegression(current.output,
            group.output.width, group.output.height, group.output.fps, member.profile);
          if ((earlier || improves) && this.canReuse(member, group, current)) {
            member.pending = { group, readySince: group.ready ? performance.now() : undefined }; break;
          }
        }
        continue;
      }
      // A short output-rate spike is not new demand. Keep the rate owner and
      // let its native encoder adapt unless another child needs a higher rate.
      if (current && this.compatible(member, current) && !this.hasHigherDemand(member, current)) continue;
      if (!current && !this.canEvaluateOrdinary(member)) continue;
      const wait = member.rearm;
      const blocked = !current && wait && "group" in wait && this.waitingToRearm(member)
        ? wait.group : undefined;
      const candidates = [...this.groups].filter((group) => group !== current && group !== blocked && this.compatible(member, group) &&
        this.demand(group) === member.budget);
      const settled = candidates.filter((group) => this.hasCurrentConsumer(group));
      let target = settled.find((group) => fits(group.output, member.budget)) ?? settled[0];
      if (!target) {
        if (!current && (blocked ? !candidates.length : this.waitingToRearm(member))) continue;
        target = candidates.find((group) => fits(group.output, member.budget)) ?? candidates[0];
        if (!target) {
          if (this.sharablePeers(member) < 2) {
            if (current) this.returnToOrdinary(member, this.missedFirstKey(member, current));
            continue;
          }
          target = this.startGroup(member, member.budget);
        }
      }
      member.pending = { group: target, readySince: target.ready ? performance.now() : undefined };
    }
    for (const group of this.groups) {
      const budget = this.demand(group);
      if (group.ready && budget !== undefined) {
        if (budget !== group.budget && !group.updating) {
          group.budget = budget;
          group.updating = group.producer.update(group.profile, budget).catch(() => {
            if (this.groups.has(group)) this.failGroup(group);
          })
            .finally(() => {
              group.updating = undefined;
              // A ready downgrade can use this applied budget now. Waiting for
              // another sample compares the previous limit to falling demand again.
              if (!this.disposed && this.groups.has(group)) this.reconcile();
            });
        }
      }
    }
    this.updatePauses();
    this.prune();
    for (const member of this.members) {
      const group = member.current;
      if (group?.ready && !group.updating && !member.replacement && this.compatible(member, group)) this.finishProfile(member);
    }
  }

  private startGroup(member: Member, budget: number): Group {
    const profile = { ...member.profile };
    const producer = new BrowserEncodingProducer(member.source, profile, member.codec!, (frame) => {
      for (const output of this.members) if (output.current === group || output.pending?.group === group) {
        output.encoded.push(producer.id, frame);
      }
    },
      () => this.failGroup(group));
    const group: Group = { producer, source: member.source, profile, codecKey: member.codecKey!, budget, ready: false, failed: false };
    this.groups.add(group);
    debugEvent("encoding-pool", "producer-preparing", { producerId: producer.id, trackId: member.source.id, codec: member.codecKey, budget, profile });
    void producer.start(budget).then(() => {
      if (!this.groups.has(group)) return;
      group.ready = true;
      this.reconcile();
    }, (error) => {
      debugError("encoding-pool", "producer-start-failed", error, { producerId: producer.id });
      if (this.groups.has(group)) this.failGroup(group);
    });
    return group;
  }

  /** A member's sender changes hands once at a time: a later change waits for the one under way. */
  private replace(member: Member, change: () => Promise<void>): void {
    const replacement = (member.replacement?.then(change) ?? change()).finally(() => {
      if (member.replacement !== replacement) return;
      member.replacement = undefined;
      this.prune();
      this.updatePauses();
      // A disabled member has nothing left to plan. What the others wait for stands until the next reading.
      if (!member.disposed && !member.disabled) this.reconcile();
    });
    member.replacement = replacement;
  }

  /** Puts the connection's own encoder back on the wire, or answers false and leaves the member as it was. */
  private async leaveProducer(member: Member): Promise<boolean> {
    member.carrier = false;
    const applied = await member.configureCarrier().catch(() => false);
    if (member.disposed) return false;
    if (!applied) {
      member.carrier = !!member.current;
      return false;
    }
    member.encoded.passthrough(member.requestKey);
    member.current = undefined;
    resetMeasurements(member);
    return true;
  }

  /** Step a diverged pooled member back to ordinary direct encoding without disabling pool re-entry. */
  private returnToOrdinary(member: Member, keepRearm = false): void {
    if (member.disposed || member.disabled || member.replacement) return;
    const group = member.current!, { profile, profileChange } = member;
    const edited = !videoQualitySettingsEqual(profile, group.profile);
    member.pending = undefined;
    if (!keepRearm) member.rearm = undefined;
    this.replace(member, async () => {
      if (await this.leaveProducer(member)) {
        this.finishProfile(member);
        return;
      }
      if (member.disposed || member.disabled) return;
      if (!edited) {
        // One refusal can pass. Ask once more before the viewer loses its output.
        this.fallback(member);
        return;
      }
      // A refused edit keeps the healthy producer, unless a newer one replaced it or the producer has taken it since.
      if (member.profileChange === profileChange && !videoQualitySettingsEqual(profile, group.profile)) {
        member.profile = { ...group.profile };
        this.finishProfile(member, new Error("capture_quality_unsupported"));
      }
    });
  }

  // Negotiated compatibility belongs to one connection. Its ordinary sender
  // remains available without retiring a healthy sibling's shared producer.
  private fallback(member: Member): void {
    if (member.disabled || member.disposed) return;
    member.disabled = true;
    member.rearm = undefined;
    this.finishProfile(member, new Error("capture_quality_unsupported"));
    // A cancelled first handoff leaves the sender on its own track. Reconfiguring
    // it would discard deltas until a second key arrived.
    if (!member.current && member.pending && member.encoded.cancelSelection(member.pending.group.producer.id)) {
      member.pending = undefined;
      this.prune();
      this.updatePauses();
      return;
    }
    const leaving = member.current;
    this.replace(member, async () => {
      // An earlier handoff can restore ordinary encoding while this fallback waits.
      if (member.disposed || (leaving && !member.current)) return;
      member.pending = undefined;
      if (!await this.leaveProducer(member) && !member.disposed) member.onFatal();
    });
  }

  /** A producer's failure retires its own group. Only a source that has ended takes every group of it along. */
  private failGroup(group: Group): void {
    if (!this.groups.has(group) || group.failed) return;
    group.failed = true;
    if (group.source.readyState === "ended") {
      for (const member of this.members) if (member.source === group.source) this.fallback(member);
      return;
    }
    for (const member of this.references(group)) {
      if (member.current === group || !member.encoded.cancelSelection(group.producer.id)) {
        this.fallback(member);
        continue;
      }
      member.pending = undefined;
      if (!member.current) {
        this.deferJoin(member);
      } else if (!this.compatible(member, member.current)) {
        member.profile = { ...member.current.profile };
        this.finishProfile(member, new Error("capture_quality_unsupported"));
      } else if (this.hasHigherDemand(member, member.current)) {
        this.fallback(member);
      }
    }
    this.prune();
  }

  private updatePauses(): void {
    for (const group of this.groups) group.producer.setPaused(!this.references(group).some((member) => !member.paused));
  }

  private metrics(member: Member, transport: ConnectionMetrics): ConnectionMetrics {
    if (member.disposed || (!member.current && member.encoded.snapshot().lastProducerId === null)) return transport;
    const group = member.current, input = group?.producer.track, sample = member.output, previous = member.previousOutput;
    member.previousOutput = sample;
    const measured = !member.paused && input && group?.report && !group.failed && sample?.lastProducerId === group.producer.id &&
      previous?.lastProducerId === group.producer.id && sample.timestamp > previous.timestamp;
    const encoder = measured ? { ...collectConnectionMetricsFromReport(group.report!, "send", member.encoderStats),
      ...captureMetrics(input) } : EMPTY_METRICS;
    const qualityEligible = !!measured && !member.pending && !group.updating && this.compatible(member, group) &&
      (encoder.nativeEdgeQualityState === "degraded" || fits(group.output, member.budget));
    return projectEncodingMetrics(transport, encoder, measured ? sample : undefined, measured ? previous : undefined, qualityEligible);
  }

  /** The one producer that supplies this member's picture now: settled on it, reporting and unpaused. */
  private supplier(member: Member): (Group & { report: RTCStatsReport }) | undefined {
    const group = member.current;
    return group?.report && group.output && !group.failed && !group.updating && !member.pending && !member.paused
      && !member.replacement && member.output?.lastProducerId === group.producer.id
      && member.connection.connectionState === "connected" && this.compatible(member, group) ? group as Group & { report: RTCStatsReport } : undefined;
  }

  /**
   * The window between the two readings of its producer this member last answered from: rate reduced the picture
   * through all of it, at a budget the member's own allocation held under its ceiling at both ends.
   */
  private limited(member: Member): LimitedWindow | null | undefined {
    if (member.disposed || !member.current) { member.limitation = undefined; return; }
    const group = this.supplier(member), budget = member.budget;
    const reading = member.limitation;
    debugScreenProgress(member.sender, member.source, group?.report ?? null, member.output ?? member.encoded.snapshot());
    if (!group || budget === undefined || reading?.group !== group || reading.held !== (budget < member.profile.maxBitrate)) {
      member.limitation = undefined;
      return null;
    }
    if (!reading.read) {
      reading.sample = bandwidthLimited(group.report, reading.sample, () => reading.held).sample;
      reading.read = true;
    }
    return reading.sample?.window ?? null;
  }

  private remove(member: Member): void {
    if (member.disposed) return;
    this.finishProfile(member, new DOMException("Browser encoding member retired", "AbortError"));
    member.abort.abort();
    this.members.delete(member);
    member.encoded.passthrough(member.requestKey);
    member.carrier = false;
    member.current = undefined; member.pending = undefined; member.rearm = undefined;
    member.limitation = undefined;
    this.prune();
    this.updatePauses();
  }

  private prune(): void {
    for (const group of this.groups) if (!this.references(group).length) {
      this.groups.delete(group); group.producer.dispose();
    }
    if (!this.members.size) {
      if (this.timer) clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
