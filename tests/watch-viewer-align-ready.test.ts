import { afterEach, expect, test, vi } from "vitest";
import Hls from "hls.js";
import { createResourceWatchMedia, HTMLVideoMedia } from "../src/client/channel/watch-media";
import { WatchPlayer } from "../src/client/channel/watch-playback";
import { ChannelSession } from "../src/client/channel/session";
import type { RoomStages } from "../src/client/channel/room-stages";
import type { ScreenSharing } from "../src/client/channel/screen-sharing";
import type { WatchMediaState, WatchMedia } from "../src/client/channel/watch-media";

class Video extends EventTarget {
  requestVideoFrameCallback() { return 1; }
  cancelVideoFrameCallback() {}
  currentTime = 6;
  duration = 6.021333;
  seekable = { length: 1, start: () => 0, end: () => this.duration };
  playbackRate = 1;
  readyState = 1;
  paused = true;
  ended = false;
  error: MediaError | null = null;
  src = "";
  get buffered() { return { length: 1, start: () => 0, end: () => 5.802666 }; }
  play = vi.fn(async () => { this.paused = false; });
  pause() { this.paused = true; }
  removeAttribute() { this.src = ""; }
  load = vi.fn();
  remove = vi.fn();
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

test.each([
  { timeline: "media", owner: false, paused: false, expected: 8.5 },
  { timeline: "media", owner: false, paused: true, expected: 8 },
  { timeline: "program", owner: false, paused: false, expected: -1 },
  { timeline: "media", owner: true, paused: false, expected: -1 },
] as const)("HLS picks the viewer's first segment before metadata ($timeline, owner=$owner, paused=$paused)", async ({ timeline, owner, paused, expected }) => {
  vi.spyOn(performance, "now").mockReturnValue(500);
  const video = Object.assign(new Video(), { readyState: 0, currentTime: 0, duration: NaN });
  vi.stubGlobal("document", { createElement: () => video });
  vi.spyOn(Hls, "isSupported").mockReturnValue(true);
  const load = vi.spyOn(Hls.prototype, "loadSource").mockImplementation(() => {});
  const attached = new Promise<Hls>(resolve => {
    vi.spyOn(Hls.prototype, "attachMedia").mockImplementation(function (this: Hls) { resolve(this); });
  });
  const media = createResourceWatchMedia({ resourceId: crypto.randomUUID(), format: "hls" }, vi.fn(),
    { deadline: "reader", timeline });
  const player = new WatchPlayer("room", owner, media, vi.fn());
  const anchor = { timeline, position: 8, rate: 1, paused, anchorTime: 1000 };
  try {
    player.update(anchor);
    const hls = await attached;
    expect(hls.config.startPosition).toBe(expected === -1 ? -1 : 8);
    player.calibrate(1500, 500, 500);
    await player.serialize(async () => {});
    expect(hls.config.startPosition).toBe(expected);
    vi.spyOn(hls, "loadingEnabled", "get").mockReturnValue(true);
    player.update({ ...anchor, position: 11 });
    await player.serialize(async () => {});
    expect(hls.config.startPosition).toBe(expected);
    expect(video.currentTime).toBe(0);
    expect(load).toHaveBeenCalledOnce();
  } finally { player.close(); }
});

test("Viewer accepts a late shared clock at metadata while current-frame readiness remains pending", async () => {
  vi.useFakeTimers();
  vi.spyOn(performance, "now").mockReturnValue(1000);
  const video = new Video();
  vi.stubGlobal("document", { createElement: () => video });
  const media = new HTMLVideoMedia("https://owned.test/fixture.mp4", "file");
  const player = new WatchPlayer("owned", false, media, () => {});
  let ready = false;
  const opening = player.ready().then(() => { ready = true; });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toBe(false);
    expect(player.hasPresentedFrame).toBe(false);
    player.update({ timeline: "media", position: 0, rate: 1, paused: false, anchorTime: 1000 });
    player.calibrate(1000, 1000, 1000);
    await player.serialize(async () => {});
    expect(video.currentTime).toBe(0);
    expect(video.play).toHaveBeenCalled();
    expect(ready).toBe(false);
    vi.mocked(performance.now).mockReturnValue(1277);
    video.readyState = 2;
    video.dispatchEvent(new Event("loadeddata"));
    await opening;
    expect(ready).toBe(true);
    expect(video.currentTime).toBe(0);
    expect(player.hasPresentedFrame).toBe(false);
    expect(player.error).toBeNull();
  } finally { player.close(); await opening.catch(() => {}); }
  expect(vi.getTimerCount()).toBe(0);
});

test("Creator late first-decode failure never publishes or stops its current source", async () => {
  vi.useFakeTimers();
  const video = new Video();
  vi.stubGlobal("window", { localStorage: { getItem: () => null } });
  vi.stubGlobal("localStorage", { getItem: () => null });
  vi.stubGlobal("location", { origin: "https://owned.test", hash: "" });
  vi.stubGlobal("history", { state: null });
  vi.stubGlobal("document", { createElement: () => video });
  const session = new ChannelSession();
  const oldClose = vi.fn();
  const oldState: WatchMediaState = { position: 1, duration: 6, paused: false, rate: 1, readyState: 4, ended: false, buffered: [[0, 6]] };
  const oldMedia: WatchMedia = { read: async () => oldState, ready: async () => {}, patch: async () => {}, listen: () => () => {}, close: oldClose };
  const incumbent = new WatchPlayer("owned", true, oldMedia, () => {});
  incumbent.mode = "direct";
  const request = vi.fn(async () => {});
  // A watch selection reaches the screens it replaces only through these two.
  const screens = (session as unknown as { screens: ScreenSharing }).screens;
  const retireScreen = vi.spyOn(screens, "retireOwned"), abandonInput = vi.spyOn(screens, "abandonArmed");
  const view = session.getSnapshot();
  Object.assign(session, { request, view: { ...view, state: { publications: [], channel: { rooms: [] } } } });
  const stage = (session as unknown as { stages: RoomStages }).stages.stage("owned");
  stage.useWatch("old-watch", incumbent);
  stage.restoreScreen({ id: "old-screen", order: stage.allocateOrder(), profile: view.quality, codecMode: view.videoCodecMode,
    encodingExecution: view.encodingExecution, volume: { level: 1, muted: false },
    microphone: { deviceId: "", volume: 1, voiceProcessing: true } });
  const target = { kind: "watch" as const, id: "old-watch" };
  const opening = session.startWatch("owned", target, "https://owned.test/new.mp4");
  const rejected = expect(opening).rejects.toThrow("watch_media_decode_failed");
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(request).not.toHaveBeenCalled();
    expect(stage.sourceSelection(target)?.committing).toBe(false);
    video.error = { code: 3, message: "owned first-frame decode failure" } as MediaError;
    video.dispatchEvent(new Event("error"));
    await rejected;
    expect(request).not.toHaveBeenCalled();
    expect(stage.watch("old-watch")).toBe(incumbent);
    expect(oldClose).not.toHaveBeenCalled();
    expect(retireScreen).not.toHaveBeenCalled();
    expect(abandonInput).not.toHaveBeenCalled();
    expect(video.src).toBe("");
  } finally { stage.close(); }
  expect(vi.getTimerCount()).toBe(0);
});
