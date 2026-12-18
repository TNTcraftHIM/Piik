import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { AppPage } from "../src/client/channel/app-link";
import { ChannelWatchVideo } from "../src/client/channel/components/ChannelWatchVideo";
import * as watchResource from "../src/client/channel/watch-resource";
import { PageSuppliedMedia } from "../src/client/channel/watch-page-media";
import { HTMLVideoMedia } from "../src/client/channel/watch-media";
import { WatchPlayer } from "../src/client/channel/watch-playback";
import { playbackOutput } from "../src/client/media/playback-output";
import { setCopy, t } from "../src/client/ui/copy";

// Read the output store's client snapshot with the static renderer.
vi.mock("react", async importOriginal => {
  const react = await importOriginal<typeof import("react")>();
  const { playbackOutput } = await import("../src/client/media/playback-output");
  return {
    ...react,
    useSyncExternalStore: ((subscribe, getSnapshot, getServerSnapshot) =>
      react.useSyncExternalStore(subscribe, getSnapshot, subscribe === playbackOutput.subscribe ? getSnapshot : getServerSnapshot)
    ) as typeof react.useSyncExternalStore,
  };
});

it.each([false, true])("offers output recovery for a page-supplied player with a presented frame: %s", async presented => {
  setCopy({ lang: "en" });
  const video = Object.assign(new EventTarget(), {
    requestVideoFrameCallback: () => 1, cancelVideoFrameCallback: () => {}, readyState: 0, paused: true, ended: false, duration: 0, currentTime: 0,
    pause: vi.fn(), removeAttribute: vi.fn(), load: vi.fn(), remove: vi.fn(),
    setSinkId: vi.fn(async (id: string) => {
      if (id === "missing") throw new DOMException("Device went away", "NotFoundError");
    }),
  });
  vi.stubGlobal("document", { createElement: () => video });
  Object.assign(video, { ownerDocument: document });
  vi.stubGlobal("HTMLMediaElement", class { setSinkId = video.setSinkId; });
  await playbackOutput.choose("missing");
  const open = vi.spyOn(watchResource, "openWatchResource").mockImplementation(() => new Promise(() => {}));
  const page = new AppPage(crypto.randomUUID(), "https://source.test/player", vi.fn(), vi.fn(), vi.fn());
  const media = new PageSuppliedMedia(page, { sessionId: crypto.randomUUID(), resourceId: crypto.randomUUID(), format: "file" });
  page.close();
  const player = new WatchPlayer("fixture", false, media, vi.fn());
  const render = () => renderToStaticMarkup(createElement(ChannelWatchVideo, {
    player, owned: false, paused: true, label: "Page", presentation: "full", disabled: false,
    website: true, originalPageAvailable: true, theaterMode: false, onToggleTheater: vi.fn(),
    onPlayback: vi.fn(), onResume: vi.fn(), onFocusWindow: vi.fn(),
  }));
  try {
    await vi.waitFor(() => expect(playbackOutput.failed).toBe(true));
    expect(render()).toContain("c3-watch-output");
    if (presented) {
      Object.assign(video, { readyState: 4, videoWidth: 1280 });
      player.presentFrame();
      expect(player.waitingForPicture).toBe(false);
      expect(render()).toContain("c3-watch-output");
    }
    await playbackOutput.choose("alternate");
    expect(render()).not.toContain("c3-watch-output");
    expect(render().includes(t("en", "watch.waiting"))).toBe(!presented);
  } finally {
    player.close();
    open.mockRestore();
    await playbackOutput.choose("");
    vi.unstubAllGlobals();
  }
});

it("cancels deferred viewer playback when the room pauses before output is ready", async () => {
  let releaseOutput!: () => void;
  const output = new Promise<void>(resolve => { releaseOutput = resolve; });
  const video = Object.assign(new EventTarget(), {
    requestVideoFrameCallback: () => 1, cancelVideoFrameCallback: () => {}, readyState: 4, paused: true, ended: false, duration: 60, currentTime: 0, playbackRate: 1, buffered: { length: 0 },
    setSinkId: vi.fn(() => output), play: vi.fn(async () => {}), pause: vi.fn(),
    removeAttribute: vi.fn(), load: vi.fn(), remove: vi.fn(),
  });
  vi.stubGlobal("document", { createElement: () => video });
  await playbackOutput.choose("headphones");
  const media = new HTMLVideoMedia("https://source.test/watch.mp4", "file");
  const patch = vi.spyOn(media, "patch");
  const player = new WatchPlayer("fixture", false, media, vi.fn());
  const playing = { timeline: "media" as const, paused: false, position: 0, rate: 1, anchorTime: 1000 };
  try {
    player.calibrate(1000, performance.now());
    player.update(playing);
    await player.serialize(async () => {});
    expect(patch).toHaveBeenCalledWith(expect.objectContaining({ paused: false }));
    expect(video.play).not.toHaveBeenCalled();

    player.update({ ...playing, paused: true });
    await player.serialize(async () => {});
    releaseOutput();
    await playbackOutput.choose("");
    expect(video.play).not.toHaveBeenCalled();
  } finally {
    releaseOutput();
    player.close();
    await playbackOutput.choose("");
    vi.unstubAllGlobals();
  }
});

