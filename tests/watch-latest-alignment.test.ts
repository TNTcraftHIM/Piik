import { afterEach, expect, test, vi } from "vitest";
import { WatchPlayer } from "../src/client/channel/watch-playback";
import type { WatchMedia, WatchMediaPatch, WatchMediaState } from "../src/client/channel/watch-media";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

test("a new join clock aligns a running anchor again when the player's buffering is unknown", async () => {
  vi.useFakeTimers();
  let now = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const state: WatchMediaState = { position: 10, duration: 60, rate: 1, paused: false, readyState: 3, ended: false, buffered: null };
  const patch = vi.fn(async (value: WatchMediaPatch) => { Object.assign(state, value); });
  const player = new WatchPlayer("room", false, { read: async () => ({ ...state }), patch, ready: vi.fn(), listen: () => () => {}, close: vi.fn() }, vi.fn());
  try {
    player.calibrate(5000, now, now);
    player.update({ timeline: "media", position: 10, paused: false, rate: 1, anchorTime: 5000 });
    await player.ready();
    now += 10000;
    player.calibrate(15000, now, now);
    await player.serialize(async () => {});
    expect(patch).toHaveBeenCalledExactlyOnceWith({ position: 20 });
  } finally { player.close(); }
});

test("one held alignment consumes the latest forced clock and coalesces intermediate paused seeks", async () => {
  vi.useFakeTimers();
  vi.spyOn(performance, "now").mockReturnValue(1000);
  const state: WatchMediaState = { position: 0, duration: 60, rate: 1, paused: true, readyState: 4, ended: false, buffered: null };
  let release!: () => void;
  const patches: WatchMediaPatch[] = [];
  const patch = vi.fn(async (value: WatchMediaPatch) => {
    patches.push(value);
    if (value.position === 10) await new Promise<void>(resolve => { release = resolve; });
    Object.assign(state, value);
  });
  const read = vi.fn(async () => ({ ...state }));
  const media: WatchMedia = { read, patch, ready: async () => {}, listen: () => () => {}, close: vi.fn() };
  const player = new WatchPlayer("owned", false, media, () => {});
  try {
    await player.ready();
    player.calibrate(1000, 1000, 1000);
    player.update({ timeline: "media", position: 10, paused: true, rate: 1, anchorTime: 1000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(release).toBeDefined();
    for (const position of [12, 18, 24])
      player.update({ timeline: "media", position, paused: true, rate: 1, anchorTime: 1000 });
    player.calibrate(2000, 1000, 1000);
    release();
    await player.serialize(async () => {});
    expect(state.position).toBe(24);
    expect(patches.filter(value => value.position !== undefined).map(value => value.position)).toEqual([10, 24]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(player.error).toBeNull();
  } finally { release?.(); player.close(); }
  expect(vi.getTimerCount()).toBe(0);
});

test("a late explicit resume keeps its authority while a normal alignment is in flight", async () => {
  vi.useFakeTimers();
  vi.spyOn(performance, "now").mockReturnValue(1000);
  const state: WatchMediaState = { position: 0, duration: 60, rate: 1, paused: true, readyState: 1, ended: false, buffered: null };
  let resolveRead!: (value: WatchMediaState) => void;
  const read = vi.fn(async () => ({ ...state }));
  read.mockImplementationOnce(() => new Promise(resolve => { resolveRead = resolve; }));
  const patch = vi.fn(async (value: WatchMediaPatch) => { Object.assign(state, value); });
  const media: WatchMedia = { read, patch, ready: async () => {}, playbackAvailable: () => false, listen: () => () => {}, close: vi.fn() };
  const player = new WatchPlayer("owned", false, media, () => {});
  try {
    await player.ready();
    player.calibrate(1000, 1000, 1000);
    player.update({ timeline: "media", position: 24, paused: true, rate: 1, anchorTime: 1000 });
    await vi.advanceTimersByTimeAsync(0);
    const resumed = player.resume();
    resolveRead({ ...state });
    await resumed;
    expect(state.position).toBe(24);
    expect(patch).toHaveBeenCalledExactlyOnceWith({ position: 24 });
  } finally { player.close(); }
  expect(vi.getTimerCount()).toBe(0);
});

test("retirement discards a queued shared update before a held read completes", async () => {
  vi.useFakeTimers();
  const state: WatchMediaState = { position: 0, duration: 60, rate: 1, paused: true, readyState: 4, ended: false, buffered: null };
  let resolveRead!: (value: WatchMediaState) => void;
  const read = vi.fn(() => new Promise<WatchMediaState>(resolve => { resolveRead = resolve; }));
  const patch = vi.fn(async () => {}), close = vi.fn();
  const player = new WatchPlayer("owned", false, { read, patch, ready: async () => {}, listen: () => () => {}, close }, () => {});
  await player.ready();
  player.calibrate(1000, 1000, 1000);
  player.update({ timeline: "media", position: 10, paused: true, rate: 1, anchorTime: 1000 });
  await vi.advanceTimersByTimeAsync(0);
  player.update({ timeline: "media", position: 24, paused: true, rate: 1, anchorTime: 1000 });
  player.close(); resolveRead(state);
  await player.serialize(async () => {});
  expect(patch).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

test("a player that answers slower than the periodic look still takes its person's pause", async () => {
  vi.useFakeTimers();
  const state: WatchMediaState = { position: 0, duration: 60, rate: 1, paused: false, readyState: 4, ended: false, buffered: null };
  // Each read of the original page takes longer than the second between two looks.
  const read = vi.fn(async () => { await new Promise(resolve => setTimeout(resolve, 1100)); return { ...state }; });
  const patch = vi.fn(async (value: WatchMediaPatch) => { Object.assign(state, value); });
  const media: WatchMedia = { read, patch, ready: async () => {}, listen: () => () => {}, close: vi.fn() };
  const player = new WatchPlayer("owned", true, media, () => {});
  try {
    const ready = player.ready();
    await vi.advanceTimersByTimeAsync(1100);
    await ready;
    await vi.advanceTimersByTimeAsync(1000);
    const paused = player.patch({ paused: true });
    await vi.advanceTimersByTimeAsync(5000);
    expect(patch).toHaveBeenCalledWith({ paused: true });
    await paused;
  } finally { player.close(); }
});

test("a viewer who fell behind returns once by themselves after the connection has recovered", async () => {
  vi.useFakeTimers();
  const state: WatchMediaState = { position: 0, duration: 600, rate: 1, paused: false, readyState: 3, ended: false, buffered: [[0, 30]] };
  const moves: number[] = [];
  const patch = vi.fn(async (value: WatchMediaPatch) => { if (value.position !== undefined) { moves.push(value.position); state.position = value.position; } });
  const media: WatchMedia = { read: async () => ({ ...state }), patch, ready: async () => {}, listen: () => () => {}, close: vi.fn() };
  const player = new WatchPlayer("room", false, media, () => {});
  const look = async (patch: Partial<WatchMediaState>, seconds = 1) => { Object.assign(state, patch); await vi.advanceTimersByTimeAsync(seconds * 1000); };
  try {
    await player.ready();
    const now = performance.now();
    player.calibrate(now, now, now);
    player.update({ timeline: "media", position: 0, paused: false, rate: 1, anchorTime: now });
    // A minute without data: the room is far outside what this player holds.
    await look({ readyState: 2, buffered: [[0, 0.1]] }, 60);
    // One long segment arrives. That alone does not show that the line keeps up.
    await look({ position: 1, readyState: 3, buffered: [[0, 40]] });
    expect(moves).toEqual([]);
    expect(player.resyncAvailable).toBe(true);
    await look({ position: 2, buffered: [[0, 50]] });
    expect(moves).toEqual([62]);
    expect(player.resyncAvailable).toBe(false);
    // The data there takes a second. What that costs is made good inside the buffer, whose own short wait asks for nothing.
    await look({ readyState: 1, buffered: [[0, 50]] });
    await look({ position: 62.5, readyState: 3, buffered: [[60, 70]] });
    await look({ position: 63.5, buffered: [[60, 80]] });
    expect(moves).toEqual([62, 65]);
    await look({ readyState: 2 });
    for (let second = 0; second < 5; second++) await look({ position: 66.3 + second, readyState: 3 });
    expect(moves).toEqual([62, 65]);
  } finally { player.close(); }
});

test.each(["continuous", "refresh", "forward", "backward", "early forward", "early backward", "host seek", "late start", "distant"] as const)("initial unbuffered file alignment keeps its landing distinct from a later wait (%s)", async scenario => {
  vi.useFakeTimers();
  let now = 443.8;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const state: WatchMediaState = { position: 0, duration: 60, rate: 1, paused: true, readyState: 1, ended: false, buffered: [] };
  const moves: number[] = [];
  let emit!: Parameters<WatchMedia["listen"]>[0];
  const media: WatchMedia = { presentation: { kind: "video", element: {} as HTMLVideoElement },
    read: async () => ({ ...state }), ready: async () => {}, listen: listener => { emit = listener; return () => {}; }, close: vi.fn(),
    patch: async patch => { if (patch.position !== undefined) moves.push(patch.position); Object.assign(state, patch); } };
  const player = new WatchPlayer("room", false, media, () => {});
  const clock = { timeline: "media" as const, position: 0, paused: false, rate: 1, anchorTime: 0 };
  try {
    player.calibrate(now, now, now);
    player.update(clock);
    await player.ready();
    expect(moves).toEqual([now / 1000]);
    expect(state.paused).toBe(false);
    emit("waiting");
    if (scenario === "distant") {
      now = 30000;
      Object.assign(state, { readyState: 4, position: 1, buffered: [[0, 15]] });
      await vi.advanceTimersByTimeAsync(1000);
      expect(moves).toHaveLength(1);
      return;
    }
    const early = scenario === "early forward" || scenario === "early backward";
    const shifts: Record<string, number> = {
      refresh: 0, forward: 0.1, backward: -0.1, "early forward": 0.1, "early backward": -0.1, "host seek": 0.3,
    };
    const adjustment = shifts[scenario];
    const adjust = (seconds: number) => player.update({ ...clock, position: now / 1000 + seconds, anchorTime: now });
    if (early) {
      now = 500;
      adjust(adjustment);
      await player.serialize(async () => {});
      expect(moves).toHaveLength(1);
    }
    // The first sample has a picture but no sustained reserve yet.
    now = 1064.3;
    Object.assign(state, { readyState: 4, position: 0.7828, buffered: [[0, 4]] });
    await vi.advanceTimersByTimeAsync(1000);
    now = 3064.3;
    Object.assign(state, { position: scenario === "late start" ? 1.5 : 2.7828, buffered: [[0, 18]] });
    if (!early && adjustment !== undefined) adjust(adjustment);
    await vi.advanceTimersByTimeAsync(1000);
    if (scenario === "continuous" || scenario === "refresh") {
      expect(moves).toHaveLength(1);
      // An actual interruption after startup still uses the existing one-off catch-up.
      emit("waiting");
      now += 1000;
      state.position += 1;
      emit("playing");
      await player.serialize(async () => {});
      expect(moves).toEqual([443.8 / 1000, now / 1000]);
    } else expect(moves).toEqual([443.8 / 1000, now / 1000 + (adjustment ?? 0)]);
  } finally { player.close(); }
});

test.each(["continuous", "late", "resume", "host seek"] as const)("initial buffered file seek waits for decoding (%s)", async scenario => {
  vi.useFakeTimers();
  let now = 840;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const state: WatchMediaState = { position: 0, duration: 26, rate: 1, paused: true, readyState: 4, ended: false, buffered: [[0, 1.25]] };
  const moves: number[] = [];
  let emit!: Parameters<WatchMedia["listen"]>[0];
  const media: WatchMedia = { presentation: { kind: "video", element: {} as HTMLVideoElement },
    read: async () => ({ ...state }), ready: async () => {}, listen: listener => { emit = listener; return () => {}; }, close: vi.fn(),
    patch: async patch => {
      if (patch.position !== undefined) {
        moves.push(patch.position);
        state.readyState = 1;
      }
      Object.assign(state, patch);
    } };
  const player = new WatchPlayer("room", false, media, () => {});
  const clock = { timeline: "media" as const, position: 0, paused: false, rate: 1, anchorTime: 0 };
  try {
    player.calibrate(now, now, now);
    player.update(clock);
    await player.ready();
    expect(moves).toEqual([0.84]);
    // The first seek lands inside the buffer but decoding still costs 140 ms.
    emit("waiting");
    now = 990;
    Object.assign(state, { readyState: 4, position: 0.85, buffered: [[0, 2.5]] });
    emit("playing");
    await player.serialize(async () => {});
    now = 20530;
    Object.assign(state, { position: scenario === "late" ? 19 : 20.39, buffered: [[0, 26]] });
    if (scenario === "resume") await player.resume();
    if (scenario === "host seek") player.update({ ...clock, position: 22, anchorTime: now });
    await vi.advanceTimersByTimeAsync(1000);
    if (scenario === "continuous") {
      expect(moves).toEqual([0.84]);
      emit("waiting");
      now += 1000;
      state.position += 1;
      emit("playing");
      await player.serialize(async () => {});
      expect(moves).toEqual([0.84, 21.53]);
    } else expect(moves).toEqual([0.84, scenario === "host seek" ? 22 : 20.53]);
  } finally { player.close(); }
});
