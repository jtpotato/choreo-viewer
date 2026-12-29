export interface TempoSegment {
  startTime: number;
  bpm: number;
}

export interface TempoAnalysis {
  segments: TempoSegment[];
  beatTimes: number[];
  firstSignalAt: number | null;
  confidence: number;
}

export interface TempoAnalysisCallbacks {
  onProgress: (fraction: number) => void;
  onStage?: (stage: "decode" | "analyze" | "track") => void;
}

export interface TempoSource {
  url: string;
  duration: number;
}

export interface OnsetEnvelope {
  values: Float32Array;
  level: Float32Array;
  frameRate: number;
  duration: number;
}

export interface TempoEstimate {
  bpm: number;
  phaseSeconds: number;
  phaseFrames: number;
  periodFrames: number;
  autocorrPeak: number;
  beatMean: number;
  prominence: number;
  beatCount: number;
}

export const TARGET_SAMPLE_RATE = 11025;
const ENVELOPE_RATE = 100;
const MIN_BPM = 50;
const MAX_BPM = 200;
const TEMPO_CENTER = 125;
const TEMPO_PRIOR_SIGMA = 0.85;
const ALT_FLOOR = 0.35;
const ALT_SAFE_RATIO = 0.6;
const HALF_BEAT_PENALTY = 0.7;
const TEMPO_TIE_TOLERANCE = 0.04;
const MIN_AUTOCORR = 0.1;
const MIN_AUTOCORR_Z = 6;
const MIN_PROMINENCE = 1.3;
const CHANGE_ABS_BPM = 3;
const CHANGE_REL = 0.03;
const MIN_SEGMENT_SECONDS = 4;
const MIN_ANALYSIS_SECONDS = 1.5;
const MIN_BEATS = 4;
const MAX_SEGMENTS = 12;
const PROGRESS_INTERVAL_MS = 100;
const MAIN_THREAD_BUDGET_MS = 6;
const LOG_GAMMA = 20;

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

let yieldPort: MessagePort | null = null;
const yieldQueue: Array<() => void> = [];

function getYieldPort(): MessagePort | null {
  if (typeof MessageChannel === "undefined") return null;
  if (!yieldPort) {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      const resolve = yieldQueue.shift();
      resolve?.();
    };
    yieldPort = channel.port2;
  }
  return yieldPort;
}

function yieldToMain(): Promise<void> {
  const port = getYieldPort();
  if (!port) return new Promise((resolve) => setTimeout(resolve, 0));
  return new Promise((resolve) => {
    yieldQueue.push(resolve);
    port.postMessage(0);
  });
}

function driveSync<T>(generator: Generator<void, T, void>): T {
  for (;;) {
    const step = generator.next();
    if (step.done) return step.value;
  }
}

