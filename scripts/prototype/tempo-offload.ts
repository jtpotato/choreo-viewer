import { createReporter, emitStage } from "../../src/lib/tempo-callbacks";
import { ENVELOPE_RATE } from "../../src/lib/tempo-constants";
import { analyzeEnvelopeGenerator } from "../../src/lib/tempo-analyze";
import { loadAudioSamples } from "../../src/lib/tempo-decode";
import { onsetEnvelopeGenerator } from "../../src/lib/tempo-envelope";
import { driveAsync } from "../../src/lib/tempo-scheduler";
import { analyzeTempoStreaming } from "../../src/lib/tempo-streaming";
import type { OnsetEnvelope, TempoAnalysis, TempoAnalysisCallbacks, TempoSource } from "../../src/lib/tempo-types";
import { isAborted } from "../../src/lib/tempo-util";
import { maxWorkerCount, runWorkerJob, workersSupported, type WorkerOutcome } from "../../src/lib/tempo-worker-client";

export interface OffloadOptions {
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal | undefined;
}

export interface EnvelopeGeometry {
  hop: number;
  frameRate: number;
  halfWindow: number;
  halfSize: number;
  padLeft: number;
}

export interface EnvelopePlanChunk {
  f0: number;
  coreLen: number;
  localCoreStart: number;
  localTotalFrames: number;
  sampleStart: number;
  sampleEnd: number;
  sliceDuration: number;
}

export interface EnvelopePlan {
  frameRate: number;
  totalDuration: number;
  totalFrames: number;
  chunks: EnvelopePlanChunk[];
}

interface ProgressState {
  last: number;
  onProgress: ((fraction: number) => void) | undefined;
}

interface EnvelopeProgress {
  fractions: number[];
  weights: number[];
  totalWeight: number;
  state: ProgressState;
}

function emitProgress(state: ProgressState, fraction: number): void {
  if (fraction <= state.last) return;
  state.last = fraction;
  state.onProgress?.(fraction);
}

function remapProgress(state: ProgressState): ((fraction: number) => void) | undefined {
  if (!state.onProgress) return undefined;
  const base = state.last;
  return (fraction) => emitProgress(state, base + (1 - base) * fraction);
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
  return { hop, frameRate, halfWindow, halfSize, padLeft: halfWindow + minExactFrame + 4 };
}

interface EnvelopeChunkInput {
  index: number;
  workerCount: number;
  f0: number;
  f1: number;
  totalFrames: number;
  geometry: EnvelopeGeometry;
  sampleLength: number;
}

function buildEnvelopeChunk(input: EnvelopeChunkInput): EnvelopePlanChunk {
  const { index, workerCount, f0, f1, totalFrames, geometry, sampleLength } = input;
  const offset = index === 0 ? 0 : Math.max(0, f0 - geometry.padLeft);
  const localCoreStart = f0 - offset;
  const coreLen = f1 - f0;
  const last = index === workerCount - 1;
  const localTotalFrames = last ? totalFrames - offset : localCoreStart + coreLen + geometry.halfWindow + 1;
  const sampleStart = Math.min(offset * geometry.hop, sampleLength);
  const neededEnd = sampleStart + (localTotalFrames - 1) * geometry.hop + geometry.halfSize;
  const sampleEnd = Math.min(sampleLength, neededEnd);
  const sliceDuration = localTotalFrames <= 1 ? 0.001 : (localTotalFrames - 1.25) / geometry.frameRate;
  return { f0, coreLen, localCoreStart, localTotalFrames, sampleStart, sampleEnd, sliceDuration };
}

export function buildEnvelopePlan(
  samples: Float32Array,
  sampleRate: number,
  duration: number | undefined,
  workerCount: number,
): EnvelopePlan {
  const geometry = envelopeGeometry(sampleRate);
  const totalDuration = duration && duration > 0 ? duration : samples.length / sampleRate;
  const totalFrames = Math.max(1, Math.ceil(totalDuration * geometry.frameRate) + 1);
  const chunks: EnvelopePlanChunk[] = [];
  for (let index = 0; index < workerCount; index += 1) {
    const f0 = Math.floor((totalFrames * index) / workerCount);
    const f1 = Math.floor((totalFrames * (index + 1)) / workerCount);
    if (f1 <= f0) continue;
    chunks.push(buildEnvelopeChunk({ index, workerCount, f0, f1, totalFrames, geometry, sampleLength: samples.length }));
  }
  return { frameRate: geometry.frameRate, totalDuration, totalFrames, chunks };
}

