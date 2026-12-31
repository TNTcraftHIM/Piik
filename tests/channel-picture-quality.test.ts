import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCREEN_PREPARE_MS } from "../src/shared/core-limits";
import { observePicture, watchPictureWithdrawal } from "../src/client/channel/picture-proof";
import { RTC_STATS_SAMPLE_MS } from "../src/client/webrtc/stats";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

type Reading = { id?: string; timestamp?: number; framesDecoded?: number };
type Sample = { floor?: Reading | null; trial?: Reading | null; reject?: boolean };

function trial(fps: number, { target = 30, floorFps = 30, compare = true, sample = () => ({}) }: {
  target?: number; floorFps?: number; compare?: boolean; sample?: (ms: number) => Sample;
} = {}) {
  const format = { mimeType: "video/AV1", payloadType: 45 };
  let dropped = 0, freezes = 0, frames = 0, floorDrops = 0;
  const start = Date.now();
  const report = (paired: boolean) => {
    const ms = Date.now() - start;
    const reading: Sample = sample(ms);
    if (paired && reading.reject) throw new Error("stats");
    const data = new Map<string, unknown>([
      ["av1", { id: "av1", type: "codec", ...format, transportId: "transport" }],
      ["transport", { id: "transport", type: "transport" }],
    ]);
    for (const track of ["floor", "trial"] as const) {
      const row = reading[track];
      const floor = track === "floor";
      // Receiver-only stats still carry the trial when the pair report omits it.
      if (paired ? row === null : floor) continue;
      const id = row?.id ?? track, timestamp = row?.timestamp ?? ms;
      data.set(id, {
        type: "inbound-rtp", kind: "video", id, mid: track, trackIdentifier: track, timestamp,
        ssrc: id !== track ? 42 : floor ? 1 : 2, transportId: "transport",
        framesDecoded: row?.framesDecoded ?? (floor ? Math.round(floorFps * timestamp / 1000) : frames),
        framesDropped: floor ? floorDrops : dropped, freezeCount: floor ? 0 : freezes,
        ...(!floor && { codecId: "av1" }),
      });
    }
    return data as RTCStatsReport;
  };
  const presented = vi.fn();
  const receiver = { track: { id: "trial" }, getStats: async () => report(false) } as RTCRtpReceiver;
  const proof = observePicture(receiver, "trial", [format], () => true, presented,
    compare ? { floorTrack: "floor", maxFramerate: target, read: async () => report(true) } : undefined);
  const advance = async (count: number, ms: number) => {
    await vi.advanceTimersByTimeAsync(0);
    frames += count;
    await vi.advanceTimersByTimeAsync(ms);
  };
  return { proof, presented, advance,
    dropFloorFrame: () => { floorDrops++; },
    start: async () => { proof.setComposited(true); await advance(1, 100); },
    window: async (loss = 0, freeze = 0, count = fps) => {
      dropped += loss; freezes += freeze;
      await advance(count, RTC_STATS_SAMPLE_MS);
    } };
}

const firstEnd = 100 + RTC_STATS_SAMPLE_MS;
const shortWindow = (ms: number) => {
  const timestamp = 100 + (ms - 100) / 100;
  return ms >= 100 && ms <= firstEnd ? { floor: { timestamp }, trial: { timestamp } } : {};
};

