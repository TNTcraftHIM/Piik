import { M3U8Parser, PlaylistLevelType } from "hls.js";
import type Hls from "hls.js";
import { WatchHlsTimeline } from "../src/client/channel/watch-hls-timeline";
import { WatchDashMedia } from "../src/client/channel/watch-dash-media";
import { AppPage } from "../src/client/channel/app-link";
import { playbackOutput } from "../src/client/media/playback-output";
import { HTMLVideoMedia, AppPageMedia, type AppPagePort, type WatchMediaEvent, type WatchMedia, type WatchMediaPatch, type WatchMediaState } from "../src/client/channel/watch-media";
import { afterEach, expect, test, vi } from "vitest";
import { watchPlaybackSchema, type WatchPlayback } from "../src/client/channel/protocol";
import { WatchPlayer, watchPosition } from "../src/client/channel/watch-playback";
import { exportBrowserDebug } from "../src/client/lib/debug";

class Video extends EventTarget {
  requestVideoFrameCallback() { return 1; }
  cancelVideoFrameCallback() {}
  currentTime = 0; duration = 120; playbackRate = 1; paused = true; ended = false; readyState = 0;
  ranges: [number, number][] = [[0, 120]];
  get buffered() { return { length: this.ranges.length, start: (index: number) => this.ranges[index][0], end: (index: number) => this.ranges[index][1] }; }
  src = ""; error = null; volume = 1; muted = false;
  denied = false;
  play = vi.fn(async () => { if (this.denied) throw new DOMException("Playback denied", "NotAllowedError"); this.paused = false; this.dispatchEvent(new Event("playing")); });
  pause() { this.paused = true; }
  removeAttribute() { this.src = ""; }
  load = vi.fn();
  remove = vi.fn();
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

test("watch diagnostics retain one failure and final state after replacement without exporting source content", async () => {
  vi.useFakeTimers();
  vi.spyOn(performance, "now").mockReturnValue(1000);
  const activityId = crypto.randomUUID();
  const state: WatchMediaState = { position: 4, paused: true, rate: 1, duration: 120, readyState: 3, ended: false, buffered: [[0, 120]] };
  const read = vi.fn(async () => ({ ...state }));
  const media: WatchMedia = { read, ready: async () => {}, patch: async () => {}, listen: () => () => {}, close() {} };
  const identity = { activityId, sourceKind: "website" as const, route: "original-page" as const };
  const player = new WatchPlayer("generated-room", false, media, () => {}, () => {}, identity);
  let replacement: WatchPlayer | undefined;
  try {
    player.calibrate(1000, 1000, 1000);
    player.update({ timeline: "media", position: 8, paused: false, rate: 1.5, anchorTime: 1000 });
    await player.ready();
    player.blockedReason = "local-seek";
    const reads = read.mock.calls.length;
    const diagnostic = player.diagnosticState;
    expect(diagnostic).toMatchObject({ error: null, blockedReason: "local-seek", targetPosition: 8,
      observed: { position: 4, paused: true, rate: 1 }, requested: { position: 8, paused: false, rate: 1.5 } });
    expect(read).toHaveBeenCalledTimes(reads);
    diagnostic.observed!.position = 99;
    expect(player.mediaState!.position).toBe(4);
    const failure = new Error("watch_media_decode_failed", { cause: new Error("decoder rejected https://private.example/media/secret.mp4?token=seeded-secret Authorization: Bearer seeded-auth") });
    player.failMedia(failure); player.failMedia(failure);
    player.close(); player.close();
    replacement = new WatchPlayer("generated-room", false, media, () => {}, () => {}, identity);
    for (const includeNetworkAddresses of [false, true]) {
      const output = await exportBrowserDebug({ includeNetworkAddresses });
      expect(output).not.toContain("secret.mp4"); expect(output).not.toContain("seeded-secret"); expect(output).not.toContain("seeded-auth");
      const events = JSON.parse(output).events.filter((event: { scope: string; details: { activityId?: string } }) => event.scope === "watch" && event.details.activityId === activityId);
      const failures = events.filter((event: { event: string }) => event.event === "player-failed");
      expect(failures).toHaveLength(1);
      expect(failures[0].details.error).toMatchObject({ code: "watch_media_decode_failed", cause: { name: "Error", message: expect.stringContaining("decoder rejected") } });
      const retired = events.filter((event: { event: string }) => event.event === "player-retired");
      expect(retired).toHaveLength(1);
      expect(retired[0].details.player).toMatchObject({ playerId: player.presentationKey, phase: "retired", error: "watch_media_decode_failed", blockedReason: "local-seek",
        observed: { position: 4, paused: true, rate: 1 }, requested: { position: 8, paused: false, rate: 1.5 } });
      expect(events.filter((event: { event: string }) => event.event === "player-created").map((event: { details: { playerId: string } }) => event.details.playerId))
        .toEqual([player.presentationKey, replacement.presentationKey]);
    }
  } finally { player.close(); replacement?.close(); }
});

test("watch diagnostics distinguish update recovery, source retirement and autoplay without repeating a failure", async () => {
  vi.useFakeTimers();
  vi.spyOn(performance, "now").mockReturnValue(1000);
  const activityId = crypto.randomUUID();
  const state: WatchMediaState = { position: 12, paused: false, rate: 1.25, duration: 120, readyState: 3, ended: false, buffered: [[0, 120]] };
  const media: WatchMedia = { read: async () => ({ ...state }), ready: async () => {}, patch: async () => {}, listen: () => () => {}, close() {} };
  const player = new WatchPlayer("generated-room", true, media, () => {}, () => {}, { activityId, sourceKind: "media", route: "direct" });
  const failure = new Error("offline", { cause: new Error("signaling unavailable") });
  const publish = vi.fn(async () => {}).mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
  try {
    player.calibrate(1000, 1000, 1000); await player.ready(); player.activate(publish);
    await expect(player.publish()).rejects.toBe(failure); await expect(player.publish()).rejects.toBe(failure);
    expect(player.diagnosticState).toMatchObject({ error: "watch_update_failed", updateFailed: true, observed: { paused: false, rate: 1.25 } });
    await player.publish();
    expect(player.diagnosticState).toMatchObject({ error: null, updateFailed: false });
    player.blockedReason = "autoplay";
    player.sourceUnavailable(); player.sourceUnavailable();
    await player.serialize(async () => {});
    player.close();
    const events = JSON.parse(await exportBrowserDebug()).events.filter((event: { details: { activityId?: string } }) => event.details.activityId === activityId);
    expect(events.filter((event: { event: string }) => event.event === "update-failed")).toHaveLength(1);
    expect(events.filter((event: { event: string }) => event.event === "update-recovered")).toHaveLength(1);
    expect(events.filter((event: { event: string }) => event.event === "source-unavailable")).toHaveLength(1);
    expect(events.find((event: { event: string }) => event.event === "player-retired").details.player)
      .toMatchObject({ phase: "retired", error: "watch_source_unavailable", sourceUnavailable: true, blockedReason: "autoplay", observed: { paused: true, readyState: 0 } });
  } finally { player.close(); }
});

test("a displayed frame suffices while paused and running playback needs data for the next frame", () => {
  const element = Object.assign(new Video(), { videoWidth: 640, readyState: 2 });
  const media: WatchMedia = { presentation: { kind: "video", element: element as unknown as HTMLVideoElement },
    read: vi.fn(), patch: vi.fn(), ready: vi.fn(), listen: () => () => {}, close: vi.fn() };
  const player = new WatchPlayer("room", false, media, vi.fn());
  try {
    expect(player.waitingForPicture).toBe(true);
    expect(player.buffering).toBe(false);
    player.presentFrame();
    expect(player.waitingForPicture).toBe(false);
    element.paused = false;
    expect(player.waitingForPicture).toBe(true);
    expect(player.buffering).toBe(true);
    element.ended = true;
    expect(player.waitingForPicture).toBe(false);
    element.ended = false;
    element.readyState = 3;
    expect(player.waitingForPicture).toBe(false);
  } finally { player.close(); }
});

test("a finite video has ended for everyone once the room stands at its end, and a pause before it stays a pause", async () => {
  vi.useFakeTimers();
  vi.spyOn(performance, "now").mockReturnValue(1000);
  let state: WatchMediaState = { position: 40, paused: true, rate: 1, duration: 120, readyState: 4, ended: false, buffered: null };
  const media: WatchMedia = { read: async () => ({ ...state }), ready: async () => {}, patch: async () => {}, listen: () => () => {}, close() {} };
  const player = new WatchPlayer("room", false, media, () => {});
  const stand = async (position: number, paused = true) => {
    player.update({ timeline: "media", position, paused, rate: 1, anchorTime: 1000 });
    state = { ...state, position, paused };
    await vi.advanceTimersByTimeAsync(1000);
    return player.ended;
  };
  try {
    player.calibrate(1000, 1000, 1000);
    await player.ready();
    expect(await stand(40)).toBe(false);
    // The viewer's own copy can stop a frame before its end, without its ended event.
    expect(await stand(119.98)).toBe(true);
    expect(await stand(0, false)).toBe(false);
  } finally { player.close(); }
});

test("one watch player retains its first-frame observation across presentation mounts and rejects a late retired callback", () => {
  const media: WatchMedia = { read: vi.fn(), patch: vi.fn(), ready: vi.fn(), listen: () => () => {}, close: vi.fn() };
  const changed = vi.fn(), player = new WatchPlayer('room', false, media, changed);
  expect(player.hasPresentedFrame).toBe(false);
  player.presentFrame(); player.presentFrame();
  expect(player.hasPresentedFrame).toBe(true); expect(changed).toHaveBeenCalledOnce();
  player.close(); player.presentFrame();
  expect(changed).toHaveBeenCalledOnce();
  const replacement = new WatchPlayer('room', false, media, changed);
  replacement.close(); replacement.presentFrame();
  expect(replacement.hasPresentedFrame).toBe(false);
});

test("program anchors use the domain clock and wait for the sharer when a paused point expires", async () => {
  vi.useFakeTimers(); let now = 0; vi.spyOn(performance, "now").mockImplementation(() => now);
  const epoch = 1794744000;
  const state: WatchMediaState = { position: epoch + 8, paused: false, rate: 1, duration: null, readyState: 4, ended: false,
    buffered: [[epoch + 6, epoch + 12]], live: { active: true, seekable: [[epoch + 6, epoch + 18]], syncPosition: epoch + 12 } };
  const patch = vi.fn(async (value: object) => { Object.assign(state, value); });
  const media: WatchMedia = { read: async () => ({ ...state }), patch, ready: async () => {}, listen: () => () => {}, close() {} };
  const player = new WatchPlayer("room", false, media, vi.fn());
  try {
    player.calibrate(5000, 0, 0); player.update({ timeline: "program", position: epoch + 10, paused: true, rate: 1, anchorTime: 5000 });
    await player.ready(); expect(state.position).toBe(epoch + 10); expect(state.paused).toBe(true);
    state.live = { active: true, seekable: [[epoch + 20, epoch + 32]], syncPosition: epoch + 26 }; state.buffered = [];
    await vi.advanceTimersByTimeAsync(1000); expect(player.error).toBeNull(); // A locally retained pause is preserved.
    state.position = epoch + 26; patch.mockClear();
    await vi.advanceTimersByTimeAsync(1000);
    expect(player.error).toBe("watch_live_position_unavailable");
    expect(patch.mock.calls.every(([value]) => !("position" in value))).toBe(true);
    player.update({ timeline: "program", position: epoch + 10, paused: false, rate: 1, anchorTime: 5000 });
    await player.serialize(async () => {}); patch.mockClear(); await player.resume();
    expect(state.paused).toBe(true);
    expect(patch.mock.calls.some(([value]) => (value as { paused?: boolean }).paused === false)).toBe(false);
    now = 5000;
    player.update({ timeline: "program", position: epoch + 25, paused: false, rate: 1, anchorTime: 9000 });
    await player.serialize(async () => {});
    expect(state.position).toBe(epoch + 26); expect(state.paused).toBe(false); expect(player.error).toBeNull();
    state.live.active = false; state.duration = 12;
    await vi.advanceTimersByTimeAsync(1000); expect(state.position).toBeGreaterThan(epoch);
    player.update({ timeline: "program", position: epoch + 32, paused: true, rate: 1, anchorTime: 10000 });
    await player.serialize(async () => {});
    expect(state.position).toBe(epoch + 32); expect(player.error).toBeNull();
  } finally { player.close(); }
});

test("a running page sampled during a slow read stays in sync and genuine drift still seeks to the current target", async () => {
  vi.useFakeTimers();
  let now = 0, lag = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const patch = vi.fn(async () => {});
  const media: WatchMedia = {
    read: async () => {
      const position = 10 + now / 1000 - lag;
      now += 480;
      return { position, paused: false, rate: 1, duration: 120, readyState: 4, ended: false, buffered: [[0, 120]] };
    },
    patch, ready: async () => {}, listen: () => () => {}, close() {},
  };
  const player = new WatchPlayer("room", false, media, vi.fn());
  try {
    player.calibrate(0, 0, 0);
    player.update({ timeline: "media", position: 10, paused: false, rate: 1, anchorTime: 0 });
    await player.serialize(async () => {});
    now = 1000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(patch).not.toHaveBeenCalled();
    lag = 0.6;
    now = 2000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(patch).not.toHaveBeenCalled();
    lag = 2;
    now = 3000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(patch).toHaveBeenCalledExactlyOnceWith({ position: 13.48 });
  } finally { player.close(); }
});

test("refreshing the running host clock leaves ordinary drift alone and a host seek still applies", async () => {
  vi.useFakeTimers();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("document", { createElement: () => Object.assign(new Video(), { readyState: 4, paused: false }) });
  const make = (owner: boolean) => new WatchPlayer("room", owner, new HTMLVideoMedia("https://media.test/video.mp4", "file"), vi.fn());
  const host = make(true), viewer = make(false);
  host.activate(async playback => viewer.update(playback));
  const refresh = async () => { await host.publish(); await viewer.serialize(async () => {}); };
  try {
    host.calibrate(0, 0, 0); viewer.calibrate(0, 0, 0);
    await refresh();
    for (const time of [1000, 1500, 2000]) {
      now = time;
      host.video!.currentTime = time / 1000;
      const position = time / 1000 - 0.6;
      viewer.video!.currentTime = position;
      await refresh();
      expect(viewer.video!.currentTime).toBe(position);
    }
    host.video!.currentTime = 2.25;
    await refresh();
    expect(viewer.video!.currentTime).toBe(2.25);
  } finally { host.close(); viewer.close(); }
});

test("joining again leaves a running picture alone until it is more than a second off", async () => {
  vi.useFakeTimers();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const state: WatchMediaState = { position: 10, paused: true, rate: 1, duration: 120, readyState: 4, buffered: [[0, 40]], ended: false };
  const patch = vi.fn(async (value: WatchMediaPatch) => { Object.assign(state, value); });
  const player = new WatchPlayer("room", false, { read: async () => ({ ...state }), patch, ready: async () => {}, listen: () => () => {}, close() {} }, vi.fn());
  const join = async (seconds: number, position: number) => {
    now = seconds * 1000; state.position = position; patch.mockClear();
    player.calibrate(now, now, now);
    await player.serialize(async () => {});
  };
  try {
    player.calibrate(0, 0, 0);
    player.update({ timeline: "media", position: 10.3, paused: false, rate: 1, anchorTime: 0 });
    await player.ready();
    // The first start is exact.
    expect(patch).toHaveBeenCalledExactlyOnceWith({ position: 10.3, paused: false });
    await join(2, 11.7);
    expect(patch).not.toHaveBeenCalled();
    // The same clock returns during a wait. Its target is outside the pending range.
    state.readyState = 2;
    state.buffered = [[0, 11.75]];
    player.update({ timeline: "media", position: 10.3, paused: false, rate: 1, anchorTime: 0 });
    await join(2.1, 11.7);
    expect(patch).not.toHaveBeenCalled();
    state.readyState = 4;
    state.buffered = [[0, 40]];
    await join(4, 12.5);
    expect(patch).toHaveBeenCalledExactlyOnceWith({ position: 14.3 });
    // A new host command still wins over a reconnect, even outside the pending range.
    state.readyState = 2;
    state.buffered = [[0, 14.35]];
    patch.mockClear();
    player.calibrate(now, now, now);
    player.update({ timeline: "media", position: 24, paused: false, rate: 1, anchorTime: now });
    await player.serialize(async () => {});
    expect(patch).toHaveBeenCalledExactlyOnceWith({ position: 24 });
  } finally { player.close(); }
});

test("unknown iframe buffering applies explicit updates without inventing periodic safe ranges", async () => {
  vi.useFakeTimers();
  const state: WatchMediaState = { position: 0, paused: true, rate: 1, duration: 120, readyState: 3, ended: false, buffered: null };
  const patch = vi.fn(async (value: object) => { Object.assign(state, value); });
  const media: WatchMedia = { read: async () => ({ ...state }), patch, ready: async () => {}, listen: () => () => {}, close() {}, seekTolerance: 2, playbackRates: () => [1, 1.5] };
  const player = new WatchPlayer("room", false, media, vi.fn());
  try {
    player.calibrate(5000, performance.now()); player.update({ timeline: "media" as const, position: 60, paused: true, rate: 1, anchorTime: 5000 }); await player.ready();
    expect(state.position).toBe(60); patch.mockClear(); state.position = 20;
    await vi.advanceTimersByTimeAsync(3000);
    expect(patch.mock.calls.every(([value]) => !("position" in value))).toBe(true);
    player.update({ timeline: "media" as const, position: 10, paused: true, rate: 1.25, anchorTime: 8000 });
 await player.serialize(async () => {});
    expect(player.error).toBe("watch_media_unsupported");
    expect(patch.mock.calls.every(([value]) => !("rate" in value))).toBe(true);
  } finally { player.close(); }
});

test("a player without seek events publishes an observed paused scrub on the existing tick", async () => {
  vi.useFakeTimers();
  const state: WatchMediaState = { position: 10, paused: true, rate: 1, duration: 120, readyState: 2, ended: false, buffered: null };
  const media: WatchMedia = { read: async () => ({ ...state }), patch: async () => {}, ready: async () => {}, listen: () => () => {}, close() {}, seekEvents: false, seekTolerance: 2 };
  const player = new WatchPlayer("room", true, media, vi.fn()), publish = vi.fn(async () => {});
  try {
    player.calibrate(5000, performance.now()); await player.ready(); player.activate(publish);
    state.position = 40; await vi.advanceTimersByTimeAsync(1000);
    expect(publish).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ position: 40, paused: true }));
  } finally { player.close(); }
});