async function driveAsync<T>(
  generator: Generator<void, T, void>,
  signal: AbortSignal | undefined,
  budgetMs = MAIN_THREAD_BUDGET_MS,
): Promise<T | null> {
  let last = nowMs();
  for (;;) {
    if (signal?.aborted) {
      generator.return(undefined as never);
      return null;
    }
    const step = generator.next();
    if (step.done) return step.value;
    const current = nowMs();
    if (current - last >= budgetMs) {
      await yieldToMain();
      last = nowMs();
    }
  }
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function clamp(value: number, low: number, high: number): number {
  return value < low ? low : value > high ? high : value;
}

function tempoPrior(bpm: number): number {
  const x = Math.log2(bpm / TEMPO_CENTER) / TEMPO_PRIOR_SIGMA;
  return Math.exp(-0.5 * x * x);
}

function differs(a: number, b: number): boolean {
  return Math.abs(a - b) > Math.max(CHANGE_ABS_BPM, CHANGE_REL * Math.min(a, b));
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

interface Fft {
  size: number;
  transform: (re: Float32Array, im: Float32Array) => void;
}

export function createFft(size: number): Fft {
  const levels = Math.round(Math.log2(size));
  const rev = new Uint16Array(size);
  for (let i = 0; i < size; i += 1) {
    let x = i;
    let r = 0;
    for (let bit = 0; bit < levels; bit += 1) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    rev[i] = r;
  }
  const half = size >> 1;
  const cosTable = new Float32Array(half);
  const sinTable = new Float32Array(half);
  for (let k = 0; k < half; k += 1) {
    const angle = (-2 * Math.PI * k) / size;
    cosTable[k] = Math.cos(angle);
    sinTable[k] = Math.sin(angle);
  }
  return {
    size,
    transform(re, im) {
      for (let i = 0; i < size; i += 1) {
        const j = rev[i] ?? 0;
        if (j > i) {
          const tr = re[i] ?? 0;
          re[i] = re[j] ?? 0;
          re[j] = tr;
          const ti = im[i] ?? 0;
          im[i] = im[j] ?? 0;
          im[j] = ti;
        }
      }
      for (let len = 2; len <= size; len <<= 1) {
        const lenHalf = len >> 1;
        const step = size / len;
        for (let base = 0; base < size; base += len) {
          for (let j = 0; j < lenHalf; j += 1) {
            const tw = j * step;
            const wr = cosTable[tw] ?? 0;
            const wi = sinTable[tw] ?? 0;
            const a = base + j;
            const b = a + lenHalf;
            const br = re[b] ?? 0;
            const bi = im[b] ?? 0;
            const tr = br * wr - bi * wi;
            const ti = br * wi + bi * wr;
            const ar = re[a] ?? 0;
            const ai = im[a] ?? 0;
            re[b] = ar - tr;
            im[b] = ai - ti;
            re[a] = ar + tr;
            im[a] = ai + ti;
          }
        }
      }
    },
  };
}

export interface OnsetOptions {
  onProgress?: (fraction: number) => void;
}

export function* onsetEnvelopeGenerator(
  samples: Float32Array,
  sampleRate: number,
  duration?: number,
  options: OnsetOptions = {},
): Generator<void, OnsetEnvelope, void> {
  const sr = sampleRate;
  const length = samples.length;
  const totalDuration = duration && duration > 0 ? duration : length / sr;
  const frameSize = sr <= 12000 ? 512 : sr <= 24000 ? 1024 : 2048;
  const hop = Math.max(1, Math.round(sr / ENVELOPE_RATE));
  const frameRate = sr / hop;
  const totalFrames = Math.max(1, Math.ceil(totalDuration * frameRate) + 1);
  const window = new Float32Array(frameSize);
  for (let i = 0; i < frameSize; i += 1) {
    window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / frameSize);
  }
  const fft = createFft(frameSize);
  const re = new Float32Array(frameSize);
  const im = new Float32Array(frameSize);
  const binWidth = sr / frameSize;
  const maxBin = Math.min(frameSize / 2 - 1, Math.floor(4800 / binWidth));
  const weights = new Float32Array(maxBin + 1);
  for (let bin = 1; bin <= maxBin; bin += 1) {
    const freq = bin * binWidth;
    weights[bin] = freq < 35 ? 0.2 : freq < 200 ? 1.4 : freq < 1200 ? 0.9 : 0.35;
  }
  const previous = new Float32Array(maxBin + 1);
  const flux = new Float32Array(totalFrames);
  const level = new Float32Array(totalFrames);
  const half = frameSize >> 1;
  const magnitudeScale = 2 / frameSize;
  for (let frame = 0; frame < totalFrames; frame += 1) {
    const center = frame * hop;
    const start = center - half;
    let sumSquares = 0;
    for (let j = 0; j < frameSize; j += 1) {
      const index = start + j;
      const sample = index >= 0 && index < length ? (samples[index] ?? 0) : 0;
      sumSquares += sample * sample;
      re[j] = sample * (window[j] ?? 0);
      im[j] = 0;
    }
    level[frame] = Math.sqrt(sumSquares / frameSize);
    fft.transform(re, im);
    let sum = 0;
    for (let bin = 1; bin <= maxBin; bin += 1) {
      const r = re[bin] ?? 0;
      const ii = im[bin] ?? 0;
      const magnitude = Math.sqrt(r * r + ii * ii) * magnitudeScale;
      const logMagnitude = Math.log1p(LOG_GAMMA * magnitude);
      const diff = logMagnitude - (previous[bin] ?? 0);
      if (diff > 0) sum += diff * (weights[bin] ?? 0);
      previous[bin] = logMagnitude;
    }
    flux[frame] = sum;
    if ((frame & 7) === 7) {
      options.onProgress?.((frame + 1) / totalFrames);
      yield;
    }
  }
  const halfWindow = Math.max(1, Math.round(frameRate * 0.25));
  const prefix = new Float64Array(totalFrames + 1);
  for (let i = 0; i < totalFrames; i += 1) {
    prefix[i + 1] = (prefix[i] ?? 0) + (flux[i] ?? 0);
  }
  for (let frame = 0; frame < totalFrames; frame += 1) {
    const lo = Math.max(0, frame - halfWindow);
    const hi = Math.min(totalFrames, frame + halfWindow + 1);
    const mean = ((prefix[hi] ?? 0) - (prefix[lo] ?? 0)) / (hi - lo);
    const value = (flux[frame] ?? 0) - mean;
    flux[frame] = value > 0 ? value : 0;
    if ((frame & 255) === 255) yield;
  }
  options.onProgress?.(1);
  return { values: flux, level, frameRate, duration: totalDuration };
}

export function computeOnsetEnvelope(
  samples: Float32Array,
  sampleRate: number,
  duration?: number,
): OnsetEnvelope {
  return driveSync(onsetEnvelopeGenerator(samples, sampleRate, duration));
}

export async function computeOnsetEnvelopeChunked(
  samples: Float32Array,
  sampleRate: number,
  options: OnsetOptions & { signal?: AbortSignal; duration?: number } = {},
): Promise<OnsetEnvelope | null> {
  return driveAsync(
    onsetEnvelopeGenerator(samples, sampleRate, options.duration, { onProgress: options.onProgress }),
    options.signal,
  );
}

interface TempoScratch {
  ac: Float32Array;
  scores: Float32Array;
  prefix: Float64Array;
}

function createScratch(): TempoScratch {
  return {
    ac: new Float32Array(512),
    scores: new Float32Array(512),
    prefix: new Float64Array(0),
  };
}

function* autocorrelationGenerator(
  values: Float32Array,
  start: number,
  end: number,
  maxLag: number,
  mean: number,
  out: Float32Array,
  scratch: TempoScratch,
): Generator<void, void, void> {
  const n = end - start;
  const limit = Math.min(maxLag, n - 1);
  out.fill(0, 0, limit + 1);
  if (n <= 1) return;
  if (scratch.prefix.length < n + 1) {
    scratch.prefix = new Float64Array(Math.max(n + 1, 2048));
  }
  const prefix = scratch.prefix;
  prefix[0] = 0;
  for (let i = 0; i < n; i += 1) {
    const value = (values[start + i] ?? 0) - mean;
    prefix[i + 1] = (prefix[i] ?? 0) + value * value;
  }
  const total = prefix[n] ?? 0;
  if (total <= 1e-12) return;
  out[0] = 1;
  const yieldEvery = n > 20000 ? 1 : n > 5000 ? 4 : 16;
  for (let lag = 1; lag <= limit; lag += 1) {
    let sum = 0;
    for (let i = lag; i < n; i += 1) {
      sum += ((values[start + i] ?? 0) - mean) * ((values[start + i - lag] ?? 0) - mean);
    }
    const left = total - (prefix[lag] ?? 0);
    const right = prefix[n - lag] ?? 0;
    out[lag] = sum / Math.sqrt(Math.max(1e-12, left * right));
    if (lag % yieldEvery === 0) yield;
  }
}

function sampleAt(values: Float32Array, start: number, end: number, frame: number): number {
  if (frame <= start) return values[start] ?? 0;
  if (frame >= end - 1) return values[end - 1] ?? 0;
  const index = Math.floor(frame);
  const fraction = frame - index;
  const left = values[index] ?? 0;
  const right = values[index + 1] ?? 0;
  return left + (right - left) * fraction;
}

interface CombStats {
  phaseFrames: number;
  beatMean: number;
  beatSum: number;
  count: number;
  evenMean: number;
  oddMean: number;
  evenCount: number;
  oddCount: number;
  halfMean: number;
  halfCount: number;
  prominence: number;
}

function combAtPhase(
  values: Float32Array,
  start: number,
  end: number,
  periodFrames: number,
  phaseFrames: number,
  meanEnv: number,
): CombStats {
  let k = Math.ceil((start - phaseFrames) / periodFrames);
  let frame = phaseFrames + k * periodFrames;
  let sum = 0;
  let count = 0;
  let evenSum = 0;
  let evenCount = 0;
  let oddSum = 0;
  let oddCount = 0;
  let halfSum = 0;
  let halfCount = 0;
  for (; frame < end; frame += periodFrames, k += 1) {
    const value = sampleAt(values, start, end, frame);
    sum += value;
    count += 1;
    if ((k & 1) === 0) {
      evenSum += value;
      evenCount += 1;
    } else {
      oddSum += value;
      oddCount += 1;
    }
    const halfFrame = frame + periodFrames * 0.5;
    if (halfFrame < end) {
      halfSum += sampleAt(values, start, end, halfFrame);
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
    prominence: beatMean / (meanEnv + 1e-9),
  };
}

function bestPhaseForPeriod(
  values: Float32Array,
  start: number,
  end: number,
  periodFrames: number,
  phaseStep: number,
  meanEnv: number,
): CombStats {
  const steps = Math.max(1, Math.ceil(periodFrames / phaseStep));
  const delta = periodFrames / steps;
  let best: CombStats | null = null;
  for (let i = 0; i < steps; i += 1) {
    const stats = combAtPhase(values, start, end, periodFrames, i * delta, meanEnv);
    if (!best || stats.beatMean > best.beatMean) best = stats;
  }
  return best ?? combAtPhase(values, start, end, periodFrames, 0, meanEnv);
}

function wrapPhase(phase: number, periodFrames: number): number {
  const wrapped = phase % periodFrames;
  return wrapped < 0 ? wrapped + periodFrames : wrapped;
}

function refinePhase(
  values: Float32Array,
  start: number,
  end: number,
  periodFrames: number,
  phaseFrames: number,
  meanEnv: number,
  step = 0.25,
): { phaseFrames: number; stats: CombStats } {
  const p0 = wrapPhase(phaseFrames - step, periodFrames);
  const p1 = wrapPhase(phaseFrames, periodFrames);
  const p2 = wrapPhase(phaseFrames + step, periodFrames);
  const c0 = combAtPhase(values, start, end, periodFrames, p0, meanEnv).beatMean;
  const c1 = combAtPhase(values, start, end, periodFrames, p1, meanEnv).beatMean;
  const c2 = combAtPhase(values, start, end, periodFrames, p2, meanEnv).beatMean;
  const denom = c0 - 2 * c1 + c2;
  let delta = denom < -1e-9 ? (0.5 * (c0 - c2)) / denom : 0;
  delta = clamp(delta, -1, 1) * step;
  const refined = wrapPhase(phaseFrames + delta, periodFrames);
  return { phaseFrames: refined, stats: combAtPhase(values, start, end, periodFrames, refined, meanEnv) };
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
  for (let i = start; i < end; i += 1) sum += values[i] ?? 0;
  return end > start ? sum / (end - start) : 0;
}

interface RefinedTempo {
  bpm: number;
  periodFrames: number;
  phaseFrames: number;
  stats: CombStats;
}

function* refineBpmAndPhaseGenerator(
  values: Float32Array,
  frameRate: number,
  start: number,
  end: number,
  meanEnv: number,
  initialBpm: number,
): Generator<void, RefinedTempo, void> {
  const evaluate = (rangeStart: number, rangeEnd: number, bpm: number, phaseStep: number) => {
    const period = (frameRate * 60) / bpm;
    const stats = bestPhaseForPeriod(values, rangeStart, rangeEnd, period, phaseStep, meanEnv);
    return { bpm, period, stats, score: stats.beatMean * alternationFactor(stats) };
  };
  const stage1Length = Math.min(end - start, Math.round(frameRate * 60));
  const stage1Start = Math.max(start, Math.round((start + end - stage1Length) / 2));
  const stage1End = Math.min(end, stage1Start + stage1Length);
  const range1 = Math.max(0.6, initialBpm * 0.01);
  const step1 = range1 / 12;
  let best1 = evaluate(stage1Start, stage1End, initialBpm, 0.5);
  yield;
  for (let i = -12; i <= 12; i += 1) {
    if (i === 0) continue;
    const bpm = initialBpm + i * step1;
    if (bpm < MIN_BPM || bpm > MAX_BPM) continue;
    const candidate = evaluate(stage1Start, stage1End, bpm, 0.5);
    if (candidate.score > best1.score) best1 = candidate;
    yield;
  }
  let refinedBpm = best1.bpm;
  {
    const left = evaluate(stage1Start, stage1End, best1.bpm - step1, 0.5).score;
    const right = evaluate(stage1Start, stage1End, best1.bpm + step1, 0.5).score;
    const denom = left - 2 * best1.score + right;
    if (denom < -1e-9) {
      refinedBpm = best1.bpm + clamp((0.5 * (left - right)) / denom, -1, 1) * step1;
    }
  }
  yield;
  if (end - start > stage1Length * 1.2) {
    const range2 = Math.max(0.15, refinedBpm * 0.0015);
    const step2 = range2 / 12;
    let best2 = evaluate(start, end, refinedBpm, 1);
    yield;
    for (let i = -12; i <= 12; i += 1) {
      if (i === 0) continue;
      const bpm = refinedBpm + i * step2;
      if (bpm < MIN_BPM || bpm > MAX_BPM) continue;
      const candidate = evaluate(start, end, bpm, 1);
      if (candidate.score > best2.score) best2 = candidate;
      yield;
    }
    const left = evaluate(start, end, best2.bpm - step2, 1).score;
    const right = evaluate(start, end, best2.bpm + step2, 1).score;
    const denom = left - 2 * best2.score + right;
    refinedBpm = best2.bpm;
    if (denom < -1e-9) {
      refinedBpm = best2.bpm + clamp((0.5 * (left - right)) / denom, -1, 1) * step2;
    }
  }
  const period = (frameRate * 60) / refinedBpm;
  const stats = bestPhaseForPeriod(values, start, end, period, 1, meanEnv);
  yield;
  const refined = refinePhase(values, start, end, period, stats.phaseFrames, meanEnv, 0.5);
  return { bpm: refinedBpm, periodFrames: period, phaseFrames: refined.phaseFrames, stats: refined.stats };
}

interface EstimateOptions {
  hintBpm?: number;
  topK?: number;
  phaseStep?: number;
  refineBpm?: boolean;
}

function* estimateRangeGenerator(
  values: Float32Array,
  frameRate: number,
  startFrame: number,
  endFrame: number,
  options: EstimateOptions = {},
  sharedScratch?: TempoScratch,
): Generator<void, TempoEstimate | null, void> {
  const start = Math.max(0, Math.floor(startFrame));
  const end = Math.min(values.length, Math.ceil(endFrame));
  const n = end - start;
  if (n < Math.max(8, Math.floor(frameRate * 0.8))) return null;
  const meanEnv = meanOfRange(values, start, end);
  if (meanEnv < 1e-5) return null;

  const minLag = Math.max(1, Math.floor((frameRate * 60) / MAX_BPM));
  const maxLag = Math.min(n - 1, Math.round((frameRate * 60) / MIN_BPM * 2.5));
  if (maxLag < minLag) return null;
  const scratch = sharedScratch ?? createScratch();
  if (scratch.ac.length < maxLag + 1) scratch.ac = new Float32Array(maxLag + 1);
  if (scratch.scores.length < maxLag + 1) scratch.scores = new Float32Array(maxLag + 1);
  const ac = scratch.ac;
  yield* autocorrelationGenerator(values, start, end, maxLag, meanEnv, ac, scratch);

  let lowLag = minLag;
  let highLag = maxLag;
  if (options.hintBpm && options.hintBpm > 0) {
    const hintLag = (frameRate * 60) / options.hintBpm;
    lowLag = Math.max(minLag, Math.floor(hintLag * 0.86));
    highLag = Math.min(maxLag, Math.ceil(hintLag * 1.16));
    if (highLag < lowLag) {
      lowLag = minLag;
      highLag = maxLag;
    }
  }

  const scores = scratch.scores;
  scores.fill(0, 0, maxLag + 1);
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    const bpm = (frameRate * 60) / lag;
    if (bpm < MIN_BPM || bpm > MAX_BPM) continue;
    const harmonic =
      (ac[lag] ?? 0) +
      0.5 * (2 * lag <= maxLag ? (ac[2 * lag] ?? 0) : 0) +
      0.33 * (3 * lag <= maxLag ? (ac[3 * lag] ?? 0) : 0);
    scores[lag] = harmonic * tempoPrior(bpm);
  }

  const peaks: Array<{ lag: number; score: number }> = [];
  for (let lag = lowLag; lag <= highLag; lag += 1) {
    const score = scores[lag] ?? 0;
    if (score <= 0.02) continue;
    const left = lag > lowLag ? (scores[lag - 1] ?? 0) : -Infinity;
    const right = lag < highLag ? (scores[lag + 1] ?? 0) : -Infinity;
    if (score >= left && score >= right) peaks.push({ lag, score });
  }
  if (!peaks.length) {
    let bestLag = lowLag;
    let bestScore = -Infinity;
    for (let lag = lowLag; lag <= highLag; lag += 1) {
      const score = scores[lag] ?? 0;
      if (score > bestScore) {
        bestScore = score;
        bestLag = lag;
      }
    }
    peaks.push({ lag: bestLag, score: bestScore });
  }
  peaks.sort((a, b) => b.score - a.score);
  const candidates = peaks.slice(0, options.topK ?? 6);
  const seen = new Set(candidates.map((peak) => peak.lag));
  const strongest = candidates[0]?.lag ?? lowLag;
  for (const related of [Math.round(strongest / 2), Math.round(strongest * 2)]) {
    if (related >= lowLag && related <= highLag && !seen.has(related) && (ac[related] ?? 0) > 0.05) {
      seen.add(related);
      candidates.push({ lag: related, score: scores[related] ?? 0 });
    }
  }

  const phaseStep = options.phaseStep ?? 0.5;
  const selectionLength = Math.min(end - start, Math.round(frameRate * 12));
  const selectionStart = Math.max(start, Math.round((start + end - selectionLength) / 2));
  const selectionEnd = Math.min(end, selectionStart + selectionLength);
  let best: TempoEstimate | null = null;
  let bestScore = -Infinity;
  for (const candidate of candidates) {
    const lag = candidate.lag;
    let period = lag;
    if (lag > 1 && lag < maxLag) {
      const left = ac[lag - 1] ?? 0;
      const center = ac[lag] ?? 0;
      const right = ac[lag + 1] ?? 0;
      const curvature = left - 2 * center + right;
      if (curvature < -1e-6) {
        const delta = clamp((0.5 * (left - right)) / curvature, -0.5, 0.5);
        period = lag + delta;
      }
    }
    let bestPeriod = period;
    let bestBpm = (frameRate * 60) / period;
    let bestStats: CombStats | null = null;
    let bestCandidateScore = -Infinity;
    for (let step = -5; step <= 5; step += 1) {
      const candidatePeriod = period + step * 0.06;
      if (candidatePeriod <= 0) continue;
      const bpm = (frameRate * 60) / candidatePeriod;
      if (bpm < MIN_BPM || bpm > MAX_BPM) continue;
      const stats = bestPhaseForPeriod(
        values,
        selectionStart,
        selectionEnd,
        candidatePeriod,
        phaseStep,
        meanEnv,
      );
      if (stats.count < 2) continue;
      const score = tempoScore(stats, bpm);
      if (score > bestCandidateScore) {
        bestCandidateScore = score;
        bestPeriod = candidatePeriod;
        bestBpm = bpm;
        bestStats = stats;
      }
    }
    yield;
    if (!bestStats) continue;
    const better =
      !best ||
      bestCandidateScore > bestScore * (1 + TEMPO_TIE_TOLERANCE) ||
      (bestCandidateScore >= bestScore * (1 - TEMPO_TIE_TOLERANCE) && bestBpm > best.bpm);
    if (better) {
      bestScore = bestCandidateScore;
      best = {
        bpm: bestBpm,
        phaseSeconds: bestStats.phaseFrames / frameRate,
        phaseFrames: bestStats.phaseFrames,
        periodFrames: bestPeriod,
        autocorrPeak: ac[lag] ?? 0,
        beatMean: bestStats.beatMean,
        prominence: bestStats.prominence,
        beatCount: bestStats.count,
      };
    }
  }
  if (!best) return null;
  const significance = best.autocorrPeak * Math.sqrt(n);
  if (
    best.autocorrPeak < MIN_AUTOCORR ||
    significance < MIN_AUTOCORR_Z ||
    best.prominence < MIN_PROMINENCE
  ) {
    return null;
  }

  if (options.refineBpm) {
    const refined = yield* refineBpmAndPhaseGenerator(values, frameRate, start, end, meanEnv, best.bpm);
    best = {
      ...best,
      bpm: refined.bpm,
      periodFrames: refined.periodFrames,
      phaseFrames: refined.phaseFrames,
      phaseSeconds: refined.phaseFrames / frameRate,
      beatMean: refined.stats.beatMean,
      prominence: refined.stats.prominence,
      beatCount: refined.stats.count,
    };
    if (best.autocorrPeak < MIN_AUTOCORR || best.prominence < MIN_PROMINENCE) return null;
  }
  return best;
}

export function estimateTempoInRange(
  values: Float32Array,
  frameRate: number,
  startSeconds: number,
  endSeconds: number,
  hintBpm?: number,
): TempoEstimate | null {
  return driveSync(
    estimateRangeGenerator(
      values,
      frameRate,
      startSeconds * frameRate,
      endSeconds * frameRate,
      { hintBpm, refineBpm: true },
      createScratch(),
    ),
  );
}

interface WindowEstimate {
  start: number;
  end: number;
  center: number;
  bpm: number;
  prominence: number;
  autocorrPeak: number;
  valid: boolean;
}

interface RoughSegment {
  startTime: number;
  endTime: number;
  hintBpm: number | null;
}

interface SegmentState {
  startTime: number;
  endTime: number;
  bpm: number;
  phaseSeconds: number;
  autocorrPeak: number;
  prominence: number;
  beatMean: number;
  valid: boolean;
}

function planWindows(duration: number): { windowSeconds: number; hopSeconds: number } {
  if (duration <= 8) return { windowSeconds: duration, hopSeconds: duration };
  const windowSeconds = Math.min(12, Math.max(6, duration * 0.5));
  const hopSeconds = duration > 300 ? 3 : Math.min(3, Math.max(1, windowSeconds / 6));
  return { windowSeconds, hopSeconds };
}

function segmentWindows(windows: WindowEstimate[]): Array<{ windows: WindowEstimate[]; bpm: number }> {
  const items = windows.filter((window) => window.valid);
  if (!items.length) return [];
  const groups: Array<{ windows: WindowEstimate[]; bpm: number }> = [];
  let current: { windows: WindowEstimate[]; bpm: number } = { windows: [items[0]!], bpm: items[0]!.bpm };
  let pending: WindowEstimate[] = [];
  const refreshBpm = (group: { windows: WindowEstimate[]; bpm: number }) => {
    const recent = group.windows.slice(-11);
    group.bpm = median(recent.map((window) => window.bpm));
  };
  const commitPending = () => {
    const recent = pending.slice(-2);
    const bpm = median(recent.map((window) => window.bpm));
    groups.push(current);
    current = { windows: recent.slice(), bpm };
    pending = [];
  };
  for (let i = 1; i < items.length; i += 1) {
    const window = items[i]!;
    if (!differs(window.bpm, current.bpm)) {
      pending = [];
      current.windows.push(window);
      refreshBpm(current);
      continue;
    }
    pending.push(window);
    if (pending.length > 6) pending = pending.slice(-4);
    if (pending.length >= 2) {
      const last = pending[pending.length - 1]!;
      const previous = pending[pending.length - 2]!;
      if (!differs(last.bpm, previous.bpm) && differs(last.bpm, current.bpm)) {
        commitPending();
      } else if (!differs(last.bpm, current.bpm) && !differs(previous.bpm, current.bpm)) {
        current.windows.push(...pending);
        refreshBpm(current);
        pending = [];
      }
    }
  }
  if (pending.length >= 2) {
    const last = pending[pending.length - 1]!;
    const previous = pending[pending.length - 2]!;
    if (!differs(last.bpm, previous.bpm) && differs(last.bpm, current.bpm)) commitPending();
  }
  groups.push(current);
  return groups;
}

function roughSegmentsFromGroups(
  groups: Array<{ windows: WindowEstimate[]; bpm: number }>,
  duration: number,
): RoughSegment[] {
  if (!groups.length) return [];
  const boundaries: number[] = [0];
  for (let i = 1; i < groups.length; i += 1) {
    const previous = groups[i - 1]!.windows;
    const next = groups[i]!.windows;
    const previousLast = previous[previous.length - 1]!;
    const nextFirst = next[0]!;
    boundaries.push(clamp((previousLast.center + nextFirst.center) / 2, 0, duration));
  }
  boundaries.push(duration);
  const rough: RoughSegment[] = [];
  for (let i = 0; i < groups.length; i += 1) {
    const startTime = boundaries[i] ?? 0;
    const endTime = boundaries[i + 1] ?? duration;
    if (endTime - startTime < 0.25) continue;
    const hintBpm = median(groups[i]!.windows.map((window) => window.bpm));
    rough.push({ startTime, endTime, hintBpm });
  }
  return rough;
}

function mergeRoughSegments(rough: RoughSegment[], duration: number): RoughSegment[] {
  const segments = rough.slice();
  const mergeAt = (index: number, intoIndex: number) => {
    const a = segments[Math.min(index, intoIndex)];
    const b = segments[Math.max(index, intoIndex)];
    if (!a || !b) return;
    const merged: RoughSegment = {
      startTime: a.startTime,
      endTime: b.endTime,
      hintBpm: a.hintBpm !== null && b.hintBpm !== null ? (a.hintBpm + b.hintBpm) / 2 : (a.hintBpm ?? b.hintBpm),
    };
    const low = Math.min(index, intoIndex);
    segments.splice(low, 2, merged);
  };
  for (let guard = 0; guard < 20 && segments.length > 1; guard += 1) {
    let changed = false;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const a = segments[i]!;
      const b = segments[i + 1]!;
      if (a.hintBpm === null || b.hintBpm === null) {
        mergeAt(i, i + 1);
        changed = true;
        break;
      }
      if (!differs(a.hintBpm, b.hintBpm)) {
        mergeAt(i, i + 1);
        changed = true;
        break;
      }
    }
    if (changed) continue;
    let shortest = -1;
    let shortestDuration = Infinity;
    for (let i = 0; i < segments.length; i += 1) {
      const length = (segments[i]?.endTime ?? 0) - (segments[i]?.startTime ?? 0);
      if (length < shortestDuration) {
        shortestDuration = length;
        shortest = i;
      }
    }
    if (shortest >= 0 && shortestDuration < MIN_SEGMENT_SECONDS) {
      let target = shortest === 0 ? 1 : shortest - 1;
      if (shortest > 0 && shortest < segments.length - 1) {
        const current = segments[shortest]!;
        const previous = segments[shortest - 1]!;
        const next = segments[shortest + 1]!;
        const previousDiff = Math.abs((current.hintBpm ?? 0) - (previous.hintBpm ?? 0));
        const nextDiff = Math.abs((current.hintBpm ?? 0) - (next.hintBpm ?? 0));
        target = previousDiff <= nextDiff ? shortest - 1 : shortest + 1;
      }
      mergeAt(shortest, target);
      continue;
    }
    if (segments.length > MAX_SEGMENTS) {
      let bestPair = 0;
      let bestDiff = Infinity;
      for (let i = 0; i < segments.length - 1; i += 1) {
        const a = segments[i]!.hintBpm ?? 0;
        const b = segments[i + 1]!.hintBpm ?? 0;
        const diff = Math.abs(a - b);
        if (diff < bestDiff) {
          bestDiff = diff;
          bestPair = i;
        }
      }
      mergeAt(bestPair, bestPair + 1);
      continue;
    }
    break;
  }
  if (segments.length) {
    segments[0] = { ...segments[0]!, startTime: 0 };
    segments[segments.length - 1] = { ...segments[segments.length - 1]!, endTime: duration };
  }
  return segments;
}

