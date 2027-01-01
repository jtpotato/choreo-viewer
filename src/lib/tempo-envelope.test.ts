import { describe, expect, test } from "bun:test";
import { LOG_GAMMA } from "./tempo-constants";
import { analyzeEnvelope } from "./tempo-analyze";
import { computeOnsetEnvelope, computeOnsetEnvelopeWith } from "./tempo-envelope";
import { envelopeTablesFor, getEnvelopeKernel } from "./tempo-envelope-wasm";
import { createRealFft } from "./tempo-fft";
import { createRng, randFloat, randInt } from "./property-testing";

const SAMPLE_RATES = [8000, 11025, 22050, 44100] as const;
const FLUX_ATOL = 4e-5;
const FLUX_RTOL = 6e-4;
const LEVEL_ATOL = 5e-7;
const LEVEL_RTOL = 1e-6;
const NAIVE_FLUX_RTOL = 1e-5;

function naiveMagnitude(frame: Float32Array, bin: number): number {
  let real = 0;
  let imaginary = 0;
  for (let index = 0; index < frame.length; index += 1) {
    const angle = (-2 * Math.PI * bin * index) / frame.length;
    real += frame[index] * Math.cos(angle);
    imaginary += frame[index] * Math.sin(angle);
  }
  return Math.hypot(real, imaginary);
}

interface SyntheticSignal {
  label: string;
  samples: Float32Array;
  duration: number;
  expectAnalysis: boolean;
}

interface KernelFrameConfig {
  sampleRate: number;
  frameSize: number;
  hop: number;
  frames: number;
}

interface NaiveFluxContext {
  frameSize: number;
  maxBin: number;
  scale: number;
  weights: Float32Array;
  previous: Float32Array;
}

function addKick(samples: Float32Array, sampleRate: number, time: number, amplitude: number): void {
  const start = Math.round(time * sampleRate);
  const length = Math.round(0.12 * sampleRate);
  for (let offset = 0; offset < length; offset += 1) {
    const index = start + offset;
    if (index >= samples.length) break;
    const x = offset / sampleRate;
    const envelope = Math.exp(-x * 28);
    const body = Math.sin(2 * Math.PI * (55 + 90 * Math.exp(-x * 40)) * x);
    samples[index] = (samples[index] ?? 0) + amplitude * envelope * body * 0.9;
  }
}

function kickTrack(sampleRate: number, seconds: number, bpm: number, amplitude: number): Float32Array {
  const samples = new Float32Array(Math.round(seconds * sampleRate));
  const interval = 60 / bpm;
  for (let time = 0.1; time < seconds - 0.1; time += interval) {
    addKick(samples, sampleRate, time, amplitude);
  }
  return samples;
}

function noiseTrack(sampleRate: number, seconds: number, rng: () => number): Float32Array {
  const samples = new Float32Array(Math.round(seconds * sampleRate));
  for (let index = 0; index < samples.length; index += 1) samples[index] = randFloat(rng, -0.5, 0.5);
  return samples;
}

function toneTrack(sampleRate: number, seconds: number, frequency: number, amplitude: number): Float32Array {
  const samples = new Float32Array(Math.round(seconds * sampleRate));
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = amplitude * Math.sin((2 * Math.PI * frequency * index) / sampleRate);
  }
  return samples;
}

function buildSignals(sampleRate: number, rng: () => number): SyntheticSignal[] {
  const seconds = 4;
  const bpm = randInt(rng, 70, 160);
  return [
    { label: "kicks", samples: kickTrack(sampleRate, seconds, 120, 0.8), duration: seconds, expectAnalysis: true },
    { label: "random-kicks", samples: kickTrack(sampleRate, seconds, bpm, randFloat(rng, 0.2, 1)), duration: seconds, expectAnalysis: true },
    { label: "quiet-kicks", samples: kickTrack(sampleRate, 20, 120, 0.0003), duration: 20, expectAnalysis: true },
    { label: "noise", samples: noiseTrack(sampleRate, seconds, rng), duration: seconds, expectAnalysis: false },
    { label: "tone", samples: toneTrack(sampleRate, seconds, 440, 0.3), duration: seconds, expectAnalysis: false },
    { label: "silence", samples: new Float32Array(Math.round(sampleRate * seconds)), duration: seconds, expectAnalysis: false },
  ];
}

function assertArrayClose(actual: Float32Array, expected: Float32Array, atol: number, rtol: number): void {
  expect(actual.length).toBe(expected.length);
  let worst = 0;
  for (let index = 0; index < actual.length; index += 1) {
    const a = actual[index] ?? 0;
    const b = expected[index] ?? 0;
    if (!Number.isFinite(a) || !Number.isFinite(b)) {
      worst = Infinity;
      break;
    }
    const excess = Math.abs(a - b) - (atol + rtol * Math.max(Math.abs(a), Math.abs(b)));
    if (excess > worst) worst = excess;
  }
  expect(worst).toBeLessThanOrEqual(0);
}