test("an owner can publish its first ready sample and measures later movement from the previous rate", async () => {
  vi.useFakeTimers();
  const state: WatchMediaState = { position: 0, paused: false, rate: 2, duration: 60, readyState: 1, ended: false, buffered: null };
  const player = new WatchPlayer("room", true, { read: async () => ({ ...state }), patch: vi.fn(), ready: vi.fn(),
    listen: () => () => {}, close() {}, seekEvents: false }, vi.fn());
  const publish = vi.fn();
  try {
    player.calibrate(0, 0, 0); await player.ready(); player.activate(publish);
    state.position = 10; state.readyState = 3;
    await vi.advanceTimersByTimeAsync(1000);
    expect(publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ position: 10 }));
    state.position = 12.25; state.rate = 1;
    await vi.advanceTimersByTimeAsync(1000);
    expect(publish).toHaveBeenCalledOnce();
    state.position = 13.75;
    await vi.advanceTimersByTimeAsync(1000);
    expect(publish).toHaveBeenCalledTimes(2);
  } finally { player.close(); }
});

test("an embedded viewer resumes at the current host anchor after a hidden interval", async () => {
  vi.useFakeTimers();let now=0;vi.spyOn(performance,'now').mockImplementation(()=>now);
  const state:WatchMediaState={position:10,paused:false,rate:1,duration:120,readyState:3,buffered:null,ended:false};
  let notify:(event:WatchMediaEvent)=>void=()=>{},visible=true;
  const media:WatchMedia={read:async()=>({...state}),patch:async value=>{Object.assign(state,value);},ready:async()=>{},
    listen:fn=>{notify=fn;return()=>{};},close(){},playbackAvailable:()=>visible};
  const player=new WatchPlayer('room',false,media,vi.fn());
  try{
    player.calibrate(5000,0,0);player.update({ timeline: "media" as const,position:10,paused:false,rate:1,anchorTime:5000});await player.ready();
    visible=false;state.paused=true;notify('blocked');now=10000;await vi.advanceTimersByTimeAsync(1000);
    visible=true;await vi.advanceTimersByTimeAsync(1000);expect(state.position).toBe(10);expect(state.paused).toBe(true);
    await player.resume();expect(state.position).toBe(20);expect(state.paused).toBe(false);
  }finally{player.close();}
});

test("a start waits until the media may play, plays once, and a closed player starts nothing", async () => {
  const state: WatchMediaState = { position: 0, paused: true, rate: 1, duration: 120, readyState: 2, buffered: null, ended: false };
  const make = (available: boolean | undefined) => {
    const listeners = new Set<(event: WatchMediaEvent) => void>();
    let may = available;
    const patch = vi.fn(async (value: object) => { Object.assign(state, value); });
    const media: WatchMedia = { read: async () => ({ ...state }), patch, ready: async () => {}, close() {},
      listen: fn => { listeners.add(fn); return () => { listeners.delete(fn); }; },
      ...(available === undefined ? {} : { playbackAvailable: () => may! }) };
    return { patch, player: new WatchPlayer("room", true, media, vi.fn()),
      resume: () => { may = true; for (const listener of [...listeners]) listener("visibility-resumed"); } };
  };
  // A file has no such condition: it starts at once.
  const file = make(undefined);
  file.player.start();
  await vi.waitFor(() => expect(file.patch).toHaveBeenCalledWith({ paused: false }));
  file.player.close();
  // An embed that may not play yet starts when it may, once however often it was asked.
  const embed = make(false);
  embed.player.start();
  embed.player.start();
  await Promise.resolve();
  expect(embed.patch).not.toHaveBeenCalled();
  embed.resume();
  await vi.waitFor(() => expect(embed.patch).toHaveBeenCalledWith({ paused: false }));
  embed.resume();
  await Promise.resolve();
  expect(embed.patch.mock.calls.filter(([value]) => (value as { paused?: boolean }).paused === false)).toHaveLength(1);
  embed.player.close();
  // Closed before it may: nothing is started.
  const closed = make(false);
  closed.player.start();
  closed.player.close();
  closed.resume();
  await Promise.resolve();
  expect(closed.patch).not.toHaveBeenCalled();
});

test("rejoining an embed after a local seek plays once when it becomes the automatic player", async () => {
  vi.useFakeTimers();
  const state: WatchMediaState = { position: 0, paused: true, rate: 1, duration: 120, readyState: 3, buffered: null, ended: false };
  let notify!: (event: WatchMediaEvent) => void, automatic = true;
  const play = vi.fn();
  const player = new WatchPlayer("room", false, {
    seekEvents: false, playbackAvailable: () => automatic, ready: async () => {}, read: async () => ({ ...state }),
    listen: listener => { notify = listener; return () => {}; }, close() {},
    patch: async patch => {
      if (patch.position !== undefined) state.position = patch.position;
      if (patch.paused === false && automatic) { state.paused = false; play(); }
    },
  }, vi.fn());
  try {
    player.calibrate(0, 0, 0);
    player.update({ timeline: "media", paused: false, position: 0, rate: 1, anchorTime: 0 });
    await player.ready();
    expect(play).toHaveBeenCalledOnce();
    state.position = 60;
    await vi.advanceTimersByTimeAsync(1250);
    expect(player.blockedReason).toBe("local-seek");
    // The other picture still has automatic playback until the stage handles focus.
    state.paused = true;
    automatic = false;
    await player.resume();
    expect(play).toHaveBeenCalledOnce();
    automatic = true;
    notify("visibility-resumed");
    await vi.advanceTimersByTimeAsync(0);
    expect(play).toHaveBeenCalledTimes(2);
  } finally { player.close(); }
});

test("a delayed iframe observation after waiting catches up without mistaking a frozen clock for a scrub", async () => {
  vi.useFakeTimers();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  let emit!: (event: WatchMediaEvent) => void;
  const state: WatchMediaState = { position: 10, paused: false, rate: 1, duration: 60, readyState: 3, buffered: null, ended: false };
  const patch = vi.fn(async (value: object) => { Object.assign(state, value); });
  const viewer = new WatchPlayer("room", false, {
    read: async () => ({ ...state }), patch, ready: async () => {}, close() {},
    listen: callback => { emit = callback; return () => {}; }, seekEvents: false, seekTolerance: 2,
  }, vi.fn());
  try {
    viewer.calibrate(0, 0, 0);
    viewer.update({ timeline: "media", position: 10, paused: false, rate: 1, anchorTime: 0 });
    await viewer.ready();
    // The event survives an unavailable JS turn; the subsequent read sees playback already resumed.
    now = 5000;
    emit("waiting"); emit("playing");
    await viewer.serialize(async () => {});
    expect(viewer.blockedReason).toBeNull();
    expect(patch).toHaveBeenCalledExactlyOnceWith({ position: 15 });
    now = 6000; state.position = 16;
    await vi.advanceTimersByTimeAsync(1000);
    expect(patch).toHaveBeenCalledTimes(1);
  } finally { viewer.close(); }
});

test("a local iframe scrub offers explicit resynchronization without periodic seek fights", async () => {
  vi.useFakeTimers();let now=0;vi.spyOn(performance,'now').mockImplementation(()=>now);
  const state:WatchMediaState={position:10,paused:true,rate:1,duration:120,readyState:2,buffered:null,ended:false};
  const media:WatchMedia={read:async()=>({...state}),patch:async value=>{Object.assign(state,value);},ready:async()=>{},listen:()=>()=>{},close(){},seekEvents:false,seekTolerance:2};
  const player=new WatchPlayer('room',false,media,vi.fn());
  try{
    player.calibrate(5000,0,0);player.update({ timeline: "media" as const,position:10,paused:true,rate:1,anchorTime:5000});await player.ready();
    state.position=60;now=1000;await vi.advanceTimersByTimeAsync(1000);
    expect(player.blocked).toBe(true);expect(state.position).toBe(60);
    await player.resume();
    expect(state.position).toBe(10);
    expect(player.blocked).toBe(false);
    player.update({ timeline: "media", position: 10, paused: false, rate: 1, anchorTime: 6000 });
    await player.serialize(async () => {});
    expect(state.paused).toBe(false);
    player.update({ timeline: "media", position: 10, paused: true, rate: 1, anchorTime: 6000 });
    await player.serialize(async () => {});
    state.position = 12; now += 1000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(player.blockedReason).toBeNull();
    state.position = 13; now += 1000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(player.blockedReason).toBe("local-seek");
  }finally{player.close();}
});

test("late metadata and manual autoplay retry use the latest domain anchor; sound remains local", async () => {
  vi.useFakeTimers();
  let now = 100;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const video = new Video();
  vi.stubGlobal("document", { createElement: () => video });
  const player = new WatchPlayer("room", false, new HTMLVideoMedia("https://media.test/video.mp4", "file"), vi.fn());
  try {
    player.calibrate(5100, 80, 120);
    player.update({ timeline: "media" as const, position: 10, anchorTime: 5100, paused: false, rate: 2 });
    now = 2100; video.readyState = 2; video.denied = true;
    await player.ready();
    video.dispatchEvent(new Event("loadedmetadata"));
    await player.serialize(async () => {});
    expect(video.currentTime).toBe(14);
    expect(player.blocked).toBe(true);
    video.volume = 0.2; now = 4100; video.denied = false;
    await player.resume();
    expect(video.currentTime).toBe(18);
    expect(video.volume).toBe(0.2);
    expect(player.blocked).toBe(false);
    player.update({ timeline: "media" as const, position: 3, anchorTime: 9100, paused: true, rate: 0.5 });
    await player.resume();
    expect(video.currentTime).toBe(3);
    expect(video.paused).toBe(true);
    video.currentTime = 3.2;
    player.update({ timeline: "media" as const, position: 3, anchorTime: 9100, paused: true, rate: 0.5 });
    expect(video.currentTime).toBe(3.2);
    player.update({ timeline: "media", position: 3, anchorTime: 10100, paused: false, rate: 2 });
    await player.serialize(async () => {});
    expect(video.currentTime).toBe(3);
  } finally { player.close(); }
  expect(video.src).toBe("");
  expect(vi.getTimerCount()).toBe(0);
});

test("admitted creator native playback events are serialized and use integer domain milliseconds", async () => {
  vi.useFakeTimers();
  vi.spyOn(performance, "now").mockReturnValue(100.75);
  const video = new Video(); video.readyState = 2;
  vi.stubGlobal("document", { createElement: () => video });
  const player = new WatchPlayer("room", true, new HTMLVideoMedia("https://media.test/video.mp4", "file"), vi.fn());
  const send = vi.fn(async (_playback: unknown) => {});
  try {
    video.dispatchEvent(new Event("pause"));
    player.calibrate(5000, 80.25, 100.75);
    player.activate(send);
    video.currentTime = 20;
    video.dispatchEvent(new Event("seeked"));
    video.dispatchEvent(new Event("pause"));
    await player.serialize(async () => {});
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({ timeline: "media" as const, position: 20, paused: true, rate: 1, anchorTime: 5010 });
    video.paused = false;
    video.dispatchEvent(new Event("play"));
    await player.serialize(async () => {});
    expect(send).toHaveBeenCalledTimes(2);
    video.paused = true; video.currentTime = 120;
    video.dispatchEvent(new Event("ended"));
    await player.serialize(async () => {});
    expect(send).toHaveBeenLastCalledWith({ timeline: "media" as const, position: 120, paused: true, rate: 1, anchorTime: 5010 });
  } finally { player.close(); }
});

