import { mountReactDOM } from "./fixtures/react-dom";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { ChannelVoiceRooms } from "../src/client/channel/components/ChannelVoiceRooms";
import { ChannelAudio } from "../src/client/channel/components/ChannelMedia";
import { ChannelMedia } from "../src/client/channel/media";
import { VoicePlaybackContext } from "../src/client/media/viewer-audio";
import type { ChannelController, ReceiveStage } from "../src/client/channel/types";
import { setCopy, t } from "../src/client/ui/copy";
import { type VoiceRendering, roomVoiceStatus, voicePlaybackPublications, waitingVoicePublication } from "../src/client/channel/use-voice-playback";
import { listeningVoicePublications } from "../src/client/channel/presentation";
import type { ChannelPublication, ChannelSnapshot } from "../src/client/channel/protocol";

function fixture() {
  const publications: ChannelPublication[] = ["a", "b"].map(roomId => ({ id: `voice-${roomId}`, kind: "voice",
    roomId, sessionId: "speaker", userId: "friend", audience: [], paused: false }));
  const state = { publications, voice: ["a", "b"].flatMap(roomId => [
    { roomId, sessionId: "listener", muted: true, deafened: false },
    { roomId, sessionId: "speaker", muted: false, deafened: true },
  ]), subscriptions: publications.map(publication => publication.id) } as ChannelSnapshot;
  const tracks = new Map(publications.map(publication => [publication.id,
    { id: `${publication.id}-track`, readyState: "live", muted: false, enabled: true } as MediaStreamTrack]));
  const streams = new Map(publications.map(publication => [publication.id,
    { getAudioTracks: () => [tracks.get(publication.id)!] } as MediaStream]));
  const ids = (previous: readonly string[] = []) => voicePlaybackPublications(state, "listener", streams, previous).map(publication => publication.id);
  return { state, tracks, streams, ids };
}

test("one listening output follows a source endpoint while each room keeps its voice controls", () => {
  const { state, streams, ids } = fixture();
  expect(listeningVoicePublications(state, "listener", streams).map(publication => publication.id)).toEqual(["voice-a", "voice-b"]);
  // Our muted microphone and the sender's deafened listening do not silence their speech.
  expect(ids()).toEqual(["voice-a"]);
  state.publications.push({ ...state.publications[0], id: "other-endpoint", sessionId: "another-speaker" });
  state.voice.push({ roomId: "a", sessionId: "another-speaker", muted: false, deafened: false });
  state.subscriptions.push("other-endpoint"); streams.set("other-endpoint", streams.get("voice-b")!);
  expect(ids()).toEqual(["voice-a", "other-endpoint"]); // Same user, different microphone owner.
  expect(state.subscriptions).toEqual(["voice-a", "voice-b", "other-endpoint"]);
});

test("an eligible output stays selected across reordering and a sibling becoming available", () => {
  const { state, tracks, ids } = fixture();
  expect(ids(["voice-b"])).toEqual(["voice-b"]);
  state.publications.reverse();
  expect(ids(["voice-a"])).toEqual(["voice-a"]);
  Object.defineProperty(tracks.get("voice-a"), "muted", { configurable: true, value: true });
  expect(ids(["voice-a"])).toEqual(["voice-b"]);
  Object.defineProperty(tracks.get("voice-a"), "muted", { value: false });
  expect(ids(["voice-b"])).toEqual(["voice-b"]);
});

test("sender room mute, listener room deafen and leave exclude only that room's output", () => {
  const { state, ids } = fixture();
  state.voice.find(voice => voice.sessionId === "speaker" && voice.roomId === "a")!.muted = true;
  expect(ids(["voice-a"])).toEqual(["voice-b"]);
  state.voice.find(voice => voice.sessionId === "speaker" && voice.roomId === "a")!.muted = false;
  state.voice.find(voice => voice.sessionId === "listener" && voice.roomId === "a")!.deafened = true;
  expect(ids(["voice-a"])).toEqual(["voice-b"]);
  state.voice = state.voice.filter(voice => voice.sessionId !== "listener" || voice.roomId !== "b");
  expect(ids(["voice-b"])).toEqual([]);
  expect(state.subscriptions).toEqual(["voice-a", "voice-b"]);
});

