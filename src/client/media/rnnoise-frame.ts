// Pure framing between Web Audio render quanta and RNNoise's 480-sample (10 ms @ 48 kHz) frames.
// Keeps zero steady-state allocations on the audio thread and avoids startup zero-holes.

export const RNNOISE_FRAME_SIZE = 480;
export const RNNOISE_PROCESSOR = "piik-rnnoise";
export const RNNOISE_PCM_SCALE = 32768;

function gcd(a: number, b: number): number {
  let x = Math.abs(a), y = Math.abs(b);
  while (y !== 0) { const next = x % y; x = y; y = next; }
  return x || 1;
}

/**
 * Minimum initial silent quanta required so output never starves between 480-sample RNNoise
 * frames for a fixed render quantum size. For 480 or 960 samples this is 0; for 128 it is 4 (512 samples).
 */
export function rnnoisePrimingQuanta(quantumSize: number, frameSize = RNNOISE_FRAME_SIZE): number {
  if (quantumSize <= 0) return 0;
  return Math.ceil((frameSize - gcd(frameSize, quantumSize)) / quantumSize);
}

function nextPowerOfTwo(minimum: number): number {
  let size = 2048;
  while (size < minimum) size <<= 1;
  return size;
}

export type RnnoiseFrameTransform = (input: Float32Array, output: Float32Array) => void;

/** Bridges arbitrary AudioWorklet quantum sizes to fixed 480-sample RNNoise frames without per-quantum allocations. */
export class RnnoiseFramer {
  private capacity = 2048;
  private mask = 2047;
  private inBuf = new Float32Array(2048);
  private outBuf = new Float32Array(2048);
  private readonly frameIn = new Float32Array(RNNOISE_FRAME_SIZE);
  private readonly frameOut = new Float32Array(RNNOISE_FRAME_SIZE);
  private inRead = 0;
  private inWrite = 0;
  private outRead = 0;
  private outWrite = 0;
  private delayQuanta = -1;

  process(input: Float32Array, output: Float32Array, transform: RnnoiseFrameTransform): void {
    const count = Math.min(input.length, output.length);
    if (count === 0) return;

    if (this.delayQuanta < 0) this.delayQuanta = rnnoisePrimingQuanta(count);

    const pendingIn = (this.inWrite - this.inRead) + count;
    const producedFrames = Math.floor(pendingIn / RNNOISE_FRAME_SIZE);
    const pendingOut = (this.outWrite - this.outRead) + producedFrames * RNNOISE_FRAME_SIZE;
    const needed = Math.max(pendingIn, pendingOut);
    if (needed > this.capacity) this.grow(nextPowerOfTwo(needed * 2));

    const mask = this.mask;
    const inBuf = this.inBuf;
    let inWrite = this.inWrite;
    for (let i = 0; i < count; i++) { inBuf[inWrite & mask] = input[i]!; inWrite++; }
    this.inWrite = inWrite;

    const frameIn = this.frameIn;
    const frameOut = this.frameOut;
    const outBuf = this.outBuf;
    while (this.inWrite - this.inRead >= RNNOISE_FRAME_SIZE) {
      const inRead = this.inRead;
      for (let i = 0; i < RNNOISE_FRAME_SIZE; i++) frameIn[i] = inBuf[(inRead + i) & mask]!;
      this.inRead = inRead + RNNOISE_FRAME_SIZE;
      transform(frameIn, frameOut);
      let outWrite = this.outWrite;
      for (let i = 0; i < RNNOISE_FRAME_SIZE; i++) { outBuf[outWrite & mask] = frameOut[i]!; outWrite++; }
      this.outWrite = outWrite;
    }

    if (this.delayQuanta > 0) {
      this.delayQuanta--;
      output.fill(0);
    } else if (this.outWrite - this.outRead >= count) {
      let outRead = this.outRead;
      for (let i = 0; i < count; i++) { output[i] = outBuf[outRead & mask]!; outRead++; }
      this.outRead = outRead;
    } else {
      output.fill(0);
    }

    if (this.inRead >= this.capacity) { this.inRead -= this.capacity; this.inWrite -= this.capacity; }
    if (this.outRead >= this.capacity) { this.outRead -= this.capacity; this.outWrite -= this.capacity; }
  }

  private grow(nextCapacity: number): void {
    const nextIn = new Float32Array(nextCapacity);
    const inCount = this.inWrite - this.inRead;
    for (let i = 0; i < inCount; i++) nextIn[i] = this.inBuf[(this.inRead + i) & this.mask]!;
    this.inBuf = nextIn;
    this.inRead = 0;
    this.inWrite = inCount;

    const nextOut = new Float32Array(nextCapacity);
    const outCount = this.outWrite - this.outRead;
    for (let i = 0; i < outCount; i++) nextOut[i] = this.outBuf[(this.outRead + i) & this.mask]!;
    this.outBuf = nextOut;
    this.outRead = 0;
    this.outWrite = outCount;

    this.capacity = nextCapacity;
    this.mask = nextCapacity - 1;
  }
}
