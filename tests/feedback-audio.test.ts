import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { playbackOutput } from "../src/client/media/playback-output";
import { afterEach, expect, test, vi } from "vitest";
import { ChannelFeedbackSounds } from "../src/client/channel/components/ChannelFeedbackSounds";
import { FEEDBACK_CUES, FeedbackAudio, feedbackCueGroup, scheduleFeedbackCue, type FeedbackSound } from "../src/client/channel/feedback-audio";
import { ChannelFeedback } from "../src/client/channel/channel-feedback";
import type { ChannelRemoteControlState } from "../src/client/channel/app-link";
import { validateCustomFeedbackClip } from "../src/client/channel/feedback-clip";
import { setCopy } from "../src/client/ui/copy";
import { REACTION_IDS, isThrow } from "../src/shared/room-interactions";

class OscillatorBoundary {
  type = "sine";
  frequency = { value: 440, setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() };
  connect = vi.fn();
  disconnect = vi.fn();
  start = vi.fn();
  stop = vi.fn();
  onended: (() => void) | null = null;
}

class GainBoundary {
  gain = { value: 1, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() };
  connect = vi.fn();
  disconnect = vi.fn();
}

class FilterBoundary {
  type = "lowpass";
  frequency = { value: 1000, setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() };
  Q = { value: 1, setValueAtTime: vi.fn() };
  connect = vi.fn();
  disconnect = vi.fn();
}

class DelayBoundary {
  delayTime = { value: 0, setValueAtTime: vi.fn() };
  connect = vi.fn();
  disconnect = vi.fn();
}

class AudioBoundary {
  static instances: AudioBoundary[] = [];
  sampleRate = 48000;
  state = "suspended";
  currentTime = 0;
  onstatechange: (() => void) | null = null;
  destination = {};
  oscillators: OscillatorBoundary[] = [];
  gains: GainBoundary[] = [];
  filters: FilterBoundary[] = [];
  delays: DelayBoundary[] = [];
  createdBuffers: { length: number; sampleRate: number; duration: number; data: Float32Array; getChannelData: () => Float32Array }[] = [];
  buffers: { buffer?: AudioBuffer; start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn>; onended?: () => void }[] = [];
  decodeAudioData = vi.fn(async (_bytes: ArrayBuffer) => ({ duration: .2 }) as AudioBuffer);
  resume = vi.fn(async () => { this.state = "running"; });
  suspend = vi.fn(async () => { this.state = "suspended"; this.onstatechange?.(); });
  close = vi.fn(async () => { this.state = "closed"; });
  constructor() { AudioBoundary.instances.push(this); }
  createBuffer(_channels: number, length: number, sampleRate: number) {
    const data = new Float32Array(length);
    const buffer = { length, sampleRate, duration: length / sampleRate, data, getChannelData: () => data };
    this.createdBuffers.push(buffer);
    return buffer;
  }
  createGain() {
    const gain = new GainBoundary();
    this.gains.push(gain);
    return gain;
  }
  createOscillator() {
    const oscillator = new OscillatorBoundary();
    this.oscillators.push(oscillator);
    return oscillator;
  }
  createBufferSource() {
    const source = { buffer: undefined as AudioBuffer | undefined, start: vi.fn(), stop: vi.fn(), connect: vi.fn(), disconnect: vi.fn() };
    this.buffers.push(source); return source;
  }
  createBiquadFilter() {
    const filter = new FilterBoundary();
    this.filters.push(filter);
    return filter;
  }
  createDelay(_maxDelayTime?: number) {
    const delay = new DelayBoundary();
    this.delays.push(delay);
    return delay;
  }
}

afterEach(() => { AudioBoundary.instances = []; vi.useRealTimers(); vi.unstubAllGlobals(); });

test("an unreadable feedback sound reports that the selected file could not be opened", async () => {
  const file = new File(["audio"], "clip.wav");
  Object.defineProperty(file, "arrayBuffer", { value: async () => { throw new DOMException("", "NotReadableError"); } });
  await expect(validateCustomFeedbackClip(file)).rejects.toThrow("feedback_clip_invalid");
});

