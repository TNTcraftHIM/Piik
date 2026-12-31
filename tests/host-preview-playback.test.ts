import { act, createElement } from "react";
import { expect, it, vi } from "vitest";
import { useHostPreviewPlayback } from "../src/client/components/living/use-host-preview-playback";
import * as debug from "../src/client/lib/debug";
import * as debugWebRTC from "../src/client/lib/debug-webrtc";
import { setMediaPaused } from "../src/client/media/quality";
import { mountReactDOM } from "./fixtures/react-dom";

const captured = (track: object = { enabled: true }) => Object.assign(new EventTarget(),
  { getVideoTracks: () => [track], getTracks: () => [track] }) as unknown as MediaStream;

it("holds the last picture before a paused share turns black, and leaves the person's own pause alone", async () => {
  const { root } = mountReactDOM();
  vi.spyOn(debugWebRTC, "debugTrack").mockImplementation(() => {});
  const view = new EventTarget();
  let focused = true;
  const owner = Object.assign(new EventTarget(), { defaultView: view, visibilityState: "visible", hidden: false, hasFocus: () => focused });
  const video = Object.assign(new EventTarget(), {
    ownerDocument: owner, paused: false,
    pause() { video.paused = true; video.dispatchEvent(new Event("pause")); },
    async play() { video.paused = false; video.dispatchEvent(new Event("play")); },
  });
  let enabled = true;
  const turnedBlack = vi.fn();
  const stream = captured({ get enabled() { return enabled; }, set enabled(value) { enabled = value; if (!value && !video.paused) turnedBlack(); } });
  let held: boolean | undefined;
  function Preview() {
    held = useHostPreviewPlayback(video as unknown as HTMLVideoElement, stream, true);
    return null;
  }
  const pauseShare = (paused: boolean) => act(() => setMediaPaused(stream, paused));
  const focus = (value: boolean) => act(() => { focused = value; view.dispatchEvent(new Event(value ? "focus" : "blur")); });
  try {
    await act(() => root.render(createElement(Preview)));
    await pauseShare(true);
    expect([video.paused, held]).toEqual([true, true]);
    await focus(false);
    await pauseShare(false);
    expect([video.paused, held]).toEqual([true, true]);
    await focus(true);
    expect([video.paused, held]).toEqual([false, false]);
    await act(() => video.pause());
    await pauseShare(true);
    await pauseShare(false);
    expect([video.paused, held]).toEqual([true, false]);
    expect(turnedBlack).not.toHaveBeenCalled();
  } finally {
    await act(() => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("records preview policy transitions independently of focus, visibility and manual pauses", async () => {
  const { root } = mountReactDOM();
  const record = vi.spyOn(debug, "debugEvent");
  const view = new EventTarget();
  const owner = Object.assign(new EventTarget(), {
    defaultView: view, visibilityState: "visible", hidden: false, hasFocus: () => focused,
    pictureInPictureElement: null as unknown,
  });
  let focused = true;
  const video = Object.assign(new EventTarget(), {
    ownerDocument: owner, paused: false,
    pause() { video.paused = true; video.dispatchEvent(new Event("pause")); },
    async play() { video.paused = false; video.dispatchEvent(new Event("play")); },
    getVideoPlaybackQuality: vi.fn(() => ({ totalVideoFrames: 32, droppedVideoFrames: 1 })),
  });
  const element = video as unknown as HTMLVideoElement;
  const stream = captured();
  function Preview({ autoPause }: { autoPause: boolean }) {
    useHostPreviewPlayback(element, stream, autoPause);
    return null;
  }
  const render = (autoPause: boolean) => act(() => root.render(createElement(Preview, { autoPause })));
  const fire = (target: EventTarget, event: string) => act(() => { target.dispatchEvent(new Event(event)); });
  const last = () => record.mock.lastCall?.[2];
  try {
    await render(true);
    focused = false;
    await fire(view, "blur");
    expect(record).toHaveBeenLastCalledWith("playback", "preview-state", {
      visibility: "visible", focused: false, active: false, pictureInPicture: false, autoPause: true,
      paused: true, pausedByPolicy: true, pausedByUser: false, totalVideoFrames: 32, droppedVideoFrames: 1,
    });
    await fire(view, "blur");
    expect(record).toHaveBeenCalledTimes(2);
    expect(video.getVideoPlaybackQuality).toHaveBeenCalledTimes(2);
    owner.hidden = true;
    owner.visibilityState = "hidden";
    await fire(owner, "visibilitychange");
    expect(last()).toMatchObject({ visibility: "hidden", pausedByPolicy: true });
    owner.pictureInPictureElement = video;
    await fire(video, "enterpictureinpicture");
    expect(last()).toMatchObject({ pictureInPicture: true, paused: false, pausedByPolicy: false });
    await act(() => video.pause());
    expect(last()).toMatchObject({ pausedByUser: true, pausedByPolicy: false });
    await render(false);
    expect(last()).toMatchObject({ autoPause: false, paused: true, pausedByUser: true, pausedByPolicy: false });
    expect(video.paused).toBe(true);
    owner.pictureInPictureElement = null;
    video.getVideoPlaybackQuality.mockImplementation(() => { throw new Error("unavailable"); });
    await act(() => video.play());
    expect(last()).toMatchObject({ autoPause: false, visibility: "hidden", pictureInPicture: false, paused: false });
    expect(video.paused).toBe(false);
    await act(() => root.render(null));
    const count = record.mock.calls.length;
    focused = true;
    await fire(view, "focus");
    expect(record).toHaveBeenCalledTimes(count);
  } finally {
    await act(() => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
