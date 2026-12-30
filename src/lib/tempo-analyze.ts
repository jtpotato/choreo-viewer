import {
  CHANGE_ABS_BPM,
  CHANGE_REL,
  MIN_ANALYSIS_SECONDS,
  MIN_AUTOCORR,
  MIN_AUTOCORR_Z,
  MIN_BEATS,
  MIN_PROMINENCE,
} from "./tempo-constants";
import { createScratch, estimateRangeGenerator, probeTempoRange, type TempoProbe } from "./tempo-estimate";
import { driveAsync, driveSync } from "./tempo-scheduler";
import {
  buildBeatTimes,
  mergeRoughSegments,
  planWindows,
  refineSegmentsGenerator,
  roughSegmentsFromGroups,
  segmentWindows,
} from "./tempo-segments";
import type {
  AnalyzeOptions,
  OnsetEnvelope,
  RoughSegment,
  SegmentState,
  TempoAnalysis,
  TempoEstimate,
  TempoScratch,
  WindowEstimate,
} from "./tempo-types";
import { round3 } from "./tempo-util";

interface SignalBounds {
  firstSignalAt: number;
  signalStart: number;
  signalEnd: number;
}

interface WindowEstimateInput {
  values: Float32Array;
  frameRate: number;
  duration: number;
  starts: number[];
  windowSeconds: number;
  scratch: TempoScratch;
  onProgress?: (fraction: number) => void;
}

interface RoughSegmentsInput {
  values: Float32Array;
  frameRate: number;
  duration: number;
  scratch: TempoScratch;
  onProgress?: (fraction: number) => void;
}

interface BuiltRoughSegments {
  rough: RoughSegment[];
  windows: WindowEstimate[];
}

function findSignalBounds(
  values: Float32Array,
  level: Float32Array,
  frameRate: number,
): SignalBounds | null {
  let maxLevel = 0;
  for (let index = 0; index < level.length; index += 1) {
    const value = level[index] ?? 0;
    if (value > maxLevel) maxLevel = value;
  }
  if (maxLevel < 1e-5) return null;
  const threshold = Math.max(1e-4, maxLevel * 0.005);
  let firstSignalFrame = -1;
  let lastSignalFrame = -1;
  for (let index = 0; index < level.length; index += 1) {
    if ((level[index] ?? 0) <= threshold) continue;
    if (firstSignalFrame < 0) firstSignalFrame = index;
    lastSignalFrame = index;
  }
  if (firstSignalFrame < 0) return null;
  const firstSignalAt = round3(firstSignalFrame / frameRate);
  const signalEnd = Math.min(values.length, lastSignalFrame + 1);
  if ((signalEnd - firstSignalFrame) / frameRate < MIN_ANALYSIS_SECONDS) return null;
  return { firstSignalAt, signalStart: firstSignalFrame, signalEnd };
}

function windowStarts(duration: number, plan: { windowSeconds: number; hopSeconds: number }): number[] {
  const starts: number[] = [];
  for (let start = 0; start < duration - 1e-6; start += plan.hopSeconds) {
    const end = Math.min(duration, start + plan.windowSeconds);
    if (end - start < Math.min(4, plan.windowSeconds * 0.5)) break;
    starts.push(start);
    if (end >= duration - 1e-6) break;
  }
  const lastStart = starts[starts.length - 1] ?? 0;
  if (lastStart + plan.windowSeconds < duration - 1e-6) {
    starts.push(Math.max(0, duration - plan.windowSeconds));
  }
  return starts;
}

const PROBE_BEAT_RATIO = 0.6;
const PROBE_ALTERNATION_MIN = 0.7;
const PROBE_HALF_BEAT_MIN = 0.7;

interface WindowTempoState {
  current: TempoProbe | null;
  referenceBeatMean: number;
}

