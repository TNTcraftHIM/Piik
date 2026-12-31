import { describe, expect, it, vi } from "vitest";

import { observeCompositedVideoFrame } from "../src/client/media/video-frame-proof.ts";

interface FakeVideo extends EventTarget {
  srcObject: MediaStream | null;
  readyState: number;
  videoWidth: number;
  videoHeight: number;
  requestVideoFrameCallback?: (callback: VideoFrameRequestCallback) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
}

function fakeVideo(stream: MediaStream | null): FakeVideo {
  const video = new EventTarget() as FakeVideo;
  video.srcObject = stream;
  video.readyState = 0;
  video.videoWidth = 640;
  video.videoHeight = 360;
  video.cancelVideoFrameCallback = vi.fn();
  return video;
}

function present(callback: VideoFrameRequestCallback, width = 640, height = 360) {
  callback(0, { width, height } as VideoFrameCallbackMetadata);
}

describe("composited video frame proof", () => {
  it.each([[0, 0], [640, 0], [0, 360]])("ignores a %i by %i callback even when the element kept its old dimensions", (width, height) => {
    const stream = {} as MediaStream, video = fakeVideo(stream);
    let frame!: VideoFrameRequestCallback;
    video.requestVideoFrameCallback = next => { frame = next; return 1; };
    const shown = vi.fn();
    video.readyState = 4;
    const stop = observeCompositedVideoFrame(video as unknown as HTMLVideoElement, stream, shown);
    present(frame, width, height);
    video.dispatchEvent(new Event("playing"));
    expect(shown).not.toHaveBeenCalled();
    present(frame);
    expect(shown).toHaveBeenCalledOnce();
    stop();
  });

  it("waits for natural dimensions without losing a paused frame whose media pixels differ", () => {
    const video = fakeVideo(null);
    let frame!: VideoFrameRequestCallback;
    video.requestVideoFrameCallback = next => { frame = next; return 1; };
    const shown = vi.fn();
    video.readyState = 4;
    video.videoWidth = video.videoHeight = 0;
    const stop = observeCompositedVideoFrame(video as unknown as HTMLVideoElement, null, shown);
    present(frame, 720, 576);
    expect(shown).not.toHaveBeenCalled();
    video.videoWidth = 1024;
    video.videoHeight = 576;
    video.dispatchEvent(new Event("resize"));
    expect(shown).toHaveBeenCalledOnce();
    stop();
  });

  it("retains the final composited frame while a paused seek finishes without another frame", () => {
    const video = fakeVideo(null), callbacks: VideoFrameRequestCallback[] = [];
    video.requestVideoFrameCallback = callback => { callbacks.push(callback); return callbacks.length; };
    const shown = vi.fn(), stop = observeCompositedVideoFrame(video as unknown as HTMLVideoElement, null, shown);
    video.readyState = 1;
    present(callbacks[0]!);
    expect(shown).not.toHaveBeenCalled();
    video.readyState = 4;
    video.dispatchEvent(new Event("seeked"));
    video.dispatchEvent(new Event("loadeddata"));
    expect(shown).toHaveBeenCalledOnce();
    expect(video.cancelVideoFrameCallback).toHaveBeenCalledWith(2);
    present(callbacks[1]!); stop();
    expect(shown).toHaveBeenCalledOnce();
  });

  it.each(["cancel", "replace"])("does not reuse a retained frame after %s", action => {
    const stream = {} as MediaStream, video = fakeVideo(stream);
    let callback!: VideoFrameRequestCallback;
    video.requestVideoFrameCallback = next => { callback = next; return 1; };
    const shown = vi.fn(), stop = observeCompositedVideoFrame(video as unknown as HTMLVideoElement, stream, shown);
    video.readyState = 1; present(callback);
    if (action === "cancel") stop();
    else video.srcObject = {} as MediaStream;
    video.readyState = 4; video.dispatchEvent(new Event("loadeddata"));
    expect(shown).not.toHaveBeenCalled(); stop();
  });

  it("observes a URL player's first composed frame and cancellation retires the observation", () => {
    const video = fakeVideo(null);
    let frame!: VideoFrameRequestCallback;
    video.requestVideoFrameCallback = callback => { frame = callback; return 9; };
    const shown = vi.fn(), stop = observeCompositedVideoFrame(video as unknown as HTMLVideoElement, null, shown);
    video.readyState = 2; video.dispatchEvent(new Event("loadeddata"));
    expect(shown).not.toHaveBeenCalled();
    present(frame); expect(shown).toHaveBeenCalledOnce(); stop();
    const pending = observeCompositedVideoFrame(video as unknown as HTMLVideoElement, null, shown);
    pending(); present(frame);
    expect(shown).toHaveBeenCalledOnce(); expect(video.cancelVideoFrameCallback).toHaveBeenCalledWith(9);
  });
  it("binds requestVideoFrameCallback proof to the expected srcObject", () => {
    const stream = {} as MediaStream;
    const replacement = {} as MediaStream;
    const video = fakeVideo(stream);
    let callback!: VideoFrameRequestCallback;
    video.requestVideoFrameCallback = (next) => {
      callback = next;
      return 7;
    };
    const onFrame = vi.fn();
    const cancel = observeCompositedVideoFrame(
      video as unknown as HTMLVideoElement,
      stream,
      onFrame,
    );

    video.readyState = 2;
    video.srcObject = replacement;
    present(callback);
    expect(onFrame).not.toHaveBeenCalled();

    cancel();
    expect(video.cancelVideoFrameCallback).not.toHaveBeenCalled();
  });

  it("keeps observing when the first composited callback arrives before readiness", () => {
    const stream = {} as MediaStream;
    const video = fakeVideo(stream);
    const callbacks: VideoFrameRequestCallback[] = [];
    video.requestVideoFrameCallback = (callback) => {
      callbacks.push(callback);
      return callbacks.length;
    };
    const onFrame = vi.fn();
    const cancel = observeCompositedVideoFrame(
      video as unknown as HTMLVideoElement,
      stream,
      onFrame,
    );

    present(callbacks[0]!);
    expect(onFrame).not.toHaveBeenCalled();
    expect(callbacks).toHaveLength(2);

    video.readyState = 2;
    present(callbacks[1]!);
    expect(onFrame).toHaveBeenCalledOnce();
    cancel();
  });

});
