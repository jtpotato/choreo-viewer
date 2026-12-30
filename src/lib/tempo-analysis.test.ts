import { describe, expect, test } from "bun:test";
import { createRng, randFloat } from "./property-testing";
import {
  analyzeEnvelope,
  analyzeEnvelopeChunked,
  computeOnsetEnvelope,
  computeOnsetEnvelopeChunked,
  estimateTempoInRange,
  type TempoAnalysis,
} from "./tempo-analysis";

const SR = 11025;
const DEFAULT_SEED = 12345;

type Fill = (buffer: Float32Array, random: () => number) => void;

interface TrackOptions {
  seed?: number;
  noiseFloor?: number;
}

interface KickRun {
  start: number;
  end: number;
  bpm: number;
  amplitude?: number;
}

interface Tone {
  duration: number;
  frequency: number;
  amplitude: number;
}

function addKick(buffer: Float32Array, time: number, amplitude: number, random: () => number): void {
  const start = Math.round(time * SR);
  const length = Math.round(0.12 * SR);
  for (let i = 0; i < length; i += 1) {
    const index = start + i;
    if (index < 0 || index >= buffer.length) continue;
    const x = i / SR;
    const envelope = Math.exp(-x * 28);
    const body = Math.sin(2 * Math.PI * (55 + 90 * Math.exp(-x * 40)) * x);
    const click = i < 40 ? (random() * 2 - 1) * 0.5 : 0;
    buffer[index] = (buffer[index] ?? 0) + amplitude * envelope * (body * 0.9 + click * 0.4);
  }
}

function addHat(buffer: Float32Array, time: number, amplitude: number, random: () => number): void {
  const start = Math.round(time * SR);
  const length = Math.round(0.035 * SR);
  let previous = 0;
  for (let i = 0; i < length; i += 1) {
    const index = start + i;
    if (index < 0 || index >= buffer.length) continue;
    const x = i / SR;
    const noise = random() * 2 - 1;
    const highPassed = noise - previous;
    previous = noise;
    buffer[index] = (buffer[index] ?? 0) + amplitude * Math.exp(-x * 90) * highPassed * 0.6;
  }
}

function addSnare(buffer: Float32Array, time: number, amplitude: number, random: () => number): void {
  const start = Math.round(time * SR);
  const length = Math.round(0.1 * SR);
  for (let i = 0; i < length; i += 1) {
    const index = start + i;
    if (index < 0 || index >= buffer.length) continue;
    const x = i / SR;
    buffer[index] = (buffer[index] ?? 0) + amplitude * Math.exp(-x * 35) * (random() * 2 - 1) * 0.7;
  }
}

function addTone(buffer: Float32Array, time: number, tone: Tone): void {
  const start = Math.round(time * SR);
  const length = Math.round(tone.duration * SR);
  for (let i = 0; i < length; i += 1) {
    const index = start + i;
    if (index < 0 || index >= buffer.length) continue;
    const x = i / SR;
    const envelope = Math.min(1, x * 20) * Math.exp(-x * 2);
    buffer[index] =
      (buffer[index] ?? 0)
      + tone.amplitude * envelope * (Math.sin(2 * Math.PI * tone.frequency * x) + 0.4 * Math.sin(2 * Math.PI * tone.frequency * 2 * x));
  }
}

function addKickRun(buffer: Float32Array, run: KickRun, random: () => number): void {
  const period = 60 / run.bpm;
  const amplitude = run.amplitude ?? 0.8;
  for (let time = run.start; time < run.end; time += period) addKick(buffer, time, amplitude, random);
}

function makeTrack(duration: number, fill: Fill, options: TrackOptions = {}): Float32Array {
  const buffer = new Float32Array(Math.round(duration * SR));
  const random = createRng(options.seed ?? DEFAULT_SEED);
  const noiseFloor = options.noiseFloor ?? 0;
  if (noiseFloor > 0) {
    for (let index = 0; index < buffer.length; index += 1) buffer[index] = (random() * 2 - 1) * noiseFloor;
  }
  fill(buffer, random);
  return buffer;
}

function analyzeTrack(duration: number, fill: Fill, options: TrackOptions = {}): {
  analysis: TempoAnalysis | null;
  envelope: ReturnType<typeof computeOnsetEnvelope>;
} {
  const samples = makeTrack(duration, fill, options);
  const envelope = computeOnsetEnvelope(samples, SR, duration);
  return { analysis: analyzeEnvelope(envelope, duration), envelope };
}