test("feedback requires activation, bounds active sound and releases mute/close resources", async () => {
  const document = new EventTarget();
  vi.stubGlobal("document", document); vi.stubGlobal("AudioContext", AudioBoundary);
  const audio = new FeedbackAudio();
  audio.configure({ enabled: false, volume: 1 }); audio.play("message");
  expect(AudioBoundary.instances).toHaveLength(0);
  audio.configure({ enabled: true, volume: .5 }); audio.play("message");
  expect(AudioBoundary.instances).toHaveLength(0);
  document.dispatchEvent(new Event("pointerdown"));
  await Promise.resolve();
  const context = AudioBoundary.instances[0];
  audio.play("message"); audio.play("throw");
  // The message alone sounds: its tones and the short noise at their onset.
  expect(context.oscillators).toHaveLength(9);
  expect(context.buffers).toHaveLength(2);
  for (const node of [...context.oscillators, ...context.buffers]) node.onended?.();
  audio.play("throw");
  expect(context.buffers).toHaveLength(3);
  context.state = "suspended"; context.onstatechange?.();
  audio.play("message");
  expect(context.oscillators).toHaveLength(9);
  expect(context.buffers[2].stop).toHaveBeenCalledOnce();
  document.dispatchEvent(new Event("pointerdown")); await Promise.resolve();
  expect(context.state).toBe("running");
  expect(context.oscillators).toHaveLength(9);
  audio.configure({ enabled: true, volume: 0 });
  expect(context.close).toHaveBeenCalledOnce();
  document.dispatchEvent(new Event("pointerdown")); audio.play("message");
  expect(AudioBoundary.instances).toHaveLength(1);
  audio.configure({ enabled: true, volume: 1 });
  document.dispatchEvent(new Event("keydown")); await Promise.resolve();
  expect(AudioBoundary.instances).toHaveLength(2);
  audio.close();
  expect(AudioBoundary.instances[1].close).toHaveBeenCalledOnce();
});

test("a silent output rests and the next cue wakes it without a press", async () => {
  vi.useFakeTimers();
  const document = new EventTarget(), listen = vi.spyOn(document, "addEventListener");
  vi.stubGlobal("document", document); vi.stubGlobal("AudioContext", AudioBoundary);
  const audio = new FeedbackAudio();
  audio.configure({ enabled: true, volume: 1, muted: { throw: true } });
  document.dispatchEvent(new Event("pointerdown")); await vi.advanceTimersByTimeAsync(0);
  const context = AudioBoundary.instances[0];
  await vi.advanceTimersByTimeAsync(20_000);
  audio.play("message");
  await vi.advanceTimersByTimeAsync(29_000);
  expect(context.suspend).not.toHaveBeenCalled();
  for (const node of [...context.oscillators, ...context.buffers]) node.onended?.();
  listen.mockClear();
  await vi.advanceTimersByTimeAsync(1000);
  expect(context.suspend).toHaveBeenCalledOnce();
  audio.play("throw");
  audio.configure({ enabled: true, volume: .5, muted: { throw: true } });
  await vi.advanceTimersByTimeAsync(0);
  expect(context.state).toBe("suspended");
  expect(listen).not.toHaveBeenCalled();
  const before = context.oscillators.length;
  audio.play("message"); await vi.advanceTimersByTimeAsync(0);
  expect(context.oscillators.length).toBeGreaterThan(before);
  for (const node of [...context.oscillators, ...context.buffers]) node.onended?.();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(context.suspend).toHaveBeenCalledTimes(2);
  // An output that wakes late does not play what has passed.
  const late = context.oscillators.length;
  context.resume.mockImplementationOnce(() => new Promise<void>(resolve => setTimeout(() => { context.state = "running"; resolve(); }, 1500)));
  audio.play("message"); await vi.advanceTimersByTimeAsync(1500);
  expect(context.state).toBe("running"); expect(context.oscillators).toHaveLength(late);
  audio.close();
});