test("selection requires the current live audio track rather than a retained or unready binding", () => {
  const { state, streams, tracks, ids } = fixture();
  const unready = { getAudioTracks: () => [{ readyState: "live", muted: true, enabled: true }] } as MediaStream;
  streams.set("voice-a", unready);
  expect(ids(["voice-a"])).toEqual(["voice-b"]);
  Object.defineProperty(tracks.get("voice-b"), "readyState", { value: "ended" });
  expect(ids(["voice-b"])).toEqual([]);
  streams.set("voice-a", { getAudioTracks: () => [] } as unknown as MediaStream);
  expect(ids()).toEqual([]);
  streams.set("voice-a", { getAudioTracks: () => [{ readyState: "live", muted: false, enabled: true }] } as MediaStream);
  state.publications[0].paused = true;
  expect(ids()).toEqual([]);
  state.publications[0].paused = false;
  expect(ids()).toEqual(["voice-a"]);
});

test("voice rendering is independent of room membership and subscription", () => {
  const { state } = fixture();
  const rendering = new Map<string, VoiceRendering>();
  const status = (roomId: string) => roomVoiceStatus(state, "listener", roomId, rendering);
  // The connecting line is about the voice that was asked for and is not heard yet.
  const waiting = (roomId: string) => waitingVoicePublication(state, "listener", roomId, rendering)?.id;
  expect([status("a"), status("b")]).toEqual(["joining", "joining"]);
  expect([waiting("a"), waiting("b")]).toEqual(["voice-a", "voice-b"]);
  rendering.set("speaker", "playing");
  expect([status("a"), status("b")]).toEqual(["connected", "connected"]);
  expect(waiting("a")).toBeUndefined();
  rendering.set("speaker", { retry() {} });
  expect(status("a")).toBe("joined");
  expect(waiting("a")).toBeUndefined();
  rendering.clear();
  state.voice.find(voice => voice.sessionId === "listener" && voice.roomId === "a")!.deafened = true;
  state.subscriptions = state.subscriptions.filter(id => id !== "voice-b");
  expect([status("a"), status("b")]).toEqual(["joined", "joined"]);
  expect([waiting("a"), waiting("b")]).toEqual([undefined, undefined]);
});

test.each<[ReceiveStage | undefined, string]>([
  [undefined, t("en", "channel.voiceDock.voiceConnecting")],
  [{ step: "routing" }, t("en", "channel.voiceDock.voiceConnecting")],
  [{ step: "connecting", peerId: "speaker" }, t("en", "screen.stage.connecting", { name: "Friend" })],
  [{ step: "connecting", peerId: "relay" }, t("en", "screen.stage.connectingThrough", { name: "Relay" })],
  [{ step: "connecting", peerId: "nobody" }, t("en", "channel.voiceDock.voiceConnecting")],
  [{ step: "connected", peerId: "speaker" }, t("en", "channel.voiceDock.voiceConnecting")],
])("a room's connecting line names the step its awaited voice is at: %j", (stage, line) => {
  setCopy({ lang: "en" });
  const { state } = fixture();
  Object.assign(state, {
    channel: { rooms: [{ id: "a", name: "Room A", participantSessionIds: [] }], hostingMode: "lightweight", ownerId: "owner" },
    users: [{ id: "friend", name: "Friend" }, { id: "other", name: "Relay" }],
    sessions: [{ id: "speaker", userId: "friend" }, { id: "relay", userId: "other" }],
  });
  const receiveStage = vi.fn(() => stage);
  const channel = { sessionId: "listener", voiceInput: { volume: 1 }, listeningVolume: 1, receiveStage, voiceActivity: async () => new Map(), voiceMicrophonePending: () => false,
    canUnmute: () => true } as unknown as ChannelController;
  const html = renderToStaticMarkup(createElement(ChannelVoiceRooms, { channel, state,
    joined: state.voice.filter(voice => voice.sessionId === "listener" && voice.roomId === "a"), browsingRoomId: "a", onBrowse() {},
    renderingBySpeaker: new Map(), shortcuts: { bindings: {} as never, mac: false } }));
  expect(html).toContain(`<small role="status" data-status="joining">${line}</small>`);
  expect(receiveStage).toHaveBeenCalledWith("voice-a");
});

