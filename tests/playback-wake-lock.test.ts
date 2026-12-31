import { expect, test, vi } from "vitest";
import { observePlaybackWakeLock } from "../src/client/components/living/use-playback-wake-lock";

function page() {
  const observers = new Map<HTMLElement, (visible: boolean) => void>();
  type Sentinel = { release(): Promise<void> };
  const requests: { resolve(lock: Sentinel): void; reject(reason: Error): void }[] = [];
  const request = vi.fn(() => new Promise<Sentinel>((resolve, reject) => requests.push({ resolve, reject })));
  const view = Object.assign(new EventTarget(), {
    navigator: { wakeLock: { request } },
    IntersectionObserver: class {
      constructor(private callback: (entries: { isIntersecting: boolean; intersectionRatio: number }[]) => void) {}
      observe(element: HTMLElement) {
        observers.set(element, visible => this.callback([{ isIntersecting: visible, intersectionRatio: Number(visible) }]));
      }
      disconnect() {}
    },
  });
  const doc = Object.assign(new EventTarget(), {
    defaultView: view, visibilityState: "visible", fullscreenElement: null as { contains(e: HTMLElement): boolean } | null,
  });
  function player(localName = "video", presentation: "full" | "thumbnail" = "full") {
    const element = Object.assign(new EventTarget(), {
      contains: (_node: unknown): boolean => false,
      localName, ownerDocument: doc, paused: false, ended: false, readyState: 4, videoWidth: 1280, isConnected: true,
    });
    const video = element as unknown as HTMLVideoElement;
    const stop = observePlaybackWakeLock(video, presentation)!;
    return { element, video, stop, visible: observers.get(video)!, event: (type: string) => element.dispatchEvent(new Event(type)) };
  }
  function resolve(index: number) {
    const release = vi.fn().mockResolvedValue(undefined);
    requests[index].resolve({ release });
    return release;
  }
  function show(visible: boolean) {
    doc.visibilityState = visible ? "visible" : "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
  }
  return { doc, view, player, request, requests, resolve, show };
}

const settle = () => new Promise<void>(done => queueMicrotask(done));

test("only a visible playing picture holds the screen, across pause, buffering and disappearance", async () => {
  const p = page(), a = p.player();
  a.event("playing");
  a.element.paused = true; a.visible(true);
  expect(p.request).not.toHaveBeenCalled();
  a.element.paused = false; a.event("playing");
  expect(p.request).toHaveBeenCalledWith("screen");
  const first = p.resolve(0);
  a.element.readyState = 2; a.event("waiting");
  await settle(); expect(first).toHaveBeenCalledOnce();
  a.element.readyState = 4; a.event("playing");
  const second = p.resolve(1);
  a.element.paused = true; a.event("pause");
  await settle(); expect(second).toHaveBeenCalledOnce();
  a.element.paused = false; a.event("playing");
  const third = p.resolve(2);
  a.visible(false);
  await settle(); expect(third).toHaveBeenCalledOnce();
  a.visible(true);
  const fourth = p.resolve(3);
  a.element.ended = true; a.event("ended");
  await settle(); expect(fourth).toHaveBeenCalledOnce();
  a.stop(); a.visible(true);
  expect(p.request).toHaveBeenCalledTimes(4);
});

test("only the thumbnail entering fullscreen keeps the screen awake until it exits", async () => {
  const p = page(), a = p.player("video", "thumbnail"), b = p.player("video", "thumbnail");
  a.visible(true); b.visible(true);
  expect(p.request).not.toHaveBeenCalled();
  const tile = { contains: (node: HTMLElement) => node === a.video };
  Object.assign(a.video, { parentElement: tile });
  p.doc.fullscreenElement = tile;
  p.doc.dispatchEvent(new Event("fullscreenchange"));
  expect(p.request).toHaveBeenCalledOnce();
  const first = p.resolve(0);
  p.doc.fullscreenElement = null;
  p.doc.dispatchEvent(new Event("fullscreenchange"));
  await settle(); expect(first).toHaveBeenCalledOnce();
  Object.assign(b.video, { webkitDisplayingFullscreen: true });
  b.event("webkitbeginfullscreen");
  const second = p.resolve(1);
  Object.assign(b.video, { webkitDisplayingFullscreen: false });
  b.event("webkitendfullscreen");
  await settle(); expect(second).toHaveBeenCalledOnce();
  a.stop(); b.stop();
});