function assertSameAnalysis(
  wasm: ReturnType<typeof computeOnsetEnvelopeWith>,
  fallback: ReturnType<typeof computeOnsetEnvelopeWith>,
  duration: number,
  expectAnalysis: boolean,
): void {
  const wasmAnalysis = analyzeEnvelope(wasm, duration);
  const fallbackAnalysis = analyzeEnvelope(fallback, duration);
  if (expectAnalysis) {
    expect(wasmAnalysis).not.toBeNull();
    expect(fallbackAnalysis).not.toBeNull();
  }
  expect(wasmAnalysis === null).toBe(fallbackAnalysis === null);
  if (!wasmAnalysis || !fallbackAnalysis) return;
  expect(wasmAnalysis.segments).toEqual(fallbackAnalysis.segments);
  expect(wasmAnalysis.beatTimes.length).toBe(fallbackAnalysis.beatTimes.length);
  expect(wasmAnalysis.firstSignalAt).toBe(fallbackAnalysis.firstSignalAt);
}

interface AgreementOptions {
  frameSize?: number;
  expectAnalysis?: boolean;
}

function peakMagnitude(values: Float32Array): number {
  let peak = 0;
  for (let index = 0; index < values.length; index += 1) {
    const magnitude = Math.abs(values[index] ?? 0);
    if (magnitude > peak) peak = magnitude;
  }
  return peak;
}

function assertPathsAgree(
  samples: Float32Array,
  sampleRate: number,
  duration: number,
  options: AgreementOptions = {},
): void {
  const { frameSize, expectAnalysis = false } = options;
  const kernel = getEnvelopeKernel();
  expect(kernel).not.toBeNull();
  const wasm = computeOnsetEnvelopeWith(samples, sampleRate, { kernel, duration, frameSize });
  const fallback = computeOnsetEnvelopeWith(samples, sampleRate, { kernel: null, duration, frameSize });
  const signalPeak = peakMagnitude(samples);
  const fluxPeak = Math.max(...wasm.values);
  const levelPeak = Math.max(...wasm.level);
  if (signalPeak > 0) {
    expect(fluxPeak).toBeGreaterThan(0);
    expect(levelPeak).toBeGreaterThan(0);
  } else {
    expect(fluxPeak).toBe(0);
    expect(levelPeak).toBe(0);
  }
  assertArrayClose(wasm.values, fallback.values, FLUX_ATOL, FLUX_RTOL);
  assertArrayClose(wasm.level, fallback.level, LEVEL_ATOL, LEVEL_RTOL);
  assertSameAnalysis(wasm, fallback, duration, expectAnalysis);
}

function hannValue(index: number, frameSize: number): number {
  return 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / frameSize);
}

function naiveMagnitudeAt(samples: Float32Array, offset: number, bin: number, frameSize: number): number {
  let real = 0;
  let imaginary = 0;
  for (let index = 0; index < frameSize; index += 1) {
    const sample = (samples[offset + index] ?? 0) * hannValue(index, frameSize);
    const angle = (-2 * Math.PI * bin * index) / frameSize;
    real += sample * Math.cos(angle);
    imaginary += sample * Math.sin(angle);
  }
  return Math.hypot(real, imaginary);
}

function naiveFluxFrame(samples: Float32Array, offset: number, context: NaiveFluxContext): number {
  let sum = 0;
  for (let bin = 1; bin <= context.maxBin; bin += 1) {
    const magnitude = naiveMagnitudeAt(samples, offset, bin, context.frameSize);
    const logMagnitude = Math.log(1 + context.scale * magnitude);
    const difference = logMagnitude - (context.previous[bin] ?? 0);
    if (difference > 0) sum += difference * (context.weights[bin] ?? 0);
    context.previous[bin] = logMagnitude;
  }
  return sum;
}

function rawLevelAt(samples: Float32Array, offset: number, frameSize: number): number {
  let sumSquares = 0;
  for (let index = 0; index < frameSize; index += 1) {
    const sample = samples[offset + index] ?? 0;
    sumSquares += sample * sample;
  }
  return Math.sqrt(sumSquares / frameSize);
}

function runKernelFrames(input: Float32Array, config: KernelFrameConfig): { flux: Float32Array; level: Float32Array } {
  const kernel = getEnvelopeKernel();
  expect(kernel).not.toBeNull();
  const slot = kernel!.acquire(config.sampleRate, config.frameSize, config.hop);
  expect(slot).not.toBeNull();
  try {
    slot!.inputView.fill(0);
    slot!.inputView.set(input);
    slot!.process();
    return {
      flux: Float32Array.from(slot!.fluxView.subarray(0, config.frames)),
      level: Float32Array.from(slot!.levelView.subarray(0, config.frames)),
    };
  } finally {
    slot!.release();
  }
}