function chooseEnvelopeWorkers(totalFrames: number, sampleRate: number): number {
  const geometry = envelopeGeometry(sampleRate);
  const minChunk = Math.max(256, Math.round(geometry.frameRate * 2));
  const wanted = Math.floor(totalFrames / minChunk);
  if (wanted < 2) return 0;
  return Math.min(maxWorkerCount(), wanted);
}

function reportEnvelopeProgress(progress: EnvelopeProgress, index: number, fraction: number): void {
  progress.fractions[index] = fraction;
  let weighted = 0;
  for (let position = 0; position < progress.fractions.length; position += 1) {
    weighted += (progress.fractions[position] ?? 0) * (progress.weights[position] ?? 0);
  }
  emitProgress(progress.state, progress.totalWeight > 0 ? weighted / progress.totalWeight : 0);
}

interface EnvelopeChunkRun {
  samples: Float32Array;
  sampleRate: number;
  chunk: EnvelopePlanChunk;
  index: number;
  progress: EnvelopeProgress;
  signal: AbortSignal | undefined;
}

function runEnvelopeChunk(input: EnvelopeChunkRun): Promise<WorkerOutcome<OnsetEnvelope>> {
  const slice = input.samples.slice(input.chunk.sampleStart, input.chunk.sampleEnd);
  return runWorkerJob(
    { type: "envelope", samples: slice, sampleRate: input.sampleRate, duration: input.chunk.sliceDuration },
    {
      transfer: [slice.buffer as ArrayBuffer],
      onProgress: (fraction) => reportEnvelopeProgress(input.progress, input.index, fraction),
      signal: input.signal,
    },
  );
}

export function stitchEnvelope(plan: EnvelopePlan, outcomes: WorkerOutcome<OnsetEnvelope>[]): OnsetEnvelope | null {
  const values = new Float32Array(plan.totalFrames);
  const level = new Float32Array(plan.totalFrames);
  for (let index = 0; index < plan.chunks.length; index += 1) {
    const chunk = plan.chunks[index];
    const outcome = outcomes[index];
    if (!chunk || !outcome || outcome.status !== "ok") return null;
    const result = outcome.result;
    const needed = chunk.localCoreStart + chunk.coreLen;
    if (result.frameRate !== plan.frameRate) return null;
    if (result.values.length < needed || result.level.length < needed) return null;
    values.set(result.values.subarray(chunk.localCoreStart, needed), chunk.f0);
    level.set(result.level.subarray(chunk.localCoreStart, needed), chunk.f0);
  }
  return { values, level, frameRate: plan.frameRate, duration: plan.totalDuration };
}

interface MainEnvelopeInput {
  samples: Float32Array;
  sampleRate: number;
  duration: number | undefined;
  state: ProgressState;
  signal: AbortSignal | undefined;
}

function runMainThreadEnvelope(input: MainEnvelopeInput): Promise<OnsetEnvelope | null> {
  return driveAsync(
    onsetEnvelopeGenerator(input.samples, input.sampleRate, input.duration, { onProgress: remapProgress(input.state) }),
    input.signal,
  );
}

interface ParallelEnvelopeInput {
  samples: Float32Array;
  sampleRate: number;
  duration: number | undefined;
  workerCount: number;
  options: OffloadOptions;
}

