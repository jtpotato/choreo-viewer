import { describe, expect, test } from "bun:test";
import { estimateTempo, type AudioFrame } from "./beat-detector";

function pulseFrames(bpm: number, durationSeconds: number, startTime = 0): AudioFrame[] {
  const frames: AudioFrame[] = [];
  const interval = 60 / bpm;
  for (let index = 0; index * 0.05 <= durationSeconds; index += 1) {
    const time = startTime + index * 0.05;
    const phase = (time - startTime) % interval;
    const onBeat = phase < 0.05 || interval - phase < 0.05;
    frames.push({ time, novelty: onBeat ? 1 : 0 });
  }
  return frames;
}

describe("estimateTempo", () => {
  test("recovers a steady 120 BPM pulse", () => {
    const frames = pulseFrames(120, 12);
    const result = estimateTempo(frames, 12);
    expect(result).not.toBeNull();
    expect(result!.bpm).toBe(120);
    expect(result!.beatTimes.length).toBeGreaterThanOrEqual(5);
    for (let index = 1; index < result!.beatTimes.length; index += 1) {
      expect(result!.beatTimes[index] - result!.beatTimes[index - 1]).toBeCloseTo(0.5, 1);
    }
  });

  test("recovers a steady 100 BPM pulse", () => {
    const result = estimateTempo(pulseFrames(100, 12), 12);
    expect(result).not.toBeNull();
    expect(result!.bpm).toBe(100);
  });

  test("recovers a steady 150 BPM pulse", () => {
    const result = estimateTempo(pulseFrames(150, 12), 12);
    expect(result).not.toBeNull();
    expect(result!.bpm).toBe(150);
  });

  test("returns null for silence", () => {
    const frames = Array.from({ length: 240 }, (_, index) => ({ time: index * 0.05, novelty: 0 }));
    expect(estimateTempo(frames, 12)).toBeNull();
  });

  test("returns null when there are too few frames", () => {
    expect(estimateTempo(pulseFrames(120, 3), 3)).toBeNull();
  });

  test("returns null for non-finite currentTime", () => {
    const frames = pulseFrames(120, 12);
    expect(estimateTempo(frames, Number.NaN)).toBeNull();
    expect(estimateTempo(frames, Number.POSITIVE_INFINITY)).toBeNull();
  });

  test("ignores frames outside the analysis window and the future", () => {
    const stale = pulseFrames(120, 10, 0).map((frame) => ({ ...frame, time: frame.time }));
    const recent = pulseFrames(120, 10, 40);
    const mixed = [...stale, ...recent];
    const result = estimateTempo(mixed, 50);
    expect(result).not.toBeNull();
    expect(result!.beatTimes.every((time) => time >= 41)).toBe(true);
  });

  test("filters non-finite frame values", () => {
    const frames = pulseFrames(120, 12);
    frames[3] = { time: frames[3]!.time, novelty: Number.NaN };
    frames[4] = { time: Number.POSITIVE_INFINITY, novelty: 1 };
    frames[5] = { time: frames[5]!.time, novelty: Number.NEGATIVE_INFINITY };
    const result = estimateTempo(frames, 12);
    expect(result).not.toBeNull();
    expect(result!.bpm).toBe(120);
  });

  test("handles unsorted input frames", () => {
    const frames = pulseFrames(120, 12).reverse();
    const result = estimateTempo(frames, 12);
    expect(result).not.toBeNull();
    expect(result!.bpm).toBe(120);
  });

  test("does not mutate its input", () => {
    const frames = pulseFrames(120, 12);
    const snapshot = frames.map((frame) => ({ ...frame }));
    estimateTempo(frames, 12);
    expect(frames).toEqual(snapshot);
  });

  test("clamps negative novelty to zero", () => {
    const frames = pulseFrames(120, 12).map((frame, index) => ({
      time: frame.time,
      novelty: index % 10 === 5 ? -5 : frame.novelty,
    }));
    const result = estimateTempo(frames, 12);
    expect(result).not.toBeNull();
    expect(result!.bpm).toBe(120);
  });
});
