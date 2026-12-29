import { describe, expect, test } from "bun:test";
import {
  analyzeEnvelope,
  analyzeEnvelopeChunked,
  computeOnsetEnvelope,
  computeOnsetEnvelopeChunked,
  estimateTempoInRange,
  type TempoAnalysis,
} from "./tempo-analysis";

const SR = 11025;

function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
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

function makeTrack(duration: number, fill: (buffer: Float32Array, random: () => number) => void, seed = 12345): Float32Array {
  const buffer = new Float32Array(Math.round(duration * SR));
  fill(buffer, createRandom(seed));
  return buffer;
}

function analyzeTrack(duration: number, fill: (buffer: Float32Array, random: () => number) => void, seed = 12345): { analysis: TempoAnalysis | null; envelope: ReturnType<typeof computeOnsetEnvelope> } {
  const samples = makeTrack(duration, fill, seed);
  const envelope = computeOnsetEnvelope(samples, SR, duration);
  return { analysis: analyzeEnvelope(envelope, duration), envelope };
}

function expectValidAnalysis(analysis: TempoAnalysis | null): TempoAnalysis {
  expect(analysis).not.toBeNull();
  const result = analysis!;
  expect(result.segments.length).toBeGreaterThan(0);
  expect(result.segments[0]?.startTime).toBe(0);
  expect(result.confidence).toBeGreaterThanOrEqual(0);
  expect(result.confidence).toBeLessThanOrEqual(1);
  for (const segment of result.segments) {
    expect(segment.bpm).toBeGreaterThanOrEqual(30);
    expect(segment.bpm).toBeLessThanOrEqual(300);
  }
  for (let i = 1; i < result.segments.length; i += 1) {
    expect(result.segments[i]!.startTime).toBeGreaterThan(result.segments[i - 1]!.startTime);
  }
  for (let i = 1; i < result.beatTimes.length; i += 1) {
    expect(result.beatTimes[i]!).toBeGreaterThan(result.beatTimes[i - 1]!);
  }
  return result;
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

describe("computeOnsetEnvelope", () => {
  test("locates a single click near its true time and reports first signal", () => {
    const samples = makeTrack(3, (buffer, random) => {
      addKick(buffer, 1, 1, random);
    });
    const envelope = computeOnsetEnvelope(samples, SR, 3);
    let peak = 0;
    for (let i = 1; i < envelope.values.length; i += 1) {
      if ((envelope.values[i] ?? 0) > (envelope.values[peak] ?? 0)) peak = i;
    }
    const peakTime = peak / envelope.frameRate;
    expect(Math.abs(peakTime - 1)).toBeLessThan(0.04);
    expect(envelope.frameRate).toBeGreaterThan(80);
    expect(envelope.frameRate).toBeLessThan(120);
    expect(envelope.values.length).toBeGreaterThan(Math.round(envelope.duration * 80));
  });

  test("returns zero envelope for silence", () => {
    const envelope = computeOnsetEnvelope(new Float32Array(SR * 2), SR, 2);
    let total = 0;
    for (const value of envelope.values) total += value;
    expect(total).toBe(0);
  });

  test("chunked computation matches synchronous output and honours abort", async () => {
    const samples = makeTrack(6, (buffer, random) => {
      for (let t = 0.2; t < 6; t += 0.5) addKick(buffer, t, 0.8, random);
    });
    const sync = computeOnsetEnvelope(samples, SR, 6);
    const chunked = await computeOnsetEnvelopeChunked(samples, SR, { duration: 6 });
    expect(chunked).not.toBeNull();
    expect(chunked!.values.length).toBe(sync.values.length);
    for (let i = 0; i < sync.values.length; i += 37) {
      expect(chunked!.values[i]!).toBeCloseTo(sync.values[i]!, 5);
    }
    const controller = new AbortController();
    controller.abort();
    const aborted = await computeOnsetEnvelopeChunked(samples, SR, { duration: 6, signal: controller.signal });
    expect(aborted).toBeNull();
  });
});

describe("analyzeEnvelope", () => {
  test("detects a steady 120 BPM click track with an accurate phase", () => {
    const { analysis } = analyzeTrack(20, (buffer, random) => {
      for (let t = 0.25; t < 20; t += 0.5) addKick(buffer, t, 0.8, random);
    });
    const result = expectValidAnalysis(analysis);
    expect(result.segments.length).toBe(1);
    expect(Math.abs((result.segments[0]?.bpm ?? 0) - 120)).toBeLessThanOrEqual(1);
    expect(result.beatTimes.length).toBeGreaterThanOrEqual(38);
    expect(result.beatTimes.length).toBeLessThanOrEqual(41);
    expect(result.firstSignalAt).not.toBeNull();
    expect(Math.abs((result.firstSignalAt ?? 0) - 0.25)).toBeLessThan(0.08);
    expect(result.confidence).toBeGreaterThan(0.5);
    const expected: number[] = [];
    for (let t = 0.25; t < 20; t += 0.5) expected.push(t);
    expect(maxPhaseError(result.beatTimes, expected)).toBeLessThan(0.05);
  });

  test("detects a tempo change from 120 to 140 BPM near the boundary", () => {
    const { analysis } = analyzeTrack(40, (buffer, random) => {
      for (let t = 0.25; t < 20; t += 0.5) addKick(buffer, t, 0.8, random);
      for (let t = 20; t < 40; t += 60 / 140) addKick(buffer, t, 0.8, random);
    });
    const result = expectValidAnalysis(analysis);
    expect(result.segments.length).toBe(2);
    expect(Math.abs((result.segments[0]?.bpm ?? 0) - 120)).toBeLessThanOrEqual(1);
    expect(Math.abs((result.segments[1]?.bpm ?? 0) - 140)).toBeLessThanOrEqual(1);
    const boundary = result.segments[1]?.startTime ?? 0;
    expect(Math.abs(boundary - 20)).toBeLessThan(1.5);
    const lastBeat = result.beatTimes[result.beatTimes.length - 1] ?? 0;
    expect(lastBeat).toBeGreaterThan(38);
    expect(lastBeat).toBeLessThanOrEqual(40);
    const firstBeat = result.beatTimes[0] ?? 0;
    expect(firstBeat).toBeLessThan(2);
  });

  test("handles a quiet 90 BPM intro and covers the full song", () => {
    const { analysis } = analyzeTrack(24, (buffer, random) => {
      for (let t = 0.2; t < 24; t += 60 / 90) addKick(buffer, t, t < 8 ? 0.04 : 0.8, random);
    });
    const result = expectValidAnalysis(analysis);
    expect(result.segments.length).toBe(1);
    expect(Math.abs((result.segments[0]?.bpm ?? 0) - 90)).toBeLessThanOrEqual(1);
    expect(result.firstSignalAt).not.toBeNull();
    expect(result.firstSignalAt!).toBeLessThan(0.5);
    expect(result.beatTimes[result.beatTimes.length - 1] ?? 0).toBeGreaterThan(23);
  });

  test("keeps the beat grid running through a silent intro and reports firstSignalAt", () => {
    const { analysis } = analyzeTrack(24, (buffer, random) => {
      for (let t = 8.25; t < 24; t += 0.5) addKick(buffer, t, 0.8, random);
    });
    const result = expectValidAnalysis(analysis);
    expect(result.segments.length).toBe(1);
    expect(Math.abs((result.segments[0]?.bpm ?? 0) - 120)).toBeLessThanOrEqual(1);
    expect(result.firstSignalAt).not.toBeNull();
    expect(Math.abs((result.firstSignalAt ?? 0) - 8.25)).toBeLessThan(0.2);
    expect(result.beatTimes[0] ?? Infinity).toBeLessThan(1);
    expect(result.beatTimes[result.beatTimes.length - 1] ?? 0).toBeGreaterThan(23);
  });

  test("detects 128 BPM with off-beat hi-hats without doubling the tempo", () => {
    const { analysis } = analyzeTrack(20, (buffer, random) => {
      const period = 60 / 128;
      for (let k = 0, t = 0.2; t < 20; k += 1, t += period) {
        addKick(buffer, t, 0.8, random);
        if (k % 2 === 1) addSnare(buffer, t, 0.35, random);
        addHat(buffer, t + period / 2, 0.3, random);
      }
    });
    const result = expectValidAnalysis(analysis);
    expect(result.segments.length).toBe(1);
    expect(Math.abs((result.segments[0]?.bpm ?? 0) - 128)).toBeLessThanOrEqual(1);
  });

  test("detects three tempo regions with boundaries near the true changes", () => {
    const { analysis } = analyzeTrack(45, (buffer, random) => {
      for (let t = 0.25; t < 15; t += 60 / 100) addKick(buffer, t, 0.8, random);
      for (let t = 15; t < 30; t += 0.5) addKick(buffer, t, 0.8, random);
      for (let t = 30; t < 45; t += 60 / 140) addKick(buffer, t, 0.8, random);
    });
    const result = expectValidAnalysis(analysis);
    expect(result.segments.length).toBe(3);
    expect(Math.abs((result.segments[0]?.bpm ?? 0) - 100)).toBeLessThanOrEqual(1);
    expect(Math.abs((result.segments[1]?.bpm ?? 0) - 120)).toBeLessThanOrEqual(1);
    expect(Math.abs((result.segments[2]?.bpm ?? 0) - 140)).toBeLessThanOrEqual(1);
    expect(Math.abs((result.segments[1]?.startTime ?? 0) - 15)).toBeLessThan(2);
    expect(Math.abs((result.segments[2]?.startTime ?? 0) - 30)).toBeLessThan(2);
  });

  test("returns null for noise, silence, and very short clips", () => {
    const noise = analyzeTrack(12, (buffer, random) => {
      for (let i = 0; i < buffer.length; i += 1) buffer[i] = (random() * 2 - 1) * 0.3;
    }).analysis;
    expect(noise).toBeNull();

    const silence = analyzeTrack(8, () => {}).analysis;
    expect(silence).toBeNull();

    const shortClip = analyzeTrack(0.5, (buffer, random) => {
      addKick(buffer, 0.1, 0.8, random);
    }).analysis;
    expect(shortClip).toBeNull();
  });

  test("handles a two second clip without throwing", () => {
    const { analysis } = analyzeTrack(2, (buffer, random) => {
      for (let t = 0.1; t < 2; t += 0.5) addKick(buffer, t, 0.8, random);
    });
    if (analysis) {
      expectValidAnalysis(analysis);
      expect(Math.abs((analysis.segments[0]?.bpm ?? 0) - 120)).toBeLessThanOrEqual(5);
      expect(analysis.beatTimes.length).toBeGreaterThanOrEqual(3);
    }
  });

  test("produces beat grids consistent with each tempo segment", () => {
    const { analysis } = analyzeTrack(30, (buffer, random) => {
      for (let t = 0.25; t < 15; t += 0.5) addKick(buffer, t, 0.8, random);
      for (let t = 15; t < 30; t += 60 / 140) addKick(buffer, t, 0.8, random);
    });
    const result = expectValidAnalysis(analysis);
    for (let i = 1; i < result.segments.length; i += 1) {
      const start = result.segments[i]!.startTime;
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
});

describe("estimateTempoInRange", () => {
  test("estimates tempo and phase over a known range", () => {
    const { envelope } = analyzeTrack(20, (buffer, random) => {
      for (let t = 0.25; t < 20; t += 0.5) addKick(buffer, t, 0.8, random);
    });
    const estimate = estimateTempoInRange(envelope.values, envelope.frameRate, { startSeconds: 0, endSeconds: 20 });
    expect(estimate).not.toBeNull();
    expect(Math.abs((estimate?.bpm ?? 0) - 120)).toBeLessThanOrEqual(1);
    expect(Math.abs((estimate?.phaseSeconds ?? 0) - 0.25)).toBeLessThan(0.05);
    expect(estimate!.prominence).toBeGreaterThan(1.3);
  });
});

describe("analyzeEnvelopeChunked", () => {
  test("honours an aborted signal and reports progress up to 1", async () => {
    const samples = makeTrack(12, (buffer, random) => {
      for (let t = 0.25; t < 12; t += 0.5) addKick(buffer, t, 0.8, random);
    });
    const envelope = computeOnsetEnvelope(samples, SR, 12);
    const progress: number[] = [];
    const result = await analyzeEnvelopeChunked(envelope, {
      duration: 12,
      onProgress: (fraction) => progress.push(fraction),
    });
    expect(result).not.toBeNull();
    expect(progress[progress.length - 1]).toBe(1);
    for (let i = 1; i < progress.length; i += 1) {
      expect(progress[i]!).toBeGreaterThanOrEqual(progress[i - 1]!);
    }
    const controller = new AbortController();
    controller.abort();
    const aborted = await analyzeEnvelopeChunked(envelope, { duration: 12, signal: controller.signal });
    expect(aborted).toBeNull();
  });
});
