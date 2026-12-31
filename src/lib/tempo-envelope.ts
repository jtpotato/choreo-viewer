import { ENVELOPE_RATE } from "./tempo-constants";
import {
  envelopeScale,
  envelopeTablesFor,
  getEnvelopeKernel,
  type EnvelopeKernel,
  type EnvelopeKernelSlot,
} from "./tempo-envelope-wasm";
import { createRealFft, type RealFftPlan } from "./tempo-fft";
import { driveAsync, driveSync } from "./tempo-scheduler";
import type { OnsetEnvelope, OnsetOptions } from "./tempo-types";

interface ChunkInput {
  samples: Float32Array;
  sampleRate: number;
  flux: Float32Array;
  level: Float32Array;
  hop: number;
  frameSize: number;
  totalFrames: number;
  onProgress?: (fraction: number) => void;
}

interface FallbackContext {
  samples: Float32Array;
  frameSize: number;
  hop: number;
  half: number;
  maxBin: number;
  scale: number;
  window: Float32Array;
  cos: Float32Array;
  sin: Float32Array;
  weights: Float32Array;
  previous: Float32Array;
  zr: Float32Array;
  zi: Float32Array;
  fft: RealFftPlan;
  flux: Float32Array;
  level: Float32Array;
}

export interface EnvelopeGeometry {
  frameSize: number;
  hop: number;
  frameRate: number;
  halfWindow: number;
  halfSize: number;
  padLeft: number;
}

function frameSizeForRate(sampleRate: number): number {
  const target = sampleRate / 55;
  let size = 32;
  while (size < target) size <<= 1;
  return size;
}

export function envelopeGeometry(sampleRate: number): EnvelopeGeometry {
  const frameSize = frameSizeForRate(sampleRate);
  const hop = Math.max(1, Math.round(sampleRate / ENVELOPE_RATE));
  const frameRate = sampleRate / hop;
  const halfWindow = Math.max(1, Math.round(frameRate * 0.25));
  const halfSize = frameSize >> 1;
  const minExactFrame = Math.ceil(halfSize / hop) + 1;
  return { frameSize, hop, frameRate, halfWindow, halfSize, padLeft: halfWindow + minExactFrame + 4 };
}

export function envelopeDuration(samplesLength: number, sampleRate: number, duration: number | undefined): number {
  return duration && duration > 0 ? duration : samplesLength / sampleRate;
}

export function envelopeFrameCount(duration: number, frameRate: number): number {
  return Math.max(1, Math.ceil(duration * frameRate) + 1);
}

function centerFlux(flux: Float32Array, halfWindow: number): Float32Array {
  const totalFrames = flux.length;
  const centered = new Float32Array(totalFrames);
  let low = 0;
  let high = Math.min(totalFrames, halfWindow + 1);
  let sum = 0;
  for (let index = 0; index < high; index += 1) sum += flux[index];
  for (let frame = 0; frame < totalFrames; frame += 1) {
    const value = flux[frame] - sum / (high - low);
    centered[frame] = value > 0 ? value : 0;
    const nextLow = Math.max(0, frame + 1 - halfWindow);
    const nextHigh = Math.min(totalFrames, frame + halfWindow + 2);
    while (low < nextLow) {
      sum -= flux[low];
      low += 1;
    }
    while (high < nextHigh) {
      sum += flux[high];
      high += 1;
    }
  }
  return centered;
}

function copyChunkInput(samples: Float32Array, sampleStart: number, needed: number, target: Float32Array): void {
  const from = Math.max(0, -sampleStart);
  const to = Math.min(needed, samples.length - sampleStart);
  if (from >= to) {
    target.fill(0, 0, needed);
    return;
  }
  if (from > 0) target.fill(0, 0, from);
  const sourceStart = sampleStart + from;
  target.set(samples.subarray(sourceStart, sourceStart + (to - from)), from);
  if (to < needed) target.fill(0, to, needed);
}

function* wasmChunkGenerator(input: ChunkInput, slot: EnvelopeKernelSlot): Generator<void, void, void> {
  const half = input.frameSize >> 1;
  try {
    for (let base = 0; base < input.totalFrames; base += slot.chunkFrames) {
      const count = Math.min(slot.chunkFrames, input.totalFrames - base);
      const sampleStart = base * input.hop - half;
      copyChunkInput(input.samples, sampleStart, (count - 1) * input.hop + input.frameSize, slot.inputView);
      slot.process();
      input.flux.set(slot.fluxView.subarray(0, count), base);
      input.level.set(slot.levelView.subarray(0, count), base);
      input.onProgress?.((base + count) / input.totalFrames);
      yield;
    }
  } finally {
    slot.release();
  }
}

function createFallbackContext(input: ChunkInput): FallbackContext {
  const tables = envelopeTablesFor(input.sampleRate, input.frameSize);
  const half = input.frameSize >> 1;
  return {
    samples: input.samples,
    frameSize: input.frameSize,
    hop: input.hop,
    half,
    maxBin: tables.maxBin,
    scale: envelopeScale(input.frameSize),
    window: tables.window,
    cos: tables.cos,
    sin: tables.sin,
    weights: tables.weights,
    previous: new Float32Array(tables.maxBin + 1),
    zr: new Float32Array(half),
    zi: new Float32Array(half),
    fft: createRealFft(input.frameSize),
    flux: input.flux,
    level: input.level,
  };
}