function expectValidAnalysis(analysis: TempoAnalysis | null, duration: number): TempoAnalysis {
  expect(analysis).not.toBeNull();
  const result = analysis!;
  expect(result.segments.length).toBeGreaterThan(0);
  expect(result.segments[0]!.startTime).toBe(0);
  expect(result.confidence).toBeGreaterThanOrEqual(0);
  expect(result.confidence).toBeLessThanOrEqual(1);
  for (const segment of result.segments) {
    expect(segment.bpm).toBeGreaterThanOrEqual(30);
    expect(segment.bpm).toBeLessThanOrEqual(300);
  }
  for (let index = 1; index < result.segments.length; index += 1) {
    expect(result.segments[index]!.startTime).toBeGreaterThan(result.segments[index - 1]!.startTime);
  }
  for (let index = 0; index < result.beatTimes.length; index += 1) {
    const beat = result.beatTimes[index]!;
    expect(beat).toBeGreaterThanOrEqual(0);
    expect(beat).toBeLessThanOrEqual(duration + 0.001);
    if (index > 0) expect(beat).toBeGreaterThan(result.beatTimes[index - 1]!);
  }
  return result;
}

function expectTempos(
  analysis: TempoAnalysis | null,
  duration: number,
  expectedBpms: number[],
  tolerance = 1,
): TempoAnalysis {
  const result = expectValidAnalysis(analysis, duration);
  expect(result.segments.length).toBe(expectedBpms.length);
  expectedBpms.forEach((bpm, index) => {
    expect(Math.abs(result.segments[index]!.bpm - bpm)).toBeLessThanOrEqual(tolerance);
  });
  return result;
}

function expectBoundaries(result: TempoAnalysis, boundaries: number[], tolerance: number): void {
  boundaries.forEach((boundary, index) => {
    expect(Math.abs(result.segments[index + 1]!.startTime - boundary)).toBeLessThanOrEqual(tolerance);
  });
}

function maxPhaseError(beatTimes: number[], expectedBeats: number[]): number {
  let worst = 0;
  for (const beat of beatTimes) {
    let nearest = Infinity;
    for (const expected of expectedBeats) {
      const error = Math.abs(beat - expected);
      if (error < nearest) nearest = error;
    }
    if (nearest > worst) worst = nearest;
  }
  return worst;
}

function popMix(buffer: Float32Array, random: () => number): void {
  const period = 60 / 110;
  for (let k = 0, t = 0.2; t < 60; k += 1, t += period) {
    addKick(buffer, t, 0.8, random);
    if (k % 2 === 1) addSnare(buffer, t, 0.45, random);
    addHat(buffer, t, 0.15, random);
    addHat(buffer, t + period / 2, 0.25, random);
  }
  for (let t = 0; t < 60; t += 2.2) {
    addTone(buffer, t, { duration: 2, frequency: 196, amplitude: 0.12 });
    addTone(buffer, t, { duration: 2, frequency: 247, amplitude: 0.1 });
    addTone(buffer, t, { duration: 2, frequency: 294, amplitude: 0.1 });
  }
  for (let t = 0.2; t < 60; t += period / 2) {
    addTone(buffer, t, { duration: 0.2, frequency: 110 + (Math.floor(t * 2) % 3) * 40, amplitude: 0.14 });
  }
}