test("custom sound decoding cannot queue notifications or overwrite a replacement/closed owner", async () => {
  vi.stubGlobal("document", new EventTarget()); vi.stubGlobal("AudioContext", AudioBoundary);
  const audio = new FeedbackAudio(), first = { name: "first.wav", data: "YQ==" }, second = { name: "second.wav", data: "Yg==" };
  audio.configure({ enabled: true, volume: 1 }); audio.activate(); await Promise.resolve();
  const context = AudioBoundary.instances[0];
  let finishFirst!: (buffer: AudioBuffer) => void, finishSecond!: (buffer: AudioBuffer) => void;
  context.decodeAudioData.mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { finishSecond = resolve; }));
  audio.configure({ enabled: true, volume: 1, clips: { message: first } });
  audio.play("message"); audio.preview("message"); await Promise.resolve();
  expect(context.buffers).toHaveLength(0);
  audio.configure({ enabled: true, volume: 1, clips: { message: second } });
  const oldBuffer = { duration: .2 } as AudioBuffer, newBuffer = { duration: .3 } as AudioBuffer;
  finishFirst(oldBuffer); await Promise.resolve(); await Promise.resolve();
  expect(context.buffers).toHaveLength(0);
  finishSecond(newBuffer); await Promise.resolve(); await Promise.resolve();
  expect(context.buffers).toHaveLength(0);
  audio.play("message"); expect(context.buffers[0].buffer).toBe(newBuffer);
  audio.configure({ enabled: true, volume: 1, clips: { message: first } });
  expect(context.buffers[0].stop).toHaveBeenCalledOnce();
  audio.preview("message"); audio.close(); await Promise.resolve(); await Promise.resolve();
  expect(context.buffers).toHaveLength(1); expect(context.close).toHaveBeenCalledOnce();
});

test("a pending preview cannot play after mute and a later activation", async () => {
  vi.stubGlobal("document", new EventTarget()); vi.stubGlobal("AudioContext", AudioBoundary);
  const audio = new FeedbackAudio();
  audio.configure({ enabled: true, volume: 1 }); audio.activate();
  const first = AudioBoundary.instances[0];
  let resume!: () => void;
  first.resume.mockImplementation(() => new Promise<void>(resolve => { resume = resolve; }));
  audio.preview();
  audio.configure({ enabled: false, volume: 1 });
  audio.configure({ enabled: true, volume: 1 }); audio.activate();
  resume(); await Promise.resolve(); await Promise.resolve();
  expect(first.oscillators).toHaveLength(0);
  expect(AudioBoundary.instances[1].oscillators).toHaveLength(0);
  audio.play("message");
  expect(AudioBoundary.instances[1].oscillators).toHaveLength(9);
  audio.close();
});

test("suspension drops a pending preview while a new preview reuses the decoded sound", async () => {
  vi.stubGlobal("document", new EventTarget()); vi.stubGlobal("AudioContext", AudioBoundary);
  const audio = new FeedbackAudio();
  audio.configure({ enabled: true, volume: 1 }); audio.activate(); await Promise.resolve();
  const context = AudioBoundary.instances[0];
  let finishDecode!: (buffer: AudioBuffer) => void;
  context.decodeAudioData.mockImplementationOnce(() => new Promise(resolve => { finishDecode = resolve; }));
  audio.configure({ enabled: true, volume: 1, clips: { message: { name: "message.wav", data: "YQ==" } } });
  audio.preview("message"); await Promise.resolve();
  context.state = "suspended"; context.onstatechange?.();
  audio.activate(); await Promise.resolve();
  finishDecode({ duration: .2 } as AudioBuffer);
  await Promise.resolve(); await Promise.resolve();
  expect(context.buffers).toHaveLength(0);
  audio.preview("message");
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  expect(context.buffers).toHaveLength(1);
  expect(context.decodeAudioData).toHaveBeenCalledOnce();
  expect(AudioBoundary.instances).toHaveLength(1);
  audio.close();
});

test("muting a cue stops only that cue and cancels its pending preview", async () => {
  vi.stubGlobal("document", new EventTarget()); vi.stubGlobal("AudioContext", AudioBoundary);
  const audio = new FeedbackAudio();
  const prefs = { enabled: true, volume: .4 };
  audio.configure(prefs); audio.activate(); await Promise.resolve();
  const context = AudioBoundary.instances[0];
  audio.play("throw");
  const throwNode = context.buffers[0];
  audio.configure({ ...prefs, muted: { message: true } });
  expect(throwNode.stop).not.toHaveBeenCalled();
  audio.configure({ ...prefs, muted: { throw: true } });
  expect(throwNode.stop).toHaveBeenCalledOnce();
  audio.play("throw"); audio.preview("throw");
  audio.preview("message");
  audio.configure({ ...prefs, muted: { message: true } });
  audio.configure(prefs);
  await vi.waitFor(() => expect(context.resume).toHaveBeenCalledTimes(2));
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(context.oscillators).toHaveLength(0);
  expect(context.buffers).toHaveLength(1);
  audio.play("message");
  expect(context.oscillators).toHaveLength(9);
  audio.close();
});

