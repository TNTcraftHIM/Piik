import type { ReactionId } from "../../shared/room-interactions";
import { playbackOutput } from "../media/playback-output";
import { feedbackClipBytes, type FeedbackClip } from "./feedback-clip";

export const FEEDBACK_CUES = ["message", "reaction", "throw", "voice", "remote"] as const;
export type FeedbackCue = typeof FEEDBACK_CUES[number];
export type FeedbackSound =
  | "message" | "message-soft" | "message-mention"
  | "throw" | "throw-tomato" | "throw-poop"
  | "reaction" | `reaction-${Exclude<ReactionId, "tomato" | "poop">}`
  | "voice" | "voice-join" | "voice-leave" | "voice-mute" | "voice-unmute"
  | "remote" | "remote-request";
export type FeedbackClips = Partial<Record<FeedbackCue, FeedbackClip>>;

type ResolvedFeedbackSound = Exclude<FeedbackSound, "reaction" | "throw" | "voice" | "remote">;
type FoleySound = "throw-tomato" | "throw-poop";
type PitchPoint = readonly [number, number];
type FilterSpec = { type: "lowpass" | "bandpass" | "highpass"; freq?: number; from?: number; to?: number; q?: number };
interface ScheduledVoice { source: AudioScheduledSourceNode; nodes: AudioNode[]; done: boolean }

const REACTION_COOLDOWN_MS = 160;
const NOISE_BUFFER_SECONDS = 0.6;
const noiseBuffers = new WeakMap<BaseAudioContext, AudioBuffer>();
const foleyBuffers = new WeakMap<BaseAudioContext, Map<FoleySound, AudioBuffer>>();

export function feedbackCueGroup(sound: FeedbackSound): FeedbackCue {
  if (sound === "message" || sound.startsWith("message-")) return "message";
  if (sound === "throw" || sound.startsWith("throw-")) return "throw";
  if (sound === "voice" || sound.startsWith("voice-")) return "voice";
  if (sound === "remote" || sound.startsWith("remote-")) return "remote";
  return "reaction";
}

function resolveSound(sound: FeedbackSound): ResolvedFeedbackSound {
  if (sound === "reaction") return "reaction-party";
  if (sound === "throw") return "throw-tomato";
  if (sound === "voice") return "voice-join";
  if (sound === "remote") return "remote-request";
  return sound;
}

function getNoiseBuffer(context: BaseAudioContext): AudioBuffer {
  const cached = noiseBuffers.get(context);
  if (cached) return cached;
  const length = Math.ceil(context.sampleRate * NOISE_BUFFER_SECONDS);
  const buffer = context.createBuffer(1, length, context.sampleRate);
  const data = buffer.getChannelData(0);
  let state = 1337 >>> 0;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    data[i] = (state / 0xffffffff) * 2 - 1;
  }
  noiseBuffers.set(context, buffer);
  return buffer;
}