test("a voice room waiting to rejoin is named as its row was while a fresh session recovers the room", () => {
  setCopy({ lang: "en" });
  const { state } = fixture();
  const roomId = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
  Object.assign(state, { channel: { rooms: [], hostingMode: "lightweight", ownerId: "owner" }, users: [], sessions: [] });
  const channel = { sessionId: "listener", recoveringRooms: new Map([[roomId, "Lounge"]]), voiceInput: { volume: 1 }, listeningVolume: 1,
    voiceMicrophonePending: () => false, canUnmute: () => true } as unknown as ChannelController;
  const html = renderToStaticMarkup(createElement(ChannelVoiceRooms, { channel, state, joined: [], pending: [roomId], browsingRoomId: "a",
    onBrowse() {}, renderingBySpeaker: new Map(), shortcuts: { bindings: {} as never, mac: false } }));
  expect(html).toContain(">Lounge</button>");
  expect(html).not.toContain(roomId);
});

test("one room action plays all its blocked voices in the same press", async () => {
  setCopy({ lang: "en" });
  const { state } = fixture();
  const [first, second] = [vi.fn(), vi.fn()];
  state.voice.push({ ...state.voice[1], sessionId: "another" });
  state.publications.push({ ...state.publications[0], id: "another-mic", sessionId: "another" });
  state.voice.find(voice => voice.sessionId === "listener" && voice.roomId === "b")!.deafened = true;
  Object.assign(state, { channel: { rooms: [{ id: "a", name: "Room A" }, { id: "b", name: "Room B" }] } });
  const channel = { sessionId: "listener", voiceInput: { volume: 1 }, listeningVolume: 1, voiceMicrophonePending: () => false, canUnmute: () => true } as unknown as ChannelController;
  const dom = mountReactDOM();
  try {
    await act(() => dom.root.render(createElement(ChannelVoiceRooms, { channel, state, browsingRoomId: "b", onBrowse() {},
      joined: state.voice.filter(voice => voice.sessionId === "listener"), shortcuts: { bindings: {} as never, mac: false },
      renderingBySpeaker: new Map([["speaker", { retry: first }], ["another", { retry: second }]]) })));
    const buttons = Array.from(dom.container.getElementsByTagName("button"))
      .filter(button => button.getAttribute("aria-label") === "Play voices");
    expect(buttons).toHaveLength(1);
    const roomA = Array.from(dom.container.getElementsByTagName("div")).find(group => group.getAttribute("role") === "group"
      && group.getElementsByTagName("button")[0]?.textContent === "Room A");
    expect(Array.from(roomA!.getElementsByTagName("button"))).toContain(buttons[0]);
    await act(() => dom.dispatch("click", buttons[0]));
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
  } finally {
    await act(() => dom.root.unmount());
    vi.unstubAllGlobals();
  }
});

