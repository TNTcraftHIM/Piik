import { act, createElement } from "react";
import { expect, it, vi } from "vitest";
import { ChannelRoomListItem } from "../src/client/channel/components/ChannelRoomListItem";
import type { ChannelController } from "../src/client/channel/types";
import { channelConnectionPreview } from "../src/client/pages/ChannelConnectionsPreview";
import { say } from "../src/client/ui/copy";
import { mountReactDOM } from "./fixtures/react-dom";

it("offers volume only for a voice received in the expanded room, even when the same person speaks elsewhere", async () => {
  const { state, sessionId } = channelConnectionPreview("voice");
  const room = state.channel.rooms[0];
  const voice = state.publications.find(item => item.id === "voice-host")!;
  state.publications.push({ ...voice, id: "other", roomId: "other-room" });
  state.voice.push(...state.voice.map(value => ({ ...value, roomId: "other-room" })));
  state.subscriptions.push("other", voice.id);
  const streams = new Map([["other", {} as MediaStream]]);
  const setVoiceMuted = vi.fn();
  const channel = { state, sessionId, streams, profiles: new Map(), self: state.users.find(user => user.id === "self-user"),
    readByRoom: {}, ownedScreens: new Set(), watchPlayers: new Map(), voicePlaybackByUser: new Map(), setVoiceMuted } as unknown as ChannelController;
  const { root, container, dispatch } = mountReactDOM();
  const render = () => act(() => root.render(createElement(ChannelRoomListItem, { room, channel, selected: false,
    settingsOpen: false, onOpenRoom() {}, onManage() {} })));
  const buttons = () => Array.from(container.getElementsByTagName("button"));
  const listen = () => buttons().filter(button => button.getAttribute("aria-label") === say("voice.listenPerson"));
  try {
    await render();
    await act(() => dispatch("click", buttons().find(button => button.hasAttribute("aria-expanded"))!));
    expect(container.textContent).toContain("Momo");
    expect(listen()).toHaveLength(0);
    streams.set(voice.id, {} as MediaStream);
    await render();
    expect(listen()).toHaveLength(1);
    await act(() => dispatch("click", listen()[0]));
    expect(setVoiceMuted).toHaveBeenCalledWith(voice.userId, true);
    state.voice.find(value => value.sessionId === sessionId && value.roomId === room.id)!.deafened = true;
    await render();
    expect(listen()).toHaveLength(0);
  } finally {
    await act(() => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