function refineBoundary(
  values: Float32Array,
  frameRate: number,
  left: SegmentState,
  leftIndex: number,
  right: SegmentState,
  roughBoundary: number,
  regionHalf: number,
  minMargin: number,
): number {
  const regionStart = Math.max(left.startTime + minMargin, roughBoundary - regionHalf);
  const regionEnd = Math.min(right.endTime - minMargin, roughBoundary + regionHalf);
  if (regionEnd - regionStart < 1) return roughBoundary;
  const periodLeft = 60 / left.bpm;
  const periodRight = 60 / right.bpm;
  const leftOrigin = leftIndex === 0 ? left.phaseSeconds : left.startTime;
  const rightOrigin = right.phaseSeconds;
  const shortWindow = Math.min(4, Math.max(1.5, regionEnd - regionStart));
  const hop = 0.25;
  const firstCenter = regionStart + shortWindow / 2;
  const lastCenter = regionEnd - shortWindow / 2;
  const gridMean = (origin: number, period: number, windowStart: number, windowEnd: number): number => {
    let k = Math.ceil((windowStart - origin) / period);
    let sum = 0;
    let count = 0;
    for (let t = origin + k * period; t < windowEnd; t += period, k += 1) {
      sum += sampleAt(values, 0, values.length, t * frameRate);
      count += 1;
    }
    return count ? sum / count : 0;
  };
  let lastOldCenter = -Infinity;
  let transition: number | null = null;
  for (let center = firstCenter; center <= lastCenter + 1e-6; center += hop) {
    const windowStart = center - shortWindow / 2;
    const windowEnd = center + shortWindow / 2;
    const oldMean = gridMean(leftOrigin, periodLeft, windowStart, windowEnd);
    const newMean = gridMean(rightOrigin, periodRight, windowStart, windowEnd);
    if (oldMean <= 1e-6 && newMean <= 1e-6) continue;
    if (oldMean > newMean * 1.08) {
      lastOldCenter = center;
      transition = null;
    } else if (newMean > oldMean * 1.08) {
      if (lastOldCenter > -Infinity && transition === null) {
        transition = (lastOldCenter + center) / 2;
      }
    }
  }
  const estimate = transition ?? roughBoundary;
  const samplePeak = (time: number): number => {
    const frame = time * frameRate;
    let peak = sampleAt(values, 0, values.length, frame);
    for (const offset of [-1.5, -1, -0.5, 0.5, 1, 1.5]) {
      const value = sampleAt(values, 0, values.length, frame + offset);
      if (value > peak) peak = value;
    }
    return peak;
  };
  const baseK = Math.round((estimate - rightOrigin) / periodRight);
  let bestBeat = clamp(estimate, left.startTime + minMargin, right.endTime - minMargin);
  let bestScore = -Infinity;
  for (let delta = -1; delta <= 1; delta += 1) {
    const beat = rightOrigin + (baseK + delta) * periodRight;
    if (beat < left.startTime + minMargin || beat > right.endTime - minMargin) continue;
    const distance = Math.abs(beat - estimate) / periodRight;
    if (distance > 1.25) continue;
    const score = samplePeak(beat) - 0.02 * distance;
    if (score > bestScore) {
      bestScore = score;
      bestBeat = beat;
    }
  }
  return bestBeat;
}

