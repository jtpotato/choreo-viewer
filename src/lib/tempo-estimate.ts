import {
  ALT_FLOOR,
  ALT_SAFE_RATIO,
  HALF_BEAT_PENALTY,
  MAX_BPM,
  MIN_AUTOCORR,
  MIN_AUTOCORR_Z,
  MIN_BPM,
  MIN_PROMINENCE,
  TEMPO_TIE_TOLERANCE,
} from "./tempo-constants";
import { driveSync } from "./tempo-scheduler";
import type {
  CombStats,
  EstimateOptions,
  EstimateRangeInput,
  RefinedTempo,
  SignalSlice,
  TempoCandidate,
  TempoEstimate,
  TempoScratch,
} from "./tempo-types";
import { clamp, sampleRangeAt, tempoPrior } from "./tempo-util";

export function createScratch(): TempoScratch {
  return {
    ac: new Float32Array(512),
    scores: new Float32Array(512),
    prefix: new Float64Array(0),
  };
}

function fillCenteredPrefix(slice: SignalSlice, n: number, prefix: Float64Array): void {
  const { values, start, meanEnv } = slice;
  prefix[0] = 0;
  for (let index = 0; index < n; index += 1) {
    const value = (values[start + index] ?? 0) - meanEnv;
    prefix[index + 1] = (prefix[index] ?? 0) + value * value;
  }
}

function lagCorrelationSum(slice: SignalSlice, lag: number, n: number): number {
  const { values, start, meanEnv } = slice;
  let sum = 0;
  for (let index = lag; index < n; index += 1) {
    sum += ((values[start + index] ?? 0) - meanEnv) * ((values[start + index - lag] ?? 0) - meanEnv);
  }
  return sum;
}

export function* autocorrelationGenerator(
  slice: SignalSlice,
  maxLag: number,
  out: Float32Array,
  scratch: TempoScratch,
): Generator<void, void, void> {
  const { start, end } = slice;
  const n = end - start;
  const limit = Math.min(maxLag, n - 1);
  out.fill(0, 0, limit + 1);
  if (n <= 1) return;
  if (scratch.prefix.length < n + 1) {
    scratch.prefix = new Float64Array(Math.max(n + 1, 2048));
  }
  const prefix = scratch.prefix;
  fillCenteredPrefix(slice, n, prefix);
  const total = prefix[n] ?? 0;
  if (total <= 1e-12) return;
  out[0] = 1;
  const yieldEvery = n > 20000 ? 1 : n > 5000 ? 4 : 16;
  for (let lag = 1; lag <= limit; lag += 1) {
    const sum = lagCorrelationSum(slice, lag, n);
    const left = total - (prefix[lag] ?? 0);
    const right = prefix[n - lag] ?? 0;
    out[lag] = sum / Math.sqrt(Math.max(1e-12, left * right));
    if (lag % yieldEvery === 0) yield;
  }
}

function sampleAt(slice: SignalSlice, frame: number): number {
  return sampleRangeAt(slice.values, slice.start, slice.end, frame);
}

function combAtPhase(slice: SignalSlice, periodFrames: number, phaseFrames: number): CombStats {
  let step = Math.ceil((slice.start - phaseFrames) / periodFrames);
  let frame = phaseFrames + step * periodFrames;
  let sum = 0;
  let count = 0;
  let evenSum = 0;
  let evenCount = 0;
  let oddSum = 0;
  let oddCount = 0;
  let halfSum = 0;
  let halfCount = 0;
  for (; frame < slice.end; frame += periodFrames, step += 1) {
    const value = sampleAt(slice, frame);
    sum += value;
    count += 1;
    if ((step & 1) === 0) {
      evenSum += value;
      evenCount += 1;
    } else {
      oddSum += value;
      oddCount += 1;
    }
    const halfFrame = frame + periodFrames * 0.5;
    if (halfFrame < slice.end) {
      halfSum += sampleAt(slice, halfFrame);
      halfCount += 1;
    }
  }
  const beatMean = count ? sum / count : 0;
  return {
    phaseFrames,
    beatMean,
    beatSum: sum,
    count,
    evenMean: evenCount ? evenSum / evenCount : 0,
    oddMean: oddCount ? oddSum / oddCount : 0,
    evenCount,
    oddCount,
    halfMean: halfCount ? halfSum / halfCount : 0,
    halfCount,
    prominence: beatMean / (slice.meanEnv + 1e-9),
  };
}