function probeMatches(probe: TempoProbe, referenceBeatMean: number, n: number): boolean {
  if (probe.prominence < MIN_PROMINENCE) return false;
  if (probe.autocorrPeak < MIN_AUTOCORR) return false;
  if (probe.autocorrPeak * Math.sqrt(n) < MIN_AUTOCORR_Z) return false;
  if (probe.beatMean < referenceBeatMean * PROBE_BEAT_RATIO) return false;
  if (probe.alternation < PROBE_ALTERNATION_MIN) return false;
  if (probe.halfBeat < PROBE_HALF_BEAT_MIN) return false;
  return true;
}

function probeFromEstimate(estimate: TempoEstimate): TempoProbe {
  return {
    bpm: estimate.bpm,
    prominence: estimate.prominence,
    autocorrPeak: estimate.autocorrPeak,
    beatMean: estimate.beatMean,
    alternation: 1,
    halfBeat: 1,
    beatCount: estimate.beatCount,
  };
}

function* estimateWindows(input: WindowEstimateInput): Generator<void, WindowEstimate[], void> {
  const windows: WindowEstimate[] = [];
  const state: WindowTempoState = { current: null, referenceBeatMean: 0 };
  for (let index = 0; index < input.starts.length; index += 1) {
    const start = input.starts[index]!;
    const end = Math.min(input.duration, start + input.windowSeconds);
    const startFrame = Math.max(0, Math.floor(start * input.frameRate));
    const endFrame = Math.min(input.values.length, Math.ceil(end * input.frameRate));
    const window = yield* estimateWindow(input, startFrame, endFrame, state);
    windows.push({ start, end, center: (start + end) / 2, ...window });
    input.onProgress?.(0.05 + (0.25 * (index + 1)) / Math.max(1, input.starts.length));
    yield;
  }
  return windows;
}

function* estimateWindow(
  input: WindowEstimateInput,
  startFrame: number,
  endFrame: number,
  state: WindowTempoState,
): Generator<void, Omit<WindowEstimate, "start" | "end" | "center">, void> {
  if (endFrame - startFrame < input.frameRate * 1.5) {
    return { bpm: 0, prominence: 0, autocorrPeak: 0, valid: false };
  }
  const current = state.current;
  if (current) {
    const tested = probeTempoRange({
      values: input.values,
      frameRate: input.frameRate,
      startFrame,
      endFrame,
      bpm: current.bpm,
      scratch: input.scratch,
    });
    if (tested && probeMatches(tested, state.referenceBeatMean, endFrame - startFrame)) {
      state.current = tested;
      state.referenceBeatMean = Math.max(state.referenceBeatMean, tested.beatMean);
      return { bpm: tested.bpm, prominence: tested.prominence, autocorrPeak: tested.autocorrPeak, valid: true };
    }
  }
  const estimate = yield* estimateRangeGenerator({
    values: input.values,
    frameRate: input.frameRate,
    startFrame,
    endFrame,
    options: { phaseStep: 0.5, topK: 4, refineBpm: false },
    scratch: input.scratch,
  });
  const valid = !!estimate && estimate.prominence >= MIN_PROMINENCE && estimate.autocorrPeak >= MIN_AUTOCORR;
  if (estimate && valid) {
    state.current = probeFromEstimate(estimate);
    state.referenceBeatMean = estimate.beatMean;
  } else {
    state.current = null;
  }
  return {
    bpm: estimate?.bpm ?? 0,
    prominence: estimate?.prominence ?? 0,
    autocorrPeak: estimate?.autocorrPeak ?? 0,
    valid,
  };
}

function* buildRoughSegments(
  input: RoughSegmentsInput,
): Generator<void, BuiltRoughSegments | null, void> {
  const plan = planWindows(input.duration);
  if (input.duration <= 8 || plan.windowSeconds >= input.duration * 0.95) {
    return { rough: [{ startTime: 0, endTime: input.duration, hintBpm: null }], windows: [] };
  }
  const starts = windowStarts(input.duration, plan);
  const windows = yield* estimateWindows({
    values: input.values,
    frameRate: input.frameRate,
    duration: input.duration,
    starts,
    windowSeconds: plan.windowSeconds,
    scratch: input.scratch,
    onProgress: input.onProgress,
  });
  const groups = segmentWindows(windows);
  if (!groups.length) return null;
  const rough = mergeRoughSegments(roughSegmentsFromGroups(groups, input.duration), input.duration);
  return { rough, windows };
}