test.each(["player event", "refresh"])("a paused creator retries a rejected update once (%s)", async retry => {
  const video = new Video(); video.readyState = 2; video.currentTime = 25; video.playbackRate = 1.5;
  vi.stubGlobal("document", { createElement: () => video });
  const player = new WatchPlayer("room", true, new HTMLVideoMedia("https://media.test/video.mp4", "file"), vi.fn());
  const send = vi.fn(async () => {}).mockRejectedValueOnce(new Error("offline"));
  try {
    player.calibrate(5000, 0, 0);
    player.activate(send);
    video.dispatchEvent(new Event("pause"));
    await player.serialize(async () => {});
    expect(player.error).toBe("watch_update_failed");
    if (retry === "refresh") void player.publish();
    else video.dispatchEvent(new Event("pause"));
    video.dispatchEvent(new Event("pause"));
    await player.serialize(async () => {});
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ paused: true, position: 25, rate: 1.5 }));
    expect(player.error).toBeNull();
  } finally { player.close(); }
});

test("a rejected creator update and its retry preserve an intervening media failure", async () => {
  const video = new Video(); video.readyState = 2;
  vi.stubGlobal("document", { createElement: () => video });
  const player = new WatchPlayer("room", true, new HTMLVideoMedia("https://media.test/video.mp4", "file"), vi.fn());
  let rejectUpdate!: (error: Error) => void;
  const update = new Promise<void>((_resolve, reject) => { rejectUpdate = reject; });
  const send = vi.fn(async () => {}).mockReturnValueOnce(update);
  try {
    player.calibrate(5000, 0, 0);
    player.activate(send);
    video.dispatchEvent(new Event("pause"));
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    video.dispatchEvent(new Event("error"));
    await vi.waitFor(() => expect(player.error).toBe("watch_media_failed"));
    rejectUpdate(new Error("offline"));
    await player.serialize(async () => {});
    expect(player.error).toBe("watch_media_failed");
    await player.publish();
    expect(send).toHaveBeenCalledTimes(2);
    expect(player.error).toBe("watch_media_failed");
  } finally { player.close(); }
});

test("automatic clock publication keeps sampling failures on the media path", async () => {
  const video = new Video(); video.readyState = 2;
  vi.stubGlobal("document", { createElement: () => video });
  const media = new HTMLVideoMedia("https://media.test/video.mp4", "file");
  const player = new WatchPlayer("room", true, media, vi.fn());
  const send = vi.fn(async () => {});
  try {
    player.calibrate(5000, 0, 0);
    player.activate(send);
    vi.spyOn(media, "read").mockRejectedValueOnce(new Error("watch_media_access_denied"));
    video.dispatchEvent(new Event("pause"));
    await player.serialize(async () => {});
    expect(send).not.toHaveBeenCalled();
    expect(player.error).toBe("watch_media_access_denied");
  } finally { player.close(); }
});

test("creator acknowledgements never seek; retiring suppresses queued sends", async () => {
  vi.useFakeTimers();
  const video = new Video(); video.readyState = 2; video.currentTime = 25;
  vi.stubGlobal("document", { createElement: () => video });
  const player = new WatchPlayer("room", true, new HTMLVideoMedia("https://media.test/video.mp4", "file"), vi.fn());
  player.calibrate(5000, 0, 0);
  player.update({ timeline: "media" as const, position: 2, anchorTime: 5000, paused: true, rate: 1 });
  expect(video.currentTime).toBe(25);
  const send = vi.fn(async () => {});
  const pending = player.serialize(send);
  player.close(); await pending;
  expect(send).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

test("candidate cancellation releases its load listeners and deadline", async () => {
  vi.useFakeTimers();
  const video = new Video();
  vi.stubGlobal("document", { createElement: () => video });
  const player = new WatchPlayer("room", true, new HTMLVideoMedia("https://media.test/video.mp4", "file"), vi.fn());
  const cancel = new AbortController();
  const pending = player.ready(cancel.signal);
  cancel.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  player.close();
  expect(vi.getTimerCount()).toBe(0);
});

test("a queued wait that ended before publication leaves one running anchor", async () => {
  vi.useFakeTimers();
  const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
  const video = new Video(); video.readyState = 4; video.currentTime = 11; video.paused = false;
  vi.stubGlobal("document", { createElement: () => video });
  const player = new WatchPlayer("room", true, new HTMLVideoMedia("https://media.test/video.mp4", "file"), vi.fn());
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const send = vi.fn(async (_playback: unknown) => {}).mockReturnValueOnce(pending);
  try {
    player.calibrate(1000, 1000, 1000);
    player.activate(send);
    const publishing = player.publish();
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    clock.mockReturnValue(2000);
    video.currentTime = 12; video.readyState = 2;
    video.dispatchEvent(new Event("waiting"));
    clock.mockReturnValue(3000);
    video.readyState = 4;
    video.dispatchEvent(new Event("playing"));
    release();
    await publishing;
    await player.serialize(async () => {});
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith({ timeline: "media", position: 12, paused: false, rate: 1, anchorTime: 3000 });
  } finally { release(); player.close(); }
});

test("recovery during an outstanding wait sample can retry a failed running anchor", async () => {
  vi.useFakeTimers();
  const video = new Video(); video.readyState = 4; video.currentTime = 12; video.paused = false;
  vi.stubGlobal("document", { createElement: () => video });
  const media = new HTMLVideoMedia("https://media.test/video.mp4", "file");
  const player = new WatchPlayer("room", true, media, vi.fn());
  const send = vi.fn(async (_playback: unknown) => {}).mockRejectedValueOnce(new Error("offline"));
  try {
    player.calibrate(0, 0, 0);
    player.activate(send);
    const read = media.read.bind(media);
    vi.spyOn(media, "read").mockImplementationOnce(async () => {
      const sample = await read();
      video.dispatchEvent(new Event("playing"));
      return sample;
    });
    video.dispatchEvent(new Event("waiting"));
    await vi.waitFor(() => expect(player.error).toBe("watch_update_failed"));
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ position: 12, paused: false }));
    await player.publish();
    expect(send).toHaveBeenCalledTimes(2);
    expect(player.error).toBeNull();
  } finally { player.close(); }
});

test("creator playing reanchors initial start and buffer recovery even at the same media position", async () => {
  vi.useFakeTimers();
  const clock = vi.spyOn(performance, "now").mockReturnValue(100);
  const video = new Video(); video.readyState = 2; video.currentTime = 20; video.paused = false;
  vi.stubGlobal("document", { createElement: () => video });
  const player = new WatchPlayer("room", true, new HTMLVideoMedia("https://media.test/video.mp4", "file"), vi.fn());
  const send = vi.fn(async (_playback: unknown) => {});
  try {
    player.calibrate(5000, 100, 100);
    player.activate(send);
    video.dispatchEvent(new Event("play"));
    await player.serialize(async () => {});
    clock.mockReturnValue(1100);
    video.dispatchEvent(new Event("playing"));
    await player.serialize(async () => {});
    expect(send).toHaveBeenLastCalledWith({ timeline: "media" as const, position: 20, paused: false, rate: 1, anchorTime: 6000 });
    video.dispatchEvent(new Event("waiting"));
    await player.serialize(async () => {});
    video.dispatchEvent(new Event("waiting"));
    await player.serialize(async () => {});
    expect(send).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ position: 20, paused: true, buffering: true }));
    expect(video.paused).toBe(false);
    clock.mockReturnValue(3100);
    video.dispatchEvent(new Event("playing"));
    await player.serialize(async () => {});
    expect(send).toHaveBeenCalledTimes(4);
    expect(send.mock.lastCall?.[0]).toStrictEqual({ timeline: "media", position: 20, paused: false, rate: 1, anchorTime: 8000 });
    video.dispatchEvent(new Event("waiting"));
    await player.serialize(async () => {});
    expect(send).toHaveBeenCalledTimes(5);
    video.pause();
    video.dispatchEvent(new Event("pause"));
    await player.serialize(async () => {});
    // A pause replaces the wait even when every clock field is identical.
    expect(send).toHaveBeenCalledTimes(6);
    expect(send.mock.lastCall?.[0]).toStrictEqual({ timeline: "media", position: 20, paused: true, rate: 1, anchorTime: 8000 });
    video.dispatchEvent(new Event("playing"));
    await player.serialize(async () => {});
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ paused: true }));
    expect(send.mock.lastCall?.[0]).not.toHaveProperty("buffering");
  } finally { player.close(); }
});

test.each(["before", "after"])("a media failure %s the wait is acknowledged clears only the buffering hint", async timing => {
  vi.useFakeTimers();
  vi.spyOn(performance, "now").mockReturnValue(100);
  const video = Object.assign(new Video(), { readyState: 2, currentTime: 20, paused: false });
  vi.stubGlobal("document", { createElement: () => video });
  const player = new WatchPlayer("room", true, new HTMLVideoMedia("https://media.test/video.mp4", "file"), vi.fn());
  let acknowledge!: () => void;
  const send = vi.fn(async (playback: WatchPlayback) => {
    if (playback.buffering) await new Promise<void>(resolve => { acknowledge = resolve; });
  });
  try {
    player.calibrate(5000, 100, 100);
    player.activate(send);
    video.dispatchEvent(new Event("waiting"));
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    if (timing === "after") {
      acknowledge();
      await player.serialize(async () => {});
    }
    video.error = { code: 2, message: "" } as never;
    video.dispatchEvent(new Event("error"));
    await vi.waitFor(() => expect(player.error).not.toBeNull());
    if (timing === "before") acknowledge();
    await player.serialize(async () => {});
    const pause = { timeline: "media", position: 20, paused: true, rate: 1, anchorTime: 5000 };
    expect(send.mock.calls.map(([value]) => value)).toStrictEqual([{ ...pause, buffering: true }, pause]);
  } finally { player.close(); }
});

test.each([
  { event: "waiting", recovery: "playing", paused: false, readyState: 2 },
  { event: "emptied", recovery: "loadeddata", paused: true, readyState: 0 },
] as const)("the original-page viewer refreshes readiness on $event and recovery before the next clock tick", async ({ event, recovery, paused, readyState: unavailable }) => {
  vi.useFakeTimers();
  const candidateId = crypto.randomUUID();
  let readyState = 4;
  const state = () => ({ position: 0, paused, rate: 1, duration: 60, readyState, ended: false, buffered: [] });
  const page = new AppPage(crypto.randomUUID(), "https://video.test/", async () => state(), () => {}, () => {});
  const media = new AppPageMedia(page, candidateId);
  const player = new WatchPlayer("room", false, media, vi.fn());
  try {
    await player.ready();
    const now = performance.now();
    player.calibrate(now, now, now);
    player.update({ timeline: "media", position: 0, paused, rate: 1, anchorTime: now });
    await vi.advanceTimersByTimeAsync(0);
    expect(player.waitingForPicture).toBe(false);
    readyState = unavailable;
    const sample = (event: "waiting" | "emptied" | "playing" | "loadeddata", id = candidateId) =>
      page.receive({ type: "page_sample", candidateId: id, event, pageId: page.id });
    sample(event, crypto.randomUUID());
    await vi.advanceTimersByTimeAsync(0);
    expect(player.waitingForPicture).toBe(false);
    sample(event);
    await vi.advanceTimersByTimeAsync(0);
    expect(player.waitingForPicture).toBe(true);
    expect(player.buffering).toBe(true);
    readyState = 3;
    sample(recovery);
    await vi.advanceTimersByTimeAsync(0);
    expect(player.waitingForPicture).toBe(false);
    expect(player.buffering).toBe(false);
  } finally { player.close(); }
});

