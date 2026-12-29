import { analyzeEnvelope, computeOnsetEnvelope, type TempoAnalysis } from "../src/lib/tempo-analysis";

const SR = 11025;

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

interface Tone {
  duration: number;
  frequency: number;
  amplitude: number;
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
      (buffer[index] ?? 0) +
      tone.amplitude * envelope * (Math.sin(2 * Math.PI * tone.frequency * x) + 0.4 * Math.sin(2 * Math.PI * tone.frequency * 2 * x));
  }
}

function makeTrack(
  duration: number,
  fill: (buffer: Float32Array, random: () => number) => void,
  seed = 12345,
  noiseFloor = 0,
): Float32Array {
  const buffer = new Float32Array(Math.round(duration * SR));
  const random = createRandom(seed);
  if (noiseFloor > 0) {
    for (let i = 0; i < buffer.length; i += 1) buffer[i] = (random() * 2 - 1) * noiseFloor;
  }
  fill(buffer, random);
  return buffer;
}

interface CaseResult {
  name: string;
  ok: boolean;
  detail: string;
}

const results: CaseResult[] = [];

function check(name: string, ok: boolean, detail: string): void {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name.padEnd(42)} ${detail}`);
}

function describe(analysis: TempoAnalysis | null): string {
  if (!analysis) return "null";
  return `${analysis.segments.map((s) => `${s.startTime.toFixed(2)}s@${s.bpm}`).join(", ")} | beats=${analysis.beatTimes.length} first=${analysis.beatTimes[0]?.toFixed(3) ?? "-"} last=${analysis.beatTimes[analysis.beatTimes.length - 1]?.toFixed(3) ?? "-"} signal=${analysis.firstSignalAt?.toFixed(3) ?? "-"} conf=${analysis.confidence.toFixed(2)}`;
}

function analyze(duration: number, fill: (buffer: Float32Array, random: () => number) => void, noiseFloor = 0) {
  const samples = makeTrack(duration, fill, 12345, noiseFloor);
  const envelope = computeOnsetEnvelope(samples, SR, duration);
  return { samples, envelope, analysis: analyzeEnvelope(envelope, duration) };
}

console.log("accuracy (synthetic PCM at 11025 Hz):");

{
  const { analysis } = analyze(60, (buffer, random) => {
    for (let t = 0.25; t < 60; t += 0.5) addKick(buffer, t, 0.8, random);
  });
  const bpm = analysis?.segments[0]?.bpm ?? 0;
  const ok = !!analysis && analysis.segments.length === 1 && Math.abs(bpm - 120) <= 1 && analysis.beatTimes.length >= 118 && analysis.beatTimes.length <= 122;
  check("120 BPM kick 60 s", ok, describe(analysis));
}

{
  const { analysis } = analyze(60, (buffer, random) => {
    for (let t = 0.25; t < 30; t += 0.5) addKick(buffer, t, 0.8, random);
    for (let t = 30; t < 60; t += 60 / 140) addKick(buffer, t, 0.8, random);
  });
  const first = analysis?.segments[0]?.bpm ?? 0;
  const second = analysis?.segments[1]?.bpm ?? 0;
  const boundary = analysis?.segments[1]?.startTime ?? 0;
  const ok =
    !!analysis &&
    analysis.segments.length === 2 &&
    Math.abs(first - 120) <= 1 &&
    Math.abs(second - 140) <= 1 &&
    Math.abs(boundary - 30) <= 2;
  check("120 -> 140 BPM at 30 s", ok, describe(analysis));
}

{
  const { analysis } = analyze(60, (buffer, random) => {
    for (let t = 0.2; t < 60; t += 60 / 90) addKick(buffer, t, t < 12 ? 0.04 : 0.8, random);
  });
  const bpm = analysis?.segments[0]?.bpm ?? 0;
  const ok =
    !!analysis &&
    analysis.segments.length === 1 &&
    Math.abs(bpm - 90) <= 1 &&
    (analysis.firstSignalAt ?? Infinity) < 1;
  check("90 BPM quiet intro 60 s", ok, describe(analysis));
}

{
  const { analysis } = analyze(60, (buffer, random) => {
    const period = 60 / 128;
    for (let k = 0, t = 0.2; t < 60; k += 1, t += period) {
      addKick(buffer, t, 0.8, random);
      if (k % 2 === 1) addSnare(buffer, t, 0.35, random);
      addHat(buffer, t + period / 2, 0.3, random);
    }
  });
  const bpm = analysis?.segments[0]?.bpm ?? 0;
  const ok = !!analysis && analysis.segments.length === 1 && Math.abs(bpm - 128) <= 1;
  check("128 BPM off-beat hi-hats 60 s", ok, describe(analysis));
}

{
  const { analysis } = analyze(60, (buffer, random) => {
    for (let t = 0.25; t < 20; t += 60 / 100) addKick(buffer, t, 0.8, random);
    for (let t = 20; t < 40; t += 0.5) addKick(buffer, t, 0.8, random);
    for (let t = 40; t < 60; t += 60 / 140) addKick(buffer, t, 0.8, random);
  });
  const bpms = analysis?.segments.map((s) => s.bpm) ?? [];
  const ok =
    !!analysis &&
    analysis.segments.length === 3 &&
    Math.abs((bpms[0] ?? 0) - 100) <= 1 &&
    Math.abs((bpms[1] ?? 0) - 120) <= 1 &&
    Math.abs((bpms[2] ?? 0) - 140) <= 1 &&
    Math.abs((analysis.segments[1]?.startTime ?? 0) - 20) <= 2 &&
    Math.abs((analysis.segments[2]?.startTime ?? 0) - 40) <= 2;
  check("100 -> 120 -> 140 BPM 60 s", ok, describe(analysis));
}

{
  const { analysis } = analyze(
    60,
    (buffer, random) => {
      const period = 60 / 110;
      for (let k = 0, t = 0.2; t < 60; k += 1, t += period) {
        addKick(buffer, t, 0.8, random);
        if (k % 2 === 1) addSnare(buffer, t, 0.45, random);
        addHat(buffer, t, 0.15, random);
        addHat(buffer, t + period / 2, 0.25, random);
      }
      for (let t = 0; t < 60; t += 2.2) {
        addTone(buffer, t, { duration: 2, frequency: 196, amplitude: 0.12 });
        addTone(buffer, t, { duration: 2, frequency: 247, amplitude: 0.1 });
        addTone(buffer, t, { duration: 2, frequency: 294, amplitude: 0.1 });
      }
      for (let t = 0.2; t < 60; t += period / 2) {
        addTone(buffer, t, { duration: 0.2, frequency: 110 + (Math.floor(t * 2) % 3) * 40, amplitude: 0.14 });
      }
    },
    0.025,
  );
  const bpm = analysis?.segments[0]?.bpm ?? 0;
  const ok = !!analysis && analysis.segments.length === 1 && Math.abs(bpm - 110) <= 1;
  check("pop mix 110 BPM 60 s", ok, describe(analysis));
}

{
  const noise = analyze(20, (buffer, random) => {
    for (let i = 0; i < buffer.length; i += 1) buffer[i] = (random() * 2 - 1) * 0.3;
  }).analysis;
  check("white noise 20 s returns null", noise === null, describe(noise));
}

{
  const silence = analyze(10, () => {}).analysis;
  check("silence 10 s returns null", silence === null, describe(silence));
}

{
  const shortClip = analyze(0.5, (buffer, random) => addKick(buffer, 0.1, 0.8, random)).analysis;
  check("0.5 s clip returns null", shortClip === null, describe(shortClip));
}

{
  const shortClip = analyze(2, (buffer, random) => {
    for (let t = 0.1; t < 2; t += 0.5) addKick(buffer, t, 0.8, random);
  }).analysis;
  const bpm = shortClip?.segments[0]?.bpm ?? 0;
  check("2 s clip stays valid", shortClip !== null && Math.abs(bpm - 120) <= 5, describe(shortClip));
}

console.log("\nperformance:");
const sixty = makeTrack(60, (buffer, random) => {
  for (let t = 0.25; t < 60; t += 0.5) addKick(buffer, t, 0.8, random);
});
let envelope = computeOnsetEnvelope(sixty, SR, 60);
let started = performance.now();
for (let i = 0; i < 5; i += 1) envelope = computeOnsetEnvelope(sixty, SR, 60);
const envelopeMs = (performance.now() - started) / 5;
started = performance.now();
for (let i = 0; i < 5; i += 1) analyzeEnvelope(envelope, 60);
const analysisMs = (performance.now() - started) / 5;
console.log(`  60 s song: onset envelope ${envelopeMs.toFixed(1)} ms (${(60000 / envelopeMs).toFixed(0)}x realtime), analyze ${analysisMs.toFixed(1)} ms, total ${(envelopeMs + analysisMs).toFixed(1)} ms`);

const longDuration = 1800;
const longSamples = makeTrack(longDuration, (buffer, random) => {
  const period = 60 / 128;
  for (let t = 0.2; t < longDuration; t += period) addKick(buffer, t, 0.8, random);
});
const memoryBefore = process.memoryUsage();
started = performance.now();
const longEnvelope = computeOnsetEnvelope(longSamples, SR, longDuration);
const longEnvelopeMs = performance.now() - started;
const memoryAfterEnvelope = process.memoryUsage();
started = performance.now();
const longAnalysis = analyzeEnvelope(longEnvelope, longDuration);
const longAnalysisMs = performance.now() - started;
const memoryAfter = process.memoryUsage();
const toMb = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1);
console.log(`  30 min song: PCM ${toMb(longSamples.byteLength)} MB, onset envelope ${longEnvelopeMs.toFixed(0)} ms, analyze ${longAnalysisMs.toFixed(0)} ms, total ${(longEnvelopeMs + longAnalysisMs).toFixed(0)} ms`);
console.log(`  memory: rss ${toMb(memoryBefore.rss)} -> ${toMb(memoryAfter.rss)} MB (peak during envelope ${toMb(memoryAfterEnvelope.rss)} MB), heap ${toMb(memoryBefore.heapUsed)} -> ${toMb(memoryAfter.heapUsed)} MB`);
console.log(`  30 min result: ${describe(longAnalysis)}`);
const longOk =
  !!longAnalysis &&
  longAnalysis.segments.length === 1 &&
  Math.abs((longAnalysis.segments[0]?.bpm ?? 0) - 128) <= 1 &&
  longAnalysis.beatTimes.length >= 3800;
check("30 min 128 BPM", longOk, describe(longAnalysis));

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exitCode = 1;
