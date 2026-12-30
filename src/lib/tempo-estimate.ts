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
import { clamp, tempoPrior } from "./tempo-util";

const COARSE_PERIOD_OFFSETS = [-0.4, -0.2, 0, 0.2, 0.4];
const COARSE_PERIOD_STEP = 0.2;
const FINE_PERIOD_OFFSETS = [-0.3, -0.24, -0.18, -0.12, -0.06, 0, 0.06, 0.12, 0.18, 0.24, 0.3];
const MAX_AC_SECONDS = 40;
const PROBE_PHASE_STEP = 1;

export interface TempoProbe {
  bpm: number;
  prominence: number;
  autocorrPeak: number;
  beatMean: number;
  alternation: number;
  halfBeat: number;
  beatCount: number;
}

export interface ProbeRangeInput {
  values: Float32Array;
  frameRate: number;
  startFrame: number;
  endFrame: number;
  bpm: number;
  scratch?: TempoScratch;
}

export function createScratch(): TempoScratch {
  return {
    ac: new Float32Array(512),
    scores: new Float32Array(512),
    prefix: new Float64Array(0),
    centered: new Float32Array(0),
  };
}

function emptyCombStats(): CombStats {
  return {
    phaseFrames: 0,
    beatMean: 0,
    beatSum: 0,
    count: 0,
    evenMean: 0,
    oddMean: 0,
    evenCount: 0,
    oddCount: 0,
    halfMean: 0,
    halfCount: 0,
    prominence: 0,
  };
}

function fillCentered(context: EstimateContext): void {
  const { values, acStart, acN, acMean, scratch } = context;
  if (scratch.centered.length < acN) scratch.centered = new Float32Array(Math.max(acN, 4096));
  const out = scratch.centered;
  for (let index = 0; index < acN; index += 1) out[index] = (values[acStart + index] ?? 0) - acMean;
}

function correlateLag(y: Float32Array, m: number, lag: number): number {
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  let index = lag;
  for (; index + 3 < m; index += 4) {
    s0 += y[index]! * y[index - lag]!;
    s1 += y[index + 1]! * y[index + 1 - lag]!;
    s2 += y[index + 2]! * y[index + 2 - lag]!;
    s3 += y[index + 3]! * y[index + 3 - lag]!;
  }
  for (; index < m; index += 1) s0 += y[index]! * y[index - lag]!;
  return s0 + s1 + s2 + s3;
}

function* autocorrelateCentered(
  y: Float32Array,
  m: number,
  maxLag: number,
  scratch: TempoScratch,
): Generator<void, void, void> {
  const out = scratch.ac;
  const prefix = scratch.prefix;
  const limit = Math.min(maxLag, m - 1);
  out.fill(0, 0, limit + 1);
  if (m <= 1) return;
  prefix[0] = 0;
  let total = 0;
  for (let index = 0; index < m; index += 1) {
    const value = y[index]!;
    total += value * value;
    prefix[index + 1] = total;
  }
  if (total <= 1e-12) return;
  out[0] = 1;
  const yieldEvery = m > 5000 ? 1 : m > 1000 ? 8 : 32;
  for (let lag = 1; lag <= limit; lag += 1) {
    const sum = correlateLag(y, m, lag);
    const left = total - prefix[lag]!;
    const right = prefix[m - lag]!;
    out[lag] = sum / Math.sqrt(Math.max(1e-12, left * right));
    if (lag % yieldEvery === 0) yield;
  }
}

