import { mountReactDOM } from "./fixtures/react-dom";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { ChannelVoiceRooms } from "../src/client/channel/components/ChannelVoiceRooms";
import { ChannelAudio } from "../src/client/channel/components/ChannelMedia";
import { ChannelMedia } from "../src/client/channel/media";
import { useRoomVoice } from "../src/client/pages/room-workspace/use-room-voice";
import { VoicePlaybackContext } from "../src/client/media/viewer-audio";
import type { ChannelController, ReceiveStage } from "../src/client/channel/types";
import { setCopy, t } from "../src/client/ui/copy";
import { type VoiceRendering, voiceOutput, roomVoiceStatus, voicePlaybackPublications, waitingVoicePublications } from "../src/client/channel/use-voice-playback";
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

// A voice without a player piles up in the browser and is late once it speaks again.
test("sender room mute and listener room deafen prefer a sibling room's output and keep the only one", () => {
  const { state, ids } = fixture();
  state.voice.find(voice => voice.sessionId === "speaker" && voice.roomId === "a")!.muted = true;
  expect(ids(["voice-a"])).toEqual(["voice-b"]);
  state.voice.find(voice => voice.sessionId === "speaker" && voice.roomId === "a")!.muted = false;
  state.voice.find(voice => voice.sessionId === "listener" && voice.roomId === "a")!.deafened = true;
  expect(ids(["voice-a"])).toEqual(["voice-b"]);
  state.voice = state.voice.filter(voice => voice.sessionId !== "listener" || voice.roomId !== "b");
  expect(ids(["voice-b"])).toEqual(["voice-a"]);
  state.voice.find(voice => voice.sessionId === "listener" && voice.roomId === "a")!.deafened = false;
  state.voice.find(voice => voice.sessionId === "speaker" && voice.roomId === "a")!.muted = true;
  expect(ids(["voice-a"])).toEqual(["voice-a"]);
  state.voice = state.voice.filter(voice => voice.sessionId !== "listener");
  expect(ids(["voice-a"])).toEqual([]);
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

test("an ended voice track cannot hide the replacement, and a muted live track stays authoritative", () => {
  const { streams, tracks, ids } = fixture();
  const first = tracks.get("voice-a")!;
  const next = { readyState: "live", muted: false, enabled: true } as MediaStreamTrack;
  streams.set("voice-a", { getAudioTracks: () => [first, next] } as unknown as MediaStream);
  first.enabled = false;
  expect(ids()).toEqual(["voice-b"]);
  Object.assign(first, { enabled: true, muted: true });
  expect(ids()).toEqual(["voice-b"]);
  Object.assign(first, { readyState: "ended" });
  expect(ids()).toEqual(["voice-a"]);
});

test("voice rendering is independent of room membership and subscription", () => {
  const { state } = fixture();
  const rendering = new Map<string, VoiceRendering>();
  const status = (roomId: string) => roomVoiceStatus(state, "listener", roomId, rendering);
  // The connecting line is about the voice that was asked for and is not heard yet.
  const waiting = (roomId: string) => waitingVoicePublications(state, "listener", roomId, rendering)[0]?.id;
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
  [{ step: "connecting", peerId: "helper", flowId: "local" }, t("en", "channel.voiceDock.voiceConnecting")],
  [{ step: "connected", peerId: "speaker" }, t("en", "channel.voiceDock.voiceConnecting")],
])("a room's connecting line names the step its awaited voice is at: %j", (stage, line) => {
  setCopy({ lang: "en" });
  const { state } = fixture();
  Object.assign(state, {
    channel: { rooms: [{ id: "a", name: "Room A", participantSessionIds: [] }], hostingMode: "lightweight", ownerId: "owner" },
    users: [{ id: "friend", name: "Friend" }, { id: "other", name: "Relay" }],
    sessions: [{ id: "speaker", userId: "friend" }, { id: "relay", userId: "other" }, { id: "helper", userId: "other" }],
    pairs: stage?.peerId ? [{ id: "pair", peerId: stage.peerId, rooms: ["a"], canReceiveVideoLayers: false, outgoing: [],
      incoming: [{ id: "local", publicationId: "voice-a", selected: true, inputFlowId: null, presentation: stage.peerId === "helper" }],
    }] : [],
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

test("a room says its voice is reconnecting only while every voice it hears is cut off", () => {
  setCopy({ lang: "en" });
  const { state } = fixture();
  Object.assign(state, { channel: { rooms: [{ id: "a", name: "Room A" }], hostingMode: "lightweight", ownerId: "owner" }, users: [], pairs: [],
    sessions: [{ id: "speaker", userId: "friend" }, { id: "second", userId: "other" }] });
  state.publications.push({ ...state.publications[0], id: "second-voice", sessionId: "second", userId: "other" });
  state.voice.push({ roomId: "a", sessionId: "second", muted: false, deafened: false });
  state.subscriptions.push("second-voice");
  const cut = new Set<string>();
  const channel = { sessionId: "listener", voiceInput: { volume: 1 }, listeningVolume: 1, voiceActivity: async () => new Map(), voiceMicrophonePending: () => false,
    canUnmute: () => true, receiveStage: (id: string) => ({ step: "ready", peerId: "peer", ...(cut.has(id) && { interrupted: true }) }) } as unknown as ChannelController;
  const line = () => /<small role="status"[^>]*>([^<]*)</.exec(renderToStaticMarkup(createElement(ChannelVoiceRooms, { channel, state,
    joined: state.voice.filter(voice => voice.sessionId === "listener" && voice.roomId === "a"), browsingRoomId: "a", onBrowse() {},
    renderingBySpeaker: new Map<string, VoiceRendering>([["speaker", "playing"], ["second", "playing"]]), shortcuts: { bindings: {} as never, mac: false } })))?.[1];
  const connected = line();
  cut.add("voice-a");
  expect(line()).toBe(connected);
  cut.add("second-voice");
  expect(line()).toBe(t("en", "connection.status.reconnecting"));
  cut.delete("voice-a");
  expect(line()).toBe(connected);
});

test("a retained deafened voice cannot answer for a sibling room awaiting its track", async () => {
  const { state, tracks, streams } = fixture();
  Object.assign(state, { channel: { rooms: [{ id: "a", name: "Room A" }, { id: "b", name: "Room B" }] } });
  state.voice.find(row => row.roomId === "a" && row.sessionId === "listener")!.deafened = true;
  Object.assign(tracks.get("voice-b")!, { muted: true });
  for (const media of [...streams.values(), ...tracks.values()]) Object.assign(media, { addEventListener() {}, removeEventListener() {} });
  const channel = { sessionId: "listener", state, streams } as unknown as ChannelController;
  const dom = mountReactDOM();
  let voice!: ReturnType<typeof useRoomVoice>;
  const Page = () => { voice = useRoomVoice(channel, "b", "me"); return null; };
  const render = () => act(() => dom.root.render(createElement(Page)));
  const status = () => roomVoiceStatus(state, "listener", "b", voice.renderingBySpeaker);
  try {
    await render();
    expect(voice.playing.map(p => p.id)).toEqual(["voice-a"]);
    await act(() => voice.reportRendering("voice-a", streams.get("voice-a")!, "playing"));
    expect(status()).toBe("joining");
    expect(waitingVoicePublications(state, "listener", "b", voice.renderingBySpeaker)[0]?.id).toBe("voice-b");
    Object.assign(tracks.get("voice-b")!, { muted: false });
    await render();
    expect(voice.playing.map(p => p.id)).toEqual(["voice-b"]);
    await act(() => voice.reportRendering("voice-b", streams.get("voice-b")!, "playing"));
    expect(status()).toBe("connected");
  } finally { await act(() => dom.root.unmount()); vi.unstubAllGlobals(); }
});

test("the next press or key anywhere on the page plays the voices the browser holds back", async () => {
  const { state, streams, tracks } = fixture();
  Object.assign(state, { channel: { rooms: [{ id: "a", name: "Room A" }] } });
  for (const media of [...streams.values(), ...tracks.values()]) Object.assign(media, { addEventListener() {}, removeEventListener() {} });
  const channel = { sessionId: "listener", state, streams } as unknown as ChannelController;
  const dom = mountReactDOM();
  let voice!: ReturnType<typeof useRoomVoice>;
  const Page = () => { voice = useRoomVoice(channel, "a", "me"); return null; };
  const report = (value: VoiceRendering) => act(() => voice.reportRendering("voice-a", streams.get("voice-a")!, value));
  const press = (type: "click" | "keydown") => act(() => { window.dispatchEvent(new Event(type)); });
  const retry = vi.fn();
  try {
    const speaker = state.voice.find(row => row.sessionId === "speaker" && row.roomId === "a")!;
    const listener = state.voice.find(row => row.sessionId === "listener" && row.roomId === "a")!;
    const render = () => act(() => dom.root.render(createElement(Page)));
    for (const row of state.voice) row.muted = true;
    await render();
    await report({ retry });
    expect(voice.renderingBySpeaker.size).toBe(0);
    speaker.muted = false;
    await render();
    expect(voice.renderingBySpeaker.get("speaker")).toEqual({ retry });
    listener.deafened = true;
    await render();
    expect(voice.renderingBySpeaker.size).toBe(0);
    // The press that restores listening also unlocks the retained player.
    await press("click");
    expect(retry).toHaveBeenCalledOnce();
    listener.deafened = false;
    await render();
    expect(voice.renderingBySpeaker.get("speaker")).toEqual({ retry });
    await press("keydown");
    expect(retry).toHaveBeenCalledTimes(2);
    await report("playing");
    expect(voice.renderingBySpeaker.get("speaker")).toBe("playing");
    speaker.muted = true;
    await render();
    expect(voice.renderingBySpeaker.size).toBe(0);
    await press("click");
    expect(retry).toHaveBeenCalledTimes(2);
  } finally {
    await act(() => dom.root.unmount());
    vi.unstubAllGlobals();
  }
});

test.each(["rows", "rail", "bar"] as const)("%s shows held-back voices as not heard, and pressing Listen never pauses them", async density => {
  setCopy({ lang: "en" });
  const { state } = fixture();
  Object.assign(state, { channel: { rooms: [{ id: "a", name: "Room A" }] } });
  const setDeafened = vi.fn(async () => {});
  const channel = { sessionId: "listener", voiceInput: { volume: 1 }, listeningVolume: 1, voiceMicrophonePending: () => false, canUnmute: () => true,
    receiveStage: () => undefined, setDeafened } as unknown as ChannelController;
  const dom = mountReactDOM();
  const render = (rendering: VoiceRendering) => act(() => dom.root.render(createElement(ChannelVoiceRooms, { channel, state, density,
    browsingRoomId: "a", onBrowse() {}, joined: state.voice.filter(voice => voice.sessionId === "listener" && voice.roomId === "a"),
    shortcuts: { bindings: {} as never, mac: false }, renderingBySpeaker: new Map([["speaker", rendering]]) })));
  const listen = () => Array.from(dom.container.getElementsByTagName("button"))
    .find(button => button.getAttribute("aria-label") === t("en", "voice.listening"))!;
  try {
    await render({ retry() {} });
    expect(listen().getAttribute("aria-pressed")).toBe("false");
    await act(() => dom.dispatch("click", listen()));
    expect(setDeafened).not.toHaveBeenCalled();
    await render("playing");
    expect(listen().getAttribute("aria-pressed")).toBe("true");
    await act(() => dom.dispatch("click", listen()));
    expect(setDeafened).toHaveBeenCalledWith("a", true);
  } finally {
    await act(() => dom.root.unmount());
    vi.unstubAllGlobals();
  }
});

test("the selected voice's play rejection and recovery remain in receiver history after leaving", async () => {
  const { state } = fixture();
  const publication = state.publications[0], pairId = "voice-pair", flowId = "voice-flow";
  const track = Object.assign(new EventTarget(), { id: "audio-track", kind: "audio", readyState: "live" });
  const previous = Object.assign(new EventTarget(), { id: "previous", kind: "audio", readyState: "live" });
  const other = { id: "other", kind: "audio", readyState: "live" };
  const tracks = [previous, track, other];
  vi.stubGlobal("MediaStream", class {
    constructor(private audio: MediaStreamTrack[]) {}
    getAudioTracks() { return this.audio; }
  });
  const stream = Object.assign(new EventTarget(), {
    id: "audio-stream", getAudioTracks: () => tracks, getTracks: () => tracks, getVideoTracks: () => [], removeTrack() {},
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
    async getStats() { return new Map(tracks.map(t => [t.id, { id: t.id, trackIdentifier: t.id, kind: "audio", type: "inbound-rtp", timestamp: 1000 }])); }
    getReceivers() { return tracks.map(track => ({ track })); }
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
  const element = { srcObject: null, error: null as object | null, volume: 1, muted: false, paused: true, ended: false, play, load: vi.fn(),
    pause: vi.fn(), addEventListener: audio.addEventListener.bind(audio), removeEventListener: audio.removeEventListener.bind(audio) };
  document.createElement = (name: string) => Object.assign(create(name), name === "audio" ? element : {});
  const onRendering = vi.fn();
  const leave = () => media.update("listener", { ...state, pairs: [], subscriptions: [] });
  try {
    media.update("listener", state);
    media.signal(pairId, { description: { type: "offer", sdp: answer.sdp }, exchangeId: "voice-offer",
      tracks: [{ flowId, streamId: stream.id }] });
    await vi.waitFor(() => expect(changed.mock.lastCall?.[0].get(publication.id)).toBe(stream));
    // A platform can retain the ended receiver beside two live tracks.
    Object.assign(previous, { readyState: "ended" });
    previous.dispatchEvent(new Event("ended"));
    await act(() => dom.root.render(createElement(ChannelAudio, { publicationId: publication.id, stream,
      muted: false, volume: 1, voiceContext: new VoicePlaybackContext(), label: "Friend", onRendering,
      onPlaybackObservation: media.voicePlaybackObservation.bind(media) })));
    const audible = dom.container.getElementsByTagName("audio")[0] as unknown as HTMLAudioElement;
    const audibleTracks = (audible.srcObject as MediaStream).getAudioTracks();
    expect(audibleTracks).toHaveLength(1);
    expect(audibleTracks[0]).toBe(track);
    const { samples } = await media.connectionMetrics(publication.roomId);
    expect(samples.map(s => s.metrics.rtpStatsId)).toEqual([track.id]);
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

    // A sound output that broke needs a new load before the voice can play again.
    expect(node.load).not.toHaveBeenCalled();
    node.paused = true; node.error = {};
    await act(() => { audio.dispatchEvent(new Event("pause")); onRendering.mock.lastCall?.[2].retry(); });
    expect(node.load).toHaveBeenCalledOnce();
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

test("a retained player follows both rooms' controls and drops a departed speaker", async () => {
  const { state, streams, tracks } = fixture();
  Object.assign(state, { channel: { rooms: ["a", "b"].map(id => ({ id, name: id, can: ["read"] })) } });
  for (const media of [...streams.values(), ...tracks.values()]) Object.assign(media, { addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("MediaStream", class {
    constructor(private audio: MediaStreamTrack[]) {}
    getAudioTracks() { return this.audio; }
  });
  const dom = mountReactDOM();
  const create = document.createElement.bind(document);
  const starts: boolean[] = [];
  document.createElement = (name: string) => Object.assign(create(name), name === "audio" ? {
    volume: 1, muted: false, paused: false, ended: false, pause() {},
    async play(this: HTMLAudioElement) { starts.push(this.muted); },
  } : {});
  const personal = { volume: .5, muted: false };
  const channel = { sessionId: "listener", state, streams, listeningVolume: .8,
    voicePlaybackByUser: new Map([["friend", personal]]), voicePlaybackObservation: vi.fn() } as unknown as ChannelController;
  const Page = () => {
    const voice = useRoomVoice(channel, "a", "me");
    return voice.playing.map(publication => createElement(ChannelAudio, {
      key: publication.sessionId, publicationId: publication.id, stream: streams.get(publication.id)!,
      voiceContext: voice.context, label: "Friend", onRendering: voice.reportRendering,
      onPlaybackObservation: channel.voicePlaybackObservation, ...voiceOutput(channel, publication),
    }));
  };
  const render = async () => {
    await act(() => dom.root.render(createElement(Page)));
    return Array.from(dom.container.getElementsByTagName("audio")) as unknown as HTMLAudioElement[];
  };
  try {
    const [audio] = await render();
    expect(audio).toMatchObject({ muted: false, volume: .4 });
    const members = state.voice.slice();
    state.voice[1].muted = true;
    state.voice[2].deafened = true;
    expect((await render())[0]).toBe(audio);
    expect.soft(audio.muted).toBe(true);
    expect(starts).toEqual([false]);
    state.voice[2].deafened = false;
    personal.muted = true;
    await render();
    expect(audio.muted).toBe(true);
    expect((audio.srcObject as MediaStream).getAudioTracks()[0]).toBe(tracks.get("voice-b"));
    expect(starts).toEqual([false, true]);
    personal.muted = false;
    await render();
    expect(audio).toMatchObject({ muted: false, volume: .4 });
    state.voice = state.voice.filter(member => member.roomId !== "b");
    await render();
    expect.soft(audio.muted).toBe(true);
    state.voice = state.voice.filter(member => member.sessionId !== "speaker");
    expect.soft(await render()).toHaveLength(0);
    expect.soft(audio.srcObject).toBeNull();
    state.voice = members;
    const [again] = await render();
    expect(again.muted).toBe(false);
    state.voice = members.filter(member => member.sessionId !== "listener");
    expect(await render()).toHaveLength(0);
    expect(again.srcObject).toBeNull();
    state.voice = members;
    personal.volume = 0;
    const [silent] = await render();
    expect(silent.muted).toBe(true);
    state.channel.rooms = [];
    state.subscriptions = [];
    state.voice = [];
    expect(await render()).toHaveLength(0);
    expect(silent.srcObject).toBeNull();
  } finally { await act(() => dom.root.unmount()); vi.unstubAllGlobals(); }
});

test("a saved mute holds before play and after replacing the selected live receiver", async () => {
  vi.stubGlobal("MediaStream", class {
    constructor(private audio: MediaStreamTrack[]) {}
    getAudioTracks() { return this.audio; }
  });
  const track = { readyState: "live" }, next = { readyState: "live" };
  const stream = { getAudioTracks: () => [track, next] } as unknown as MediaStream;
  const dom = mountReactDOM();
  const create = document.createElement.bind(document);
  const starts: [boolean, number][] = [];
  const audio = new EventTarget();
  document.createElement = (name: string) => Object.assign(create(name), name === "audio" ? {
    volume: 1, muted: false, paused: true, ended: false, pause() {},
    async play(this: HTMLAudioElement) { starts.push([this.muted, this.volume]); },
    addEventListener: audio.addEventListener.bind(audio), removeEventListener: audio.removeEventListener.bind(audio),
  } : {});
  const props = { publicationId: "voice", stream, muted: true, volume: .5, voiceContext: new VoicePlaybackContext(),
    label: "Friend", onRendering: vi.fn(), onPlaybackObservation: vi.fn() };
  try {
    await act(() => dom.root.render(createElement(ChannelAudio, props)));
    track.readyState = "ended";
    await act(() => dom.root.render(createElement(ChannelAudio, props)));
    expect(starts).toEqual([[true, .5], [true, .5]]);
  } finally { await act(() => dom.root.unmount()); vi.unstubAllGlobals(); }
});

test("an errored voice cannot stay playing without a pause event or recover on an old retry", async () => {
  vi.stubGlobal("MediaStream", class {
    constructor(private audio: MediaStreamTrack[]) {}
    addTrack(track: MediaStreamTrack) { this.audio.push(track); }
    removeTrack(track: MediaStreamTrack) { this.audio = this.audio.filter(other => other !== track); }
    getAudioTracks() { return this.audio; }
  });
  const dom = mountReactDOM();
  const create = document.createElement.bind(document), audio = new EventTarget();
  const play = vi.fn(async () => {}), load = vi.fn(function (this: object) { Object.assign(this, { error: null }); });
  document.createElement = (name: string) => Object.assign(create(name), name === "audio" ? {
    volume: 1, muted: false, error: null, paused: false, ended: false, pause() {}, load, play,
    addEventListener: audio.addEventListener.bind(audio), removeEventListener: audio.removeEventListener.bind(audio),
  } : {});
  const props = { publicationId: "voice", muted: true, volume: .37, voiceContext: new VoicePlaybackContext(),
    label: "Friend", onRendering: vi.fn(), onPlaybackObservation: vi.fn() };
  const open = () => act(() => dom.root.render(createElement(ChannelAudio, { ...props,
    stream: new MediaStream([{ readyState: "live" } as MediaStreamTrack]) })));
  try {
    await open();
    const node = dom.container.getElementsByTagName("audio")[0] as unknown as HTMLAudioElement;
    await act(() => { audio.dispatchEvent(new Event("playing")); });
    expect(props.onRendering.mock.lastCall?.[2]).toBe("playing");
    const breaks = () => act(() => { Object.assign(node, { error: { code: 3 } }); audio.dispatchEvent(new Event("error")); });
    // The voice starts again by itself once. When it breaks right away, it waits for the person.
    await breaks();
    expect(load).toHaveBeenCalledOnce();
    await breaks();
    const blocked = props.onRendering.mock.lastCall?.[2];
    expect(blocked.retry).toBeTypeOf("function");
    expect(load).toHaveBeenCalledOnce();
    await act(() => { blocked.retry(); });
    expect(load).toHaveBeenCalledTimes(2);
    expect(props.onRendering.mock.lastCall?.[2]).not.toBe("playing");
    expect(node).toMatchObject({ muted: true, volume: .37 });
    Object.assign(node, { error: null });
    await open();
    blocked.retry();
    expect(play).toHaveBeenCalledTimes(4);
  } finally { await act(() => dom.root.unmount()); vi.unstubAllGlobals(); }
});