/** Deterministic physical wet-foley PCM buffers, lazily cached per AudioContext. */
function getFoleyBuffer(context: BaseAudioContext, key: FoleySound): AudioBuffer {
  let cache = foleyBuffers.get(context);
  if (!cache) {
    cache = new Map();
    foleyBuffers.set(context, cache);
  }
  const existing = cache.get(key);
  if (existing) return existing;

  const SR = context.sampleRate;
  const makeRng = (seed: number) => {
    let s = seed >>> 0;
    return () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 0xffffffff;
    };
  };
  const makePink = (sec: number, seed: number) => {
    const rng = makeRng(seed);
    const n = Math.ceil(sec * SR);
    const out = new Float32Array(n);
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    for (let i = 0; i < n; i++) {
      const w = rng() * 2 - 1;
      b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759;
      b2 = 0.96900 * b2 + w * 0.1538520; b3 = 0.86650 * b3 + w * 0.3104856;
      b4 = 0.55000 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.0168980;
      out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.25;
      b6 = w * 0.115926;
    }
    return out;
  };
  const norm = (arr: Float32Array, pk = 1.0) => {
    let mx = 0;
    for (let i = 0; i < arr.length; i++) mx = Math.max(mx, Math.abs(arr[i]));
    if (mx > 1e-6) { const g = pk / mx; for (let i = 0; i < arr.length; i++) arr[i] *= g; }
    return arr;
  };
  const biquad = (inp: Float32Array, type: "lowpass" | "bandpass", f0: number, f1: number, q: number) => {
    const out = new Float32Array(inp.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    const n = Math.max(1, inp.length - 1);
    for (let i = 0; i < inp.length; i++) {
      const freq = f0 === f1 ? f0 : f0 * Math.pow(f1 / f0, i / n);
      const w0 = 2 * Math.PI * Math.min(Math.max(30, freq), SR * 0.45) / SR;
      const cw = Math.cos(w0), sw = Math.sin(w0), a = sw / (2 * Math.max(0.05, q));
      let b0: number, b1: number, b2: number, a0: number, a1: number, a2: number;
      if (type === "lowpass") { b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = (1 - cw) / 2; a0 = 1 + a; a1 = -2 * cw; a2 = 1 - a; }
      else { b0 = a; b1 = 0; b2 = -a; a0 = 1 + a; a1 = -2 * cw; a2 = 1 - a; }
      const x0 = inp[i], y0 = (b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
      out[i] = y0; x2 = x1; x1 = x0; y2 = y1; y1 = y0;
    }
    return out;
  };
  const mix = (dst: Float32Array, src: Float32Array, at: number, g = 1) => {
    const s = Math.floor(at * SR);
    for (let i = 0; i < src.length && s + i < dst.length; i++) dst[s + i] += src[i] * g;
  };
  const wetNoise = ({ dur, fStart, fEnd, q, atk, drive, seed }: {
    dur: number; fStart: number; fEnd: number; q: number; atk: number; drive: number; seed: number;
  }) => {
    const raw = makePink(dur, seed);
    const aS = Math.max(1, Math.floor(atk * SR));
    for (let i = 0; i < raw.length; i++) raw[i] *= i < aS ? i / aS : Math.pow(0.002, (i - aS) / Math.max(1, raw.length - aS));
    const f = biquad(raw, "bandpass", fStart, fEnd, q);
    for (let i = 0; i < f.length; i++) f[i] = Math.tanh(f[i] * drive);
    return norm(f, 1.0);
  };
  const thump = ({ dur, from, to }: { dur: number; from: number; to: number }) => {
    const len = Math.ceil(dur * SR), out = new Float32Array(len);
    let ph = 0;
    for (let i = 0; i < len; i++) {
      ph += (2 * Math.PI * (from * Math.pow(to / from, i / len))) / SR;
      out[i] = Math.tanh(Math.sin(ph) * 1.35) * (i < 48 ? i / 48 : Math.pow(0.001, (i - 48) / Math.max(1, len - 48)));
    }
    return norm(out, 1.0);
  };
  const juicySplash = ({ dur, count, fMin, fMax, q, seed }: {
    dur: number; count: number; fMin: number; fMax: number; q: number; seed: number;
  }) => {
    const rng = makeRng(seed), out = new Float32Array(Math.ceil((dur + 0.04) * SR));
    for (let k = 0; k < count; k++) {
      const t = Math.pow(rng(), 1.55) * dur, dDur = 0.009 + rng() * 0.018;
      const f0 = fMin * Math.pow(fMax / fMin, rng());
      const f1 = f0 * (rng() > 0.35 ? 1.3 + rng() * 0.5 : 0.55 + rng() * 0.25);
      const raw = makePink(dDur, seed + k * 37), len = raw.length, aS = Math.max(24, Math.floor(len * 0.14));
      for (let i = 0; i < len; i++) raw[i] *= i < aS ? i / aS : Math.pow(0.01, (i - aS) / Math.max(1, len - aS));
      mix(out, norm(biquad(raw, "bandpass", f0, f1, q + rng() * 2.5), 1.0), t, (0.32 + 0.68 * rng()) * Math.pow(0.24, t / Math.max(0.01, dur)));
    }
    return norm(out, 1.0);
  };
  const wetPop = ({ dur, from, to }: { dur: number; from: number; to: number }) => {
    const len = Math.ceil(dur * SR), out = new Float32Array(len);
    let ph = 0;
    for (let i = 0; i < len; i++) {
      const u = i / len;
      ph += (2 * Math.PI * (from * Math.pow(to / from, u))) / SR;
      out[i] = Math.sin(ph) * Math.sin(Math.PI * Math.pow(u, 0.65)) * Math.pow(0.03, u);
    }
    return out;
  };

  let data: Float32Array, lp: number;
  if (key === "throw-tomato") {
    lp = 3700;
    data = new Float32Array(Math.ceil(0.30 * SR));
    mix(data, thump({ dur: 0.052, from: 190, to: 68 }), 0, 0.44);
    mix(data, wetNoise({ dur: 0.036, fStart: 2700, fEnd: 1150, q: 0.95, atk: 0.001, drive: 1.9, seed: 601 }), 0, 0.88);
    mix(data, wetNoise({ dur: 0.145, fStart: 1950, fEnd: 620, q: 1.5, atk: 0.004, drive: 1.7, seed: 603 }), 0.006, 0.68);
    mix(data, juicySplash({ dur: 0.195, count: 32, fMin: 720, fMax: 3500, q: 4.4, seed: 607 }), 0.005, 0.82);
    mix(data, wetPop({ dur: 0.032, from: 420, to: 920 }), 0.035, 0.19);
    mix(data, wetPop({ dur: 0.036, from: 350, to: 760 }), 0.095, 0.14);
  } else {
    lp = 3050;
    data = new Float32Array(Math.ceil(0.32 * SR));
    mix(data, thump({ dur: 0.042, from: 205, to: 96 }), 0, 0.42);
    mix(data, wetNoise({ dur: 0.044, fStart: 780, fEnd: 1850, q: 2.1, atk: 0.002, drive: 1.7, seed: 801 }), 0, 0.56);
    mix(data, wetPop({ dur: 0.038, from: 210, to: 520 }), 0.004, 0.24);
    mix(data, thump({ dur: 0.068, from: 162, to: 46 }), 0.050, 0.62);
    mix(data, wetNoise({ dur: 0.042, fStart: 2150, fEnd: 850, q: 1.0, atk: 0.0015, drive: 2.0, seed: 803 }), 0.050, 0.88);
    mix(data, wetNoise({ dur: 0.165, fStart: 1380, fEnd: 390, q: 1.8, atk: 0.005, drive: 1.85, seed: 807 }), 0.058, 0.72);
    mix(data, juicySplash({ dur: 0.195, count: 25, fMin: 460, fMax: 2300, q: 4.5, seed: 811 }), 0.056, 0.74);
    mix(data, wetPop({ dur: 0.042, from: 230, to: 560 }), 0.095, 0.28);
  }

  const finalPcm = norm(biquad(data, "lowpass", lp, lp * 0.85, 0.72), 0.72);
  const buffer = context.createBuffer(1, finalPcm.length, SR);
  buffer.getChannelData(0).set(finalPcm);
  cache.set(key, buffer);
  return buffer;
}

/** Synthesized living-room cues, played only to this browser's output. */
export function scheduleFeedbackCue(context: BaseAudioContext, sound: FeedbackSound, destination: AudioNode, ended: () => void = () => {}): () => void {
  const t0 = context.currentTime + 0.005;
  const maxFilterFreq = context.sampleRate * 0.45;
  const noiseBuffer = getNoiseBuffer(context);
  const voices: ScheduledVoice[] = [];
  let remaining = 0;
  let stopped = false;

  const track = (source: AudioScheduledSourceNode, nodes: AudioNode[], primary = true) => {
    const voice: ScheduledVoice = { source, nodes, done: false };
    voices.push(voice);
    if (primary) remaining++;
    source.onended = () => {
      if (voice.done) return;
      voice.done = true;
      for (const node of voice.nodes) node.disconnect();
      if (primary && --remaining === 0 && !stopped) ended();
    };
  };

  const makeFilter = (spec: FilterSpec, at: number, dur: number): BiquadFilterNode => {
    const filter = context.createBiquadFilter();
    filter.type = spec.type;
    filter.Q.setValueAtTime(Math.max(0.01, spec.q ?? 1), t0 + at);
    const fStart = Math.min(maxFilterFreq, Math.max(30, spec.from ?? spec.freq ?? 1400));
    const fEnd = Math.min(maxFilterFreq, Math.max(30, spec.to ?? fStart));
    filter.frequency.setValueAtTime(fStart, t0 + at);
    if (fEnd !== fStart) filter.frequency.exponentialRampToValueAtTime(fEnd, t0 + at + dur);
    return filter;
  };

  const tone = ({ type = "sine", at = 0, dur = 0.1, pts, from, to, peak = 0.16, attack = 0.005, hold = 0, filter, vibHz = 0, vibDepth = 0 }: {
    type?: OscillatorType; at?: number; dur?: number; pts?: readonly PitchPoint[]; from?: number; to?: number;
    peak?: number; attack?: number; hold?: number; filter?: FilterSpec; vibHz?: number; vibDepth?: number;
  }) => {
    const osc = context.createOscillator();
    const gain = context.createGain();
    osc.type = type;
    const curve: readonly PitchPoint[] = pts ?? [[0, from ?? 440], [1, to ?? from ?? 440]];
    osc.frequency.setValueAtTime(Math.max(20, curve[0][1]), t0 + at);
    for (let k = 1; k < curve.length; k++) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, curve[k][1]), t0 + at + Math.max(0.001, curve[k][0] * dur));
    }
    if (vibHz > 0) {
      const lfo = context.createOscillator();
      const lfoGain = context.createGain();
      lfo.frequency.setValueAtTime(vibHz, t0 + at);
      lfoGain.gain.setValueAtTime(curve[0][1] * vibDepth, t0 + at);
      lfo.connect(lfoGain);
      lfoGain.connect(osc.frequency);
      track(lfo, [lfo, lfoGain], false);
      lfo.start(t0 + at);
      lfo.stop(t0 + at + dur + 0.02);
    }
    gain.gain.setValueAtTime(0.00001, t0 + at);
    gain.gain.linearRampToValueAtTime(peak, t0 + at + attack);
    if (hold > 0) gain.gain.setValueAtTime(peak, t0 + at + attack + hold);
    gain.gain.exponentialRampToValueAtTime(0.00008, t0 + at + dur);
    const nodes: AudioNode[] = [osc, gain];
    if (filter) {
      const biquad = makeFilter(filter, at, dur);
      osc.connect(biquad);
      biquad.connect(gain);
      nodes.push(biquad);
    } else {
      osc.connect(gain);
    }
    gain.connect(destination);
    track(osc, nodes, true);
    osc.start(t0 + at);
    osc.stop(t0 + at + dur + 0.025);
  };

  const noise = ({ at = 0, dur = 0.08, peak = 0.14, attack = 0.003, hold = 0, type = "bandpass", from, to, freq = 1400, q = 1.5, offset = 0 }: {
    at?: number; dur?: number; peak?: number; attack?: number; hold?: number;
    type?: FilterSpec["type"]; from?: number; to?: number; freq?: number; q?: number; offset?: number;
  }) => {
    const source = context.createBufferSource();
    source.buffer = noiseBuffer;
    const biquad = makeFilter({ type, from, to, freq, q }, at, dur);
    const gain = context.createGain();
    gain.gain.setValueAtTime(0.00001, t0 + at);
    gain.gain.linearRampToValueAtTime(peak, t0 + at + attack);
    if (hold > 0) gain.gain.setValueAtTime(peak, t0 + at + attack + hold);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + at + dur);
    source.connect(biquad);
    biquad.connect(gain);
    gain.connect(destination);
    track(source, [source, biquad, gain], true);
    const maxOffset = Math.max(0, noiseBuffer.duration - dur - 0.02);
    source.start(t0 + at, Math.min(offset % 0.25, maxOffset), dur + 0.02);
  };

  const marimba = (at: number, freq: number, dur: number, peak: number) => {
    tone({ type: "sine", at, dur, from: freq, to: freq * 0.996, peak, attack: 0.004 });
    tone({ type: "triangle", at, dur: dur * 0.34, from: freq * 2, to: freq * 2, peak: peak * 0.16, attack: 0.003 });
    tone({ type: "sine", at, dur: dur * 0.14, from: freq * 4, to: freq * 4, peak: peak * 0.07, attack: 0.002 });
    noise({ at, dur: 0.014, peak: peak * 0.24, attack: 0.001, type: "bandpass", freq: Math.min(3400, freq * 3.1), q: 1.9, offset: (freq % 100) / 1000 });
  };

  const bubble = (at: number, from: number, to: number, dur: number, peak: number) => {
    tone({ type: "sine", at, dur, from, to, peak, attack: 0.004 });
    tone({ type: "sine", at: at + 0.004, dur: dur * 0.52, from: to * 1.48, to: to * 1.52, peak: peak * 0.12, attack: 0.003 });
  };

  const bell = (at: number, freq: number, dur: number, peak: number) => {
    tone({ type: "sine", at, dur, from: freq, to: freq, peak, attack: 0.003 });
    tone({ type: "sine", at, dur: dur * 0.48, from: freq * 2.0, to: freq * 2.0, peak: peak * 0.20, attack: 0.003 });
    tone({ type: "sine", at, dur: dur * 0.22, from: freq * 3.0, to: freq * 3.0, peak: peak * 0.07, attack: 0.002 });
  };

  const resolved = resolveSound(sound);
  switch (resolved) {
    // 1. Messages
    case "message-soft":
      bubble(0, 510, 680, 0.068, 0.16);
      noise({ at: 0, dur: 0.014, peak: 0.05, type: "bandpass", freq: 1850, q: 1.6, offset: 0.01 });
      break;
    case "message":
      marimba(0, 659.25, 0.15, 0.21);
      marimba(0.082, 880.0, 0.23, 0.24);
      bell(0.082, 1760.0, 0.20, 0.05);
      break;
    case "message-mention":
      marimba(0, 659.25, 0.12, 0.20);
      marimba(0.072, 880.0, 0.15, 0.22);
      bell(0.148, 1318.5, 0.28, 0.20);
      bell(0.215, 1760.0, 0.24, 0.10);
      break;

    // 2. Throws (v6 cached physical wet-foley PCM buffers)
    case "throw-tomato":
    case "throw-poop": {
      const source = context.createBufferSource();
      const gain = context.createGain();
      source.buffer = getFoleyBuffer(context, resolved);
      gain.gain.value = 0.78;
      source.connect(gain);
      gain.connect(destination);
      track(source, [source, gain], true);
      source.start(t0);
      break;
    }

    // 3. 14 Expressive Reactions
    case "reaction-thumbsup":
      bubble(0, 440, 659.25, 0.075, 0.18);
      marimba(0.068, 880.0, 0.14, 0.19);
      bell(0.135, 1318.5, 0.22, 0.16);
      break;
    case "reaction-thumbsdown":
      tone({ type: "triangle", at: 0, dur: 0.13, from: 392.0, to: 382, peak: 0.21, attack: 0.01, hold: 0.05, filter: { type: "bandpass", from: 950, to: 700, q: 1.8 } });
      tone({ type: "triangle", at: 0.14, dur: 0.13, from: 370.0, to: 360, peak: 0.21, attack: 0.01, hold: 0.05, filter: { type: "bandpass", from: 900, to: 660, q: 1.8 } });
      tone({ type: "triangle", at: 0.28, dur: 0.24, pts: [[0, 349.2], [0.45, 330], [1, 293.7]], peak: 0.23, attack: 0.012, vibHz: 7.5, vibDepth: 0.03, filter: { type: "bandpass", from: 860, to: 520, q: 1.9 } });
      break;
    case "reaction-wave":
      marimba(0, 554.37, 0.09, 0.16);
      marimba(0.065, 659.25, 0.09, 0.18);
      marimba(0.13, 880.0, 0.12, 0.20);
      bell(0.195, 1108.7, 0.21, 0.12);
      break;
    case "reaction-heart":
      tone({ type: "sine", at: 0, dur: 0.08, from: 155, to: 92, peak: 0.22, attack: 0.008 });
      tone({ type: "sine", at: 0.115, dur: 0.09, from: 175, to: 105, peak: 0.19, attack: 0.008 });
      bell(0.14, 554.37, 0.24, 0.15);
      bell(0.19, 659.25, 0.25, 0.16);
      bell(0.24, 880.0, 0.26, 0.17);
      break;
    case "reaction-clap":
      ([
        [0.000, 0.27, 1420], [0.022, 0.19, 1780], [0.085, 0.29, 1580], [0.112, 0.21, 1320], [0.175, 0.30, 1680],
        [0.205, 0.22, 1480], [0.272, 0.26, 1540], [0.308, 0.18, 1720], [0.375, 0.19, 1460], [0.425, 0.13, 1620],
      ] as const).forEach(([at, peak, freq], i) => {
        noise({ at, dur: 0.044, peak, attack: 0.001, type: "bandpass", freq, q: 1.4, offset: (i * 0.023) % 0.2 });
        noise({ at: at + 0.008, dur: 0.026, peak: peak * 0.5, attack: 0.001, type: "bandpass", freq: freq * 1.35, q: 2.0, offset: (i * 0.031) % 0.2 });
      });
      break;
    case "reaction-party":
      bubble(0, 210, 780, 0.052, 0.24);
      noise({ at: 0.012, dur: 0.045, peak: 0.34, attack: 0.001, type: "bandpass", from: 2200, to: 1200, q: 1.3, offset: 0.04 });
      noise({ at: 0.06, dur: 0.32, peak: 0.11, attack: 0.03, type: "highpass", freq: 3600, q: 1.0, offset: 0.08 });
      bell(0.055, 659.25, 0.15, 0.15);
      bell(0.115, 880.0, 0.17, 0.17);
      bell(0.175, 1108.7, 0.19, 0.18);
      bell(0.240, 1318.5, 0.32, 0.19);
      bell(0.300, 1760.0, 0.26, 0.11);
      break;
    case "reaction-star":
      ([880.0, 987.77, 1108.7, 1318.5, 1760.0] as const).forEach((freq, idx) => {
        bell(idx * 0.056, freq, idx === 4 ? 0.32 : 0.15, idx === 4 ? 0.18 : 0.13 + idx * 0.01);
      });
      break;
    case "reaction-fire":
      noise({ at: 0, dur: 0.28, peak: 0.30, attack: 0.035, hold: 0.04, type: "bandpass", from: 320, to: 1450, q: 1.1, offset: 0.02 });
      noise({ at: 0.14, dur: 0.24, peak: 0.21, attack: 0.015, type: "bandpass", from: 1350, to: 520, q: 1.2, offset: 0.07 });
      ([[0.08, 3100, 0.24], [0.145, 3600, 0.22], [0.21, 2900, 0.20], [0.285, 3400, 0.17], [0.35, 3200, 0.14]] as const).forEach(([at, freq, peak], i) => {
        noise({ at, dur: 0.016, peak, attack: 0.001, type: "highpass", freq, q: 1.3, offset: (i * 0.037) % 0.2 });
      });
      tone({ type: "triangle", at: 0.04, dur: 0.30, from: 220, to: 220, peak: 0.11, attack: 0.04, filter: { type: "lowpass", freq: 650, q: 0.9 } });
      tone({ type: "triangle", at: 0.07, dur: 0.28, from: 329.6, to: 329.6, peak: 0.09, attack: 0.04, filter: { type: "lowpass", freq: 820, q: 0.9 } });
      break;
    case "reaction-laugh":
      marimba(0.000, 587.3, 0.065, 0.17);
      marimba(0.068, 739.99, 0.065, 0.18);
      marimba(0.136, 659.25, 0.065, 0.17);
      marimba(0.204, 880.0, 0.075, 0.20);
      marimba(0.278, 783.99, 0.065, 0.18);
      marimba(0.340, 1108.7, 0.13, 0.20);
      break;
    case "reaction-wow":
      tone({ type: "sine", at: 0, dur: 0.175, pts: [[0, 280], [0.65, 620], [1, 1108.7]], peak: 0.20, attack: 0.014 });
      noise({ at: 0.02, dur: 0.15, peak: 0.09, attack: 0.02, type: "bandpass", from: 800, to: 2600, q: 1.8, offset: 0.06 });
      bell(0.165, 880.0, 0.28, 0.16);
      bell(0.185, 1108.7, 0.28, 0.16);
      bell(0.205, 1318.5, 0.30, 0.16);
      bell(0.230, 1975.5, 0.26, 0.09);
      break;
    case "reaction-eyes":
      marimba(0.00, 739.99, 0.055, 0.19);
      marimba(0.085, 987.77, 0.065, 0.21);
      marimba(0.22, 659.25, 0.055, 0.18);
      marimba(0.305, 880.0, 0.095, 0.20);
      break;
    case "reaction-clown":
      tone({ type: "sawtooth", at: 0.00, dur: 0.15, pts: [[0, 415], [0.28, 495], [0.75, 470], [1, 410]], peak: 0.24, attack: 0.012, hold: 0.05, filter: { type: "bandpass", from: 1150, to: 920, q: 2.3 } });
      tone({ type: "triangle", at: 0.00, dur: 0.15, pts: [[0, 415], [0.28, 495], [0.75, 470], [1, 410]], peak: 0.15, attack: 0.012, hold: 0.05, filter: { type: "lowpass", freq: 1200, q: 1.0 } });
      tone({ type: "sawtooth", at: 0.19, dur: 0.25, pts: [[0, 345], [0.22, 392], [0.65, 375], [1, 315]], peak: 0.26, attack: 0.014, hold: 0.09, filter: { type: "bandpass", from: 1020, to: 760, q: 2.3 } });
      tone({ type: "triangle", at: 0.19, dur: 0.25, pts: [[0, 345], [0.22, 392], [0.65, 375], [1, 315]], peak: 0.16, attack: 0.014, hold: 0.09, filter: { type: "lowpass", freq: 1050, q: 1.0 } });
      break;
    case "reaction-eyeroll":
      tone({ type: "triangle", at: 0, dur: 0.36, pts: [[0, 340], [0.35, 590], [0.62, 540], [1, 295]], peak: 0.19, attack: 0.015, hold: 0.08, filter: { type: "lowpass", from: 1300, to: 780, q: 1.2 } });
      tone({ type: "sine", at: 0.01, dur: 0.34, pts: [[0, 680], [0.35, 1180], [0.62, 1080], [1, 590]], peak: 0.05, attack: 0.02 });
      break;
    case "reaction-sleep":
      bell(0.00, 659.25, 0.26, 0.13);
      bell(0.16, 554.37, 0.28, 0.12);
      bell(0.33, 440.0, 0.32, 0.12);
      break;

    // 4. Voice (Plan A: warm wooden fifth for join/leave + crisp studio switch for unmute/mute)
    case "voice-join":
      marimba(0, 523.25, 0.15, 0.24);
      marimba(0.078, 783.99, 0.22, 0.27);
      bell(0.082, 1567.98, 0.20, 0.075);
      break;
    case "voice-leave":
      marimba(0, 783.99, 0.13, 0.23);
      marimba(0.075, 523.25, 0.20, 0.24);
      break;
    case "voice-unmute":
      noise({ at: 0, dur: 0.010, peak: 0.12, attack: 0.001, type: "bandpass", freq: 2600, q: 1.6, offset: 0.03 });
      tone({ type: "sine", at: 0, dur: 0.070, from: 659.25, to: 659.25, peak: 0.22, attack: 0.002 });
      bell(0.048, 987.77, 0.12, 0.24);
      break;
    case "voice-mute":
      noise({ at: 0, dur: 0.012, peak: 0.13, attack: 0.001, type: "bandpass", freq: 1400, q: 1.8, offset: 0.05 });
      tone({ type: "triangle", at: 0, dur: 0.065, from: 739.99, to: 739.99, peak: 0.21, attack: 0.002, filter: { type: "lowpass", freq: 2400, q: 0.8 } });
      marimba(0.046, 554.37, 0.105, 0.23);
      break;

    // 5. Remote control request
    case "remote-request":
      marimba(0, 587.33, 0.11, 0.21);
      bell(0.068, 880.0, 0.16, 0.20);
      bell(0.145, 1174.66, 0.24, 0.17);
      break;
  }

  return () => {
    stopped = true;
    for (const voice of voices) {
      if (voice.done) continue;
      voice.done = true;
      try { voice.source.stop(); } catch { /* Already stopped. */ }
      for (const node of voice.nodes) node.disconnect();
    }
  };
}

