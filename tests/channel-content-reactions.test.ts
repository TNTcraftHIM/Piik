import { act, createElement, Fragment, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { ChannelContentReactions } from "../src/client/channel/components/ChannelContentReactions";
import { RoomInteractionSession } from "../src/client/lib/room-interactions";
import { REACTION_DURATION_MS } from "../src/shared/room-interactions";
import { mountReactDOM } from "./fixtures/react-dom";

const { icon, burst } = vi.hoisted(() => ({ icon: vi.fn(), burst: vi.fn() }));
vi.mock("../src/client/components/living/RoomReaction", () => ({
  ReactionIcon: ({ reaction }: { reaction: string }) => { icon(reaction); return null; },
  ReactionBurst: ({ id }: { id: string }) => { burst(id); return null; },
}));
vi.mock("../src/client/components/living/Tooltip", () => ({ Tooltip: ({ children }: { children: ReactNode }) => children }));
vi.mock("../src/client/components/living/use-anchored-popover", () => ({ useAnchoredPopover: () => undefined }));
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const first = { messageSeq: 1, messageId: "first" }, second = { messageSeq: 2, messageId: "second" };
function rows(session: RoomInteractionSession | null, effectsEnabled = true, count = 7) {
  return createElement(Fragment, null, ...[first, second].map(target => createElement(ChannelContentReactions, {
    key: target.messageId, session, target, effectsEnabled,
    reactions: { revision: 1, counts: { [target === first ? "wave" : "heart"]: target === first ? count : 3 } },
  })));
}

test("live effects leave both committed counts and an open picker alone", async () => {
  vi.useFakeTimers();
  const { root, container } = mountReactDOM();
  const session = new RoomInteractionSession(() => true);
  session.authenticated("self");
  session.receive({ type: "room-interactions-ready", serverTime: Date.now() });
  session.setSupportedReactions(["clap"]);
  const buttons = (name: string) => Array.from(container.getElementsByTagName("button")).filter(b => b.getAttribute("class")?.split(" ").includes(name));
  const counts = () => buttons("c3-message-reaction");
  const react = (id: string, contentTarget: typeof first) => act(() => session.receive({
    type: "room-interaction", id, contentTarget, occurredAt: Date.now(), sender: { peerId: "other", displayName: "Guest" },
    payload: { kind: "reaction", reaction: "wave" },
  }));
  try {
    await act(() => root.render(rows(session)));
    const menu = Array.from(container.getElementsByTagName("div")).find(node => node.getAttribute("role") === "dialog")!;
    const toggle = vi.mocked(menu.addEventListener).mock.calls.find(([type]) => type === "toggle")![1];
    await act(() => (toggle as EventListener)({ type: "toggle", target: menu, newState: "open" } as unknown as Event));
    expect(buttons("lr-reaction-option")).toHaveLength(1);
    expect(counts().map(node => node.textContent)).toEqual(["7", "3"]);
    icon.mockClear(); burst.mockClear();
    await react("A", first);
    await react("B", second);
    expect(burst.mock.calls).toEqual([["A"], ["B"]]);
    await act(async () => { await vi.advanceTimersByTimeAsync(REACTION_DURATION_MS); });
    expect.soft(icon).not.toHaveBeenCalledWith("wave");
    expect.soft(icon).not.toHaveBeenCalledWith("heart");
    expect.soft(icon).not.toHaveBeenCalledWith("clap");
    icon.mockClear();
    await act(() => session.setSupportedReactions(["clap", "star"]));
    expect(buttons("lr-reaction-option")).toHaveLength(2);
    expect.soft(icon.mock.calls).toEqual([["clap"], ["star"]]);
    icon.mockClear();
    await act(() => session.setSupportedReactions(["star", "clap"]));
    expect(icon).not.toHaveBeenCalled();
    await act(() => { session.send({ kind: "reaction", reaction: "clap" }, first); });
    expect(counts().every(node => node.hasAttribute("disabled"))).toBe(true);
    expect(buttons("lr-reaction-option")[0]?.getAttribute("aria-disabled")).toBe("true");
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(counts().some(node => node.hasAttribute("disabled"))).toBe(false);
    expect(buttons("lr-reaction-option")[0]?.getAttribute("aria-disabled")).toBe("false");
  } finally { await act(() => root.unmount()); session.close(); }
});

test("reaction controls stay disabled without a client session and follow a replacement session", async () => {
  vi.useFakeTimers();
  const { root, container } = mountReactDOM();
  const old = new RoomInteractionSession(() => true), next = new RoomInteractionSession(() => true);
  const count = () => Array.from(container.getElementsByTagName("button")).find(node => node.textContent === "8")!;
  try {
    old.authenticated("self");
    old.receive({ type: "room-interactions-ready", serverTime: Date.now() });
    expect(renderToStaticMarkup(rows(old)).match(/ disabled=""/g)).toHaveLength(2);
    await act(() => root.render(rows(null, false, 8)));
    expect(count().hasAttribute("disabled")).toBe(true);
    await act(() => root.render(rows(old, false, 8)));
    expect(count().hasAttribute("disabled")).toBe(false);
    await act(() => root.render(rows(next, false, 8)));
    expect(count().hasAttribute("disabled")).toBe(true);
    icon.mockClear();
    await act(() => old.disconnected());
    expect(icon).not.toHaveBeenCalled();
    await act(() => {
      next.authenticated("self");
      next.receive({ type: "room-interactions-ready", serverTime: Date.now() });
    });
    expect(count().hasAttribute("disabled")).toBe(false);
    burst.mockClear();
    await act(() => next.receive({ type: "room-interaction", id: "while-off", contentTarget: first, occurredAt: Date.now(),
      sender: { peerId: "other", displayName: "Guest" }, payload: { kind: "reaction", reaction: "wave" } }));
    await act(() => root.render(rows(next)));
    expect(burst).not.toHaveBeenCalled();
    expect(Array.from(container.getElementsByTagName("button")).some(node => node.textContent === "7")).toBe(true);
  } finally { await act(() => root.unmount()); old.close(); next.close(); }
});