function fillBeatStats(slice: SignalSlice, periodFrames: number, phaseFrames: number, out: CombStats): void {
  const { values, start, end } = slice;
  const last = end - 1;
  const firstStep = Math.ceil((start - phaseFrames) / periodFrames);
  let frame = phaseFrames + firstStep * periodFrames;
  let count = 0;
  let evenSum = 0;
  let oddSum = 0;
  for (let step = firstStep; frame < end; frame += periodFrames, step += 1) {
    let value = values[last]!;
    if (frame < last) {
      const index = frame | 0;
      const left = values[index]!;
      value = left + (values[index + 1]! - left) * (frame - index);
    }
    if ((step & 1) === 0) evenSum += value;
    else oddSum += value;
    count += 1;
  }
  const evenCount = (firstStep & 1) === 0 ? Math.ceil(count / 2) : Math.floor(count / 2);
  const oddCount = count - evenCount;
  const beatSum = evenSum + oddSum;
  out.phaseFrames = phaseFrames;
  out.beatSum = beatSum;
  out.count = count;
  out.evenCount = evenCount;
  out.oddCount = oddCount;
  out.beatMean = count ? beatSum / count : 0;
  out.evenMean = evenCount ? evenSum / evenCount : 0;
  out.oddMean = oddCount ? oddSum / oddCount : 0;
  out.prominence = out.beatMean / (slice.meanEnv + 1e-9);
}

function fillHalfStats(slice: SignalSlice, periodFrames: number, phaseFrames: number, out: CombStats): void {
  const { values, start, end } = slice;
  const last = end - 1;
  const firstStep = Math.ceil((start - phaseFrames) / periodFrames);
  let frame = phaseFrames + firstStep * periodFrames + periodFrames * 0.5;
  let sum = 0;
  let count = 0;
  for (; frame < end; frame += periodFrames) {
    let value = values[last]!;
    if (frame < last) {
      const index = frame | 0;
      const left = values[index]!;
      value = left + (values[index + 1]! - left) * (frame - index);
    }
    sum += value;
    count += 1;
  }
  out.halfCount = count;
  out.halfMean = count ? sum / count : 0;
}

function combAtPhase(slice: SignalSlice, periodFrames: number, phaseFrames: number, needHalf: boolean): CombStats {
  const stats = emptyCombStats();
  fillBeatStats(slice, periodFrames, phaseFrames, stats);
  if (needHalf) fillHalfStats(slice, periodFrames, phaseFrames, stats);
  return stats;
}

const FOLD_CAPACITY = 512;
let foldSums = new Float64Array(FOLD_CAPACITY);

function ensureFoldBuffers(steps: number): void {
  if (foldSums.length < steps) foldSums = new Float64Array(steps * 2);
}

function bestPhaseIndex(sums: Float64Array, steps: number, samples: number, startPhase: number): number {
  const base = Math.floor(samples / steps);
  const extra = samples % steps;
  let bestPhase = 0;
  let bestMean = -Infinity;
  for (let index = 0; index < steps; index += 1) {
    const relative = index >= startPhase ? index - startPhase : index - startPhase + steps;
    const count = base + (relative < extra ? 1 : 0);
    const mean = count ? sums[index]! / count : 0;
    if (mean > bestMean) {
      bestMean = mean;
      bestPhase = index;
    }
  }
  return bestPhase;
}

