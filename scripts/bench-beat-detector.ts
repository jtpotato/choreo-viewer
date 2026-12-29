import { estimateTempo } from "../src/lib/beat-detector";
import { analyzeEnvelope, computeOnsetEnvelope } from "../src/lib/tempo-analysis";

const BASE_INTERVAL = 0.05;
const WINDOW_SECONDS = 9;
const WINDOW_CAPACITY = 600;

interface Window {
  times: Float64Array;
  novelties: Float32Array;
  length: number;
}

function makeWindow(bpm: number, jitter = 0, windowSeconds = WINDOW_SECONDS, seed = 12345): Window {
  let state = seed >>> 0;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const times = new Float64Array(WINDOW_CAPACITY);
  const novelties = new Float32Array(WINDOW_CAPACITY);
  const period = 60 / bpm;
  let time = 0.25;
  let length = 0;
  while (time < 0.25 + windowSeconds && length < WINDOW_CAPACITY) {
    times[length] = time;
    const onBeat = Math.floor(time / period) !== Math.floor((time - BASE_INTERVAL) / period);
    novelties[length] = onBeat ? 0.5 + random() * 0.3 : 0.08 + random() * 0.1;
    length += 1;
    time += BASE_INTERVAL * (1 + jitter * (random() * 2 - 1));
  }
  return { times, novelties, length };
}

function measure(name: string, iterations: number, run: () => number): number {
  for (let warmup = 0; warmup < 50; warmup += 1) run();
  const samples: number[] = [];
  let sink = 0;
  for (let sample = 0; sample < 7; sample += 1) {
    const started = performance.now();
    for (let iteration = 0; iteration < iterations; iteration += 1) sink += run();
    const elapsed = performance.now() - started;
    samples.push((elapsed / iterations) * 1000);
  }
  samples.sort((left, right) => left - right);
  const median = samples[Math.floor(samples.length / 2)] ?? 0;
  console.log(`${name.padEnd(36)} median ${median.toFixed(2).padStart(8)} µs/op  (${(1e6 / median).toFixed(0)} ops/s) sink=${sink}`);
  return median;
}

console.log("accuracy:");
for (const [bpm, jitter, seconds] of [[70, 0, 9], [100, 0, 9], [120, 0, 9], [150, 0, 9], [175, 0, 9], [100, 0.2, 9], [120, 0.2, 9], [150, 0.25, 9], [70, 0, 6], [100, 0, 6], [120, 0, 6], [150, 0, 6], [120, 0.2, 6], [150, 0.25, 6]] as const) {
  const window = makeWindow(bpm, jitter, seconds);
  const estimate = estimateTempo(window.times, window.novelties, window.length);
  const result = estimate ? estimate.bpm : null;
  const ok = result !== null && Math.abs(result - bpm) <= 3;
  console.log(`  ${String(bpm).padStart(3)} bpm jitter=${jitter.toFixed(2)} window=${seconds}s → ${String(result).padStart(4)} bpm  ${ok ? "ok" : "MISMATCH"}  (${window.length} frames)`);
  if (!ok) process.exitCode = 1;
}

console.log("bench:");
const steady = makeWindow(120, 0);
measure("estimateTempo (9 s window)", 2000, () => estimateTempo(steady.times, steady.novelties, steady.length)?.bpm ?? 0);

const jittered = makeWindow(120, 0.2);
measure("estimateTempo (jittered window)", 2000, () => estimateTempo(jittered.times, jittered.novelties, jittered.length)?.bpm ?? 0);

const frequencies = new Uint8Array(1024);
for (let bin = 0; bin < frequencies.length; bin += 1) frequencies[bin] = (bin * 37) % 256;
const previous = new Uint8Array(1024);
const upperBin = 180;

measure("sample flux loop (180 bins)", 20000, () => {
  frequencies[10] = (frequencies[10]! + 17) % 256;
  let flux = 0;
  let energy = 0;
  for (let bin = 2; bin < upperBin; bin += 1) {
    const value = frequencies[bin] ?? 0;
    flux += Math.max(0, value - (previous[bin] ?? 0));
    energy += value;
    previous[bin] = value;
  }
  return energy + flux;
});

const ringTimes = new Float64Array(WINDOW_CAPACITY);
const ringNovelties = new Float32Array(WINDOW_CAPACITY);
measure("typed ring buffer push (2000 frames)", 200, () => {
  let head = 0;
  let count = 0;
  for (let index = 0; index < 2000; index += 1) {
    ringTimes[head] = index * BASE_INTERVAL;
    ringNovelties[head] = 0.1;
    head = head + 1 === WINDOW_CAPACITY ? 0 : head + 1;
    if (count < WINDOW_CAPACITY) count += 1;
  }
  return count;
});

console.log("tempo-analysis smoke (full-song engine):");
{
  const sampleRate = 11025;
  const duration = 20;
  const samples = new Float32Array(sampleRate * duration);
  for (let beat = 0; beat < duration / 0.5; beat += 1) {
    const start = Math.round((0.25 + beat * 0.5) * sampleRate);
    const length = Math.round(0.12 * sampleRate);
    for (let i = 0; i < length; i += 1) {
      const index = start + i;
      if (index >= samples.length) continue;
      const x = i / sampleRate;
      samples[index] = (samples[index] ?? 0) + 0.8 * Math.exp(-x * 28) * Math.sin(2 * Math.PI * (55 + 90 * Math.exp(-x * 40)) * x);
    }
  }
  const started = performance.now();
  const envelope = computeOnsetEnvelope(samples, sampleRate, duration);
  const envelopeMs = performance.now() - started;
  const analysisStarted = performance.now();
  const analysis = analyzeEnvelope(envelope, duration);
  const analysisMs = performance.now() - analysisStarted;
  const bpm = analysis?.segments[0]?.bpm ?? null;
  const ok = analysis !== null && analysis.segments.length === 1 && Math.abs((bpm ?? 0) - 120) <= 1;
  console.log(`  120 bpm 20 s → ${bpm?.toFixed(2) ?? "null"} bpm, beats=${analysis?.beatTimes.length ?? 0}  ${ok ? "ok" : "MISMATCH"}  (envelope ${envelopeMs.toFixed(1)} ms, analyze ${analysisMs.toFixed(1)} ms)`);
  if (!ok) process.exitCode = 1;
}
