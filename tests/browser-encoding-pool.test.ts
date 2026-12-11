import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserEncodingPool } from "../src/client/media/browser-encoding-pool";
import { BrowserEncodingProducer } from "../src/client/media/browser-encoding-producer";
import type { BrowserEncodingOutput } from "../src/client/media/browser-encoding-output";
import { negotiatedCodec, videoOutbound } from "../src/client/media/browser-encoding-stats";
import { QUALITY_PROFILES } from "../src/client/media/quality";
import { EMPTY_METRICS } from "../src/client/types";

const codec = { mimeType: "video/VP8", clockRate: 90_000 };
const profile = QUALITY_PROFILES["1080p30"];
const source = { kind: "video", readyState: "live", enabled: true, id: "source" } as MediaStreamTrack;
const producers = new Map<BrowserEncodingProducer, {
  budget: number; bitrate: number; bytes: number; frames: number; fps: number; width: number; height: number; reason: string;
  durations?: Record<string, number>;
}>();
let pool: BrowserEncodingPool;

function stats(row: Record<string, unknown>, negotiated: RTCRtpCodec = codec): RTCStatsReport {
  return new Map([
    ["video", { id: "video", timestamp: Date.now(), type: "outbound-rtp", kind: "video", codecId: "codec", ...row }],
    ["codec", { id: "codec", timestamp: Date.now(), type: "codec", ...negotiated }],
  ]) as unknown as RTCStatsReport;
}

function member(budget: number | undefined = 2_000_000, configureCarrier = async () => true, sharedConnection?: RTCPeerConnection,
  ordinary: { frames?: number; width?: number | null; height?: number | null; fps?: number | null } = {}) {
  const demand = {
    budget: budget as number | undefined, active: true, codec: { ...codec } as RTCRtpCodec,
    frames: ordinary.frames ?? 0,
    width: ordinary.width === undefined ? 1920 : ordinary.width,
    height: ordinary.height === undefined ? 1080 : ordinary.height,
    fps: ordinary.fps === undefined ? 30 : ordinary.fps,
  };
  let producerId: string | null = null;
  const select = vi.fn((id: string, _requestKey: () => Promise<void>, selected: () => void,
    accept: (metadata: RTCEncodedVideoFrameMetadata) => boolean | "wait") => {
    const [, output] = [...producers].find(([producer]) => producer.id === id)!;
    if (accept({ width: output.width, height: output.height }) !== true) return;
    producerId = id;
    selected();
  });
  const cancelSelection = vi.fn(() => true);
  const encoded = {
    select, cancelSelection, push: vi.fn(), passthrough: vi.fn(() => { producerId = null; }), setPaused: vi.fn(),
    snapshot: () => ({
      frames: producerId ? 30 : demand.frames,
      width: producerId ? 1920 : demand.width,
      height: producerId ? 1080 : demand.height,
      timestamp: Date.now(), lastProducerId: producerId,
    }),
  } as unknown as BrowserEncodingOutput;
  const getStats = vi.fn(async () => stats({
    active: demand.active,
    ...(demand.budget !== undefined ? { targetBitrate: demand.budget } : {}),
    ...(demand.width !== null ? { frameWidth: demand.width } : {}),
    ...(demand.height !== null ? { frameHeight: demand.height } : {}),
    ...(demand.fps !== null ? { framesPerSecond: demand.fps } : {}),
  }, demand.codec));
  const sender = { getStats, getParameters: () => ({ encodings: [{}], codecs: RTCRtpSender.getCapabilities("video")!.codecs }) } as unknown as RTCRtpSender;
  const connection = sharedConnection ?? { connectionState: "connected", getStats } as unknown as RTCPeerConnection;
  const fatal = vi.fn();
  const handle = pool.create(source, sender, connection, profile,
    encoded, configureCarrier, async () => undefined, fatal)!;
  return { demand, select, cancelSelection, fatal, handle, encoded, sender, connection, producerId: () => producerId };
}

async function sample(count = 1) {
  await vi.advanceTimersByTimeAsync(500 * count);
}

function holdNextProducerStart(): () => void {
  let ready!: () => void;
  const start = vi.mocked(BrowserEncodingProducer.prototype.start).getMockImplementation()!;
  vi.mocked(BrowserEncodingProducer.prototype.start).mockImplementationOnce(async function (this: BrowserEncodingProducer, budget) {
    await start.call(this, budget);
    await new Promise<void>((resolve) => { ready = resolve; });
  });
  return () => ready();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("RTCRtpSender", { getCapabilities: () => ({ codecs: [codec] }) });
  producers.clear();
  vi.spyOn(BrowserEncodingProducer.prototype, "start").mockImplementation(async function (this: BrowserEncodingProducer, budget) {
    producers.set(this, { budget: budget!, bitrate: budget! / 2, bytes: 0, frames: 0, fps: 30,
      width: 1920, height: 1080, reason: "none" });
  });
  vi.spyOn(BrowserEncodingProducer.prototype, "report").mockImplementation(async function (this: BrowserEncodingProducer) {
    const output = producers.get(this)!;
    output.bytes += output.bitrate / 16;
    output.frames += output.fps / 2;
    const durations = output.durations ??= { none: 0, bandwidth: 0, cpu: 0, other: 0 };
    durations[output.reason] += .5;
    return stats({ bytesSent: output.bytes, framesEncoded: output.frames, frameWidth: output.width, frameHeight: output.height,
      targetBitrate: output.budget, qualityLimitationReason: output.reason, qualityLimitationDurations: { ...durations } });
  });
  vi.spyOn(BrowserEncodingProducer.prototype, "update").mockImplementation(async function (this: BrowserEncodingProducer, _profile, budget) {
    producers.get(this)!.budget = budget!;
  });
  vi.spyOn(BrowserEncodingProducer.prototype, "setPaused").mockImplementation(() => undefined);
  vi.spyOn(BrowserEncodingProducer.prototype, "dispose").mockImplementation(() => undefined);
  pool = new BrowserEncodingPool();
});

