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
import {
  ACCURACY_SPECS,
  SR,
  addKick,
  addKickRun,
  describeAnalysis,
  makeTrack,
  type Fill,
  type TrackOptions,
} from "./tempo-synthetic";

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

describe("tempo-analysis deterministic simulations", () => {
  for (const spec of ACCURACY_SPECS) {
    test(spec.name, () => {
      const { analysis } = analyzeTrack(spec.duration, spec.fill, { noiseFloor: spec.noiseFloor });
      expect(spec.verify(analysis), describeAnalysis(analysis)).toBe(true);
      if (analysis) expectValidAnalysis(analysis, spec.duration);
    });
  }

  test("keeps the beat grid aligned with tempo segments and millisecond-rounded", () => {
    const { analysis } = analyzeTrack(30, (buffer, random) => {
      addKickRun(buffer, { start: 0.25, end: 15, bpm: 120 }, random);
      addKickRun(buffer, { start: 15, end: 30, bpm: 140 }, random);
    });
    const result = expectTempos(analysis, 30, [120, 140]);
    expectBoundaries(result, [15], 2);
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