test('App player samples asynchronous reads in the local monotonic domain and retires a pending open', async () => {
  vi.useFakeTimers();
  let now = 100;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  let complete!: (value: { position: number; paused: boolean; rate: number; duration: number; readyState: number; ended: boolean; buffered: [number, number][] }) => void;
  const port: AppPagePort = { read: () => new Promise(resolve => { complete = resolve; }), patch: vi.fn(async () => {}),
    listen: () => () => {}, focus: vi.fn(async () => {}), close: vi.fn() };
  const media = new AppPageMedia(port);
  const player = new WatchPlayer('room', true, media, vi.fn());
  try {
    player.calibrate(5000, 100, 100);
    await media.opening;
    const sampling = player.sample();
    await Promise.resolve();
    now = 300;
    complete({ position: 12, paused: false, rate: 1, duration: 60, readyState: 4, ended: false, buffered: [[0, 60]] as [number, number][] });
    await expect(sampling).resolves.toMatchObject({ position: 12, anchorTime: 5100 });
  } finally { player.close(); }
  expect(port.close).toHaveBeenCalledTimes(1);
  let opened!: (value: AppPagePort) => void;
  const pendingMedia = new AppPageMedia(() => new Promise(resolve => { opened = resolve; }));
  const pendingPlayer = new WatchPlayer('room', false, pendingMedia, vi.fn());
  await Promise.resolve();
  pendingPlayer.close();
  opened(port);
  await expect(pendingMedia.opening).rejects.toMatchObject({ name: 'AbortError' });
  expect(port.close).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

test('native owner progress reuses the observation tick without publishing playback', async () => {
  vi.useFakeTimers();
  let position = 12, paused = true, bufferEnd = 60;
  const port: AppPagePort = { read: async () => ({ position, paused, rate: 1, duration: 60, readyState: 4, ended: false, buffered: [[0, bufferEnd]] as [number, number][] }),
    patch: vi.fn(async () => {}), listen: () => () => {}, focus: vi.fn(async () => {}), close: vi.fn() };
  const changed = vi.fn();
  const player = new WatchPlayer('room', true, new AppPageMedia(port), changed);
  const mediaChanged = vi.fn();
  const unsubscribe = player.subscribeMedia(mediaChanged);
  const send = vi.fn(async () => {});
  try {
    await player.ready(); player.calibrate(5000, 100, 100); player.activate(send);
    await player.serialize(async () => {});
    expect(player.mediaState?.position).toBe(12);
    changed.mockClear();
    mediaChanged.mockClear();
    await vi.advanceTimersByTimeAsync(2000);
    expect(changed).not.toHaveBeenCalled();
    position = 13; paused = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(player.mediaState?.position).toBe(13);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(mediaChanged).toHaveBeenCalledTimes(1);
    changed.mockClear();
    bufferEnd = 70;
    await vi.advanceTimersByTimeAsync(1000);
    expect(mediaChanged).toHaveBeenCalledTimes(2);
    expect(changed).not.toHaveBeenCalled();
    unsubscribe();
    position = 14;
    await vi.advanceTimersByTimeAsync(1000);
    expect(mediaChanged).toHaveBeenCalledTimes(2);
    expect(changed).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  } finally { player.close(); }
});

test.each([1, 2])("buffering at readyState %s suspends periodic seeks while explicit controls and recovery still work", async readyState => {
  vi.useFakeTimers();
  let now = 100;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const video = new Video(); video.readyState = 2;
  vi.stubGlobal("document", { createElement: () => video });
  const player = new WatchPlayer("room", false, new HTMLVideoMedia("https://media.test/video.mp4", "file"), vi.fn());
  try {
    player.calibrate(5100, 100, 100);
    player.update({ timeline: "media" as const, position: 10, paused: false, rate: 1, anchorTime: 5100 });
    await player.ready();
    expect(video.currentTime).toBe(10);
    video.readyState = readyState;
    for (let tick = 0; tick < 3; tick++) {
      now += 1000;
      await vi.advanceTimersByTimeAsync(1000);
      expect(video.currentTime).toBe(10);
    }
    player.update({ timeline: "media" as const, position: 30, paused: true, rate: 0.5, anchorTime: now + 5000 });
    await player.serialize(async () => {});
    expect(video.currentTime).toBe(30);
    expect(video.paused).toBe(true);
    expect(video.playbackRate).toBe(0.5);
    video.currentTime = 29; video.paused = false; video.playbackRate = 1;
    now += 1000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(video.currentTime).toBe(29);
    expect(video.paused).toBe(true);
    expect(video.playbackRate).toBe(0.5);
    video.readyState = 3;
    now += 1000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(video.currentTime).toBe(30);
  } finally { player.close(); }
  expect(vi.getTimerCount()).toBe(0);
});

test("periodic correction waits until the viewer holds enough to play on; explicit host seeking does not", async () => {
  vi.useFakeTimers();
  let now = 100;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const video = new Video(); video.readyState = 4; video.ranges = [[0, 11]];
  vi.stubGlobal("document", { createElement: () => video });
  const player = new WatchPlayer("room", false, new HTMLVideoMedia("https://media.test/video.mp4", "file"), vi.fn());
  try {
    player.calibrate(5100, 100, 100);
    player.update({ timeline: "media" as const, position: 10, paused: false, rate: 1, anchorTime: 5100 });
    await player.ready();
    for (let tick = 0; tick < 3; tick++) {
      now += 1000; await vi.advanceTimersByTimeAsync(1000);
      expect(video.currentTime).toBe(10);
    }
    expect(player.mediaState?.buffered).toEqual([[0, 11]]);
    video.ranges = [[0, 18]];
    now += 1000; await vi.advanceTimersByTimeAsync(1000);
    expect(video.currentTime).toBe(14);
    player.update({ timeline: "media" as const, position: 90, paused: true, rate: 0.5, anchorTime: now + 5000 });
    await player.serialize(async () => {});
    expect(video.currentTime).toBe(90);
    expect(video.paused).toBe(true);
    expect(video.playbackRate).toBe(0.5);
  } finally { player.close(); }
});

test("a sharer who seeks again while their video waits moves the room at once", async () => {
  vi.useFakeTimers();
  vi.spyOn(performance, "now").mockReturnValue(100);
  const video = new Video(); video.readyState = 2; video.currentTime = 20; video.paused = false;
  vi.stubGlobal("document", { createElement: () => video });
  const player = new WatchPlayer("room", true, new HTMLVideoMedia("https://media.test/video.mp4", "file"), vi.fn());
  const send = vi.fn(async (_playback: unknown) => {});
  try {
    player.calibrate(5000, 100, 100);
    player.activate(send);
    video.dispatchEvent(new Event("waiting"));
    await player.serialize(async () => {});
    // A video that already waits says nothing about its next seek until data arrives.
    await player.serialize(() => player.editPlayback({ position: 60 }));
    await player.serialize(async () => {});
    expect(send.mock.calls.map(([playback]) => playback)).toMatchObject([{ position: 20, paused: true, buffering: true }, { position: 60, paused: true, buffering: true }]);
  } finally { player.close(); }
});

test.each([
  ["a single long segment", 1, 11, 21],
  ["seven seconds gained after resuming", 10, 11, 28],
  ["a position reset with no new data", 10, 0, 20],
] as const)("a distant target waits for fresh reserve: %s", async (_, resume, position, end) => {
  vi.useFakeTimers();
  const state: WatchMediaState = { position: 10, duration: 600, rate: 1, paused: false, readyState: 3,
    ended: false, buffered: [[0, 11]] };
  const patch = vi.fn(async (value: WatchMediaPatch) => { Object.assign(state, value); });
  const player = new WatchPlayer("room", false, {
    read: async () => ({ ...state }), patch, ready: vi.fn(), listen: () => () => {}, close() {},
  }, vi.fn());
  try {
    await player.ready();
    const now = performance.now();
    player.calibrate(now, now, now);
    player.update({ timeline: "media", position: 10, rate: 1, paused: false, anchorTime: now });
    await vi.advanceTimersByTimeAsync(1000);
    state.readyState = 2;
    await vi.advanceTimersByTimeAsync(30000);
    state.readyState = 3;
    state.buffered = [[0, 10 + resume]];
    await vi.advanceTimersByTimeAsync(1000);
    state.position = position;
    state.buffered = [[0, end]];
    await vi.advanceTimersByTimeAsync(1000);
    expect(patch).not.toHaveBeenCalled();
    expect(player.resyncAvailable).toBe(true);
  } finally { player.close(); }
});

test("after a wait a viewer is moved once the line has gained on the video, whatever arrived while they stood still", async () => {
  vi.useFakeTimers();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const video = Object.assign(new Video(), { readyState: 4, paused: false });
  vi.stubGlobal("document", { createElement: () => video });
  const media = new HTMLVideoMedia("https://media.test/video.mp4", "file");
  const patch = vi.spyOn(media, "patch");
  const viewer = new WatchPlayer("room", false, media, vi.fn());
  const seeks = () => patch.mock.calls.flatMap(([value]) => value.position === undefined ? [] : [value.position]);
  const pass = async (seconds: number, end: (position: number) => number) => {
    for (let second = 0; second < seconds; second++) {
      now += 1000;
      if (video.readyState > 2) video.currentTime += 1;
      video.ranges = [[0, end(video.currentTime)]];
      await vi.advanceTimersByTimeAsync(1000);
    }
  };
  const turn = (event: "waiting" | "playing") => { video.readyState = event === "waiting" ? 2 : 4; video.dispatchEvent(new Event(event)); };
  try {
    viewer.calibrate(0, 0, 0);
    viewer.update({ timeline: "media", position: 0, paused: false, rate: 1, anchorTime: 0 });
    await viewer.ready();
    await pass(3, position => position);
    // Ten seconds of video take ten seconds to load, again and again: each segment fills the reserve and gains nothing.
    turn("waiting");
    await pass(10, position => position);
    turn("playing");
    await pass(30, position => 3 + Math.ceil((position - 3 + 0.1) / 10) * 10);
    expect(seeks()).toEqual([]);
    expect(viewer.resyncAvailable).toBe(true);
    // The line gets faster, and the reserve grows past what the wait left.
    await pass(1, position => position + 19);
    expect(seeks()).toEqual([44]);

    // A player that stands still with its buffer full does not wait for the line.
    await pass(1, position => position + 10);
    turn("waiting");
    await pass(5, position => position + 10);
    turn("playing");
    await pass(2, position => position + 10);
    expect(seeks()).toHaveLength(2);
    expect(video.currentTime).toBe(now / 1000);

    // A buffer that is full by the time the player goes on can gain nothing more, and holds the room's position.
    turn("waiting");
    await pass(6, position => position);
    video.ranges = [[0, video.currentTime + 30]];
    turn("playing");
    await pass(2, position => position + 30);
    expect(seeks()).toHaveLength(3);
    expect(video.currentTime).toBe(now / 1000);
  } finally { viewer.close(); }
});

test("pausing a continuous room clock does not restart an unbuffered viewer's reads", async () => {
  vi.useFakeTimers();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const state: WatchMediaState = { position: 5, paused: false, rate: 1, duration: 90, readyState: 4,
    ended: false, buffered: [[0, 5.25]] };
  const patch = vi.fn(async (value: object) => { Object.assign(state, value); });
  const viewer = new WatchPlayer("room", false, { read: async () => ({ ...state }), patch, ready: async () => {},
    listen: () => () => {}, close() {} }, vi.fn());
  const anchor = async (position: number, paused: boolean) => {
    viewer.update({ timeline: "media", position, paused, rate: 1, anchorTime: now });
    await viewer.serialize(async () => {});
  };
  try {
    viewer.calibrate(0, 0, 0);
    await anchor(5, false);
    await viewer.ready();
    state.readyState = 2;
    now = 22_000;
    for (const position of [27, 34, 41]) {
      // The sharer waits and then resumes, with a little sample jitter.
      await anchor(position - 0.01, true);
      expect(state.paused).toBe(true);
      now += 1000;
      await anchor(position, false);
      expect(state.paused).toBe(false);
      now += 7000;
    }
    expect(patch.mock.calls.map(([value]) => value)).toEqual([
      { paused: true }, { paused: false }, { paused: true }, { paused: false }, { paused: true }, { paused: false },
    ]);
    await anchor(70, true);
    expect(patch).toHaveBeenLastCalledWith({ position: 70, paused: true });
    await anchor(70.05, true);
    expect(patch).toHaveBeenLastCalledWith({ position: 70.05 });
  } finally { viewer.close(); }
});

test("an ended viewer plays a shared rewind immediately and stays paused on a paused seek", async () => {
  vi.useFakeTimers();
  vi.spyOn(performance, "now").mockReturnValue(1000);
  const video = Object.assign(new Video(), { currentTime: 120, readyState: 4, ended: true });
  vi.stubGlobal("document", { createElement: () => video });
  const viewer = new WatchPlayer("room", false, new HTMLVideoMedia("https://media.test/video.mp4", "file"), vi.fn());
  const anchor = async (position: number, paused: boolean) => {
    viewer.update({ timeline: "media", position, paused, rate: 1, anchorTime: 1000 });
    await viewer.serialize(async () => {});
  };
  try {
    viewer.calibrate(1000, 1000, 1000);
    await anchor(120, true);
    await viewer.ready();
    await anchor(120, false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(video.play).not.toHaveBeenCalled();
    await anchor(120, true);
    await anchor(0, false);
    expect(video.currentTime).toBe(0);
    expect(video.play).toHaveBeenCalledOnce();

    Object.assign(video, { currentTime: 120, paused: true, ended: true });
    await anchor(120, true);
    await anchor(35, true);
    expect(video.currentTime).toBe(35);
    await anchor(0, true);
    expect(video.currentTime).toBe(0);
    expect(video.play).toHaveBeenCalledOnce();
    video.ended = false;
    await anchor(0, false);
    expect(video.play).toHaveBeenCalledTimes(2);
  } finally { viewer.close(); }
});

test("a sustained shared pause offers sync outside the buffer and reaching the end still shows the last frame", async () => {
  vi.useFakeTimers();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const video = Object.assign(new Video(), { readyState: 4, paused: false, duration: 90 });
  video.ranges = [[0, 5]];
  vi.stubGlobal("document", { createElement: () => video });
  const viewer = new WatchPlayer("room", false, new HTMLVideoMedia("https://media.test/video.mp4", "file"), vi.fn());
  const anchor = async (position: number, paused: boolean) => {
    viewer.update({ timeline: "media", position, paused, rate: 1, anchorTime: now });
    await viewer.serialize(async () => {});
  };
  try {
    viewer.calibrate(0, 0, 0);
    await anchor(0, false);
    await viewer.ready();
    now = 22_000;
    await anchor(22, true);
    expect(video.currentTime).toBe(0);
    expect(video.paused).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(viewer.resyncAvailable).toBe(true);
    await viewer.resume();
    expect(video.currentTime).toBe(22);
    expect(video.paused).toBe(true);
    expect(viewer.resyncAvailable).toBe(false);
    video.ranges = [[0, 90]];
    await anchor(22, false);
    expect(video.paused).toBe(false);
    now += 68_000;
    video.currentTime = 68;
    await anchor(90, true);
    expect(video.currentTime).toBe(90);
    expect(video.paused).toBe(true);
  } finally { viewer.close(); }
});

test.each([
  { owner: true, seeking: false, end: "playing" },
  { owner: false, seeking: false, end: "playing" },
  { owner: true, seeking: true, end: "pause" },
])("wait diagnostics use the current buffer without another read (owner $owner, $end)", async ({ owner, seeking, end }) => {
  vi.useFakeTimers();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const activityId = crypto.randomUUID();
  const video = Object.assign(new Video(), { readyState: 4, paused: false, seeking: false, ranges: [[0, 1]] as [number, number][] });
  vi.stubGlobal("document", { createElement: () => video });
  const media = new HTMLVideoMedia("https://media.test/video.mp4", "file");
  const player = new WatchPlayer("room", owner, media, vi.fn(), undefined, { activityId, sourceKind: "website", route: owner ? "direct" : "peer" });
  try {
    player.calibrate(0, 0, 0);
    if (!owner) player.update({ timeline: "media", position: 0, paused: false, rate: 1, anchorTime: 0 });
    await player.ready();
    player.presentFrame();
    const read = vi.spyOn(media, "read");
    now = 1000;
    video.currentTime = seeking ? 0.75 : 1;
    video.seeking = seeking;
    video.readyState = 2;
    video.dispatchEvent(new Event("waiting"));
    now += 250;
    if (end === "playing") video.ranges = [[0, 3]];
    video.paused = end === "pause";
    video.readyState = 4;
    video.dispatchEvent(new Event(end));
    expect(read).not.toHaveBeenCalled();
    const events = JSON.parse(await exportBrowserDebug()).events.filter((e: { event: string; details: { activityId?: string } }) =>
      e.details.activityId === activityId && e.event.startsWith("buffer-"));
    expect(events).toMatchObject([
      { event: "buffer-wait", details: { player: { ownerWaiting: owner, bufferedAhead: seeking ? 0.25 : 0,
        seeking, observed: { position: 0, ageMs: 1000 } } } },
      { event: "buffer-wait-ended", details: { event: end, durationMs: 250,
        player: { ownerWaiting: false, bufferedAhead: seeking ? 0.25 : 2, targetBuffered: owner ? null : true } } },
    ]);
  } finally { player.close(); }
});

test("live diagnostics measure local headroom and check the target in program time", async () => {
  vi.useFakeTimers();
  const epoch = 1794744000;
  const video = Object.assign(new Video(), { currentTime: 1.5, readyState: 4 });
  video.ranges = [[0, 2]];
  const media: WatchMedia = {
    presentation: { kind: "video", element: video as unknown as HTMLVideoElement },
    read: async () => ({ position: epoch + 1, paused: true, rate: 1, duration: null, readyState: 4, ended: false,
      buffered: [[epoch, epoch + 2]], live: { active: true, seekable: [[epoch, epoch + 4]], syncPosition: epoch + 1 } }),
    patch: vi.fn(), ready: async () => {}, listen: () => () => {}, close() {},
  };
  const player = new WatchPlayer("room", false, media, vi.fn());
  try {
    player.calibrate(0, 0, 0);
    player.update({ timeline: "program", position: epoch + 1, paused: true, rate: 1, anchorTime: 0 });
    await player.ready();
    expect(player.diagnosticState).toMatchObject({ bufferedAhead: 0.5, targetBuffered: true });
  } finally { player.close(); }
});

test.each(["stall", "seek", "hidden", "recovered", "paused", "ended"] as const)(
  "readmission samples the actual owner wait before a queued playing event (%s)", async scenario => {
    vi.useFakeTimers();
    const now = vi.spyOn(performance, "now").mockReturnValue(100);
    const video = Object.assign(new Video(), { currentTime: 9, paused: false, readyState: 4, seeking: false });
    const doc = Object.assign(new EventTarget(), { hidden: false, createElement: () => video });
    vi.stubGlobal("document", doc);
    const player = new WatchPlayer("room", true, new HTMLVideoMedia("https://media.test/clip.mp4", "file"), vi.fn());
    const event = async (type: string) => {
      video.dispatchEvent(new Event(type));
      await player.serialize(async () => {});
    };
    try {
      player.calibrate(5000, 100, 100);
      await player.ready();
      const old = vi.fn(async (_value: WatchPlayback) => {});
      player.activate(old);
      Object.assign(video, { readyState: 2, seeking: scenario === "seek", ranges: [[0, 9]] });
      await event("waiting");
      expect(old.mock.lastCall?.[0]).toMatchObject({ paused: true, buffering: true });
      if (scenario === "hidden") {
        doc.hidden = true;
        doc.dispatchEvent(new Event("visibilitychange"));
      }
      video.readyState = scenario === "seek" ? 4 : 3;
      if (scenario === "seek") {
        video.seeking = false;
        await event("seeked");
      }
      if (scenario === "recovered") await event("playing");
      if (scenario === "paused") video.paused = true;
      if (scenario === "ended") video.ended = true;
      const before = await player.sample();
      player.retainForReadmission(crypto.randomUUID(), new AbortController().signal);
      now.mockReturnValue(600);
      const retained = await player.sample();
      expect(retained).toStrictEqual({ ...before, anchorTime: 5500 });
      if (scenario === "recovered" || scenario === "paused" || scenario === "ended") {
        expect(retained.paused).toBe(scenario !== "recovered");
        expect(retained).not.toHaveProperty("buffering");
        return;
      }
      expect(watchPosition(retained, 6500)).toBe(9);
      const current = vi.fn(async (_value: WatchPlayback) => {});
      player.activate(current);
      await player.publish();
      expect(current.mock.lastCall?.[0]).toEqual(retained);
      now.mockReturnValue(1600);
      await event("playing");
      expect(current.mock.lastCall?.[0]).toStrictEqual({ timeline: "media", position: 9, rate: 1, paused: false, anchorTime: 6500 });
      expect(old).toHaveBeenCalledOnce();
    } finally { player.close(); }
  });

test.each(["activate", "replace"] as const)("a playback edit during readmission follows its activity on %s", async outcome => {
  const video = Object.assign(new Video(), { currentTime: 9, paused: true, readyState: 4 });
  vi.stubGlobal("document", { createElement: () => video });
  const media = new HTMLVideoMedia("https://media.test/edits.mp4", "file");
  const player = new WatchPlayer("room", true, media, vi.fn());
  try {
    player.calibrate(5000, performance.now());
    await player.ready();
    player.retainForReadmission(crypto.randomUUID(), new AbortController().signal);
    const read = media.read.bind(media);
    vi.spyOn(media, "read").mockImplementationOnce(async () => {
      const current = await read();
      if (outcome === "activate") player.activate(async () => {});
      else player.retainForReadmission(crypto.randomUUID(), new AbortController().signal);
      return current;
    });
    const edit = player.editPlayback({ position: 19 });
    if (outcome === "activate") await edit;
    else await expect(edit).rejects.toMatchObject({ name: "AbortError" });
    expect(video.currentTime).toBe(outcome === "activate" ? 19 : 9);
  } finally { player.close(); }
});

test.each(["source-unavailable", "error"] as const)("%s ends the wait before a player is retained", async event => {
  const activityId = crypto.randomUUID(), next = crypto.randomUUID();
  const video = Object.assign(new Video(), { currentTime: 9, paused: false, readyState: 4 });
  vi.stubGlobal("document", { createElement: () => video });
  const player = new WatchPlayer("room", true, new HTMLVideoMedia("https://media.test/video.mp4", "file"),
    vi.fn(), undefined, { activityId, sourceKind: "media", route: "direct" });
  try {
    player.calibrate(5000, performance.now());
    await player.ready();
    player.activate(async () => {});
    video.dispatchEvent(new Event("waiting"));
    if (event === "source-unavailable") player.sourceUnavailable();
    else video.dispatchEvent(new Event("error"));
    await player.serialize(async () => {});
    expect(player.diagnosticState.ownerWaiting).toBe(false);
    player.retainForReadmission(next, new AbortController().signal);
    const rows = JSON.parse(await exportBrowserDebug()).events.filter((e: { details: { activityId?: string } }) =>
      e.details.activityId === activityId || e.details.activityId === next) as { event: string; details: Record<string, unknown> }[];
    expect(rows.filter(e => e.event.startsWith("buffer-"))).toMatchObject([
      { event: "buffer-wait", details: { activityId } },
      { event: "buffer-wait-ended", details: { activityId, event, player: { ownerWaiting: false } } },
    ]);
    if (event === "source-unavailable") expect(rows.find(e => e.event === "clock-acknowledged")?.details)
      .toMatchObject({ ownerWaiting: false, playback: { position: 9, paused: true } });
  } finally { player.close(); }
});

test.each(["reply", "failure", "sample"] as const)("a retained watch isolates the previous activity's pending %s and queued refresh", async late => {
  vi.useFakeTimers();
  let now = 100;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const old = crypto.randomUUID(), next = crypto.randomUUID();
  const video = Object.assign(new Video(), { currentTime: 9, paused: false, readyState: 4 });
  vi.stubGlobal("document", { createElement: () => video });
  const media = new HTMLVideoMedia("https://media.test/old.mp4", "file");
  const player = new WatchPlayer("room", true, media, vi.fn(), undefined, { activityId: old, sourceKind: "media", route: "direct" });
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  try {
    player.calibrate(5000, now, now);
    await player.ready();
    const send = vi.fn(async () => { await pending; if (late === "failure") throw new Error("offline"); });
    send.mockRejectedValueOnce(new Error("first update failed"));
    player.activate(send);
    await expect(player.publish()).rejects.toThrow("first update failed");
    expect(player.error).toBe("watch_update_failed");
    send.mockClear();
    const read = vi.spyOn(media, "read");
    if (late === "sample") read.mockImplementationOnce(async () => { await pending; throw new Error("old_media_failed"); });
    video.dispatchEvent(new Event("waiting"));
    await vi.waitFor(() => expect(late === "sample" ? read : send).toHaveBeenCalledOnce());
    const queued = player.publish();
    now = 150;
    player.retainForReadmission(next, new AbortController().signal);
    const current = vi.fn(async () => {});
    player.activate(current);
    finish();
    await queued;
    expect(current).not.toHaveBeenCalled();
    expect(player.error).toBeNull();
    now = 175;
    video.dispatchEvent(new Event("playing"));
    await player.serialize(async () => {});
    expect(current).toHaveBeenCalledOnce();
    const rows = JSON.parse(await exportBrowserDebug()).events.filter((e: { details: { activityId?: string } }) =>
      e.details.activityId === next) as { event: string; details: Record<string, unknown> }[];
    expect(rows.filter(e => e.event === "clock-acknowledged")).toHaveLength(1);
    expect(rows.some(e => e.event === "update-recovered")).toBe(false);
    expect(rows.find(e => e.event === "player-retained")?.details).toMatchObject({ previousActivityId: old, playerId: player.presentationKey });
    expect(rows.filter(e => e.event.startsWith("buffer-"))).toMatchObject([
      { event: "buffer-wait", details: { continued: true } },
      { event: "buffer-wait-ended", details: { durationMs: 25 } },
    ]);
  } finally { finish(); player.close(); }
});

test("a shared wait can be traced from the room reply to the viewer's requested adjustment", async () => {
  vi.useFakeTimers();
  let now = 100;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const activityId = crypto.randomUUID();
  const hostVideo = Object.assign(new Video(), { readyState: 4, paused: false, currentTime: 10 });
  const viewerVideo = Object.assign(new Video(), { readyState: 4, paused: false, currentTime: 10 });
  vi.stubGlobal("document", { createElement: vi.fn().mockReturnValueOnce(hostVideo).mockReturnValueOnce(viewerVideo) });
  const make = (owner: boolean) => new WatchPlayer("room", owner, new HTMLVideoMedia("https://media.test/private-clock.mp4", "file"),
    vi.fn(), undefined, { activityId, sourceKind: "website", route: owner ? "direct" : "peer" });
  const host = make(true), viewer = make(false);
  let acknowledge!: () => void;
  const pending = new Promise<void>(resolve => { acknowledge = resolve; });
  const send = vi.fn(async (playback: Parameters<WatchPlayer["update"]>[0]) => {
    viewer.update(playback);
    await pending;
  });
  const events = async (includeNetworkAddresses = false) => {
    const report = await exportBrowserDebug({ includeNetworkAddresses });
    expect(report).not.toContain("private-clock.mp4");
    return JSON.parse(report).events.filter((e: { details: { activityId?: string } }) => e.details.activityId === activityId) as { event: string; details: Record<string, unknown> }[];
  };
  try {
    for (const player of [host, viewer]) player.calibrate(5000, 90, 110);
    viewer.update({ timeline: "media", position: 10, paused: false, rate: 1, anchorTime: 5000 });
    await Promise.all([host.ready(), viewer.ready()]);
    host.activate(send);
    now = 1100;
    hostVideo.currentTime = viewerVideo.currentTime = 11;
    hostVideo.dispatchEvent(new Event("waiting"));
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    await viewer.serialize(async () => {});
    expect(viewerVideo.paused).toBe(true);
    expect((await events()).some(e => e.event === "clock-acknowledged")).toBe(false);
    now += 80;
    hostVideo.dispatchEvent(new Event("playing"));
    acknowledge();
    await host.serialize(async () => {});
    await viewer.serialize(async () => {});
    expect(viewerVideo.paused).toBe(false);
    const pause = send.mock.calls[0][0];
    expect(pause).toMatchObject({ paused: true, anchorTime: 6000 });
    const seek = { ...pause, paused: false, position: 32, anchorTime: 6100 };
    now = 1200;
    viewer.update(seek);
    viewer.update({ ...seek });
    await viewer.serialize(async () => {});
    expect(viewerVideo.currentTime).toBe(32);
    for (const detailed of [false, true]) {
      const rows = await events(detailed);
      expect(rows.filter(e => e.event === "clock-acknowledged").map(e => e.details)).toMatchObject([
        { playerId: host.presentationKey, playback: pause, ownerWaiting: true, estimatedServerTime: 6080, clockRoundTripMs: 20 },
        { playerId: host.presentationKey, playback: send.mock.calls[1][0], ownerWaiting: false },
      ]);
      expect(rows.filter(e => e.event === "room-clock-changed" && e.details.anchorTime === 6100)).toHaveLength(1);
      const applied = rows.filter(e => e.event === "alignment-requested").map(e => e.details);
      expect(applied).toMatchObject([
        { playerId: viewer.presentationKey, playback: pause, patch: { paused: true } },
        { patch: { paused: false } },
        { playback: seek, patch: { position: 32 }, targetBuffered: true, explicit: false },
      ]);
      expect(applied[0].patch).not.toHaveProperty("position");
    }
  } finally { acknowledge(); host.close(); viewer.close(); }
});

test("a buffering viewer leaves the room clock alone and distinguishes a later shared pause", async () => {
  vi.useFakeTimers();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const activityId = crypto.randomUUID();
  const video = Object.assign(new Video(), { videoWidth: 640, readyState: 4, paused: false });
  vi.stubGlobal("document", { createElement: () => video });
  const media = new HTMLVideoMedia("https://media.test/private.mp4", "file");
  const viewer = new WatchPlayer("room", false, media, vi.fn(), undefined, { activityId, sourceKind: "website", route: "peer" });
  const send = vi.fn();
  try {
    viewer.calibrate(0, 0, 0);
    const playback = { timeline: "media" as const, position: 0, paused: false, rate: 1, anchorTime: 0 };
    viewer.update(playback);
    await viewer.ready();
    viewer.presentFrame();
    viewer.activate(send);
    video.readyState = 2;
    video.dispatchEvent(new Event("waiting"));
    video.dispatchEvent(new Event("waiting"));
    now = 3000;
    video.readyState = 4;
    video.dispatchEvent(new Event("playing"));
    viewer.update({ ...playback });
    viewer.update({ ...playback, paused: true });
    await viewer.serialize(async () => {});
    expect(send).not.toHaveBeenCalled();
    const report = await exportBrowserDebug();
    const events = JSON.parse(report).events.filter((e: { details: { activityId?: string } }) => e.details.activityId === activityId);
    expect(events.filter((e: { event: string }) => e.event.startsWith("buffer-"))).toMatchObject([
      { event: "buffer-wait", details: { player: { owner: false, bufferedAhead: 120, targetBuffered: true } } },
      { event: "buffer-wait-ended", details: { event: "playing", durationMs: 3000 } },
    ]);
    expect(events.filter((e: { event: string }) => e.event === "room-clock-changed")).toMatchObject([
      { details: { paused: false } }, { details: { paused: true } },
    ]);
    expect(report).not.toContain("private.mp4");
  } finally { viewer.close(); }
});

test("a viewer whose buffer falls behind the host can catch up once by choice", async () => {
  vi.useFakeTimers();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const video = Object.assign(new Video(), { videoWidth: 640, readyState: 4, paused: false });
  video.ranges = [[0, 5]];
  vi.stubGlobal("document", { createElement: () => video });
  const media = new HTMLVideoMedia("https://media.test/video.mp4", "file");
  const patch = vi.spyOn(media, "patch");
  const viewer = new WatchPlayer("room", false, media, vi.fn());
  const playback = { timeline: "media" as const, position: 0, paused: false, rate: 1, anchorTime: 0 };
  const seeks = () => patch.mock.calls.flatMap(([value]) => value.position === undefined ? [] : [value.position]);
  try {
    viewer.calibrate(0, 0, 0);
    viewer.update(playback);
    await viewer.ready();
    viewer.presentFrame();
    video.readyState = 2;
    video.dispatchEvent(new Event("waiting"));
    now = 22_000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(viewer.resyncAvailable).toBe(false);

    video.readyState = 4;
    video.dispatchEvent(new Event("playing"));
    for (const position of [1, 2, 3]) {
      // Audience changes deliver a fresh activity with the same playback anchor.
      viewer.update({ ...playback });
      now += 1000;
      video.currentTime = position;
      video.ranges = [[position, position + 5]];
      await vi.advanceTimersByTimeAsync(1000);
      expect(viewer.resyncAvailable).toBe(true);
    }
    expect(seeks()).toEqual([]);
    await viewer.resume();
    expect(video.currentTime).toBe(25);
    expect(viewer.resyncAvailable).toBe(false);
    video.readyState = 1;
    video.dispatchEvent(new Event("waiting"));
    viewer.update({ ...playback });
    await vi.advanceTimersByTimeAsync(1000);
    expect(seeks()).toEqual([25]);
    video.readyState = 4;
    video.dispatchEvent(new Event("playing"));
    viewer.update({ ...playback });
    video.ranges = [[25, 30]];
    video.currentTime = 26;
    now += 1000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(seeks()).toEqual([25]);
    expect(viewer.resyncAvailable).toBe(false);
  } finally { viewer.close(); }
});

test.each([true, false])("after a wait, rejoin respects known buffer ranges (%s)", async knownRanges => {
  vi.useFakeTimers();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  let emit!: (event: WatchMediaEvent) => void;
  const state: WatchMediaState = {
    position: 0, paused: false, rate: 1, duration: 120, readyState: 4, ended: false,
    buffered: knownRanges ? [[0, 4]] : null,
  };
  const patch = vi.fn(async (value: object) => { Object.assign(state, value); });
  const media = new AppPageMedia({
    read: async () => ({ ...state }), patch: value => patch(value), focus: async () => {}, close() {},
    listen: listener => { emit = listener; return () => {}; },
  });
  const viewer = new WatchPlayer("room", false, media, vi.fn());
  try {
    viewer.calibrate(0, 0, 0);
    viewer.update({ timeline: "media", position: 0, paused: false, rate: 1, anchorTime: 0 });
    await viewer.ready();
    viewer.update({ timeline: "media", position: 20, paused: false, rate: 1, anchorTime: 0 });
    await viewer.serialize(async () => {});
    expect(patch).toHaveBeenCalledExactlyOnceWith({ position: 20 });

    now = 2700;
    state.readyState = 2;
    emit("playing");
    emit("waiting");
    state.readyState = 4;
    if (knownRanges) state.buffered = [[20, 22]];
    emit("playing");
    await viewer.serialize(async () => {});

    if (!knownRanges) {
      expect(patch).toHaveBeenLastCalledWith({ position: 22.7 });
      return;
    }
    expect(patch).toHaveBeenCalledTimes(1);
    expect(state.position).toBe(20);
    now = 3000;
    state.position = 20.3;
    state.buffered = [[20, 29]];
    await vi.advanceTimersByTimeAsync(1000);
    expect(patch).toHaveBeenLastCalledWith({ position: 23 });
    expect(patch).toHaveBeenCalledTimes(2);
  } finally { viewer.close(); }
});

test("media parse errors survive readiness and late error events, while retirement ignores late failures", async () => {
  vi.useFakeTimers();
  const video = new Video();
  vi.stubGlobal("document", { createElement: () => video });
  vi.spyOn(WatchDashMedia.prototype, "open").mockRejectedValue(new Error("watch_mp4_parse_failed"));
  const media = new HTMLVideoMedia("https://media.test/video.mpd", "dash");
  const player = new WatchPlayer("room", false, media, vi.fn());
  await expect(player.ready()).rejects.toThrow("watch_mp4_parse_failed");
  expect(player.error).toBe("watch_mp4_parse_failed");
  const changed = vi.fn();
  let emit!: (event: WatchMediaEvent) => void;
  const state = { position: 0, paused: true, rate: 1, duration: 20, readyState: 4, ended: false, buffered: [[0, 20]] as [number, number][] };
  const port = {
    read: vi.fn(async () => state), patch: vi.fn(async () => {}), focus: vi.fn(async () => {}),
    listen: (listener: (event: WatchMediaEvent) => void) => { emit = listener; return () => {}; }, close: vi.fn(),
  };
  const latePlayer = new WatchPlayer("room", false, new AppPageMedia(port), changed);
  await latePlayer.ready();
  emit("error");
  await vi.advanceTimersByTimeAsync(0);
  expect(latePlayer.error).toBe("watch_media_failed");
  port.read.mockRejectedValueOnce(new Error("watch_mp4_parse_failed"));
  emit("error");
  await vi.advanceTimersByTimeAsync(0);
  expect(latePlayer.error).toBe("watch_mp4_parse_failed");
  let rejectRead!: (error: Error) => void;
  port.read.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRead = reject; }));
  emit("error");
  await vi.advanceTimersByTimeAsync(0);
  latePlayer.close();
  changed.mockClear();
  rejectRead(new Error("watch_source_failed"));
  await vi.advanceTimersByTimeAsync(0);
  expect(changed).not.toHaveBeenCalled();
  expect(latePlayer.error).toBe("watch_mp4_parse_failed");
  player.close();
});