test("replacing or leaving a settings preview releases only its own sound", async () => {
  vi.stubGlobal("AudioContext", AudioBoundary);
  const audio = new FeedbackAudio();
  const clips = { message: { name: "custom.wav", data: "YQ==" } };
  audio.configure({ enabled: true, volume: 1, clips });
  const first = audio.preview("message");
  const context = AudioBoundary.instances[0];
  await vi.waitFor(() => expect(context.buffers).toHaveLength(1));
  const second = audio.preview("throw");
  await vi.waitFor(() => expect(context.buffers).toHaveLength(2));
  expect(context.buffers[0].stop).toHaveBeenCalledOnce();
  first();
  expect(context.buffers[1].stop).not.toHaveBeenCalled();
  second();
  expect(context.buffers[1].stop).toHaveBeenCalledOnce();
  audio.play("message");
  second();
  expect(context.buffers[2].stop).not.toHaveBeenCalled();
  audio.close();
});

test("a preview survives a volume change but cannot start after leaving settings", async () => {
  vi.stubGlobal("AudioContext", AudioBoundary);
  const audio = new FeedbackAudio();
  const clips = { message: { name: "custom.wav", data: "YQ==" } };
  audio.configure({ enabled: true, volume: 1, clips });
  const stop = audio.preview("message");
  const context = AudioBoundary.instances[0];
  audio.configure({ enabled: true, volume: .5, clips: structuredClone(clips) });
  await vi.waitFor(() => expect(context.buffers).toHaveLength(1));
  stop();
  audio.preview("message")();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(context.buffers).toHaveLength(1);
  audio.close();
});

test("drops notifications until the selected output is ready", async () => {
  let complete: (() => void) | undefined;
  class DelayedContext extends AudioBoundary {
    setSinkId() { return complete ? Promise.resolve() : new Promise<void>(resolve => { complete = resolve; }); }
  }
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("AudioContext", DelayedContext);
  let release!: () => void;
  const blocker = playbackOutput.attach({ setSinkId: () => new Promise<void>(resolve => { release = resolve; }) } as unknown as HTMLMediaElement);
  const choosing = playbackOutput.choose("headphones");
  await vi.waitFor(() => expect(release).toBeDefined());
  const audio = new FeedbackAudio();
  try {
    audio.configure({ enabled: true, volume: 1 });
    audio.activate();
    await Promise.resolve();
    const { oscillators } = AudioBoundary.instances[0];
    audio.play("message");
    expect(oscillators).toHaveLength(0);
    release();
    await vi.waitFor(() => expect(complete).toBeDefined());
    complete!();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(oscillators).toHaveLength(0);
    audio.play("message");
    expect(oscillators[0].start).toHaveBeenCalledOnce();
  } finally { blocker(); release(); complete?.(); audio.close(); await choosing; await playbackOutput.choose(""); }
});

test("stops active feedback on a sink whose rollback failed until a new choice succeeds", async () => {
  let previousAvailable = true;
  let cueOutput = "";
  class OutputContext extends AudioBoundary {
    async setSinkId(id: string) {
      if (id === "headphones" && !previousAvailable) throw new DOMException("Unplugged", "NotFoundError");
      cueOutput = id;
    }
  }
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("AudioContext", OutputContext);
  const audio = new FeedbackAudio();
  audio.configure({ enabled: true, volume: 1, clips: { throw: { name: "throw.wav", data: "YQ==" } } });
  audio.activate();
  const stopOtherOutput = playbackOutput.attach({
    async setSinkId(id: string) {
      if (id === "alternate") {
        previousAvailable = false;
        throw new DOMException("Switch failed", "AbortError");
      }
    },
  } as unknown as HTMLMediaElement);
  try {
    const context = AudioBoundary.instances[0];
    await playbackOutput.choose("headphones");
    await vi.waitFor(() => expect(context.decodeAudioData).toHaveBeenCalledOnce());
    audio.play("throw");
    const active = context.buffers[0];
    expect(active.start).toHaveBeenCalledOnce();
    await expect(playbackOutput.choose("alternate")).rejects.toThrow("Switch failed");
    expect(playbackOutput.selected).toBe("headphones");
    expect(cueOutput).toBe("alternate");
    expect(active.stop).toHaveBeenCalledOnce();
    expect(context.close).not.toHaveBeenCalled();
    audio.play("message");
    expect(context.oscillators).toHaveLength(0);

    await playbackOutput.choose("working");
    expect(context.oscillators).toHaveLength(0);
    expect(context.buffers).toHaveLength(1);
    expect(cueOutput).toBe("working");
    audio.play("message");
    expect(context.oscillators).toHaveLength(9);
  } finally {
    stopOtherOutput();
    audio.close();
    await playbackOutput.choose("");
  }
});