function realFftMagnitude(plan: ReturnType<typeof createRealFft>, frame: Float32Array, bin: number): number {
  const zr = new Float32Array(plan.half);
  const zi = new Float32Array(plan.half);
  for (let index = 0; index < plan.half; index += 1) {
    zr[index] = frame[2 * index];
    zi[index] = frame[2 * index + 1];
  }
  plan.transform(zr, zi);
  const mirror = plan.half - bin;
  const ar = zr[bin];
  const ai = zi[bin];
  const br = zr[mirror];
  const bi = zi[mirror];
  const er = (ar + br) * 0.5;
  const ei = (ai - bi) * 0.5;
  const dr = ar - br;
  const di = ai + bi;
  const ov = di * 0.5;
  const oi = dr * -0.5;
  const wr = plan.cosTable[bin];
  const wi = plan.sinTable[bin];
  const xr = er + wr * ov - wi * oi;
  const xi = ei + wr * oi + wi * ov;
  return Math.hypot(xr, xi);
}

describe("onset envelope invariants", () => {
  test("real FFT magnitudes match a naive DFT on seeded frames", () => {
    const rng = createRng(0x0ff7);
    for (const size of [64, 128, 256]) {
      const plan = createRealFft(size);
      for (let trial = 0; trial < 6; trial += 1) {
        const frame = new Float32Array(size);
        for (let index = 0; index < size; index += 1) frame[index] = randFloat(rng, -1, 1);
        for (let bin = 1; bin < plan.half; bin += 1) {
          const expected = naiveMagnitude(frame, bin);
          const actual = realFftMagnitude(plan, frame, bin);
          expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1e-3 * Math.max(1, expected));
        }
      }
    }
  });

  test("WASM kernel and JS fallback agree across rates, frame sizes, and signals", () => {
    const rng = createRng(0x5eed);
    for (const sampleRate of SAMPLE_RATES) {
      for (const signal of buildSignals(sampleRate, rng)) {
        assertPathsAgree(signal.samples, sampleRate, signal.duration, { expectAnalysis: signal.expectAnalysis });
      }
    }
    const samples = kickTrack(11025, 4, 120, 0.8);
    for (const frameSize of [32, 64, 128, 256, 512, 1024]) {
      assertPathsAgree(samples, 11025, 4, { frameSize, expectAnalysis: true });
    }
  });

  test("kernel flux matches a naive DFT on seeded random frames", () => {
    const rng = createRng(0x2f7a);
    const sampleRate = 11025;
    for (const frameSize of [64, 128, 256]) {
      const hop = frameSize / 4;
      const frames = 8;
      const needed = (frames - 1) * hop + frameSize;
      for (let trial = 0; trial < 3; trial += 1) {
        const input = new Float32Array(needed);
        for (let index = 0; index < needed; index += 1) input[index] = randFloat(rng, -1, 1);
        const tables = envelopeTablesFor(sampleRate, frameSize);
        const scale = (LOG_GAMMA * 2) / frameSize;
        const context: NaiveFluxContext = {
          frameSize,
          maxBin: tables.maxBin,
          scale,
          weights: tables.weights,
          previous: new Float32Array(tables.maxBin + 1),
        };
        const result = runKernelFrames(input, { sampleRate, frameSize, hop, frames });
        let worstFlux = 0;
        let worstLevel = 0;
        for (let frame = 0; frame < frames; frame += 1) {
          const expectedFlux = naiveFluxFrame(input, frame * hop, context);
          const actualFlux = result.flux[frame] ?? 0;
          const fluxError = Math.abs(actualFlux - expectedFlux) / Math.max(1, Math.abs(expectedFlux));
          worstFlux = Number.isFinite(fluxError) ? Math.max(worstFlux, fluxError) : Infinity;
          const expectedLevel = rawLevelAt(input, frame * hop, frameSize);
          const levelError = Math.abs((result.level[frame] ?? 0) - expectedLevel);
          worstLevel = Number.isFinite(levelError) ? Math.max(worstLevel, levelError) : Infinity;
        }
        expect(worstFlux).toBeLessThanOrEqual(NAIVE_FLUX_RTOL);
        expect(worstLevel).toBeLessThanOrEqual(LEVEL_ATOL);
      }
    }
  });

  test("stationary tones produce no sustained flux", () => {
    const rng = createRng(0x51a7e);
    const sampleRate = 11025;
    for (let trial = 0; trial < 10; trial += 1) {
      const frequency = randFloat(rng, 80, 4200);
      const amplitude = randFloat(rng, 0.05, 1);
      const phase = randFloat(rng, 0, Math.PI * 2);
      const samples = new Float32Array(sampleRate * 2);
      for (let index = 0; index < samples.length; index += 1) {
        samples[index] = amplitude * Math.sin((2 * Math.PI * frequency * index) / sampleRate + phase);
      }
      const envelope = computeOnsetEnvelope(samples, sampleRate, 2);
      let peak = 0;
      for (let index = 20; index < envelope.values.length - 10; index += 1) {
        peak = Math.max(peak, envelope.values[index]);
      }
      expect(peak).toBeLessThan(0.05);
    }
  });
});