it.each([false, true])("silences a wrong sink and restores the latest local mute intent (%s)", async finalMute => {
  let headphonesAvailable = true;
  const video = Object.assign(new EventTarget(), {
    requestVideoFrameCallback: () => 1, cancelVideoFrameCallback: () => {}, muted: false, volume: .6, paused: false, currentTime: 12, sinkId: "",
    async setSinkId(id: string) {
      if (id === "headphones" && !headphonesAvailable) throw new DOMException("Unavailable", "NotFoundError");
      this.sinkId = id;
    },
    pause: vi.fn(), removeAttribute: vi.fn(), load: vi.fn(), remove: vi.fn(),
  });
  vi.stubGlobal("document", { createElement: () => video });
  const media = new HTMLVideoMedia("https://source.test/watch.mp4", "file");
  const retire = playbackOutput.attach({ async setSinkId(id: string) {
    if (id === "speakers") { headphonesAvailable = false; throw new DOMException("Refused", "AbortError"); }
  } } as HTMLMediaElement);
  try {
    await playbackOutput.choose("headphones");
    await expect(playbackOutput.choose("speakers")).rejects.toThrow("Refused");
    expect(video).toMatchObject({ muted: true, volume: .6, paused: false, currentTime: 12, sinkId: "speakers" });
    media.muted = true;
    media.muted = finalMute;
    video.volume = .4;
    video.dispatchEvent(new Event("volumechange"));
    expect(video.muted).toBe(true);
    expect(media.muted).toBe(finalMute);
    await playbackOutput.choose("working");
    expect(video).toMatchObject({ muted: finalMute, volume: .4, paused: false, currentTime: 12, sinkId: "working" });
    expect(video.pause).not.toHaveBeenCalled();
  } finally { media.close(); retire(); await playbackOutput.choose(""); vi.unstubAllGlobals(); }
});

it.each(["play", "pause", "close"])("honors the latest %s when initial output selection fails", async latest => {
  let refuse!: (reason: Error) => void;
  const applying = new Promise<void>((_, reject) => { refuse = reject; });
  const video = Object.assign(new EventTarget(), {
    requestVideoFrameCallback: () => 1, cancelVideoFrameCallback: () => {}, muted: false, volume: .7, paused: true, currentTime: 10, duration: 60, readyState: 4,
    playbackRate: 1, ended: false, buffered: { length: 0 },
    setSinkId: vi.fn((id: string) => id === "headphones" ? applying : Promise.resolve()),
    play: vi.fn(async () => { expect(video.muted).toBe(true); video.paused = false; }),
    pause: vi.fn(() => { video.paused = true; }), removeAttribute: vi.fn(), load: vi.fn(), remove: vi.fn(),
  });
  vi.stubGlobal("document", { createElement: () => video });
  await playbackOutput.choose("headphones");
  const media = new HTMLVideoMedia("https://source.test/watch.mp4", "file");
  try {
    await media.patch({ paused: false });
    if (latest === "pause") await media.patch({ paused: true });
    else if (latest === "close") media.close();
    else await media.patch({ position: 20, paused: false });
    expect(video.play).not.toHaveBeenCalled();
    refuse(new DOMException("Unavailable", "NotFoundError"));
    if (latest !== "close") await vi.waitFor(() => expect(playbackOutput.failedFor(media.video)).toBe(true));
    expect(video.play).toHaveBeenCalledTimes(latest === "play" ? 1 : 0);
    if (latest === "play") expect(video).toMatchObject({ paused: false, muted: true, currentTime: 20 });
    await playbackOutput.choose("working");
    expect(video.play).toHaveBeenCalledTimes(latest === "play" ? 1 : 0);
    if (latest === "play") expect(video.muted).toBe(false);
  } finally { media.close(); await playbackOutput.choose(""); vi.unstubAllGlobals(); }
});