test("an embedded player's own fullscreen frame takes precedence over its inline size", async () => {
  const p = page(), a = p.player("div", "thumbnail");
  a.visible(true);
  expect(p.request).not.toHaveBeenCalled();
  const frame = { contains: () => false };
  a.element.contains = node => node === frame;
  a.visible(false);
  p.doc.fullscreenElement = frame;
  p.doc.dispatchEvent(new Event("fullscreenchange"));
  expect(p.request).toHaveBeenCalledOnce();
  const release = p.resolve(0);
  p.doc.fullscreenElement = null;
  p.doc.dispatchEvent(new Event("fullscreenchange"));
  await settle(); expect(release).toHaveBeenCalledOnce();
  a.stop();
});

test("one request per viewing document survives closing one tile, never a competing fullscreen", async () => {
  const p = page(), other = page(), a = p.player(), b = p.player("iframe"), c = other.player();
  a.visible(true); b.visible(true); c.visible(true);
  expect(p.request).toHaveBeenCalledOnce();
  const original = p.resolve(0), independent = other.resolve(0);
  a.stop(); await settle();
  expect(original).not.toHaveBeenCalled();
  p.doc.fullscreenElement = { contains: element => element === a.video };
  p.doc.dispatchEvent(new Event("fullscreenchange"));
  await settle(); expect(original).toHaveBeenCalledOnce();
  expect(independent).not.toHaveBeenCalled();
  p.doc.fullscreenElement = null;
  p.doc.dispatchEvent(new Event("fullscreenchange"));
  const next = p.resolve(1);
  b.stop(); c.stop(); await settle();
  expect(next).toHaveBeenCalledOnce();
  expect(independent).toHaveBeenCalledOnce();
});

test("a delayed grant cannot outlive its visibility interval or retire a new grant", async () => {
  const p = page(), a = p.player();
  a.visible(true); p.show(false); p.show(true); p.show(true);
  expect(p.request).toHaveBeenCalledTimes(2);
  const active = p.resolve(1), stale = p.resolve(0);
  await settle();
  expect(stale).toHaveBeenCalledOnce(); expect(active).not.toHaveBeenCalled();
  p.view.dispatchEvent(new Event("pagehide"));
  await settle(); expect(active).toHaveBeenCalledOnce();
  p.view.dispatchEvent(new Event("pageshow"));
  a.stop(); a.visible(true);
  const retired = p.resolve(2);
  await settle(); expect(retired).toHaveBeenCalledOnce();
  expect(p.request).toHaveBeenCalledTimes(3);
});

test("denial has no playback side effects or retry loop, re-entry can request again", async () => {
  const p = page(), a = p.player();
  a.visible(true); p.requests[0].reject(new Error("denied"));
  await settle(); a.event("playing"); a.visible(true);
  expect(p.request).toHaveBeenCalledOnce();
  expect(a.element.paused).toBe(false);
  p.show(false); p.show(true);
  const release = p.resolve(1);
  a.stop(); await settle();
  expect(release).toHaveBeenCalledOnce();
  expect(observePlaybackWakeLock({ ownerDocument: { defaultView: { navigator: {} } } } as HTMLElement, "full")).toBeUndefined();
});

test("a hidden document never acquires, and two visible players resume together after a background stop", async () => {
  const p = page(), a = p.player(), b = p.player();
  p.show(false); a.visible(true); b.visible(true);
  expect(p.request).not.toHaveBeenCalled();
  p.show(true);
  const first = p.resolve(0);
  expect(p.request).toHaveBeenCalledOnce();
  p.show(false);
  await settle(); expect(first).toHaveBeenCalledOnce();
  a.element.paused = true; a.event("pause");
  p.show(true);
  const second = p.resolve(1);
  b.stop(); await settle();
  expect(second).toHaveBeenCalledOnce();
  a.stop();
});

test("native fullscreen can present outside the inline viewport but never keeps an absent picture awake", async () => {
  const p = page(), a = p.player();
  a.visible(false);
  Object.assign(a.element, { webkitDisplayingFullscreen: true });
  a.event("webkitbeginfullscreen");
  const first = p.resolve(0);
  Object.assign(a.element, { webkitDisplayingFullscreen: false });
  a.event("webkitendfullscreen");
  await settle(); expect(first).toHaveBeenCalledOnce();
  a.element.videoWidth = 0; a.visible(true);
  expect(p.request).toHaveBeenCalledOnce();
  a.element.videoWidth = 640; a.event("resize");
  const next = p.resolve(1);
  a.element.isConnected = false; a.visible(true);
  await settle(); expect(next).toHaveBeenCalledOnce();
  a.stop();
});