test("synthesizes all 5 cue groups and every built-in sound with cached noise, LFO cleanup and leak-free teardown", () => {
  expect(FEEDBACK_CUES).toEqual(["message", "reaction", "throw", "voice", "remote"]);
  const reactionSounds = REACTION_IDS.filter(id => !isThrow(id)).map(id => `reaction-${id}` as const);
  expect(reactionSounds).toHaveLength(14);
  const allSounds: FeedbackSound[] = [
    "message", "message-soft", "message-mention",
    "throw", "throw-tomato", "throw-poop",
    "reaction", ...reactionSounds,
    "voice", "voice-join", "voice-leave", "voice-mute", "voice-unmute",
    "remote", "remote-request",
  ];
  for (const sound of allSounds) {
    const group = feedbackCueGroup(sound);
    expect(FEEDBACK_CUES).toContain(group);
    if (sound.startsWith("message")) expect(group).toBe("message");
    else if (sound.startsWith("throw")) expect(group).toBe("throw");
    else if (sound.startsWith("voice")) expect(group).toBe("voice");
    else if (sound.startsWith("remote")) expect(group).toBe("remote");
    else expect(group).toBe("reaction");
  }

  const context = new AudioBoundary();
  const destination = {} as AudioNode;
  for (const sound of allSounds) {
    const oscBefore = context.oscillators.length;
    const bufBefore = context.buffers.length;
    const gainBefore = context.gains.length;
    const filterBefore = context.filters.length;
    const ended = vi.fn();
    scheduleFeedbackCue(context as unknown as BaseAudioContext, sound, destination, ended);
    const addedOsc = context.oscillators.slice(oscBefore);
    const addedBuf = context.buffers.slice(bufBefore);
    const addedGain = context.gains.slice(gainBefore);
    const addedFilter = context.filters.slice(filterBefore);
    expect(addedOsc.length + addedBuf.length, sound).toBeGreaterThan(0);
    for (const source of [...addedOsc, ...addedBuf]) source.onended?.();
    expect(ended, sound).toHaveBeenCalledOnce();
    for (const node of [...addedOsc, ...addedBuf, ...addedGain, ...addedFilter]) {
      expect(node.disconnect, sound).toHaveBeenCalledOnce();
    }
  }
  // One lazily-cached deterministic noise buffer + two cached wet-foley PCM buffers (tomato, poop) per BaseAudioContext.
  expect(context.createdBuffers).toHaveLength(3);
  for (const created of context.createdBuffers) {
    expect(created.data.some(sample => sample !== 0)).toBe(true);
  }

  // Stopping early stops and disconnects every scheduled voice, vibrato LFO, filter, and gain node.
  const oscBefore = context.oscillators.length;
  const bufBefore = context.buffers.length;
  const gainBefore = context.gains.length;
  const filterBefore = context.filters.length;
  const ended = vi.fn();
  const stop = scheduleFeedbackCue(context as unknown as BaseAudioContext, "reaction-thumbsdown", destination, ended);
  stop();
  expect(ended).not.toHaveBeenCalled();
  for (const source of [...context.oscillators.slice(oscBefore), ...context.buffers.slice(bufBefore)]) {
    expect(source.stop).toHaveBeenCalled();
    expect(source.disconnect).toHaveBeenCalledOnce();
  }
  for (const node of [...context.gains.slice(gainBefore), ...context.filters.slice(filterBefore)]) {
    expect(node.disconnect).toHaveBeenCalledOnce();
  }

  // Cached distinct wet-foley buffers for tomato vs poop (zero extra buffer allocations on replay)
  // and Plan A voice cues (voice -> voice-join warm fifth, distinct from studio-switch unmute/mute).
  const createdBeforeReplay = context.createdBuffers.length;
  const tomatoBufIndex = context.buffers.length;
  scheduleFeedbackCue(context as unknown as BaseAudioContext, "throw-tomato", destination);
  const poopBufIndex = context.buffers.length;
  scheduleFeedbackCue(context as unknown as BaseAudioContext, "throw-poop", destination);
  expect(context.createdBuffers).toHaveLength(createdBeforeReplay);
  const tomatoBuffer = context.buffers[tomatoBufIndex]?.buffer as unknown as { length: number; data: Float32Array };
  const poopBuffer = context.buffers[poopBufIndex]?.buffer as unknown as { length: number; data: Float32Array };
  expect(tomatoBuffer).toBeDefined();
  expect(poopBuffer).toBeDefined();
  expect(tomatoBuffer).not.toBe(poopBuffer);
  expect(tomatoBuffer.length).toBe(Math.ceil(0.30 * 48000));
  expect(poopBuffer.length).toBe(Math.ceil(0.32 * 48000));

  const voicePreviewStart = context.oscillators.length;
  scheduleFeedbackCue(context as unknown as BaseAudioContext, "voice", destination);
  const voiceJoinStart = context.oscillators.length;
  scheduleFeedbackCue(context as unknown as BaseAudioContext, "voice-join", destination);
  const voiceLeaveStart = context.oscillators.length;
  scheduleFeedbackCue(context as unknown as BaseAudioContext, "voice-leave", destination);
  const voiceUnmuteStart = context.oscillators.length;
  scheduleFeedbackCue(context as unknown as BaseAudioContext, "voice-unmute", destination);
  const voiceMuteStart = context.oscillators.length;
  scheduleFeedbackCue(context as unknown as BaseAudioContext, "voice-mute", destination);
  expect(context.oscillators.slice(voicePreviewStart, voiceJoinStart).map(node => node.type)).toEqual(
    context.oscillators.slice(voiceJoinStart, voiceLeaveStart).map(node => node.type),
  );
  expect(context.oscillators.slice(voiceJoinStart, voiceLeaveStart)).toHaveLength(9);
  expect(context.oscillators.slice(voiceLeaveStart, voiceUnmuteStart)).toHaveLength(6);
  expect(context.oscillators.slice(voiceUnmuteStart, voiceMuteStart)).toHaveLength(4);
  expect(context.oscillators.slice(voiceMuteStart)).toHaveLength(4);
  expect(context.oscillators.slice(voiceUnmuteStart, voiceMuteStart)[0].type).toBe("sine");
  expect(context.oscillators.slice(voiceMuteStart)[0].type).toBe("triangle");
});

