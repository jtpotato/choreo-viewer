import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Page } from "playwright-core";
import { resolveChromeExecutable } from "../sim/harness/chrome";

const ROOT = path.resolve(import.meta.dir, "..");
const MEDIA_DIR = path.join(os.tmpdir(), "choreo-bench-decode");
const BUNDLE_DIR = path.join(MEDIA_DIR, "bundle");
const HOMEBREW_FFMPEG = "/opt/homebrew/bin/ffmpeg";
const SAMPLE_RATE = 48000;
const BEAT_EXPRESSION =
  "0.6*exp(-40*mod(t\\,0.5))*sin(2*PI*1200*t)|0.6*exp(-40*mod(t+0.02\\,0.5))*sin(2*PI*900*t)";

interface TrackSpec {
  label: string;
  file: string;
  seconds: number;
  size: string;
  fps: number;
  beats: number;
}

interface MeasureResult {
  mode: string;
  decodeMs: number;
  envelopeMs: number;
  analyzeMs: number;
  totalMs: number;
  peakMb: number;
  bpm: number;
  segments: number;
  beats: number;
  confidence: number;
  progressOk: boolean;
}

const TRACKS: TrackSpec[] = [
  { label: "30s", file: "track-30s.mp4", seconds: 30, size: "640x360", fps: 15, beats: 60 },
  { label: "3min", file: "track-180s.mp4", seconds: 180, size: "64x64", fps: 5, beats: 360 },
  { label: "30min", file: "track-1800s.mp4", seconds: 1800, size: "64x64", fps: 1, beats: 3600 },
];

function resolveFfmpeg(): string {
  if (existsSync(HOMEBREW_FFMPEG)) return HOMEBREW_FFMPEG;
  const onPath = Bun.which("ffmpeg");
  if (onPath) return onPath;
  throw new Error("ffmpeg is required to generate bench tracks. Install it with `brew install ffmpeg` or put ffmpeg on PATH.");
}