test.each([true, false])("one late read of a page's player does not leave the video marked as failed (owner %s)", async owner => {
  vi.useFakeTimers();
  const state = { position: 2, paused: false, rate: 1, duration: 20, readyState: 4, ended: false, buffered: null };
  const read = vi.fn(async () => ({ ...state }));
  let emit!: (event: WatchMediaEvent) => void;
  const player = new WatchPlayer("room", owner, { read, patch: vi.fn(async () => {}), ready: vi.fn(async () => {}),
    listen: listener => { emit = listener; return () => {}; }, close: vi.fn() }, vi.fn());
  try {
    player.calibrate(0, 0, 0);
    if (owner) await player.ready();
    else player.update({ timeline: "media", position: 2, paused: false, rate: 1, anchorTime: 0 });
    await vi.advanceTimersByTimeAsync(0);
    const look = async () => {
      if (owner) await player.sample().catch(() => {});
      else {
        await vi.advanceTimersByTimeAsync(1);
        player.update({ timeline: "media", position: 2, paused: false, rate: 1, anchorTime: performance.now() });
        await player.serialize(async () => {});
      }
    };
    read.mockRejectedValueOnce(new Error("page_player_timeout"));
    await look();
    expect(player.error).not.toBeNull();
    await look();
    expect(player.error).toBeNull();
    // What the player itself reports outlasts its reads, the late ones and the answered ones.
    emit("error");
    await vi.advanceTimersByTimeAsync(0);
    const reported = player.error;
    expect(reported).not.toBeNull();
    read.mockRejectedValueOnce(new Error("page_player_timeout"));
    await look();
    await look();
    expect(player.error).toBe(reported);
  } finally { player.close(); }
});