function bestPhaseForPeriod(slice: SignalSlice, periodFrames: number, phaseStep: number): CombStats {
  const steps = Math.max(1, Math.ceil(periodFrames / phaseStep));
  const delta = periodFrames / steps;
  let best: CombStats | null = null;
  for (let index = 0; index < steps; index += 1) {
    const stats = combAtPhase(slice, periodFrames, index * delta);
    if (!best || stats.beatMean > best.beatMean) best = stats;
  }
  return best ?? combAtPhase(slice, periodFrames, 0);
}

function wrapPhase(phase: number, periodFrames: number): number {
  const wrapped = phase % periodFrames;
  return wrapped < 0 ? wrapped + periodFrames : wrapped;
}

function refinePhase(
  slice: SignalSlice,
  periodFrames: number,
  phaseFrames: number,
  step = 0.25,
): { phaseFrames: number; stats: CombStats } {
  const p0 = wrapPhase(phaseFrames - step, periodFrames);
  const p1 = wrapPhase(phaseFrames, periodFrames);
  const p2 = wrapPhase(phaseFrames + step, periodFrames);
  const c0 = combAtPhase(slice, periodFrames, p0).beatMean;
  const c1 = combAtPhase(slice, periodFrames, p1).beatMean;
  const c2 = combAtPhase(slice, periodFrames, p2).beatMean;
  const denominator = c0 - 2 * c1 + c2;
  let delta = denominator < -1e-9 ? (0.5 * (c0 - c2)) / denominator : 0;
  delta = clamp(delta, -1, 1) * step;
  const refined = wrapPhase(phaseFrames + delta, periodFrames);
  return { phaseFrames: refined, stats: combAtPhase(slice, periodFrames, refined) };
}

function alternationFactor(stats: CombStats): number {
  if (stats.evenCount === 0 || stats.oddCount === 0) return 1;
  const high = Math.max(stats.evenMean, stats.oddMean);
  const low = Math.min(stats.evenMean, stats.oddMean);
  if (high <= 1e-9) return 1;
  const ratio = low / high;
  if (ratio >= ALT_SAFE_RATIO) return 1;
  return (ratio / ALT_SAFE_RATIO) * (ALT_FLOOR + (1 - ALT_FLOOR) * ratio);
}

function halfBeatFactor(stats: CombStats, bpm: number): number {
  if (bpm * 2 > MAX_BPM) return 1;
  if (stats.halfCount === 0 || stats.beatMean <= 1e-9) return 1;
  const ratio = clamp(stats.halfMean / stats.beatMean, 0, 1);
  return 1 - HALF_BEAT_PENALTY * ratio * ratio;
}

function tempoScore(stats: CombStats, bpm: number): number {
  return stats.beatMean * alternationFactor(stats) * halfBeatFactor(stats, bpm) * tempoPrior(bpm);
}

function meanOfRange(values: Float32Array, start: number, end: number): number {
  let sum = 0;
  for (let index = start; index < end; index += 1) sum += values[index] ?? 0;
  return end > start ? sum / (end - start) : 0;
}

function evaluateBpmCandidate(slice: SignalSlice, bpm: number, phaseStep: number): TempoCandidate {
  const period = (slice.frameRate * 60) / bpm;
  const stats = bestPhaseForPeriod(slice, period, phaseStep);
  return { bpm, period, stats, score: stats.beatMean * alternationFactor(stats) };
}

function refineParabolicBpm(
  slice: SignalSlice,
  center: TempoCandidate,
  step: number,
  phaseStep: number,
): number {
  const left = evaluateBpmCandidate(slice, center.bpm - step, phaseStep).score;
  const right = evaluateBpmCandidate(slice, center.bpm + step, phaseStep).score;
  const denominator = left - 2 * center.score + right;
  if (denominator >= -1e-9) return center.bpm;
  return center.bpm + clamp((0.5 * (left - right)) / denominator, -1, 1) * step;
}

function* searchBpmGenerator(
  slice: SignalSlice,
  initialBpm: number,
  range: number,
  phaseStep: number,
): Generator<void, TempoCandidate, void> {
  const step = range / 12;
  let best = evaluateBpmCandidate(slice, initialBpm, phaseStep);
  yield;
  for (let index = -12; index <= 12; index += 1) {
    if (index === 0) continue;
    const bpm = initialBpm + index * step;
    if (bpm < MIN_BPM || bpm > MAX_BPM) continue;
    const candidate = evaluateBpmCandidate(slice, bpm, phaseStep);
    if (candidate.score > best.score) best = candidate;
    yield;
  }
  const refinedBpm = refineParabolicBpm(slice, best, step, phaseStep);
  yield;
  return { ...best, bpm: refinedBpm };
}

