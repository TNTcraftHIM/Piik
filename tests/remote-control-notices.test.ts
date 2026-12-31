import { act, createElement, StrictMode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { say, setCopy, type CopyKey } from "../src/client/ui/copy";
import { WorkspaceNotices } from "../src/client/pages/room-workspace/WorkspaceNotices";
import { useRemoteDecisions, type RemoteDecisions } from "../src/client/pages/room-workspace/use-remote-decisions";
import { HostRemoteControl, remoteDecisionErrorKey } from "../src/client/components/living/HostRemoteControl";
import { RemoteControlRequestCard } from "../src/client/components/living/RemoteControlRequestCard";
import { RemoteControl } from "../src/client/components/living/RemoteControl";
import type { InputTransport } from "../src/client/remote-control/input-route";
import type { ChannelRemoteControlState } from "../src/client/channel/app-link";
import type { ChannelRoom } from "../src/client/channel/protocol";
import type { ChannelController } from "../src/client/channel/types";
import { mountReactDOM } from "./fixtures/react-dom";

vi.mock("react-dom", async importOriginal => {
  const actual = await importOriginal<typeof import("react-dom")>();
  return { ...actual, createPortal: (children: unknown) => children };
});
vi.mock("../src/client/components/living/FloatingPanel", () => ({
  FloatingPanel: ({ children }: { children: unknown }) => children,
}));

afterEach(() => {
  vi.unstubAllGlobals();
  setCopy({ lang: "zh" });
});

const rooms: ChannelRoom[] = [
  { id: "friday", name: "周五小聚", available: true } as ChannelRoom,
  { id: "studio", name: "创作小屋", available: true } as ChannelRoom,
];

function makeChannel(
  remoteControls: ReadonlyMap<string, ChannelRemoteControlState>,
  publications: { id: string; roomId: string; title: string | null }[],
  inputDecide: (publicationId: string, requestId: string, allow: boolean) => Promise<void> = vi.fn(async () => {}),
) {
  const ownedScreens = new Set(publications.map(item => item.id));
  return {
    state: {
      channel: { id: "ch", rooms },
      sessions: [
        { id: "bo-session", userId: "bo" },
        { id: "dora-session", userId: "dora" },
        { id: "coco-session", userId: "coco" },
      ],
      publications: publications.map(item => ({
        ...item, kind: "screen" as const, sessionId: "me-session", userId: "me", paused: false, audience: [],
      })),
    },
    ownedScreens,
    remoteControls,
    pending: new Set<string>(),
    error: null,
    hostingRestoreFailure: undefined,
    roomOpenFailures: new Map(),
    clearError: () => {},
    inputDecide,
  } as unknown as ChannelController;
}

const noopManagement = {
  closedOutcome: null,
  removal: { pending: false, roomId: undefined, name: "", error: null, dismiss: () => {} },
  managedSettings: undefined,
  dismissClosedOutcome: () => {},
  requestCreation: () => {},
} as never;

const noopDismissals = {
  mediaNoticeDismissed: true,
  dismissMediaNotice: () => {},
  dismissedRestoreFailure: null,
  setDismissedRestoreFailure: () => {},
};

const noopStopped = { errors: new Map(), clearError: () => {} } as never;

const baseDecisions: RemoteDecisions = {
  decide: async () => true,
  errorFor: () => undefined,
  isPending: () => false,
  answering: () => undefined,
  forPublication: () => ({ decide: async () => {}, errorFor: () => undefined, isPending: () => false }),
};

describe("remote-control request notices and shared decisions", () => {
  it("uses the single-share title in the same room and full room/share titles for multi-share or cross-room", () => {
    setCopy({ lang: "zh" });
    const req = new Map<string, ChannelRemoteControlState>([
      ["pub-1", { mode: "ask", platform: "windows", canSetStopShortcut: false, requests: [{ id: "bo-session:intent-1", intent: "intent-1", peerId: "bo-session", state: "pending" }] }],
    ]);
    const titles = new Map([
      ["screen:pub-1", { text: "游戏窗口", fallback: false }],
      ["screen:pub-2", { text: "画板窗口", fallback: false }],
    ]) as never;
    const render = (channel: ChannelController, room: ChannelRoom | undefined, overview: boolean) =>
      renderToStaticMarkup(createElement(WorkspaceNotices, {
        channel, room, overview, connected: true, connection: null, titles,
        nameOfRoom: id => rooms.find(item => item.id === id)?.name ?? id,
        nameOfUser: id => id === "bo" ? "Bo" : id === "dora" ? "Dora" : id,
        dismissals: noopDismissals, stopped: noopStopped, management: noopManagement,
        remoteDecisions: baseDecisions,
      }));

    const single = render(makeChannel(req, [{ id: "pub-1", roomId: "friday", title: "游戏窗口" }]), rooms[0], false);
    expect(single).toContain('data-control-request="pub-1:bo-session:intent-1"');
    expect(single).toContain('class="c3-remote-notice-part"');
    expect(single.match(/data-moves-away=""/g)).toHaveLength(2);
    expect(single).toContain("Bo");
    expect(single).toContain(say("remote.consent"));
    expect(single).toContain(say("remote.decline"));
    expect(single).toContain(say("remote.allow"));

    const multi = render(makeChannel(req, [
      { id: "pub-1", roomId: "friday", title: "游戏窗口" },
      { id: "pub-2", roomId: "friday", title: "画板窗口" },
    ]), rooms[0], false);
    // Each name keeps its quote marks on its own line.
    const quoted = (name: string) => `“<span class="c3-remote-notice-part">${name}</span>”`;
    expect(multi).toContain("请求控制</span>");
    expect(multi).toContain(quoted("游戏窗口"));

    const crossRoom = render(makeChannel(req, [{ id: "pub-1", roomId: "friday", title: "游戏窗口" }]), rooms[1], false);
    expect(crossRoom).toContain(`${quoted("周五小聚")}</span><span>中的</span>`);
    expect(crossRoom).toContain(quoted("游戏窗口"));

    const overview = render(makeChannel(req, [{ id: "pub-1", roomId: "friday", title: "游戏窗口" }]), undefined, true);
    expect(overview).toContain("周五小聚");
    expect(overview).toContain("游戏窗口");
  });

  it("maps macOS accessibility and shortcut conflicts through one error helper", () => {
    expect(remoteDecisionErrorKey(new Error("input_permission_required"), "darwin")).toBe("remote.macPermission");
    expect(remoteDecisionErrorKey(new Error("input_permission_required"), "windows")).toBe("remote.decisionFailed");
    expect(remoteDecisionErrorKey(new Error("input_shortcut_unavailable"), "windows")).toBe("remote.shortcutFailed");
    expect(remoteDecisionErrorKey(new Error("input_shortcut_unavailable: busy"), "windows")).toBe("remote.shortcutFailed");
    expect(remoteDecisionErrorKey(new Error("other_error"), "darwin")).toBe("remote.decisionFailed");
  });

  it("shares pending and failure state across notice bar and floating card, and drops the failure with its request", async () => {
    setCopy({ lang: "zh" });
    const { root, container, dispatch } = mountReactDOM();
    let allowError: Error | null = new Error("input_permission_required");
    const inputDecide = vi.fn(async (_pubId: string, _reqId: string, allow: boolean) => {
      if (allow && allowError) throw allowError;
    });
    const baseControls = new Map<string, ChannelRemoteControlState>([
      ["pub-1", { mode: "ask", platform: "darwin", canSetStopShortcut: false, requests: [{ id: "bo-session:req-1", intent: "req-1", peerId: "bo-session", state: "pending" }] }],
    ]);
    const titles = new Map([["screen:pub-1", { text: "游戏窗口", fallback: false }]]) as never;

    function Harness({ remoteControls }: { remoteControls: ReadonlyMap<string, ChannelRemoteControlState> }) {
      const channel = makeChannel(remoteControls, [{ id: "pub-1", roomId: "friday", title: "游戏窗口" }], inputDecide);
      const decisions = useRemoteDecisions(channel);
      const remote = remoteControls.get("pub-1");
      return createElement("div", null,
        createElement(WorkspaceNotices, {
          channel, room: rooms[0], overview: false, connected: true, connection: null, titles,
          nameOfRoom: id => rooms.find(item => item.id === id)?.name ?? id,
          nameOfUser: id => id === "bo" ? "Bo" : id,
          dismissals: noopDismissals, stopped: noopStopped, management: noopManagement,
          remoteDecisions: decisions,
        }),
        remote && remote.requests.map(request => createElement(RemoteControlRequestCard, {
          key: request.id, name: "Bo", peerId: request.peerId, state: request.state,
          failed: decisions.errorFor("pub-1", request.id),
          decisionDisabled: decisions.isPending("pub-1", request.id),
          stopDisabled: decisions.isPending("pub-1", request.id),
          onAllow: () => { void decisions.decide("pub-1", request.id, true); },
          onDecline: () => { void decisions.decide("pub-1", request.id, false); },
          onStop: () => { void decisions.decide("pub-1", request.id, false); },
        })),
        remote && createElement(HostRemoteControl, { id: "remote",
          ...remote,
          requests: remote.requests.map(request => ({ ...request, name: "Bo" })),
          decisions: decisions.forPublication("pub-1"),
          onPolicy: async () => {},
        }),
      );
    }

    try {
      await act(() => root.render(createElement(Harness, { remoteControls: baseControls })));
      const allowBtn = Array.from(container.getElementsByTagName("button"))
        .find(button => button.textContent?.includes(say("remote.allow")))!;
      await act(() => dispatch("click", allowBtn));
      expect(inputDecide).toHaveBeenCalledWith("pub-1", "bo-session:req-1", true);
      const macError = say("remote.macPermission");
      let alerts = Array.from(container.getElementsByTagName("p")).filter(el => el.getAttribute("role") === "alert");
      expect(alerts.filter(el => el.textContent?.includes(macError)).length).toBeGreaterThanOrEqual(2);

      // Shortcut conflict maps to remote.shortcutFailed in both notice bar and floating panel.
      allowError = new Error("input_shortcut_unavailable: taken");
      await act(() => dispatch("click", allowBtn));
      const shortcutError = say("remote.shortcutFailed");
      alerts = Array.from(container.getElementsByTagName("p")).filter(el => el.getAttribute("role") === "alert");
      expect(alerts.filter(el => el.textContent?.includes(shortcutError)).length).toBeGreaterThanOrEqual(2);

      // Retrying succeeds once permission/shortcut works; clearing the request drops the bar and error.
      allowError = null;
      await act(() => dispatch("click", allowBtn));
      const resolved = new Map<string, ChannelRemoteControlState>([
        ["pub-1", { mode: "ask", platform: "darwin", canSetStopShortcut: false, requests: [] }],
      ]);
      await act(() => root.render(createElement(Harness, { remoteControls: resolved })));
      expect(container.textContent).not.toContain(shortcutError);
      expect(container.textContent).not.toContain("请求远程控制");
    } finally {
      await act(() => root.unmount());
    }
  });

  it("lists every waiting request in arrival order, answers one at a time and focuses the one a notification names", async () => {
    setCopy({ lang: "zh" });
    const { root, container, dispatch } = mountReactDOM();
    const inputDecide = vi.fn(async (_publicationId: string, _requestId: string, _allow: boolean) => {});
    const pending = (who: string) => ({ id: `${who}:1`, intent: "1", peerId: `${who}-session`, state: "pending" as const });
    const controls = (first: string[], second: string[]) => new Map<string, ChannelRemoteControlState>([
      ["pub-1", { mode: "ask", platform: "windows", canSetStopShortcut: false, requests: first.map(pending) }],
      ["pub-2", { mode: "ask", platform: "windows", canSetStopShortcut: false, requests: second.map(pending) }],
    ]);
    const titles = new Map([
      ["screen:pub-1", { text: "游戏窗口", fallback: false }],
      ["screen:pub-2", { text: "画板窗口", fallback: false }],
    ]) as never;
    function Harness({ remoteControls }: { remoteControls: ReadonlyMap<string, ChannelRemoteControlState> }) {
      const channel = makeChannel(remoteControls, [
        { id: "pub-1", roomId: "friday", title: "游戏窗口" },
        { id: "pub-2", roomId: "studio", title: "画板窗口" },
      ], inputDecide);
      return createElement(WorkspaceNotices, {
        channel, room: rooms[0], overview: false, connected: true, connection: null, titles,
        nameOfRoom: id => rooms.find(item => item.id === id)?.name ?? id,
        nameOfUser: id => id, dismissals: noopDismissals, stopped: noopStopped, management: noopManagement,
        remoteDecisions: useRemoteDecisions(channel),
      });
    }
    const show = (first: string[], second: string[]) => act(() => root.render(createElement(Harness, { remoteControls: controls(first, second) })));
    const rows = () => Array.from(container.getElementsByTagName("div")).filter(row => row.getAttribute("data-control-request"));
    const waiting = () => rows().map(row => row.getAttribute("data-control-request"));

    try {
      await show([], ["dora"]);
      // A request that arrives later goes below, whichever share it is for, so no answer changes under the pointer.
      await show(["bo", "coco"], ["dora"]);
      expect(waiting()).toEqual(["pub-2:dora:1", "pub-1:bo:1", "pub-1:coco:1"]);
      expect(container.textContent?.split(say("remote.consent"))).toHaveLength(2);

      // The App's notification brings the keyboard to the request it names, not to an answer.
      const card = rows()[0].parentNode as Element;
      const focused = rows().map(row => Object.assign(row, { focus: vi.fn() }).focus);
      Object.assign(card, { querySelectorAll: () => rows() });
      await act(() => window.dispatchEvent(new CustomEvent("piik-control-notice", { detail: "pub-1:bo:1" })));
      expect(focused.map(focus => focus.mock.calls.length)).toEqual([0, 1, 0]);

      const [decline, allow] = Array.from(rows()[1].getElementsByTagName("button"));
      expect(decline.textContent).toBe(say("remote.decline"));
      expect(allow.textContent).toBe(say("remote.allow"));
      await act(() => dispatch("click", allow));
      expect(inputDecide.mock.calls).toEqual([["pub-1", "bo:1", true]]);
      await show(["coco"], ["dora"]);
      expect(waiting()).toEqual(["pub-2:dora:1", "pub-1:coco:1"]);
      await show([], []);
      expect(waiting()).toEqual([]);
    } finally {
      await act(() => root.unmount());
    }
  });

  it("uses default-ask policy copy on Windows/macOS and manual copy on Linux", async () => {
    setCopy({ lang: "zh" });
    const { root, container } = mountReactDOM();
    const decisions = { decide: async () => {}, errorFor: () => undefined, isPending: () => false };
    const render = async (platform: string, mode: ChannelRemoteControlState["mode"], askBeforePermission?: boolean) => {
      await act(() => root.render(createElement(HostRemoteControl, { id: "remote",
        mode, platform, askBeforePermission, requests: [], decisions, onPolicy: async () => {},
      })));
      return container.textContent ?? "";
    };
    try {
      expect(await render("windows", "ask", true)).toContain(say("remote.policyLifetime"));
      expect(await render("windows", "ask")).toContain(say("remote.manualPolicyLifetime"));
      expect(await render("darwin", "ask", true)).toContain(say("remote.policyLifetime"));
      expect(await render("linux", "off")).toContain(say("remote.linuxEnable"));
      expect(await render("linux", "ask")).toContain(say("remote.manualPolicyLifetime"));
    } finally {
      await act(() => root.unmount());
    }
  });
});

function makeInputTransport(onSend = vi.fn<(data: string) => void>()) {
  const target = new EventTarget();
  const transport: InputTransport = {
    readyState: "open",
    bufferedAmount: 0,
    close: vi.fn(),
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    send: onSend,
  };
  const emit = (payload: object) => {
    target.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(payload) }));
  };
  const reroute = () => {
    Object.assign(transport, { routeChanging: true, readyState: "closed" });
    target.dispatchEvent(new Event("close"));
  };
  return { transport, onSend, emit, reroute };
}