// Chromium gives a silent output back after this long. Firefox holds it, and with it the computer awake, for as long as
// the context runs.
const OUTPUT_REST_MS = 30_000;
/** A cue whose output takes longer than this to wake comes too late to say anything. */
const CUE_WAKE_MS = 1000;

/** One page owns activation and one short cue; suspended events are never queued. */
export class FeedbackAudio {
  private context: AudioContext | null = null;
  private output?: ReturnType<typeof playbackOutput.attach>;
  private releaseOutput?: () => void;
  private gain: GainNode | null = null;
  private warmthIn: GainNode | null = null;
  private warmthNodes: AudioNode[] = [];
  private activation: AbortController | null = null;
  private active: { cue: FeedbackCue; stop: () => void; preview?: { cue: FeedbackCue } } | null = null;
  private previewRequest: { cue: FeedbackCue } | null = null;
  private enabled = false;
  private volume = 0.7;
  private muted: Partial<Record<FeedbackCue, boolean>> = {};
  private clips: FeedbackClips = {};
  private decoded = new Map<FeedbackCue, { data: string; buffer?: AudioBuffer; ready: Promise<void> }>();
  private lastReactionAt = -Infinity;
  private restTimer?: ReturnType<typeof setTimeout>;
  /** This owner put the output to rest, so the next cue wakes it without a press. */
  private resting = false;

