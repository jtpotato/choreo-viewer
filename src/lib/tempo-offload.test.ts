import { describe, expect, test } from "bun:test";
import {
  buildEnvelopePlan,
  envelopeGeometry,
  stitchEnvelope,
  type EnvelopePlan,
} from "../../scripts/prototype/tempo-offload";
import { createRng } from "./property-testing";
import { analyzeEnvelopeGenerator } from "./tempo-analyze";
import { onsetEnvelopeGenerator } from "./tempo-envelope";
import { driveSync } from "./tempo-scheduler";
import type { OnsetEnvelope, TempoAnalysis } from "./tempo-types";
import type { WorkerOutcome } from "./tempo-worker-client";

function clickTrack(sampleRate: number, duration: number, seed: number): Float32Array {
  const rng = createRng(seed);
  const samples = new Float32Array(Math.round(sampleRate * duration));
  const period = Math.round(sampleRate * 0.5);
  const kickLength = Math.round(sampleRate * 0.08);
  for (let start = Math.round(sampleRate * 0.1); start < samples.length; start += period) {
    const length = Math.min(kickLength, samples.length - start);
    for (let index = 0; index < length; index += 1) {
      const x = index / sampleRate;
      const body = Math.sin(2 * Math.PI * (70 + 80 * Math.exp(-x * 40)) * x);
      const noise = 0.05 * (rng() * 2 - 1);
      samples[start + index] = (samples[start + index] ?? 0) + 0.8 * Math.exp(-x * 30) * body + noise;
    }
  }
  return samples;
}

function mainEnvelope(samples: Float32Array, sampleRate: number, duration: number): OnsetEnvelope {
  return driveSync(onsetEnvelopeGenerator(samples, sampleRate, duration));
}

function runChunksInProcess(
  samples: Float32Array,
  sampleRate: number,
  plan: EnvelopePlan,
): WorkerOutcome<OnsetEnvelope>[] {
  return plan.chunks.map((chunk) => {
    const slice = samples.slice(chunk.sampleStart, chunk.sampleEnd);
    const result = driveSync(onsetEnvelopeGenerator(slice, sampleRate, chunk.sliceDuration));
    return { status: "ok", result };
  });
}

function maxAbsDiff(left: Float32Array, right: Float32Array): number {
  expect(left.length).toBe(right.length);
  let max = 0;
  for (let index = 0; index < left.length; index += 1) {
    max = Math.max(max, Math.abs((left[index] ?? 0) - (right[index] ?? 0)));
  }
  return max;
}

function expectPlanPartition(plan: EnvelopePlan, samples: Float32Array, sampleRate: number): void {
  const geometry = envelopeGeometry(sampleRate);
  expect(geometry.hop).toBe(Math.max(1, Math.round(sampleRate / 100)));
  expect(plan.frameRate).toBe(sampleRate / geometry.hop);
  expect(plan.totalFrames).toBe(Math.max(1, Math.ceil(plan.totalDuration * plan.frameRate) + 1));
  let nextFrame = 0;
  for (const chunk of plan.chunks) {
    expect(chunk.f0).toBe(nextFrame);
    expect(chunk.coreLen).toBeGreaterThan(0);
    nextFrame = chunk.f0 + chunk.coreLen;
    expect(chunk.localCoreStart).toBeGreaterThanOrEqual(0);
    expect(chunk.localCoreStart + chunk.coreLen).toBeLessThanOrEqual(chunk.localTotalFrames);
    expect(chunk.sampleStart).toBeGreaterThanOrEqual(0);
    expect(chunk.sampleStart).toBeLessThanOrEqual(samples.length);
    expect(chunk.sampleEnd).toBeGreaterThanOrEqual(chunk.sampleStart);
    expect(chunk.sampleEnd).toBeLessThanOrEqual(samples.length);
    expect(chunk.sliceDuration).toBeGreaterThan(0);
  }
  expect(nextFrame).toBe(plan.totalFrames);
}

function analyze(envelope: OnsetEnvelope, duration: number): TempoAnalysis | null {
  return driveSync(analyzeEnvelopeGenerator(envelope, duration));
}

function expectSameAnalysis(left: TempoAnalysis | null, right: TempoAnalysis | null): void {
  expect(right).toEqual(left);
}

