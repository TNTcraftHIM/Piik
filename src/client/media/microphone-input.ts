import { debugTrack, debugTrackSample } from "../lib/debug-webrtc";
import { debugSample, registerDebugCollector } from "../lib/debug";
import { compileVerifiedWasm, sameOriginAssetUrl } from "../lib/verified-asset";
import gateWorkletURL from "./voice-gate-worklet.ts?worker&url";
import noiseWorkletURL from "./rnnoise-worklet.ts?worker&url";
import { RNNOISE_FRAME_SIZE, RNNOISE_PROCESSOR } from "./rnnoise-frame";
import { levelFromDbfs, SPEAKING_LEVEL, VOICE_GATE_PROCESSOR, type MicrophoneMode, type VoiceGateSettings } from "./voice-gate";

const noiseWasmURL = new URL("./rnnoise.wasm", import.meta.url).href;
let cachedNoiseWasmModule: WebAssembly.Module | null = null;

async function loadNoiseWasmModule(signal: AbortSignal): Promise<WebAssembly.Module> {
  if (cachedNoiseWasmModule) return cachedNoiseWasmModule;
  const compiled = await compileVerifiedWasm(noiseWasmURL, signal);
  signal.throwIfAborted();
  cachedNoiseWasmModule = compiled;
  return compiled;
}

/** The suppression model's input rate; Web Audio resamples captured devices. */
export const VOICE_INPUT_SAMPLE_RATE = 48_000;

/**
 * Opens a room-voice AudioContext at the suppressor's sample rate. When enhanced suppression
 * is requested upfront, asks supporting browsers (Chromium 153+) for a 480-sample render quantum
 * while keeping the default latencyHint; browsers without renderSizeHint ignore the dictionary member.
 */
export function createVoiceAudioContext(enhanced: boolean): AudioContext {
  return new AudioContext((enhanced
    ? { sampleRate: VOICE_INPUT_SAMPLE_RATE, renderSizeHint: RNNOISE_FRAME_SIZE }
    : { sampleRate: VOICE_INPUT_SAMPLE_RATE }) as AudioContextOptions);
}

function retireWorklet(node: AudioWorkletNode): void {
  node.port.postMessage('close'); node.disconnect(); node.port.close();
}

// A single microphone capture owns its device, gain, gate and output. Transports
// borrow the output track; replacing a device never changes room authority.
export class MicrophoneInput {
  readonly stream: MediaStream;
  private readonly gain: GainNode;
  private readonly analyser: AnalyserNode;
  private readonly destination: MediaStreamAudioDestinationNode;
  private source: MediaStreamAudioSourceNode;
  private suppressor: AudioWorkletNode | null = null;
  // Push to talk and voice activation sit between the gain and the output; the analyser reads before them.
  private gateNode: AudioWorkletNode | null = null;
  private gateSettings: VoiceGateSettings = { mode: "push", threshold: SPEAKING_LEVEL, pressed: false };
  private gateOpen = false;
  onProcessingError?: (error: "voice_noise_processing_failed" | "voice_gate_failed") => void;
  private readonly samples = new Float32Array(256);
  private readonly lifetime = new AbortController();
  readonly signal = this.lifetime.signal;
  private following?: AbortController;
  private readonly releaseDebug: () => void;

  constructor(private captured: MediaStream, private readonly context: AudioContext,
    volume: number, private readonly systemDefault: () => ((signal: AbortSignal) => Promise<MediaStream>) | undefined,
    private readonly ended: (error: "microphone_unavailable" | "microphone_not_found") => void) {
    this.gain = this.context.createGain();
    this.gain.gain.value = volume;
    this.analyser = this.context.createAnalyser();
    this.analyser.fftSize = this.samples.length;
    this.source = this.context.createMediaStreamSource(captured);
    const destination = this.destination = this.context.createMediaStreamDestination();
    this.source.connect(this.gain); this.gain.connect(destination); this.gain.connect(this.analyser);
    this.stream = destination.stream;
    this.stream.getAudioTracks()[0]!.contentHint = "speech";
    captured.getAudioTracks()[0]!.onended = this.captureEnded;
    navigator.mediaDevices?.addEventListener?.("devicechange", () => void this.follow(), { signal: this.signal });
    this.releaseDebug = registerDebugCollector("microphone", () => {
      const input = this.captured.getAudioTracks()[0]!, output = this.stream.getAudioTracks()[0]!;
      debugTrackSample(input, { role: "microphone-input", outputTrackId: output.id });
      debugTrackSample(output, { role: "microphone-output", inputTrackId: input.id });
      debugSample("audio", "microphone-graph", () => ({ inputTrackId: input.id, outputTrackId: output.id,
        contextState: this.context.state, sampleRate: this.context.sampleRate,
        baseLatency: this.context.baseLatency,
        renderQuantumSize: (this.context as { renderQuantumSize?: number }).renderQuantumSize ?? 128,
        enhanced: Boolean(this.suppressor),
        sourceNodeChannels: this.source.channelCount, sourceNodeCountMode: this.source.channelCountMode,
        gainNodeChannels: this.gain.channelCount, gainNodeCountMode: this.gain.channelCountMode,
        destinationNodeChannels: destination.channelCount, gain: this.gain.gain.value,
        mode: this.gateNode ? this.gateSettings.mode : "open" }));
    });
  }

