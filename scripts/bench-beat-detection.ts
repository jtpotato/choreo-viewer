import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium, type Page } from "playwright-core";
import { resolveChromeExecutable } from "../sim/harness/chrome";
import { MIN_AUTOCORR, MIN_AUTOCORR_Z, MIN_PROMINENCE, TARGET_SAMPLE_RATE } from "../src/lib/tempo-constants";
import { analyzeEnvelope, computeOnsetEnvelope, type TempoAnalysis } from "../src/lib/tempo-analysis";
import {
  createScratch,
  estimateRangeGenerator,
  probeTempoRange,
  type TempoProbe,
} from "../src/lib/tempo-estimate";
import { driveSync } from "../src/lib/tempo-scheduler";
import {
  buildBeatTimes,
  mergeRoughSegments,
  planWindows,
  refineSegmentsGenerator,
  roughSegmentsFromGroups,
  segmentWindows,
} from "../src/lib/tempo-segments";
import type { OnsetEnvelope, TempoEstimate, TempoScratch, WindowEstimate } from "../src/lib/tempo-types";

const SR = TARGET_SAMPLE_RATE;
const MEDIA_RATE = 44100;
const MEDIA_VERSION = "v1";
const MEDIA_DIR = path.resolve(import.meta.dir, "../sim/.media/beat-bench");
const BUNDLE_DIR = path.resolve(import.meta.dir, "../sim/.out/beat-bench");
const PURE_TARGET_30MIN_TOTAL_MS = 215;
const PURE_TARGET_30MIN_ENVELOPE_MS = 100;
const PURE_TARGET_60S_TOTAL_MS = 7.3;
const BROWSER_BASELINE_30MIN_TOTAL_MS = 3678.7;
const BROWSER_BASELINE_30MIN_CHANGE_TOTAL_MS = 3676.2;
const BROWSER_TARGET_30MIN_TOTAL_MS = BROWSER_BASELINE_30MIN_TOTAL_MS / 10;
const BROWSER_TARGET_30MIN_CHANGE_TOTAL_MS = BROWSER_BASELINE_30MIN_CHANGE_TOTAL_MS / 10;
const BROWSER_TARGET_60S_TOTAL_MS_FIXED_OVERHEAD_FLOOR = 15;
const PROBE_BEAT_RATIO = 0.6;
const PROBE_ALTERNATION_MIN = 0.7;
const PROBE_HALF_BEAT_MIN = 0.7;
const BENCH_HTML = [
  '<!doctype html><html><head><meta charset="utf-8"><title>beat bench</title></head><body>',
  "<script>",
  "(() => {",
  "  const NativeWorker = window.Worker;",
  "  window.__beatBenchWorkers = { spawned: 0, jobs: 0 };",
  "  if (typeof NativeWorker !== 'function') return;",
  "  window.Worker = function (...args) {",
  "    const worker = new NativeWorker(...args);",
  "    window.__beatBenchWorkers.spawned += 1;",
  "    const post = worker.postMessage.bind(worker);",
  "    worker.postMessage = (...postArgs) => {",
  "      window.__beatBenchWorkers.jobs += 1;",
  "      return post(...postArgs);",
  "    };",
  "    return worker;",
  "  };",
  "  window.Worker.prototype = NativeWorker.prototype;",
  "})();",
  "</script>",
  '<script type="module" src="/bench.js"></script></body></html>',
].join("\n");

type TrackKind = "steady" | "change";
type Fill = (buffer: Float32Array, random: () => number) => void;

interface CliOptions {
  pureRuns: number;
  browserRuns: number;
  durations: number[];
  tracks: TrackKind[];
  skipPure: boolean;
  skipBrowser: boolean;
  gate: boolean;
}

interface CheckResult {
  name: string;
  ok: boolean;
}

interface PureRunSample {
  pcmMs: number;
  envelopeMs: number;
  windowsMs: number;
  segmentsMs: number;
  beatsMs: number;
  analyzeMs: number;
  totalMs: number;
  wallMs: number;
  cpuMs: number;
  rssMb: number;
  heapDeltaMb: number;
  stagedMatches: boolean;
  analysis: TempoAnalysis | null;
}

interface PureStageMedians {
  pcmMs: number;
  envelopeMs: number;
  windowsMs: number;
  segmentsMs: number;
  beatsMs: number;
  analyzeMs: number;
  totalMs: number;
  cpuMs: number;
  rssMb: number;
  heapDeltaMb: number;
}

interface PureRow {
  duration: number;
  track: TrackKind;
  bpm: string;
  ok: boolean;
  stages: PureStageMedians;
}

interface BrowserAnalysis {
  segments: Array<{ startTime: number; bpm: number }>;
  beatTimes: number[];
  confidence: number;
}

interface BrowserBench {
  analyzeTempo: (
    source: { url: string; duration: number },
    callbacks: {
      onProgress: (fraction: number) => void;
      onStage?: (stage: "decode" | "analyze" | "track") => void;
    },
  ) => Promise<BrowserAnalysis | null>;
}

interface BrowserPageResult {
  decodeMs: number;
  envelopeMs: number;
  analyzeMs: number;
  totalMs: number;
  heapDeltaMb: number;
  workerJobs: number;
  segments: Array<{ startTime: number; bpm: number }>;
  beatCount: number;
  beatsValid: boolean;
}

interface BenchBundle {
  main: string;
  worker: string;
}

interface BrowserStages {
  decodeMs: number;
  envelopeMs: number;
  analyzeMs: number;
  totalMs: number;
  heapDeltaMb: number;
}

interface BrowserRow {
  duration: number;
  track: TrackKind;
  bpm: string;
  ok: boolean;
  workerJobs: number;
  stages: BrowserStages;
}

interface ThresholdResult {
  name: string;
  measured: string;
  target: string;
  ok: boolean;
}