describe("tempo-analysis deterministic simulations", () => {
  test("detects a steady 120 BPM track with accurate phase", () => {
    const { analysis } = analyzeTrack(60, (buffer, random) => {
      addKickRun(buffer, { start: 0.25, end: 60, bpm: 120 }, random);
    });
    const result = expectTempos(analysis, 60, [120]);
    expect(result.beatTimes.length).toBeGreaterThanOrEqual(118);
    expect(result.beatTimes.length).toBeLessThanOrEqual(122);
    expect(result.firstSignalAt).not.toBeNull();
    expect(Math.abs((result.firstSignalAt ?? 0) - 0.25)).toBeLessThan(0.08);
    expect(result.confidence).toBeGreaterThan(0.5);
    const expected: number[] = [];
    for (let time = 0.25; time < 60; time += 0.5) expected.push(time);
    expect(maxPhaseError(result.beatTimes, expected)).toBeLessThan(0.05);
    expect(result.beatTimes[result.beatTimes.length - 1] ?? 0).toBeGreaterThan(59);
  });

  test("detects a 120 to 140 BPM change near 30 s", () => {
    const { analysis } = analyzeTrack(60, (buffer, random) => {
      addKickRun(buffer, { start: 0.25, end: 30, bpm: 120 }, random);
      addKickRun(buffer, { start: 30, end: 60, bpm: 140 }, random);
    });
    const result = expectTempos(analysis, 60, [120, 140]);
    expectBoundaries(result, [30], 2);
    expect(result.beatTimes[0] ?? Infinity).toBeLessThan(2);
    expect(result.beatTimes[result.beatTimes.length - 1] ?? 0).toBeGreaterThan(58);
  });

  test("handles a quiet 90 BPM intro and covers the song", () => {
    const { analysis } = analyzeTrack(60, (buffer, random) => {
      for (let time = 0.2; time < 60; time += 60 / 90) addKick(buffer, time, time < 12 ? 0.04 : 0.8, random);
    });
    const result = expectTempos(analysis, 60, [90]);
    expect(result.firstSignalAt).not.toBeNull();
    expect(result.firstSignalAt ?? Infinity).toBeLessThan(1);
    expect(result.beatTimes[result.beatTimes.length - 1] ?? 0).toBeGreaterThan(59);
  });

  test("detects 128 BPM with off-beat hi-hats without doubling", () => {
    const { analysis } = analyzeTrack(60, (buffer, random) => {
      const period = 60 / 128;
      for (let k = 0, t = 0.2; t < 60; k += 1, t += period) {
        addKick(buffer, t, 0.8, random);
        if (k % 2 === 1) addSnare(buffer, t, 0.35, random);
        addHat(buffer, t + period / 2, 0.3, random);
      }
    });
    const result = expectTempos(analysis, 60, [128]);
    expect(result.beatTimes.length).toBeGreaterThanOrEqual(125);
    expect(result.beatTimes.length).toBeLessThanOrEqual(131);
  });

  test("detects 100, 120 and 140 BPM regions with boundaries near changes", () => {
    const { analysis } = analyzeTrack(60, (buffer, random) => {
      addKickRun(buffer, { start: 0.25, end: 20, bpm: 100 }, random);
      addKickRun(buffer, { start: 20, end: 40, bpm: 120 }, random);
      addKickRun(buffer, { start: 40, end: 60, bpm: 140 }, random);
    });
    const result = expectTempos(analysis, 60, [100, 120, 140]);
    expectBoundaries(result, [20, 40], 2);
  });

  test("detects a pop mix at 110 BPM over a noise floor", () => {
    const { analysis } = analyzeTrack(60, popMix, { noiseFloor: 0.025 });
    expectTempos(analysis, 60, [110]);
  });

  test("returns null for noise, silence and very short clips", () => {
    const noise = analyzeTrack(20, (buffer, random) => {
      for (let index = 0; index < buffer.length; index += 1) buffer[index] = (random() * 2 - 1) * 0.3;
    }).analysis;
    expect(noise).toBeNull();
    const silence = analyzeTrack(10, () => {}).analysis;
    expect(silence).toBeNull();
    const shortClip = analyzeTrack(0.5, (buffer, random) => {
      addKick(buffer, 0.1, 0.8, random);
    }).analysis;
    expect(shortClip).toBeNull();
  });

  test("keeps a two second clip valid", () => {
    const { analysis } = analyzeTrack(2, (buffer, random) => {
      addKickRun(buffer, { start: 0.1, end: 2, bpm: 120 }, random);
    });
    const result = expectTempos(analysis, 2, [120], 5);
    expect(result.beatTimes.length).toBeGreaterThanOrEqual(3);
  });

  test("keeps the beat grid aligned with tempo segments and millisecond-rounded", () => {
    const { analysis } = analyzeTrack(30, (buffer, random) => {
      addKickRun(buffer, { start: 0.25, end: 15, bpm: 120 }, random);
      addKickRun(buffer, { start: 15, end: 30, bpm: 140 }, random);
    });
    const result = expectTempos(analysis, 30, [120, 140]);
    for (let index = 1; index < result.segments.length; index += 1) {
      const start = result.segments[index]!.startTime;
      const firstAfterStart = result.beatTimes.find((beat) => beat >= start - 0.001);
      expect(firstAfterStart).toBeDefined();
      expect(Math.abs((firstAfterStart ?? 0) - start)).toBeLessThan(0.02);
    }
    for (const beat of result.beatTimes) {
      expect(beat).toBeGreaterThanOrEqual(0);
      expect(beat).toBeLessThanOrEqual(30.001);
      expect(Math.round(beat * 1000)).toBeCloseTo(beat * 1000, 6);
    }
  });

  test("stresses a five minute 128 BPM track", () => {
    const { analysis } = analyzeTrack(300, (buffer, random) => {
      addKickRun(buffer, { start: 0.2, end: 300, bpm: 128 }, random);
    });
    const result = expectTempos(analysis, 300, [128]);
    expect(result.beatTimes.length).toBeGreaterThanOrEqual(637);
    expect(result.beatTimes.length).toBeLessThanOrEqual(643);
    expect(result.beatTimes[result.beatTimes.length - 1] ?? 0).toBeGreaterThan(298);
  });

  test("locates onset envelope peaks and returns zero for silence", () => {
    const rng = createRng(0x0e5e01);
    for (let caseIndex = 0; caseIndex < 3; caseIndex += 1) {
      const clickTime = randFloat(rng, 0.3, 4.7);
      const samples = makeTrack(5, (buffer, random) => addKick(buffer, clickTime, 1, random));
      const envelope = computeOnsetEnvelope(samples, SR, 5);
      let peak = 0;
      for (let index = 1; index < envelope.values.length; index += 1) {
        if ((envelope.values[index] ?? 0) > (envelope.values[peak] ?? 0)) peak = index;
      }
      expect(Math.abs(peak / envelope.frameRate - clickTime)).toBeLessThan(0.04);
      expect(envelope.frameRate).toBeGreaterThan(80);
      expect(envelope.frameRate).toBeLessThan(120);
      expect(envelope.values.length).toBeGreaterThan(Math.round(envelope.duration * 80));
    }
    const silence = computeOnsetEnvelope(new Float32Array(SR * 2), SR, 2);
    let total = 0;
    for (const value of silence.values) total += value;
    expect(total).toBe(0);
  });

  test("chunked onset envelope matches sync and honours abort", async () => {
    const samples = makeTrack(6, (buffer, random) => {
      for (let time = 0.2; time < 6; time += 0.5) addKick(buffer, time, 0.8, random);
    });
    const sync = computeOnsetEnvelope(samples, SR, 6);
    const chunked = await computeOnsetEnvelopeChunked(samples, SR, { duration: 6 });
    expect(chunked).not.toBeNull();
    expect(chunked!.values.length).toBe(sync.values.length);
    for (let index = 0; index < sync.values.length; index += 37) {
      expect(chunked!.values[index]!).toBeCloseTo(sync.values[index]!, 5);
    }
    const controller = new AbortController();
    controller.abort();
    const aborted = await computeOnsetEnvelopeChunked(samples, SR, { duration: 6, signal: controller.signal });
    expect(aborted).toBeNull();
  });

  test("chunked analysis reports monotonic progress and honours abort", async () => {
    const samples = makeTrack(12, (buffer, random) => {
      for (let time = 0.25; time < 12; time += 0.5) addKick(buffer, time, 0.8, random);
    });
    const envelope = computeOnsetEnvelope(samples, SR, 12);
    const progress: number[] = [];
    const result = await analyzeEnvelopeChunked(envelope, {
      duration: 12,
      onProgress: (fraction) => progress.push(fraction),
    });
    expectValidAnalysis(result, 12);
    expect(progress[progress.length - 1]).toBe(1);
    for (let index = 1; index < progress.length; index += 1) {
      expect(progress[index]!).toBeGreaterThanOrEqual(progress[index - 1]!);
    }
    const controller = new AbortController();
    controller.abort();
    const aborted = await analyzeEnvelopeChunked(envelope, { duration: 12, signal: controller.signal });
    expect(aborted).toBeNull();
  });

  test("estimateTempoInRange finds tempo and phase over a known range", () => {
    const { envelope } = analyzeTrack(20, (buffer, random) => {
      for (let time = 0.25; time < 20; time += 0.5) addKick(buffer, time, 0.8, random);
    });
    const estimate = estimateTempoInRange(envelope.values, envelope.frameRate, { startSeconds: 0, endSeconds: 20 });
    expect(estimate).not.toBeNull();
    expect(Math.abs((estimate?.bpm ?? 0) - 120)).toBeLessThanOrEqual(1);
    expect(Math.abs((estimate?.phaseSeconds ?? 0) - 0.25)).toBeLessThan(0.05);
    expect(estimate!.prominence).toBeGreaterThan(1.3);
  });
});