function* refineSegmentsGenerator(
  rough: RoughSegment[],
  values: Float32Array,
  frameRate: number,
  duration: number,
  signalStart: number,
  signalEnd: number,
  scratch: TempoScratch,
  onProgress?: (fraction: number) => void,
): Generator<void, SegmentState[], void> {
  let currentRough = rough.slice();
  let states: SegmentState[] = [];
  for (let iteration = 0; iteration < 4; iteration += 1) {
    states = [];
    for (let i = 0; i < currentRough.length; i += 1) {
      const segment = currentRough[i]!;
      const startFrame = Math.max(signalStart, segment.startTime * frameRate);
      const endFrame = Math.min(signalEnd, segment.endTime * frameRate);
      let estimate: TempoEstimate | null = null;
      if (endFrame - startFrame >= frameRate * 0.8) {
        estimate = yield* estimateRangeGenerator(
          values,
          frameRate,
          startFrame,
          endFrame,
          { hintBpm: segment.hintBpm ?? undefined, refineBpm: true },
          scratch,
        );
      }
      if (estimate) {
        states.push({
          startTime: segment.startTime,
          endTime: segment.endTime,
          bpm: estimate.bpm,
          phaseSeconds: estimate.phaseSeconds,
          autocorrPeak: estimate.autocorrPeak,
          prominence: estimate.prominence,
          beatMean: estimate.beatMean,
          valid: true,
        });
      } else {
        states.push({
          startTime: segment.startTime,
          endTime: segment.endTime,
          bpm: segment.hintBpm ?? TEMPO_CENTER,
          phaseSeconds: 0,
          autocorrPeak: 0,
          prominence: 0,
          beatMean: 0,
          valid: false,
        });
      }
      onProgress?.(0.3 + (0.4 * (i + 1)) / Math.max(1, currentRough.length));
    }
    if (states.length > 1) {
      const regionHalf = Math.max(4, planWindows(duration).windowSeconds * 0.75);
      for (let pass = 0; pass < 2; pass += 1) {
        for (let i = 0; i < states.length - 1; i += 1) {
          const left = states[i]!;
          const right = states[i + 1]!;
          if (!left.valid || !right.valid) continue;
          const boundary = refineBoundary(
            values,
            frameRate,
            left,
            i,
            right,
            left.endTime,
            regionHalf,
            Math.min(2, MIN_SEGMENT_SECONDS / 2),
          );
          left.endTime = boundary;
          right.startTime = boundary;
        }
        if (pass === 0) {
          for (let i = 0; i < states.length; i += 1) {
            const state = states[i]!;
            const startFrame = Math.max(signalStart, state.startTime * frameRate);
            const endFrame = Math.min(signalEnd, state.endTime * frameRate);
            if (endFrame - startFrame < frameRate * 0.8) continue;
            const estimate = yield* estimateRangeGenerator(
              values,
              frameRate,
              startFrame,
              endFrame,
              { hintBpm: state.bpm, refineBpm: true },
              scratch,
            );
            if (estimate) {
              state.bpm = estimate.bpm;
              state.phaseSeconds = estimate.phaseSeconds;
              state.autocorrPeak = estimate.autocorrPeak;
              state.prominence = estimate.prominence;
              state.beatMean = estimate.beatMean;
              state.valid = true;
            }
          }
        }
      }
    }
    const mergedRough: RoughSegment[] = [];
    let needsMerge = false;
    for (let i = 0; i < states.length; i += 1) {
      const state = states[i]!;
      mergedRough.push({
        startTime: state.startTime,
        endTime: state.endTime,
        hintBpm: state.valid ? state.bpm : null,
      });
    }
    for (let i = 0; i < states.length; i += 1) {
      const state = states[i]!;
      if (state.endTime - state.startTime < MIN_SEGMENT_SECONDS) needsMerge = true;
      if (!state.valid) needsMerge = true;
      if (i > 0) {
        const previous = states[i - 1]!;
        if (previous.valid && state.valid && !differs(previous.bpm, state.bpm)) needsMerge = true;
      }
    }
    if (states.length > MAX_SEGMENTS) needsMerge = true;
    if (!needsMerge) break;
    const merged = mergeRoughSegments(mergedRough, duration);
    if (merged.length === currentRough.length) {
      currentRough = merged;
      break;
    }
    currentRough = merged;
  }
  return states;
}