describe("automatic picture proof", () => {
  it.each([[8, 0, 0], [30, 2, 0], [30, 0, 1]])("retains a smooth floor for %i fps, %i drops, %i freezes", async (fps, drops, freezes) => {
    const t = trial(fps);
    await t.start();
    await t.window(drops, freezes);
    expect(t.presented).not.toHaveBeenCalled();
    await t.window(0, 0, 30);
    expect(t.presented).toHaveBeenCalledOnce();
  });

  it.each([[0, false], [1, false], [1, true]] as const)("requires progress after a trial reset (freezes %i, floor reset %s)", async (freezes, reset) => {
    const t = trial(30, { sample: ms => reset && ms === firstEnd ? { floor: { framesDecoded: 0 } } : {} });
    t.proof.setComposited(true);
    await t.advance(6, 100);
    // Both timestamps advance. The candidate counter falls from 6 to 1.
    await t.window(0, freezes, -5);
    expect(t.presented).not.toHaveBeenCalled();
    await t.window();
    expect(t.presented).toHaveBeenCalledOnce();
  });

  it("requires new trial progress after its counter resets while the floor changes SSRC", async () => {
    const t = trial(30, { sample: ms => ms > 100 ? { floor: { id: "replacement" } } : {} });
    t.proof.setComposited(true);
    await t.advance(6, 100);
    await t.window(0, 0, -5);
    expect(t.presented).not.toHaveBeenCalled();
    await t.window();
    expect(t.presented).toHaveBeenCalledOnce();
  });

  it("accepts the first decoded frame of a new trial SSRC without comparing its counter to the old one", async () => {
    const t = trial(30, { sample: ms => ms > 100 ? { trial: { id: "replacement" } } : {} });
    t.proof.setComposited(true);
    await t.advance(6, 100);
    await t.window(0, 0, -5);
    expect(t.presented).toHaveBeenCalledOnce();
  });

  it.each([{ trial: null }, { reject: true }])("keeps an open comparison across a transient %o", async gap => {
    const t = trial(0, { sample: ms => ms === 500 ? gap : {} });
    await t.start();
    await t.window();
    expect(t.presented).not.toHaveBeenCalled();
    await t.window(0, 0, 30);
    expect(t.presented).toHaveBeenCalledOnce();
  });

  it("waits for a full stats interval before treating two unchanged counters as static", async () => {
    const t = trial(0, { floorFps: 0, sample: shortWindow });
    await t.start();
    await t.window();
    expect(t.presented).not.toHaveBeenCalled();
    await t.advance(0, 100);
    expect(t.presented).toHaveBeenCalledOnce();
  });

  it.each([{ floor: null }, { trial: null }, { floor: { timestamp: 100 }, trial: { timestamp: 100 } }])(
    "falls back when a static pair stays incomparable for another window (%o)", async gap => {
      const t = trial(0, { floorFps: 0, sample: ms => ms > 100 ? gap : {} });
      await t.start();
      await t.window();
      await t.window();
      expect(t.presented).toHaveBeenCalledOnce();
    },
  );

  it("does not accept a short high-rate burst before the original catches up", async () => {
    const t = trial(0, { sample: shortWindow });
    await t.start();
    await t.window(0, 0, 1);
    expect(t.presented).not.toHaveBeenCalled();
    await t.advance(0, 100);
    expect(t.presented).not.toHaveBeenCalled();
    await t.window(0, 0, 30);
    expect(t.presented).toHaveBeenCalledOnce();
  });

  it("accepts a composed decode immediately without a comparison provider", async () => {
    const t = trial(0, { compare: false });
    await t.start();
    expect(t.presented).toHaveBeenCalledOnce();
  });

  it.each([{ floor: null }, { trial: null }, { floor: { timestamp: 100 } }, { reject: true }])(
    "rechecks missing or cached stats at the first boundary (%o)", async gap => {
      const t = trial(0, { sample: ms => ms >= firstEnd && ms < firstEnd + 200 ? gap : {} });
      await t.start();
      await t.window();
      await t.advance(0, 200);
      expect(t.presented).not.toHaveBeenCalled();
      await t.window(0, 0, 30);
      expect(t.presented).toHaveBeenCalledOnce();
    },
  );

  it.each([{ floor: null }, { trial: null }])("keeps a prior stall across a temporary gap (%o)", async gap => {
    const end = firstEnd + RTC_STATS_SAMPLE_MS;
    const t = trial(0, { sample: ms => ms >= end && ms < end + 200 ? gap : {} });
    await t.start();
    await t.window();
    expect(t.presented).not.toHaveBeenCalled();
    await t.window(0, 0, 1);
    await t.advance(0, 200);
    expect(t.presented).not.toHaveBeenCalled();
    await t.window(0, 0, 30);
    expect(t.presented).toHaveBeenCalledOnce();
  });

  it("compares a receiver-only trial with the moving original when the pair omits its row", async () => {
    const t = trial(0, { sample: ms => ms > 100 ? { trial: null } : {} });
    await t.start();
    await t.window();
    await t.window();
    expect(t.presented).not.toHaveBeenCalled();
    // The first new decode after a long stall is not yet a healthy interval.
    for (let i = 0; i < 20; i++) await t.advance(3, 100);
    expect(t.presented).toHaveBeenCalledOnce();
  });

  it("stops rechecking missing paired samples after withdrawal", async () => {
    const t = trial(0, { sample: ms => ms === firstEnd ? { reject: true } : {} });
    await t.start();
    await t.window();
    expect(t.presented).not.toHaveBeenCalled();
    t.proof.stop();
    await t.window(0, 0, 30);
    expect(t.presented).not.toHaveBeenCalled();
  });

  it("allows a healthy trial before the deadline when only the floor stats clock crawls", async () => {
    const t = trial(30, { sample: ms => ({ floor: { timestamp: ms <= 100 ? ms : 100 + (ms - 100) / 50 } }) });
    t.proof.setComposited(true);
    // The trial advances at 30 fps. The floor clock advances 2 ms per 100 ms poll.
    for (let ms = 100; ms < SCREEN_PREPARE_MS; ms += 100) await t.advance(3, 100);
    t.proof.stop();
    expect(t.presented).toHaveBeenCalledOnce();
  });

  it("uses the publication ceiling when the original exceeds it", async () => {
    const t = trial(24, { target: 24, floorFps: 60 });
    await t.start();
    expect(t.presented).not.toHaveBeenCalled();
    await t.window();
    expect(t.presented).toHaveBeenCalledOnce();
  });

  it("keeps a moving floor after a drop when the candidate only decoded its first frame", async () => {
    const t = trial(0);
    await t.start();
    t.dropFloorFrame();
    await t.window();
    expect(t.presented).not.toHaveBeenCalled();
    await t.window(0, 0, 30);
    expect(t.presented).toHaveBeenCalledOnce();
  });

  it("keeps the first decoded picture eligible when both streams go static", async () => {
    const t = trial(0, { floorFps: 0 });
    await t.start();
    await t.window();
    expect(t.presented).toHaveBeenCalledOnce();
  });

  it("still needs decoding and composition without comparable stats", async () => {
    const t = trial(30, { sample: () => ({ floor: null }) });
    await t.advance(0, RTC_STATS_SAMPLE_MS);
    expect(t.presented).not.toHaveBeenCalled();
    await t.advance(1, 100);
    expect(t.presented).not.toHaveBeenCalled();
    t.proof.setComposited(true);
    expect(t.presented).toHaveBeenCalledOnce();
  });

  it("does not compare disjoint stats windows", async () => {
    const t = trial(5, { sample: ms => ({ floor: { timestamp: ms + RTC_STATS_SAMPLE_MS } }) });
    await t.start();
    await t.window();
    expect(t.presented).toHaveBeenCalledOnce();
  });

  it("retires the window with the attempted picture", async () => {
    const t = trial(30);
    await t.start();
    t.proof.stop();
    await t.window();
    expect(t.presented).not.toHaveBeenCalled();
  });
});

