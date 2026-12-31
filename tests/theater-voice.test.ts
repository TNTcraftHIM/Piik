import { act, createElement } from "react";
import { expect, test, vi } from "vitest";
import { mountReactDOM } from "./fixtures/react-dom";
import { ChannelCallControls, ChannelVoiceRooms } from "../src/client/channel/components/ChannelVoiceRooms";
import { useWorkspaceClickGuard } from "../src/client/pages/room-workspace/use-workspace-layout";
import { useRoomVoice } from "../src/client/pages/room-workspace/use-room-voice";
import { useChannelVoiceShortcuts } from "../src/client/channel/use-voice-shortcuts";
import type { ChannelController } from "../src/client/channel/types";
import { setCopy } from "../src/client/ui/copy";

test("theater names the focused call and shares one shortcut owner with the regular dock", async () => {
  setCopy({ lang: "en" });
  const dom = mountReactDOM();
  const setMuted = vi.fn(async () => {}), setDeafened = vi.fn(async () => {}), leaveVoice = vi.fn(async () => {});
  const toggleVoiceShortcut = vi.fn(() => true);
  const doc = Object.assign(document, { hasFocus: () => true, visibilityState: "visible",
    defaultView: Object.assign(window, { setTimeout, clearTimeout, requestAnimationFrame: () => 1, cancelAnimationFrame() {} }) });
  const state = { channel: { id: "site", rooms: [{ id: "A", name: "Picture Room" }, { id: "B", name: "Call Room" }, { id: "C", name: "Other" }] },
    voice: [{ roomId: "A", sessionId: "me", muted: false, deafened: false }, { roomId: "B", sessionId: "me", muted: true, deafened: true }],
    publications: [], subscriptions: [] };
  const channel = { sessionId: "me", state, streams: new Map(), connection: "connected", voiceActivity: async () => new Map(),
    listeningVolume: 1, voiceInput: { volume: 1 }, voiceTransmission: { mode: "open" }, voiceMicrophonePending: () => false,
    canUnmute: () => true, setMuted, setDeafened, leaveVoice, toggleVoiceShortcut } as unknown as ChannelController;
  let voice!: ReturnType<typeof useRoomVoice>, shortcuts!: ReturnType<typeof useChannelVoiceShortcuts>;
  let guard!: ReturnType<typeof useWorkspaceClickGuard>;
  let browsingRoomId = "A";
  function Page() {
    guard = useWorkspaceClickGuard();
    voice = useRoomVoice(channel, browsingRoomId, "me");
    shortcuts = useChannelVoiceShortcuts(channel);
    const activity = voice.mine.find(v => v.roomId === voice.roomId)!;
    const common = { channel, joined: voice.mine, browsingRoomId, renderingBySpeaker: voice.renderingBySpeaker };
    return createElement("main", null,
      createElement("section", null, createElement(ChannelCallControls, { ...common, activity, shortcuts: voice.mine.length > 1 ? undefined : shortcuts })),
      createElement(ChannelVoiceRooms, { ...common, state: channel.state!, directRoomId: voice.focus, density: "bar", onBrowse() {}, shortcuts }));
  }
  const dockRoom = () => Array.from(dom.container.getElementsByTagName("div")).find(node =>
    node.hasAttribute("data-direct") && node.getAttribute("class")?.includes("c3-voice-room-row"));
  const theater = () => dom.container.getElementsByTagName("section")[0];
  const button = (name: string) => Array.from(theater().getElementsByTagName("button")).find(b => b.getAttribute("aria-label") === name)!;
  const call = () => Array.from(theater().getElementsByTagName("div")).find(d => d.getAttribute("role") === "group"
    && d.getAttribute("aria-label") === "Joined voice in Call Room");
  try {
    await act(() => dom.root.render(createElement(Page)));
    expect(button("Microphone").getAttribute("aria-pressed")).toBe("true");
    const browse = async (roomId: string) => {
      browsingRoomId = roomId;
      await act(() => dom.root.render(createElement(Page)));
    };
    await browse("B");
    expect(voice.roomId).toBe("B");
    await browse("C");
    expect(voice.roomId).toBe("B");
    expect(dockRoom()?.textContent).toContain("Call Room");
    expect(button("Microphone").getAttribute("aria-pressed")).toBe("false");
    expect(button("Microphone").getAttribute("aria-keyshortcuts")).toBeFalsy();
    expect(theater().textContent).toContain("Call Room");
    expect(theater().textContent).toContain("Mic on in 1 of 2 rooms");
    expect(call()?.getAttribute("aria-describedby")).toBeTruthy();
    await act(() => dom.dispatch("click", button("Microphone")));
    await act(() => dom.dispatch("click", button("Listen to voice")));
    const clickLeave = async (detail: number) => {
      const target = button("Leave voice");
      const event = { type: "click", detail, target: { ownerDocument: doc,
        closest: (selector: string) => selector === "button[data-moves-away]" && target.hasAttribute("data-moves-away") ? target : null },
        preventDefault() {}, stopPropagation() {} };
      if (!guard(event as unknown as Parameters<typeof guard>[0])) await act(() => dom.dispatch("click", target));
    };
    await clickLeave(1);
    expect(setMuted.mock.calls).toEqual([["B", false]]);
    expect(setDeafened.mock.calls).toEqual([["B", false]]);
    expect(leaveVoice.mock.calls).toEqual([["B"]]);
    state.voice = state.voice.filter(v => v.roomId !== "B");
    await browse("C");
    expect(voice.roomId).toBe("A");
    expect(dockRoom()?.textContent).toContain("Picture Room");
    expect(theater().textContent).toContain("Picture Room");
    expect(button("Microphone").getAttribute("aria-pressed")).toBe("true");
    await clickLeave(2);
    expect(leaveVoice.mock.calls).toEqual([["B"]]);
    expect(theater().textContent).not.toContain("Mic on in 1 of 2 rooms");
    await act(() => { shortcuts.save({ microphone: { ctrl: true, shift: true, alt: false, meta: false, key: "Q" } }); });
    expect(button("Microphone").getAttribute("aria-keyshortcuts")).toBe("Control+Shift+Q");
    const handlers = vi.mocked(doc.addEventListener).mock.calls.filter(([k]) => k === "keydown");
    expect(handlers).toHaveLength(1);
    for (const key of ["M", "Q"]) {
      const event = Object.assign(new Event("keydown", { cancelable: true }), { key, code: "Key" + key,
        ctrlKey: true, shiftKey: true, metaKey: false, altKey: false, getModifierState: () => false, composedPath: () => [] });
      await act(() => { (handlers[0][1] as EventListener).call(doc, event); });
      expect(event.defaultPrevented).toBe(key === "Q");
    }
    expect(toggleVoiceShortcut.mock.calls).toEqual([["microphone"]]);
    // A keyboard activation is independent of the pointer sequence.
    await clickLeave(0);
    expect(leaveVoice.mock.calls).toEqual([["B"], ["A"]]);
  } finally { await act(() => dom.root.unmount()); vi.unstubAllGlobals(); }
});