  private readonly captureEnded = (): void => {
    const track = this.captured.getAudioTracks()[0]!;
    debugTrack(track, { role: "microphone-input", event: "ended" });
    void this.follow();
  };

  /** Follow a change of default only for a live request with existing permission.
   *  A newer device change supersedes any outstanding acquisition. */
  async follow(): Promise<void> {
    this.following?.abort();
    if (this.signal.aborted) return;
    const track = this.captured.getAudioTracks()[0]!, lost = track.readyState !== "live";
    const open = this.systemDefault();
    if (!open) {
      if (lost) this.ended("microphone_unavailable");
      return;
    }
    const { signal } = this.following = new AbortController();
    let next: MediaStream | undefined;
    try {
      const permission = await navigator.permissions.query({ name: "microphone" as PermissionName });
      if (signal.aborted) return;
      const inputs = (await navigator.mediaDevices.enumerateDevices()).filter(device => device.kind === "audioinput");
      if (signal.aborted) return;
      if (!this.systemDefault() || permission.state !== "granted" || !inputs.length) {
        if (lost) this.ended(inputs.length ? "microphone_unavailable" : "microphone_not_found");
        return;
      }
      const listed = inputs.find(({ deviceId }) => deviceId === "default");
      if (!lost && (!listed || listed.deviceId === track.getSettings().deviceId && listed.label === track.label)) return;
      next = await open(signal);
      signal.throwIfAborted();
      if (!this.systemDefault() || permission.state !== "granted") throw new Error("microphone_unavailable");
      await this.configure(next, Boolean(this.suppressor));
      next = undefined;
    } catch {
      if (lost && !signal.aborted) this.ended("microphone_unavailable");
    } finally { next?.getTracks().forEach(value => value.stop()); }
  }

  /** Prepare before committing; the existing voice owner supplies the capture policy. */
  async configure(captured: MediaStream, enhanced: boolean): Promise<void> {
    if (this.signal.aborted) throw new DOMException('Microphone closed', 'AbortError');
    const processingOnly = captured === this.captured;
    if (processingOnly && enhanced === Boolean(this.suppressor)) return;
    let prepared: AudioWorkletNode | null = null;
    try {
      // AudioWorklet.addModule has no SRI parameter and import maps do not cover
      // worklets; keep these small scripts strictly same-origin.
      if (enhanced && !this.suppressor) prepared = await this.worklet(sameOriginAssetUrl(noiseWorkletURL), RNNOISE_PROCESSOR, async () => ({
        numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit',
        processorOptions: { wasmModule: await this.awaitActive(loadNoiseWasmModule(this.signal)) },
      }));
      this.signal.throwIfAborted();
      // Initial noise processing follows the active device, even if the default changed while the worklet loaded.
      if (processingOnly) captured = this.captured;
      if (captured.getAudioTracks()[0]?.readyState !== 'live') throw new Error('microphone_unavailable');
      const next = enhanced ? prepared ?? this.suppressor : null;
      const source = this.context.createMediaStreamSource(captured);
      source.connect(next ?? this.gain);
      if (prepared) prepared.connect(this.gain);
      const oldCapture = this.captured, previous = this.suppressor;
      this.source.disconnect(); this.source = source; this.captured = captured; this.suppressor = next;
      captured.getAudioTracks()[0]!.onended = this.captureEnded;
      if (next) next.onprocessorerror = () => { if (!this.signal.aborted && this.suppressor === next) this.onProcessingError?.('voice_noise_processing_failed'); };
      prepared = null;
      if (previous && previous !== next) retireWorklet(previous);
      if (!processingOnly) this.following?.abort();
      if (oldCapture !== captured) oldCapture.getTracks().forEach(track => { track.onended = null; track.stop(); });
    } catch (error) {
      if (this.signal.aborted || (error instanceof Error && error.message === 'microphone_unavailable')) throw error;
      throw new Error('voice_noise_processing_failed', { cause: error });
    } finally {
      if (prepared) retireWorklet(prepared);
    }
  }

