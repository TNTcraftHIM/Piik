import { expect, test, vi } from "vitest";
import { VoiceParticipation, type VoiceCapture, type VoiceSession } from "../src/client/channel/voice-participation";

vi.mock("../src/client/lib/debug", () => ({ debugOperation: () => () => {} }));
vi.mock("../src/client/channel/protocol", () => ({ can: () => true }));
vi.mock("../src/client/media/microphone-input", () => ({
  VOICE_INPUT_SAMPLE_RATE: 48000,
  MicrophoneInput: class {
    stream = { active: true, clone: () => ({ getAudioTracks: () => this.raw.getAudioTracks() }) };
    private raw: MediaStream;
    constructor(raw: MediaStream) { this.raw = raw; }
    configure() {}
    threshold() {}
    gate() {}
    volume() {}
    press() {}
    close() { this.raw.getTracks().forEach(track => track.stop()); }
  },
}));

test("a retained track ending while waiting for the writer keeps listening and releases the microphone", async () => {
  const track = Object.assign(new EventTarget(), { readyState: "live", stop: vi.fn() });
  const stop = vi.fn();
  const stream = { getTracks: () => [{ stop }], getAudioTracks: () => [track] };
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => stream } });
  vi.stubGlobal("AudioContext", class { async resume() {} });
  const local = new Map<string, VoiceCapture>();
  const request = vi.fn(async () => {});
  const publish = vi.fn(async (roomId, stream, microphone, id) => {
    local.set(id, { roomId, stream, microphone, admitted: true });
    return id;
  });
  const voice = new VoiceParticipation({
    local, request, publish, action: (_key: string, work: () => Promise<void>) => work(), lifetime: () => new AbortController().signal,
    preferences: () => ({ voiceInput: {}, voiceTransmission: { mode: "open" } }),
    view: () => ({ pending: new Set() }), snapshot: () => undefined, refresh: () => {},
  } as unknown as VoiceSession);
  try {
    await voice.join("room");
    voice.keepParticipation(undefined, "old", id => local.delete(id));
    track.readyState = "ended";
    track.dispatchEvent(new Event("ended"));
    expect(voice.pendingReadmission()).toEqual(["room"]);
    expect(stop).toHaveBeenCalledOnce();
    voice.readmitParticipation((_room, _signal, attempt) => attempt(() => true), error => { throw error; });
    await vi.waitFor(() => expect(voice.pendingReadmission()).toEqual([]));
    expect(request).toHaveBeenLastCalledWith({ type: "voice", roomId: "room", joined: true, muted: true, deafened: false }, expect.any(AbortSignal));
    expect(publish).toHaveBeenCalledOnce();
    expect(voice.joined("room")).toBe(true);
  } finally { voice.close(); vi.unstubAllGlobals(); }
});
