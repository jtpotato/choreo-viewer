import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Browser, type Page } from "playwright-core";
import { resolveChromeExecutable } from "../sim/harness/chrome";
import { analyzeEnvelope, computeOnsetEnvelope, type TempoAnalysis } from "../src/lib/tempo-analysis";
import {
  ACCURACY_SPECS,
  SR,
  describeAnalysis,
  expectedBeatCount,
  expectedBpms,
  kickTemplate,
  makePcm,
  makeTrack,
  trackBeatTimes,
  type TrackKind,
} from "../src/lib/tempo-synthetic";
import type { OnsetEnvelope } from "../src/lib/tempo-types";

const ROOT = path.resolve(import.meta.dir, "..");
const MEDIA_RATE = 44100;
const MEDIA_VERSION = "v2";
const MEDIA_DIR = path.resolve(import.meta.dir, "../sim/.media/beat-bench");
const BUNDLE_DIR = path.resolve(import.meta.dir, "../sim/.out/beat-bench");
const BASELINE_CACHE_VERSION = 2;
const BASELINE_REF = "eb262da";
const SPEEDUP_TARGET = 10;
const NOISE_MARGIN = 0.8;
const REQUIRED_SPEEDUP = SPEEDUP_TARGET * NOISE_MARGIN;
const LONG_BASELINE_MS = 1000;
const BENCH_HTML = [
  '<!doctype html><html><head><meta charset="utf-8"><title>beat bench</title></head><body>',
  "<script>",
  "(() => {",
  "  const NativeWorker = window.Worker;",
  "  window.__beatBenchWorkers = { spawned: 0, jobs: 0, decodeJobs: 0 };",
  "  if (typeof NativeWorker !== 'function') return;",
  "  window.Worker = function (...args) {",
  "    const worker = new NativeWorker(...args);",
  "    window.__beatBenchWorkers.spawned += 1;",
  "    const post = worker.postMessage.bind(worker);",
  "    worker.postMessage = (...postArgs) => {",
  "      window.__beatBenchWorkers.jobs += 1;",
  "      if (postArgs[0] && postArgs[0].type === 'decode') window.__beatBenchWorkers.decodeJobs += 1;",
  "      return post(...postArgs);",
  "    };",
  "    return worker;",
  "  };",
  "  window.Worker.prototype = NativeWorker.prototype;",
  "})();",
  "</script>",
  '<script type="module" src="/bench.js"></script></body></html>',
].join("\n");

interface CliOptions {
  pureRuns: number;
  browserRuns: number;
  durations: number[];
  tracks: TrackKind[];
  skipPure: boolean;
  skipBrowser: boolean;
  gate: boolean;
  baseline: string | null;
}

interface CheckResult {
  name: string;
  ok: boolean;
}

interface PureRunSample {
  pcmMs: number;
  envelopeMs: number;
  analyzeMs: number;
  totalMs: number;
  cpuMs: number;
  rssMb: number;
  heapDeltaMb: number;
  analysis: TempoAnalysis | null;
}

interface PureStageMedians {
  pcmMs: number;
  envelopeMs: number;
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
  workerDecodeJobs: number;
  segments: Array<{ startTime: number; bpm: number }>;
  beatCount: number;
  beatsValid: boolean;
}

interface BenchBundle {
  main: string;
  worker: string | null;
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
  workerDecodeJobs: number;
  stages: BrowserStages;
  runTotalsMs: number[];
}

interface ThresholdResult {
  name: string;
  measured: string;
  ratio: string;
  target: string;
  ok: boolean | null;
}

interface TrackCheck {
  duration: number;
  track: TrackKind;
  segments: Array<{ startTime: number; bpm: number }>;
  beatCount: number;
  beatsValid: boolean;
}

interface RowSpec {
  duration: number;
  track: TrackKind;
}

interface TempoRuntime {
  computeOnsetEnvelope: (samples: Float32Array, sampleRate: number, duration?: number) => OnsetEnvelope;
  analyzeEnvelope: (envelope: OnsetEnvelope, duration?: number) => TempoAnalysis | null;
}

interface PureBaseline {
  totalMs: number;
  envelopeMs: number;
  totalSamples: number[];
  envelopeSamples: number[];
}

interface BrowserBaseline {
  totalMs: number;
  totalSamples: number[];
}

interface BaselineData {
  commit: string;
  pure: Record<string, PureBaseline>;
  browser: Record<string, BrowserBaseline>;
}