function buildBeatTimes(
  segments: SegmentState[],
  duration: number,
): { segments: TempoSegment[]; beatTimes: number[] } {
  const output: TempoSegment[] = [];
  const beatTimes: number[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    const startTime = i === 0 ? 0 : segment.startTime;
    const endTime = i === segments.length - 1 ? duration : (segments[i + 1]?.startTime ?? duration);
    const bpm = clamp(segment.bpm, 30, 300);
    output.push({ startTime: round3(startTime), bpm: round2(bpm) });
    const period = 60 / bpm;
    let t = i === 0 ? segment.phaseSeconds : startTime;
    if (i === 0) {
      while (t < 0) t += period;
      while (t >= period) t -= period;
    }
    let guard = 0;
    while (t < endTime - 1e-6 && guard < 100000) {
      const rounded = round3(t);
      if (rounded >= 0 && rounded < duration + 1e-6) {
        if (!beatTimes.length || rounded > (beatTimes[beatTimes.length - 1] ?? -1)) {
          beatTimes.push(rounded);
        }
      }
      t += period;
      guard += 1;
    }
  }
  return { segments: output, beatTimes };
}

export interface AnalyzeOptions {
  onProgress?: (fraction: number) => void;
}

export function* analyzeEnvelopeGenerator(
  envelope: OnsetEnvelope,
  durationOverride?: number,
  options: AnalyzeOptions = {},
): Generator<void, TempoAnalysis | null, void> {
  const values = envelope.values;
  const level = envelope.level;
  const frameRate = envelope.frameRate;
  const duration = Math.max(durationOverride ?? envelope.duration, envelope.duration);
  if (!(frameRate > 0) || values.length < 8 || !(duration > 0)) return null;

  let maxLevel = 0;
  for (let i = 0; i < level.length; i += 1) {
    const value = level[i] ?? 0;
    if (value > maxLevel) maxLevel = value;
  }
  if (maxLevel < 1e-5) return null;
  const threshold = Math.max(1e-4, maxLevel * 0.005);
  let firstSignalFrame = -1;
  let lastSignalFrame = -1;
  for (let i = 0; i < level.length; i += 1) {
    if ((level[i] ?? 0) > threshold) {
      if (firstSignalFrame < 0) firstSignalFrame = i;
      lastSignalFrame = i;
    }
  }
  if (firstSignalFrame < 0) return null;
  const firstSignalAt = round3(firstSignalFrame / frameRate);
  const signalStart = firstSignalFrame;
  const signalEnd = Math.min(values.length, lastSignalFrame + 1);
  if ((signalEnd - signalStart) / frameRate < MIN_ANALYSIS_SECONDS) return null;

  const scratch = createScratch();
  const plan = planWindows(duration);
  let rough: RoughSegment[] = [];
  const windows: WindowEstimate[] = [];
  if (duration <= 8 || plan.windowSeconds >= duration * 0.95) {
    rough = [{ startTime: 0, endTime: duration, hintBpm: null }];
  } else {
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
    for (let i = 0; i < starts.length; i += 1) {
      const start = starts[i]!;
      const end = Math.min(duration, start + plan.windowSeconds);
      const startFrame = Math.max(0, Math.floor(start * frameRate));
      const endFrame = Math.min(values.length, Math.ceil(end * frameRate));
      let estimate: TempoEstimate | null = null;
      if (endFrame - startFrame >= frameRate * 1.5) {
        estimate = yield* estimateRangeGenerator(
          values,
          frameRate,
          startFrame,
          endFrame,
          { phaseStep: 0.5, topK: 4, refineBpm: false },
          scratch,
        );
      }
      const valid =
        !!estimate &&
        estimate.prominence >= MIN_PROMINENCE &&
        estimate.autocorrPeak >= MIN_AUTOCORR;
      windows.push({
        start,
        end,
        center: (start + end) / 2,
        bpm: estimate?.bpm ?? 0,
        prominence: estimate?.prominence ?? 0,
        autocorrPeak: estimate?.autocorrPeak ?? 0,
        valid,
      });
      options.onProgress?.(0.05 + (0.25 * (i + 1)) / Math.max(1, starts.length));
    }
    const groups = segmentWindows(windows);
    if (!groups.length) return null;
    rough = mergeRoughSegments(roughSegmentsFromGroups(groups, duration), duration);
  }

  const states = yield* refineSegmentsGenerator(
    rough,
    values,
    frameRate,
    duration,
    signalStart,
    signalEnd,
    scratch,
    (fraction) => options.onProgress?.(0.3 + 0.6 * fraction),
  );
  if (!states.length) return null;
  const validStates = states.filter((state) => state.valid);
  if (!validStates.length) return null;
  const meanProminence =
    validStates.reduce((sum, state) => sum + state.prominence, 0) / validStates.length;
  const meanAutocorr =
    validStates.reduce((sum, state) => sum + state.autocorrPeak, 0) / validStates.length;
  if (meanProminence < MIN_PROMINENCE || meanAutocorr < MIN_AUTOCORR) return null;

  const { segments, beatTimes } = buildBeatTimes(states, duration);
  if (beatTimes.length < MIN_BEATS) return null;

  let agreementSum = 0;
  let agreementWeight = 0;
  for (const state of validStates) {
    const length = state.endTime - state.startTime;
    const segmentWindows = windows.filter(
      (window) => window.valid && window.center >= state.startTime && window.center < state.endTime,
    );
    let agreement = 1;
    if (segmentWindows.length) {
      const tolerance = Math.max(CHANGE_ABS_BPM, CHANGE_REL * state.bpm);
      const matching = segmentWindows.filter(
        (window) => Math.abs(window.bpm - state.bpm) <= tolerance,
      ).length;
      agreement = matching / segmentWindows.length;
    }
    agreementSum += agreement * length;
    agreementWeight += length;
  }
  const agreement = agreementWeight > 0 ? agreementSum / agreementWeight : 1;
  const pulse = clamp(meanAutocorr / 0.6, 0, 1);
  const prominenceScore = clamp((meanProminence - 1) / 3, 0, 1);
  const confidence = clamp(0.4 * pulse + 0.35 * prominenceScore + 0.25 * agreement, 0, 1);
  options.onProgress?.(1);
  return { segments, beatTimes, firstSignalAt, confidence: round3(confidence) };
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

function createReporter(
  callbacks: TempoAnalysisCallbacks,
  signal: AbortSignal | undefined,
): (fraction: number, force?: boolean) => void {
  let lastEmit = -Infinity;
  let lastFraction = -1;
  return (fraction, force = false) => {
    if (signal?.aborted) return;
    const clamped = clamp(fraction, 0, 1);
    const now = nowMs();
    if (!force && (now - lastEmit < PROGRESS_INTERVAL_MS || clamped <= lastFraction)) return;
    lastEmit = now;
    lastFraction = clamped;
    try {
      callbacks.onProgress(clamped);
    } catch {
      // Callback errors must not break analysis.
    }
  };
}

function emitStage(
  callbacks: TempoAnalysisCallbacks,
  stage: "decode" | "analyze" | "track",
): void {
  try {
    callbacks.onStage?.(stage);
  } catch {
    // Callback errors must not break analysis.
  }
}

type DecodeResult =
  | { kind: "samples"; samples: Float32Array; sampleRate: number; duration: number }
  | { kind: "fallback" }
  | { kind: "failed" };

function getOfflineAudioContextCtor(): (new (
  channels: number,
  length: number,
  sampleRate: number,
) => OfflineAudioContext) | null {
  const scope = globalThis as typeof globalThis & {
    webkitOfflineAudioContext?: new (
      channels: number,
      length: number,
      sampleRate: number,
    ) => OfflineAudioContext;
  };
  const ctor = scope.OfflineAudioContext ?? scope.webkitOfflineAudioContext;
  if (typeof ctor !== "function") return null;
  if (typeof ctor.prototype?.decodeAudioData !== "function") return null;
  return ctor;
}

function decodeWithAbort(
  context: OfflineAudioContext,
  data: ArrayBuffer,
  signal: AbortSignal | undefined,
): Promise<AudioBuffer | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: AudioBuffer | null) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => finish(null);
    if (signal?.aborted) {
      finish(null);
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const maybePromise = context.decodeAudioData(
        data,
        (buffer) => finish(buffer),
        () => finish(null),
      ) as Promise<AudioBuffer> | undefined;
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(
          (buffer) => finish(buffer),
          () => finish(null),
        );
      }
    } catch {
      finish(null);
    }
  });
}