  configure({ enabled, volume, muted = {}, clips = {} }: { enabled: boolean; volume: number; muted?: Partial<Record<FeedbackCue, boolean>>; clips?: FeedbackClips }): void {
    for (const cue of FEEDBACK_CUES) {
      const changed = this.clips[cue]?.data !== clips[cue]?.data;
      if (muted[cue] || changed) {
        if (this.active?.cue === cue) { this.active.stop(); this.active = null; }
        if (this.previewRequest?.cue === cue) this.previewRequest = null;
      }
      if (changed) {
        this.decoded.delete(cue);
      }
    }
    this.muted = muted;
    this.clips = clips;
    this.enabled = enabled; this.volume = volume;
    if (this.gain) this.gain.gain.value = volume;
    if (!enabled || volume === 0) { this.close(); return; }
    if (this.context) this.prepareClips(this.context);
    this.armActivation();
  }

  private armActivation(): void {
    this.activation?.abort(); this.activation = null;
    if (typeof document === "undefined" || typeof document.addEventListener !== "function" || !this.enabled || this.volume === 0 || this.resting || this.context?.state === "running") return;
    this.activation = new AbortController();
    const options = { capture: true, signal: this.activation.signal };
    document.addEventListener("pointerdown", this.activate, options);
    document.addEventListener("keydown", this.activate, options);
  }