interface BrowserRunInput {
  durations: number[];
  tracks: TrackKind[];
  runs: number;
  analysisPath: string;
  workerPath: string | null;
  print: boolean;
}

interface BrowserCaseInput {
  page: Page;
  baseUrl: string;
  duration: number;
  track: TrackKind;
  runs: number;
}

interface BundleInput {
  analysisPath: string;
  workerPath: string | null;
  outDir: string;
}

const CURRENT_RUNTIME: TempoRuntime = { computeOnsetEnvelope, analyzeEnvelope };

function runAccuracyChecks(): CheckResult[] {
  const results: CheckResult[] = [];
  console.log("accuracy (synthetic PCM at 11025 Hz):");
  for (const spec of ACCURACY_SPECS) {
    const samples = makeTrack(spec.duration, spec.fill, { noiseFloor: spec.noiseFloor });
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

function measurePureOnce(runtime: TempoRuntime, duration: number, track: TrackKind): PureRunSample {
  const pcmStart = performance.now();
  const samples = makePcm(duration, track);
  const pcmMs = performance.now() - pcmStart;
  Bun.gc(true);
  const memoryBefore = process.memoryUsage();
  const cpuBefore = process.cpuUsage();
  const envelopeStart = performance.now();
  const envelope = runtime.computeOnsetEnvelope(samples, SR, duration);
  const envelopeMs = performance.now() - envelopeStart;
  const analyzeStart = performance.now();
  const analysis = runtime.analyzeEnvelope(envelope, duration);
  const analyzeMs = performance.now() - analyzeStart;
  const cpu = process.cpuUsage(cpuBefore);
  Bun.gc(true);
  const memoryAfter = process.memoryUsage();
  return {
    pcmMs,
    envelopeMs,
    analyzeMs,
    totalMs: envelopeMs + analyzeMs,
    cpuMs: (cpu.user + cpu.system) / 1000,
    rssMb: memoryAfter.rss / 1048576,
    heapDeltaMb: (memoryAfter.heapUsed - memoryBefore.heapUsed) / 1048576,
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
    analyzeMs: median(samples.map((sample) => sample.analyzeMs)),
    totalMs: median(samples.map((sample) => sample.totalMs)),
    cpuMs: median(samples.map((sample) => sample.cpuMs)),
    rssMb: median(samples.map((sample) => sample.rssMb)),
    heapDeltaMb: median(samples.map((sample) => sample.heapDeltaMb)),
  };
}

function trackResultOk(check: TrackCheck): boolean {
  const { duration, track, segments, beatCount, beatsValid } = check;
  if (segments.length !== expectedBpms(track).length) return false;
  const bpmOk = expectedBpms(track).every((bpm, index) => Math.abs((segments[index]?.bpm ?? 0) - bpm) <= 1);
  if (!bpmOk) return false;
  const boundaryTolerance = Math.max(2, duration * 0.0025);
  if (track === "change" && Math.abs((segments[1]?.startTime ?? 0) - duration / 2) > boundaryTolerance) return false;
  if (!beatsValid) return false;
  const expectedBeats = expectedBeatCount(duration, track);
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

function pureSampleOk(row: RowSpec, analysis: TempoAnalysis | null): boolean {
  return trackResultOk({
    duration: row.duration,
    track: row.track,
    segments: analysis?.segments ?? [],
    beatCount: analysis?.beatTimes.length ?? 0,
    beatsValid: analysisGridOk(analysis, row.duration),
  });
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

function formatCase(row: RowSpec): string {
  return `${formatDuration(row.duration)} ${row.track === "steady" ? "120 BPM" : "120->140"}`;
}

const PURE_HEADER = [
  "dur".padEnd(5),
  "track".padEnd(8),
  "bpm".padEnd(11),
  "pcm".padStart(5),
  "env".padStart(8),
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
      for (let run = 0; run < options.pureRuns; run += 1) samples.push(measurePureOnce(CURRENT_RUNTIME, duration, track));
      const stages = summarizePureRuns(samples);
      const analysis = samples[0]?.analysis ?? null;
      const ok = samples.every((sample) => pureSampleOk({ duration, track }, sample.analysis));
      const row: PureRow = { duration, track, bpm: describeBpm(analysis?.segments ?? []), ok, stages };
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
  const temp = path.join(MEDIA_DIR, `.tmp-${process.pid}-${crypto.randomUUID()}-${path.basename(file)}`);
  try {
    const ffmpeg = resolveFfmpeg();
    const args = [
      "-y", "-hide_banner", "-loglevel", "error",
      "-f", "f32le", "-ar", String(MEDIA_RATE), "-ac", "1", "-i", "pipe:0",
      "-c:a", "aac", "-b:a", "96k",
      "-fflags", "+bitexact", "-flags:a", "+bitexact", "-map_metadata", "-1",
      "-movflags", "+faststart", "-f", "mp4", temp,
    ];
    const proc = Bun.spawn([ffmpeg, ...args], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const template = kickTemplate(MEDIA_RATE);
    const beats = trackBeatTimes(duration, track);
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
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

function bundleFailure(label: string, logs: Array<{ message: string }>): Error {
  return new Error(`${label} bundle failed: ${logs.map((log) => log.message).join("; ")}`);
}

async function buildBenchBundle(input: BundleInput): Promise<BenchBundle> {
  mkdirSync(input.outDir, { recursive: true });
  const entry = path.join(input.outDir, "entry.ts");
  const outdir = path.join(input.outDir, "dist");
  writeFileSync(
    entry,
    `import { analyzeTempo } from ${JSON.stringify(input.analysisPath)};\n(globalThis as { __beatBench?: unknown }).__beatBench = { analyzeTempo };\n`,
  );
  const main = await Bun.build({ entrypoints: [entry], outdir, format: "esm", target: "browser" });
  const mainOutput = main.outputs[0];
  if (!main.success || !mainOutput) throw bundleFailure("main", main.logs);
  if (!input.workerPath) return { main: mainOutput.path, worker: null };
  const worker = await Bun.build({
    entrypoints: [input.workerPath],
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
      if ((url.pathname === "/tempo-worker.ts" || url.pathname === "/tempo-worker.js") && bundle.worker) {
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
      const workerStats = (globalThis as { __beatBenchWorkers?: { jobs: number; spawned: number; decodeJobs: number } }).__beatBenchWorkers;
      const workerDecodeJobs = () => workerStats?.decodeJobs ?? 0;
      const run = async () => {
        const heapBefore = heapSize();
        const jobsBefore = workerDecodeJobs();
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
        const jobsAfter = workerDecodeJobs();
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
          workerDecodeJobs: jobsAfter - jobsBefore,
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
  "decjobs".padStart(7),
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
    String(row.workerDecodeJobs).padStart(7),
    row.ok ? "ok" : "FAIL",
  ];
  return `  ${cells.join(" ")}`;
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
    workerDecodeJobs: Math.min(...results.map((result) => result.workerDecodeJobs)),
    stages: summarizeBrowserRuns(results),
    runTotalsMs: results.map((result) => result.totalMs),
  };
}

async function warmupBrowser(page: Page, baseUrl: string, duration: number, track: TrackKind): Promise<void> {
  const file = mediaFile(duration, track);
  await encodeMedia(file, duration, track);
  await browserRun(page, `${baseUrl}/media/${path.basename(file)}`, duration);
}

async function openBenchPage(browser: Browser, baseUrl: string): Promise<Page> {
  const page = await browser.newPage();
  await page.goto(baseUrl, { waitUntil: "load" });
  await page.waitForFunction(
    () => typeof (globalThis as { __beatBench?: unknown }).__beatBench === "object",
    undefined,
    { timeout: 15000 },
  );
  return page;
}

async function measureBrowserRows(page: Page, baseUrl: string, input: BrowserRunInput): Promise<BrowserRow[]> {
  const rows: BrowserRow[] = [];
  for (const duration of input.durations) {
    for (const track of input.tracks) {
      const row = await measureBrowserCase({ page, baseUrl, duration, track, runs: input.runs });
      rows.push(row);
      if (input.print) console.log(formatBrowserRow(row));
    }
  }
  return rows;
}

async function collectBrowserRows(input: BrowserRunInput): Promise<BrowserRow[]> {
  if (input.print) {
    console.log("\nbrowser end-to-end analyzeTempo (headless Chrome, median of N):");
    console.log(`  ${BROWSER_HEADER.join(" ")}`);
  }
  const outDir = path.join(BUNDLE_DIR, `bundle-${process.pid}-${crypto.randomUUID()}`);
  let server: { baseUrl: string; stop: () => void } | null = null;
  let browser: Browser | null = null;
  try {
    const bundle = await buildBenchBundle({ analysisPath: input.analysisPath, workerPath: input.workerPath, outDir });
    server = startBenchServer(bundle);
    browser = await chromium.launch({
      executablePath: resolveChromeExecutable(),
      headless: true,
      args: ["--autoplay-policy=no-user-gesture-required", "--enable-precise-memory-info"],
    });
    const page = await openBenchPage(browser, server.baseUrl);
    const firstDuration = input.durations[0];
    const firstTrack = input.tracks[0];
    if (firstDuration !== undefined && firstTrack !== undefined) {
      await warmupBrowser(page, server.baseUrl, firstDuration, firstTrack);
    }
    const rows = await measureBrowserRows(page, server.baseUrl, input);
    await page.close();
    return rows;
  } finally {
    await browser?.close().catch(() => undefined);
    server?.stop();
    rmSync(outDir, { recursive: true, force: true });
  }
}

function runBrowserBench(options: CliOptions): Promise<BrowserRow[]> {
  return collectBrowserRows({
    durations: options.durations,
    tracks: options.tracks,
    runs: options.browserRuns,
    analysisPath: path.join(ROOT, "src/lib/tempo-analysis.ts"),
    workerPath: path.join(ROOT, "src/lib/tempo-worker.ts"),
    print: true,
  });
}

function rowKey(row: RowSpec): string {
  return `${row.duration}:${row.track}`;
}

function requestedRows(options: CliOptions): RowSpec[] {
  const rows: RowSpec[] = [];
  for (const duration of options.durations) {
    for (const track of options.tracks) rows.push({ duration, track });
  }
  return rows;
}

function missingRows(rows: RowSpec[], existing: Record<string, unknown>): RowSpec[] {
  return rows.filter((row) => !(rowKey(row) in existing));
}

function resolveGitCommit(ref: string): string {
  const result = Bun.spawnSync(["git", "rev-parse", "--verify", `${ref}^{commit}`], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const sha = result.stdout.toString().trim();
  if (result.exitCode !== 0 || !sha) throw new Error(`Unknown baseline git ref: ${ref}`);
  return sha;
}

async function materializeBaseline(sha: string): Promise<string> {
  const parent = path.join(BUNDLE_DIR, "baseline-src");
  const dir = path.join(parent, sha);
  const marker = path.join(dir, ".complete");
  if (existsSync(marker)) return dir;
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  const temp = path.join(parent, `.tmp-${process.pid}-${crypto.randomUUID()}`);
  mkdirSync(temp, { recursive: true });
  try {
    const archive = Bun.spawn(["git", "archive", "--format=tar", sha, "src/lib"], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    const extract = Bun.spawn(["tar", "-x", "-C", temp], { stdin: archive.stdout, stdout: "pipe", stderr: "pipe" });
    const [archiveCode, extractCode] = await Promise.all([archive.exited, extract.exited]);
    if (archiveCode !== 0 || extractCode !== 0) {
      const archiveError = await new Response(archive.stderr).text();
      const extractError = await new Response(extract.stderr).text();
      throw new Error(`Failed to materialize baseline ${sha}: ${archiveError.trim()} ${extractError.trim()}`);
    }
    writeFileSync(path.join(temp, ".complete"), sha);
    try {
      renameSync(temp, dir);
    } catch (error) {
      if (!existsSync(marker)) throw error;
      rmSync(temp, { recursive: true, force: true });
    }
    return dir;
  } catch (error) {
    rmSync(temp, { recursive: true, force: true });
    throw error;
  }
}

function emptyBaseline(sha: string): BaselineData {
  return { commit: sha, pure: {}, browser: {} };
}

function readBaselineCache(file: string, sha: string): BaselineData {
  if (!existsSync(file)) return emptyBaseline(sha);
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as BaselineData;
    if (parsed.commit === sha && parsed.pure && parsed.browser) return parsed;
  } catch {
    return emptyBaseline(sha);
  }
  return emptyBaseline(sha);
}

function writeBaselineCache(file: string, data: BaselineData): void {
  mkdirSync(BUNDLE_DIR, { recursive: true });
  const temp = path.join(BUNDLE_DIR, `.tmp-${process.pid}-${crypto.randomUUID()}.json`);
  writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`);
  renameSync(temp, file);
}

async function fillPureBaseline(data: BaselineData, sourceDir: string, rows: RowSpec[], runs: number): Promise<void> {
  const runtime = (await import(pathToFileURL(path.join(sourceDir, "src/lib/tempo-analysis.ts")).href)) as TempoRuntime;
  for (let warmup = 0; warmup < 3; warmup += 1) measurePureOnce(runtime, 20, warmup === 0 ? "steady" : "change");
  for (const row of rows) {
    const samples: PureRunSample[] = [];
    for (let run = 0; run < runs; run += 1) samples.push(measurePureOnce(runtime, row.duration, row.track));
    if (!samples.every((sample) => pureSampleOk(row, sample.analysis))) {
      throw new Error(`Baseline ${data.commit} failed pure detection for ${formatCase(row)}`);
    }
    const stages = summarizePureRuns(samples);
    data.pure[rowKey(row)] = {
      totalMs: stages.totalMs,
      envelopeMs: stages.envelopeMs,
      totalSamples: samples.map((sample) => sample.totalMs),
      envelopeSamples: samples.map((sample) => sample.envelopeMs),
    };
  }
}

async function fillBrowserBaseline(data: BaselineData, sourceDir: string, rows: RowSpec[], runs: number): Promise<void> {
  const workerPath = path.join(sourceDir, "src/lib/tempo-worker.ts");
  const measured = await collectBrowserRows({
    durations: [...new Set(rows.map((row) => row.duration))],
    tracks: [...new Set(rows.map((row) => row.track))],
    runs,
    analysisPath: path.join(sourceDir, "src/lib/tempo-analysis.ts"),
    workerPath: existsSync(workerPath) ? workerPath : null,
    print: false,
  });
  for (const row of measured) {
    if (!row.ok) throw new Error(`Baseline ${data.commit} failed browser detection for ${formatCase(row)}`);
    data.browser[rowKey(row)] = { totalMs: row.stages.totalMs, totalSamples: row.runTotalsMs };
  }
}

async function loadBaseline(options: CliOptions): Promise<BaselineData> {
  const ref = options.baseline ?? BASELINE_REF;
  const sha = resolveGitCommit(ref);
  const cacheFile = path.join(
    BUNDLE_DIR,
    `baseline-v${BASELINE_CACHE_VERSION}-${MEDIA_VERSION}-${sha}-p${options.pureRuns}-b${options.browserRuns}.json`,
  );
  const data = readBaselineCache(cacheFile, sha);
  const pureMissing = options.skipPure ? [] : missingRows(requestedRows(options), data.pure);
  const browserMissing = options.skipBrowser ? [] : missingRows(requestedRows(options), data.browser);
  if (!pureMissing.length && !browserMissing.length) return data;
  const sourceDir = await materializeBaseline(sha);
  if (pureMissing.length) await fillPureBaseline(data, sourceDir, pureMissing, options.pureRuns);
  if (browserMissing.length) await fillBrowserBaseline(data, sourceDir, browserMissing, options.browserRuns);
  writeBaselineCache(cacheFile, data);
  return data;
}

function compareThreshold(name: string, measured: number, baseline: number): ThresholdResult {
  const ratio = measured > 0 ? baseline / measured : 0;
  if (baseline < LONG_BASELINE_MS) {
    return {
      name,
      measured: `${measured.toFixed(1)} ms`,
      ratio: `${ratio.toFixed(1)}x`,
      target: `report-only (baseline ${baseline.toFixed(1)} ms)`,
      ok: null,
    };
  }
  const target = baseline / REQUIRED_SPEEDUP;
  return {
    name,
    measured: `${measured.toFixed(1)} ms`,
    ratio: `${ratio.toFixed(1)}x`,
    target: `<= ${target.toFixed(1)} ms (${REQUIRED_SPEEDUP}x baseline ${baseline.toFixed(1)} ms)`,
    ok: Number.isFinite(measured) && measured <= target,
  };
}

function addPureThresholds(results: ThresholdResult[], rows: PureRow[], baseline: BaselineData): void {
  for (const row of rows) {
    const base = baseline.pure[rowKey(row)];
    if (!base) continue;
    results.push(compareThreshold(`pure ${formatCase(row)} total`, row.stages.totalMs, base.totalMs));
    results.push(compareThreshold(`pure ${formatCase(row)} envelope`, row.stages.envelopeMs, base.envelopeMs));
  }
}

function addBrowserThresholds(results: ThresholdResult[], rows: BrowserRow[], baseline: BaselineData): void {
  for (const row of rows) {
    const base = baseline.browser[rowKey(row)];
    if (base) results.push(compareThreshold(`browser ${formatCase(row)} total`, row.stages.totalMs, base.totalMs));
  }
}

function evaluateThresholds(
  accuracy: CheckResult[],
  pureRows: PureRow[],
  browserRows: BrowserRow[],
  baseline: BaselineData | null,
): ThresholdResult[] {
  const results: ThresholdResult[] = [];
  const accuracyPassed = accuracy.filter((check) => check.ok).length;
  results.push({
    name: "accuracy checks",
    measured: `${accuracyPassed}/${accuracy.length}`,
    ratio: "-",
    target: `${accuracy.length}/${accuracy.length}`,
    ok: accuracyPassed === accuracy.length,
  });
  if (pureRows.length) {
    if (baseline) addPureThresholds(results, pureRows, baseline);
    const pureOk = pureRows.every((row) => row.ok);
    results.push({ name: "pure track detection", measured: pureOk ? "all ok" : "failed", ratio: "-", target: "all ok", ok: pureOk });
  }
  if (browserRows.length) {
    if (baseline) addBrowserThresholds(results, browserRows, baseline);
    const browserOk = browserRows.every((row) => row.ok);
    results.push({ name: "browser track detection", measured: browserOk ? "all ok" : "failed", ratio: "-", target: "all ok", ok: browserOk });
    const minDecodeJobs = Math.min(...browserRows.map((row) => row.workerDecodeJobs));
    results.push({
      name: "browser worker decode jobs",
      measured: `${minDecodeJobs} jobs`,
      ratio: "-",
      target: ">= 1 job",
      ok: minDecodeJobs >= 1,
    });
  }
  return results;
}

function printThresholds(results: ThresholdResult[]): void {
  console.log("\nthresholds:");
  for (const result of results) {
    const status = result.ok === null ? "INFO" : result.ok ? "PASS" : "FAIL";
    console.log(
      `  ${status}  ${result.name.padEnd(36)} ${result.measured.padStart(11)} ${result.ratio.padStart(7)}  ${result.target}`,
    );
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

  --pure-runs=N        median runs for the pure bun pipeline (default 5)
  --browser-runs=N     median runs for headless Chrome analyzeTempo (default 3)
  --durations=LIST     comma durations in seconds (default 30,60,180,1800)
  --tracks=LIST        steady,change (default steady,change)
  --skip-pure          skip the pure bun pipeline section
  --skip-browser       skip the headless Chrome section
  --baseline=<ref>     git ref whose src/lib tempo code is the baseline (default ${BASELINE_REF})
  --gate               exit non-zero when performance thresholds fail
  --help               show this help

  Thresholds compare each row with the same bench run against the baseline commit's tempo
  code (cached under sim/.out/beat-bench). Rows whose baseline total is at least
  ${LONG_BASELINE_MS} ms must reach ${REQUIRED_SPEEDUP}x speedup (the ${SPEEDUP_TARGET}x target with a
  ${Math.round((1 - NOISE_MARGIN) * 100)}% measurement-noise margin); faster rows report their speedup ratio
  without a speed gate. Measured speedup ratios are printed for every row.`);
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
    baseline: null,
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
    else if (arg.startsWith("--baseline=")) options.baseline = arg.slice(11);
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
  const baseline = pureRows.length || browserRows.length ? await loadBaseline(options) : null;
  if (baseline) console.log(`\nbaseline commit ${baseline.commit.slice(0, 7)} (${options.baseline ?? BASELINE_REF})`);
  const thresholds = evaluateThresholds(accuracy, pureRows, browserRows, baseline);
  printThresholds(thresholds);
  const elapsed = ((performance.now() - started) / 1000).toFixed(1);
  console.log(`\nbench finished in ${elapsed}s (durations=${options.durations.join(",")} tracks=${options.tracks.join(",")})`);
  const accuracyFailed = accuracy.some((check) => !check.ok) || pureRows.some((row) => !row.ok) || browserRows.some((row) => !row.ok);
  const perfFailed = thresholds.some((threshold) => threshold.ok === false);
  return accuracyFailed || (options.gate && perfFailed) ? 1 : 0;
}

const exitCode = await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  return 1;
});
process.exit(exitCode);