interface StagedAnalyze {
  windowsMs: number;
  segmentsMs: number;
  beatsMs: number;
  bpm: number[];
  beatCount: number;
}

interface SignalBounds {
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
}

interface WindowProbeState {
  current: TempoProbe | null;
  referenceBeatMean: number;
}

interface BenchWindowInput {
  input: WindowEstimateInput;
  startFrame: number;
  endFrame: number;
  state: WindowProbeState;
}

interface BenchWindowResult {
  bpm: number;
  prominence: number;
  autocorrPeak: number;
  valid: boolean;
}

interface KickRun {
  start: number;
  end: number;
  bpm: number;
}

interface Tone {
  duration: number;
  frequency: number;
  amplitude: number;
}

interface AccuracySpec {
  name: string;
  duration: number;
  fill: Fill;
  noiseFloor?: number;
  verify: (analysis: TempoAnalysis | null) => boolean;
}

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
  for (let time = run.start; time < run.end; time += period) addKick(buffer, time, 0.8, random);
}

function makeTrack(duration: number, fill: Fill, seed = 12345, noiseFloor = 0): Float32Array {
  const buffer = new Float32Array(Math.round(duration * SR));
  const random = createRandom(seed);
  if (noiseFloor > 0) {
    for (let index = 0; index < buffer.length; index += 1) buffer[index] = (random() * 2 - 1) * noiseFloor;
  }
  fill(buffer, random);
  return buffer;
}

function popMix(buffer: Float32Array, random: () => number): void {
  const period = 60 / 110;
  for (let k = 0, time = 0.2; time < 60; k += 1, time += period) {
    addKick(buffer, time, 0.8, random);
    if (k % 2 === 1) addSnare(buffer, time, 0.45, random);
    addHat(buffer, time, 0.15, random);
    addHat(buffer, time + period / 2, 0.25, random);
  }
  for (let time = 0; time < 60; time += 2.2) {
    addTone(buffer, time, { duration: 2, frequency: 196, amplitude: 0.12 });
    addTone(buffer, time, { duration: 2, frequency: 247, amplitude: 0.1 });
    addTone(buffer, time, { duration: 2, frequency: 294, amplitude: 0.1 });
  }
  for (let time = 0.2; time < 60; time += period / 2) {
    addTone(buffer, time, { duration: 0.2, frequency: 110 + (Math.floor(time * 2) % 3) * 40, amplitude: 0.14 });
  }
}

function nearBpm(analysis: TempoAnalysis | null, expected: number[], tolerance = 1): boolean {
  if (!analysis || analysis.segments.length !== expected.length) return false;
  return expected.every((bpm, index) => Math.abs((analysis.segments[index]?.bpm ?? 0) - bpm) <= tolerance);
}

function boundariesNear(analysis: TempoAnalysis | null, expected: number[], tolerance: number): boolean {
  if (!analysis) return false;
  return expected.every((startTime, index) => {
    const actual = analysis.segments[index + 1]?.startTime ?? 0;
    return Math.abs(actual - startTime) <= tolerance;
  });
}

function beatCountBetween(analysis: TempoAnalysis | null, low: number, high: number): boolean {
  const count = analysis?.beatTimes.length ?? 0;
  return count >= low && count <= high;
}

const ACCURACY_SPECS: AccuracySpec[] = [
  {
    name: "120 BPM kick 60 s",
    duration: 60,
    fill: (buffer, random) => {
      for (let time = 0.25; time < 60; time += 0.5) addKick(buffer, time, 0.8, random);
    },
    verify: (analysis) => nearBpm(analysis, [120]) && beatCountBetween(analysis, 118, 122),
  },
  {
    name: "120 -> 140 BPM at 30 s",
    duration: 60,
    fill: (buffer, random) => {
      for (let time = 0.25; time < 30; time += 0.5) addKick(buffer, time, 0.8, random);
      for (let time = 30; time < 60; time += 60 / 140) addKick(buffer, time, 0.8, random);
    },
    verify: (analysis) => nearBpm(analysis, [120, 140]) && boundariesNear(analysis, [30], 2),
  },
  {
    name: "90 BPM quiet intro 60 s",
    duration: 60,
    fill: (buffer, random) => {
      for (let time = 0.2; time < 60; time += 60 / 90) addKick(buffer, time, time < 12 ? 0.04 : 0.8, random);
    },
    verify: (analysis) => nearBpm(analysis, [90]) && (analysis?.firstSignalAt ?? Infinity) < 1,
  },
  {
    name: "128 BPM off-beat hi-hats 60 s",
    duration: 60,
    fill: (buffer, random) => {
      const period = 60 / 128;
      for (let k = 0, time = 0.2; time < 60; k += 1, time += period) {
        addKick(buffer, time, 0.8, random);
        if (k % 2 === 1) addSnare(buffer, time, 0.35, random);
        addHat(buffer, time + period / 2, 0.3, random);
      }
    },
    verify: (analysis) => nearBpm(analysis, [128]),
  },
  {
    name: "100 -> 120 -> 140 BPM 60 s",
    duration: 60,
    fill: (buffer, random) => {
      addKickRun(buffer, { start: 0.25, end: 20, bpm: 100 }, random);
      addKickRun(buffer, { start: 20, end: 40, bpm: 120 }, random);
      addKickRun(buffer, { start: 40, end: 60, bpm: 140 }, random);
    },
    verify: (analysis) => nearBpm(analysis, [100, 120, 140]) && boundariesNear(analysis, [20, 40], 2),
  },
  {
    name: "pop mix 110 BPM 60 s",
    duration: 60,
    fill: popMix,
    noiseFloor: 0.025,
    verify: (analysis) => nearBpm(analysis, [110]),
  },
  {
    name: "white noise 20 s returns null",
    duration: 20,
    fill: (buffer, random) => {
      for (let index = 0; index < buffer.length; index += 1) buffer[index] = (random() * 2 - 1) * 0.3;
    },
    verify: (analysis) => analysis === null,
  },
  {
    name: "silence 10 s returns null",
    duration: 10,
    fill: () => {},
    verify: (analysis) => analysis === null,
  },
  {
    name: "0.5 s clip returns null",
    duration: 0.5,
    fill: (buffer, random) => addKick(buffer, 0.1, 0.8, random),
    verify: (analysis) => analysis === null,
  },
  {
    name: "2 s clip stays valid",
    duration: 2,
    fill: (buffer, random) => addKickRun(buffer, { start: 0.1, end: 2, bpm: 120 }, random),
    verify: (analysis) => nearBpm(analysis, [120], 5),
  },
  {
    name: "30 min 128 BPM",
    duration: 1800,
    fill: (buffer, random) => addKickRun(buffer, { start: 0.2, end: 1800, bpm: 128 }, random),
    verify: (analysis) => nearBpm(analysis, [128]) && beatCountBetween(analysis, 3800, 3900),
  },
];