  activate = (): void => { void this.resume(); };

  /** Lazily build the 2-tap living-room warmth bus once per AudioContext. */
  private attachWarmthBus(context: AudioContext, masterGain: GainNode): void {
    const sheen = context.createBiquadFilter();
    sheen.type = "lowpass";
    sheen.frequency.value = 7200;
    sheen.Q.value = 0.65;

    const d1 = context.createDelay(0.1);
    d1.delayTime.value = 0.024;
    const g1 = context.createGain();
    g1.gain.value = 0.13;

    const d2 = context.createDelay(0.1);
    d2.delayTime.value = 0.047;
    const g2 = context.createGain();
    g2.gain.value = 0.06;

    const roomLp = context.createBiquadFilter();
    roomLp.type = "lowpass";
    roomLp.frequency.value = 2400;
    roomLp.Q.value = 0.7;

    const warmthIn = context.createGain();
    warmthIn.connect(sheen);
    sheen.connect(masterGain);

    sheen.connect(d1); d1.connect(g1); g1.connect(roomLp);
    sheen.connect(d2); d2.connect(g2); g2.connect(roomLp);
    roomLp.connect(masterGain);

    this.warmthIn = warmthIn;
    this.warmthNodes = [warmthIn, sheen, d1, g1, d2, g2, roomLp];
  }

