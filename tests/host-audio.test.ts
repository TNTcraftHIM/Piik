import { afterEach, expect, test, vi } from "vitest";
import { HostAudio } from "../src/client/media/host-audio";
import { captureBrowserSource, QUALITY_PROFILES } from "../src/client/media/quality";

class Track extends EventTarget {
  enabled = true;
  readyState = "live";
  onended: (() => void) | null = null;
  constructor(readonly kind: string) { super(); }
  stop = vi.fn(() => { this.readyState = "ended"; });
}
class Stream {
  constructor(private tracks: Track[]) {}
  getTracks() { return this.tracks; }
  getAudioTracks() { return this.tracks.filter((track) => track.kind === "audio"); }
  getVideoTracks() { return this.tracks.filter((track) => track.kind === "video"); }
}
const media = (...tracks: Track[]) => new Stream(tracks) as unknown as MediaStream;

function setup() {
  const getUserMedia = vi.fn();
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  return { getUserMedia };
}
afterEach(() => vi.unstubAllGlobals());

class AudioNode {
  connect = vi.fn();
  disconnect = vi.fn();
}
class Context {
  currentTime = 0;
  state = "running";
  close = vi.fn(async () => { this.state = "closed"; });
  resume = vi.fn(async () => {});
  createMediaStreamDestination() { return Object.assign(new AudioNode(), { stream: media(new Track("audio")) }); }
  createMediaStreamSource = vi.fn(() => new AudioNode());
  createGain = vi.fn(() => Object.assign(new AudioNode(), { gain: { value: 1, setTargetAtTime: vi.fn() } }));
  createAnalyser() { return Object.assign(new AudioNode(), { fftSize: 256, getFloatTimeDomainData: vi.fn() }); }
}
function mixerSetup() {
  const { getUserMedia } = setup();
  const contexts: Context[] = [];
  vi.stubGlobal("AudioContext", class extends Context { constructor() { super(); contexts.push(this); } });
  vi.stubGlobal("MediaStream", Stream);
  return { getUserMedia, contexts };
}

test.each([true, false])("a suspended mixer preserves the granted window (source sound %s)", async sound => {
  mixerSetup();
  const context = new Context();
  context.state = "suspended";
  context.resume.mockImplementation(() => new Promise<void>(() => {}));
  vi.stubGlobal("AudioContext", class { constructor() { return context; } });
  const source = media(new Track("video"), ...(sound ? [new Track("audio")] : []));
  const audio = new HostAudio(source);
  expect(audio.start()).toBe(source);
  expect(context.close).toHaveBeenCalledOnce();
  expect(source.getTracks().every(track => track.readyState === "live")).toBe(true);
  audio.dispose();
});

test("failed optional mixing preserves source sharing and retires its partial graph", async () => {
  const { getUserMedia } = mixerSetup();
  const context = new Context();
  context.createGain.mockImplementation(() => { throw new Error("Audio unavailable"); });
  vi.stubGlobal("AudioContext", class { constructor() { return context; } });
  const destination = vi.spyOn(context, "createMediaStreamDestination");
  const video = new Track("video"), sound = new Track("audio"), source = media(video, sound);
  const audio = new HostAudio(source);
  expect(await audio.start()).toBe(source);
  expect(audio.outputGainAvailable).toBe(false);
  expect(audio.audioAvailable).toBe(true);
  expect(video.stop).not.toHaveBeenCalled(); expect(sound.stop).not.toHaveBeenCalled();
  expect(destination.mock.results[0]!.value.stream.getAudioTracks()[0].readyState).toBe("ended");
  expect(context.close).toHaveBeenCalledOnce();
  await expect(audio.setMicrophone(true, { deviceId: "", volume: 1, voiceProcessing: true })).rejects.toThrow("Shared audio is unavailable");
  expect(getUserMedia).not.toHaveBeenCalled();
  const nextSound = new Track("audio"), replacement = media(video, nextSound);
  expect(audio.attach(replacement)).toBe(replacement);
  expect(sound.stop).toHaveBeenCalledOnce();
  audio.dispose();
  expect(nextSound.stop).toHaveBeenCalledOnce(); expect(video.stop).not.toHaveBeenCalled();
});