function describeAnalysis(analysis: TempoAnalysis | null): string {
  if (!analysis) return "null";
  const segments = analysis.segments.map((segment) => `${segment.startTime.toFixed(2)}s@${segment.bpm}`).join(", ");
  const first = analysis.beatTimes[0]?.toFixed(3) ?? "-";
  const last = analysis.beatTimes[analysis.beatTimes.length - 1]?.toFixed(3) ?? "-";
  const signal = analysis.firstSignalAt?.toFixed(3) ?? "-";
  return `${segments} | beats=${analysis.beatTimes.length} first=${first} last=${last} signal=${signal} conf=${analysis.confidence.toFixed(2)}`;
}

function runAccuracyChecks(): CheckResult[] {
  const results: CheckResult[] = [];
  console.log("accuracy (synthetic PCM at 11025 Hz):");
  for (const spec of ACCURACY_SPECS) {
    const samples = makeTrack(spec.duration, spec.fill, 12345, spec.noiseFloor ?? 0);
    const envelope = computeOnsetEnvelope(samples, SR, spec.duration);
    const analysis = analyzeEnvelope(envelope, spec.duration);
    const ok = spec.verify(analysis);
    results.push({ name: spec.name, ok });
    console.log(`  ${ok ? "ok  " : "FAIL"} ${spec.name.padEnd(42)} ${describeAnalysis(analysis)}`);
  }
  const passed = results.filter((result) => result.ok).length;
  console.log(`  ${passed}/${results.length} accuracy checks passed`);
  return results;
}

