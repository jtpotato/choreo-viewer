import { ENVELOPE_RATE, LOG_GAMMA } from "./tempo-constants";
import { createFft } from "./tempo-fft";
import { driveAsync, driveSync } from "./tempo-scheduler";
import type { OnsetEnvelope, OnsetOptions } from "./tempo-types";
import { buildPrefixSums } from "./tempo-util";

interface BandPlan {
  weights: Float32Array;
  maxBin: number;
}

function frameSizeForRate(sampleRate: number): number {
  return sampleRate <= 12000 ? 512 : sampleRate <= 24000 ? 1024 : 2048;
}

function buildHannWindow(frameSize: number): Float32Array {
  const window = new Float32Array(frameSize);
  for (let index = 0; index < frameSize; index += 1) {
    window[index] = 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / frameSize);
  }
  return window;
}

function buildBandPlan(sampleRate: number, frameSize: number): BandPlan {
  const binWidth = sampleRate / frameSize;
  const maxBin = Math.min(frameSize / 2 - 1, Math.floor(4800 / binWidth));
  const weights = new Float32Array(maxBin + 1);
  for (let bin = 1; bin <= maxBin; bin += 1) {
    const frequency = bin * binWidth;
    weights[bin] = frequency < 35 ? 0.2 : frequency < 200 ? 1.4 : frequency < 1200 ? 0.9 : 0.35;
  }
  return { weights, maxBin };
}

interface FrameBuffers {
  samples: Float32Array;
  window: Float32Array;
  re: Float32Array;
  im: Float32Array;
}

interface FluxState {
  re: Float32Array;
  im: Float32Array;
  previous: Float32Array;
  weights: Float32Array;
  maxBin: number;
  magnitudeScale: number;
}

function fillAnalysisFrame(buffers: FrameBuffers, start: number): number {
  const frameSize = buffers.window.length;
  let sumSquares = 0;
  for (let offset = 0; offset < frameSize; offset += 1) {
    const index = start + offset;
    const sample = index >= 0 && index < buffers.samples.length ? (buffers.samples[index] ?? 0) : 0;
    sumSquares += sample * sample;
    buffers.re[offset] = sample * (buffers.window[offset] ?? 0);
    buffers.im[offset] = 0;
  }
  return Math.sqrt(sumSquares / frameSize);
}

function accumulateFrameFlux(state: FluxState): number {
  let sum = 0;
  for (let bin = 1; bin <= state.maxBin; bin += 1) {
    const real = state.re[bin] ?? 0;
    const imaginary = state.im[bin] ?? 0;
    const magnitude = Math.sqrt(real * real + imaginary * imaginary) * state.magnitudeScale;
    const logMagnitude = Math.log1p(LOG_GAMMA * magnitude);
    const difference = logMagnitude - (state.previous[bin] ?? 0);
    if (difference > 0) sum += difference * (state.weights[bin] ?? 0);
    state.previous[bin] = logMagnitude;
  }
  return sum;
}

function* centerFluxGenerator(flux: Float32Array, frameRate: number): Generator<void, void, void> {
  const totalFrames = flux.length;
  const halfWindow = Math.max(1, Math.round(frameRate * 0.25));
  const prefix = buildPrefixSums(flux);
  for (let frame = 0; frame < totalFrames; frame += 1) {
    const low = Math.max(0, frame - halfWindow);
    const high = Math.min(totalFrames, frame + halfWindow + 1);
    const mean = ((prefix[high] ?? 0) - (prefix[low] ?? 0)) / (high - low);
    const value = (flux[frame] ?? 0) - mean;
    flux[frame] = value > 0 ? value : 0;
    if ((frame & 255) === 255) yield;
  }
}

export function* onsetEnvelopeGenerator(
  samples: Float32Array,
  sampleRate: number,
  duration?: number,
  options: OnsetOptions = {},
): Generator<void, OnsetEnvelope, void> {
  const length = samples.length;
  const totalDuration = duration && duration > 0 ? duration : length / sampleRate;
  const frameSize = frameSizeForRate(sampleRate);
  const hop = Math.max(1, Math.round(sampleRate / ENVELOPE_RATE));
  const frameRate = sampleRate / hop;
  const totalFrames = Math.max(1, Math.ceil(totalDuration * frameRate) + 1);
  const window = buildHannWindow(frameSize);
  const fft = createFft(frameSize);
  const re = new Float32Array(frameSize);
  const im = new Float32Array(frameSize);
  const { weights, maxBin } = buildBandPlan(sampleRate, frameSize);
  const previous = new Float32Array(maxBin + 1);
  const flux = new Float32Array(totalFrames);
  const level = new Float32Array(totalFrames);
  const magnitudeScale = 2 / frameSize;
  const half = frameSize >> 1;
  const buffers: FrameBuffers = { samples, window, re, im };
  const fluxState: FluxState = { re, im, previous, weights, maxBin, magnitudeScale };
  for (let frame = 0; frame < totalFrames; frame += 1) {
    const start = frame * hop - half;
    level[frame] = fillAnalysisFrame(buffers, start);
    fft.transform(re, im);
    flux[frame] = accumulateFrameFlux(fluxState);
    if ((frame & 7) === 7) {
      options.onProgress?.((frame + 1) / totalFrames);
      yield;
    }
  }
  yield* centerFluxGenerator(flux, frameRate);
  options.onProgress?.(1);
  return { values: flux, level, frameRate, duration: totalDuration };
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