export function* refineBpmAndPhaseGenerator(
  slice: SignalSlice,
  initialBpm: number,
): Generator<void, RefinedTempo, void> {
  const stage1Length = Math.min(slice.end - slice.start, Math.round(slice.frameRate * 60));
  const stage1Start = Math.max(slice.start, Math.round((slice.start + slice.end - stage1Length) / 2));
  const stage1End = Math.min(slice.end, stage1Start + stage1Length);
  const stage1Slice: SignalSlice = { ...slice, start: stage1Start, end: stage1End };
  const range1 = Math.max(0.6, initialBpm * 0.01);
  const best1 = yield* searchBpmGenerator(stage1Slice, initialBpm, range1, 0.5);
  let refinedBpm = best1.bpm;
  if (slice.end - slice.start > stage1Length * 1.2) {
    const range2 = Math.max(0.15, refinedBpm * 0.0015);
    const best2 = yield* searchBpmGenerator(slice, refinedBpm, range2, 1);
    refinedBpm = best2.bpm;
  }
  const period = (slice.frameRate * 60) / refinedBpm;
  const stats = bestPhaseForPeriod(slice, period, 1);
  yield;
  const refined = refinePhase(slice, period, stats.phaseFrames, 0.5);
  return { bpm: refinedBpm, periodFrames: period, phaseFrames: refined.phaseFrames, stats: refined.stats };
}

interface EstimateContext {
  values: Float32Array;
  frameRate: number;
  start: number;
  end: number;
  n: number;
  meanEnv: number;
  minLag: number;
  maxLag: number;
  scratch: TempoScratch;
  ac: Float32Array;
  scores: Float32Array;
  options: EstimateOptions;
}

interface LagPeak {
  lag: number;
  score: number;
}

interface SelectionWindow {
  start: number;
  end: number;
}

interface CandidateEvaluation {
  bpm: number;
  periodFrames: number;
  stats: CombStats;
  score: number;
  autocorrPeak: number;
}

function prepareEstimateContext(input: EstimateRangeInput): EstimateContext | null {
  const start = Math.max(0, Math.floor(input.startFrame));
  const end = Math.min(input.values.length, Math.ceil(input.endFrame));
  const n = end - start;
  if (n < Math.max(8, Math.floor(input.frameRate * 0.8))) return null;
  const meanEnv = meanOfRange(input.values, start, end);
  if (meanEnv < 1e-5) return null;
  const minLag = Math.max(1, Math.floor((input.frameRate * 60) / MAX_BPM));
  const maxLag = Math.min(n - 1, Math.round((input.frameRate * 60) / MIN_BPM * 2.5));
  if (maxLag < minLag) return null;
  const scratch = input.scratch ?? createScratch();
  if (scratch.ac.length < maxLag + 1) scratch.ac = new Float32Array(maxLag + 1);
  if (scratch.scores.length < maxLag + 1) scratch.scores = new Float32Array(maxLag + 1);
  return {
    values: input.values,
    frameRate: input.frameRate,
    start,
    end,
    n,
    meanEnv,
    minLag,
    maxLag,
    scratch,
    ac: scratch.ac,
    scores: scratch.scores,
    options: input.options ?? {},
  };
}

function sliceFromContext(context: EstimateContext): SignalSlice {
  return {
    values: context.values,
    frameRate: context.frameRate,
    start: context.start,
    end: context.end,
    meanEnv: context.meanEnv,
  };
}

function candidateLagRange(context: EstimateContext): { lowLag: number; highLag: number } {
  let lowLag = context.minLag;
  let highLag = context.maxLag;
  const hintBpm = context.options.hintBpm;
  if (hintBpm && hintBpm > 0) {
    const hintLag = (context.frameRate * 60) / hintBpm;
    lowLag = Math.max(context.minLag, Math.floor(hintLag * 0.86));
    highLag = Math.min(context.maxLag, Math.ceil(hintLag * 1.16));
    if (highLag < lowLag) {
      lowLag = context.minLag;
      highLag = context.maxLag;
    }
  }
  return { lowLag, highLag };
}