async function bufferToMonoSamples(
  buffer: AudioBuffer,
  targetRate: number,
  signal: AbortSignal | undefined,
  onProgress: (fraction: number) => void,
): Promise<{ samples: Float32Array; sampleRate: number } | null> {
  const channels = buffer.numberOfChannels;
  const sourceRate = buffer.sampleRate;
  const sourceLength = buffer.length;
  if (channels <= 0 || sourceLength <= 0 || !(sourceRate > 0)) return null;
  if (channels === 1 && sourceRate <= targetRate * 1.02) {
    onProgress(1);
    return { samples: buffer.getChannelData(0), sampleRate: sourceRate };
  }
  const channelData: Float32Array[] = [];
  for (let channel = 0; channel < channels; channel += 1) {
    channelData.push(buffer.getChannelData(channel));
  }
  const ratio = sourceRate / targetRate;
  const outputLength = Math.max(1, Math.ceil(sourceLength / ratio));
  const output = new Float32Array(outputLength);
  const integerRatio = Math.abs(ratio - Math.round(ratio)) < 1e-6 && Math.round(ratio) >= 1;
  const step = Math.round(ratio);
  let lastYield = nowMs();
  for (let i = 0; i < outputLength; i += 1) {
    if ((i & 4095) === 0) {
      if (signal?.aborted) return null;
      const now = nowMs();
      if (now - lastYield >= MAIN_THREAD_BUDGET_MS) {
        await yieldToMain();
        lastYield = nowMs();
        if (signal?.aborted) return null;
      }
      onProgress(i / outputLength);
    }
    if (integerRatio) {
      const start = i * step;
      let sum = 0;
      let count = 0;
      for (let c = 0; c < channels; c += 1) {
        const data = channelData[c]!;
        for (let j = 0; j < step; j += 1) {
          const index = start + j;
          if (index < sourceLength) {
            sum += data[index] ?? 0;
            count += 1;
          }
        }
      }
      output[i] = count ? sum / count : 0;
    } else {
      const startF = i * ratio;
      const endF = Math.min(sourceLength, startF + ratio);
      const first = Math.floor(startF);
      const last = Math.min(sourceLength, Math.ceil(endF));
      let sum = 0;
      let weightSum = 0;
      for (let c = 0; c < channels; c += 1) {
        const data = channelData[c]!;
        for (let index = first; index < last; index += 1) {
          const overlap = Math.min(index + 1, endF) - Math.max(index, startF);
          if (overlap > 0) {
            sum += (data[index] ?? 0) * overlap;
            weightSum += overlap;
          }
        }
      }
      output[i] = weightSum > 0 ? sum / weightSum : 0;
    }
  }
  onProgress(1);
  return { samples: output, sampleRate: Math.min(sourceRate, targetRate) };
}

