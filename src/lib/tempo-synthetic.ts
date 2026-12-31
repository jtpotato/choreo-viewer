import { TARGET_SAMPLE_RATE } from "./tempo-constants";
import { createRng } from "./property-testing";
import type { TempoAnalysis } from "./tempo-types";

export const SR = TARGET_SAMPLE_RATE;
const DEFAULT_SEED = 12345;

export type Fill = (buffer: Float32Array, random: () => number) => void;
export type TrackKind = "steady" | "change";

export interface TrackOptions {
  seed?: number;
  noiseFloor?: number;
}

export interface KickRun {
  start: number;
  end: number;
  bpm: number;
  amplitude?: number;
}

export interface Tone {
  duration: number;
  frequency: number;
  amplitude: number;
}

export interface AccuracySpec {
  name: string;
  duration: number;
  fill: Fill;
  noiseFloor?: number;
  verify: (analysis: TempoAnalysis | null) => boolean;
}

function kickShape(sampleRate: number, index: number, random: () => number, clickSamples: number): number {
  const x = index / sampleRate;
  const envelope = Math.exp(-x * 28);
  const body = Math.sin(2 * Math.PI * (55 + 90 * Math.exp(-x * 40)) * x);
  const click = index < clickSamples ? (random() * 2 - 1) * 0.5 : 0;
  return envelope * (body * 0.9 + click * 0.4);
}

export function kickTemplate(sampleRate: number): Float32Array {
  const random = createRng(DEFAULT_SEED);
  const length = Math.round(0.12 * sampleRate);
  const clickSamples = Math.round(40 * (sampleRate / SR));
  const template = new Float32Array(length);
  for (let i = 0; i < length; i += 1) template[i] = 0.8 * kickShape(sampleRate, i, random, clickSamples);
  return template;
}

export function addKick(buffer: Float32Array, time: number, amplitude: number, random: () => number): void {
  const start = Math.round(time * SR);
  const length = Math.round(0.12 * SR);
  for (let i = 0; i < length; i += 1) {
    const index = start + i;
    if (index < 0 || index >= buffer.length) continue;
    buffer[index] = (buffer[index] ?? 0) + amplitude * kickShape(SR, i, random, 40);
  }
}