afterEach(() => {
  pool.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Browser encoding pool ownership", () => {
  it("preserves exact native bitrate grants across boundaries and retains settled peers whose output fits", async () => {
    const highA = member(4_999_999), highB = member(4_999_999);
    await sample(4);
    expect(producers.size).toBe(1);
    const [highProducer, highOutput] = [...producers][0];
    expect(highOutput.budget).toBe(4_999_999);
    expect(highA.producerId()).toBe(highProducer.id);
    expect(highB.producerId()).toBe(highProducer.id);

    highA.demand.budget = highB.demand.budget = 5_000_000;
    await sample(2);
    expect(highOutput.budget).toBe(5_000_000);
    expect(producers.size).toBe(1);

    // Mirrors the 4-reader software AV1 steady control: 550 kb/s actual output fits 4.913 Mb/s without splitting or lowering the 5 Mb/s cap.
    highOutput.bitrate = 550_000;
    highB.demand.budget = 4_913_000;
    await sample(3);
    expect(producers.size).toBe(1);
    expect(highA.producerId()).toBe(highProducer.id);
    expect(highB.producerId()).toBe(highProducer.id);
    expect(highOutput.budget).toBe(5_000_000);

    const lowA = member(99_999), lowB = member(99_999);
    await sample(4);
    expect(producers.size).toBe(2);
    const [lowProducer, lowOutput] = [...producers][1];
    expect(lowOutput.budget).toBe(99_999);
    expect(lowA.producerId()).toBe(lowProducer.id);
    expect(lowB.producerId()).toBe(lowProducer.id);
  });

  it("starts ordinary when solo, shares at >=2, retains the producer for the last viewer across quiet-screen quality edits, and retires on disposal", async () => {
    const first = member(2_000_000, async () => true, undefined, { frames: 30 });
    await sample(4);
    expect(producers.size).toBe(0);
    expect(first.producerId()).toBeNull();
    expect(first.handle.carrierScale()).toBeUndefined();
    expect(first.handle.limited()).toBeUndefined();

    // A second established ordinary viewer with matching raw grant activates one shared producer after observation & keyframe parity.
    const second = member(2_000_000, async () => true, undefined, { frames: 30 });
    await sample(5);
    expect(producers.size).toBe(1);
    const [producer, output] = [...producers][0];
    expect(first.producerId()).toBe(producer.id);
    expect(second.producerId()).toBe(producer.id);

    // 2->1 departure retains the warm singleton producer without an optional reverse swap.
    second.handle.dispose();
    await sample(4);
    expect(first.producerId()).toBe(producer.id);
    expect(first.handle.carrierScale()).toBeDefined();
    expect(producer.dispose).not.toHaveBeenCalled();

    // Live quality edit on the quiet surviving warm singleton updates the retained producer in place instead of timing out.
    output.fps = 0;
    output.bitrate = 0;
    const next = { ...profile, maxFramerate: 60 };
    let settled = "pending";
    const editing = first.handle.updateProfile(next).then(
      () => { settled = "accepted"; }, error => { settled = error.message; },
    );
    await sample(12);
    await editing;
    expect(settled).toBe("accepted");
    expect(producer.update).toHaveBeenLastCalledWith(next, 2_000_000);
    expect(first.producerId()).toBe(producer.id);
    expect(producer.dispose).not.toHaveBeenCalled();

    // A compatible newcomer reuses the retained warm singleton directly.
    output.fps = 60;
    output.bitrate = 1_000_000;
    const third = member(2_000_000, async () => true, undefined, { frames: 30 });
    await third.handle.updateProfile(next);
    await sample(5);
    expect(producers.size).toBe(1);
    expect(third.producerId()).toBe(producer.id);

    // Normal lifecycle retirement disposes the shared producer once its last viewer leaves.
    first.handle.dispose();
    expect(producer.dispose).not.toHaveBeenCalled();
    third.handle.dispose();
    expect(producer.dispose).toHaveBeenCalledOnce();
    expect(first.fatal).not.toHaveBeenCalled();
  });

  it.each(["missing-grant", "missing-grant-during-start", "disconnected"] as const)(
    "retires unconsumed preparation after 5s independently of admission eligibility (%s)", async (mode) => {
      const releaseStart = mode === "missing-grant-during-start" ? holdNextProducerStart() : undefined;
      const first = member(2_000_000, async () => true, undefined, { frames: 30 });
      const second = member(2_000_000, async () => true, undefined, { frames: 30 });
      await sample(1);
      expect(producers.size).toBe(1);
      const [candidate, output] = [...producers][0];
      output.width = 1280;
      output.height = 720;

      if (mode === "disconnected") {
        Object.assign(first.connection, { connectionState: "disconnected" });
        Object.assign(second.connection, { connectionState: "disconnected" });
      } else {
        first.demand.budget = second.demand.budget = undefined;
      }

      if (releaseStart) {
        await sample(1);
        releaseStart();
        await vi.advanceTimersByTimeAsync(0);
      }

      await sample(8);
      expect(candidate.dispose).not.toHaveBeenCalled();
      expect(first.producerId()).toBeNull();
      expect(second.producerId()).toBeNull();

      await sample(3);
      expect(candidate.dispose).toHaveBeenCalledOnce();
      expect(first.producerId()).toBeNull();
      expect(second.producerId()).toBeNull();

      // Still ineligible: stays retired with zero new producers.
      await sample(4);
      expect(producers.size).toBe(1);

      // Once grants / connectivity return, the same two viewers immediately re-enter and pool cleanly.
      if (mode === "disconnected") {
        Object.assign(first.connection, { connectionState: "connected" });
        Object.assign(second.connection, { connectionState: "connected" });
      } else {
        first.demand.budget = second.demand.budget = 2_000_000;
      }
      await sample(5);
      expect(producers.size).toBe(2);
      const [healthy] = [...producers][1];
      expect(first.producerId()).toBe(healthy.id);
      expect(second.producerId()).toBe(healthy.id);
      expect(first.fatal).not.toHaveBeenCalled();
      expect(second.fatal).not.toHaveBeenCalled();
    },
  );

  it("does not count paused time against optional preparation", async () => {
    const first = member(2_000_000, async () => true, undefined, { frames: 30 });
    const second = member(2_000_000, async () => true, undefined, { frames: 30 });
    await sample(1);
    expect(producers.size).toBe(1);
    const [candidate, output] = [...producers][0];
    output.width = 1280;
    output.height = 720;

    // Advance 3s, then pause both viewers for 10s (longer than OPTIONAL_JOIN_TIMEOUT_MS).
    await sample(6);
    expect(candidate.dispose).not.toHaveBeenCalled();
    first.handle.setPaused(true);
    second.handle.setPaused(true);
    await sample(20);
    expect(candidate.dispose).not.toHaveBeenCalled();

    // Resume with candidate achieving parity: must commit instead of treating paused wall time as failure.
    output.width = 1920;
    output.height = 1080;
    first.handle.setPaused(false);
    second.handle.setPaused(false);
    await sample(3);
    expect(candidate.dispose).not.toHaveBeenCalled();
    expect(first.producerId()).toBe(candidate.id);
    expect(second.producerId()).toBe(candidate.id);
  });

  it.each(["budget-recovery", "baseline-lowered", "shareability-reentry"] as const)(
    "retires an inferior optional producer without churn and re-arms the same viewers on %s", async (trigger) => {
      const first = member(500_000, async () => true, undefined, { frames: 30 });
      const second = member(500_000, async () => true, undefined, { frames: 30 });
      await sample(1);
      expect(producers.size).toBe(1);
      const [cold, coldOutput] = [...producers][0];
      coldOutput.width = 1280;
      coldOutput.height = 720;

      await sample(8);
      expect(cold.dispose).not.toHaveBeenCalled();
      await sample(3);
      expect(cold.dispose).toHaveBeenCalledOnce();
      expect(first.producerId()).toBeNull();
      expect(second.producerId()).toBeNull();

      // Unchanged or lower grants must not spin up another unconsumed producer.
      await sample(6);
      expect(producers.size).toBe(1);
      first.demand.budget = second.demand.budget = 400_000;
      await sample(4);
      expect(producers.size).toBe(1);
      first.demand.budget = second.demand.budget = 500_000;
      await sample(4);
      expect(producers.size).toBe(1);

      // Same two viewers re-enter when the failing admission condition actually changes.
      if (trigger === "budget-recovery") {
        first.demand.budget = second.demand.budget = 2_000_000;
      } else if (trigger === "baseline-lowered") {
        first.demand.width = second.demand.width = 1280;
        first.demand.height = second.demand.height = 720;
      } else {
        second.demand.budget = 300_000;
        await sample(1);
        second.demand.budget = 500_000;
      }

      await sample(5);
      expect(producers.size).toBe(2);
      const [healthy] = [...producers][1];
      expect(first.producerId()).toBe(healthy.id);
      expect(second.producerId()).toBe(healthy.id);
    },
  );

  it("keeps healthy ordinary senders uninterrupted on candidate startup failure and re-arms without permanent disablement", async () => {
    const configureA = vi.fn(async () => false);
    const first = member(500_000, configureA, undefined, { frames: 30 });
    const second = member(500_000, async () => true, undefined, { frames: 30 });
    vi.mocked(BrowserEncodingProducer.prototype.start).mockRejectedValueOnce(new Error("encoder init failed"));
    await sample(2);

    // Neither sender had committed: no extra passthrough() delta-drop, no configureCarrier(), no fatal error.
    expect(first.encoded.passthrough).toHaveBeenCalledOnce();
    expect(second.encoded.passthrough).toHaveBeenCalledOnce();
    expect(configureA).not.toHaveBeenCalled();
    expect(first.fatal).not.toHaveBeenCalled();
    expect(second.fatal).not.toHaveBeenCalled();
    expect(first.producerId()).toBeNull();
    expect(second.producerId()).toBeNull();

    // Unchanged polls do not spin starting failed producers.
    await sample(4);
    expect(producers.size).toBe(0);

    // Same two viewers remain enabled and re-enter when their allocation recovers.
    configureA.mockResolvedValue(true);
    first.demand.budget = second.demand.budget = 2_000_000;
    await sample(5);
    expect(producers.size).toBe(1);
    const [healthy] = [...producers][0];
    expect(first.producerId()).toBe(healthy.id);
    expect(second.producerId()).toBe(healthy.id);
  });

  it("does not start an unprovable producer when established ordinary FPS is absent, and stops churning after a rejected candidate keyframe", async () => {
    const noFpsA = member(2_000_000, async () => true, undefined, { frames: 30, fps: null });
    const noFpsB = member(2_000_000, async () => true, undefined, { frames: 30, fps: null });
    await sample(4);
    expect(producers.size).toBe(0);

    noFpsA.demand.fps = noFpsB.demand.fps = 30;
    noFpsA.select.mockImplementationOnce((_id, _key, _selected, accept) => {
      accept({ width: 1280, height: 720 });
    });
    await sample(4);
    expect(producers.size).toBe(1);
    const [rejected] = [...producers][0];
    expect(rejected.dispose).toHaveBeenCalledOnce();
    expect(noFpsA.producerId()).toBeNull();
    expect(noFpsB.producerId()).toBeNull();

    await sample(5);
    expect(producers.size).toBe(1);

    // A profile edit clears re-arming so the new profile pools cleanly.
    const next = { ...profile, resolution: { width: 1280, height: 720 } };
    await Promise.all([noFpsA.handle.updateProfile(next), noFpsB.handle.updateProfile(next)]);
    await sample(5);
    expect(producers.size).toBe(2);
    expect(noFpsA.producerId()).toBe([...producers.keys()][1].id);
    expect(noFpsB.producerId()).toBe(noFpsA.producerId());
  });

  it("vouches for a member's window that rate reduced throughout at its producer, under the member's own ceiling", async () => {
    const held = member(), sibling = member();
    // Ordinary unpooled senders answer from their own report until a shared producer is selected.
    expect(held.handle.limited()).toBeUndefined();

    await sample(4);
    expect(held.producerId()).not.toBeNull();
    expect(sibling.producerId()).toBe(held.producerId());
    // A member's first answer from a producer has no window to measure.
    expect(held.handle.limited()).toBeNull();
    await sample(2);
    const clear = held.handle.limited()!;
    expect(clear[2]).toBe(false);
    // Asked again before its producer's next reading, the member tells the same window.
    expect(held.handle.limited()).toEqual(clear);
    for (const output of producers.values()) output.reason = "bandwidth";
    await sample(2);
    // The next window begins where the last ended, whatever the pool's own cadence.
    expect(held.handle.limited()).toEqual([clear[1], clear[1] + 1_000, true]);

    // At the member's ceiling the reduction is the sharer's setting, not the network.
    held.demand.budget = sibling.demand.budget = profile.maxBitrate;
    await sample(2);
    expect(held.handle.limited()).toBeNull();
    await sample(2);
    expect(held.handle.limited()).toEqual([clear[1] + 2_000, clear[1] + 3_000, false]);
    expect([...producers.values()].map(output => output.reason)).toEqual(["bandwidth"]);
  });

  it("hides startup clock picture metrics while preserving network, ordinary and paused sender metrics", async () => {
    const fresh = member(), sibling = member();
    const metrics = { ...EMPTY_METRICS, frameWidth: 16, frameHeight: 16, resolution: "16x16",
      framesPerSecond: 10, codec: "video/VP8", qualityLimitationReason: "none",
      bitrateKbps: 143, availableOutgoingKbps: 250, rttMs: 12 };
    // Before joining a shared producer, an unpooled ordinary sender returns transport metrics directly.
    expect(fresh.handle.metrics(metrics)).toBe(metrics);

    await sample(4);
    expect(fresh.producerId()).not.toBeNull();
    expect(sibling.producerId()).toBe(fresh.producerId());
    fresh.handle.setPaused(true);
    expect(fresh.handle.metrics(metrics).codec).toBe("video/VP8");
  });

  it("reads a paused sender's codec without borrowing inactive history or allocation", () => {
    const report = stats({ active: false, targetBitrate: 2_000_000 });
    expect(negotiatedCodec(report)).toEqual(codec);
    expect(videoOutbound(report)).toBeUndefined();
    const rows = report as unknown as Map<string, object>;
    rows.set("retired", { id: "retired", type: "outbound-rtp", kind: "video", active: false, codecId: "old-codec" });
    rows.set("old-codec", { id: "old-codec", type: "codec", mimeType: "video/H264", clockRate: 90_000 });
    expect(negotiatedCodec(report)).toBeUndefined();
    Object.assign(rows.get("video")!, { active: true });
    expect(negotiatedCodec(report)).toEqual(codec);
    expect(videoOutbound(report)?.targetBitrate).toBe(2_000_000);
  });

  it.each(["accepted", "rejected"])("acknowledges shared picture settings only after the producer %s them", async outcome => {
    const first = member(), second = member();
    await sample(4);
    expect(producers.size).toBe(1);
    expect(first.producerId()).toBe(second.producerId());
    const producer = [...producers.keys()][0];
    let resolve!: () => void, reject!: (error: Error) => void;
    vi.mocked(producer.update).mockImplementationOnce(() => new Promise<void>((yes, no) => { resolve = yes; reject = no; }));
    const next = { ...profile, maxFramerate: 60 }, results = ["pending", "pending"];
    const updates = [first, second].map((member, index) => member.handle.updateProfile(next).then(
      () => { results[index] = "accepted"; }, error => { results[index] = error.message; }));
    await sample();
    expect(producer.update).toHaveBeenLastCalledWith(next, 2_000_000);
    expect(results).toEqual(["pending", "pending"]);
    if (outcome === "accepted") resolve();
    else reject(new Error("producer rejected settings"));
    await Promise.all(updates);
    expect(results).toEqual(outcome === "accepted" ? ["accepted", "accepted"] : ["capture_quality_unsupported", "capture_quality_unsupported"]);
    expect(first.producerId()).toBe(second.producerId());
  });

  it("settles a departing member while its shared producer update continues for its sibling", async () => {
    const first = member(), second = member();
    await sample(4);
    const producer = [...producers.keys()][0];
    let resolve!: () => void;
    vi.mocked(producer.update).mockImplementationOnce(() => new Promise<void>(yes => { resolve = yes; }));
    const next = { ...profile, maxFramerate: 60 };
    const retired = first.handle.updateProfile(next);
    const rejected = expect(retired).rejects.toMatchObject({ name: "AbortError" });
    const retained = second.handle.updateProfile(next);
    await sample();
    first.handle.dispose();
    await rejected;
    resolve();
    await retained;
    expect(second.producerId()).toBe(producer.id);
    expect(producer.dispose).not.toHaveBeenCalled();
  });

  it("keeps an unchanged sibling while two diverging members wait for shared producer and carrier acceptance", async () => {
    let attached!: (accepted: boolean) => void;
    const configure = vi.fn(async () => true);
    const first = member(2_000_000, configure), second = member(), third = member();
    await sample(4);
    const retained = first.producerId();
    const ready = holdNextProducerStart();
    configure.mockImplementationOnce(() => new Promise(resolve => { attached = resolve; }));
    let outcome = "pending";
    const next = { ...profile, maxFramerate: 60 };
    const updated = first.handle.updateProfile(next).then(() => { outcome = "accepted"; });
    const thirdUpdated = third.handle.updateProfile(next);
    await sample();
    expect(outcome).toBe("pending");
    expect(second.producerId()).toBe(retained);
    ready();
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome).toBe("pending");
    attached(true);
    await Promise.all([updated, thirdUpdated]);
    expect(first.producerId()).not.toBe(retained);
    expect(third.producerId()).toBe(first.producerId());
    expect(second.producerId()).toBe(retained);
    expect(producers.size).toBe(2);
  });

  it("returns a lone profile-diverged member to ordinary on accepted switch, and preserves the healthy group on refused switch", async () => {
    let restored!: (accepted: boolean) => void;
    const configure = vi.fn(async () => true);
    const first = member(2_000_000, configure), second = member();
    await sample(4);
    const retained = first.producerId();
    const next = { ...profile, maxFramerate: 60 };

    // Persistent refusal to install ordinary capture restores the carrier, rejects the edit at its owner,
    // keeps the healthy producer and sibling intact without disabling or calling onFatal, and avoids retrying.
    configure.mockResolvedValue(false);
    const callsBeforeRefusal = configure.mock.calls.length;
    const refused = first.handle.updateProfile(next);
    const rejected = expect(refused).rejects.toThrow("capture_quality_unsupported");
    await sample();
    await rejected;
    expect(configure).toHaveBeenCalledTimes(callsBeforeRefusal + 1);
    expect(first.fatal).not.toHaveBeenCalled();
    expect(first.producerId()).toBe(retained);
    expect(first.handle.carrierScale()).toBeDefined();
    expect(first.encoded.passthrough).toHaveBeenCalledOnce();
    expect(second.producerId()).toBe(retained);
    expect(producers.size).toBe(1);

    // Existing quality rollback resolves cleanly and subsequent unchanged polls do not retry configureCarrier.
    await expect(first.handle.updateProfile(profile)).resolves.toBeUndefined();
    await sample(4);
    expect(configure).toHaveBeenCalledTimes(callsBeforeRefusal + 1);
    expect(first.fatal).not.toHaveBeenCalled();
    expect(first.producerId()).toBe(retained);
    expect(first.handle.carrierScale()).toBeDefined();
    expect(second.producerId()).toBe(retained);

    // The member remained enabled: a subsequent profile divergence whose ordinary switch succeeds commits cleanly.
    configure.mockImplementationOnce(() => new Promise(resolve => { restored = resolve; })).mockResolvedValue(true);
    let outcome = "pending";
    const updated = first.handle.updateProfile(next).then(() => { outcome = "accepted"; });
    await sample();
    expect(outcome).toBe("pending");
    expect(second.producerId()).toBe(retained);
    expect(producers.size).toBe(1);
    restored(true);
    await updated;
    expect(outcome).toBe("accepted");
    expect(first.producerId()).toBeNull();
    expect(first.handle.carrierScale()).toBeUndefined();
    expect(second.producerId()).toBe(retained);
    expect(producers.size).toBe(1);

    // Returning to ordinary did not disable pool re-entry when the profile matches again.
    await first.handle.updateProfile(profile);
    await sample(4);
    expect(first.producerId()).toBe(retained);
    expect(producers.size).toBe(1);
  });

  it.each(["connecting", "paused", "unknown allocation"])("accepts source intent before first output while %s", async state => {
    const first = member();
    if (state === "connecting") Object.assign(first.connection, { connectionState: "connecting" });
    if (state === "paused") first.handle.setPaused(true);
    if (state === "unknown allocation") vi.mocked(first.sender.getStats).mockResolvedValue(stats({}));
    await sample();
    expect(first.producerId()).toBeNull();
    await first.handle.updateProfile({ ...profile, maxFramerate: 60 });
    expect(first.producerId()).toBeNull();
  });

  it("keeps a rejected edit's rollback pending until ordinary fallback is accepted", async () => {
    let restored!: (accepted: boolean) => void;
    const configure = vi.fn(async () => true);
    const first = member(2_000_000, configure), sibling = member();
    await sample(4);
    // Warm singleton survivor edits the retained producer in place; rejection rolls back cleanly.
    sibling.handle.dispose();
    const producer = [...producers.keys()][0];
    configure.mockImplementationOnce(() => new Promise(resolve => { restored = resolve; }));
    vi.mocked(producer.update).mockRejectedValue(new Error("rejected profile"));
    const editing = first.handle.updateProfile({ ...profile, maxFramerate: 60 });
    const rejected = expect(editing).rejects.toThrow("capture_quality_unsupported");
    await sample();
    await rejected;
    let accepted = false;
    const rollback = first.handle.updateProfile(profile).then(() => { accepted = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(accepted).toBe(false);
    await sample(2);
    expect(producer.update).toHaveBeenCalledOnce();
    restored(true);
    await rollback;
    expect(first.encoded.passthrough).toHaveBeenCalledTimes(2);
  });

  it("keeps a healthy group when another producer fails to start for the same source", async () => {
    const healthy = member(), healthyPeer = member();
    await sample(4);
    const shared = healthy.producerId();
    expect(shared).toBeTruthy();
    vi.mocked(BrowserEncodingProducer.prototype.start).mockRejectedValueOnce(new Error("encoder refused"));
    const limited = member(350_000), limitedPeer = member(350_000);
    await sample(4);
    expect(limited.producerId()).toBeNull();
    expect(limitedPeer.producerId()).toBeNull();
    expect(limited.encoded.passthrough).toHaveBeenCalled();
    expect(healthy.producerId()).toBe(shared);
    expect(healthyPeer.producerId()).toBe(shared);
    const later = member();
    await sample(4);
    expect(later.producerId()).toBe(shared);
  });

  it("keeps sampling healthy members after retiring a pending sender stats wait", async () => {
    const retired = member(), healthy = member(), healthyPeer = member();
    vi.mocked(retired.sender.getStats).mockReturnValueOnce(new Promise(() => {}));
    await sample();
    retired.handle.dispose();
    await sample(4);
    expect(healthy.producerId()).not.toBeNull();
    expect(healthyPeer.producerId()).toBe(healthy.producerId());
    expect(healthy.sender.getStats).toHaveBeenCalledTimes(5);
    expect(healthy.fatal).not.toHaveBeenCalled();
  });

  it("keeps two publications on one connection scoped to each sender's native budget", async () => {
    const mixed = new Map<string, object>();
    stats({ targetBitrate: profile.maxBitrate + 1_000_000 }).forEach(row => mixed.set(row.id, row));
    mixed.set("second-video", { ...mixed.get("video"), id: "second-video", targetBitrate: 350_000 });
    mixed.set("pair", { id: "pair", type: "candidate-pair", availableOutgoingBitrate: 90_000_000 });
    const connection = { connectionState: "connected", getStats: vi.fn(async () => mixed) } as unknown as RTCPeerConnection;
    const first = member(profile.maxBitrate + 1_000_000, undefined, connection);
    const firstPeer = member(profile.maxBitrate + 1_000_000);
    const second = member(350_000, undefined, connection);
    const secondPeer = member(350_000);
    await sample(4);

    expect(producers.size).toBe(2);
    const firstProducer = [...producers.keys()].find(producer => producer.id === first.producerId())!;
    const secondProducer = [...producers.keys()].find(producer => producer.id === second.producerId())!;
    expect(first.producerId()).toBe(firstPeer.producerId());
    expect(second.producerId()).toBe(secondPeer.producerId());
    expect(producers.get(firstProducer)!.budget).toBe(profile.maxBitrate);
    expect(producers.get(secondProducer)!.budget).toBe(350_000);
    expect(first.sender.getStats).toHaveBeenCalled();
    expect(second.sender.getStats).toHaveBeenCalled();
    expect(connection.getStats).not.toHaveBeenCalled();

    first.demand.budget = firstPeer.demand.budget = 1_200_000;
    await sample(2);
    expect(producers.get(firstProducer)!.budget).toBe(1_200_000);
    expect(producers.get(secondProducer)!.budget).toBe(350_000);
  });

  it.each(["false", "rejected"])("isolates a connection's %s carrier attachment from its shared source", async (outcome) => {
    const healthy = member(), healthyPeer = member();
    let finish!: (applied: boolean) => void, reject!: (error: Error) => void;
    const configure = vi.fn().mockImplementationOnce(() => new Promise<boolean>((yes, no) => { finish = yes; reject = no; }))
      .mockResolvedValue(true);
    const failed = member(2_000_000, configure);
    await sample(4);
    const producer = [...producers.keys()][0]!;
    expect(failed.producerId()).toBe(producer.id);

    if (outcome === "false") finish(false);
    else reject(new Error("connection sender retired"));
    await vi.advanceTimersByTimeAsync(0);
    expect(failed.encoded.passthrough).toHaveBeenCalledTimes(2);
    expect(configure).toHaveBeenCalledTimes(2);
    expect(failed.fatal).not.toHaveBeenCalled();
    expect(healthy.encoded.passthrough).toHaveBeenCalledOnce();
    expect(healthy.producerId()).toBe(producer.id);
    expect(healthyPeer.producerId()).toBe(producer.id);
    expect(producer.dispose).not.toHaveBeenCalled();
    const later = member();
    expect(later.handle).not.toBeNull();
    await sample(3);
    expect(later.producerId()).toBe(producer.id);
  });

  it.each(["joining", "active", "changed"])("isolates codec fallback for a %s member from healthy siblings", async (state) => {
    const healthy = member(), healthyPeer = member();
    let limited = state === "joining" ? null : member();
    await sample(4);
    const producer = [...producers.keys()][0]!;
    limited ??= member();
    if (state === "changed") {
      limited.demand.codec = { mimeType: "video/H264", clockRate: 90_000,
        sdpFmtpLine: "packetization-mode=1;profile-level-id=42e01f" };
      vi.stubGlobal("RTCRtpSender", { getCapabilities: () => ({ codecs: [codec, limited!.demand.codec] }) });
    } else limited.demand.codec = { ...codec, sdpFmtpLine: "max-fr=15;max-fs=1200" };
    await sample(3);

    expect(limited.encoded.passthrough).toHaveBeenCalledTimes(state === "joining" ? 1 : 2);
    expect(limited.fatal).not.toHaveBeenCalled();
    expect(healthy.producerId()).toBe(producer.id);
    expect(healthyPeer.producerId()).toBe(producer.id);
    expect(healthy.encoded.passthrough).toHaveBeenCalledOnce();
    expect(producer.dispose).not.toHaveBeenCalled();
    const later = member();
    expect(later.handle).not.toBeNull();
    await sample(3);
    expect(later.producerId()).toBe(producer.id);
  });

  it("reconsiders a disabled member only after its selected format changes", async () => {
    const moving = member(), vp8Peer = member(), h264Peer = member();
    const h264 = { mimeType: "video/H264", clockRate: 90_000, sdpFmtpLine: "packetization-mode=1;profile-level-id=42e01f" };
    h264Peer.demand.codec = h264;
    let selected: RTCRtpCodec = codec;
    vi.stubGlobal("RTCRtpSender", { getCapabilities: () => ({ codecs: [codec, h264] }) });
    vi.spyOn(moving.sender, "getParameters").mockImplementation(() => ({ codecs: [codec, h264], encodings: [{ codec: selected }] }) as unknown as RTCRtpSendParameters);
    vi.spyOn(moving.encoded, "snapshot").mockImplementation(() => ({ frames: 30, width: 1920, height: 1080, timestamp: Date.now(), lastProducerId: moving.producerId() }));
    await sample(4);
    moving.demand.codec = { ...codec, sdpFmtpLine: "unavailable" };
    await sample(3);
    expect(moving.encoded.passthrough).toHaveBeenCalledTimes(2);
    moving.demand.codec = codec;
    expect(await moving.handle.changeCodec(async () => "refused", "h264")).toBe("refused");
    expect(await moving.handle.changeCodec(async () => "applied", "h264")).toBe("applied");
    await sample(4);
    expect(moving.producerId()).toBeNull();
    expect(await moving.handle.changeCodec(async () => {
      moving.demand.codec = selected = h264;
      return "applied";
    }, "h264")).toBe("applied");
    await sample(5);
    expect(moving.producerId()).toBeTruthy();
    expect(h264Peer.producerId()).toBe(moving.producerId());
    expect(vp8Peer.fatal).not.toHaveBeenCalled();
  });

  it("keeps the producer for the selected negotiated format and changes a different H264 profile", async () => {
    const baseline = { mimeType: "video/H264", clockRate: 90_000, sdpFmtpLine: "packetization-mode=1;profile-level-id=42e01f" };
    const high = { ...baseline, sdpFmtpLine: "packetization-mode=1;profile-level-id=64001f" };
    const selected = { ...baseline, sdpFmtpLine: "profile-level-id=42e01f; packetization-mode=1" };
    let negotiated = [baseline, high];
    vi.stubGlobal("RTCRtpSender", { getCapabilities: () => ({ codecs: [baseline, high] }) });
    const viewer = member(), sibling = member();
    viewer.demand.codec = sibling.demand.codec = baseline;
    vi.spyOn(viewer.sender, "getParameters").mockImplementation(() =>
      ({ codecs: negotiated, encodings: [{ codec: selected }] }) as unknown as RTCRtpSendParameters);
    await sample(4);
    const producer = viewer.producerId();
    expect(producer).toBeTruthy();
    const apply = vi.fn(async (): Promise<"applied"> => "applied");
    expect(await viewer.handle.changeCodec(apply, "h264")).toBe("applied");
    expect(viewer.producerId()).toBe(producer);
    expect(apply).not.toHaveBeenCalled();
    negotiated = [high, baseline];
    expect(await viewer.handle.changeCodec(apply, "h264")).toBe("applied");
    expect(apply).toHaveBeenCalledOnce();
    expect(viewer.producerId()).toBeNull();
  });

  it("waits for RTP to match the accepted codec before selecting a producer", async () => {
    const moving = member(), sibling = member(), h264Peer = member();
    const h264 = { mimeType: "video/H264", clockRate: 90_000, sdpFmtpLine: "packetization-mode=1;profile-level-id=42e01f" };
    h264Peer.demand.codec = h264;
    vi.stubGlobal("RTCRtpSender", { getCapabilities: () => ({ codecs: [codec, h264] }) });
    await sample(4);
    const original = sibling.producerId();
    vi.spyOn(moving.encoded, "snapshot").mockImplementation(() => ({ frames: 30, width: 1920, height: 1080, timestamp: Date.now(), lastProducerId: moving.producerId() }));
    const result = await moving.handle.changeCodec(async () => {
      vi.spyOn(moving.sender, "getParameters").mockReturnValue({ encodings: [{ codec: h264 }] } as unknown as RTCRtpSendParameters);
      return "applied";
    }, "h264");
    expect(result).toBe("applied");
    await sample(3);
    expect(moving.producerId()).toBeNull();
    moving.demand.codec = h264;
    await sample(5);
    expect(moving.producerId()).toBeTruthy();
    expect(moving.producerId()).toBe(h264Peer.producerId());
    expect(moving.producerId()).not.toBe(original);
    expect(sibling.producerId()).toBe(original);
  });

  it("keeps the sibling producer while an interrupted codec change retires its member", async () => {
    const moving = member(), sibling = member();
    await sample(4);
    const shared = sibling.producerId();
    const apply = vi.fn(() => new Promise<never>(() => {}));
    const result = moving.handle.changeCodec(apply, "vp8");
    await sample(2);
    expect(apply).toHaveBeenCalledOnce();
    expect(moving.producerId()).toBeNull();
    expect(sibling.producerId()).toBe(shared);
    moving.handle.dispose();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(sibling.producerId()).toBe(shared);
  });

  it("pauses a shared producer only when all of its members pause", async () => {
    const first = member(), second = member();
    await sample(4);
    expect(producers.size).toBe(1);
    const producer = [...producers.keys()][0]!;

    first.handle.setPaused(true);
    expect(producer.setPaused).toHaveBeenLastCalledWith(false);
    second.handle.setPaused(true);
    expect(producer.setPaused).toHaveBeenLastCalledWith(true);
    first.handle.setPaused(false);
    expect(producer.setPaused).toHaveBeenLastCalledWith(false);
    expect(first.producerId()).toBe(second.producerId());
    expect(producer.dispose).not.toHaveBeenCalled();
  });

  it("pauses a shared producer immediately when its last active member leaves", async () => {
    const first = member(), second = member();
    await sample(4);
    const producer = [...producers.keys()][0]!;
    expect(first.producerId()).toBe(producer.id);
    expect(second.producerId()).toBe(producer.id);

    first.handle.setPaused(true);
    expect(producer.setPaused).toHaveBeenLastCalledWith(false);
    second.handle.dispose();
    expect(producer.setPaused).toHaveBeenLastCalledWith(true);
    expect(producer.dispose).not.toHaveBeenCalled();

    first.handle.setPaused(false);
    expect(producer.setPaused).toHaveBeenLastCalledWith(false);
    expect(first.producerId()).toBe(producer.id);
  });

  it("selects a prepared producer without waiting for another budget sample", async () => {
    const ready = holdNextProducerStart();
    const first = member(), second = member();
    await sample();
    expect(first.select).not.toHaveBeenCalled();
    ready();
    await vi.advanceTimersByTimeAsync(0);
    const id = [...producers.keys()][0]!.id;
    expect(first.producerId()).toBe(id);
    expect(second.producerId()).toBe(id);
  });

  it("retains negotiated sharing while inactive senders pause, resume and leave", async () => {
    const first = member(), second = member();
    await sample(4);
    const producer = [...producers.keys()][0]!;
    first.handle.setPaused(true);
    first.demand.active = false;
    await sample(2);
    expect(first.producerId()).toBe(producer.id);
    expect(second.producerId()).toBe(producer.id);
    expect(first.encoded.passthrough).toHaveBeenCalledOnce();
    expect(producer.setPaused).toHaveBeenLastCalledWith(false);

    second.handle.setPaused(true);
    second.demand.active = false;
    await sample(2);
    expect(producer.setPaused).toHaveBeenLastCalledWith(true);
    expect(producer.dispose).not.toHaveBeenCalled();
    first.handle.setPaused(false);
    first.demand.active = true;
    await sample(2);
    second.handle.dispose();
    await sample(2);
    expect(first.producerId()).toBe(producer.id);
    expect(first.encoded.passthrough).toHaveBeenCalledOnce();
    expect(producer.setPaused).toHaveBeenLastCalledWith(false);
    expect(producers.size).toBe(1);
    expect(producer.dispose).not.toHaveBeenCalled();
    first.handle.dispose();
    expect(producer.dispose).toHaveBeenCalledOnce();
  });

  it("keeps a shared encoder through a bitrate spike with unchanged native demand", async () => {
    const first = member(), second = member();
    await sample(4);
    expect(producers.size).toBe(1);
    const [producer, output] = [...producers][0];
    expect(first.producerId()).toBe(producer.id);
    expect(second.producerId()).toBe(producer.id);

    output.bitrate = output.budget + 16;
    await sample();
    output.bitrate = output.budget / 2;
    await sample(2);

    expect(producers.size).toBe(1);
    expect(first.select).toHaveBeenCalledTimes(1);
    expect(second.select).toHaveBeenCalledTimes(1);
    expect(producer.dispose).not.toHaveBeenCalled();
  });

  it("updates shared demand in place through a lower rate and recovery", async () => {
    const first = member(), second = member();
    await sample(4);
    const [producer, output] = [...producers][0];
    first.demand.budget = second.demand.budget = 500_000;
    await sample(2);

    expect(producers.size).toBe(1);
    expect(output.budget).toBe(500_000);
    expect(producer.update).toHaveBeenCalledWith(profile, 500_000);
    first.demand.budget = second.demand.budget = 2_000_000;
    await sample(2);
    expect(output.budget).toBe(2_000_000);
    expect(producers.size).toBe(1);
    expect(producer.dispose).not.toHaveBeenCalled();
    expect(first.select).toHaveBeenCalledTimes(1);
    expect(second.select).toHaveBeenCalledTimes(1);
  });

  it("returns a lone diverged pooled viewer to ordinary and rejoins the retained warm singleton on recovery", async () => {
    const strong = member(5_000_000), weak = member(5_000_000);
    await sample(4);
    const [original, output] = [...producers][0];
    output.bitrate = 4_800_000;
    weak.demand.budget = 4_600_000;
    await sample(3);

    expect(producers.size).toBe(1);
    expect(strong.producerId()).toBe(original.id);
    expect(weak.producerId()).toBeNull();
    expect(weak.handle.carrierScale()).toBeUndefined();
    expect(output.budget).toBe(5_000_000);
    expect(strong.select).toHaveBeenCalledTimes(1);
    expect(original.dispose).not.toHaveBeenCalled();

    // Recovery back to the retained warm singleton's budget re-admits the diverged viewer seamlessly.
    weak.demand.budget = 5_000_000;
    await sample(3);
    expect(weak.producerId()).toBe(original.id);
    expect(producers.size).toBe(1);
    expect(strong.fatal).not.toHaveBeenCalled();
    expect(weak.fatal).not.toHaveBeenCalled();
  });

  it("starts a second shared producer when two pooled viewers diverge to the same lower budget", async () => {
    const strong = member(5_000_000), weakA = member(5_000_000), weakB = member(5_000_000);
    await sample(4);
    const [original, output] = [...producers][0];
    weakA.demand.budget = weakB.demand.budget = 2_000_000;
    await sample(3);

    expect(producers.size).toBe(2);
    const [lower, lowerOutput] = [...producers][1];
    expect(strong.producerId()).toBe(original.id);
    expect(weakA.producerId()).toBe(lower.id);
    expect(weakB.producerId()).toBe(lower.id);
    expect(output.budget).toBe(5_000_000);
    expect(lowerOutput.budget).toBe(2_000_000);
    expect(strong.select).toHaveBeenCalledTimes(1);
    expect(strong.fatal).not.toHaveBeenCalled();
    expect(weakA.fatal).not.toHaveBeenCalled();
    expect(weakB.fatal).not.toHaveBeenCalled();
  });

  it("does not move a healthy child to a lower-budget output with briefly higher FPS", async () => {
    const strong = member(), weak = member(), weakPeer = member();
    await sample(4);
    const [original, originalOutput] = [...producers][0];
    weak.demand.budget = weakPeer.demand.budget = 500_000;
    await sample(3);
    const [candidate, candidateOutput] = [...producers][1];

    originalOutput.fps = 27;
    candidateOutput.fps = 29;
    await sample(4);

    expect(strong.producerId()).toBe(original.id);
    expect(weak.producerId()).toBe(candidate.id);
    expect(weakPeer.producerId()).toBe(candidate.id);
    expect(strong.select).toHaveBeenCalledTimes(1);
    expect(originalOutput.budget).toBe(2_000_000);
    expect(candidateOutput.budget).toBe(500_000);
  });

  it("keeps unequal rate owners through scene changes until native demand recovers", async () => {
    const strong = member(), weak = member(), weakPeer = member();
    await sample(4);
    const [original, originalOutput] = [...producers][0];
    weak.demand.budget = weakPeer.demand.budget = 500_000;
    await sample(3);
    const [lower] = [...producers][1];

    // A quiet scene fits both paths, but the shared encoder is still free to
    // consume the stronger child's allocation when motion returns.
    for (const bitrate of [250_000, 1_000_000, 250_000, 1_000_000]) {
      originalOutput.bitrate = bitrate;
      await sample(3);
      expect(weak.producerId()).toBe(lower.id);
      expect(weakPeer.producerId()).toBe(lower.id);
      expect(strong.producerId()).toBe(original.id);
    }
    expect(producers.size).toBe(2);
    expect(weak.select).toHaveBeenCalledTimes(2);

    weak.demand.budget = weakPeer.demand.budget = 2_000_000;
    await sample(3);
    expect(weak.producerId()).toBe(original.id);
    expect(weakPeer.producerId()).toBe(original.id);
  });

  it("does not admit a new weak child to a quiet higher-rate producer", async () => {
    const strong = member(), strongPeer = member();
    await sample(4);
    const [original, output] = [...producers][0];
    output.bitrate = 250_000;
    await sample(2);

    const weak = member(500_000);
    await sample(4);
    expect(strong.producerId()).toBe(original.id);
    expect(strongPeer.producerId()).toBe(original.id);
    expect(weak.producerId()).toBeNull();
    expect(producers.size).toBe(1);

    const weakPeer = member(500_000);
    await sample(4);
    expect(weak.producerId()).not.toBe(original.id);
    expect(weakPeer.producerId()).toBe(weak.producerId());
    expect(producers.size).toBe(2);
    expect([...producers.values()][1].budget).toBe(500_000);
  });

  it("keeps an existing weaker child's encoder when a stronger child joins", async () => {
    const weak = member(1_000_000), weakPeer = member(1_000_000);
    await sample(4);
    const [original, output] = [...producers][0];
    const strong = member(2_000_000), strongPeer = member(2_000_000);
    await sample(4);
    output.bitrate = 1_500_000;
    await sample(2);

    expect(weak.producerId()).toBe(original.id);
    expect(weakPeer.producerId()).toBe(original.id);
    expect(strong.producerId()).not.toBe(original.id);
    expect(strongPeer.producerId()).toBe(strong.producerId());
    expect(output.budget).toBe(1_000_000);
    expect(producers.size).toBe(2);
  });

  it.each(["rising newcomer", "falling incumbent"])("uses current demand for optional reuse with a %s", async (change) => {
    const first = member(1_000_000), firstPeer = member(1_000_000);
    const second = member(2_000_000), secondPeer = member(2_000_000);
    await sample(4);
    const [[original, originalOutput], [candidate, candidateOutput]] = [...producers];
    originalOutput.fps = 27;
    if (change === "falling incumbent") {
      candidateOutput.reason = "bandwidth";
      first.demand.budget = firstPeer.demand.budget = 2_000_000;
      await sample(2);
      second.demand.budget = secondPeer.demand.budget = 1_000_000;
    } else first.demand.budget = firstPeer.demand.budget = 3_000_000;
    candidateOutput.fps = 30;
    candidateOutput.reason = "none";
    candidateOutput.bitrate = second.demand.budget! + 100_000;
    await sample(4);

    expect(first.producerId()).toBe(original.id);
    expect(second.producerId()).toBe(candidate.id);
    expect(originalOutput.budget).toBe(first.demand.budget);
    expect(candidateOutput.budget).toBe(second.demand.budget);
    expect(producers.size).toBe(2);
  });

  it("shares a group's current demand while its previous budget is being reduced", async () => {
    const first = member(2_000_000), firstPeer = member(2_000_000);
    await sample(4);
    const [original, output] = [...producers][0];
    first.demand.budget = firstPeer.demand.budget = 1_000_000;
    const second = member(1_000_000);
    await sample(4);

    expect(first.producerId()).toBe(original.id);
    expect(firstPeer.producerId()).toBe(original.id);
    expect(second.producerId()).toBe(original.id);
    expect(output.budget).toBe(1_000_000);
    expect(producers.size).toBe(1);
  });

  it.each(["preparation", "recovery frame"])("keeps a necessary downgrade through quiet output during %s", async (stage) => {
    const strong = member(), weak = member(), weakPeer = member();
    await sample(4);
    const [original, originalOutput] = [...producers][0];
    let resume!: () => void;
    if (stage === "preparation") resume = holdNextProducerStart();
    else {
      const select = weak.select.getMockImplementation()!;
      weak.select.mockImplementationOnce((...args) => { resume = () => select(...args); });
    }
    weak.demand.budget = weakPeer.demand.budget = 500_000;
    await sample();
    const [candidate, candidateOutput] = [...producers][1];
    candidateOutput.width = 640; candidateOutput.height = 360;
    originalOutput.bitrate = 250_000;
    await sample(2);
    resume();
    await sample(2);

    expect(vi.mocked(BrowserEncodingProducer.prototype.dispose).mock.contexts).not.toContain(candidate);
    expect(weak.producerId()).toBe(candidate.id);
    expect(weakPeer.producerId()).toBe(candidate.id);
    expect(strong.producerId()).toBe(original.id);
    originalOutput.bitrate = 1_000_000;
    await sample(3);
    expect(producers.size).toBe(2);
    expect(weak.producerId()).toBe(candidate.id);
    expect(weak.fatal).not.toHaveBeenCalled();
  });

  it.each(["demand recovers", "stronger sibling leaves"])("retires an unnecessary downgrade when %s", async (change) => {
    const strong = member(), weak = member(), weakPeer = member();
    await sample(4);
    const [original] = [...producers][0];
    const ready = holdNextProducerStart();
    weak.demand.budget = weakPeer.demand.budget = 500_000;
    await sample();
    const [candidate] = [...producers][1];
    if (change === "demand recovers") weak.demand.budget = weakPeer.demand.budget = 2_000_000;
    else strong.handle.dispose();
    await sample(2);
    ready();
    await sample(2);

    expect(vi.mocked(BrowserEncodingProducer.prototype.dispose).mock.contexts).toEqual([candidate]);
    expect(weak.producerId()).toBe(original.id);
    expect(weakPeer.producerId()).toBe(original.id);
    expect(producers.size).toBe(2);
    expect(producers.get(original)!.budget).toBe(weak.demand.budget);
  });

  it("replans a waiting child when another member raises a quiet producer's budget", async () => {
    const ready = holdNextProducerStart();
    const strong = member(), weak = member(), weakPeer = member();
    await sample();
    weak.handle.setPaused(true);
    weakPeer.handle.setPaused(true);
    const [original, output] = [...producers][0];
    output.bitrate = 250_000;
    strong.demand.budget = 4_000_000;
    ready();
    await sample(3);
    expect(output.budget).toBe(4_000_000);
    expect(weak.select).not.toHaveBeenCalled();

    weak.handle.setPaused(false);
    weakPeer.handle.setPaused(false);
    await sample(4);
    expect(weak.producerId()).not.toBe(original.id);
    expect(weak.producerId()).toBe([...producers.keys()][1].id);
    expect(weakPeer.producerId()).toBe(weak.producerId());
    expect(weak.select).toHaveBeenCalledTimes(1);
    expect(strong.producerId()).toBe(original.id);
  });

  it.each([
    { currentFps: 30, candidateFps: 32, improves: false },
    { currentFps: 20, candidateFps: 30, improves: true },
  ])("compares $currentFps to $candidateFps fps within the Host ceiling", async ({ currentFps, candidateFps, improves }) => {
    const strong = member(), weak = member(), weakPeer = member();
    await sample(4);
    const [original, originalOutput] = [...producers][0];
    weak.demand.budget = weakPeer.demand.budget = 500_000;
    await sample(3);
    const [candidate, candidateOutput] = [...producers][1];
    expect(strong.producerId()).toBe(original.id);
    expect(weak.producerId()).toBe(candidate.id);
    expect(weakPeer.producerId()).toBe(candidate.id);

    originalOutput.fps = currentFps;
    candidateOutput.fps = candidateFps;
    weak.demand.budget = weakPeer.demand.budget = 2_000_000;
    await sample(4);

    const selected = improves ? candidate : original;
    expect(strong.producerId()).toBe(selected.id);
    expect(weak.producerId()).toBe(selected.id);
    expect(weakPeer.producerId()).toBe(selected.id);
    expect(strong.select).toHaveBeenCalledTimes(improves ? 2 : 1);
    expect(weak.select).toHaveBeenCalledTimes(improves ? 2 : 3);
    expect(vi.mocked(BrowserEncodingProducer.prototype.dispose).mock.contexts)
      .toEqual([improves ? original : candidate]);
  });

  it.each([
    { change: "frame rate", output: { fps: 10 } },
    { change: "dimensions", output: { width: 1280, height: 720 } },
    { change: "bitrate", output: { bitrate: 3_000_000 } },
    { change: "native limitation", output: { reason: "bandwidth" } },
  ])("rechecks a pending improvement's $change before selection", async ({ output }) => {
    const strong = member(), weak = member(), weakPeer = member();
    await sample(4);
    const [original, originalOutput] = [...producers][0];
    weak.demand.budget = weakPeer.demand.budget = 500_000;
    await sample(3);
    const [candidate, candidateOutput] = [...producers][1];

    originalOutput.fps = 20;
    weak.demand.budget = weakPeer.demand.budget = 2_000_000;
    await sample();
    expect(candidateOutput.budget).toBe(2_000_000);
    expect(strong.producerId()).toBe(original.id);
    expect(weak.producerId()).toBe(candidate.id);

    Object.assign(candidateOutput, output);
    await sample();
    expect(strong.producerId()).toBe(original.id);
    expect(strong.select).toHaveBeenCalledTimes(1);
    expect(weak.fatal).not.toHaveBeenCalled();
  });

  it.each(["key dimensions", "quiet current", "unknown current", "sampled limitation", "budget", "target demand", "profile"])(
    "rejects an optional handoff when %s changes while waiting for its key", async (change) => {
      const strong = member(), weak = member(), weakPeer = member();
      await sample(4);
      const [original, originalOutput] = [...producers][0];
      weak.demand.budget = weakPeer.demand.budget = 500_000;
      await sample(3);
      const [candidate, candidateOutput] = [...producers][1];
      let accept!: (metadata: RTCEncodedVideoFrameMetadata) => boolean | "wait";
      strong.select.mockImplementationOnce((_id, _key, _commit, validate) => { accept = validate; });
      originalOutput.fps = 20;
      weak.demand.budget = weakPeer.demand.budget = 2_000_000;
      await sample(2);
      expect(accept).toBeDefined();
      expect(strong.producerId()).toBe(original.id);

      if (change === "sampled limitation") { candidateOutput.reason = "bandwidth"; await sample(); }
      if (change === "quiet current") { originalOutput.fps = 0; await sample(); }
      if (change === "unknown current") {
        vi.spyOn(original, "report").mockResolvedValueOnce(new Map() as unknown as RTCStatsReport);
        await sample();
      }
      if (change === "budget") { strong.demand.budget = 500_000; await sample(); }
      if (change === "target demand") { weak.demand.budget = weakPeer.demand.budget = 500_000; await sample(); }
      if (change === "profile") void strong.handle.updateProfile({ ...profile, resolution: { width: 1280, height: 720 } }).catch(() => {});
      const key = ["key dimensions", "quiet current", "unknown current"].includes(change)
        ? { width: 960, height: 540 } : { width: 1920, height: 1080 };
      expect(accept(key)).toBe(false);
      // No pending reference may keep a rejected producer alive after its real
      // user leaves, nor may the healthy current producer have been retired.
      weak.handle.dispose();
      weakPeer.handle.dispose();
      expect(vi.mocked(BrowserEncodingProducer.prototype.dispose).mock.contexts).toEqual([candidate]);
      expect(strong.producerId()).toBe(original.id);
      expect(strong.fatal).not.toHaveBeenCalled();
    });

  it("accepts a necessary lower-resolution handoff at the recovery frame", async () => {
    const strong = member(), weak = member(), weakPeer = member();
    await sample(4);
    const original = [...producers.keys()][0]!;
    let accept!: (metadata: RTCEncodedVideoFrameMetadata) => boolean | "wait", commit!: () => void;
    weak.select.mockImplementationOnce((_id, _key, selected, validate) => { accept = validate; commit = selected; });
    weak.demand.budget = weakPeer.demand.budget = 500_000;
    await sample(3);
    expect(accept({ width: 320, height: 180 })).toBe(true);
    commit();
    expect(strong.producerId()).toBe(original.id);
    expect(original.dispose).not.toHaveBeenCalled();
    expect(weak.fatal).not.toHaveBeenCalled();
  });

  it("retains the owner of an accepted recovery frame until its write completes", async () => {
    const strong = member(), weak = member(), weakPeer = member();
    await sample(4);
    const [, originalOutput] = [...producers][0];
    weak.demand.budget = weakPeer.demand.budget = 500_000;
    await sample(3);
    const [candidate] = [...producers][1];
    const select = strong.select.getMockImplementation()!;
    let complete!: () => void;
    strong.select.mockImplementationOnce((id, key, selected, accept) => select(id, key, () => {
      complete = selected;
      strong.cancelSelection.mockReturnValue(false);
    }, accept));
    originalOutput.fps = 20;
    weak.demand.budget = weakPeer.demand.budget = 2_000_000;
    await sample(2);
    expect(complete).toBeDefined();
    weak.demand.budget = weakPeer.demand.budget = 500_000;
    await sample(2);
    weak.handle.dispose();
    weakPeer.handle.dispose();
    expect(vi.mocked(BrowserEncodingProducer.prototype.dispose).mock.contexts).not.toContain(candidate);
    complete();
    await sample(2);
    expect(strong.producerId()).toBe(candidate.id);
    expect(strong.select).toHaveBeenCalledTimes(2);
    expect(strong.fatal).not.toHaveBeenCalled();
  });

  it("starts protection at committed output, ignoring retired selection callbacks", async () => {
    const begin = vi.spyOn(BrowserEncodingProducer.prototype, "beginOutput");
    const first = member(), sibling = member();
    let selected: (() => void) | undefined;
    first.select.mockImplementation((_id, _requestKey, commit) => { selected = commit; });
    sibling.select.mockImplementation(() => undefined);
    await sample(3);
    expect(selected).toBeDefined();
    expect(begin).not.toHaveBeenCalled();
    selected!();
    expect(begin).toHaveBeenCalledOnce();

    const late = member();
    let retired: (() => void) | undefined;
    late.select.mockImplementation((_id, _requestKey, commit) => { retired = commit; });
    await sample(2);
    expect(retired).toBeDefined();
    late.handle.dispose();
    retired!();
    expect(begin).toHaveBeenCalledOnce();
  });

  it("rechecks a ready handoff after applying a falling budget, without another stats tick", async () => {
    const strong = member(), weak = member(), weakPeer = member();
    await sample(4);
    const original = [...producers.keys()][0]!;
    const ready = holdNextProducerStart();
    weak.demand.budget = weakPeer.demand.budget = 500_000;
    await sample();
    const candidate = [...producers.keys()][1]!;
    let complete!: () => void;
    vi.mocked(candidate.update).mockImplementationOnce(async (_profile, budget) => {
      await new Promise<void>((resolve) => { complete = resolve; });
      producers.get(candidate)!.budget = budget;
    });
    weak.demand.budget = weakPeer.demand.budget = 100_000;
    await sample();
    ready();
    await vi.advanceTimersByTimeAsync(0);
    expect(candidate.update).toHaveBeenCalledWith(profile, 100_000);
    expect(weak.producerId()).toBe(original.id);
    complete();
    await vi.advanceTimersByTimeAsync(0);
    expect(weak.producerId()).toBe(candidate.id);
    expect(weakPeer.producerId()).toBe(candidate.id);
    expect(strong.producerId()).toBe(original.id);
    expect(producers.get(original)!.budget).toBe(2_000_000);
  });

  it.each(["failed", "retired"])("does not install a %s budget update's candidate", async (outcome) => {
    member();
    const weak = member(), weakPeer = member();
    await sample(4);
    const ready = holdNextProducerStart();
    weak.demand.budget = weakPeer.demand.budget = 500_000;
    await sample();
    const candidate = [...producers.keys()][1]!;
    let resolve!: () => void, reject!: (error: Error) => void;
    vi.mocked(candidate.update).mockImplementationOnce(() => new Promise<void>((yes, no) => { resolve = yes; reject = no; }));
    weak.demand.budget = weakPeer.demand.budget = 100_000;
    await sample();
    ready();
    await vi.advanceTimersByTimeAsync(0);
    const selections = weak.select.mock.calls.length;
    if (outcome === "retired") { weak.handle.dispose(); resolve(); }
    else reject(new Error("encoder settings failed"));
    await vi.advanceTimersByTimeAsync(0);
    expect(weak.select).toHaveBeenCalledTimes(selections);
    expect(weak.fatal).not.toHaveBeenCalled();
  });

  it("keeps a prepared producer alive across pause landing after selection starts before wire commit", async () => {
    const first = member(2_000_000, async () => true, undefined, { frames: 30 });
    const second = member(2_000_000, async () => true, undefined, { frames: 30 });
    let pendingFirst: (() => void) | undefined, pendingSecond: (() => void) | undefined;
    const realFirst = first.select.getMockImplementation()!;
    const realSecond = second.select.getMockImplementation()!;
    first.select.mockImplementationOnce((...args) => { pendingFirst = () => realFirst(...args); });
    second.select.mockImplementationOnce((...args) => { pendingSecond = () => realSecond(...args); });
    first.cancelSelection.mockImplementation(() => { pendingFirst = undefined; return true; });
    second.cancelSelection.mockImplementation(() => { pendingSecond = undefined; return true; });

    await sample(4);
    expect(producers.size).toBe(1);
    const [prepared] = [...producers][0];
    expect(pendingFirst).toBeDefined();
    expect(pendingSecond).toBeDefined();

    // Pause lands after pending.selecting = true (before wire commit) and clears active grants.
    first.handle.setPaused(true);
    second.handle.setPaused(true);
    first.demand.active = second.demand.active = false;
    expect(first.cancelSelection).toHaveBeenCalledWith(prepared.id);
    expect(second.cancelSelection).toHaveBeenCalledWith(prepared.id);
    expect(pendingFirst).toBeUndefined();
    expect(pendingSecond).toBeUndefined();
    await sample(2);
    expect(prepared.dispose).not.toHaveBeenCalled();
    expect(prepared.setPaused).toHaveBeenLastCalledWith(true);

    // Resume: next poll refreshes real post-resume grants and commits the SAME prepared producer without teardown/recreation.
    first.demand.active = second.demand.active = true;
    first.handle.setPaused(false);
    second.handle.setPaused(false);
    await sample(3);
    expect(producers.size).toBe(1);
    expect(prepared.dispose).not.toHaveBeenCalled();
    expect(first.producerId()).toBe(prepared.id);
    expect(second.producerId()).toBe(prepared.id);
  });

  it("bounds unconsumed selection with a fresh 5s window while preserving in-flight writer commits", async () => {
    const first = member(2_000_000, async () => true, undefined, { frames: 30 });
    const second = member(2_000_000, async () => true, undefined, { frames: 30 });
    await sample(1);
    const [candidate, output] = [...producers][0];
    output.width = 1280;
    output.height = 720;

    // Wait 4.5s in preparation before candidate reaches parity and enters pending.selecting.
    await sample(8);
    expect(candidate.dispose).not.toHaveBeenCalled();

    let commitFirst!: () => void, commitSecond!: () => void;
    const realFirst = first.select.getMockImplementation()!;
    const realSecond = second.select.getMockImplementation()!;
    first.select.mockImplementationOnce((...args) => { commitFirst = () => realFirst(...args); });
    second.select.mockImplementationOnce((...args) => { commitSecond = () => realSecond(...args); });
    output.width = 1920;
    output.height = 1080;
    await sample(1);
    expect(commitFirst).toBeDefined();
    expect(commitSecond).toBeDefined();

    // Selection entry starts a fresh 5s window: 4.5s after entering select() (9s total) it is still active.
    await sample(9);
    expect(first.cancelSelection).not.toHaveBeenCalled();
    expect(second.cancelSelection).not.toHaveBeenCalled();
    expect(candidate.dispose).not.toHaveBeenCalled();

    // A stalled selecting candidate with stable grants retires at 5s and prunes the unconsumed producer without churn.
    await sample(1);
    expect(first.cancelSelection).toHaveBeenCalledWith(candidate.id);
    expect(second.cancelSelection).toHaveBeenCalledWith(candidate.id);
    expect(candidate.dispose).toHaveBeenCalledOnce();
    expect(first.producerId()).toBeNull();
    expect(second.producerId()).toBeNull();
    await sample(4);
    expect(producers.size).toBe(1);

    // An accepted key already in-flight in the writer (cancelSelection returns false) is NOT cancelled past 5s.
    first.demand.budget = second.demand.budget = 2_500_000;
    let inFlightFirst!: () => void, inFlightSecond!: () => void;
    first.select.mockImplementationOnce((...args) => {
      inFlightFirst = () => realFirst(...args);
      first.cancelSelection.mockReturnValue(false);
    });
    second.select.mockImplementationOnce((...args) => {
      inFlightSecond = () => realSecond(...args);
      second.cancelSelection.mockReturnValue(false);
    });
    await sample(4);
    expect(producers.size).toBe(2);
    const [healthy] = [...producers][1];
    expect(inFlightFirst).toBeDefined();
    expect(inFlightSecond).toBeDefined();
    await sample(12);
    expect(first.cancelSelection).toHaveBeenCalledWith(healthy.id);
    expect(second.cancelSelection).toHaveBeenCalledWith(healthy.id);
    expect(vi.mocked(BrowserEncodingProducer.prototype.dispose).mock.contexts).not.toContain(healthy);
    inFlightFirst();
    inFlightSecond();
    expect(first.producerId()).toBe(healthy.id);
    expect(second.producerId()).toBe(healthy.id);
  });

  it.each(["budget-recovery", "third-peer"] as const)(
    "retires an unconsumed downgrade candidate, returns both lower-grant viewers to ordinary without churn, and resumes on %s",
    async (trigger) => {
      const strong = member(5_000_000);
      let finishWeakB!: (applied: boolean) => void;
      const configureA = vi.fn(async () => true);
      const configureB = vi.fn(async () => true);
      const weakA = member(5_000_000, configureA);
      const weakB = member(5_000_000, configureB);
      await sample(4);
      expect(producers.size).toBe(1);
      const [previous] = [...producers][0];
      expect(strong.producerId()).toBe(previous.id);
      expect(weakA.producerId()).toBe(previous.id);
      expect(weakB.producerId()).toBe(previous.id);

      // Withhold the 2 Mb/s candidate's first usable key before the writer and stagger weakB's ordinary return.
      const realSelectA = weakA.select.getMockImplementation()!;
      const realSelectB = weakB.select.getMockImplementation()!;
      weakA.select.mockImplementationOnce(() => undefined);
      weakB.select.mockImplementationOnce(() => undefined);
      configureB.mockImplementationOnce(() => new Promise<boolean>((resolve) => { finishWeakB = resolve; }));

      weakA.demand.budget = weakB.demand.budget = 2_000_000;
      await sample(2);
      expect(producers.size).toBe(2);
      const [candidate] = [...producers][1];
      expect(weakA.select).toHaveBeenCalledTimes(2);
      expect(weakB.select).toHaveBeenCalledTimes(2);
      expect(candidate.dispose).not.toHaveBeenCalled();

      // At 5s expiry, retire the unconsumed 2 Mb/s candidate and settle both lower-grant viewers to ordinary.
      await sample(10);
      expect(weakA.cancelSelection).toHaveBeenCalledWith(candidate.id);
      expect(weakB.cancelSelection).toHaveBeenCalledWith(candidate.id);
      expect(vi.mocked(BrowserEncodingProducer.prototype.dispose).mock.contexts).toEqual([candidate]);
      expect(strong.producerId()).toBe(previous.id);
      expect(weakA.producerId()).toBeNull();
      expect(finishWeakB).toBeDefined();
      finishWeakB(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(weakB.producerId()).toBeNull();
      expect(weakA.handle.carrierScale()).toBeUndefined();
      expect(weakB.handle.carrierScale()).toBeUndefined();

      // Across 15s of unchanged evidence, no replica 2 Mb/s producer is recreated.
      await sample(30);
      expect(producers.size).toBe(2);
      expect(strong.producerId()).toBe(previous.id);
      expect(weakA.producerId()).toBeNull();
      expect(weakB.producerId()).toBeNull();
      expect(vi.mocked(BrowserEncodingProducer.prototype.dispose).mock.contexts).toEqual([candidate]);

      // Genuine admission change re-arms pooling cleanly.
      weakA.select.mockImplementation(realSelectA);
      weakB.select.mockImplementation(realSelectB);
      let third: ReturnType<typeof member> | undefined;
      if (trigger === "budget-recovery") {
        weakA.demand.budget = weakB.demand.budget = 3_000_000;
      } else {
        third = member(2_000_000, async () => true, undefined, { frames: 30 });
      }
      await sample(5);
      expect(producers.size).toBe(3);
      const [resumed] = [...producers][2];
      expect(weakA.producerId()).toBe(resumed.id);
      expect(weakB.producerId()).toBe(resumed.id);
      if (third) expect(third.producerId()).toBe(resumed.id);
      expect(strong.producerId()).toBe(previous.id);
      expect(strong.fatal).not.toHaveBeenCalled();
      expect(weakA.fatal).not.toHaveBeenCalled();
      expect(weakB.fatal).not.toHaveBeenCalled();
    },
  );

  it.each(["accepted", "refused"] as const)(
    "retires an unconsumed diverging profile-edit candidate and settles via %s ordinary return without replica churn",
    async (outcome) => {
      const configureA = vi.fn(async () => true);
      const configureB = vi.fn(async () => true);
      const first = member(2_000_000, configureA);
      const staying = member(2_000_000);
      const third = member(2_000_000, configureB);
      await sample(4);
      const [incumbent] = [...producers][0];
      expect(first.producerId()).toBe(incumbent.id);
      expect(staying.producerId()).toBe(incumbent.id);
      expect(third.producerId()).toBe(incumbent.id);

      // Withhold the new profile candidate's first usable key before the writer.
      first.select.mockImplementationOnce(() => undefined);
      third.select.mockImplementationOnce(() => undefined);
      if (outcome === "refused") {
        configureA.mockResolvedValue(false);
        configureB.mockResolvedValue(false);
      }
      const next = { ...profile, maxFramerate: 60 };
      const results = ["pending", "pending"];
      const edits = [first, third].map((viewer, index) => viewer.handle.updateProfile(next).then(
        () => { results[index] = "accepted"; },
        (error: Error) => { results[index] = error.message; },
      ));

      await sample(2);
      expect(producers.size).toBe(2);
      const [candidate] = [...producers][1];
      expect(candidate.dispose).not.toHaveBeenCalled();

      // At 5s expiry, unused candidate retires and departing edits settle via ordinary return or refusal rollback.
      await sample(10);
      await Promise.all(edits);
      expect(vi.mocked(BrowserEncodingProducer.prototype.dispose).mock.contexts).toEqual([candidate]);
      expect(staying.producerId()).toBe(incumbent.id);

      if (outcome === "accepted") {
        expect(results).toEqual(["accepted", "accepted"]);
        expect(first.producerId()).toBeNull();
        expect(third.producerId()).toBeNull();
        expect(first.handle.carrierScale()).toBeUndefined();
        expect(third.handle.carrierScale()).toBeUndefined();
      } else {
        expect(results).toEqual(["capture_quality_unsupported", "capture_quality_unsupported"]);
        expect(first.producerId()).toBe(incumbent.id);
        expect(third.producerId()).toBe(incumbent.id);
        expect(first.handle.carrierScale()).toBeDefined();
        expect(third.handle.carrierScale()).toBeDefined();
      }

      // No replica producer is created across 15s under unchanged evidence.
      await sample(30);
      expect(producers.size).toBe(2);
      expect(staying.producerId()).toBe(incumbent.id);
      expect(first.fatal).not.toHaveBeenCalled();
      expect(third.fatal).not.toHaveBeenCalled();
    },
  );

  it("retains a single optional warm-group selection under unchanged evidence and adopts it when a usable key arrives", async () => {
    const incumbentA = member(2_000_000, async () => true, undefined, { frames: 30 });
    const incumbentB = member(2_000_000, async () => true, undefined, { frames: 30 });
    await sample(4);
    expect(producers.size).toBe(1);
    const [warm] = [...producers][0];
    expect(incumbentA.producerId()).toBe(warm.id);
    expect(incumbentB.producerId()).toBe(warm.id);

    const newcomer = member(2_000_000, async () => true, undefined, { frames: 30 });
    let validate!: Parameters<BrowserEncodingOutput["select"]>[3];
    let deliverKey: (() => void) | undefined;
    const realSelect = newcomer.select.getMockImplementation()!;
    newcomer.select.mockImplementationOnce((...args) => {
      validate = args[3];
      deliverKey = () => realSelect(...args);
    });

    await sample(3);
    expect(newcomer.select).toHaveBeenCalledTimes(1);
    expect(deliverKey).toBeDefined();
    expect(newcomer.producerId()).toBeNull();

    // A key can omit dimensions even when each producer stats report shows 1080p.
    for (let i = 0; i < 15; i++) {
      expect(validate({})).toBe("wait");
      await sample(2);
    }
    expect(newcomer.select).toHaveBeenCalledTimes(1);
    expect(newcomer.cancelSelection).not.toHaveBeenCalled();
    expect(producers.size).toBe(1);
    expect(warm.dispose).not.toHaveBeenCalled();
    expect(incumbentA.producerId()).toBe(warm.id);
    expect(incumbentB.producerId()).toBe(warm.id);
    expect(incumbentA.select).toHaveBeenCalledTimes(1);
    expect(newcomer.producerId()).toBeNull();

    // Delivering a usable key commits the warm group without disrupting the incumbents.
    deliverKey!();
    await vi.advanceTimersByTimeAsync(0);
    expect(newcomer.producerId()).toBe(warm.id);
    expect(incumbentA.producerId()).toBe(warm.id);
    expect(incumbentB.producerId()).toBe(warm.id);
    expect(incumbentA.select).toHaveBeenCalledTimes(1);
    expect(producers.size).toBe(1);
    expect(newcomer.fatal).not.toHaveBeenCalled();
  });

  it("cancels an uncommitted warm-group selection on real admission change without churning stale rejections", async () => {
    const incumbentA = member(2_000_000, async () => true, undefined, { frames: 30 });
    const incumbentB = member(2_000_000, async () => true, undefined, { frames: 30 });
    await sample(4);
    const [warm, warmOutput] = [...producers][0];

    const newcomer = member(2_000_000, async () => true, undefined, { frames: 30 });
    newcomer.select.mockImplementationOnce(() => undefined);
    await sample(3);
    expect(newcomer.select).toHaveBeenCalledTimes(1);

    // Real profile change cancels the uncommitted warm selection immediately even while pending.selecting is true.
    await newcomer.handle.updateProfile({ ...profile, maxFramerate: 60 });
    await sample(1);
    expect(newcomer.cancelSelection).toHaveBeenCalledWith(warm.id);
    expect(newcomer.producerId()).toBeNull();
    expect(incumbentA.producerId()).toBe(warm.id);

    // The ordinary viewer remains eligible for later keys from this warm group.
    await newcomer.handle.updateProfile(profile);
    newcomer.select.mockImplementationOnce((_id, _key, _selected, accept) => {
      warmOutput.width = 1280;
      warmOutput.height = 720;
      expect(accept({ width: 1280, height: 720 })).toBe("wait");
    });
    await sample(3);
    expect(newcomer.select).toHaveBeenCalledTimes(2);
    expect(newcomer.producerId()).toBeNull();
    await sample(6);
    expect(newcomer.select).toHaveBeenCalledTimes(2);

    // After its last consumer leaves, reconciliation cancels the orphaned preparation.
    incumbentA.handle.dispose();
    incumbentB.handle.dispose();
    await sample();
    expect(vi.mocked(BrowserEncodingProducer.prototype.dispose).mock.contexts).toEqual([warm]);
    const peer = member(2_000_000, async () => true, undefined, { frames: 30 });
    await sample(5);
    expect(producers.size).toBe(2);
    const [fresh] = [...producers][1];
    expect(newcomer.producerId()).toBe(fresh.id);
    expect(peer.producerId()).toBe(fresh.id);
  });

  it("preserves a writer-accepted downgrade key across 5s expiry and sweeps orphaned unconsumed preparations independent of member order", async () => {
    // 1. Writer-accepted key during a required 5M->2M downgrade still commits past 5s expiry.
    const strong = member(5_000_000), weakA = member(5_000_000), weakB = member(5_000_000);
    await sample(4);
    const [original] = [...producers][0];
    let commitA!: () => void, commitB!: () => void;
    const realA = weakA.select.getMockImplementation()!;
    const realB = weakB.select.getMockImplementation()!;
    weakA.select.mockImplementationOnce((...args) => {
      commitA = () => realA(...args);
      weakA.cancelSelection.mockReturnValue(false);
    });
    weakB.select.mockImplementationOnce((...args) => {
      commitB = () => realB(...args);
      weakB.cancelSelection.mockReturnValue(false);
    });

    weakA.demand.budget = weakB.demand.budget = 2_000_000;
    await sample(2);
    const [downgrade] = [...producers][1];
    expect(commitA).toBeDefined();
    expect(commitB).toBeDefined();

    await sample(12);
    expect(weakA.cancelSelection).toHaveBeenCalledWith(downgrade.id);
    expect(weakB.cancelSelection).toHaveBeenCalledWith(downgrade.id);
    expect(downgrade.dispose).not.toHaveBeenCalled();
    commitA();
    commitB();
    expect(weakA.producerId()).toBe(downgrade.id);
    expect(weakB.producerId()).toBe(downgrade.id);
    expect(strong.producerId()).toBe(original.id);

    // 2. Order-independent orphan sweep: [m2, m1] where m1 diverges must not commit m2 solo on unconsumed group.
    const ready = holdNextProducerStart();
    const m2 = member(1_000_000, async () => true, undefined, { frames: 30 });
    const m1 = member(1_000_000, async () => true, undefined, { frames: 30 });
    await sample(1);
    expect(producers.size).toBe(3);
    const [orphaned] = [...producers][2];
    await m1.handle.updateProfile({ ...profile, maxFramerate: 60 });
    ready();
    await sample(2);
    expect(orphaned.dispose).toHaveBeenCalledOnce();
    expect(m2.producerId()).toBeNull();
    expect(m1.producerId()).toBeNull();
    expect(m2.select).not.toHaveBeenCalled();
  });

  it("defaults carrierScale to 1 when the sender carries the pool canvas track without reported width", async () => {
    const first = member(), second = member();
    const carrierTrack = { kind: "video", getSettings: () => ({}) } as unknown as MediaStreamTrack;
    Object.assign(first.encoded, { track: carrierTrack });
    Object.assign(first.sender, { track: carrierTrack });
    await sample(4);
    expect(first.handle.carrierScale()).toBe(1);
    expect(second.producerId()).toBe(first.producerId());
  });
});


it("pooled copies do not turn mixed producer windows into sustained limitation", async () => {
  const held = member(), sibling = member();
  await sample(4);
  expect(held.producerId()).not.toBeNull();
  expect(sibling.producerId()).toBe(held.producerId());
  held.handle.limited();
  let time = Date.now(), counter = 0;
  vi.mocked(BrowserEncodingProducer.prototype.report).mockImplementation(async function (this: BrowserEncodingProducer) {
    counter += 1; time += 500;
    return stats({ timestamp: time, bytesSent: 125_000 * counter, framesEncoded: 15 * counter,
      frameWidth: 1280, frameHeight: 720, qualityLimitationReason: "bandwidth",
      targetBitrate: 2_000_000, qualityLimitationDurations: { none: counter * .25, bandwidth: counter * .25, cpu: 0, other: 0 } });
  });
  await sample(2);
  held.handle.limited();
  await sample(2);
  const result = held.handle.limited();
  expect(result).toBeNull();
});

it("a paused pool viewer does not inherit its active sibling's bandwidth limitation", async () => {
  const paused = member(), active = member();
  paused.demand.budget = active.demand.budget = 1_000_000;
  await sample(4);
  expect(paused.producerId()).not.toBeNull();
  expect(paused.producerId()).toBe(active.producerId());
  paused.handle.setPaused(true);
  let time = Date.now(), counter = 0;
  vi.mocked(BrowserEncodingProducer.prototype.report).mockImplementation(async function (this: BrowserEncodingProducer) {
    counter += 1; time += 500;
    return stats({ timestamp: time, bytesSent: 125_000 * counter, framesEncoded: 15 * counter,
      frameWidth: 1280, frameHeight: 720, qualityLimitationReason: "bandwidth",
      targetBitrate: 1_000_000, qualityLimitationDurations: { none: 0, bandwidth: counter * .5, cpu: 0, other: 0 } });
  });
  await sample(2);
  expect(active.handle.limited()).toBeNull();
  await sample(2);
  expect(active.handle.limited()).toEqual([expect.any(Number), expect.any(Number), true]);
  expect(paused.handle.limited()).toBeNull();
});