test("a supported viewer rate restores alignment while a player failure survives the next anchor", async () => {
  vi.useFakeTimers();
  const state = { position: 2, paused: false, rate: 1, duration: 20, readyState: 4, ended: false, buffered: [] };
  const read = vi.fn(async () => ({ ...state })), patch = vi.fn(async value => { Object.assign(state, value); });
  let emit!: (event: WatchMediaEvent) => void;
  const player = new WatchPlayer("room", false, { read, patch, playbackRates: () => [1],
    ready: vi.fn(), listen: listener => { emit = listener; return () => {}; }, close: vi.fn() }, vi.fn());
  const anchor = async (rate: number, position = 0) => {
    player.update({ timeline: "media", position, paused: true, rate, anchorTime: 0 });
    await player.serialize(async () => {});
  };
  try {
    player.calibrate(0, 0, 0);
    await anchor(1.5, 20);
    expect(player.error).toBe("watch_media_unsupported");
    expect(patch).toHaveBeenCalledExactlyOnceWith({ position: 20, paused: true });
    await anchor(1, 4);
    expect(player.error).toBeNull();
    expect(patch).toHaveBeenCalledWith({ position: 4 });
    await anchor(1.5);
    read.mockRejectedValueOnce(new Error("watch_media_unsupported"));
    emit("error");
    await vi.advanceTimersByTimeAsync(0);
    await anchor(1);
    expect(player.error).toBe("watch_media_unsupported");
  } finally { player.close(); }
});

test.each([new DOMException("Unsupported playback rate", "NotSupportedError"), new Error("invalid_watch_playback")])(
  "a viewer recovers from its adapter rejecting a rate without changing the shared clock", async rejection => {
    vi.useFakeTimers();
    const state = { position: 0, paused: true, rate: 1, duration: 30, readyState: 4, ended: false, buffered: [] };
    const patch = vi.fn(async (value: Partial<typeof state>) => {
      if (value.rate === 18) throw rejection;
      Object.assign(state, value);
    });
    const viewer = new WatchPlayer("room", false, { read: async () => ({ ...state }), patch,
      ready: vi.fn(), listen: () => () => {}, close: vi.fn() }, vi.fn());
    const anchor = async (rate: number) => {
      viewer.update({ timeline: "media", position: 0, paused: true, rate, anchorTime: 0 });
      await viewer.serialize(async () => {});
    };
    try {
      viewer.calibrate(0, 0, 0);
      await anchor(18);
      expect(viewer.error).toBe("watch_media_unsupported");
      await vi.advanceTimersByTimeAsync(2000);
      expect(patch).toHaveBeenCalledTimes(1);
      await anchor(17);
      expect(state.rate).toBe(17);
      expect(viewer.error).toBeNull();
    } finally { viewer.close(); }
  });

test("a paused aligned viewer observes three idle ticks without writes or UI notifications", async () => {
  vi.useFakeTimers();
  const state = { position: 12, rate: 1, paused: true, duration: 60, ended: false, readyState: 4, buffered: [] };
  const patch = vi.fn(), changed = vi.fn(), read = vi.fn(async () => state);
  const player = new WatchPlayer("room", false, { read, patch, ready: vi.fn(), listen: () => () => {}, close: vi.fn() }, changed);
  try {
    player.calibrate(0, 0, 0);
    player.update({ timeline: "media", position: 12, rate: 1, paused: true, anchorTime: 0 });
    await vi.advanceTimersByTimeAsync(0);
    player.update({ timeline: "media", position: 12.1, rate: 1, paused: true, anchorTime: 1 });
    await player.serialize(async () => {});
    expect(patch).toHaveBeenCalledExactlyOnceWith({ position: 12.1 });
    state.position = 12.1;
    patch.mockClear(); changed.mockClear(); read.mockClear();
    await vi.advanceTimersByTimeAsync(3000);
    expect([read.mock.calls.length, patch.mock.calls.length, changed.mock.calls.length]).toEqual([3, 0, 0]);
  } finally { player.close(); }
});

test("a persistent decoder failure publishes one room change until the player retires", async () => {
  vi.useFakeTimers();
  const video = new Video(), changed = vi.fn();
  vi.stubGlobal("document", { createElement: () => video });
  const player = new WatchPlayer("room", false, new HTMLVideoMedia("https://media.test/file.mp4", "file"), changed);
  try {
    video.readyState = 4;
    player.calibrate(1000, 0, 0);
    player.update({ timeline: "media", position: 0, paused: true, rate: 1, anchorTime: 1000 });
    await player.ready();
    changed.mockClear();
    Object.assign(video, { error: { code: 3 } });
    video.dispatchEvent(new Event("error"));
    await vi.advanceTimersByTimeAsync(3000);
    expect(player.error).toBe("watch_media_decode_failed");
    expect(changed).toHaveBeenCalledTimes(1);
  } finally { player.close(); }
  expect(vi.getTimerCount()).toBe(0);
});

test("HTML viewer drops the blocked play when the host pauses and retries once on a new play", async () => {
  vi.useFakeTimers();
  const video = new Video();
  video.readyState = 2; video.denied = true;
  vi.stubGlobal("document", { createElement: () => video });
  const player = new WatchPlayer("room", false, new HTMLVideoMedia("https://media.test/video.mp4", "file"), vi.fn());
  const anchor = { timeline: "media" as const, position: 0, anchorTime: 0, rate: 1, paused: false };
  try {
    player.calibrate(0, 0, 0);
    player.update(anchor);
    await player.ready();
    expect(player.blocked).toBe(true);
    player.update({ ...anchor, paused: true });
    expect(player.blocked).toBe(false);
    video.dispatchEvent(new Event("blocked"));
    expect(player.blocked).toBe(false);
    await player.serialize(async () => {});
    video.play.mockClear();
    player.update(anchor);
    await player.serialize(async () => {});
    await vi.advanceTimersByTimeAsync(2000);
    expect(video.play).toHaveBeenCalledOnce();
    expect(player.blocked).toBe(true);
  } finally { player.close(); }
});

test.each(["pause", "close", "play"])("waits for the selected output before first play with %s pending", async action => {
  let complete: (() => void) | undefined;
  const video = Object.assign(new Video(), {
    setSinkId: () => complete ? Promise.resolve() : new Promise<void>(resolve => { complete = resolve; }),
  });
  vi.stubGlobal("document", { createElement: () => video });
  let release!: () => void;
  const blocker = playbackOutput.attach({ setSinkId: () => new Promise<void>(resolve => { release = resolve; }) } as unknown as HTMLMediaElement);
  const choosing = playbackOutput.choose("headphones");
  await vi.waitFor(() => expect(release).toBeDefined());
  const media = new HTMLVideoMedia("https://media.test/video.mp4", "file");
  try {
    await media.patch({ paused: false });
    expect(video.play).not.toHaveBeenCalled();
    if (action === "pause") await media.patch({ paused: true });
    release();
    await vi.waitFor(() => expect(complete).toBeDefined());
    if (action === "close") media.close();
    complete!();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(video.play).toHaveBeenCalledTimes(action === "play" ? 1 : 0);
  } finally { blocker(); release(); complete?.(); media.close(); await choosing; await playbackOutput.choose(""); }
});

test.each([["paused", 10], ["ended", 10], ["waiting", 10], ["playing", 12]] as const)(
  "source loss freezes %s playback within its duration", async (mode, position) => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    const video = Object.assign(new Video(), { currentTime: 10, duration: 12, readyState: 4, paused: mode === "paused", ended: mode === "ended" });
    vi.stubGlobal("document", { createElement: () => video });
    const player = new WatchPlayer("room", true, new HTMLVideoMedia("https://media.test/video.mp4", "file"), vi.fn());
    try {
      await player.ready();
      if (mode === "waiting") video.dispatchEvent(new Event("waiting"));
      clock.mockReturnValue(5000);
      player.sourceUnavailable();
      expect(player.mediaState).toMatchObject({ position, paused: true });
    } finally { player.close(); }
  });