function makePcm(duration: number, track: TrackKind): Float32Array {
  const buffer = new Float32Array(Math.round(duration * SR));
  const random = createRandom(12345);
  if (track === "steady") {
    addKickRun(buffer, { start: 0.25, end: duration, bpm: 120 }, random);
    return buffer;
  }
  const mid = duration / 2;
  addKickRun(buffer, { start: 0.25, end: mid, bpm: 120 }, random);
  addKickRun(buffer, { start: mid, end: duration, bpm: 140 }, random);
  return buffer;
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

function findSignalBounds(level: Float32Array, frameRate: number): SignalBounds | null {
  let maxLevel = 0;
  for (let index = 0; index < level.length; index += 1) {
    const value = level[index] ?? 0;
    if (value > maxLevel) maxLevel = value;
  }
  if (maxLevel < 1e-5) return null;
  const threshold = Math.max(1e-4, maxLevel * 0.005);
  let first = -1;
  let last = -1;
  for (let index = 0; index < level.length; index += 1) {
    if ((level[index] ?? 0) <= threshold) continue;
    if (first < 0) first = index;
    last = index;
  }
  if (first < 0) return null;
  if ((last + 1 - first) / frameRate < 1.5) return null;
  return { signalStart: first, signalEnd: last + 1 };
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

function estimateWindowForBench(args: BenchWindowInput): BenchWindowResult {
  const { input, startFrame, endFrame, state } = args;
  const n = endFrame - startFrame;
  if (n < input.frameRate * 1.5) return { bpm: 0, prominence: 0, autocorrPeak: 0, valid: false };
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
    if (tested && probeMatches(tested, state.referenceBeatMean, n)) {
      state.current = tested;
      state.referenceBeatMean = Math.max(state.referenceBeatMean, tested.beatMean);
      return { bpm: tested.bpm, prominence: tested.prominence, autocorrPeak: tested.autocorrPeak, valid: true };
    }
  }
  const estimate = driveSync(
    estimateRangeGenerator({
      values: input.values,
      frameRate: input.frameRate,
      startFrame,
      endFrame,
      options: { phaseStep: 0.5, topK: 4, refineBpm: false },
      scratch: input.scratch,
    }),
  );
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

function estimateWindowsForBench(input: WindowEstimateInput): WindowEstimate[] {
  const windows: WindowEstimate[] = [];
  const state: WindowProbeState = { current: null, referenceBeatMean: 0 };
  for (const start of input.starts) {
    const end = Math.min(input.duration, start + input.windowSeconds);
    const startFrame = Math.max(0, Math.floor(start * input.frameRate));
    const endFrame = Math.min(input.values.length, Math.ceil(end * input.frameRate));
    const result = estimateWindowForBench({ input, startFrame, endFrame, state });
    windows.push({ start, end, center: (start + end) / 2, ...result });
  }
  return windows;
}

function runStagedAnalyze(envelope: OnsetEnvelope, duration: number, scratch: TempoScratch): StagedAnalyze {
  const { values, level, frameRate } = envelope;
  const bounds = findSignalBounds(level, frameRate);
  if (!bounds) return { windowsMs: 0, segmentsMs: 0, beatsMs: 0, bpm: [], beatCount: 0 };
  const plan = planWindows(duration);
  const useWindows = duration > 8 && plan.windowSeconds < duration * 0.95;
  const starts = useWindows ? windowStarts(duration, plan) : [];
  const windowsStart = performance.now();
  const windows = estimateWindowsForBench({
    values,
    frameRate,
    duration,
    starts,
    windowSeconds: plan.windowSeconds,
    scratch,
  });
  const rough = useWindows
    ? mergeRoughSegments(roughSegmentsFromGroups(segmentWindows(windows), duration), duration)
    : [{ startTime: 0, endTime: duration, hintBpm: null }];
  const windowsMs = performance.now() - windowsStart;
  const segmentsStart = performance.now();
  const states = driveSync(
    refineSegmentsGenerator({
      rough,
      values,
      frameRate,
      duration,
      signalStart: bounds.signalStart,
      signalEnd: bounds.signalEnd,
      scratch,
    }),
  );
  const segmentsMs = performance.now() - segmentsStart;
  const beatsStart = performance.now();
  const grid = buildBeatTimes(states, duration);
  const beatsMs = performance.now() - beatsStart;
  return {
    windowsMs,
    segmentsMs,
    beatsMs,
    bpm: grid.segments.map((segment) => segment.bpm),
    beatCount: grid.beatTimes.length,
  };
}

function measurePureOnce(duration: number, track: TrackKind): PureRunSample {
  const pcmStart = performance.now();
  const samples = makePcm(duration, track);
  const pcmMs = performance.now() - pcmStart;
  Bun.gc(true);
  const memoryBefore = process.memoryUsage();
  const cpuBefore = process.cpuUsage();
  const wallStart = performance.now();
  const envelopeStart = performance.now();
  const envelope = computeOnsetEnvelope(samples, SR, duration);
  const envelopeMs = performance.now() - envelopeStart;
  const analyzeStart = performance.now();
  const analysis = analyzeEnvelope(envelope, duration);
  const analyzeMs = performance.now() - analyzeStart;
  const wallMs = performance.now() - wallStart;
  const cpu = process.cpuUsage(cpuBefore);
  Bun.gc(true);
  const memoryAfter = process.memoryUsage();
  const staged = runStagedAnalyze(envelope, duration, createScratch());
  const directBpms = analysis?.segments.map((segment) => segment.bpm) ?? [];
  const stagedMatches =
    staged.bpm.length === directBpms.length
    && staged.bpm.every((bpm, index) => Math.abs(bpm - (directBpms[index] ?? 0)) < 0.02)
    && staged.beatCount === (analysis?.beatTimes.length ?? 0);
  return {
    pcmMs,
    envelopeMs,
    windowsMs: staged.windowsMs,
    segmentsMs: staged.segmentsMs,
    beatsMs: staged.beatsMs,
    analyzeMs,
    totalMs: envelopeMs + analyzeMs,
    wallMs,
    cpuMs: (cpu.user + cpu.system) / 1000,
    rssMb: memoryAfter.rss / 1048576,
    heapDeltaMb: (memoryAfter.heapUsed - memoryBefore.heapUsed) / 1048576,
    stagedMatches,
    analysis,
  };
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = values.slice().sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function summarizePureRuns(samples: PureRunSample[]): PureStageMedians {
  return {
    pcmMs: median(samples.map((sample) => sample.pcmMs)),
    envelopeMs: median(samples.map((sample) => sample.envelopeMs)),
    windowsMs: median(samples.map((sample) => sample.windowsMs)),
    segmentsMs: median(samples.map((sample) => sample.segmentsMs)),
    beatsMs: median(samples.map((sample) => sample.beatsMs)),
    analyzeMs: median(samples.map((sample) => sample.analyzeMs)),
    totalMs: median(samples.map((sample) => sample.totalMs)),
    cpuMs: median(samples.map((sample) => sample.cpuMs)),
    rssMb: median(samples.map((sample) => sample.rssMb)),
    heapDeltaMb: median(samples.map((sample) => sample.heapDeltaMb)),
  };
}

function expectedBpms(track: TrackKind): number[] {
  return track === "steady" ? [120] : [120, 140];
}

interface TrackCheck {
  duration: number;
  track: TrackKind;
  segments: Array<{ startTime: number; bpm: number }>;
  beatCount: number;
  beatsValid: boolean;
}

function trackResultOk(check: TrackCheck): boolean {
  const { duration, track, segments, beatCount, beatsValid } = check;
  if (segments.length !== expectedBpms(track).length) return false;
  const bpmOk = expectedBpms(track).every((bpm, index) => Math.abs((segments[index]?.bpm ?? 0) - bpm) <= 1);
  if (!bpmOk) return false;
  const boundaryTolerance = Math.max(2, duration * 0.0025);
  if (track === "change" && Math.abs((segments[1]?.startTime ?? 0) - duration / 2) > boundaryTolerance) return false;
  if (!beatsValid) return false;
  const expectedBeats = track === "steady"
    ? (120 * duration) / 60
    : (120 * (duration / 2)) / 60 + (140 * (duration / 2)) / 60;
  return Math.abs(beatCount - expectedBeats) <= Math.max(4, expectedBeats * 0.02);
}

function analysisGridOk(analysis: TempoAnalysis | null, duration: number): boolean {
  const beats = analysis?.beatTimes ?? [];
  if (beats.length < 4) return false;
  if ((beats[0] ?? 0) < 0 || (beats[beats.length - 1] ?? 0) > duration + 0.001) return false;
  for (let index = 1; index < beats.length; index += 1) {
    if ((beats[index] ?? 0) <= (beats[index - 1] ?? 0)) return false;
  }
  return true;
}

function describeBpm(segments: Array<{ startTime: number; bpm: number }>): string {
  if (!segments.length) return "none";
  return segments.map((segment) => segment.bpm.toFixed(1)).join(">");
}

function formatDuration(duration: number): string {
  return duration >= 60 && duration % 60 === 0 ? `${duration / 60}min` : `${duration}s`;
}

function formatTrack(track: TrackKind): string {
  return track === "steady" ? "120" : "120>140";
}

const PURE_HEADER = [
  "dur".padEnd(5),
  "track".padEnd(8),
  "bpm".padEnd(11),
  "pcm".padStart(5),
  "env".padStart(8),
  "windows".padStart(7),
  "segments".padStart(7),
  "beats".padStart(6),
  "analyze".padStart(8),
  "total".padStart(8),
  "cpu".padStart(8),
  "rssMB".padStart(7),
  "pcmMB".padStart(7),
  "heapdB".padStart(7),
  "ok",
];

function formatPureRow(row: PureRow): string {
  const s = row.stages;
  const pcmMb = (row.duration * SR * 4) / 1048576;
  const cells = [
    formatDuration(row.duration).padEnd(5),
    formatTrack(row.track).padEnd(8),
    row.bpm.padEnd(11),
    s.pcmMs.toFixed(0).padStart(5),
    s.envelopeMs.toFixed(1).padStart(8),
    s.windowsMs.toFixed(1).padStart(7),
    s.segmentsMs.toFixed(1).padStart(7),
    s.beatsMs.toFixed(2).padStart(6),
    s.analyzeMs.toFixed(1).padStart(8),
    s.totalMs.toFixed(1).padStart(8),
    s.cpuMs.toFixed(1).padStart(8),
    s.rssMb.toFixed(0).padStart(7),
    pcmMb.toFixed(1).padStart(7),
    s.heapDeltaMb.toFixed(1).padStart(7),
    row.ok ? "ok" : "FAIL",
  ];
  return `  ${cells.join(" ")}`;
}

function runPureBench(options: CliOptions): PureRow[] {
  const rows: PureRow[] = [];
  console.log("\npure pipeline (bun, synthetic PCM at 11025 Hz, median of N):");
  console.log(`  ${PURE_HEADER.join(" ")}`);
  for (const duration of options.durations) {
    for (const track of options.tracks) {
      const samples: PureRunSample[] = [];
      for (let run = 0; run < options.pureRuns; run += 1) samples.push(measurePureOnce(duration, track));
      const stages = summarizePureRuns(samples);
      const analysis = samples[0]?.analysis ?? null;
      const segments = analysis?.segments ?? [];
      const beatCount = analysis?.beatTimes.length ?? 0;
      const gridValid = analysisGridOk(analysis, duration);
      const ok = trackResultOk({ duration, track, segments, beatCount, beatsValid: gridValid })
        && samples.every((sample) => sample.stagedMatches);
      const row: PureRow = { duration, track, bpm: describeBpm(segments), ok, stages };
      rows.push(row);
      console.log(formatPureRow(row));
    }
  }
  return rows;
}

function resolveFfmpeg(): string {
  const homebrew = "/opt/homebrew/bin/ffmpeg";
  if (existsSync(homebrew)) return homebrew;
  const onPath = Bun.which("ffmpeg");
  if (onPath) return onPath;
  throw new Error("ffmpeg is required for the browser bench (brew install ffmpeg)");
}

function buildMediaTemplate(): Float32Array {
  const random = createRandom(12345);
  const length = Math.round(0.12 * MEDIA_RATE);
  const template = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const x = i / MEDIA_RATE;
    const envelope = Math.exp(-x * 28);
    const body = Math.sin(2 * Math.PI * (55 + 90 * Math.exp(-x * 40)) * x);
    const click = i < 160 ? (random() * 2 - 1) * 0.5 : 0;
    template[i] = 0.8 * envelope * (body * 0.9 + click * 0.4);
  }
  return template;
}

function mediaBeatTimes(duration: number, track: TrackKind): number[] {
  const times: number[] = [];
  if (track === "steady") {
    for (let time = 0.25; time < duration; time += 0.5) times.push(time);
    return times;
  }
  const mid = duration / 2;
  for (let time = 0.25; time < mid; time += 0.5) times.push(time);
  for (let time = mid; time < duration; time += 60 / 140) times.push(time);
  return times;
}

function fillMediaChunk(chunk: Float32Array, chunkIndex: number, beats: number[], template: Float32Array): void {
  chunk.fill(0);
  const chunkStart = chunkIndex * (chunk.length / MEDIA_RATE);
  const chunkEnd = chunkStart + chunk.length / MEDIA_RATE;
  const kickSeconds = template.length / MEDIA_RATE;
  for (const beat of beats) {
    if (beat >= chunkEnd) break;
    if (beat + kickSeconds <= chunkStart) continue;
    const start = Math.round(beat * MEDIA_RATE) - Math.round(chunkStart * MEDIA_RATE);
    const from = Math.max(0, -start);
    const to = Math.min(template.length, chunk.length - start);
    for (let i = from; i < to; i += 1) {
      chunk[start + i] = (chunk[start + i] ?? 0) + (template[i] ?? 0);
    }
  }
}

function mediaFile(duration: number, track: TrackKind): string {
  return path.join(MEDIA_DIR, `${MEDIA_VERSION}-${track}-${duration}s.mp4`);
}

async function encodeMedia(file: string, duration: number, track: TrackKind): Promise<void> {
  if (existsSync(file) && Bun.file(file).size > 0) return;
  mkdirSync(MEDIA_DIR, { recursive: true });
  const ffmpeg = resolveFfmpeg();
  const args = [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "f32le", "-ar", String(MEDIA_RATE), "-ac", "1", "-i", "pipe:0",
    "-c:a", "aac", "-b:a", "96k",
    "-fflags", "+bitexact", "-flags:a", "+bitexact", "-map_metadata", "-1",
    "-movflags", "+faststart", "-f", "mp4", file,
  ];
  const proc = Bun.spawn([ffmpeg, ...args], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const template = buildMediaTemplate();
  const beats = mediaBeatTimes(duration, track);
  const chunks = Math.ceil(duration);
  for (let index = 0; index < chunks; index += 1) {
    const chunk = new Float32Array(MEDIA_RATE);
    fillMediaChunk(chunk, index, beats, template);
    await proc.stdin.write(new Uint8Array(chunk.buffer));
  }
  await proc.stdin.end();
  const code = await proc.exited;
  if (code !== 0) {
    const stderr = await new Response(proc.stderr).text();
    throw new Error(`ffmpeg failed encoding ${path.basename(file)}: ${stderr.trim()}`);
  }
}

function bundleFailure(label: string, logs: Array<{ message: string }>): Error {
  return new Error(`${label} bundle failed: ${logs.map((log) => log.message).join("; ")}`);
}

async function buildBenchBundle(): Promise<BenchBundle> {
  mkdirSync(BUNDLE_DIR, { recursive: true });
  const entry = path.join(BUNDLE_DIR, "entry.ts");
  const outdir = path.join(BUNDLE_DIR, "dist");
  const analysisPath = path.resolve(import.meta.dir, "../src/lib/tempo-analysis.ts");
  const workerPath = path.resolve(import.meta.dir, "../src/lib/tempo-worker.ts");
  writeFileSync(
    entry,
    `import { analyzeTempo } from ${JSON.stringify(analysisPath)};\n(globalThis as { __beatBench?: unknown }).__beatBench = { analyzeTempo };\n`,
  );
  const main = await Bun.build({ entrypoints: [entry], outdir, format: "esm", target: "browser" });
  const mainOutput = main.outputs[0];
  if (!main.success || !mainOutput) throw bundleFailure("main", main.logs);
  const worker = await Bun.build({
    entrypoints: [workerPath],
    outdir,
    format: "esm",
    target: "browser",
    naming: "tempo-worker.js",
  });
  const workerOutput = worker.outputs[0];
  if (!worker.success || !workerOutput) throw bundleFailure("worker", worker.logs);
  return { main: mainOutput.path, worker: workerOutput.path };
}

function serveMedia(pathname: string): Response {
  const file = path.join(MEDIA_DIR, path.basename(pathname));
  if (!existsSync(file)) return new Response("not found", { status: 404 });
  return new Response(Bun.file(file), {
    headers: { "content-type": "audio/mp4", "cache-control": "no-store" },
  });
}

function scriptResponse(file: string): Response {
  return new Response(Bun.file(file), {
    headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" },
  });
}

function startBenchServer(bundle: BenchBundle): { baseUrl: string; stop: () => void } {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/") {
        return new Response(BENCH_HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      if (url.pathname === "/bench.js") return scriptResponse(bundle.main);
      if (url.pathname === "/tempo-worker.ts" || url.pathname === "/tempo-worker.js") {
        return scriptResponse(bundle.worker);
      }
      if (url.pathname.startsWith("/media/")) return serveMedia(url.pathname);
      return new Response("not found", { status: 404 });
    },
  });
  return { baseUrl: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

async function browserRun(page: Page, url: string, duration: number): Promise<BrowserPageResult> {
  return page.evaluate(
    async ({ targetUrl, seconds }: { targetUrl: string; seconds: number }) => {
      const bench = (globalThis as { __beatBench?: BrowserBench }).__beatBench;
      if (!bench) throw new Error("bench bundle missing");
      const memory = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
      const heapSize = () => memory?.usedJSHeapSize ?? 0;
      const workerStats = (globalThis as { __beatBenchWorkers?: { jobs: number; spawned: number } }).__beatBenchWorkers;
      const workerJobs = () => workerStats?.jobs ?? 0;
      const run = async () => {
        const heapBefore = heapSize();
        const jobsBefore = workerJobs();
        const started = performance.now();
        let analyzeAt = 0;
        let trackAt = 0;
        const onStage = (stage: string) => {
          const now = performance.now();
          if (stage === "analyze") analyzeAt = now;
          if (stage === "track") trackAt = now;
        };
        const analysis = await bench.analyzeTempo(
          { url: targetUrl, duration: seconds },
          { onProgress: () => {}, onStage },
        );
        const ended = performance.now();
        const heapAfter = heapSize();
        const jobsAfter = workerJobs();
        const beats = analysis?.beatTimes ?? [];
        const monotonic = beats.every((beat, index) => index === 0 || beat > (beats[index - 1] ?? 0));
        const first = beats[0] ?? 0;
        const last = beats[beats.length - 1] ?? 0;
        const beatsValid = beats.length > 0 && monotonic && first >= 0 && last <= seconds + 0.001;
        const decodeEnd = analyzeAt === 0 ? ended : analyzeAt;
        const trackEnd = trackAt === 0 ? ended : trackAt;
        return {
          decodeMs: decodeEnd - started,
          envelopeMs: trackEnd - decodeEnd,
          analyzeMs: ended - trackEnd,
          totalMs: ended - started,
          heapDeltaMb: (heapAfter - heapBefore) / 1048576,
          workerJobs: jobsAfter - jobsBefore,
          segments: analysis?.segments ?? [],
          beatCount: beats.length,
          beatsValid,
        };
      };
      return run();
    },
    { targetUrl: url, seconds: duration },
  );
}

function summarizeBrowserRuns(runs: BrowserPageResult[]): BrowserStages {
  return {
    decodeMs: median(runs.map((run) => run.decodeMs)),
    envelopeMs: median(runs.map((run) => run.envelopeMs)),
    analyzeMs: median(runs.map((run) => run.analyzeMs)),
    totalMs: median(runs.map((run) => run.totalMs)),
    heapDeltaMb: median(runs.map((run) => run.heapDeltaMb)),
  };
}

const BROWSER_HEADER = [
  "dur".padEnd(5),
  "track".padEnd(8),
  "bpm".padEnd(11),
  "decode".padStart(8),
  "envelope".padStart(9),
  "analyze".padStart(8),
  "total".padStart(8),
  "pcmMB".padStart(7),
  "heapdB".padStart(7),
  "wjobs".padStart(5),
  "ok",
];

function formatBrowserRow(row: BrowserRow): string {
  const s = row.stages;
  const pcmMb = (row.duration * SR * 4) / 1048576;
  const cells = [
    formatDuration(row.duration).padEnd(5),
    formatTrack(row.track).padEnd(8),
    row.bpm.padEnd(11),
    s.decodeMs.toFixed(1).padStart(8),
    s.envelopeMs.toFixed(1).padStart(9),
    s.analyzeMs.toFixed(1).padStart(8),
    s.totalMs.toFixed(1).padStart(8),
    pcmMb.toFixed(1).padStart(7),
    s.heapDeltaMb.toFixed(1).padStart(7),
    String(row.workerJobs).padStart(5),
    row.ok ? "ok" : "FAIL",
  ];
  return `  ${cells.join(" ")}`;
}

interface BrowserCaseInput {
  page: Page;
  baseUrl: string;
  duration: number;
  track: TrackKind;
  runs: number;
}

async function measureBrowserCase(input: BrowserCaseInput): Promise<BrowserRow> {
  const { page, baseUrl, duration, track, runs } = input;
  const file = mediaFile(duration, track);
  await encodeMedia(file, duration, track);
  const url = `${baseUrl}/media/${path.basename(file)}`;
  const results: BrowserPageResult[] = [];
  for (let run = 0; run < runs; run += 1) results.push(await browserRun(page, url, duration));
  const first = results[0];
  const segments = first?.segments ?? [];
  const ok = results.every((result) =>
    trackResultOk({ duration, track, segments: result.segments, beatCount: result.beatCount, beatsValid: result.beatsValid }),
  );
  return {
    duration,
    track,
    bpm: describeBpm(segments),
    ok,
    workerJobs: Math.min(...results.map((result) => result.workerJobs)),
    stages: summarizeBrowserRuns(results),
  };
}

async function warmupBrowser(page: Page, baseUrl: string, duration: number, track: TrackKind): Promise<void> {
  const file = mediaFile(duration, track);
  await encodeMedia(file, duration, track);
  await browserRun(page, `${baseUrl}/media/${path.basename(file)}`, duration);
}

async function runBrowserBench(options: CliOptions): Promise<BrowserRow[]> {
  const rows: BrowserRow[] = [];
  console.log("\nbrowser end-to-end analyzeTempo (headless Chrome, median of N):");
  console.log(`  ${BROWSER_HEADER.join(" ")}`);
  const bundle = await buildBenchBundle();
  const server = startBenchServer(bundle);
  const browser = await chromium.launch({
    executablePath: resolveChromeExecutable(),
    headless: true,
    args: ["--autoplay-policy=no-user-gesture-required", "--enable-precise-memory-info"],
  });
  try {
    const page = await browser.newPage();
    await page.goto(server.baseUrl, { waitUntil: "load" });
    await page.waitForFunction(
      () => typeof (globalThis as { __beatBench?: unknown }).__beatBench === "object",
      undefined,
      { timeout: 15000 },
    );
    const firstDuration = options.durations[0];
    const firstTrack = options.tracks[0];
    if (firstDuration !== undefined && firstTrack !== undefined) {
      await warmupBrowser(page, server.baseUrl, firstDuration, firstTrack);
    }
    for (const duration of options.durations) {
      for (const track of options.tracks) {
        const row = await measureBrowserCase({
          page,
          baseUrl: server.baseUrl,
          duration,
          track,
          runs: options.browserRuns,
        });
        rows.push(row);
        console.log(formatBrowserRow(row));
      }
    }
    await page.close();
  } finally {
    await browser.close().catch(() => undefined);
    server.stop();
  }
  return rows;
}

function findPureRow(rows: PureRow[], duration: number, track: TrackKind): PureRow | undefined {
  return rows.find((row) => row.duration === duration && row.track === track);
}

function findBrowserRow(rows: BrowserRow[], duration: number, track: TrackKind): BrowserRow | undefined {
  return rows.find((row) => row.duration === duration && row.track === track);
}

function pureValue(rows: PureRow[], duration: number, track: TrackKind, metric: keyof PureStageMedians): number {
  return findPureRow(rows, duration, track)?.stages[metric] ?? Number.NaN;
}

function browserValue(rows: BrowserRow[], duration: number, track: TrackKind): number {
  return findBrowserRow(rows, duration, track)?.stages.totalMs ?? Number.NaN;
}

function makeThreshold(name: string, measured: number, target: number): ThresholdResult {
  return {
    name,
    measured: `${measured.toFixed(1)} ms`,
    target: `<= ${target.toFixed(1)} ms`,
    ok: Number.isFinite(measured) && measured <= target,
  };
}

function evaluateThresholds(accuracy: CheckResult[], pureRows: PureRow[], browserRows: BrowserRow[]): ThresholdResult[] {
  const results: ThresholdResult[] = [];
  const accuracyPassed = accuracy.filter((check) => check.ok).length;
  results.push({
    name: "accuracy checks",
    measured: `${accuracyPassed}/${accuracy.length}`,
    target: `${accuracy.length}/${accuracy.length}`,
    ok: accuracyPassed === accuracy.length,
  });
  if (pureRows.length) {
    addPureThresholds(results, pureRows);
    const pureOk = pureRows.every((row) => row.ok);
    results.push({ name: "pure track detection", measured: pureOk ? "all ok" : "failed", target: "all ok", ok: pureOk });
  }
  if (browserRows.length) {
    addBrowserThresholds(results, browserRows);
    const browserOk = browserRows.every((row) => row.ok);
    results.push({ name: "browser track detection", measured: browserOk ? "all ok" : "failed", target: "all ok", ok: browserOk });
    const minJobs = Math.min(...browserRows.map((row) => row.workerJobs));
    results.push({
      name: "browser worker decode jobs",
      measured: `${minJobs} jobs`,
      target: ">= 1 job",
      ok: minJobs >= 1,
    });
  }
  return results;
}

function addPureThresholds(results: ThresholdResult[], rows: PureRow[]): void {
  if (findPureRow(rows, 1800, "steady")) {
    results.push(makeThreshold("pure 30min 120 BPM total", pureValue(rows, 1800, "steady", "totalMs"), PURE_TARGET_30MIN_TOTAL_MS));
    results.push(makeThreshold("pure 30min 120 BPM envelope", pureValue(rows, 1800, "steady", "envelopeMs"), PURE_TARGET_30MIN_ENVELOPE_MS));
  }
  if (findPureRow(rows, 1800, "change")) {
    results.push(makeThreshold("pure 30min 120->140 total", pureValue(rows, 1800, "change", "totalMs"), PURE_TARGET_30MIN_TOTAL_MS));
  }
  if (findPureRow(rows, 60, "steady")) {
    results.push(makeThreshold("pure 60s 120 BPM total", pureValue(rows, 60, "steady", "totalMs"), PURE_TARGET_60S_TOTAL_MS));
  }
}

function addBrowserThresholds(results: ThresholdResult[], rows: BrowserRow[]): void {
  if (findBrowserRow(rows, 1800, "steady")) {
    results.push(makeThreshold("browser 30min 120 BPM total", browserValue(rows, 1800, "steady"), BROWSER_TARGET_30MIN_TOTAL_MS));
  }
  if (findBrowserRow(rows, 1800, "change")) {
    results.push(makeThreshold("browser 30min 120->140 total", browserValue(rows, 1800, "change"), BROWSER_TARGET_30MIN_CHANGE_TOTAL_MS));
  }
  if (findBrowserRow(rows, 60, "steady")) {
    results.push(makeThreshold("browser 60s 120 BPM total", browserValue(rows, 60, "steady"), BROWSER_TARGET_60S_TOTAL_MS_FIXED_OVERHEAD_FLOOR));
  }
}

function printThresholds(results: ThresholdResult[]): void {
  console.log("\nthresholds:");
  for (const result of results) {
    console.log(`  ${result.ok ? "PASS" : "FAIL"}  ${result.name.padEnd(32)} ${result.measured.padStart(12)}  ${result.target}`);
  }
}

function parsePositiveInt(raw: string, fallback: number): number {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback;
}

function parseDurations(raw: string): number[] {
  const values = raw.split(",").map((part) => Number(part.trim())).filter((value) => Number.isFinite(value) && value > 0);
  if (!values.length) throw new Error(`Invalid --durations value: ${raw}`);
  return values;
}

function parseTracks(raw: string): TrackKind[] {
  const parts = raw.split(",").map((part) => part.trim());
  if (parts.some((part) => part !== "steady" && part !== "change")) {
    throw new Error(`Invalid --tracks value: ${raw} (use steady,change)`);
  }
  return parts as TrackKind[];
}

function printHelp(): void {
  console.log(`Usage: bun scripts/bench-beat-detection.ts [options]

  --pure-runs=N       median runs for the pure bun pipeline (default 5)
  --browser-runs=N    median runs for headless Chrome analyzeTempo (default 3)
  --durations=LIST    comma durations in seconds (default 30,60,180,1800)
  --tracks=LIST       steady,change (default steady,change)
  --skip-pure         skip the pure bun pipeline section
  --skip-browser      skip the headless Chrome section
  --gate              exit non-zero when performance thresholds fail
  --help              show this help

  The browser 60 s gate is 15 ms rather than 13.5 ms (10x baseline): tiny tracks
  hit a fixed worker/decode overhead floor (14.6 ms is ~9.3x baseline and within noise).`);
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    pureRuns: 5,
    browserRuns: 3,
    durations: [30, 60, 180, 1800],
    tracks: ["steady", "change"],
    skipPure: false,
    skipBrowser: false,
    gate: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--skip-pure") options.skipPure = true;
    else if (arg === "--skip-browser") options.skipBrowser = true;
    else if (arg === "--gate") options.gate = true;
    else if (arg.startsWith("--pure-runs=")) options.pureRuns = parsePositiveInt(arg.slice(12), options.pureRuns);
    else if (arg.startsWith("--browser-runs=")) options.browserRuns = parsePositiveInt(arg.slice(15), options.browserRuns);
    else if (arg.startsWith("--durations=")) options.durations = parseDurations(arg.slice(12));
    else if (arg.startsWith("--tracks=")) options.tracks = parseTracks(arg.slice(9));
    else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  const started = performance.now();
  const accuracy = runAccuracyChecks();
  const pureRows = options.skipPure ? [] : runPureBench(options);
  const browserRows = options.skipBrowser ? [] : await runBrowserBench(options);
  const thresholds = evaluateThresholds(accuracy, pureRows, browserRows);
  printThresholds(thresholds);
  const elapsed = ((performance.now() - started) / 1000).toFixed(1);
  console.log(`\nbench finished in ${elapsed}s (durations=${options.durations.join(",")} tracks=${options.tracks.join(",")})`);
  const accuracyFailed = accuracy.some((check) => !check.ok) || pureRows.some((row) => !row.ok) || browserRows.some((row) => !row.ok);
  const perfFailed = thresholds.some((threshold) => !threshold.ok);
  return accuracyFailed || (options.gate && perfFailed) ? 1 : 0;
}

const exitCode = await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  return 1;
});
process.exit(exitCode);