test("the selected voice's play rejection and recovery remain in receiver history after leaving", async () => {
  const { state } = fixture();
  const publication = state.publications[0], pairId = "voice-pair", flowId = "voice-flow";
  const track = Object.assign(new EventTarget(), { id: "audio-track", kind: "audio", readyState: "live" });
  const stream = Object.assign(new EventTarget(), {
    id: "audio-stream", getAudioTracks: () => [track], getTracks: () => [track], getVideoTracks: () => [], removeTrack() {},
  }) as unknown as MediaStream;
  const answer = { type: "answer", sdp: "v=0\r\n" } as const;
  vi.stubGlobal("RTCPeerConnection", class extends EventTarget {
    signalingState = "stable";
    connectionState = "connected";
    localDescription?: RTCSessionDescriptionInit;
    ontrack?: (event: { streams: MediaStream[] }) => void;
    async setRemoteDescription() { this.ontrack?.({ streams: [stream] }); }
    async createAnswer() { return answer; }
    async setLocalDescription(value: RTCSessionDescriptionInit) { this.localDescription = value; }
    async getStats() { return new Map(); }
    getReceivers() { return [{ track }]; }
    getTransceivers() { return []; }
    close() {}
  });
  Object.assign(state, {
    channel: { rooms: [] }, iceServers: [],
    pairs: [{ id: pairId, peerId: "speaker", rooms: [], outgoing: [],
      incoming: [{ id: flowId, publicationId: publication.id, selected: true }] }],
  });
  const recorded = vi.fn(), changed = vi.fn();
  const media = new ChannelMedia(vi.fn(), changed, undefined, undefined, undefined, undefined,
    () => ({ recordReceiver: recorded, retainReceiverStats: reading => { void reading.catch(() => {}); } }));
  const dom = mountReactDOM();
  const create = document.createElement.bind(document);
  const audio = new EventTarget();
  let rejectPending!: (error: Error) => void;
  const play = vi.fn()
    .mockRejectedValueOnce(new DOMException("private playback detail", "NotAllowedError"))
    .mockRejectedValueOnce(new DOMException("private retry detail", "NotSupportedError"))
    .mockResolvedValueOnce(undefined)
    .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectPending = reject; }));
  const element = { srcObject: null, volume: 1, muted: false, paused: true, ended: false, play,
    pause: vi.fn(), addEventListener: audio.addEventListener.bind(audio), removeEventListener: audio.removeEventListener.bind(audio) };
  document.createElement = (name: string) => Object.assign(create(name), name === "audio" ? element : {});
  const onRendering = vi.fn();
  const leave = () => media.update("listener", { ...state, pairs: [], subscriptions: [] });
  try {
    media.update("listener", state);
    media.signal(pairId, { description: { type: "offer", sdp: answer.sdp }, exchangeId: "voice-offer",
      tracks: [{ flowId, streamId: stream.id }] });
    await vi.waitFor(() => expect(changed.mock.lastCall?.[0].get(publication.id)).toBe(stream));
    await act(() => dom.root.render(createElement(ChannelAudio, { publicationId: publication.id, stream,
      muted: false, volume: 1, voiceContext: new VoicePlaybackContext(), label: "Friend", onRendering,
      onPlaybackObservation: media.voicePlaybackObservation.bind(media) })));
    const blocked = onRendering.mock.lastCall?.[2];
    expect(blocked?.retry).toBeTypeOf("function");
    await act(() => blocked.retry());
    await act(() => blocked.retry());
    expect(recorded.mock.calls.some(([, , observation]) => observation.stage === "voice_playing")).toBe(false);
    const node = dom.container.getElementsByTagName("audio")[0] as unknown as typeof element;
    node.paused = false;
    await act(() => { audio.dispatchEvent(new Event("playing")); });
    expect(onRendering.mock.lastCall?.[2]).toBe("playing");
    expect(media.receiveStage(publication.id, true)).toMatchObject({ step: "ready", flowId });

    node.paused = true;
    await act(() => { audio.dispatchEvent(new Event("pause")); onRendering.mock.lastCall?.[2].retry(); });
    leave();
    await act(() => dom.root.render(null));
    expect(dom.container.getElementsByTagName("audio")).toHaveLength(0);
    await act(() => { rejectPending(new DOMException("late private detail", "NotSupportedError")); });
    blocked.retry();
    expect(play).toHaveBeenCalledTimes(4);
    expect(recorded.mock.calls.filter(([, , observation]) => observation.stage.startsWith("voice_"))).toEqual([
      [pairId, flowId, { stage: "voice_play_rejected", exceptionName: "NotAllowedError" }],
      [pairId, flowId, { stage: "voice_play_rejected", exceptionName: "NotSupportedError" }],
      [pairId, flowId, { stage: "voice_playing" }],
    ]);
  } finally {
    leave();
    await act(() => dom.root.unmount());
    vi.unstubAllGlobals();
  }
});