  private async resume(): Promise<boolean> {
    if (!this.enabled || this.volume === 0) return false;
    try {
      const context = this.context ??= new AudioContext();
      if (!this.gain) {
        this.output = playbackOutput.attach(context);
        this.releaseOutput = playbackOutput.subscribe(() => {
          if (playbackOutput.failedFor(context)) this.cancelCue();
        });
        this.gain = context.createGain(); this.gain.gain.value = this.volume;
        this.gain.connect(context.destination);
        this.attachWarmthBus(context, this.gain);
        context.onstatechange = () => {
          if (this.context !== context || this.resting && context.state !== "closed") return;
          if (context.state !== "running") this.cancelCue();
          if (context.state === "closed") this.close();
          this.armActivation();
        };
      }
      await context.resume();
      if (this.output?.getWaiting()) await this.output.ready;
      if (this.context !== context || !this.enabled) return false;
      this.resting = false; this.restWhenQuiet();
      this.prepareClips(context);
      this.activation?.abort(); this.activation = null;
      return context.state === "running";
    } catch { return false; }
  }

  private restWhenQuiet(): void {
    clearTimeout(this.restTimer);
    this.restTimer = setTimeout(() => {
      if (this.active || this.previewRequest) { this.restWhenQuiet(); return; }
      if (this.context?.state !== "running") return;
      this.resting = true;
      void this.context.suspend().catch(() => {});
    }, OUTPUT_REST_MS);
  }