describe("picture withdrawal after a lost signaling update", () => {
  function probe() {
    let active = true;
    const floor = { id: "floor", timestamp: 0, framesDecoded: 10, packetsReceived: 20 };
    const trial = { id: "trial", timestamp: 0, framesDecoded: 10, packetsReceived: 20 };
    const report = () => new Map([floor, trial].map((row, i) => [row.id, {
      ...row, type: "inbound-rtp", kind: "video", trackIdentifier: i ? "trial" : "floor",
    }])) as RTCStatsReport;
    const getStats = vi.fn(async () => report());
    const withdraw = vi.fn();
    const stop = watchPictureWithdrawal({ getStats } as unknown as RTCPeerConnection,
      "floor", "trial", () => active, withdraw);
    return { floor, trial, report, getStats, withdraw, stop, retire: () => { active = false; } };
  }

  it("ignores a withdrawal sample that completes after its watcher stops", async () => {
    const p = probe();
    await vi.advanceTimersByTimeAsync(SCREEN_PREPARE_MS);
    p.floor.framesDecoded += 30;
    p.floor.timestamp = p.trial.timestamp = RTC_STATS_SAMPLE_MS;
    let finish!: (report: RTCStatsReport) => void;
    p.getStats.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await vi.advanceTimersByTimeAsync(RTC_STATS_SAMPLE_MS);
    expect(p.getStats).toHaveBeenCalledTimes(2);
    p.stop();
    finish(p.report());
    await vi.advanceTimersByTimeAsync(2 * RTC_STATS_SAMPLE_MS);
    expect(p.withdraw).not.toHaveBeenCalled();
    expect(p.getStats).toHaveBeenCalledTimes(2);
  });

  it("resumes proof after a stalled sample and waits for real progress before withdrawing", async () => {
    const p = probe();
    p.getStats.mockReturnValueOnce(new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(SCREEN_PREPARE_MS + 2 * RTC_STATS_SAMPLE_MS);
    expect(p.getStats).toHaveBeenCalledTimes(2);
    expect(p.withdraw).not.toHaveBeenCalled();
    p.floor.framesDecoded += 30;
    p.floor.timestamp = p.trial.timestamp = RTC_STATS_SAMPLE_MS;
    await vi.advanceTimersByTimeAsync(RTC_STATS_SAMPLE_MS);
    expect(p.withdraw).toHaveBeenCalledOnce();
    p.stop();
  });

  it.each([0, 1])("finishes a short overlap without losing its baseline (skew %i)", async skew => {
    const p = probe();
    const window = RTC_STATS_SAMPLE_MS;
    p.trial.timestamp = skew;
    await vi.advanceTimersByTimeAsync(SCREEN_PREPARE_MS - 1);
    expect(p.getStats).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    p.floor.framesDecoded += 30;
    p.floor.timestamp = window - 1 + skew;
    p.trial.timestamp = window - 1 + 2 * skew;
    await vi.advanceTimersByTimeAsync(window);
    expect(p.withdraw).not.toHaveBeenCalled();
    p.floor.timestamp++;
    p.trial.timestamp++;
    await vi.advanceTimersByTimeAsync(1);
    expect(p.withdraw).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(window);
    expect(p.withdraw).toHaveBeenCalledOnce();
    p.stop();
  });

  it.each(["packet", "decode", "floor reset", "new floor", "new trial", "static", "closed", "retired", "cached", "missing"])(
    "keeps the trial across a short overlap and %s", async mode => {
      const p = probe();
      const window = RTC_STATS_SAMPLE_MS;
      await vi.advanceTimersByTimeAsync(SCREEN_PREPARE_MS);
      if (mode !== "static") p.floor.framesDecoded += 30;
      p.floor.timestamp = p.trial.timestamp = window - 1;
      await vi.advanceTimersByTimeAsync(window);
      if (mode !== "cached") p.floor.timestamp = p.trial.timestamp = window;
      if (mode === "packet") p.trial.packetsReceived++;
      if (mode === "decode") p.trial.framesDecoded++;
      if (mode === "floor reset") p.floor.framesDecoded = 1;
      if (mode === "new floor") p.floor.id = "other";
      if (mode === "new trial") p.trial.id = "other";
      if (mode === "closed") p.stop();
      if (mode === "retired") p.retire();
      if (mode === "missing") p.getStats.mockRejectedValueOnce(new Error("not available"));
      await vi.advanceTimersByTimeAsync(window - 1);
      expect(p.withdraw).not.toHaveBeenCalled();
      expect(p.getStats.mock.calls.length).toBeLessThanOrEqual(3);
      p.stop();
    },
  );

  it.each([true, false])("keeps a full overlap across cached catch-up reads (moving floor: %s)", async moving => {
    const p = probe();
    const window = RTC_STATS_SAMPLE_MS;
    await vi.advanceTimersByTimeAsync(SCREEN_PREPARE_MS);
    try {
      for (let i = 1; i <= 4; i++) {
        p.floor.timestamp = p.trial.timestamp = i * (window - 1);
        if (moving) p.floor.framesDecoded += 30;
        await vi.advanceTimersByTimeAsync(window);
        if (i === 1) expect(p.withdraw).not.toHaveBeenCalled();
        // The extra read one millisecond later returns the same cached report.
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(p.withdraw).toHaveBeenCalledTimes(moving ? 1 : 0);
      expect(p.getStats.mock.calls.length).toBeLessThanOrEqual(9);
    } finally { p.stop(); }
  });
});