function bestPhaseForPeriod(
  slice: SignalSlice,
  periodFrames: number,
  phaseStep: number,
  needHalf: boolean,
): CombStats {
  const steps = Math.max(1, Math.ceil(periodFrames / phaseStep));
  const delta = periodFrames / steps;
  ensureFoldBuffers(steps);
  const sums = foldSums;
  for (let index = 0; index < steps; index += 1) sums[index] = 0;
  const { values, start, end } = slice;
  const last = end - 1;
  const firstIndex = Math.ceil(start / delta);
  const startPhase = firstIndex % steps;
  let frame = firstIndex * delta;
  let phaseIndex = startPhase;
  let samples = 0;
  for (; frame < end; frame += delta) {
    let value = values[last]!;
    if (frame < last) {
      const index = frame | 0;
      const left = values[index]!;
      value = left + (values[index + 1]! - left) * (frame - index);
    }
    sums[phaseIndex] += value;
    phaseIndex += 1;
    if (phaseIndex === steps) phaseIndex = 0;
    samples += 1;
  }
  const best = bestPhaseIndex(sums, steps, samples, startPhase);
  return combAtPhase(slice, periodFrames, best * delta, needHalf);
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
  const c0 = combAtPhase(slice, periodFrames, p0, false).beatMean;
  const c1 = combAtPhase(slice, periodFrames, p1, false).beatMean;
  const c2 = combAtPhase(slice, periodFrames, p2, false).beatMean;
  const denominator = c0 - 2 * c1 + c2;
  let delta = denominator < -1e-9 ? (0.5 * (c0 - c2)) / denominator : 0;
  delta = clamp(delta, -1, 1) * step;
  const refined = wrapPhase(phaseFrames + delta, periodFrames);
  return { phaseFrames: refined, stats: combAtPhase(slice, periodFrames, refined, false) };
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

function evaluatePeriodCandidate(
  slice: SignalSlice,
  period: number,
  phaseStep: number,
): TempoCandidate | null {
  if (!(period > 0)) return null;
  const bpm = (slice.frameRate * 60) / period;
  if (bpm < MIN_BPM || bpm > MAX_BPM) return null;
  const stats = bestPhaseForPeriod(slice, period, phaseStep, bpm * 2 <= MAX_BPM);
  if (stats.count < 2) return null;
  return { bpm, period, stats, score: tempoScore(stats, bpm) };
}

function evaluateBpmCandidate(slice: SignalSlice, bpm: number, phaseStep: number): TempoCandidate {
  const period = (slice.frameRate * 60) / bpm;
  const stats = bestPhaseForPeriod(slice, period, phaseStep, false);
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
  const stats = bestPhaseForPeriod(slice, period, 1, false);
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
  acStart: number;
  acEnd: number;
  acN: number;
  acMean: number;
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

interface AcRange {
  acStart: number;
  acEnd: number;
  acMean: number;
}

function chooseAcRange(input: EstimateRangeInput, start: number, end: number, meanEnv: number): AcRange {
  const n = end - start;
  const maxAcFrames = Math.max(16, Math.round(input.frameRate * MAX_AC_SECONDS));
  if (n <= maxAcFrames) return { acStart: start, acEnd: end, acMean: meanEnv };
  const candidates = [start + Math.floor((n - maxAcFrames) / 2), start, end - maxAcFrames];
  for (const acStart of candidates) {
    const acMean = meanOfRange(input.values, acStart, acStart + maxAcFrames);
    if (acMean >= 1e-5) return { acStart, acEnd: acStart + maxAcFrames, acMean };
  }
  return { acStart: candidates[0]!, acEnd: candidates[0]! + maxAcFrames, acMean: 0 };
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
  const { acStart, acEnd, acMean } = chooseAcRange(input, start, end, meanEnv);
  const acN = acEnd - acStart;
  const scratch = input.scratch ?? createScratch();
  if (scratch.ac.length < maxLag + 1) scratch.ac = new Float32Array(maxLag + 1);
  if (scratch.scores.length < maxLag + 1) scratch.scores = new Float32Array(maxLag + 1);
  if (scratch.prefix.length < acN + 1) scratch.prefix = new Float64Array(Math.max(acN + 1, 2048));
  return {
    values: input.values,
    frameRate: input.frameRate,
    start,
    end,
    n,
    meanEnv,
    acStart,
    acEnd,
    acN,
    acMean,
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

function refinePeriodCandidate(
  evaluated: Array<TempoCandidate | null>,
  bestIndex: number,
  slice: SignalSlice,
  phaseStep: number,
): TempoCandidate | null {
  if (bestIndex <= 0 || bestIndex >= evaluated.length - 1) return null;
  const left = evaluated[bestIndex - 1];
  const center = evaluated[bestIndex];
  const right = evaluated[bestIndex + 1];
  if (!left || !center || !right) return null;
  const denominator = left.score - 2 * center.score + right.score;
  if (denominator >= -1e-9) return null;
  const delta = clamp((0.5 * (left.score - right.score)) / denominator, -1, 1) * COARSE_PERIOD_STEP;
  return evaluatePeriodCandidate(slice, center.period + delta, phaseStep);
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
  const coarse = phaseStep >= 1;
  const offsets = coarse ? COARSE_PERIOD_OFFSETS : FINE_PERIOD_OFFSETS;
  const evaluated: Array<TempoCandidate | null> = [];
  for (let index = 0; index < offsets.length; index += 1) {
    evaluated.push(evaluatePeriodCandidate(selectionSlice, period + (offsets[index] ?? 0), phaseStep));
  }
  let bestIndex = -1;
  let bestScore = -Infinity;
  for (let index = 0; index < evaluated.length; index += 1) {
    const candidate = evaluated[index];
    if (candidate && candidate.score > bestScore) {
      bestScore = candidate.score;
      bestIndex = index;
    }
  }
  if (bestIndex < 0) return null;
  let best = evaluated[bestIndex]!;
  if (coarse) {
    const refined = refinePeriodCandidate(evaluated, bestIndex, selectionSlice, phaseStep);
    if (refined) best = refined;
  }
  return {
    bpm: best.bpm,
    periodFrames: best.period,
    stats: best.stats,
    score: best.score,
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
  fillCentered(context);
  yield* autocorrelateCentered(context.scratch.centered, context.acN, context.maxLag, context.scratch);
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
  if (!passesTempoThresholds(best.autocorrPeak, best.stats.prominence, context.acN)) return null;
  let estimate = toTempoEstimate(best, context.frameRate);
  if (context.options.refineBpm) {
    const refined = yield* refineBpmAndPhaseGenerator(sliceFromContext(context), best.bpm);
    estimate = applyRefinement(estimate, refined, context.frameRate);
    if (!passesTempoThresholds(estimate.autocorrPeak, estimate.prominence, context.acN)) return null;
  }
  return estimate;
}

function localAutocorrelationPeak(slice: SignalSlice, period: number, scratch: TempoScratch): number {
  const { values, start, end, meanEnv } = slice;
  const n = end - start;
  if (n <= 2) return 0;
  if (scratch.centered.length < n) scratch.centered = new Float32Array(Math.max(n, 4096));
  if (scratch.prefix.length < n + 1) scratch.prefix = new Float64Array(Math.max(n + 1, 2048));
  const y = scratch.centered;
  const prefix = scratch.prefix;
  prefix[0] = 0;
  let total = 0;
  for (let index = 0; index < n; index += 1) {
    const value = (values[start + index] ?? 0) - meanEnv;
    y[index] = value;
    total += value * value;
    prefix[index + 1] = total;
  }
  if (total <= 1e-12) return 0;
  const centerLag = Math.round(period);
  const lowLag = Math.max(1, centerLag - 1);
  const highLag = Math.min(n - 1, centerLag + 1);
  let peak = 0;
  for (let lag = lowLag; lag <= highLag; lag += 1) {
    const sum = correlateLag(y, n, lag);
    const left = total - prefix[lag]!;
    const right = prefix[n - lag]!;
    const normalized = sum / Math.sqrt(Math.max(1e-12, left * right));
    if (normalized > peak) peak = normalized;
  }
  return peak;
}

export function probeTempoRange(input: ProbeRangeInput): TempoProbe | null {
  const start = Math.max(0, Math.floor(input.startFrame));
  const end = Math.min(input.values.length, Math.ceil(input.endFrame));
  const n = end - start;
  if (n < Math.max(8, Math.floor(input.frameRate * 0.8))) return null;
  if (!(input.bpm > 0)) return null;
  const meanEnv = meanOfRange(input.values, start, end);
  if (meanEnv < 1e-5) return null;
  const period = (input.frameRate * 60) / input.bpm;
  const slice: SignalSlice = { values: input.values, frameRate: input.frameRate, start, end, meanEnv };
  const needHalf = input.bpm * 2 <= MAX_BPM;
  const stats = bestPhaseForPeriod(slice, period, PROBE_PHASE_STEP, needHalf);
  if (stats.count < 2) return null;
  const scratch = input.scratch ?? createScratch();
  const autocorrPeak = localAutocorrelationPeak(slice, period, scratch);
  return {
    bpm: input.bpm,
    prominence: stats.prominence,
    autocorrPeak,
    beatMean: stats.beatMean,
    alternation: alternationFactor(stats),
    halfBeat: halfBeatFactor(stats, input.bpm),
    beatCount: stats.count,
  };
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