async function loadAudioSamples(
  source: TempoSource,
  report: (fraction: number, force?: boolean) => void,
  signal: AbortSignal | undefined,
): Promise<DecodeResult> {
  const OfflineCtor = getOfflineAudioContextCtor();
  if (!OfflineCtor) return { kind: "fallback" };
  if (!source.url) return { kind: "failed" };
  let response: Response;
  try {
    response = await fetch(source.url, { signal });
  } catch {
    return signal?.aborted ? { kind: "failed" } : { kind: "failed" };
  }
  if (!response.ok) return { kind: "failed" };
  let data: ArrayBuffer;
  try {
    data = await response.arrayBuffer();
  } catch {
    return { kind: "failed" };
  }
  if (signal?.aborted) return { kind: "failed" };
  report(0.08);

  let context: OfflineAudioContext | null = null;
  for (const rate of [TARGET_SAMPLE_RATE, 22050, 44100]) {
    try {
      context = new OfflineCtor(1, 1, rate);
      break;
    } catch {
      context = null;
    }
  }
  if (!context) return { kind: "fallback" };
  const decoded = await decodeWithAbort(context, data, signal);
  data = new ArrayBuffer(0);
  if (signal?.aborted || !decoded) return { kind: "failed" };
  if (decoded.length <= 0 || decoded.duration <= 0) return { kind: "failed" };
  report(0.2);
  const mono = await bufferToMonoSamples(decoded, TARGET_SAMPLE_RATE, signal, (fraction) => {
    report(0.2 + 0.1 * fraction);
  });
  if (!mono || signal?.aborted) return { kind: "failed" };
  const decodedDuration = mono.samples.length / mono.sampleRate;
  const duration = Math.max(decodedDuration, source.duration > 0 ? source.duration : 0);
  return { kind: "samples", samples: mono.samples, sampleRate: mono.sampleRate, duration };
}