function verifyWorkerCount(input: {
  samples: Float32Array;
  sampleRate: number;
  duration: number;
  reference: OnsetEnvelope;
  referenceAnalysis: TempoAnalysis | null;
  workerCount: number;
}): void {
  const { samples, sampleRate, duration, reference, referenceAnalysis, workerCount } = input;
  const plan = buildEnvelopePlan(samples, sampleRate, duration, workerCount);
  expect(plan.chunks.length).toBeLessThanOrEqual(workerCount);
  expectPlanPartition(plan, samples, sampleRate);
  const outcomes = runChunksInProcess(samples, sampleRate, plan);
  const stitched = stitchEnvelope(plan, outcomes);
  expect(stitched).not.toBeNull();
  if (!stitched) return;
  expect(stitched.frameRate).toBe(reference.frameRate);
  expect(stitched.duration).toBe(reference.duration);
  expect(maxAbsDiff(stitched.values, reference.values)).toBeLessThanOrEqual(1e-5);
  expect(maxAbsDiff(stitched.level, reference.level)).toBeLessThanOrEqual(1e-5);
  expectSameAnalysis(analyze(stitched, duration), referenceAnalysis);
}

describe("offloaded envelope equivalence", () => {
  test("parallel chunks stitch to the main-thread envelope across rates, durations and worker counts", () => {
    const rates = [8000, 11025, 22050, 44100];
    const durations = [1.5, 4, 7.5];
    const workerCounts = [1, 2, 3, 6];
    for (let rateIndex = 0; rateIndex < rates.length; rateIndex += 1) {
      const sampleRate = rates[rateIndex]!;
      for (let durationIndex = 0; durationIndex < durations.length; durationIndex += 1) {
        const duration = durations[durationIndex]!;
        const samples = clickTrack(sampleRate, duration, 0x0ff10ad + rateIndex * 31 + durationIndex);
        const reference = mainEnvelope(samples, sampleRate, duration);
        const referenceAnalysis = analyze(reference, duration);
        if (duration >= 4) expect(referenceAnalysis).not.toBeNull();
        for (const workerCount of workerCounts) {
          verifyWorkerCount({ samples, sampleRate, duration, reference, referenceAnalysis, workerCount });
        }
      }
    }
  });

  test("stitch rejects failed chunks and mismatched frame rates", () => {
    const samples = clickTrack(11025, 4, 0x57c7);
    const plan = buildEnvelopePlan(samples, 11025, 4, 3);
    const outcomes = runChunksInProcess(samples, 11025, plan);
    const failed = outcomes.map((outcome, index) => (index === 1 ? { status: "error" as const } : outcome));
    expect(stitchEnvelope(plan, failed)).toBeNull();
    const wrongRate = outcomes.map((outcome, index) => {
      if (index !== 0 || outcome.status !== "ok") return outcome;
      return { status: "ok" as const, result: { ...outcome.result, frameRate: outcome.result.frameRate + 1 } };
    });
    expect(stitchEnvelope(plan, wrongRate)).toBeNull();
    const shortChunk = outcomes.map((outcome, index) => {
      if (index !== 0 || outcome.status !== "ok") return outcome;
      const values = outcome.result.values.subarray(0, 2);
      const level = outcome.result.level.subarray(0, 2);
      return { status: "ok" as const, result: { ...outcome.result, values, level } };
    });
    expect(stitchEnvelope(plan, shortChunk)).toBeNull();
    expect(stitchEnvelope(plan, outcomes.slice(0, 1))).toBeNull();
  });

  test("chunk geometry covers the envelope window padding", () => {
    const rates = [8000, 11025, 16000, 22050, 32000, 44100, 48000];
    for (const rate of rates) {
      const geometry = envelopeGeometry(rate);
      expect(geometry.halfSize).toBeGreaterThanOrEqual(16);
      expect(geometry.padLeft).toBeGreaterThan(geometry.halfWindow);
      expect(geometry.frameRate).toBeCloseTo(100, 0);
    }
  });

  test("empty or single-frame chunks are skipped while the partition stays complete", () => {
    const samples = clickTrack(11025, 1, 0x5);
    const plan = buildEnvelopePlan(samples, 11025, 1, 64);
    let covered = 0;
    for (const chunk of plan.chunks) {
      expect(chunk.coreLen).toBeGreaterThan(0);
      covered += chunk.coreLen;
      expect(chunk.localTotalFrames).toBeGreaterThan(0);
    }
    expect(covered).toBe(plan.totalFrames);
  });
});
