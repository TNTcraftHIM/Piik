// Runs Xiph RNNoise v0.2 (official jitsi/rnnoise-wasm cb529a59 binary) on the AudioWorklet thread.
// Receives a pre-compiled WebAssembly.Module via processorOptions so compilation never blocks audio.
import { RNNOISE_FRAME_SIZE, RNNOISE_PCM_SCALE, RNNOISE_PROCESSOR, RnnoiseFramer } from "./rnnoise-frame";

declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: AudioWorkletNodeOptions);
}
declare function registerProcessor(name: string, processor: new (options?: AudioWorkletNodeOptions) => AudioWorkletProcessor): void;

interface RnnoiseWasmExports {
  c: WebAssembly.Memory;
  d: () => void; // ___wasm_call_ctors
  e: (bytes: number) => number; // _malloc
  f: (ptr: number) => void; // _free
  h: () => number; // _rnnoise_create
  i: (context: number) => void; // _rnnoise_destroy
  j: (context: number, outPtr: number, inPtr: number) => number; // _rnnoise_process_frame
}

const INV_PCM_SCALE = 1 / RNNOISE_PCM_SCALE;
const MAX_WASM_HEAP_BYTES = 2 * 1024 * 1024 * 1024;

class RnnoiseWorkletProcessor extends AudioWorkletProcessor {
  private readonly memory: WebAssembly.Memory;
  private readonly exports: RnnoiseWasmExports;
  private readonly pcmPtr: number;
  private readonly pcmF32Index: number;
  private readonly context: number;
  private readonly framer = new RnnoiseFramer();
  private heapF32: Float32Array;
  private closed = false;

  constructor(options?: AudioWorkletNodeOptions) {
    super(options);
    const wasmModule = (options?.processorOptions as { wasmModule?: unknown } | undefined)?.wasmModule;
    if (!(wasmModule instanceof WebAssembly.Module)) throw new Error("Missing RNNoise WebAssembly.Module");

    let memory: WebAssembly.Memory | null = null;
    let heapU8 = new Uint8Array(0);
    const refreshHeap = () => {
      if (!memory) return;
      if (heapU8.buffer !== memory.buffer) heapU8 = new Uint8Array(memory.buffer);
    };
    const instance = new WebAssembly.Instance(wasmModule, {
      a: {
        // _emscripten_resize_heap
        a: (requestedSize: number): number => {
          const requested = requestedSize >>> 0;
          if (!memory || requested > MAX_WASM_HEAP_BYTES) return 0;
          const currentBytes = memory.buffer.byteLength;
          if (requested <= currentBytes) return 1;
          const pages = (requested - currentBytes + 65535) >>> 16;
          try { memory.grow(pages); refreshHeap(); return 1; } catch { return 0; }
        },
        // _emscripten_memcpy_big
        b: (dest: number, src: number, num: number): void => {
          refreshHeap();
          heapU8.copyWithin(dest, src, src + num);
        },
      },
    });
    const exports = instance.exports as unknown as RnnoiseWasmExports;
    memory = exports.c;
    refreshHeap();
    exports.d();

    const pcmPtr = exports.e(RNNOISE_FRAME_SIZE * 4);
    if (!pcmPtr) throw new Error("Failed to allocate RNNoise PCM buffer");
    const context = exports.h();
    if (!context) { exports.f(pcmPtr); throw new Error("Failed to initialize RNNoise state"); }

    this.memory = memory;
    this.exports = exports;
    this.pcmPtr = pcmPtr;
    this.pcmF32Index = pcmPtr >>> 2;
    this.context = context;
    this.heapF32 = new Float32Array(memory.buffer);

    this.port.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (data === "close") this.retire();
    };
    this.port.postMessage("ready");
  }

  private readonly denoise = (input: Float32Array, output: Float32Array): void => {
    let heap = this.heapF32;
    if (heap.buffer !== this.memory.buffer) heap = this.heapF32 = new Float32Array(this.memory.buffer);
    const base = this.pcmF32Index;
    for (let i = 0; i < RNNOISE_FRAME_SIZE; i++) heap[base + i] = input[i]! * RNNOISE_PCM_SCALE;
    this.exports.j(this.context, this.pcmPtr, this.pcmPtr);
    if (heap.buffer !== this.memory.buffer) heap = this.heapF32 = new Float32Array(this.memory.buffer);
    for (let i = 0; i < RNNOISE_FRAME_SIZE; i++) output[i] = heap[base + i]! * INV_PCM_SCALE;
  };

  private retire(): void {
    if (this.closed) return;
    this.closed = true;
    this.exports.i(this.context);
    this.exports.f(this.pcmPtr);
    this.port.close();
  }

  process([input = []]: Float32Array[][], [output = []]: Float32Array[][]): boolean {
    if (this.closed) return false;
    const inChannel = input[0];
    const outChannel = output[0];
    if (!inChannel || !outChannel) return true;
    this.framer.process(inChannel, outChannel, this.denoise);
    return true;
  }
}

registerProcessor(RNNOISE_PROCESSOR, RnnoiseWorkletProcessor);