test("builds a 2-tap living-room warmth bus once per context, disconnects on close, bounds reactions and honors per-group overrides", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("AudioContext", AudioBoundary);
  const audio = new FeedbackAudio();
  audio.configure({ enabled: true, volume: 0.7 });
  audio.activate();
  await Promise.resolve();
  const context = AudioBoundary.instances[0];
  // 2-tap warmth bus created once on resume (2 lowpass filters + 2 delay taps).
  expect(context.delays).toHaveLength(2);
  expect(context.filters).toHaveLength(2);
  const busDelays = [...context.delays];
  const busFilters = [...context.filters];

  audio.play("reaction-heart");
  const afterHeart = context.oscillators.length;
  expect(afterHeart).toBeGreaterThan(0);
  for (const source of [...context.oscillators, ...context.buffers]) source.onended?.();

  // Rapid second reaction within 160 ms is dropped.
  vi.advanceTimersByTime(50);
  audio.play("reaction-star");
  expect(context.oscillators).toHaveLength(afterHeart);

  // After 160 ms cooldown, the next reaction plays.
  vi.advanceTimersByTime(120);
  audio.play("reaction-star");
  expect(context.oscillators.length).toBeGreaterThan(afterHeart);
  for (const source of [...context.oscillators, ...context.buffers]) source.onended?.();

  // Settings preview is never blocked by reaction cooldown.
  audio.preview("reaction");
  await Promise.resolve();
  await Promise.resolve();
  const afterPreview = context.oscillators.length;
  expect(afterPreview).toBeGreaterThan(afterHeart);
  for (const source of [...context.oscillators, ...context.buffers]) source.onended?.();

  // Muting voice stops an active voice sound and leaves other groups untouched.
  audio.play("voice-join");
  const voiceOsc = context.oscillators.at(-1)!;
  audio.configure({ enabled: true, volume: 0.7, muted: { voice: true } });
  expect(voiceOsc.stop).toHaveBeenCalledTimes(2);
  audio.play("voice-leave");
  expect(context.oscillators.at(-1)).toBe(voiceOsc);

  // Custom clip configured per group overrides every sound in that group.
  const voiceClip = { name: "voice.wav", data: "YQ==" };
  const reactionClip = { name: "react.wav", data: "Yg==" };
  const voiceBuffer = { duration: 0.15 } as AudioBuffer;
  const reactionBuffer = { duration: 0.2 } as AudioBuffer;
  context.decodeAudioData
    .mockResolvedValueOnce(reactionBuffer)
    .mockResolvedValueOnce(voiceBuffer);
  audio.configure({ enabled: true, volume: 0.7, clips: { reaction: reactionClip, voice: voiceClip } });
  await Promise.resolve();
  await Promise.resolve();

  const buffersBeforeCustom = context.buffers.length;
  audio.play("voice-mute");
  expect(context.buffers[buffersBeforeCustom]?.buffer).toBe(voiceBuffer);
  context.buffers[buffersBeforeCustom].onended?.();

  vi.advanceTimersByTime(200);
  audio.play("reaction-laugh");
  expect(context.buffers[buffersBeforeCustom + 1]?.buffer).toBe(reactionBuffer);
  audio.close();
  for (const node of [...busDelays, ...busFilters]) {
    expect(node.disconnect).toHaveBeenCalledOnce();
  }
});