test("commentary and source replacement retain one published output and retire their own inputs", async () => {
  const { getUserMedia, contexts } = mixerSetup();
  const microphone = new Track("audio"), nextMic = new Track("audio"), video = new Track("video"), sound = new Track("audio");
  const changed = vi.fn();
  const audio = new HostAudio(media(video, sound), "browser", changed);
  const output = await audio.start(), outputTrack = output.getAudioTracks()[0];
  expect(audio.outputGainAvailable).toBe(true);
  expect(outputTrack!.contentHint).toBe("music");
  audio.setVolume(.5);
  expect(contexts[0]!.createGain.mock.results[0]!.value.gain.setTargetAtTime).toHaveBeenCalledWith(.5, 0, .01);
  getUserMedia.mockResolvedValueOnce(media(microphone));
  await audio.setMicrophone(true, { deviceId: "headset", volume: 1, voiceProcessing: true });
  expect(getUserMedia).toHaveBeenCalledWith({ audio: expect.objectContaining({ deviceId: { exact: "headset" }, echoCancellation: true }), video: false });
  const nextVideo = new Track("video");
  const replacement = audio.attach(media(nextVideo), "camera");
  expect(replacement.getAudioTracks()[0]).toBe(outputTrack);
  expect(replacement.getVideoTracks()[0]).toBe(nextVideo);
  expect(audio.sourceAudioAvailable).toBe(false);
  expect(audio.audioAvailable).toBe(true);
  expect(sound.stop).toHaveBeenCalledOnce();
  getUserMedia.mockRejectedValueOnce(new Error("Device unavailable"));
  await expect(audio.setMicrophone(true, { deviceId: "missing", volume: 1, voiceProcessing: true })).rejects.toThrow("Device unavailable");
  expect(audio.audioAvailable).toBe(true);
  expect(microphone.stop).not.toHaveBeenCalled();
  getUserMedia.mockResolvedValueOnce(media(nextMic));
  changed.mockClear();
  await audio.setMicrophone(true, { deviceId: "other", volume: .5, voiceProcessing: false });
  expect(changed).toHaveBeenCalledExactlyOnceWith(true);
  expect(microphone.stop).toHaveBeenCalledOnce();
  expect(outputTrack.readyState).toBe("live");
  await audio.setMicrophone(false, { deviceId: "", volume: 1, voiceProcessing: true });
  expect(nextMic.stop).toHaveBeenCalledOnce();
  expect(changed).toHaveBeenLastCalledWith(false);
  expect(contexts[0]!.close).not.toHaveBeenCalled();
  audio.dispose();
  expect(outputTrack.readyState).toBe("ended");
  expect(contexts.every(context => context.state === "closed")).toBe(true);
  expect(nextVideo.stop).not.toHaveBeenCalled();
});

test("unplugging the old commentary microphone preserves the pending device switch", async () => {
  const { getUserMedia } = mixerSetup();
  const oldMic = new Track("audio"), newMic = new Track("audio");
  const audio = new HostAudio(media(new Track("video")));
  audio.start();
  const settings = { deviceId: "headset", volume: 1, voiceProcessing: true };
  getUserMedia.mockResolvedValueOnce(media(oldMic));
  await audio.setMicrophone(true, settings);
  let grant!: (stream: MediaStream) => void;
  getUserMedia.mockReturnValueOnce(new Promise<MediaStream>(resolve => { grant = resolve; }));
  const switching = audio.setMicrophone(true, { ...settings, deviceId: "desk" });
  oldMic.readyState = "ended";
  oldMic.onended!();
  expect(audio.microphoneEnabled).toBe(false);
  grant(media(newMic));
  await switching;
  expect(audio.microphoneEnabled).toBe(true);
  expect(newMic.readyState).toBe("live");
  audio.dispose();
  expect(newMic.stop).toHaveBeenCalledOnce();
});

test("ending a share retires microphone permission completed after disposal", async () => {
  const { getUserMedia, contexts } = mixerSetup();
  let complete!: (stream: MediaStream) => void;
  getUserMedia.mockReturnValue(new Promise<MediaStream>(resolve => { complete = resolve; }));
  const microphone = new Track("audio"), available = vi.fn();
  const audio = new HostAudio(media(new Track("video")), "browser", available);
  await audio.start();
  const pending = audio.setMicrophone(true, { deviceId: "", volume: 1, voiceProcessing: true });
  expect(getUserMedia).toHaveBeenCalledOnce();
  audio.dispose();
  await pending;
  expect(contexts.every(context => context.state === "closed")).toBe(true);
  complete(media(microphone));
  await Promise.resolve();
  expect(microphone.stop).toHaveBeenCalledOnce();
  expect(available).not.toHaveBeenCalledWith(true);
  expect(contexts.every(context => context.state === "closed")).toBe(true);
});