test.each(['resolve', 'reject', 'volumechange'] as const)('source retirement freezes the owned clock across a pending page read (%s)', async completion => {
  vi.useFakeTimers();
  let now = 0, changed: (event: WatchMediaEvent) => void = () => {};
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const state: WatchMediaState = { position: 10, paused: false, rate: 2, duration: 120, readyState: 4, ended: false, buffered: [[0, 120]] };
  const read = vi.fn(async () => ({ ...state })), close = vi.fn();
  const media: WatchMedia = { read, patch: vi.fn(), ready: async () => {}, close, listen: listener => { changed = listener; return () => {}; } };
  const player = new WatchPlayer('room', true, media, vi.fn()), publish = vi.fn(async (_playback: unknown) => {});
  try {
    player.calibrate(5000, 0, 0); await player.ready(); player.activate(publish);
    await player.publish(); publish.mockClear();
    let resolve!: (state: WatchMediaState) => void, reject!: (error: Error) => void;
    read.mockImplementationOnce(() => new Promise((yes, no) => { resolve = yes; reject = no; }));
    changed(completion === 'volumechange' ? 'volumechange' : 'playing');
    await vi.advanceTimersByTimeAsync(0);
    now = 2000; changed('source-unavailable');
    if (completion !== 'reject') resolve({ ...state, position: 80 });
    else reject(new Error('page_player_closed'));
    await player.serialize(async () => {});
    expect(publish.mock.lastCall?.[0]).toEqual({ timeline: 'media', position: 14, paused: true, rate: 2, anchorTime: 7000 });
    expect(player.mediaState).toMatchObject({ position: 14, paused: true, readyState: 0 });
    expect(player.error).toBe('watch_source_unavailable');
    const reads = read.mock.calls.length;
    now = 8000; await vi.advanceTimersByTimeAsync(6000);
    await player.publish();
    expect(read).toHaveBeenCalledTimes(reads);
    expect(publish.mock.lastCall?.[0]).toMatchObject({ position: 14, paused: true, anchorTime: 13000 });
    expect(close).not.toHaveBeenCalled();
  } finally { player.close(); }
  expect(close).toHaveBeenCalledOnce();
});

test("a read that comes late after a command does not leave the video marked as failed", async () => {
  vi.useFakeTimers();
  const state: WatchMediaState = { position: 10, paused: false, rate: 1, readyState: 4, duration: 120, ended: false, buffered: null };
  const read = vi.fn(async () => ({ ...state }));
  const player = new WatchPlayer("room", false, { seekEvents: false, seekTolerance: 2, read,
    patch: async patch => { Object.assign(state, patch); }, ready: async () => {}, listen: () => () => {}, close() {} }, vi.fn());
  try {
    player.calibrate(0, 0, 0);
    player.update({ timeline: "media", position: 10, paused: false, rate: 1, anchorTime: 0 });
    await player.ready();
    read.mockRejectedValueOnce(new Error("page_player_timeout"));
    await player.patch({ paused: true });
    expect(player.error).not.toBeNull();
    await player.patch({ paused: false });
    expect(player.error).toBeNull();
  } finally { player.close(); }
});

test.each([10, 60])("delayed iframe scrubs converge when the sharer returns to %i", async finalPosition => {
  vi.useFakeTimers();
  const state: WatchMediaState = {
    position: 10, paused: true, rate: 1, readyState: 2, duration: 120, ended: false, buffered: null,
  };
  const issued: number[] = [];
  const media: WatchMedia = {
    seekEvents: false, seekTolerance: 2,
    read: async () => ({ ...state }),
    patch: async ({ position, paused }) => {
      if (position !== undefined) {
        issued.push(position);
        setTimeout(() => { state.position = position; }, issued.length * 1000);
      }
      if (paused !== undefined) state.paused = paused;
    },
    ready: async () => {}, listen: () => () => {}, close() {},
  };
  const player = new WatchPlayer("room", false, media, () => {});
  const host = async (position: number, paused = true) => {
    player.update({ timeline: "media", position, paused, rate: 1, anchorTime: performance.now() });
    await player.serialize(async () => {});
  };
  try {
    player.calibrate(0, 0, 0);
    await host(10); await player.ready();
    await host(60);
    await vi.advanceTimersByTimeAsync(500);
    await host(80);
    await vi.advanceTimersByTimeAsync(400);
    await host(finalPosition);
    expect(issued).toEqual([60, 80, finalPosition]);
    await vi.advanceTimersByTimeAsync(3100);
    expect(player.mediaState?.position).toBe(finalPosition);
    expect(player.blockedReason).toBeNull();
    await host(finalPosition, false);
    expect(state.paused).toBe(false);
  } finally { player.close(); }
});

test("a host seek arriving during a periodic read reaches the viewer outside its buffer", async () => {
  vi.useFakeTimers();
  const state: WatchMediaState = { position: 10, paused: true, rate: 1, readyState: 3, ended: false,
    duration: 120, buffered: [[0, 20]] };
  const read = vi.fn(async () => ({ ...state }));
  const patch = vi.fn(async (value: object) => { Object.assign(state, value); });
  const player = new WatchPlayer("room", false, { read, patch, ready: async () => {}, listen: () => () => {}, close() {} }, vi.fn());
  const host = { timeline: "media" as const, position: 10, paused: true, rate: 1, anchorTime: 0 };
  try {
    player.calibrate(0, 0, 0);
    player.update(host);
    await player.ready();
    let release!: () => void;
    read.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ ...state }); }));
    await vi.advanceTimersByTimeAsync(1000);
    player.update({ ...host, position: 60 });
    release();
    await player.serialize(async () => {});
    expect(patch).toHaveBeenCalledExactlyOnceWith({ position: 60 });
  } finally { player.close(); }
});

test("a new shared rate supersedes the rate still pending in the provider", async () => {
  vi.useFakeTimers();
  const state: WatchMediaState = {
    position: 10, paused: true, rate: 1, readyState: 2, duration: 120, ended: false, buffered: null,
  };
  const rates: number[] = [];
  const media: WatchMedia = {
    read: async () => ({ ...state }), playbackRates: () => [1, 2],
    patch: async ({ rate }) => {
      if (rate === undefined) return;
      rates.push(rate);
      setTimeout(() => { state.rate = rate; }, 200);
    },
    ready: async () => {}, listen: () => () => {}, close() {},
  };
  const player = new WatchPlayer("room", false, media, () => {});
  const host = async (rate: number) => {
    player.update({ timeline: "media", position: 10, paused: true, rate, anchorTime: 0 });
    await player.serialize(async () => {});
  };
  try {
    player.calibrate(0, 0, 0);
    await host(1); await player.ready();
    await host(2); await host(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(rates).toEqual([2, 1]);
    expect(state.rate).toBe(1);
  } finally { player.close(); }
});

test("a slower reply that agrees with the kept clock changes nothing, and one that contradicts it replaces it", async () => {
  vi.useFakeTimers();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const state: WatchMediaState = { position: 0, duration: 60, rate: 1, paused: true, readyState: 4, ended: false, buffered: null };
  const media: WatchMedia = { read: async () => ({ ...state }), patch: vi.fn(), ready: async () => {}, listen: () => () => {}, close: vi.fn() };
  const player = new WatchPlayer("room", true, media, vi.fn());
  const anchor = async () => (await player.sample()).anchorTime - now;
  try {
    await player.ready();
    // Twenty milliseconds there and back: the site's clock is 5,000 ahead, give or take ten.
    player.calibrate(5010, 0, 20);
    expect(await anchor()).toBe(5000);
    // Four seconds there and back, stamped ten milliseconds in: by its midpoint the clock would be 1,990 off.
    player.calibrate(5010, 0, 4000);
    expect(await anchor()).toBe(5000);
    // A reply as quick as the first that disagrees with it: the clocks moved, as after a sleep.
    player.calibrate(9010, 0, 20);
    expect(await anchor()).toBe(9000);
    // A slow reply that cannot be reconciled with the kept one replaces it too.
    player.calibrate(20_000, 0, 4000);
    expect(await anchor()).toBe(18_000);
  } finally { player.close(); }
});

test("every merged listening edit receives the App's rejection", async () => {
  const refusal = new Error("page_candidate_unavailable");
  const request = vi.fn().mockRejectedValue(refusal);
  const page = new AppPage(crypto.randomUUID(), "https://video.test/", request, () => {}, () => {});
  const player = new WatchPlayer("room", true, new AppPageMedia(page, crypto.randomUUID()), vi.fn());
  try {
    const outcomes = await Promise.allSettled([player.setListening({ muted: true }), player.setListening({ volume: 0.5 })]);
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ patch: { muted: true, volume: 0.5 } }), expect.anything());
    expect(outcomes).toEqual(Array(2).fill({ status: "rejected", reason: refusal }));
  } finally { player.close(); }
});

test("original-page listening reads the selected element and never publishes a room edit", async () => {
  const candidateId = crypto.randomUUID();
  const state = { position: 9, paused: true, rate: 1, duration: 60, readyState: 4, ended: false, buffered: [], volume: 0, muted: true };
  const request = vi.fn(async (command: { type: string; candidateId?: unknown; patch?: unknown }) => {
    expect(command.candidateId).toBe(candidateId);
    if (command.type === "page_read_element") return state;
    expect(command.type).toBe("page_patch_candidate");
    Object.assign(state, command.patch);
    return null;
  });
  const page = new AppPage(crypto.randomUUID(), "https://video.test/", request, () => {}, () => {});
  const player = new WatchPlayer("room", true, new AppPageMedia(page, candidateId), vi.fn());
  const publish = vi.fn(async () => {});
  try {
    player.activate(publish);
    await player.ready();
    expect(player.localListening).toEqual({ volume: 0, muted: true });
    expect(request.mock.calls.every(([command]) => command.type === "page_read_element")).toBe(true);
    await player.setListening({ volume: 0.35, muted: false });
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ candidateId, patch: { volume: 0.35, muted: false } }), expect.anything());
    state.volume = 0.6;
    page.receive({ type: "page_sample", pageId: page.id, candidateId, event: "volumechange" });
    await player.serialize(async () => {});
    expect(player.localListening).toEqual({ volume: 0.6, muted: false });
    expect(state).toMatchObject({ position: 9, rate: 1, paused: true });
    expect(publish).not.toHaveBeenCalled();
  } finally { player.close(); }
});

test('half-second running-anchor refreshes, brief waits and an explicit host seek keep their distinct meanings', async () => {
  vi.useFakeTimers(); let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  let emit!: (event: WatchMediaEvent) => void;
  const state: WatchMediaState = { position: 10, paused: false, rate: 1, duration: 180, readyState: 4, ended: false, buffered: [[0, 180]] };
  const writes: { at: number; patch: Partial<Pick<WatchMediaState, "position" | "paused" | "rate">> }[] = [];
  const media: WatchMedia = { read: async () => ({ ...state }), ready: async () => {}, close() {},
    listen: listener => { emit = listener; return () => {}; },
    patch: async patch => { writes.push({ at: now, patch }); Object.assign(state, patch); },
  };
  const player = new WatchPlayer('generated', false, media, () => {});
  const host = (position = 10 + now / 1000, paused = false) => player.update({ timeline: 'media', position, paused, rate: 1, anchorTime: now });
  try {
    player.calibrate(0, 0, 0); host(); await player.ready();
    // Same running clock, refreshed twice per second, while the viewer is 0.6 s behind.
    for (let step = 1; step <= 20; step++) {
      now = step * 500; state.position = 10 + now / 1000 - 0.6; host();
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(writes).toEqual([]);
    // A short read starvation makes the target unavailable. A host foreground refresh is not a seek.
    const stalledAt = state.position;
    state.readyState = 2; state.buffered = [[0, stalledAt + 0.2]]; emit('waiting');
    now += 500; host(); await vi.advanceTimersByTimeAsync(500);
    for (let step = 0; step < 2; step++) { now += 500; await vi.advanceTimersByTimeAsync(500); }
    expect(writes).toEqual([]);
    // Data recovered but still lacks the shared target: play what is locally available.
    state.readyState = 4; emit('playing'); await player.serialize(async () => {});
    expect(writes).toEqual([]);
    // Once the target is in the buffer, the existing owner aligns exactly once.
    state.buffered = [[0, 180]]; now += 1000; await vi.advanceTimersByTimeAsync(1000);
    expect(writes.filter(value => value.patch.position !== undefined)).toEqual([{ at: 12500, patch: { position: 22.5 } }]);
    for (let step = 0; step < 4; step++) { now += 500; state.position = 10 + now / 1000; host(); await vi.advanceTimersByTimeAsync(500); }
    expect(writes).toHaveLength(1);
    // A real owner seek remains immediate even outside the old range.
    state.buffered = [[20, 25]]; host(70, true); await player.serialize(async () => {});
    expect(writes.at(-1)?.patch).toEqual({ position: 70, paused: true });
    const committed = writes.length; await vi.advanceTimersByTimeAsync(3000);
    expect(writes).toHaveLength(committed);
  } finally { player.close(); }
});

test.each(["legacy", "hint then omission"] as const)("a shared pause holds the same position without a second seek (%s)", async mode => {
  vi.useFakeTimers();
  vi.spyOn(performance, "now").mockReturnValue(1000);
  const video = Object.assign(new Video(), { readyState: 4, currentTime: 12, paused: false });
  vi.stubGlobal("document", { createElement: () => video });
  const media = new HTMLVideoMedia("https://media.test/clip.mp4", "file");
  const viewer = new WatchPlayer("room", false, media, vi.fn());
  const paused = { timeline: "media" as const, position: 12, paused: true, rate: 1, anchorTime: 1000 };
  const waiting = { ...paused, buffering: true as const };
  try {
    viewer.calibrate(1000, 1000, 1000);
    viewer.update({ ...paused, paused: false });
    await viewer.ready();
    viewer.presentFrame();
    const patch = vi.spyOn(media, "patch");
    for (const anchor of mode === "legacy" ? [paused] : [waiting, paused]) {
      const parsed = watchPlaybackSchema.parse(anchor);
      expect(parsed).toStrictEqual(anchor);
      expect(watchPosition(parsed, 4000)).toBe(12);
      viewer.update(parsed);
      await viewer.serialize(async () => {});
      expect(video.paused).toBe(true);
      expect(viewer.buffering).toBe(false);
    }
    expect(patch).toHaveBeenCalledExactlyOnceWith({ paused: true });
    viewer.update({ ...paused, paused: false });
    await viewer.serialize(async () => {});
    expect(patch).toHaveBeenLastCalledWith({ paused: false });
    expect(video.currentTime).toBe(12);
  } finally { viewer.close(); }
});

test.each(["single", "another seek", "unbuffered", "forward", "backward"] as const)("a buffered room seek owns its viewer wait (%s)", async next => {
  vi.useFakeTimers();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const video = Object.assign(new Video(), { readyState: 4, currentTime: 11.81, paused: false, seeking: false,
    duration: 60, ranges: [[0, 25]] });
  vi.stubGlobal("document", { createElement: () => video });
  const media = new HTMLVideoMedia("https://media.test/clip.webm", "file");
  const player = new WatchPlayer("room", false, media, vi.fn());
  const patch = vi.spyOn(media, "patch");
  const move = async (position: number, anchorTime: number) => {
    player.update({ timeline: "media", position, paused: false, rate: 1, anchorTime });
    await player.serialize(async () => {});
  };
  try {
    player.calibrate(5.55, 0, 0);
    await move(11.81, 0);
    await player.ready();
    patch.mockClear();
    // Reproduce a rewind within a downloaded range. Only the host moves the clock.
    now = 285;
    video.currentTime = 12.0955;
    if (next === "unbuffered") video.ranges = [[9, 25]];
    await move(6.0287, 259);
    expect(video.currentTime).toBeCloseTo(6.06025);
    now = 336;
    Object.assign(video, { seeking: true, readyState: 1 });
    video.dispatchEvent(new Event("waiting"));
    if (next === "another seek") {
      now = 400;
      await move(18, now);
      expect(patch).toHaveBeenCalledTimes(2);
      expect(video.currentTime).toBeCloseTo(18.00555);
      return;
    }
    const step = next === "forward" ? 0.1 : next === "backward" ? -0.1 : 0;
    if (step) {
      now = 400;
      await move(6.0287 + (now - 259) / 1000 + step, now);
    }
    now = 529;
    Object.assign(video, { seeking: false, readyState: 4, currentTime: 6.0621, ranges: [[0, 25]] });
    video.dispatchEvent(new Event("seeked"));
    // The alignment timer can observe future data before playing reaches the listener.
    now = 559;
    video.currentTime = 6.0933;
    await vi.advanceTimersByTimeAsync(1000);
    now = 592;
    video.dispatchEvent(new Event("playing"));
    await player.serialize(async () => {});
    expect(patch).toHaveBeenCalledTimes(next === "single" ? 1 : 2);
    if (next !== "single") expect(video.currentTime).toBeCloseTo(6.33425 + step, 4);
  } finally { player.close(); }
});

test("a buffered owner seek waits for playback without sending a transient pause", async () => {
  vi.useFakeTimers();
  const video = Object.assign(new Video(), { readyState: 4, currentTime: 4, paused: false, seeking: false });
  vi.stubGlobal("document", { createElement: () => video });
  const player = new WatchPlayer("room", true, new HTMLVideoMedia("https://media.test/clip.mp4", "file"), vi.fn());
  const send = vi.fn(async (_value: Parameters<WatchPlayer["update"]>[0]) => {});
  const event = async (name: string) => {
    video.dispatchEvent(new Event(name));
    await player.serialize(async () => {});
  };
  try {
    player.calibrate(0, 0, 0);
    player.activate(send);
    await player.ready();
    Object.assign(video, { currentTime: 11, seeking: true, readyState: 1, ranges: [[0, 24]] });
    await event("waiting");
    Object.assign(video, { seeking: false, readyState: 4 });
    await event("seeked");
    await event("playing");
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ position: 11, paused: false }));

    // A seek outside the buffer still pauses the room immediately.
    Object.assign(video, { currentTime: 24, seeking: true, readyState: 1 });
    await event("waiting");
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ position: 24, paused: true, buffering: true }));
    Object.assign(video, { seeking: false, readyState: 4, ranges: [[0, 40]] });
    await event("seeked");
    await event("playing");
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ position: 24, paused: false }));
    expect(send.mock.lastCall?.[0]).not.toHaveProperty("buffering");

    // A buffered seek that lands without enough future data cannot keep the room running.
    Object.assign(video, { currentTime: 30, seeking: true, readyState: 1 });
    await event("waiting");
    Object.assign(video, { seeking: false, readyState: 2 });
    await event("seeked");
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ position: 30, paused: true, buffering: true }));
    Object.assign(video, { paused: true, currentTime: 3, readyState: 4 });
    await event("seeked");
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ position: 3, paused: true }));
    expect(send.mock.lastCall?.[0]).not.toHaveProperty("buffering");
    Object.assign(video, { paused: false, currentTime: 119, readyState: 2 });
    await event("playing");
    await event("waiting");
    expect(send.mock.lastCall?.[0]).toMatchObject({ paused: true, buffering: true });
    Object.assign(video, { ended: true, currentTime: 120 });
    await event("ended");
    expect(send.mock.lastCall?.[0]).toMatchObject({ paused: true, position: 120 });
    expect(send.mock.lastCall?.[0]).not.toHaveProperty("buffering");
  } finally { player.close(); }
});

