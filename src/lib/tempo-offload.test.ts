import { describe, expect, test } from "bun:test";
import {
  analyzeEnvelopeOffloaded,
  buildEnvelopePlan,
  computeOnsetEnvelopeOffloaded,
  stitchEnvelope,
  type EnvelopePlan,
} from "./tempo-offload";
import { createRng } from "./property-testing";
import { analyzeEnvelopeGenerator } from "./tempo-analyze";
import { envelopeGeometry, onsetEnvelopeGenerator } from "./tempo-envelope";
import { driveSync } from "./tempo-scheduler";
import type { OnsetEnvelope, TempoAnalysis } from "./tempo-types";
import type { WorkerOutcome } from "./tempo-worker-client";
import type { WorkerReply, WorkerRequest } from "./tempo-worker-protocol";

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

function continuousSignal(sampleRate: number, duration: number, seed: number): Float32Array {
  const rng = createRng(seed);
  const samples = new Float32Array(Math.round(sampleRate * duration));
  for (let index = 0; index < samples.length; index += 1) {
    const t = index / sampleRate;
    samples[index] = 0.5 * Math.sin(2 * Math.PI * (3 + 2 * Math.sin(t)) * t) + 0.2 * (rng() * 2 - 1);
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

interface ChunkedCase {
  samples: Float32Array;
  sampleRate: number;
  duration: number | undefined;
  reference: OnsetEnvelope;
  workerCount: number;
}

function expectChunkedMatches(input: ChunkedCase): void {
  const { samples, sampleRate, duration, reference, workerCount } = input;
  const plan = buildEnvelopePlan(samples, sampleRate, duration, workerCount);
  expectPlanPartition(plan, samples, sampleRate);
  const stitched = stitchEnvelope(plan, runChunksInProcess(samples, sampleRate, plan));
  expect(stitched).not.toBeNull();
  if (!stitched) return;
  expect(maxAbsDiff(stitched.values, reference.values)).toBeLessThanOrEqual(1e-5);
  expect(maxAbsDiff(stitched.level, reference.level)).toBeLessThanOrEqual(1e-5);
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
    const rates = [8000, 11025, 16000, 22050, 32000, 44100, 48000];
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

  test("continuous signals ending at the last sample match the main-thread envelope", () => {
    for (const sampleRate of [11025, 44100]) {
      const samples = continuousSignal(sampleRate, 3, 0xc047);
      for (const duration of [1.2, 4.5, undefined]) {
        const reference = driveSync(onsetEnvelopeGenerator(samples, sampleRate, duration));
        for (const workerCount of [2, 6, 8, 64]) {
          expectChunkedMatches({ samples, sampleRate, duration, reference, workerCount });
        }
      }
    }
  });

  test("durations longer than the decoded samples match the main-thread zero padding", () => {
    for (const sampleRate of [11025, 44100]) {
      const samples = clickTrack(sampleRate, 3, 0xdead);
      for (const duration of [4.5, undefined]) {
        const reference = driveSync(onsetEnvelopeGenerator(samples, sampleRate, duration));
        for (const workerCount of [2, 4]) {
          expectChunkedMatches({ samples, sampleRate, duration, reference, workerCount });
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
    expect(stitchEnvelope({ frameRate: 100, totalDuration: 1, totalFrames: 10, chunks: [] }, [])).toBeNull();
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

  test("workers beyond totalFrames skip empty chunks while coverage stays contiguous", () => {
    const workerCount = 200;
    const samples = clickTrack(11025, 1, 0x5);
    const plan = buildEnvelopePlan(samples, 11025, 1, workerCount);
    expect(plan.totalFrames).toBeGreaterThan(0);
    expect(plan.totalFrames).toBeLessThan(workerCount);
    expect(plan.chunks.length).toBeLessThan(workerCount);
    const skipped = validatePlanPartition(plan, workerCount);
    expect(skipped).toBeGreaterThan(0);
    const firstChunk = plan.chunks[0]!;
    const zeroChunk = { ...firstChunk, coreLen: 0 };
    expect(() =>
      validatePlanPartition({ ...plan, chunks: [...plan.chunks, zeroChunk] }, workerCount),
    ).toThrow();
    expect(() =>
      validatePlanPartition({ ...plan, chunks: plan.chunks.slice(0, -1) }, workerCount),
    ).toThrow();
  });
});

function validatePlanPartition(plan: EnvelopePlan, workerCount: number): number {
  let covered = 0;
  let skipped = 0;
  for (let index = 0; index < workerCount; index += 1) {
    const f0 = Math.floor((plan.totalFrames * index) / workerCount);
    const f1 = Math.floor((plan.totalFrames * (index + 1)) / workerCount);
    if (f1 <= f0) skipped += 1;
  }
  for (const chunk of plan.chunks) {
    expect(chunk.coreLen).toBeGreaterThan(0);
    expect(chunk.f0).toBe(covered);
    covered += chunk.coreLen;
    expect(chunk.localTotalFrames).toBeGreaterThan(0);
  }
  expect(covered).toBe(plan.totalFrames);
  return skipped;
}

interface StubOptions {
  failEnvelope: boolean;
  failAnalyze: boolean;
  progressBeforeFail: number;
  hold: boolean;
}

class StubWorker {
  static instances: StubWorker[] = [];
  static jobs = 0;
  static options: StubOptions = { failEnvelope: false, failAnalyze: false, progressBeforeFail: 0, hold: false };
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  terminated = false;

  constructor() {
    StubWorker.instances.push(this);
  }

  postMessage(request: WorkerRequest): void {
    StubWorker.jobs += 1;
    if (StubWorker.options.hold) return;
    queueMicrotask(() => this.handle(request));
  }

  terminate(): void {
    this.terminated = true;
  }

  private reply(reply: WorkerReply<unknown>): void {
    this.onmessage?.({ data: reply });
  }

  private fail(id: number): void {
    const fraction = StubWorker.options.progressBeforeFail;
    if (fraction > 0) this.reply({ type: "progress", id, fraction });
    this.onerror?.();
  }

  private handle(request: WorkerRequest): void {
    if (request.type === "envelope" && !StubWorker.options.failEnvelope) {
      const result = driveSync(onsetEnvelopeGenerator(request.samples, request.sampleRate, request.duration));
      this.reply({ type: "progress", id: request.id, fraction: 0.5 });
      this.reply({ type: "done", id: request.id, result });
      return;
    }
    if (request.type === "analyze" && !StubWorker.options.failAnalyze) {
      const result = driveSync(analyzeEnvelopeGenerator(request.envelope, request.duration));
      this.reply({ type: "progress", id: request.id, fraction: 0.5 });
      this.reply({ type: "done", id: request.id, result });
      return;
    }
    this.fail(request.id);
  }
}

const originalWorker = globalThis.Worker;

function installStubWorker(options: Partial<StubOptions> = {}): void {
  StubWorker.instances = [];
  StubWorker.jobs = 0;
  StubWorker.options = { failEnvelope: false, failAnalyze: false, progressBeforeFail: 0, hold: false, ...options };
  (globalThis as unknown as { Worker: unknown }).Worker = StubWorker;
}

function restoreStubWorker(): void {
  if (originalWorker === undefined) delete (globalThis as unknown as { Worker?: unknown }).Worker;
  else (globalThis as unknown as { Worker: unknown }).Worker = originalWorker;
}

function isNonDecreasing(values: number[]): boolean {
  return values.every((value, index) => index === 0 || value >= (values[index - 1] ?? 0) - 1e-12);
}

describe("offload worker pipeline", () => {
  test("offloaded entry points match the main-thread path through the worker pool", async () => {
    installStubWorker();
    try {
      for (const sampleRate of [11025, 44100]) {
        const duration = 8;
        const samples = clickTrack(sampleRate, duration, 0x0ff10ad);
        const reference = mainEnvelope(samples, sampleRate, duration);
        const referenceAnalysis = analyze(reference, duration);
        const envelopeProgress: number[] = [];
        const envelope = await computeOnsetEnvelopeOffloaded(samples, sampleRate, duration, {
          onProgress: (fraction) => envelopeProgress.push(fraction),
        });
        expect(envelope).not.toBeNull();
        expect(StubWorker.instances.length).toBeGreaterThanOrEqual(2);
        expect(StubWorker.jobs).toBeGreaterThanOrEqual(2);
        if (!envelope) continue;
        expect(maxAbsDiff(envelope.values, reference.values)).toBeLessThanOrEqual(1e-5);
        expect(maxAbsDiff(envelope.level, reference.level)).toBeLessThanOrEqual(1e-5);
        expect(isNonDecreasing(envelopeProgress)).toBe(true);
        expect(envelopeProgress[envelopeProgress.length - 1]).toBe(1);
        const jobsAfterEnvelope = StubWorker.jobs;
        const analysisProgress: number[] = [];
        const analysis = await analyzeEnvelopeOffloaded(envelope, duration, {
          onProgress: (fraction) => analysisProgress.push(fraction),
        });
        expect(StubWorker.jobs).toBeGreaterThan(jobsAfterEnvelope);
        expectSameAnalysis(analysis, referenceAnalysis);
        expect(isNonDecreasing(analysisProgress)).toBe(true);
        expect(analysisProgress[analysisProgress.length - 1]).toBe(1);
      }
    } finally {
      restoreStubWorker();
    }
  });

  test("short clips stay on the main thread when too few frames exist to split", async () => {
    installStubWorker();
    try {
      const samples = clickTrack(11025, 2, 0x5);
      const reference = mainEnvelope(samples, 11025, 2);
      const envelope = await computeOnsetEnvelopeOffloaded(samples, 11025, 2);
      expect(envelope).not.toBeNull();
      expect(StubWorker.instances.length).toBe(0);
      expect(StubWorker.jobs).toBe(0);
      if (!envelope) return;
      expect(maxAbsDiff(envelope.values, reference.values)).toBe(0);
      const analysis = await analyzeEnvelopeOffloaded(envelope, 2);
      expect(StubWorker.jobs).toBe(0);
      expectSameAnalysis(analysis, analyze(reference, 2));
    } finally {
      restoreStubWorker();
    }
  });

  test("pre-aborted and mid-flight aborts return null without worker fallback", async () => {
    installStubWorker({ hold: true });
    try {
      const samples = clickTrack(11025, 8, 0xa80);
      const pre = new AbortController();
      pre.abort();
      expect(await computeOnsetEnvelopeOffloaded(samples, 11025, 8, { signal: pre.signal })).toBeNull();
      expect(StubWorker.jobs).toBe(0);
      const mid = new AbortController();
      const progress: number[] = [];
      const pending = computeOnsetEnvelopeOffloaded(samples, 11025, 8, {
        signal: mid.signal,
        onProgress: (fraction) => progress.push(fraction),
      });
      await Promise.resolve();
      expect(StubWorker.jobs).toBeGreaterThanOrEqual(2);
      mid.abort();
      expect(await pending).toBeNull();
      expect(progress).toEqual([]);
      const envelope = mainEnvelope(samples, 11025, 8);
      const preAnalyze = new AbortController();
      preAnalyze.abort();
      expect(await analyzeEnvelopeOffloaded(envelope, 8, { signal: preAnalyze.signal })).toBeNull();
      const analysisAbort = new AbortController();
      const analysisPending = analyzeEnvelopeOffloaded(envelope, 8, { signal: analysisAbort.signal });
      await Promise.resolve();
      analysisAbort.abort();
      expect(await analysisPending).toBeNull();
    } finally {
      restoreStubWorker();
    }
  });

  test("worker failure falls back to the main thread with monotonic progress", async () => {
    installStubWorker({ failEnvelope: true, progressBeforeFail: 0.6 });
    try {
      const samples = clickTrack(11025, 8, 0xfa11);
      const reference = mainEnvelope(samples, 11025, 8);
      const progress: number[] = [];
      const envelope = await computeOnsetEnvelopeOffloaded(samples, 11025, 8, {
        onProgress: (fraction) => progress.push(fraction),
      });
      expect(envelope).not.toBeNull();
      if (!envelope) return;
      expect(maxAbsDiff(envelope.values, reference.values)).toBeLessThanOrEqual(1e-5);
      expect(progress.length).toBeGreaterThan(0);
      expect(isNonDecreasing(progress)).toBe(true);
      expect(progress[progress.length - 1]).toBe(1);
      StubWorker.options = { failEnvelope: false, failAnalyze: true, progressBeforeFail: 0.5, hold: false };
      const analysisProgress: number[] = [];
      const analysis = await analyzeEnvelopeOffloaded(reference, 8, {
        onProgress: (fraction) => analysisProgress.push(fraction),
      });
      expectSameAnalysis(analysis, analyze(reference, 8));
      expect(analysisProgress.length).toBeGreaterThan(0);
      expect(isNonDecreasing(analysisProgress)).toBe(true);
      expect(analysisProgress[analysisProgress.length - 1]).toBe(1);
    } finally {
      restoreStubWorker();
    }
  });
});