export function addHat(buffer: Float32Array, time: number, amplitude: number, random: () => number): void {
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

export function addSnare(buffer: Float32Array, time: number, amplitude: number, random: () => number): void {
  const start = Math.round(time * SR);
  const length = Math.round(0.1 * SR);
  for (let i = 0; i < length; i += 1) {
    const index = start + i;
    if (index < 0 || index >= buffer.length) continue;
    const x = i / SR;
    buffer[index] = (buffer[index] ?? 0) + amplitude * Math.exp(-x * 35) * (random() * 2 - 1) * 0.7;
  }
}

export function addTone(buffer: Float32Array, time: number, tone: Tone): void {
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

export function addKickRun(buffer: Float32Array, run: KickRun, random: () => number): void {
  const period = 60 / run.bpm;
  const amplitude = run.amplitude ?? 0.8;
  for (let time = run.start; time < run.end; time += period) addKick(buffer, time, amplitude, random);
}

export function popMix(buffer: Float32Array, random: () => number): void {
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

export function makeTrack(duration: number, fill: Fill, options: TrackOptions = {}): Float32Array {
  const buffer = new Float32Array(Math.round(duration * SR));
  const random = createRng(options.seed ?? DEFAULT_SEED);
  const noiseFloor = options.noiseFloor ?? 0;
  if (noiseFloor > 0) {
    for (let index = 0; index < buffer.length; index += 1) buffer[index] = (random() * 2 - 1) * noiseFloor;
  }
  fill(buffer, random);
  return buffer;
}

export function expectedBpms(track: TrackKind): number[] {
  return track === "steady" ? [120] : [120, 140];
}

export function trackBeatTimes(duration: number, track: TrackKind): number[] {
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

export function expectedBeatCount(duration: number, track: TrackKind): number {
  return trackBeatTimes(duration, track).length;
}

export function makePcm(duration: number, track: TrackKind): Float32Array {
  const buffer = new Float32Array(Math.round(duration * SR));
  const random = createRng(DEFAULT_SEED);
  for (const time of trackBeatTimes(duration, track)) addKick(buffer, time, 0.8, random);
  return buffer;
}

export function nearBpm(analysis: TempoAnalysis | null, expected: number[], tolerance = 1): boolean {
  if (!analysis || analysis.segments.length !== expected.length) return false;
  return expected.every((bpm, index) => Math.abs((analysis.segments[index]?.bpm ?? 0) - bpm) <= tolerance);
}

export function boundariesNear(analysis: TempoAnalysis | null, expected: number[], tolerance: number): boolean {
  if (!analysis) return false;
  return expected.every((startTime, index) => {
    const actual = analysis.segments[index + 1]?.startTime ?? 0;
    return Math.abs(actual - startTime) <= tolerance;
  });
}

export function beatCountBetween(analysis: TempoAnalysis | null, low: number, high: number): boolean {
  const count = analysis?.beatTimes.length ?? 0;
  return count >= low && count <= high;
}

function lastBeatAfter(analysis: TempoAnalysis | null, time: number): boolean {
  const beats = analysis?.beatTimes ?? [];
  return (beats[beats.length - 1] ?? 0) > time;
}

function firstBeatBefore(analysis: TempoAnalysis | null, time: number): boolean {
  return (analysis?.beatTimes[0] ?? Infinity) < time;
}

function maxPhaseError(beatTimes: number[], expectedBeats: number[]): number {
  let worst = 0;
  for (const beat of beatTimes) {
    let nearest = Infinity;
    for (const expected of expectedBeats) {
      const error = Math.abs(beat - expected);
      if (error < nearest) nearest = error;
    }
    if (nearest > worst) worst = nearest;
  }
  return worst;
}

export function describeAnalysis(analysis: TempoAnalysis | null): string {
  if (!analysis) return "null";
  const segments = analysis.segments.map((segment) => `${segment.startTime.toFixed(2)}s@${segment.bpm}`).join(", ");
  const first = analysis.beatTimes[0]?.toFixed(3) ?? "-";
  const last = analysis.beatTimes[analysis.beatTimes.length - 1]?.toFixed(3) ?? "-";
  const signal = analysis.firstSignalAt?.toFixed(3) ?? "-";
  return `${segments} | beats=${analysis.beatTimes.length} first=${first} last=${last} signal=${signal} conf=${analysis.confidence.toFixed(2)}`;
}

export const ACCURACY_SPECS: AccuracySpec[] = [
  {
    name: "120 BPM kick 60 s",
    duration: 60,
    fill: (buffer, random) => {
      for (let time = 0.25; time < 60; time += 0.5) addKick(buffer, time, 0.8, random);
    },
    verify: (analysis) =>
      nearBpm(analysis, [120])
      && beatCountBetween(analysis, 118, 122)
      && (analysis?.firstSignalAt ?? Infinity) > 0.17
      && (analysis?.firstSignalAt ?? Infinity) < 0.33
      && (analysis?.confidence ?? 0) > 0.5
      && maxPhaseError(analysis?.beatTimes ?? [], trackBeatTimes(60, "steady")) < 0.05
      && lastBeatAfter(analysis, 59),
  },
  {
    name: "120 -> 140 BPM at 30 s",
    duration: 60,
    fill: (buffer, random) => {
      for (let time = 0.25; time < 30; time += 0.5) addKick(buffer, time, 0.8, random);
      for (let time = 30; time < 60; time += 60 / 140) addKick(buffer, time, 0.8, random);
    },
    verify: (analysis) =>
      nearBpm(analysis, [120, 140])
      && boundariesNear(analysis, [30], 2)
      && firstBeatBefore(analysis, 2)
      && lastBeatAfter(analysis, 58),
  },
  {
    name: "90 BPM quiet intro 60 s",
    duration: 60,
    fill: (buffer, random) => {
      for (let time = 0.2; time < 60; time += 60 / 90) addKick(buffer, time, time < 12 ? 0.04 : 0.8, random);
    },
    verify: (analysis) => nearBpm(analysis, [90]) && (analysis?.firstSignalAt ?? Infinity) < 1 && lastBeatAfter(analysis, 59),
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
    verify: (analysis) => nearBpm(analysis, [128]) && beatCountBetween(analysis, 125, 131),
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
    verify: (analysis) => nearBpm(analysis, [120], 5) && (analysis?.beatTimes.length ?? 0) >= 3,
  },
  {
    name: "30 min 128 BPM",
    duration: 1800,
    fill: (buffer, random) => addKickRun(buffer, { start: 0.2, end: 1800, bpm: 128 }, random),
    verify: (analysis) => nearBpm(analysis, [128]) && beatCountBetween(analysis, 3800, 3900),
  },
];
