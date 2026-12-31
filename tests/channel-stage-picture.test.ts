import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { DOMImplementation } from "@xmldom/xmldom";
import { ScreenStageCaption } from "../src/client/channel/components/ChannelMedia";
import { ChannelConnections } from "../src/client/channel/components/ChannelConnections";
import { channelConnectionPreview } from "../src/client/pages/ChannelConnectionsPreview";
import { mountReactDOM } from "./fixtures/react-dom";
import type { NativePreparation } from "../src/client/channel/app-link";
import type { ChannelController } from "../src/client/channel/types";
import { screenStageStatus, udpPreparationCopy, type ScreenStageStatus } from "../src/client/channel/presentation";
import { LONG_WAIT_MS } from "../src/client/ui/long-wait";
import { say, setCopy, t } from "../src/client/ui/copy";
import { afterEach, expect, test, vi } from "vitest";
import type { ChannelStageSource } from "../src/client/channel/components/ChannelStage";
import type { WatchPlayer } from "../src/client/channel/watch-playback";
import { useStagePicture } from "../src/client/channel/components/use-stage-picture";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

/** What a person reads: a line whose place is only kept for later is hidden from sight and from assistive technology. */
const shown = (node: Node): string => node.nodeType === 3 ? node.nodeValue ?? ""
  : (node as Element).getAttribute?.("aria-hidden") === "true" ? ""
  : Array.from({ length: node.childNodes.length }, (_, i) => shown(node.childNodes.item(i)!)).join("");

test.each(["missing", "old binding", "running", "prepared", "unsuccessful", "selected", "anonymous direct", "playing"] as const)(
  "the App's local display does not establish a remote screen route (%s)", async mode => {
    setCopy({ lang: "en" });
    const { state, roomId, sessionId, topology } = channelConnectionPreview("app");
    const share = state.publications.find(p => p.id === "screen-host")!;
    state.subscriptions = [share.id];
    const pair = state.pairs.find(p => p.incoming.some(f => f.publicationId === share.id))!;
    const flow = pair.incoming.find(f => f.publicationId === share.id)!;
    const direct = mode === "anonymous direct";
    if (direct) {
      pair.peerId = "unknown";
      flow.presentation = false;
      flow.inputFlowId = null;
    }
    const stage = { step: mode === "playing" ? "ready" : "connected", peerId: pair.peerId, flowId: flow.id, since: 123 } as const;
    const attempts: NativePreparation[] = direct || mode === "missing" || mode === "playing" ? [] : [{
      direction: "receive", publicationId: share.id, roomId, flowId: flow.inputFlowId!, peerId: share.sessionId,
      connectionId: "connection", pairId: "upstream", bindingId: mode === "old binding" ? "old" : topology.bindingId,
      state: mode === "old binding" ? "selected" : mode,
    }];
    const status = screenStageStatus(state, share, sessionId, stage, attempts)!;
    expect(status.since).toBe(stage.since);
    const { root, container } = mountReactDOM();
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    try {
      await act(() => root.render(createElement(ScreenStageCaption, { stage: status })));
      const caption = shown(container as unknown as Node);
      const via = say("screen.stage.connectedVia", { route: say("voice.details.receiveFrom", { name: "Momo" }) });
      if (mode === "playing") expect(caption).toBe("");
      else if (direct) expect(caption).toContain(say("screen.stage.connected"));
      else if (mode === "selected") expect(caption).toContain(via);
      else {
        expect(caption).not.toBe("");
        expect.soft(caption).not.toContain(say("screen.stage.connected"));
        expect.soft(caption).not.toContain(via);
        expect.soft(caption).not.toContain(say("connection.udpSelectedPeer", { name: "Momo" }));
        if (mode === "running" || mode === "prepared" || mode === "unsuccessful") expect(caption).toContain(say(udpPreparationCopy[mode]));
      }
      await act(() => root.render(createElement(ChannelConnections, {
        roomId, initialSelection: share.id,
        channel: {
          state, sessionId, connection: "connected", screenInputs: new Map(), ownedScreens: new Set(), watchPlayers: new Map(),
          nativePreparation: attempts, receiveStage: () => stage, roomTopology: async () => topology,
          connectionMetrics: async () => ({ samples: [], unavailable: false }),
        } as unknown as ChannelController,
      })));
      const summary = Array.from(container.getElementsByTagName("div")).find(node => node.getAttribute("class") === "c3-my-connection-summary")!;
      expect(summary.textContent).toContain(say(mode === "playing" ? "connection.status.connected" : "connection.status.connecting"));
      if (mode === "selected") expect(summary.textContent).toContain(via);
      else expect(summary.textContent).not.toContain(via);
    } finally { await act(() => root.unmount()); }
  },
);