test("turning commentary off releases a granted microphone while the mixer is still resuming", async () => {
  const { getUserMedia, contexts } = mixerSetup();
  const microphone = new Track("audio");
  getUserMedia.mockResolvedValue(media(microphone));
  const audio = new HostAudio(media(new Track("video")));
  audio.start();
  contexts[0]!.resume.mockImplementation(() => new Promise<void>(() => {}));
  const settings = { deviceId: "", volume: 1, voiceProcessing: true };
  const pending = audio.setMicrophone(true, settings);
  await new Promise(resolve => setTimeout(resolve, 0));
  await audio.setMicrophone(false, settings);
  await vi.waitFor(() => expect(microphone.stop).toHaveBeenCalledOnce());
  await pending;
  expect(audio.microphoneEnabled).toBe(false);
  expect(contexts[1]!.close).toHaveBeenCalledOnce();
  audio.dispose();
});

test("source-audio availability follows live input and replacement without owning video or room voice", () => {
  const video = new Track("video"), sound = new Track("audio"), next = new Track("audio");
  const changed = vi.fn(), audio = new HostAudio(media(video, sound), "browser", changed);
  expect(audio.audioAvailable).toBe(true);
  sound.stop(); sound.dispatchEvent(new Event("ended"));
  expect(changed).toHaveBeenLastCalledWith(false);
  const replacement = media(video, next);
  expect(audio.attach(replacement, "camera")).toBe(replacement);
  expect(audio.sourceStream).toBe(replacement);
  expect(audio.sourceKind).toBe("camera");
  expect(changed).toHaveBeenLastCalledWith(true);
  next.enabled = false;
  expect(audio.audioAvailable).toBe(true);
  audio.dispose(); changed.mockClear();
  expect(next.stop).toHaveBeenCalledOnce();
  expect(video.stop).not.toHaveBeenCalled();
  next.dispatchEvent(new Event("ended"));
  expect(changed).not.toHaveBeenCalled();
});

test("camera is a bounded video source and never implicitly requests a microphone", async () => {
  const { getUserMedia } = setup();
  const video = new Track("video");
  const source = media(video);
  getUserMedia.mockResolvedValue(source);
  expect(await captureBrowserSource(QUALITY_PROFILES["1080p30"], "camera")).toBe(source);
  expect(getUserMedia).toHaveBeenCalledWith({ audio: false, video: {
    resizeMode: { exact: "none" },
    facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 },
    frameRate: { ideal: 30, max: 30 },
  } });
});

test("camera selection requests one exact device without microphone permission", async () => {
  const { getUserMedia } = setup();
  getUserMedia.mockResolvedValue(media(new Track("video")));
  await captureBrowserSource(QUALITY_PROFILES["1080p30"], "camera", "front-camera");
  expect(getUserMedia).toHaveBeenCalledWith({ audio: false, video: expect.objectContaining({ deviceId: { exact: "front-camera" } }) });
  expect(getUserMedia.mock.calls[0][0].video).toHaveProperty("resizeMode", { exact: "none" });
  expect(getUserMedia.mock.calls[0][0].video).not.toHaveProperty("facingMode");
});

test("reports a live microphone device AbortError and preserves caller cancellation reasons", async () => {
  const { acquireUserMedia } = await import("../src/client/media/capture-stream");
  const failure = new DOMException("Device could not start", "AbortError");
  const getUserMedia = vi.fn(async () => { throw failure; });
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  try {
    await expect(acquireUserMedia({ audio: true }, new AbortController().signal))
      .rejects.toMatchObject({ message: "microphone_unavailable", cause: failure });
    await expect(acquireUserMedia({ video: true })).rejects.toMatchObject({ message: "capture_unavailable", cause: failure });
    getUserMedia.mockRejectedValueOnce(new DOMException("Requested device not found", "NotFoundError"));
    await expect(acquireUserMedia({ audio: true })).rejects.toThrow("microphone_not_found");
    for (const name of ["AbortError", "TimeoutError"]) {
      const reason = new DOMException("Retired request", name);
      const controller = new AbortController();
      const pending = acquireUserMedia({ audio: true }, controller.signal);
      controller.abort(reason);
      await expect(pending).rejects.toBe(reason);
    }
  } finally { vi.unstubAllGlobals(); }
});