test("ChannelFeedbackSounds renders all 5 cue groups at default 70% volume", () => {
  setCopy({ lang: "en" });
  const html = renderToStaticMarkup(createElement(ChannelFeedbackSounds, {
    channel: {
      feedbackSound: { enabled: true, volume: 0.7 },
      setFeedbackSound: vi.fn(),
      setFeedbackClip: vi.fn(),
      previewFeedbackSound: vi.fn(),
    },
  }));
  expect(html).toContain("70%");
  expect(html).toContain("Message alerts");
  expect(html).toContain("Reaction sounds");
  expect(html).toContain("Throw sounds");
  expect(html).toContain("Voice sounds");
  expect(html).toContain("Control request alerts");
});

test("a native request alert contains no presentation text, follows pending state and stays separate from sound", () => {
  const postMessage = vi.fn();
  const host = { piikNativeWindow: "integrated", ipc: { postMessage }, top: null as unknown };
  host.top = host;
  vi.stubGlobal("window", host);
  try {
    const feedback = new ChannelFeedback({
      closed: () => false,
      view: () => ({ feedbackSound: { enabled: false } }),
    } as never);
    const empty = new Map<string, ChannelRemoteControlState>();
    const pending = new Map<string, ChannelRemoteControlState>([["pub", {
      platform: "windows", mode: "ask", canSetStopShortcut: true,
      requests: [{ id: "peer:request", intent: "request", peerId: "peer", state: "pending" }],
    }]]);
    feedback.remoteControlsDelta(empty, pending);
    feedback.remoteControlsDelta(pending, new Map(pending));
    const copy = new Map(pending);
    copy.set("pub", { ...pending.get("pub")!, requests: [...pending.get("pub")!.requests] });
    feedback.remoteControlsDelta(pending, copy);
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(JSON.parse(postMessage.mock.calls[0][0])).toEqual({
      kind: "controlnotice", request: { publication: "pub", peer: "peer", intent: "request" },
    });
    feedback.remoteControlsDelta(pending, empty);
    expect(JSON.parse(postMessage.mock.calls[1][0])).toEqual({ kind: "controlnotice", request: null });
    host.piikNativeWindow = "system";
    feedback.remoteControlsDelta(empty, pending);
    expect(postMessage).toHaveBeenCalledTimes(2);
  } finally { vi.unstubAllGlobals(); }
});