function harmonicScore(ac: Float32Array, lag: number, maxLag: number): number {
  const fundamental = ac[lag] ?? 0;
  const second = 2 * lag <= maxLag ? (ac[2 * lag] ?? 0) : 0;
  const third = 3 * lag <= maxLag ? (ac[3 * lag] ?? 0) : 0;
  return fundamental + 0.5 * second + 0.33 * third;
}

function fillTempoScores(context: EstimateContext): void {
  const { scores, minLag, maxLag, frameRate, ac } = context;
  scores.fill(0, 0, maxLag + 1);
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    const bpm = (frameRate * 60) / lag;
    if (bpm < MIN_BPM || bpm > MAX_BPM) continue;
    scores[lag] = harmonicScore(ac, lag, maxLag) * tempoPrior(bpm);
  }
}

function collectLocalPeaks(context: EstimateContext, lowLag: number, highLag: number): LagPeak[] {
  const peaks: LagPeak[] = [];
  for (let lag = lowLag; lag <= highLag; lag += 1) {
    const score = context.scores[lag] ?? 0;
    if (score <= 0.02) continue;
    const left = lag > lowLag ? (context.scores[lag - 1] ?? 0) : -Infinity;
    const right = lag < highLag ? (context.scores[lag + 1] ?? 0) : -Infinity;
    if (score >= left && score >= right) peaks.push({ lag, score });
  }
  return peaks;
}

function bestPeakInRange(context: EstimateContext, lowLag: number, highLag: number): LagPeak {
  let bestLag = lowLag;
  let bestScore = -Infinity;
  for (let lag = lowLag; lag <= highLag; lag += 1) {
    const score = context.scores[lag] ?? 0;
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }
  return { lag: bestLag, score: bestScore };
}

function addRelatedPeaks(
  context: EstimateContext,
  candidates: LagPeak[],
  lowLag: number,
  highLag: number,
): void {
  const seen = new Set(candidates.map((peak) => peak.lag));
  const strongest = candidates[0]?.lag ?? lowLag;
  for (const related of [Math.round(strongest / 2), Math.round(strongest * 2)]) {
    if (related >= lowLag && related <= highLag && !seen.has(related) && (context.ac[related] ?? 0) > 0.05) {
      seen.add(related);
      candidates.push({ lag: related, score: context.scores[related] ?? 0 });
    }
  }
}

function selectCandidatePeaks(context: EstimateContext, lowLag: number, highLag: number): LagPeak[] {
  const peaks = collectLocalPeaks(context, lowLag, highLag);
  if (!peaks.length) peaks.push(bestPeakInRange(context, lowLag, highLag));
  peaks.sort((left, right) => right.score - left.score);
  const candidates = peaks.slice(0, context.options.topK ?? 6);
  addRelatedPeaks(context, candidates, lowLag, highLag);
  return candidates;
}

function refineCandidatePeriod(ac: Float32Array, lag: number, maxLag: number): number {
  if (lag <= 1 || lag >= maxLag) return lag;
  const left = ac[lag - 1] ?? 0;
  const center = ac[lag] ?? 0;
  const right = ac[lag + 1] ?? 0;
  const curvature = left - 2 * center + right;
  if (curvature >= -1e-6) return lag;
  const delta = clamp((0.5 * (left - right)) / curvature, -0.5, 0.5);
  return lag + delta;
}

function selectionWindow(start: number, end: number, frameRate: number): SelectionWindow {
  const length = Math.min(end - start, Math.round(frameRate * 12));
  const windowStart = Math.max(start, Math.round((start + end - length) / 2));
  return { start: windowStart, end: Math.min(end, windowStart + length) };
}

function evaluateTempoCandidate(
  context: EstimateContext,
  lag: number,
  selection: SelectionWindow,
  phaseStep: number,
): CandidateEvaluation | null {
  const period = refineCandidatePeriod(context.ac, lag, context.maxLag);
  const selectionSlice: SignalSlice = {
    values: context.values,
    frameRate: context.frameRate,
    start: selection.start,
    end: selection.end,
    meanEnv: context.meanEnv,
  };
  let bestPeriod = period;
  let bestBpm = (context.frameRate * 60) / period;
  let bestStats: CombStats | null = null;
  let bestScore = -Infinity;
  for (let step = -5; step <= 5; step += 1) {
    const candidatePeriod = period + step * 0.06;
    if (candidatePeriod <= 0) continue;
    const bpm = (context.frameRate * 60) / candidatePeriod;
    if (bpm < MIN_BPM || bpm > MAX_BPM) continue;
    const stats = bestPhaseForPeriod(selectionSlice, candidatePeriod, phaseStep);
    if (stats.count < 2) continue;
    const score = tempoScore(stats, bpm);
    if (score > bestScore) {
      bestScore = score;
      bestPeriod = candidatePeriod;
      bestBpm = bpm;
      bestStats = stats;
    }
  }
  if (!bestStats) return null;
  return {
    bpm: bestBpm,
    periodFrames: bestPeriod,
    stats: bestStats,
    score: bestScore,
    autocorrPeak: context.ac[lag] ?? 0,
  };
}