  /**
   * Open microphone has no gate, so its graph stays as it always was. Push to talk
   * and voice activation prepare the gate before it takes effect, and start released.
   */
  async gate(mode: MicrophoneMode): Promise<void> {
    if (this.signal.aborted) throw new DOMException('Microphone closed', 'AbortError');
    const current = this.gateNode;
    if (mode === "open") {
      if (!current) return;
      this.gain.connect(this.destination); this.gain.disconnect(current);
      this.gateNode = null;
      retireWorklet(current);
      return;
    }
    this.gateSettings = { ...this.gateSettings, mode, pressed: false };
    if (current) { current.port.postMessage(this.gateSettings); return; }
    let prepared: AudioWorkletNode | null = null;
    try {
      prepared = await this.worklet(sameOriginAssetUrl(gateWorkletURL), VOICE_GATE_PROCESSOR, { numberOfInputs: 1, numberOfOutputs: 1 });
      this.signal.throwIfAborted();
      const node = prepared;
      node.port.onmessage = ({ data }) => { if (typeof data === "boolean") this.gateOpen = data; };
      // A failed processor outputs silence; its owner retires the microphone instead of implying it still sends.
      node.onprocessorerror = () => { if (!this.signal.aborted && this.gateNode === node) this.onProcessingError?.('voice_gate_failed'); };
      node.port.postMessage(this.gateSettings);
      this.gateOpen = false;
      node.connect(this.destination); this.gain.connect(node); this.gain.disconnect(this.destination);
      this.gateNode = node;
      prepared = null;
    } catch (error) {
      if (this.signal.aborted) throw error;
      throw new Error('voice_gate_failed', { cause: error });
    } finally {
      if (prepared) retireWorklet(prepared);
    }
  }

  /** Voice activation's threshold, in dBFS. */
  threshold(dbfs: number): void {
    this.gateSettings = { ...this.gateSettings, threshold: levelFromDbfs(dbfs) };
    this.gateNode?.port.postMessage(this.gateSettings);
  }

  /** The talk key is held. Only push to talk reads it. */
  press(pressed: boolean): void {
    if (pressed === this.gateSettings.pressed) return;
    this.gateSettings = { ...this.gateSettings, pressed };
    this.gateNode?.port.postMessage(this.gateSettings);
  }

  /** The output carries the microphone now: always without a gate, and while the gate last reported open with one. */
  get transmitting(): boolean { return !this.gateNode || this.gateOpen; }

  volume(value: number): void { this.gain.gain.setTargetAtTime(value, this.context.currentTime, .01); }
  /** Post-gain linear RMS, read before any gate. */
  level(): number {
    if (this.signal.aborted) return 0;
    this.analyser.getFloatTimeDomainData(this.samples);
    return Math.sqrt(this.samples.reduce((sum, value) => sum + value * value, 0) / this.samples.length);
  }
  close(): void {
    if (this.signal.aborted) return;
    this.lifetime.abort();
    this.following?.abort();
    this.source.disconnect();
    if (this.suppressor) { retireWorklet(this.suppressor); this.suppressor = null; }
    if (this.gateNode) { retireWorklet(this.gateNode); this.gateNode = null; }
    this.releaseDebug();
    this.captured.getTracks().forEach(track => { track.onended = null; track.stop(); });
    this.stream.getTracks().forEach(track => track.stop());
    void this.context.close().catch(() => {});
  }

  private awaitActive<T>(pending: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(new DOMException('Microphone closed', 'AbortError'));
      this.signal.addEventListener('abort', abort, { once: true });
      pending.then(resolve, reject).finally(() => this.signal.removeEventListener('abort', abort));
      if (this.signal.aborted) abort();
    });
  }

  /** Loads a worklet and waits until its processor runs. Closing the microphone aborts both waits. */
  private async worklet(url: string, name: string, options: AudioWorkletNodeOptions | (() => Promise<AudioWorkletNodeOptions>)): Promise<AudioWorkletNode> {
    await this.awaitActive(this.context.audioWorklet.addModule(url));
    this.signal.throwIfAborted();
    const resolvedOptions = typeof options === 'function' ? await options() : options;
    this.signal.throwIfAborted();
    const node = new AudioWorkletNode(this.context, name, resolvedOptions);
    try {
      await new Promise<void>((resolve, reject) => {
        const abort = () => finish(new DOMException('Microphone closed', 'AbortError'));
        const finish = (error?: Error) => { node.port.onmessage = null; node.onprocessorerror = null; this.signal.removeEventListener('abort', abort); error ? reject(error) : resolve(); };
        node.port.onmessage = event => { if (event.data === 'ready') finish(); };
        node.onprocessorerror = () => finish(new Error('worklet_processor_failed'));
        this.signal.addEventListener('abort', abort, { once: true });
      });
    } catch (error) {
      retireWorklet(node);
      throw error;
    }
    return node;
  }
}
