import { act, createElement } from "react";
import { mountReactDOM } from "./fixtures/react-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VideoRotation } from "../src/client/media/video-geometry";
import { toggleVideoFullscreen, useFullscreenTurn, useVideoFullscreen, videoFullscreenState, type FullscreenVideo } from "../src/client/components/living/video-fullscreen";

function player(native = false) {
  const screen = { requestFullscreen: vi.fn<() => Promise<void>>().mockResolvedValue() };
  const video = Object.assign(new EventTarget(), {
    parentElement: screen, readyState: 0,
    ...(native ? {
      webkitEnterFullscreen: vi.fn(), webkitExitFullscreen: vi.fn(),
      webkitSupportsFullscreen: false, webkitDisplayingFullscreen: false,
      webkitPresentationMode: "inline",
    } : {}),
  });
  const page = Object.assign(new EventTarget(), {
    fullscreenEnabled: !native, fullscreenElement: null as object | null,
    exitFullscreen: vi.fn<() => Promise<void>>().mockResolvedValue(),
    pictureInPictureElement: null as object | null,
    exitPictureInPicture: vi.fn<() => Promise<void>>().mockResolvedValue(),
  });
  Object.assign(video, { ownerDocument: page });
  vi.stubGlobal("document", page);
  return { screen, video, page, element: video as unknown as FullscreenVideo };
}

afterEach(() => vi.unstubAllGlobals());

