import { existsSync, mkdirSync } from "node:fs";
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
  analysisJson: string | null;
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

async function buildBundle(entry: string, name: string): Promise<void> {
  mkdirSync(BUNDLE_DIR, { recursive: true });
  const result = await Bun.build({
    entrypoints: [path.join(ROOT, entry)],
    outdir: BUNDLE_DIR,
    target: "browser",
    format: "esm",
    naming: name,
  });
  if (!result.success) throw new Error(result.logs.map((log) => String(log)).join("\n"));
}

async function buildBundles(): Promise<void> {
  await buildBundle("src/lib/tempo-analysis.ts", "tempo-analysis.js");
  await buildBundle("scripts/prototype/tempo-offload.ts", "tempo-offload.js");
  await buildBundle("src/lib/tempo-worker.ts", "tempo-worker.js");
}

function pageHtml(): string {
  return `<!doctype html><html><body><script type="module">
import * as main from "/bundle/tempo-analysis.js";
import * as offload from "/bundle/tempo-offload.js";
window.__mod = { main, offload };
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
  const analyze = mode === "tempo" ? window.__mod.main.analyzeTempo : window.__mod.offload.analyzeTempoOffloaded;
  const analysis = await analyze({ url, duration }, callbacks);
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
    analysisJson: analysis ? JSON.stringify(analysis) : null,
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
      if (url.pathname === "/bundle/tempo-analysis.js" || url.pathname === "/bundle/tempo-offload.js") {
        return new Response(Bun.file(path.join(BUNDLE_DIR, path.basename(url.pathname))), {
          headers: { "content-type": "text/javascript" },
        });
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

function printResult(spec: TrackSpec, result: MeasureResult, status: string, equivalence: string): void {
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
    equivalence.padEnd(6),
    status,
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
  let reference: string | null = null;
  let hasReference = false;
  for (const mode of modes) {
    const result = await measureOnce(page, spec, mode);
    const accuracyOk = checkResult(result, spec);
    let equivalence = "-";
    let same = true;
    if (!hasReference) {
      reference = result.analysisJson;
      hasReference = true;
    } else {
      same = result.analysisJson === reference;
      equivalence = same ? "same" : "DIFF";
    }
    const status = !accuracyOk ? "FAIL" : same ? "ok" : "DIVERGED";
    if (!accuracyOk || !same) failures += 1;
    printResult(spec, result, status, equivalence);
  }
  return failures;
}

async function run(): Promise<number> {
  for (const spec of TRACKS) ensureTrack(spec);
  await buildBundles();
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
    console.log(["track ", "mode       ", "  decode ", " envelope", "  analyze", "    total", "   peak  ", "    bpm", " beats", "equiv ", "checks"].join("  "));
    for (const spec of TRACKS) failures += await measureTrack(page, spec, ["tempo", "offloaded"]);
  } finally {
    await browser.close();
    server.stop();
  }
  console.log(failures === 0 ? "\nall accuracy and equivalence checks passed" : `\n${failures} check(s) failed`);
  return failures === 0 ? 0 : 1;
}

const exitCode = await run();
if (exitCode !== 0) process.exit(exitCode);