function ensureTrack(spec: TrackSpec): string {
  mkdirSync(MEDIA_DIR, { recursive: true });
  const filePath = path.join(MEDIA_DIR, spec.file);
  if (existsSync(filePath)) return filePath;
  const args = [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", `testsrc2=size=${spec.size}:rate=${spec.fps}:duration=${spec.seconds}`,
    "-f", "lavfi", "-i", `aevalsrc=${BEAT_EXPRESSION}:s=${SAMPLE_RATE}:d=${spec.seconds}`,
    "-t", String(spec.seconds),
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "34", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", filePath,
  ];
  const proc = Bun.spawnSync([resolveFfmpeg(), ...args], { stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`ffmpeg failed: ${proc.stderr.toString()}`);
  return filePath;
}

function entrySource(hasOffload: boolean): string {
  const lines = [`export { analyzeTempo } from ${JSON.stringify(path.join(ROOT, "src/lib/tempo-analysis"))};`];
  if (!hasOffload) return lines.join("\n");
  lines.push(
    `export { loadAudioSamples } from ${JSON.stringify(path.join(ROOT, "src/lib/tempo-decode"))};`,
    `export { computeOnsetEnvelopeOffloaded, analyzeEnvelopeOffloaded } from ${JSON.stringify(path.join(ROOT, "src/lib/tempo-offload"))};`,
    `import { createReporter, emitStage } from ${JSON.stringify(path.join(ROOT, "src/lib/tempo-callbacks"))};`,
    `import { loadAudioSamples } from ${JSON.stringify(path.join(ROOT, "src/lib/tempo-decode"))};`,
    `import { computeOnsetEnvelopeOffloaded, analyzeEnvelopeOffloaded } from ${JSON.stringify(path.join(ROOT, "src/lib/tempo-offload"))};`,
    `import { analyzeTempoStreaming } from ${JSON.stringify(path.join(ROOT, "src/lib/tempo-streaming"))};`,
    "export async function analyzeTempoProposed(source, callbacks, signal) {",
    "  const report = createReporter(callbacks, signal);",
    "  if (signal?.aborted) return null;",
    "  try {",
    '    emitStage(callbacks, "decode");',
    "    report(0, true);",
    "    const decoded = await loadAudioSamples(source, report, signal);",
    "    if (signal?.aborted) return null;",
    '    if (decoded.kind === "fallback") return analyzeTempoStreaming(source, callbacks, signal);',
    '    if (decoded.kind === "failed") { report(1, true); return null; }',
    '    emitStage(callbacks, "analyze");',
    "    report(0.3);",
    "    const envelope = await computeOnsetEnvelopeOffloaded(decoded.samples, decoded.sampleRate, decoded.duration, {",
    "      signal,",
    "      onProgress: (fraction) => report(0.3 + 0.4 * fraction),",
    "    });",
    "    if (!envelope || signal?.aborted) return null;",
    '    emitStage(callbacks, "track");',
    "    report(0.72);",
    "    const analysis = await analyzeEnvelopeOffloaded(envelope, decoded.duration, {",
    "      signal,",
    "      onProgress: (fraction) => report(0.72 + 0.28 * fraction),",
    "    });",
    "    if (signal?.aborted) return null;",
    "    report(1, true);",
    "    return analysis;",
    "  } catch {",
    "    return null;",
    "  }",
    "}",
  );
  return lines.join("\n");
}

async function buildBundle(hasOffload: boolean): Promise<void> {
  mkdirSync(BUNDLE_DIR, { recursive: true });
  const entry = path.join(BUNDLE_DIR, "entry.ts");
  writeFileSync(entry, `${entrySource(hasOffload)}\n`);
  const main = await Bun.build({
    entrypoints: [entry],
    outdir: BUNDLE_DIR,
    target: "browser",
    format: "esm",
    naming: "tempo-analysis.js",
  });
  if (!main.success) throw new Error(main.logs.map((log) => String(log)).join("\n"));
  if (!hasOffload) return;
  const worker = await Bun.build({
    entrypoints: [path.join(ROOT, "src/lib/tempo-worker.ts")],
    outdir: BUNDLE_DIR,
    target: "browser",
    format: "esm",
    naming: "tempo-worker.js",
  });
  if (!worker.success) throw new Error(worker.logs.map((log) => String(log)).join("\n"));
}

function pageHtml(): string {
  return `<!doctype html><html><body><script type="module">
import * as mod from "/bundle/tempo-analysis.js";
window.__mod = mod;
window.__ready = true;
window.__measure = async (mode, url, duration) => {
  const progress = [];
  const stages = {};
  let peak = 0;
  const before = performance.memory ? performance.memory.usedJSHeapSize : 0;
  const timer = setInterval(() => {
    if (performance.memory) peak = Math.max(peak, performance.memory.usedJSHeapSize);
  }, 5);
  const t0 = performance.now();
  const callbacks = {
    onProgress: (fraction) => progress.push(fraction),
    onStage: (stage) => { stages[stage] = performance.now() - t0; },
  };
  let analysis = null;
  if (mode === "tempo") analysis = await mod.analyzeTempo({ url, duration }, callbacks);
  else analysis = await mod.analyzeTempoProposed({ url, duration }, callbacks);
  const totalMs = performance.now() - t0;
  clearInterval(timer);
  const after = performance.memory ? performance.memory.usedJSHeapSize : 0;
  const peakBytes = Math.max(peak, after) - before;
  const decodeEnd = stages.analyze ?? totalMs;
  const envelopeEnd = stages.track ?? totalMs;
  return {
    mode,
    decodeMs: Math.round(decodeEnd),
    envelopeMs: Math.round(envelopeEnd - decodeEnd),
    analyzeMs: Math.round(totalMs - envelopeEnd),
    totalMs: Math.round(totalMs),
    peakMb: Math.round((Math.max(0, peakBytes) / 1048576) * 10) / 10,
    bpm: analysis?.segments?.[0]?.bpm ?? 0,
    segments: analysis?.segments?.length ?? 0,
    beats: analysis?.beatTimes?.length ?? 0,
    confidence: analysis?.confidence ?? 0,
    progressOk: progress.length > 0 && progress.every((v, i) => i === 0 || v >= progress[i - 1] - 1e-9) && progress[progress.length - 1] >= 0.99,
  };
};
</script></body></html>`;
}

function startServer(): ReturnType<typeof Bun.serve> {
  const workerPath = path.join(BUNDLE_DIR, "tempo-worker.js");
  return Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/") return new Response(pageHtml(), { headers: { "content-type": "text/html" } });
      if (url.pathname === "/bundle/tempo-analysis.js") {
        return new Response(Bun.file(path.join(BUNDLE_DIR, "tempo-analysis.js")), { headers: { "content-type": "text/javascript" } });
      }
      if (url.pathname === "/bundle/tempo-worker.ts" || url.pathname === "/bundle/tempo-worker.js") {
        if (!existsSync(workerPath)) return new Response("not found", { status: 404 });
        return new Response(Bun.file(workerPath), { headers: { "content-type": "text/javascript" } });
      }
      if (url.pathname.startsWith("/media/")) {
        const filePath = path.join(MEDIA_DIR, path.basename(url.pathname));
        if (!existsSync(filePath)) return new Response("not found", { status: 404 });
        return new Response(Bun.file(filePath));
      }
      return new Response("not found", { status: 404 });
    },
  });
}