test("capacity stays visible across a retry until this viewer receives a picture or the room clears it", async () => {
  setCopy({ lang: "en" });
  const { state, sessionId } = channelConnectionPreview("both");
  const share = state.publications.find(p => p.id === "screen-host")!;
  const pair = state.pairs.find(p => p.incoming.some(f => f.publicationId === share.id))!;
  const flow = pair.incoming.find(f => f.publicationId === share.id)!;
  const waiting = { sessionId, state: "preparing", waitingReason: "capacity" } as const;
  share.audience = [waiting];
  const { root, container } = mountReactDOM();
  const caption = async (step: ScreenStageStatus["step"]) => {
    pair.incoming = step === "routing" ? [] : [flow];
    const stage = screenStageStatus(state, share, sessionId, {
      step, ...(step !== "routing" && { peerId: pair.peerId, flowId: flow.id }),
    })!;
    expect(stage.step).toBe(step);
    if (step === "ready") expect(stage.waitingForCapacity).toBe(false);
    await act(() => root.render(createElement(ScreenStageCaption, { stage })));
    return shown(container as unknown as Node);
  };
  try {
    const capacity = say("screen.waitingForCapacity");
    expect(await caption("routing")).toBe(capacity);
    expect(await caption("connected")).toBe(capacity);
    expect(await caption("routing")).toBe(capacity);
    flow.id = "replacement";
    expect(await caption("connecting")).toBe(capacity);
    expect(await caption("ready")).toBe("");
    share.audience = [{ ...waiting, sessionId: "friend" }, { sessionId, state: "preparing" }];
    expect(await caption("connecting")).toContain(say("screen.stage.connecting", { name: "Momo" }));
    expect(await caption("connected")).toContain(say("screen.stage.connectedVia", { route: say("voice.details.receiveFrom", { name: "Momo" }) }));
    share.audience = [{ ...waiting, state: "failed" }];
    expect(await caption("routing")).toBe(say("screen.connectingPicture"));
  } finally { await act(() => root.unmount()); }
});

test("the slow line follows the current step across a player mount and clears on progress", async () => {
  setCopy({ lang: "en" });
  const page = new DOMImplementation().createDocument("http://www.w3.org/1999/xhtml", "div");
  const view = { document: page, HTMLIFrameElement: class {} };
  Object.assign(page, { defaultView: view, addEventListener: vi.fn() });
  const container = Object.assign(page.documentElement!, { addEventListener: vi.fn() });
  vi.stubGlobal("window", view);
  vi.stubGlobal("document", page);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const root = createRoot(container as unknown as HTMLElement);
  const render = (stage: ScreenStageStatus, key: string) => act(() => root.render(createElement(ScreenStageCaption, { key, stage })));
  const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const connecting = { step: "connecting", since: performance.now() } as const;
  try {
    await render(connecting, "tile");
    await advance(9_999);
    await render(connecting, "player");
    expect(shown(container)).toBe(t("en", "screen.connectingPicture"));
    // The slow line's place is already kept, so its arrival moves nothing.
    expect(container.textContent).toBe(t("en", "screen.connectingPicture") + t("en", "screen.stage.slow"));
    await advance(1);
    expect(shown(container)).toBe(t("en", "screen.connectingPicture") + t("en", "screen.stage.slow"));
    await render({ step: "routing", since: connecting.since, waitingForCapacity: true }, "player");
    expect(shown(container)).toBe(t("en", "screen.waitingForCapacity"));
    await advance(LONG_WAIT_MS);
    expect(shown(container)).toBe(t("en", "screen.waitingForCapacity"));
    await render({ step: "connected", since: performance.now() }, "player");
    expect(shown(container)).toBe(t("en", "screen.stage.connected"));
    await advance(LONG_WAIT_MS - 1);
    expect(shown(container)).toBe(t("en", "screen.stage.connected"));
    await advance(1);
    expect(shown(container)).toBe(t("en", "screen.stage.connected") + t("en", "screen.stage.slow"));
  } finally { await act(() => root.unmount()); vi.useRealTimers(); }
});