/**
 * Full-song tempo analysis. Decodes the whole track at a reduced mono sample rate,
 * computes a spectral-flux onset envelope, estimates tempo and phase per region,
 * detects tempo changes, and returns a beat grid for the whole song.
 * Resolves null when no clear pulse is found, when decoding fails, or when aborted.
 */
export async function analyzeTempo(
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
    let samples: Float32Array | null = decoded.samples;
    emitStage(callbacks, "analyze");
    report(0.3);
    const envelope = await driveAsync(
      onsetEnvelopeGenerator(samples, decoded.sampleRate, decoded.duration, {
        onProgress: (fraction) => report(0.3 + 0.4 * fraction),
      }),
      signal,
    );
    samples = null;
    if (!envelope || signal?.aborted) return null;
    emitStage(callbacks, "track");
    report(0.72);
    const analysis = await driveAsync(
      analyzeEnvelopeGenerator(envelope, decoded.duration, {
        onProgress: (fraction) => report(0.72 + 0.28 * fraction),
      }),
      signal,
    );
    if (signal?.aborted) return null;
    report(1, true);
    return analysis;
  } catch {
    return signal?.aborted ? null : null;
  }
}

/**
 * Streaming fallback used only when OfflineAudioContext/decodeAudioData is unavailable.
 * Plays the source through a hidden video element and an AnalyserNode in real time,
 * samples spectral flux, then runs the same envelope analysis. Slower than decoding.
 */
export async function analyzeTempoStreaming(
  source: TempoSource,
  callbacks: TempoAnalysisCallbacks,
  signal?: AbortSignal,
): Promise<TempoAnalysis | null> {
  if (typeof window === "undefined" || typeof document === "undefined") return null;
  const AudioCtor =
    (window as typeof window & { webkitAudioContext?: typeof AudioContext }).AudioContext ??
    (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (typeof AudioCtor !== "function") return null;
  const report = createReporter(callbacks, signal);
  if (signal?.aborted) return null;
  let context: AudioContext | null = null;
  let video: HTMLVideoElement | null = null;
  let sourceNode: MediaElementAudioSourceNode | null = null;
  let analyser: AnalyserNode | null = null;
  let silentGain: GainNode | null = null;
  let timer = 0;
  try {
    report(0, true);
    context = new AudioCtor();
    analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0.1;
    const binCount = analyser.frequencyBinCount;
    const frequencies = new Uint8Array(new ArrayBuffer(binCount));
    const previous = new Uint8Array(new ArrayBuffer(binCount));
    const upperBin = Math.min(430, Math.floor(binCount * 0.42));
    silentGain = context.createGain();
    silentGain.gain.value = 0;
    analyser.connect(silentGain);
    silentGain.connect(context.destination);
    video = document.createElement("video");
    video.preload = "auto";
    video.playsInline = true;
    video.controls = false;
    video.disableRemotePlayback = true;
    video.disablePictureInPicture = true;
    video.setAttribute("aria-hidden", "true");
    Object.assign(video.style, {
      position: "fixed",
      left: "-2px",
      top: "-2px",
      width: "1px",
      height: "1px",
      opacity: "0",
      pointerEvents: "none",
    });
    document.body.append(video);
    video.src = source.url;
    sourceNode = context.createMediaElementSource(video);
    sourceNode.connect(analyser);
    await context.resume();
    await video.play();
    if (signal?.aborted) return null;
    emitStage(callbacks, "analyze");
    const duration = source.duration > 0 ? source.duration : video.duration;
    if (!(duration > 0) || !Number.isFinite(duration)) return null;
    const sampleIntervalMs = 20;
    const times: number[] = [];
    const fluxes: number[] = [];
    const levels: number[] = [];
    let finished = false;
    let failure = false;
    const sampleOnce = () => {
      if (!video || !analyser || finished) return;
      if (signal?.aborted) {
        finished = true;
        return;
      }
      const time = video.currentTime;
      analyser.getByteFrequencyData(frequencies);
      let flux = 0;
      let energy = 0;
      for (let bin = 2; bin < upperBin; bin += 1) {
        const value = frequencies[bin] ?? 0;
        flux += Math.max(0, value - (previous[bin] ?? 0));
        energy += value;
        previous[bin] = value;
      }
      times.push(time);
      fluxes.push(flux / Math.max(1, upperBin - 2));
      levels.push(energy / Math.max(1, (upperBin - 2) * 255));
      report(0.05 + 0.75 * clamp(time / duration, 0, 1));
      if (video.ended || time >= duration - 0.03) finished = true;
    };
    await new Promise<void>((resolve) => {
      const onAbort = () => {
        finished = true;
        resolve();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const onError = () => {
        failure = true;
        finished = true;
        resolve();
      };
      video?.addEventListener("error", onError, { once: true });
      video?.addEventListener("ended", () => {
        finished = true;
      });
      timer = window.setInterval(() => {
        sampleOnce();
        if (finished) {
          window.clearInterval(timer);
          timer = 0;
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }
      }, sampleIntervalMs);
    });
    if (timer) {
      window.clearInterval(timer);
      timer = 0;
    }
    if (signal?.aborted || failure || times.length < 8) return null;
    const frameRate = 50;
    const totalFrames = Math.max(1, Math.ceil(duration * frameRate) + 1);
    const rawFlux = new Float32Array(totalFrames);
    const level = new Float32Array(totalFrames);
    let pointer = 0;
    for (let frame = 0; frame < totalFrames; frame += 1) {
      const t = frame / frameRate;
      while (pointer + 1 < times.length && (times[pointer + 1] ?? 0) <= t) pointer += 1;
      const t0 = times[pointer] ?? 0;
      const t1 = times[pointer + 1] ?? t0;
      const f0 = fluxes[pointer] ?? 0;
      const f1 = fluxes[pointer + 1] ?? f0;
      const l0 = levels[pointer] ?? 0;
      const l1 = levels[pointer + 1] ?? l0;
      const alpha = t1 > t0 ? clamp((t - t0) / (t1 - t0), 0, 1) : 0;
      rawFlux[frame] = f0 + (f1 - f0) * alpha;
      level[frame] = l0 + (l1 - l0) * alpha;
    }
    const values = new Float32Array(totalFrames);
    const halfWindow = Math.max(1, Math.round(frameRate * 0.25));
    const prefix = new Float64Array(totalFrames + 1);
    for (let i = 0; i < totalFrames; i += 1) {
      prefix[i + 1] = (prefix[i] ?? 0) + (rawFlux[i] ?? 0);
    }
    for (let frame = 0; frame < totalFrames; frame += 1) {
      const lo = Math.max(0, frame - halfWindow);
      const hi = Math.min(totalFrames, frame + halfWindow + 1);
      const mean = ((prefix[hi] ?? 0) - (prefix[lo] ?? 0)) / (hi - lo);
      const value = (rawFlux[frame] ?? 0) - mean;
      values[frame] = value > 0 ? value : 0;
    }
    emitStage(callbacks, "track");
    report(0.8);
    const analysis = await driveAsync(
      analyzeEnvelopeGenerator({ values, level, frameRate, duration }, duration, {
        onProgress: (fraction) => report(0.8 + 0.2 * fraction),
      }),
      signal,
    );
    if (signal?.aborted) return null;
    report(1, true);
    return analysis;
  } catch {
    return null;
  } finally {
    if (timer) window.clearInterval(timer);
    try {
      video?.pause();
      if (video) {
        video.removeAttribute("src");
        video.load();
        video.remove();
      }
    } catch {
      // Ignore cleanup errors.
    }
    try {
      sourceNode?.disconnect();
      analyser?.disconnect();
      silentGain?.disconnect();
    } catch {
      // Ignore cleanup errors.
    }
    if (context) void context.close().catch(() => undefined);
  }
}