test("ChannelFeedback.remoteControlsDelta plays once per newly pending (publicationId, requestId), ignores focus, and never replays retroactively", () => {
  const play = vi.spyOn(FeedbackAudio.prototype, "play").mockImplementation(() => {});
  let enabled = true;
  let closed = false;
  const feedback = new ChannelFeedback({
    view: () => ({ feedbackSound: { enabled, volume: 0.7 } }) as never,
    closed: () => closed,
    roomId: () => "friday",
    voiceJoined: () => false,
    messageAuthor: () => undefined,
    reactionUser: () => undefined,
    patch: () => {},
  });
  const stateOf = (...requests: ChannelRemoteControlState["requests"]): ChannelRemoteControlState => ({
    mode: "ask",
    platform: "windows",
    canSetStopShortcut: false,
    requests,
  });
  const mapOf = (entries: [string, ChannelRemoteControlState][]) => new Map(entries);
  const originalDocument = globalThis.document;
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { hidden: true, hasFocus: () => false },
  });
  try {
    const empty = mapOf([]);
    const req1Pending = mapOf([["pub-1", stateOf({ id: "bo:req-1", intent: "req-1", peerId: "bo", state: "pending" })]]);
    const req1Active = mapOf([["pub-1", stateOf({ id: "bo:req-1", intent: "req-1", peerId: "bo", state: "active" })]]);
    const reqActiveOnly = mapOf([["pub-1", stateOf({ id: "dora:req-active", intent: "req-active", peerId: "dora", state: "active" })]]);
    const secondPub = mapOf([
      ["pub-1", stateOf({ id: "bo:req-1", intent: "req-1", peerId: "bo", state: "pending" })],
      ["pub-2", stateOf({ id: "bo:req-1", intent: "req-1", peerId: "bo", state: "pending" })],
    ]);
    const reqMuted = mapOf([["pub-1", stateOf({ id: "bo:req-muted", intent: "req-muted", peerId: "bo", state: "pending" })]]);

    // Plays once while backgrounded/hidden.
    feedback.remoteControlsDelta(empty, req1Pending);
    expect(play).toHaveBeenCalledTimes(1);
    expect(play).toHaveBeenLastCalledWith("remote-request");

    // Repeated state update with same pending request does not replay.
    feedback.remoteControlsDelta(req1Pending, req1Pending);
    expect(play).toHaveBeenCalledTimes(1);

    // Transitioning to active or withdrawing does not replay.
    feedback.remoteControlsDelta(req1Pending, req1Active);
    feedback.remoteControlsDelta(req1Active, empty);
    expect(play).toHaveBeenCalledTimes(1);

    // Already-active arrival does not ring.
    feedback.remoteControlsDelta(empty, reqActiveOnly);
    expect(play).toHaveBeenCalledTimes(1);

    // Same requestId on a second publicationId rings independently.
    feedback.remoteControlsDelta(req1Pending, secondPub);
    expect(play).toHaveBeenCalledTimes(2);

    // New request arriving while disabled does not ring, and unchanged state after re-enabling does not replay.
    enabled = false;
    feedback.remoteControlsDelta(empty, reqMuted);
    expect(play).toHaveBeenCalledTimes(2);
    enabled = true;
    feedback.remoteControlsDelta(reqMuted, reqMuted);
    expect(play).toHaveBeenCalledTimes(2);

    // Stopping a share and receiving a fresh pending request with the same ID plays again.
    feedback.remoteControlsDelta(reqMuted, empty);
    feedback.remoteControlsDelta(empty, reqMuted);
    expect(play).toHaveBeenCalledTimes(3);

    // close() guards playback.
    closed = true;
    feedback.close();
    feedback.remoteControlsDelta(empty, req1Pending);
    expect(play).toHaveBeenCalledTimes(3);
  } finally {
    play.mockRestore();
    if (originalDocument === undefined) delete (globalThis as { document?: Document }).document;
    else Object.defineProperty(globalThis, "document", { configurable: true, value: originalDocument });
  }
});