function checkResult(result: MeasureResult, spec: TrackSpec): boolean {
  const bpmOk = Math.abs(result.bpm - 120) <= 1;
  const beatsOk = Math.abs(result.beats - spec.beats) <= 3;
  return result.segments === 1 && bpmOk && beatsOk && result.confidence >= 0.5 && result.progressOk;
}

function printResult(spec: TrackSpec, result: MeasureResult, ok: boolean): void {
  const columns = [
    spec.label.padEnd(6),
    result.mode.padEnd(11),
    `${result.decodeMs}ms`.padStart(9),
    `${result.envelopeMs}ms`.padStart(9),
    `${result.analyzeMs}ms`.padStart(9),
    `${result.totalMs}ms`.padStart(9),
    `${result.peakMb}MB`.padStart(9),
    result.bpm.toFixed(2).padStart(7),
    String(result.beats).padStart(6),
    ok ? "ok" : "FAIL",
  ];
  console.log(columns.join("  "));
}

type BenchWindow = {
  __ready?: boolean;
  __measure: (mode: string, url: string, duration: number) => Promise<MeasureResult>;
};

async function measureOnce(page: Page, spec: TrackSpec, mode: string): Promise<MeasureResult> {
  return page.evaluate(
    ({ mode: selected, url, duration }) => (window as unknown as BenchWindow).__measure(selected, url, duration),
    { mode, url: `/media/${spec.file}`, duration: spec.seconds },
  );
}

async function measureTrack(page: Page, spec: TrackSpec, modes: string[]): Promise<number> {
  let failures = 0;
  for (const mode of modes) {
    const result = await measureOnce(page, spec, mode);
    const ok = checkResult(result, spec);
    if (!ok) failures += 1;
    printResult(spec, result, ok);
  }
  return failures;
}

async function run(): Promise<number> {
  const hasOffload = existsSync(path.join(ROOT, "src/lib/tempo-offload.ts"));
  for (const spec of TRACKS) ensureTrack(spec);
  await buildBundle(hasOffload);
  const server = startServer();
  const browser = await chromium.launch({
    executablePath: resolveChromeExecutable(),
    headless: true,
    args: ["--enable-precise-memory-info", "--js-flags=--expose-gc", "--autoplay-policy=no-user-gesture-required"],
  });
  let failures = 0;
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.port}/`);
    await page.waitForFunction(() => (window as unknown as BenchWindow).__ready === true);
    console.log("browser decode bench (headless Chrome, 48 kHz stereo AAC MP4)");
    console.log(["track ", "mode       ", "  decode ", " envelope", "  analyze", "    total", "   peak  ", "    bpm", " beats", "checks"].join("  "));
    const modes = hasOffload ? ["tempo", "offloaded"] : ["tempo"];
    for (const spec of TRACKS) failures += await measureTrack(page, spec, modes);
  } finally {
    await browser.close();
    server.stop();
  }
  console.log(failures === 0 ? "\nall accuracy checks passed" : `\n${failures} accuracy check(s) failed`);
  return failures === 0 ? 0 : 1;
}

const exitCode = await run();
if (exitCode !== 0) process.exit(exitCode);