test.each([1, 2])("a viewer who fell behind returns with eight seconds of playing time in hand at %sx", async rate => {
  vi.useFakeTimers();
  const video = Object.assign(new Video(), { readyState: 4, paused: false, currentTime: 40, playbackRate: rate });
  vi.stubGlobal("document", { createElement: () => video });
  const media = new HTMLVideoMedia("http://127.0.0.1/movie.mp4", "file");
  const patch = vi.spyOn(media, "patch");
  const viewer = new WatchPlayer("room", false, media, vi.fn());
  try {
    viewer.calibrate(0, 0, 0);
    viewer.update({ timeline: "media", position: 40, rate, paused: false, anchorTime: 0 });
    await viewer.ready();
    patch.mockClear();
    video.currentTime = 39.862;
    video.readyState = 2;
    video.ranges = [[8, 40 + 4.3 * rate], [40 + 4.5 * rate, 60]];
    await vi.advanceTimersByTimeAsync(3000);
    video.readyState = 4;
    await vi.advanceTimersByTimeAsync(1000);
    expect(patch).not.toHaveBeenCalled();
    expect(viewer.resyncAvailable).toBe(true);
    video.ranges = [[8, 40 + 7.8 * rate]];
    await vi.advanceTimersByTimeAsync(1000);
    expect(patch).not.toHaveBeenCalled();
    video.ranges = [[8, 40 + 8 * rate]];
    await vi.advanceTimersByTimeAsync(1000);
    expect(patch).toHaveBeenCalledExactlyOnceWith({ position: 40 + 6 * rate });
    expect(viewer.resyncAvailable).toBe(false);
  } finally { viewer.close(); }
});

test.each([false, true])("automatic live catch-up crosses only continuous HLS segments (gap: %s)", async gap => {
  vi.useFakeTimers();
  const epoch = 1794744000;
  const fragments = Array.from({ length: 10 }, (_, i) => ({
    start: i, end: i + 1, gap: gap && i === 5, tagList: [],
    rawProgramDateTime: new Date((epoch + i) * 1000).toISOString(), programDateTime: (epoch + i) * 1000,
  }));
  const timeline = new WatchHlsTimeline({ latestLevelDetails: { live: true, fragments }, liveSyncPosition: null } as unknown as Hls);
  const video = Object.assign(new Video(), { readyState: 4, paused: false, currentTime: 0.5, playbackRate: 2 });
  video.ranges = [[0, 10]];
  const patch = vi.fn(async (value: { position?: number }) => {
    if (value.position !== undefined) video.currentTime = timeline.localPosition(value.position);
  });
  const viewer = new WatchPlayer("room", false, {
    read: async () => ({ ...timeline.read(video as unknown as HTMLVideoElement)!, paused: false, rate: 2, duration: null,
      readyState: video.readyState, ended: false }),
    patch, ready: async () => {}, listen: () => () => {}, close() {},
  }, vi.fn());
  try {
    viewer.calibrate(0, 0, 0);
    viewer.update({ timeline: "program", position: epoch + 0.5, paused: false, rate: 2, anchorTime: 0 });
    await viewer.ready();
    patch.mockClear();
    video.readyState = 2;
    await vi.advanceTimersByTimeAsync(1000);
    video.readyState = 4;
    await vi.advanceTimersByTimeAsync(1000);
    expect(viewer.resyncAvailable).toBe(gap);
    if (gap) {
      expect(patch).not.toHaveBeenCalled();
      await viewer.resume();
    }
    expect(video.currentTime).toBe(4.5);
    expect(viewer.error).toBeNull();
  } finally { viewer.close(); }
});

test.each([0.5, 2])("audio-only catch-up uses the room rate and ends on the shared pause (%sx)", async rate => {
  vi.useFakeTimers();
  const video = Object.assign(new Video(), { videoWidth: 0, readyState: 4, paused: false, currentTime: 40,
    playbackRate: 1, duration: 40 + rate * 4 + 0.2 });
  vi.stubGlobal("document", { createElement: () => video });
  const media = new HTMLVideoMedia("http://127.0.0.1/fixture.mp4", "file");
  const viewer = new WatchPlayer("room", false, media, vi.fn());
  try {
    viewer.calibrate(0, 0, 0);
    viewer.update({ timeline: "media", position: 40, rate, paused: false, anchorTime: 0 });
    await viewer.ready();
    expect(video.playbackRate).toBe(rate);
    video.readyState = 2;
    await vi.advanceTimersByTimeAsync(3000);
    video.readyState = 4;
    video.ranges = [[40, video.duration]];
    await vi.advanceTimersByTimeAsync(1000);
    expect(video.currentTime).toBeCloseTo(video.duration - 0.2);
    expect(viewer.waitingForPicture).toBe(false);
    viewer.update({ timeline: "media", position: video.duration, rate, paused: true, anchorTime: 4000 });
    await viewer.serialize(async () => {});
    expect(video.currentTime).toBe(video.duration);
    expect(video.paused).toBe(true);
    expect(viewer.error).toBeNull();
  } finally { viewer.close(); }
});

test("a running live viewer waits outside the sliding window, then follows a valid host seek", async () => {
  vi.useFakeTimers();
  const epoch = 1794744000;
  const state: WatchMediaState = { position: epoch, paused: false, rate: 1, duration: null, readyState: 4, ended: false,
    buffered: [[epoch, epoch + 3]], live: { active: true, seekable: [[epoch, epoch + 3]], syncPosition: epoch + 2 } };
  const patch = vi.fn(async (value: object) => { Object.assign(state, value); });
  const viewer = new WatchPlayer("room", false, {
    read: async () => ({ ...state }), patch, ready: async () => {}, listen: () => () => {}, close() {},
  }, vi.fn());
  try {
    viewer.calibrate(0, 0, 0);
    viewer.update({ timeline: "program", position: epoch, paused: false, rate: 1, anchorTime: 0 });
    await viewer.ready();
    state.live = { active: true, seekable: [[epoch + 10, epoch + 20]], syncPosition: epoch + 16 };
    state.position = epoch + 12;
    state.buffered = [[epoch + 10, epoch + 14]];
    await vi.advanceTimersByTimeAsync(1000);
    expect(viewer.error).toBe("watch_live_position_unavailable");
    await viewer.resume();
    expect(state.paused).toBe(true);
    expect(state.position).toBe(epoch + 12);
    viewer.update({ timeline: "program", position: epoch + 16, paused: false, rate: 2, anchorTime: 1000 });
    await viewer.serialize(async () => {});
    expect(viewer.error).toBeNull();
    expect(state).toMatchObject({ paused: false, rate: 2, position: epoch + 16 });
  } finally { viewer.close(); }
});


function liveSegments(length: number, count: number, tagAt: (i: number) => string[] = () => []) {
  const lines = ["#EXTM3U", "#EXT-X-TARGETDURATION:3", "#EXT-X-PROGRAM-DATE-TIME:2026-11-15T00:00:00Z",
    ...Array.from({ length: count }, (_, i) => [...tagAt(i), "#EXTINF:" + length + ",", i + ".ts"]).flat()];
  const latestLevelDetails = M3U8Parser.parseLevelPlaylist(lines.join("\n"), "http://127.0.0.1/live.m3u8", 0, PlaylistLevelType.MAIN, 0, null);
  return new WatchHlsTimeline({ latestLevelDetails, liveSyncPosition: null } as unknown as Hls);
}

test.each([1, 2])("fractional live segments add up to enough continuous data to catch up at %sx", async rate => {
  vi.useFakeTimers();
  const epoch = Date.parse("2026-11-15T00:00:00Z") / 1000;
  const timeline = liveSegments(0.32, 64);
  const video = Object.assign(new Video(), { readyState: 4, paused: false, currentTime: 0.5, playbackRate: rate });
  video.ranges = [[0, 16]];
  const read = () => timeline.read(video as unknown as HTMLVideoElement)!;
  const patch = vi.fn(async (value: { position?: number }) => {
    if (value.position !== undefined) video.currentTime = timeline.localPosition(value.position);
  });
  const viewer = new WatchPlayer("room", false, {
    read: async () => ({ ...read(), paused: false, rate, duration: null, readyState: video.readyState, ended: false }),
    patch, ready: async () => {}, listen: () => () => {}, close() {},
  }, vi.fn());
  try {
    viewer.calibrate(0, 0, 0);
    viewer.update({ timeline: "program", position: epoch + 0.5, paused: false, rate, anchorTime: 0 });
    await viewer.ready();
    patch.mockClear();
    video.readyState = 2;
    video.ranges = [[0, 1.28]];
    await vi.advanceTimersByTimeAsync(1000);
    video.readyState = 4;
    await vi.advanceTimersByTimeAsync(1000);
    expect(patch).not.toHaveBeenCalled();
    video.ranges = [[0, 0.5 + 8 * rate]];
    await vi.advanceTimersByTimeAsync(1000);
    expect(patch).toHaveBeenCalledExactlyOnceWith({ position: epoch + 0.5 + 3 * rate });
    expect(viewer.resyncAvailable).toBe(false);
    expect(read().buffered).toEqual([[epoch, epoch + 0.5 + 8 * rate]]);
  } finally { viewer.close(); }
});

test("an explicit discontinuity separates even matching program and media timestamps", () => {
  const timeline = liveSegments(2, 4, i => i === 2 ? ["#EXT-X-DISCONTINUITY", "#EXT-X-PROGRAM-DATE-TIME:2026-11-15T00:00:04Z"] : []);
  const video = new Video();
  video.ranges = [[0, 8]];
  const epoch = Date.parse("2026-11-15T00:00:00Z") / 1000;
  expect(timeline.read(video as unknown as HTMLVideoElement)?.buffered).toEqual([[epoch, epoch + 4], [epoch + 4, epoch + 8]]);
});

test.each([0.32, 1.001, 2.002])("fractional program time is seekable right up to each boundary (%ss)", length => {
  const timeline = liveSegments(length, 32);
  const video = new Video();
  video.ranges = [[0, 32 * length]];
  const value = timeline.read(video as unknown as HTMLVideoElement)!;
  expect(value.buffered).toHaveLength(1);
  const spans = value.live.seekable;
  for (let i = 1; i < spans.length; i++) {
    expect(spans[i - 1][1]).toBe(spans[i][0]);
    expect(timeline.localPosition(spans[i][0] - 2 ** -22)).toBeCloseTo(i * length, 5);
  }
});

test("a real program gap and a split browser buffer stay separate", () => {
  const timeline = liveSegments(2, 4, i => i === 2 ? ["#EXT-X-PROGRAM-DATE-TIME:2026-11-15T00:00:04.001Z"] : []);
  const video = new Video();
  video.ranges = [[0, 1.9], [1.901, 8]];
  const epoch = Date.parse("2026-11-15T00:00:00Z") / 1000;
  const buffered = timeline.read(video as unknown as HTMLVideoElement)!.buffered;
  expect(buffered).toEqual([[epoch, epoch + 1.9], [epoch + 1.901, epoch + 4], [epoch + 4.001, epoch + 8.001]]);
});