describe("Video fullscreen", () => {
  it("keeps the player in control of fullscreen while its picture is withdrawn", async () => {
    const { screen, page } = player();
    const box = Object.assign(screen, { ownerDocument: page }) as unknown as HTMLElement;
    expect(videoFullscreenState(null, box).ready).toBe(true);
    await toggleVideoFullscreen(null, box);
    expect(screen.requestFullscreen).toHaveBeenCalledOnce();
    page.fullscreenElement = screen;
    expect(videoFullscreenState(null, box).active).toBe(true);
    await toggleVideoFullscreen(null, box);
    expect(page.exitFullscreen).toHaveBeenCalledOnce();
  });

  it("only reports the latest fullscreen attempt for the displayed source", async () => {
    const first = player(), next = player();
    const { root, container } = mountReactDOM();
    const failed = vi.fn();
    let toggle!: () => void;
    function Controls({ video, source }: { video: FullscreenVideo; source: string }) {
      const action = useVideoFullscreen(video, source, { onFailure: failed });
      toggle = action.toggleFullscreen;
      return action.fullscreenFailed ? "failed" : null;
    }
    const render = (video: FullscreenVideo, source: string) => act(() => root.render(createElement(Controls, { video, source })));
    try {
      await render(first.element, "a");
      first.screen.requestFullscreen.mockRejectedValueOnce(new Error("denied"));
      await act(async () => { toggle(); });
      expect(container.textContent).toBe("failed");
      await render(first.element, "other");
      expect(container.textContent).toBe("");
      failed.mockClear();
      for (const change of ["retry", "source", "video"]) {
        let reject!: (error: Error) => void;
        first.screen.requestFullscreen.mockReturnValueOnce(new Promise<void>((_, fail) => { reject = fail; }));
        await act(async () => { toggle(); });
        if (change === "retry") await act(async () => { toggle(); });
        if (change === "source") await render(first.element, "b");
        if (change === "video") await render(next.element, "b");
        await act(async () => { reject(new Error("late")); });
        expect(failed).not.toHaveBeenCalled();
        expect(container.textContent).toBe("");
      }
      next.screen.requestFullscreen.mockRejectedValueOnce(new Error("denied"));
      await act(async () => { toggle(); });
      expect(failed).toHaveBeenCalledOnce();
      expect(container.textContent).toBe("failed");
      await act(async () => { toggle(); });
      expect(container.textContent).toBe("");
    } finally {
      await act(() => root.unmount());
    }
  });

  function playerOnPhone(touch = true) {
    const lock = vi.fn<(to: string) => Promise<void>>().mockResolvedValue();
    const unlock = vi.fn(), upright = vi.fn();
    const landscape = Object.assign(new EventTarget(), { matches: false });
    const view = {
      screen: { orientation: { lock, unlock } },
      matchMedia: (query: string) => query === "(pointer: coarse)" ? { matches: touch } : landscape,
    };
    const page = { defaultView: view, fullscreenElement: null as object | null };
    const surface = {};
    const picture = () => Object.assign(new EventTarget(), { videoWidth: 0, videoHeight: 0, ownerDocument: page, parentElement: surface });
    let video = picture();
    const { root } = mountReactDOM();
    function Turn({ active, rotation }: { active: boolean; rotation: VideoRotation }) {
      useFullscreenTurn(video as unknown as FullscreenVideo, active, rotation, upright);
      return null;
    }
    return {
      lock, unlock, upright,
      replace: () => { video = picture(); },
      show: (active: boolean, rotation: VideoRotation = 0) => act(async () => {
        page.fullscreenElement = active ? video.parentElement : null;
        root.render(createElement(Turn, { active, rotation }));
      }),
      size: (videoWidth: number, videoHeight: number) => {
        Object.assign(video, { videoWidth, videoHeight });
        video.dispatchEvent(new Event("resize"));
      },
      turn: (matches: boolean) => {
        landscape.matches = matches;
        landscape.dispatchEvent(new Event("change"));
      },
      close: () => act(() => root.unmount()),
    };
  }

  it("follows the shown shape in fullscreen and ignores resolution changes within a shape", async () => {
    const p = playerOnPhone();
    try {
      p.size(1920, 1080);
      await p.show(false);
      expect(p.lock).not.toHaveBeenCalled();
      await p.show(true);
      p.size(1280, 720);
      p.size(0, 0);
      p.size(300, 300);
      p.size(720, 1280);
      p.size(540, 960);
      await p.show(true, 90);
      expect(p.lock.mock.calls).toEqual([["landscape"], ["portrait"], ["landscape"]]);
      expect(p.upright).not.toHaveBeenCalled();
      await p.show(false);
      expect(p.unlock).toHaveBeenCalledOnce();
      p.size(1920, 1080);
      expect(p.lock).toHaveBeenCalledTimes(3);
    } finally { await p.close(); }
  });

  it("restores a pre-turned picture once, only when the viewport actually turns", async () => {
    const p = playerOnPhone();
    try {
      await p.show(true, 90);
      expect(p.lock).not.toHaveBeenCalled();
      p.size(1280, 720);
      p.size(1920, 1080);
      expect(p.lock.mock.calls).toEqual([["landscape"]]);
      expect(p.upright).not.toHaveBeenCalled();
      p.turn(true);
      await p.show(true);
      p.size(1280, 720);
      expect(p.upright).toHaveBeenCalledOnce();
      expect(p.lock).toHaveBeenCalledOnce();
      await p.show(true, 90);
      expect(p.lock.mock.lastCall).toEqual(["portrait"]);
      expect(p.upright).toHaveBeenCalledOnce();
    } finally { await p.close(); }
  });

  it("keeps a manual turn made while the first fullscreen lock is pending", async () => {
    const p = playerOnPhone();
    let finish!: () => void;
    p.lock.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    try {
      p.size(1920, 1080);
      await p.show(true);
      await p.show(true, 90);
      await act(async () => finish());
      p.turn(true);
      expect(p.upright).not.toHaveBeenCalled();
      expect(p.lock.mock.calls).toEqual([["landscape"], ["portrait"]]);
    } finally { await p.close(); }
  });

  it("keeps the picture angle on refusal and retires a pending turn on exit", async () => {
    const p = playerOnPhone();
    p.lock.mockRejectedValue(new DOMException("", "NotSupportedError"));
    try {
      p.size(1920, 1080);
      await p.show(true, 270);
      expect(p.lock.mock.lastCall).toEqual(["landscape"]);
      await p.show(false);
      p.turn(true);
      expect(p.upright).not.toHaveBeenCalled();
    } finally { await p.close(); }
  });

  it("keeps the pre-entry correction when a new wide video takes over before the viewport turns", async () => {
    const p = playerOnPhone();
    try {
      p.size(1920, 1080);
      await p.show(true, 90);
      expect(p.lock.mock.lastCall).toEqual(["landscape"]);
      p.replace();
      p.size(960, 540);
      await p.show(true, 90);
      expect(p.unlock).not.toHaveBeenCalled();
      expect(p.lock.mock.calls).toEqual([["landscape"]]);
      p.turn(true);
      expect(p.upright).toHaveBeenCalledOnce();
    } finally { await p.close(); }
  });

  it("does not reinterpret a manual correction when fullscreen playback changes video elements", async () => {
    const p = playerOnPhone();
    try {
      p.size(1920, 1080);
      await p.show(true);
      await p.show(true, 90);
      p.replace();
      p.size(960, 540);
      await p.show(true, 90);
      p.turn(true);
      expect(p.unlock).not.toHaveBeenCalled();
      expect(p.lock.mock.calls).toEqual([["landscape"], ["portrait"]]);
      expect(p.upright).not.toHaveBeenCalled();
    } finally { await p.close(); }
  });

  it("leaves a desktop screen alone", async () => {
    const p = playerOnPhone(false);
    try {
      p.size(1920, 1080);
      await p.show(true, 90);
      p.turn(true);
      await p.show(false);
      expect(p.lock).not.toHaveBeenCalled();
      expect(p.unlock).not.toHaveBeenCalled();
      expect(p.upright).not.toHaveBeenCalled();
    } finally { await p.close(); }
  });

  it("requests page fullscreen in the click stack before leaving PiP, and exits only its own stage", async () => {
    const { screen, video, page, element } = player();
    vi.stubGlobal("document", { fullscreenEnabled: false });
    page.pictureInPictureElement = video;
    const entering = toggleVideoFullscreen(element);
    expect(screen.requestFullscreen).toHaveBeenCalledOnce();
    expect(page.exitPictureInPicture).not.toHaveBeenCalled();
    await entering;
    expect(page.exitPictureInPicture).toHaveBeenCalledOnce();
    expect(videoFullscreenState(element).active).toBe(false);

    page.fullscreenElement = screen;
    expect(videoFullscreenState(element).active).toBe(true);
    await toggleVideoFullscreen(element);
    expect(page.exitFullscreen).toHaveBeenCalledOnce();
    page.fullscreenElement = {};
    await toggleVideoFullscreen(element);
    expect(screen.requestFullscreen).toHaveBeenCalledTimes(2);
    expect(page.exitFullscreen).toHaveBeenCalledOnce();
  });

  it("waits for Safari metadata and actual native support without queuing a request outside user activation", async () => {
    const { video, element } = player(true);
    expect(videoFullscreenState(element)).toMatchObject({ supported: true, ready: false, active: false });
    await toggleVideoFullscreen(element);
    expect(video.webkitEnterFullscreen).not.toHaveBeenCalled();
    video.readyState = 1;
    await toggleVideoFullscreen(element);
    expect(video.webkitEnterFullscreen).not.toHaveBeenCalled();
    video.webkitSupportsFullscreen = true;
    expect(videoFullscreenState(element).ready).toBe(true);
    const entering = toggleVideoFullscreen(element);
    expect(video.webkitEnterFullscreen).toHaveBeenCalledOnce();
    await entering;
    expect(videoFullscreenState(element).active).toBe(false);
    video.webkitDisplayingFullscreen = true;
    expect(videoFullscreenState(element)).toMatchObject({ active: true, nativeActive: true });
    await toggleVideoFullscreen(element);
    expect(video.webkitExitFullscreen).toHaveBeenCalledOnce();
    video.webkitDisplayingFullscreen = false;
    video.webkitPresentationMode = "fullscreen";
    expect(videoFullscreenState(element).nativeActive).toBe(true);
    video.webkitPresentationMode = "inline";
    video.readyState = 0;
    expect(videoFullscreenState(element)).toMatchObject({ active: false, ready: false });
  });

  it("retains native and standard rejection details and leaves PiP alone when fullscreen is rejected", async () => {
    const native = player(true);
    native.video.readyState = 1;
    native.video.webkitSupportsFullscreen = true;
    const rejected = new DOMException("The video is changing presentation mode", "InvalidStateError");
    native.video.webkitEnterFullscreen!.mockImplementation(() => { throw rejected; });
    await expect(toggleVideoFullscreen(native.element)).rejects.toBe(rejected);
    expect(videoFullscreenState(native.element).active).toBe(false);

    const standard = player();
    standard.page.pictureInPictureElement = standard.video;
    standard.screen.requestFullscreen.mockRejectedValue(rejected);
    await expect(toggleVideoFullscreen(standard.element)).rejects.toBe(rejected);
    expect(standard.page.exitPictureInPicture).not.toHaveBeenCalled();
  });

  it("uses native FullScreen methods without requiring a Safari-only capability flag", async () => {
    const { video, element } = player(true);
    delete video.webkitEnterFullscreen;
    delete video.webkitExitFullscreen;
    delete video.webkitSupportsFullscreen;
    element.webkitEnterFullScreen = vi.fn(function (this: FullscreenVideo) {
      expect(this).toBe(element);
      this.webkitDisplayingFullscreen = true;
    });
    element.webkitExitFullScreen = vi.fn(function (this: FullscreenVideo) {
      expect(this).toBe(element);
      this.webkitDisplayingFullscreen = false;
    });
    expect(videoFullscreenState(element)).toMatchObject({ supported: true, ready: false });
    await toggleVideoFullscreen(element);
    expect(element.webkitEnterFullScreen).not.toHaveBeenCalled();
    video.readyState = 1;
    expect(videoFullscreenState(element).ready).toBe(true);
    await toggleVideoFullscreen(element);
    expect(element.webkitEnterFullScreen).toHaveBeenCalledOnce();
    expect(videoFullscreenState(element).nativeActive).toBe(true);
    await toggleVideoFullscreen(element);
    expect(element.webkitExitFullScreen).toHaveBeenCalledOnce();
    expect(videoFullscreenState(element).active).toBe(false);
  });
});