function segmentAgreement(bpm: number, windows: WindowEstimate[]): number {
  if (!windows.length) return 1;
  const tolerance = Math.max(CHANGE_ABS_BPM, CHANGE_REL * bpm);
  const matching = windows.filter((window) => Math.abs(window.bpm - bpm) <= tolerance).length;
  return matching / windows.length;
}

function computeAgreement(states: SegmentState[], windows: WindowEstimate[]): number {
  let agreementSum = 0;
  let agreementWeight = 0;
  for (const state of states) {
    const length = state.endTime - state.startTime;
    const matchingWindows = windows.filter(
      (window) => window.valid && window.center >= state.startTime && window.center < state.endTime,
    );
    agreementSum += segmentAgreement(state.bpm, matchingWindows) * length;
    agreementWeight += length;
  }
  return agreementWeight > 0 ? agreementSum / agreementWeight : 1;
}

function average(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function computeConfidence(meanAutocorr: number, meanProminence: number, agreement: number): number {
  const pulse = Math.max(0, Math.min(1, meanAutocorr / 0.6));
  const prominenceScore = Math.max(0, Math.min(1, (meanProminence - 1) / 3));
  return Math.max(0, Math.min(1, 0.4 * pulse + 0.35 * prominenceScore + 0.25 * agreement));
}

export function* analyzeEnvelopeGenerator(
  envelope: OnsetEnvelope,
  durationOverride?: number,
  options: AnalyzeOptions = {},
): Generator<void, TempoAnalysis | null, void> {
  const { values, level, frameRate } = envelope;
  const duration = Math.max(durationOverride ?? envelope.duration, envelope.duration);
  if (!(frameRate > 0) || values.length < 8 || !(duration > 0)) return null;
  const bounds = findSignalBounds(values, level, frameRate);
  if (!bounds) return null;
  const scratch = createScratch();
  const built = yield* buildRoughSegments({
    values,
    frameRate,
    duration,
    scratch,
    onProgress: options.onProgress,
  });
  if (!built) return null;
  const states = yield* refineSegmentsGenerator({
    rough: built.rough,
    values,
    frameRate,
    duration,
    signalStart: bounds.signalStart,
    signalEnd: bounds.signalEnd,
    scratch,
    onProgress: (fraction) => options.onProgress?.(0.3 + 0.6 * fraction),
  });
  if (!states.length) return null;
  const validStates = states.filter((state) => state.valid);
  if (!validStates.length) return null;
  const meanProminence = average(validStates.map((state) => state.prominence));
  const meanAutocorr = average(validStates.map((state) => state.autocorrPeak));
  if (meanProminence < MIN_PROMINENCE || meanAutocorr < MIN_AUTOCORR) return null;
  const { segments, beatTimes } = buildBeatTimes(states, duration);
  if (beatTimes.length < MIN_BEATS) return null;
  const agreement = computeAgreement(validStates, built.windows);
  const confidence = computeConfidence(meanAutocorr, meanProminence, agreement);
  options.onProgress?.(1);
  return { segments, beatTimes, firstSignalAt: bounds.firstSignalAt, confidence: round3(confidence) };
}

export function analyzeEnvelope(envelope: OnsetEnvelope, duration?: number): TempoAnalysis | null {
  return driveSync(analyzeEnvelopeGenerator(envelope, duration));
}

export async function analyzeEnvelopeChunked(
  envelope: OnsetEnvelope,
  options: AnalyzeOptions & { signal?: AbortSignal; duration?: number } = {},
): Promise<TempoAnalysis | null> {
  return driveAsync(
    analyzeEnvelopeGenerator(envelope, options.duration, { onProgress: options.onProgress }),
    options.signal,
  );
}