async function runParallelEnvelope(input: ParallelEnvelopeInput): Promise<OnsetEnvelope | null> {
  const { samples, sampleRate, duration, workerCount, options } = input;
  const plan = buildEnvelopePlan(samples, sampleRate, duration, workerCount);
  const state: ProgressState = { last: 0, onProgress: options.onProgress };
  const progress: EnvelopeProgress = {
    fractions: plan.chunks.map(() => 0),
    weights: plan.chunks.map((chunk) => chunk.coreLen),
    totalWeight: plan.totalFrames,
    state,
  };
  const outcomes = await Promise.all(
    plan.chunks.map((chunk, index) =>
      runEnvelopeChunk({ samples, sampleRate, chunk, index, progress, signal: options.signal }),
    ),
  );
  if (isAborted(options.signal)) return null;
  const stitched = stitchEnvelope(plan, outcomes);
  if (stitched) {
    emitProgress(state, 1);
    return stitched;
  }
  return runMainThreadEnvelope({ samples, sampleRate, duration, state, signal: options.signal });
}

export async function analyzeTempoOffloaded(
  source: TempoSource,
  callbacks: TempoAnalysisCallbacks,
  signal?: AbortSignal,
): Promise<TempoAnalysis | null> {
  const report = createReporter(callbacks, signal);
  if (signal?.aborted) return null;
  try {
    emitStage(callbacks, "decode");
    report(0, true);
    const decoded = await loadAudioSamples(source, report, signal);
    if (signal?.aborted) return null;
    if (decoded.kind === "fallback") return analyzeTempoStreaming(source, callbacks, signal);
    if (decoded.kind === "failed") {
      report(1, true);
      return null;
    }
    emitStage(callbacks, "analyze");
    report(0.3);
    const envelope = await computeOnsetEnvelopeOffloaded(decoded.samples, decoded.sampleRate, decoded.duration, {
      signal,
      onProgress: (fraction) => report(0.3 + 0.4 * fraction),
    });
    if (!envelope || signal?.aborted) return null;
    emitStage(callbacks, "track");
    report(0.72);
    const analysis = await analyzeEnvelopeOffloaded(envelope, decoded.duration, {
      signal,
      onProgress: (fraction) => report(0.72 + 0.28 * fraction),
    });
    if (signal?.aborted) return null;
    report(1, true);
    return analysis;
  } catch {
    return null;
  }
}

export async function computeOnsetEnvelopeOffloaded(
  samples: Float32Array,
  sampleRate: number,
  duration?: number,
  options: OffloadOptions = {},
): Promise<OnsetEnvelope | null> {
  if (isAborted(options.signal)) return null;
  const totalDuration = duration && duration > 0 ? duration : samples.length / sampleRate;
  const geometry = envelopeGeometry(sampleRate);
  const totalFrames = Math.max(1, Math.ceil(totalDuration * geometry.frameRate) + 1);
  const workerCount = workersSupported() ? chooseEnvelopeWorkers(totalFrames, sampleRate) : 0;
  if (workerCount < 2) {
    const state: ProgressState = { last: 0, onProgress: options.onProgress };
    return runMainThreadEnvelope({ samples, sampleRate, duration, state, signal: options.signal });
  }
  return runParallelEnvelope({ samples, sampleRate, duration, workerCount, options });
}

export async function analyzeEnvelopeOffloaded(
  envelope: OnsetEnvelope,
  duration?: number,
  options: OffloadOptions = {},
): Promise<TempoAnalysis | null> {
  if (isAborted(options.signal)) return null;
  const state: ProgressState = { last: 0, onProgress: options.onProgress };
  if (workersSupported()) {
    const values = envelope.values.slice();
    const level = envelope.level.slice();
    const outcome = await runWorkerJob(
      {
        type: "analyze",
        envelope: { values, level, frameRate: envelope.frameRate, duration: envelope.duration },
        duration,
      },
      {
        transfer: [values.buffer as ArrayBuffer, level.buffer as ArrayBuffer],
        onProgress: (fraction) => emitProgress(state, fraction),
        signal: options.signal,
      },
    );
    if (outcome.status === "ok") {
      emitProgress(state, 1);
      return outcome.result;
    }
    if (outcome.status === "aborted" || isAborted(options.signal)) return null;
  }
  return driveAsync(
    analyzeEnvelopeGenerator(envelope, duration, { onProgress: remapProgress(state) }),
    options.signal,
  );
}