  private prepareClips(context: AudioContext): void {
    for (const cue of FEEDBACK_CUES) {
      const clip = this.clips[cue];
      if (!clip || this.decoded.has(cue)) continue;
      const entry: { data: string; buffer?: AudioBuffer; ready: Promise<void> } = { data: clip.data, ready: Promise.resolve() };
      this.decoded.set(cue, entry);
      entry.ready = (async () => {
        try {
          const buffer = await context.decodeAudioData(feedbackClipBytes(clip));
          if (this.context === context && this.decoded.get(cue) === entry) entry.buffer = buffer;
        } catch { /* Invalid or unsupported saved audio never queues a notification. */ }
      })();
    }
  }

  play(sound: FeedbackSound): void {
    if (!this.resting || this.muted[feedbackCueGroup(sound)]) { this.playSound(sound); return; }
    const asked = performance.now();
    void this.resume().then(ready => { if (ready && performance.now() - asked < CUE_WAKE_MS) this.playSound(sound); });
  }

  private playSound(sound: FeedbackSound, preview?: { cue: FeedbackCue }): void {
    const cue = feedbackCueGroup(sound);
    const context = this.context, gain = this.gain, warmthIn = this.warmthIn;
    if (this.output?.getWaiting() || !this.enabled || this.volume === 0 || context?.state !== "running" || !gain || !warmthIn || this.active || this.muted[cue]) return;
    if (playbackOutput.failedFor(context)) return;
    const custom = this.clips[cue];
    const buffer = this.decoded.get(cue)?.buffer;
    if (custom && !buffer) return;
    if (cue === "reaction" && !preview) {
      const now = Date.now();
      if (now - this.lastReactionAt < REACTION_COOLDOWN_MS) return;
      this.lastReactionAt = now;
    }
    try {
      let stop: () => void;
      const ended = () => { if (this.active?.stop === stop) this.active = null; };
      if (buffer) {
        const source = context.createBufferSource();
        source.buffer = buffer; source.connect(gain);
        source.onended = () => { source.disconnect(); ended(); };
        stop = () => { try { source.stop(); } catch { /* Already stopped. */ } source.disconnect(); };
        source.start();
      } else stop = scheduleFeedbackCue(context, sound, warmthIn, ended);
      this.active = { cue, stop, preview };
      this.restWhenQuiet();
    } catch { this.close(); }
  }