describe("viewer remote-control entry states", () => {
  it.each(["resume", "unaligned", "hidden", "cancel", "unmount", "expired"] as const)(
    "keeps the approved request scoped to a playing replacement route (%s)", async outcome => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const { root, container, dispatch } = mountReactDOM();
      const visibility = new EventTarget();
      Object.assign(document, {
        hidden: false,
        addEventListener: visibility.addEventListener.bind(visibility),
        removeEventListener: visibility.removeEventListener.bind(visibility),
        dispatchEvent: visibility.dispatchEvent.bind(visibility),
      });
      const video = Object.assign(new EventTarget(), {
        paused: false, ended: false, parentElement: null, ownerDocument: document,
      });
      const videoRef = { current: video as unknown as HTMLVideoElement };
      const old = makeInputTransport(), next = makeInputTransport();
      const render = (channel: InputTransport | null, available: boolean) =>
        act(() => root.render(createElement(StrictMode, null, createElement(RemoteControl, { channel, videoRef, available }))));
      const mouse = () => container.getElementsByTagName("button")[0]!;
      const sent = () => next.onSend.mock.calls.map(([data]) => JSON.parse(data) as { type: string; intent?: string });
      const resumes = () => sent().filter(message => message.type === "resume");
      const ready = { state: "ready", mode: "ask", platform: "windows" };
      const offer = { ...ready, capabilities: ["remoteControl", "route-resume"] };
      let mounted = true;
      try {
        await render(old.transport, true);
        await act(() => old.emit(ready));
        await act(() => dispatch("click", mouse()));
        const { intent } = JSON.parse(old.onSend.mock.calls.at(-1)![0]) as { intent: string };
        expect(intent).toBeTruthy();
        const active = { ...ready, state: "active", intent, grant: "a".repeat(64) };
        await act(() => old.emit(active));
        expect(mouse().getAttribute("aria-label")).toBe(say("remote.stop"));
        await act(() => old.reroute());
        await render(null, false);
        await render(next.transport, false);
        await act(() => next.emit(offer));
        expect(resumes()).toEqual([]);
        expect(mouse().getAttribute("aria-label")).toBe(say("remote.stop"));
        if (outcome === "hidden") {
          await act(() => {
            Object.assign(document, { hidden: true });
            document.dispatchEvent(new Event("visibilitychange"));
          });
          Object.assign(document, { hidden: false });
        } else if (outcome === "cancel") {
          await act(() => dispatch("click", mouse()));
        } else if (outcome === "expired") {
          await act(() => { vi.advanceTimersByTime(30_000); });
        } else if (outcome === "unmount") {
          await act(() => root.unmount());
          mounted = false;
        }
        if (mounted) {
          await act(() => { video.paused = true; video.dispatchEvent(new Event("emptied")); });
          await render(next.transport, true);
          expect(resumes()).toEqual([]);
          if (outcome !== "unaligned") {
            await act(() => { video.paused = false; video.dispatchEvent(new Event("play")); });
          }
        }
        expect(resumes()).toEqual(outcome === "resume" ? [{ type: "resume", intent }] : []);
        await act(() => next.emit(offer));
        await act(() => next.emit({ ...active, grant: "b".repeat(64) }));
        expect(resumes()).toEqual(outcome === "resume" ? [{ type: "resume", intent }] : []);
        expect(sent().some(message => message.type === "request")).toBe(false);
        if (outcome === "resume") {
          expect(mouse().getAttribute("aria-label")).toBe(say("remote.stop"));
          expect(sent().some(message => message.type === "release")).toBe(false);
        }
      } finally {
        if (mounted) await act(() => root.unmount());
        vi.useRealTimers();
      }
    },
  );

  it("gates the disabled mouse button on capabilities.remoteControl and preserves old-App compatibility", async () => {
    setCopy({ lang: "zh" });
    const { root, container } = mountReactDOM();
    const { transport, onSend, emit } = makeInputTransport();
    const onAvailableChange = vi.fn();
    const videoRef = {
      current: Object.assign(new EventTarget(), {
        paused: false,
        ended: false,
        parentElement: null,
        ownerDocument: container.ownerDocument ?? document,
      }) as unknown as HTMLVideoElement,
    };

    try {
      await act(() => root.render(createElement(RemoteControl, {
        channel: transport,
        videoRef,
        available: true,
        onAvailableChange,
      })));
      expect(container.getElementsByTagName("button").length).toBe(0);
      expect(onSend).toHaveBeenCalledWith(JSON.stringify({ type: "sync" }));

      // Old App or retired source reporting off without remoteControl stays hidden.
      await act(() => emit({ state: "unavailable", mode: "off", platform: "windows" }));
      expect(container.getElementsByTagName("button").length).toBe(0);
      expect(onAvailableChange).toHaveBeenLastCalledWith(false);

      // Capable source turned off by sharer shows only a disabled mouse button.
      await act(() => emit({ state: "unavailable", mode: "off", platform: "windows", capabilities: ["remoteControl"] }));
      let buttons = Array.from(container.getElementsByTagName("button"));
      expect(buttons.length).toBe(1);
      expect(buttons[0]?.getAttribute("aria-disabled")).toBe("true");
      expect(buttons[0]?.getAttribute("aria-label") || buttons[0]?.getAttribute("title") || container.innerHTML)
        .toContain(say("remote.disabledBySharer"));
      expect(onAvailableChange).toHaveBeenLastCalledWith(false);

      // Old App compatibility: non-off without remoteControl still exposes the full pair.
      await act(() => emit({ state: "ready", mode: "ask", platform: "windows" }));
      buttons = Array.from(container.getElementsByTagName("button"));
      expect(buttons.length).toBe(2);
      expect(onAvailableChange).toHaveBeenLastCalledWith(true);

      await act(() => emit({ state: "unavailable", mode: "ask", platform: "windows" }));
      buttons = Array.from(container.getElementsByTagName("button"));
      expect(buttons.length).toBe(2);
      expect(buttons[0]?.getAttribute("aria-disabled")).toBe("true");
      expect(buttons[0]?.getAttribute("aria-label") || buttons[0]?.getAttribute("title") || container.innerHTML)
        .toContain(say("remote.unavailable"));

      // Switching away to a retired/non-controllable source (e.g. OBS) removes the entry.
      await act(() => emit({ state: "unavailable", mode: "off", platform: "windows" }));
      expect(container.getElementsByTagName("button").length).toBe(0);
      expect(onAvailableChange).toHaveBeenLastCalledWith(false);
    } finally {
      await act(() => root.unmount());
    }
  });

  it("keeps the way to end control while the picture changes its route", async () => {
    setCopy({ lang: "zh" });
    const { root, container, dispatch } = mountReactDOM();
    const { transport, onSend, emit } = makeInputTransport();
    const videoRef = { current: Object.assign(new EventTarget(), {
      paused: false, ended: false, parentElement: null, ownerDocument: container.ownerDocument ?? document,
    }) as unknown as HTMLVideoElement };
    const mouse = () => Array.from(container.getElementsByTagName("button"))[0]!;
    try {
      await act(() => root.render(createElement(RemoteControl, { channel: transport, videoRef, available: true })));
      await act(() => emit({ state: "ready", mode: "ask", platform: "windows" }));
      await act(() => dispatch("click", mouse()));
      const { intent } = JSON.parse(onSend.mock.calls.at(-1)![0]) as { intent: string };
      await act(() => emit({ state: "suspended", mode: "ask", platform: "windows", intent, reason: "route" }));
      expect(container.textContent).toContain(say("remote.restoring"));
      expect(mouse().getAttribute("aria-label")).toBe(say("remote.stop"));
      expect(mouse().getAttribute("aria-disabled")).not.toBe("true");
      await act(() => dispatch("click", mouse()));
      expect(JSON.parse(onSend.mock.calls.at(-1)![0])).toEqual({ type: "release", intent });
    } finally {
      await act(() => root.unmount());
    }
  });

  it("says a refusal until the viewer closes it, and again after the next request", async () => {
    setCopy({ lang: "zh" });
    const { root, container, dispatch } = mountReactDOM();
    const { transport, onSend, emit } = makeInputTransport();
    const videoRef = { current: Object.assign(new EventTarget(), {
      paused: false, ended: false, parentElement: null, ownerDocument: container.ownerDocument ?? document,
    }) as unknown as HTMLVideoElement };
    const button = (name: CopyKey) => Array.from(container.getElementsByTagName("button"))
      .find(item => item.getAttribute("aria-label") === say(name));
    const refuse = async () => {
      await act(() => dispatch("click", button("remote.request")!));
      const { intent } = JSON.parse(onSend.mock.calls.at(-1)![0]) as { intent: string };
      expect(container.textContent).toContain(say("remote.pending"));
      expect(button("notice.dismiss")).toBeUndefined();
      const refusal = { state: "ready", mode: "ask", platform: "windows", reason: "busy", intent };
      await act(() => emit(refusal));
      expect(container.textContent).toContain(say("remote.reason.busy"));
      return refusal;
    };
    try {
      await act(() => root.render(createElement(RemoteControl, { channel: transport, videoRef, available: true })));
      await act(() => emit({ state: "ready", mode: "ask", platform: "windows" }));
      const refusal = await refuse();
      await act(() => dispatch("click", button("notice.dismiss")!));
      await act(() => emit(refusal));
      expect(container.textContent).not.toContain(say("remote.reason.busy"));
      await refuse();
    } finally {
      await act(() => root.unmount());
    }
  });

  it("lets go when the viewer stops the picture, and not when a new route empties it", async () => {
    setCopy({ lang: "zh" });
    const { root, container, dispatch } = mountReactDOM();
    const { transport, onSend, emit } = makeInputTransport();
    const video = Object.assign(new EventTarget(), {
      paused: false, ended: false, parentElement: null, ownerDocument: container.ownerDocument ?? document,
    });
    const sent = () => onSend.mock.calls.map(([data]) => (JSON.parse(data) as { type: string }).type);
    const picture = (paused: boolean, event: string) => act(() => { video.paused = paused; video.dispatchEvent(new Event(event)); });
    try {
      await act(() => root.render(createElement(RemoteControl, {
        channel: transport, videoRef: { current: video as unknown as HTMLVideoElement }, available: true })));
      await act(() => emit({ state: "ready", mode: "ask", platform: "windows" }));
      await act(() => dispatch("click", container.getElementsByTagName("button")[0]!));
      await picture(true, "emptied");
      await picture(false, "play");
      expect(sent()).not.toContain("release");
      await picture(true, "pause");
      expect(sent().at(-1)).toBe("release");
    } finally {
      await act(() => root.unmount());
    }
  });

  it("tells the sharer why control waits, and an unknown reason reads as an ordinary pause", () => {
    setCopy({ lang: "zh" });
    const card = (reason?: "route") => renderToStaticMarkup(createElement(RemoteControlRequestCard, {
      name: "Bo", peerId: "bo-session", state: "suspended", reason, onAllow() {}, onDecline() {}, onStop() {},
    }));
    expect(card("route")).toContain(say("remote.hostRoute"));
    expect(card("route")).toContain(say("remote.stop"));
    expect(card()).toContain(say("remote.hostFocus"));
  });
});