function fillFallbackFrame(context: FallbackContext, frame: number): void {
  const { samples, frameSize, hop, half, window, zr, zi, level } = context;
  const start = frame * hop - half;
  let sumSquares = 0;
  for (let n = 0; n < frameSize; n += 2) {
    const i0 = start + n;
    const s0 = i0 >= 0 && i0 < samples.length ? samples[i0] : 0;
    const i1 = i0 + 1;
    const s1 = i1 >= 0 && i1 < samples.length ? samples[i1] : 0;
    sumSquares += s0 * s0 + s1 * s1;
    zr[n >> 1] = s0 * window[n >> 1];
    zi[n >> 1] = s1 * window[half + (n >> 1)];
  }
  level[frame] = Math.sqrt(sumSquares / frameSize);
}

function fluxFallbackFrame(context: FallbackContext, frame: number): void {
  const { zr, zi, half, maxBin, cos, sin, weights, previous, scale, flux } = context;
  let sum = 0;
  for (let bin = 1; bin <= maxBin; bin += 1) {
    const ar = zr[bin];
    const ai = zi[bin];
    const mirror = half - bin;
    const br = zr[mirror];
    const bi = zi[mirror];
    const er = (ar + br) * 0.5;
    const ei = (ai - bi) * 0.5;
    const dr = ar - br;
    const di = ai + bi;
    const ov = di * 0.5;
    const oi = dr * -0.5;
    const wr = cos[bin];
    const wi = sin[bin];
    const xr = er + wr * ov - wi * oi;
    const xi = ei + wr * oi + wi * ov;
    const magnitude = Math.sqrt(xr * xr + xi * xi);
    const logMagnitude = Math.log(1 + scale * magnitude);
    const difference = logMagnitude - previous[bin];
    if (difference > 0) sum += difference * weights[bin];
    previous[bin] = logMagnitude;
  }
  flux[frame] = sum;
}

function* fallbackChunkGenerator(input: ChunkInput): Generator<void, void, void> {
  const context = createFallbackContext(input);
  const chunk = 256;
  for (let base = 0; base < input.totalFrames; base += chunk) {
    const count = Math.min(chunk, input.totalFrames - base);
    for (let offset = 0; offset < count; offset += 1) {
      const frame = base + offset;
      fillFallbackFrame(context, frame);
      context.fft.transform(context.zr, context.zi);
      fluxFallbackFrame(context, frame);
    }
    input.onProgress?.((base + count) / input.totalFrames);
    yield;
  }
}

export interface EnvelopeRunOptions {
  duration?: number;
  kernel?: EnvelopeKernel | null;
  frameSize?: number;
}

interface EnvelopeRequest {
  samples: Float32Array;
  sampleRate: number;
  duration?: number;
  frameSize?: number;
  kernel: EnvelopeKernel | null;
  onProgress?: (fraction: number) => void;
}

function* envelopeGeneratorFor(request: EnvelopeRequest): Generator<void, OnsetEnvelope, void> {
  const { samples, sampleRate, duration, onProgress } = request;
  const totalDuration = envelopeDuration(samples.length, sampleRate, duration);
  const geometry = envelopeGeometry(sampleRate);
  const frameSize = request.frameSize ?? geometry.frameSize;
  const hop = geometry.hop;
  const frameRate = geometry.frameRate;
  const totalFrames = envelopeFrameCount(totalDuration, frameRate);
  const flux = new Float32Array(totalFrames);
  const level = new Float32Array(totalFrames);
  const input: ChunkInput = {
    samples,
    sampleRate,
    flux,
    level,
    hop,
    frameSize,
    totalFrames,
    onProgress,
  };
  const slot = request.kernel ? request.kernel.acquire(sampleRate, frameSize, hop) : null;
  if (slot) yield* wasmChunkGenerator(input, slot);
  else yield* fallbackChunkGenerator(input);
  const values = centerFlux(flux, geometry.halfWindow);
  onProgress?.(1);
  return { values, level, frameRate, duration: totalDuration };
}

export function* onsetEnvelopeGenerator(
  samples: Float32Array,
  sampleRate: number,
  duration?: number,
  options: OnsetOptions = {},
): Generator<void, OnsetEnvelope, void> {
  return yield* envelopeGeneratorFor({
    samples,
    sampleRate,
    duration,
    kernel: getEnvelopeKernel(),
    onProgress: options.onProgress,
  });
}

export function computeOnsetEnvelopeWith(
  samples: Float32Array,
  sampleRate: number,
  options: EnvelopeRunOptions = {},
): OnsetEnvelope {
  return driveSync(
    envelopeGeneratorFor({
      samples,
      sampleRate,
      duration: options.duration,
      frameSize: options.frameSize,
      kernel: options.kernel === undefined ? getEnvelopeKernel() : options.kernel,
    }),
  );
}

export function computeOnsetEnvelope(
  samples: Float32Array,
  sampleRate: number,
  duration?: number,
): OnsetEnvelope {
  return driveSync(onsetEnvelopeGenerator(samples, sampleRate, duration));
}

export async function computeOnsetEnvelopeChunked(
  samples: Float32Array,
  sampleRate: number,
  options: OnsetOptions & { signal?: AbortSignal; duration?: number } = {},
): Promise<OnsetEnvelope | null> {
  return driveAsync(
    onsetEnvelopeGenerator(samples, sampleRate, options.duration, { onProgress: options.onProgress }),
    options.signal,
  );
}
