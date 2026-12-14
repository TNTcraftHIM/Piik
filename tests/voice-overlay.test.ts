import { act, createElement, type ComponentProps } from "react";
import { expect, it, vi } from "vitest";
import { ChannelVoiceDock } from "../src/client/channel/components/ChannelVoiceDock";
import { VoiceOverlay } from "../src/client/channel/components/voice-overlay";
import { channelConnectionPreview } from "../src/client/pages/ChannelConnectionsPreview";
import { mountReactDOM } from "./fixtures/react-dom";

const levels = vi.hoisted(() => new Map<string, number>());
vi.mock("../src/client/room-voice/use-voice-levels", () => ({ useVoiceLevels: () => levels }));
vi.mock("../src/client/channel/components/ChannelVoiceRooms", () => ({ ChannelVoiceRooms: () => null }));

it("keeps self and quiet participants in place while speaking changes within the focused voice room", async () => {
  const { state, sessionId, roomId } = channelConnectionPreview("voice");
  const { root } = mountReactDOM();
  const target = document.createElement("div");
  const props = { channel: { state, sessionId, interactionsByRoom: new Map(), profiles: new Map() },
    directRoomId: roomId, shortcuts: {} } as unknown as ComponentProps<typeof ChannelVoiceDock>;
  const render = () => act(() => root.render(createElement(VoiceOverlay.Provider,
    { value: { mode: "pinned", target } }, createElement(ChannelVoiceDock, props))));
  const rows = () => Array.from(target.getElementsByTagName("div")).filter(row => row.parentNode &&
    (row.parentNode as Element).getAttribute("class") === "c3-speaking-overlay-people");
  try {
    state.users.push({ ...state.users[0], id: "other", name: "Other" });
    state.sessions.push({ ...state.sessions[0], id: "other-session", userId: "other" });
    state.voice.push({ ...state.voice[0], roomId: "elsewhere", sessionId: "other-session" });
    state.voice.find(person => person.sessionId === "friend")!.muted = true;
    await render();
    const initial = rows();
    expect(initial.map(row => row.textContent)).toEqual(["Momo", "Nori", "Kiki"]);
    levels.set("self", 1);
    levels.set("friend", 1);
    await render();
    expect(rows().filter(row => row.hasAttribute("data-speaking"))).toEqual([initial[1]]);
    levels.clear();
    levels.set("host", 1);
    await render();
    expect(rows().filter(row => row.hasAttribute("data-speaking"))).toEqual([initial[0]]);
    rows().forEach((row, index) => expect(row).toBe(initial[index]));
  } finally {
    await act(() => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