test.each(["handoff", "collapsed handoff", "user close", "revocation", "no successor", "route", "renewed", "recovery", "preempted", "other room", "empty stage", "reused"])("retained screen PiP after a watch ends: %s", async outcome => {
  const view = Object.assign(new EventTarget(), { HTMLIFrameElement: class {} });
  const ownerDocument = Object.assign(new EventTarget(), {
    nodeType: 9, defaultView: view, pictureInPictureElement: null as EventTarget | null,
    exitPictureInPicture: vi.fn(async () => {
      const previous = ownerDocument.pictureInPictureElement;
      ownerDocument.pictureInPictureElement = null;
      previous?.dispatchEvent(new Event("leavepictureinpicture"));
    }),
  });
  vi.useFakeTimers();
  vi.stubGlobal("window", Object.assign(view, { document: ownerDocument }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("MutationObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("CSS", { escape: (id: string) => id });
  const container = Object.assign(new EventTarget(), { nodeType: 1, tagName: "DIV", ownerDocument });
  const root = createRoot(container as unknown as HTMLElement);
  const makeVideo = (id: string) => Object.assign(new EventTarget(), {
    ownerDocument, readyState: 0, videoWidth: 0, videoHeight: 0, dataset: { composited: "false" },
    closest: () => ({ dataset: { sourceId: id } }),
    requestPictureInPicture: vi.fn(async () => {}),
  });
  const original = makeVideo("original"), replacement = makeVideo("replacement");
  const route = makeVideo("original");
  const tile = { contains: (element: unknown) => element === replacement, querySelector: () => replacement };
  const stage = Object.assign(new EventTarget(), {
    querySelector: (selector: string) => selector.includes('"replacement"') ? tile
      : selector.includes('"original"') ? { contains: (element: unknown) => element === route } : null,
  });
  const ref = { current: stage as unknown as HTMLElement };
  function Stage({ sources }: { sources: ChannelStageSource[] }) {
    useStagePicture(ref, sources);
    return null;
  }
  const render = (source: Partial<ChannelStageSource>) => act(() => {
    root.render(createElement(Stage, { sources: [source as ChannelStageSource] }));
  });
  const first = { kind: "watch", id: "original", roomId: "room", subscribed: true, pictureAdmitted: true } as const;
  const next = { kind: "screen", id: "replacement", roomId: "room", subscribed: true, pictureAdmitted: true } as const;
  try {
    await render(first);
    ownerDocument.pictureInPictureElement = original;
    const enter = new Event("enterpictureinpicture");
    Object.defineProperty(enter, "target", { value: original });
    stage.dispatchEvent(enter);

    const ended = { kind: "waiting", id: first.id, roomId: first.roomId } as const;
    if (outcome !== "route") await render(ended);
    expect(ownerDocument.exitPictureInPicture).not.toHaveBeenCalled();
    if (outcome === "empty stage") {
      await act(() => root.render(createElement(Stage, { sources: [] })));
      expect(ownerDocument.exitPictureInPicture).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(5000);
      expect(ownerDocument.exitPictureInPicture).toHaveBeenCalledOnce();
      return;
    }
    if (outcome === "other room") {
      await render({ ...first, roomId: "other" });
      expect(ownerDocument.exitPictureInPicture).toHaveBeenCalledOnce();
      return;
    }
    if (outcome === "preempted") {
      ownerDocument.pictureInPictureElement = replacement;
      await vi.advanceTimersByTimeAsync(5000);
      expect(ownerDocument.exitPictureInPicture).not.toHaveBeenCalled();
      expect(ownerDocument.pictureInPictureElement).toBe(replacement);
      return;
    }
    if (outcome === "recovery") {
      await vi.advanceTimersByTimeAsync(4900);
      await render({ ...ended, recovering: true });
      await vi.advanceTimersByTimeAsync(6000);
      expect(ownerDocument.exitPictureInPicture).not.toHaveBeenCalled();
      await render(ended);
      await vi.advanceTimersByTimeAsync(5000);
      expect(ownerDocument.exitPictureInPicture).toHaveBeenCalledOnce();
      return;
    }
    if (outcome === "reused") {
      await vi.advanceTimersByTimeAsync(4900);
      await ownerDocument.exitPictureInPicture();
      await render(first);
      ownerDocument.pictureInPictureElement = original;
      stage.dispatchEvent(enter);
      await vi.advanceTimersByTimeAsync(5000);
      expect(ownerDocument.exitPictureInPicture).toHaveBeenCalledOnce();
      expect(ownerDocument.pictureInPictureElement).toBe(original);
      return;
    }
    if (outcome === "route" || outcome === "renewed") {
      await vi.advanceTimersByTimeAsync(4900);
      await render({ ...first, player: { video: route } as unknown as WatchPlayer });
      await vi.advanceTimersByTimeAsync(5000);
      expect(ownerDocument.exitPictureInPicture).not.toHaveBeenCalled();
      expect(route.requestPictureInPicture).not.toHaveBeenCalled();
      route.readyState = 2;
      stage.dispatchEvent(new Event("loadeddata"));
      expect(route.requestPictureInPicture).not.toHaveBeenCalled();
      Object.assign(route, { videoWidth: 640, videoHeight: 360 });
      stage.dispatchEvent(new Event("resize"));
      expect(route.requestPictureInPicture).not.toHaveBeenCalled();
      await render({ ...first, player: { video: route, hasPresentedFrame: true } as unknown as WatchPlayer });
      stage.dispatchEvent(new Event("loadeddata"));
      stage.dispatchEvent(new Event("loadeddata"));
      expect(route.requestPictureInPicture).toHaveBeenCalledOnce();
      return;
    }
    if (outcome === "no successor") {
      await vi.advanceTimersByTimeAsync(5000);
      expect(ownerDocument.exitPictureInPicture).toHaveBeenCalledOnce();
      return;
    }
    // Replacing a successor the viewer has not joined yet keeps the room naming the original.
    if (outcome === "collapsed handoff") await render({ kind: "watch", id: "pending", roomId: first.roomId, subscribed: false, pictureAdmitted: true, predecessor: { kind: first.kind, id: first.id } });
    await render({ ...next, subscribed: false, predecessor: { kind: first.kind, id: first.id } });
    await render(next);
    expect(replacement.requestPictureInPicture).not.toHaveBeenCalled();
    if (outcome === "user close") await ownerDocument.exitPictureInPicture();
    if (outcome === "revocation") {
      await render({ ...next, pictureAdmitted: false });
      expect(ownerDocument.exitPictureInPicture).toHaveBeenCalledOnce();
    }
    replacement.readyState = 2;
    stage.dispatchEvent(new Event("loadeddata"));
    expect(replacement.requestPictureInPicture).not.toHaveBeenCalled();
    Object.assign(replacement, { videoWidth: 640, videoHeight: 360 });
    stage.dispatchEvent(new Event("resize"));
    expect(replacement.requestPictureInPicture).not.toHaveBeenCalled();
    replacement.dataset.composited = "true";
    await render(next);
    stage.dispatchEvent(new Event("loadeddata"));
    expect(replacement.requestPictureInPicture).toHaveBeenCalledTimes(outcome.endsWith("handoff") ? 1 : 0);
  } finally {
    await act(() => root.unmount());
  }
});