  preview = (cue: FeedbackCue = "message"): (() => void) => {
    if (this.muted[cue]) return () => {};
    if (this.active?.preview) this.cancelCue();
    const request = this.previewRequest = { cue };
    void this.resume().then(async ready => {
      if (!ready) return;
      const context = this.context, entry = this.decoded.get(cue);
      await entry?.ready;
      if (this.previewRequest !== request) return;
      this.previewRequest = null;
      if (this.context === context) this.playSound(cue, request);
    });
    return () => {
      if (this.previewRequest === request) this.previewRequest = null;
      if (this.active?.preview === request) this.cancelCue();
    };
  };

  private cancelCue(): void {
    this.previewRequest = null;
    this.active?.stop(); this.active = null;
  }

  close(): void {
    this.cancelCue();
    this.lastReactionAt = -Infinity;
    clearTimeout(this.restTimer); this.resting = false;
    this.activation?.abort(); this.activation = null;
    for (const node of this.warmthNodes) node.disconnect();
    this.warmthNodes = [];
    this.warmthIn = null;
    this.gain?.disconnect(); this.gain = null;
    this.releaseOutput?.(); this.releaseOutput = undefined;
    this.output?.(); this.output = undefined;
    const context = this.context; this.context = null;
    this.decoded.clear();
    if (context && context.state !== "closed") void context.close().catch(() => {});
  }
}
