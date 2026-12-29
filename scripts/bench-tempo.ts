import { estimateTempo, type AudioFrame } from "../src/lib/beat-detector";

function syntheticFrames(bpm: number, seconds: number): AudioFrame[] {
  const frames: AudioFrame[] = [];
  const interval = 60 / bpm;
  for (let index = 0; index * 0.05 <= seconds; index += 1) {
    const time = index * 0.05;
    const phase = time % interval;
    const pulse = phase < 0.05 || interval - phase < 0.05 ? 1 : 0;
    frames.push({ time, novelty: pulse + ((index * 37) % 11) * 0.01 });
  }
  return frames;
}

const scenarios = [
  { bpm: 100, seconds: 12 },
  { bpm: 120, seconds: 12 },
  { bpm: 150, seconds: 12 },
];
const runs = 25;

for (const scenario of scenarios) {
  const frames = syntheticFrames(scenario.bpm, scenario.seconds);
  const times: number[] = [];
  let bpm = 0;
  for (let run = 0; run < runs; run += 1) {
    const started = performance.now();
    const result = estimateTempo(frames, scenario.seconds);
    times.push(performance.now() - started);
    bpm = result?.bpm ?? 0;
  }
  times.sort((left, right) => left - right);
  const median = times[Math.floor(times.length / 2)]!;
  const p95 = times[Math.floor(times.length * 0.95)]!;
  console.log(
    `${scenario.bpm} BPM (${frames.length} frames) → ${bpm} BPM · median ${median.toFixed(2)} ms · p95 ${p95.toFixed(2)} ms · min ${times[0]!.toFixed(2)} ms`,
  );
}