function isBetterTempoCandidate(
  candidate: CandidateEvaluation,
  best: CandidateEvaluation | null,
  bestScore: number,
): boolean {
  if (!best) return true;
  if (candidate.score > bestScore * (1 + TEMPO_TIE_TOLERANCE)) return true;
  return candidate.score >= bestScore * (1 - TEMPO_TIE_TOLERANCE) && candidate.bpm > best.bpm;
}

function passesTempoThresholds(autocorrPeak: number, prominence: number, n: number): boolean {
  const significance = autocorrPeak * Math.sqrt(n);
  return autocorrPeak >= MIN_AUTOCORR && significance >= MIN_AUTOCORR_Z && prominence >= MIN_PROMINENCE;
}

function toTempoEstimate(evaluation: CandidateEvaluation, frameRate: number): TempoEstimate {
  return {
    bpm: evaluation.bpm,
    phaseSeconds: evaluation.stats.phaseFrames / frameRate,
    phaseFrames: evaluation.stats.phaseFrames,
    periodFrames: evaluation.periodFrames,
    autocorrPeak: evaluation.autocorrPeak,
    beatMean: evaluation.stats.beatMean,
    prominence: evaluation.stats.prominence,
    beatCount: evaluation.stats.count,
  };
}

function applyRefinement(estimate: TempoEstimate, refined: RefinedTempo, frameRate: number): TempoEstimate {
  return {
    ...estimate,
    bpm: refined.bpm,
    periodFrames: refined.periodFrames,
    phaseFrames: refined.phaseFrames,
    phaseSeconds: refined.phaseFrames / frameRate,
    beatMean: refined.stats.beatMean,
    prominence: refined.stats.prominence,
    beatCount: refined.stats.count,
  };
}

export function* estimateRangeGenerator(
  input: EstimateRangeInput,
): Generator<void, TempoEstimate | null, void> {
  const context = prepareEstimateContext(input);
  if (!context) return null;
  yield* autocorrelationGenerator(sliceFromContext(context), context.maxLag, context.ac, context.scratch);
  const { lowLag, highLag } = candidateLagRange(context);
  fillTempoScores(context);
  const candidates = selectCandidatePeaks(context, lowLag, highLag);
  const phaseStep = context.options.phaseStep ?? 0.5;
  const selection = selectionWindow(context.start, context.end, context.frameRate);
  let best: CandidateEvaluation | null = null;
  let bestScore = -Infinity;
  for (const candidate of candidates) {
    const evaluated = evaluateTempoCandidate(context, candidate.lag, selection, phaseStep);
    yield;
    if (!evaluated) continue;
    if (isBetterTempoCandidate(evaluated, best, bestScore)) {
      bestScore = evaluated.score;
      best = evaluated;
    }
  }
  if (!best) return null;
  if (!passesTempoThresholds(best.autocorrPeak, best.stats.prominence, context.n)) return null;
  let estimate = toTempoEstimate(best, context.frameRate);
  if (context.options.refineBpm) {
    const refined = yield* refineBpmAndPhaseGenerator(sliceFromContext(context), best.bpm);
    estimate = applyRefinement(estimate, refined, context.frameRate);
    if (!passesTempoThresholds(estimate.autocorrPeak, estimate.prominence, context.n)) return null;
  }
  return estimate;
}

export function estimateTempoInRange(
  values: Float32Array,
  frameRate: number,
  range: { startSeconds: number; endSeconds: number },
  options: { hintBpm?: number } = {},
): TempoEstimate | null {
  return driveSync(
    estimateRangeGenerator({
      values,
      frameRate,
      startFrame: range.startSeconds * frameRate,
      endFrame: range.endSeconds * frameRate,
      options: { hintBpm: options.hintBpm, refineBpm: true },
      scratch: createScratch(),
    }),
  );
}
