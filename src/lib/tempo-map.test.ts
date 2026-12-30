import { describe, expect, test } from "bun:test";
import { createRng, pick, randFloat, randInt } from "./property-testing";
import {
  beatIndexToTime,
  bpmAt,
  buildBeatTimes,
  buildUniformBeatTimes,
  closestValue,
  compareSavedLoops,
  formatBeatPosition,
  getBarTimes,
  getBeatIndexAtTime,
  mappedBarEnd,
  mappedBarStart,
  moveOnBarMap,
  nearestIndex,
  normalizeTempoMap,
  removeTempoAt,
  setTempoAt,
  shiftBeatTimes,
  snapToBar,
} from "./tempo-map";
import type { Meter, SavedLoop, TempoSegment } from "./types";

const SEED = 0x7e3a01;
const CASES = 250;

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function clampBpm(bpm: number): number {
  return Math.min(300, Math.max(30, bpm));
}

function randomBpm(rng: () => number): number {
  return roundMs(randFloat(rng, 30, 300));
}

function randomNormalizedMap(rng: () => number): TempoSegment[] {
  const count = randInt(rng, 1, 6);
  const segments: TempoSegment[] = [{ startTime: 0, bpm: randomBpm(rng) }];
  for (let index = 1; index < count; index += 1) {
    const previous = segments[index - 1]!;
    segments.push({ startTime: roundMs(previous.startTime + randFloat(rng, 0.25, 20)), bpm: randomBpm(rng) });
  }
  return segments;
}

function randomDirtyValidMap(rng: () => number): TempoSegment[] {
  const count = randInt(rng, 1, 10);
  const starts: number[] = [roundMs(randFloat(rng, 0, 10))];
  for (let index = 1; index < count; index += 1) {
    starts.push(rng() < 0.35 ? pick(rng, starts) : roundMs(randFloat(rng, 0, 40)));
  }
  return starts.map((startTime) => ({
    startTime,
    bpm: rng() < 0.3 ? roundMs(randFloat(rng, 1, 1000)) : randomBpm(rng),
  }));
}

function randomInvalidEntry(rng: () => number): unknown {
  return pick(rng, [
    null,
    undefined,
    "x",
    42,
    [1, 2],
    {},
    { startTime: Number.NaN, bpm: 120 },
    { startTime: Number.POSITIVE_INFINITY, bpm: 120 },
    { startTime: -1, bpm: 120 },
    { startTime: 2, bpm: 0 },
    { startTime: 2, bpm: -5 },
    { startTime: 2, bpm: Number.NaN },
    { startTime: 2, bpm: Number.POSITIVE_INFINITY },
    { startTime: "2", bpm: 120 },
    { startTime: 2, bpm: "120" },
    { bpm: 120 },
    { startTime: 2 },
  ]);
}

function referenceNormalize(entries: TempoSegment[]): TempoSegment[] {
  const byStart = new Map<number, number>();
  for (const entry of entries) byStart.set(entry.startTime, clampBpm(entry.bpm));
  const starts = [...byStart.keys()].sort((left, right) => left - right);
  if (starts.length === 0) return [];
  const first = starts[0]!;
  const result: TempoSegment[] = [{ startTime: 0, bpm: byStart.get(first)! }];
  for (const start of starts.slice(1)) result.push({ startTime: start, bpm: byStart.get(start)! });
  return result;
}

function expectNormalized(map: TempoSegment[]): void {
  if (map.length === 0) return;
  expect(map[0]!.startTime).toBe(0);
  for (let index = 0; index < map.length; index += 1) {
    const segment = map[index]!;
    expect(Number.isFinite(segment.startTime)).toBe(true);
    expect(segment.startTime).toBeGreaterThanOrEqual(0);
    expect(segment.bpm).toBeGreaterThanOrEqual(30);
    expect(segment.bpm).toBeLessThanOrEqual(300);
    if (index > 0) expect(segment.startTime).toBeGreaterThan(map[index - 1]!.startTime);
  }
}

function referenceBpmAt(map: TempoSegment[], time: number, fallback: number | null): number | null {
  if (map.length === 0) return fallback;
  let bpm = map[0]!.bpm;
  for (const segment of map) {
    if (segment.startTime <= time) bpm = segment.bpm;
  }
  return bpm;
}

function expectedSegmentCount(start: number, next: number, duration: number, bpm: number): number {
  const interval = 60 / bpm;
  const inclusive = next > duration;
  const limit = Math.min(next, duration);
  if (start > limit || (!inclusive && start >= limit)) return 0;
  if (inclusive) return Math.floor((limit - start) / interval + 1e-9) + 1;
  return Math.ceil((limit - start) / interval - 1e-9);
}

function expectSegmentPhase(beats: number[], start: number, bpm: number): void {
  const interval = 60 / bpm;
  for (const beat of beats) {
    const steps = Math.round((beat - start) / interval);
    expect(Math.abs(beat - (start + steps * interval))).toBeLessThan(0.0011);
  }
  for (let index = 1; index < beats.length; index += 1) {
    expect(Math.abs(beats[index]! - beats[index - 1]! - interval)).toBeLessThan(0.0016);
  }
}

function expectBeatSequence(map: TempoSegment[], duration: number, offset: number): void {
  const beats = buildBeatTimes(map, duration, offset);
  for (let index = 0; index < beats.length; index += 1) {
    const beat = beats[index]!;
    expect(beat).toBeGreaterThanOrEqual(0);
    expect(beat).toBeLessThanOrEqual(duration + 0.0006);
    expect(Math.abs(beat * 1000 - Math.round(beat * 1000))).toBeLessThan(1e-6);
    if (index > 0) expect(beat).toBeGreaterThan(beats[index - 1]!);
  }
  for (let index = 0; index < map.length; index += 1) {
    const segment = map[index]!;
    const next = map[index + 1]?.startTime ?? Infinity;
    const start = index === 0 ? Math.max(0, offset) : segment.startTime;
    const isLast = next === Infinity || next > duration;
    const upper = isLast ? Infinity : next - 0.0005;
    const inSegment = beats.filter((beat) => beat >= start - 0.0005 && beat < upper);
    expectSegmentPhase(inSegment, start, segment.bpm);
    const expected = expectedSegmentCount(start, next, duration, segment.bpm);
    expect(inSegment.length).toBeLessThanOrEqual(expected);
    expect(expected - inSegment.length).toBeLessThanOrEqual(2);
  }
}

function randomBarTimes(rng: () => number): number[] {
  const count = randInt(rng, 0, 12);
  const times: number[] = [];
  let current = roundMs(randFloat(rng, 0, 3));
  for (let index = 0; index < count; index += 1) {
    times.push(current);
    current = roundMs(current + randFloat(rng, 0.25, 5));
  }
  return times;
}

function referenceNearest(times: number[], target: number): number {
  if (times.length === 0) return -1;
  let best = 0;
  for (let index = 1; index < times.length; index += 1) {
    if (Math.abs(times[index]! - target) < Math.abs(times[best]! - target)) best = index;
  }
  return best;
}

function referenceMoveOnBarMap(times: number[], current: number, bars: number): number | null {
  if (times.length === 0) return null;
  let index = 0;
  for (let candidate = 0; candidate < times.length; candidate += 1) {
    if (times[candidate]! <= current) index = candidate;
  }
  return times[index + bars] ?? null;
}

function randomSetTime(rng: () => number, map: TempoSegment[]): number {
  const roll = rng();
  if (roll < 0.1) return -1;
  if (roll < 0.2) return 0;
  if (roll < 0.5) return pick(rng, map.map((segment) => segment.startTime));
  return roundMs(randFloat(rng, 0.01, 60));
}

function randomSetBpm(rng: () => number): number {
  return rng() < 0.15
    ? pick(rng, [0, -5, Number.NaN, Number.POSITIVE_INFINITY])
    : roundMs(randFloat(rng, 0.5, 500));
}

function randomLoop(rng: () => number): SavedLoop {
  const startBeat = randInt(rng, 0, 40);
  return {
    id: pick(rng, ["a", "b", "c", "loop-1", "loop-2"]),
    startBeat,
    endBeat: startBeat + randInt(rng, 1, 8),
  };
}

describe("tempo-map property simulations", () => {
  test("normalizeTempoMap sorts, dedupes, clamps, drops junk and stays fresh", () => {
    const rng = createRng(SEED);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const valid = randomDirtyValidMap(rng);
      const junk = Array.from({ length: randInt(rng, 0, 4) }, () => randomInvalidEntry(rng));
      const mixed: unknown[] = [...valid, ...junk];
      const snapshot = JSON.stringify(mixed);
      const normalized = normalizeTempoMap(mixed);
      expectNormalized(normalized);
      expect(normalized).toEqual(referenceNormalize(valid));
      expect(normalizeTempoMap(normalized)).toEqual(normalized);
      expect(JSON.stringify(mixed)).toBe(snapshot);
      expect(normalized.every((segment) => !mixed.includes(segment))).toBe(true);
    }
  });

  test("bpmAt is piecewise constant and agrees with a linear scan", () => {
    const rng = createRng(SEED + 1);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const map = randomNormalizedMap(rng);
      const fallback = rng() < 0.2 ? null : randomBpm(rng);
      const time = roundMs(randFloat(rng, -5, 100));
      expect(bpmAt(map, time, fallback)).toBe(referenceBpmAt(map, time, fallback));
      for (let index = 1; index < map.length; index += 1) {
        const boundary = map[index]!.startTime;
        expect(bpmAt(map, boundary, fallback)).toBe(map[index]!.bpm);
        expect(bpmAt(map, boundary - 0.001, fallback)).toBe(map[index - 1]!.bpm);
      }
    }
    expect(bpmAt([], 5, 120)).toBe(120);
    expect(bpmAt([], 5, null)).toBeNull();
    expect(bpmAt([{ startTime: 4, bpm: 90 }, { startTime: 0, bpm: 1000 }], 2, null)).toBe(300);
    expect(bpmAt([{ startTime: 0, bpm: 120 }], -2, null)).toBe(120);
  });

  test("buildBeatTimes is strictly increasing, on phase and within each segment", () => {
    const rng = createRng(SEED + 2);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const map = randomNormalizedMap(rng);
      const duration = roundMs(randFloat(rng, 0, 40));
      const offset = roundMs(randFloat(rng, -1, 3));
      expectBeatSequence(map, duration, offset);
    }
  });

  test("buildBeatTimes matches buildUniformBeatTimes for one segment", () => {
    const rng = createRng(SEED + 3);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const bpm = randomBpm(rng);
      const duration = roundMs(randFloat(rng, 0, 30));
      const offset = roundMs(randFloat(rng, -1, 2));
      const map = [{ startTime: 0, bpm }];
      expect(buildBeatTimes(map, duration, offset)).toEqual(buildUniformBeatTimes(duration, bpm, offset));
    }
  });

  test("getBarTimes keeps every meter-th beat", () => {
    const rng = createRng(SEED + 4);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const map = randomNormalizedMap(rng);
      const beats = buildBeatTimes(map, roundMs(randFloat(rng, 0, 40)), roundMs(randFloat(rng, -1, 2)));
      const meter: Meter = pick(rng, [3, 4] as const);
      const bars = getBarTimes(beats, meter);
      expect(bars).toEqual(beats.filter((_, index) => index % meter === 0));
      expect(bars.length).toBe(Math.ceil(beats.length / meter));
      if (beats.length > 0) expect(bars[0]).toBe(beats[0]!);
    }
    expect(getBarTimes([], 4)).toEqual([]);
    expect(getBarTimes([], 3)).toEqual([]);
  });

  test("snapToBar snaps to the nearest mapped bar or uniform grid", () => {
    const rng = createRng(SEED + 5);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const times = randomBarTimes(rng);
      const time = roundMs(randFloat(rng, -5, 60));
      const meter: Meter = pick(rng, [3, 4] as const);
      const bpm = rng() < 0.15 ? null : randomBpm(rng);
      const offset = roundMs(randFloat(rng, -1, 2));
      const snapped = snapToBar(time, bpm, offset, { barTimes: times, meter });
      expect(snapped).toBeGreaterThanOrEqual(0);
      if (times.length > 0) {
        expect(snapped).toBe(closestValue(times, time)!);
      } else if (bpm) {
        const barDuration = (60 / bpm) * meter;
        const steps = Math.round((snapped - offset) / barDuration);
        if (snapped > 0) {
          expect(Math.abs(snapped - (offset + steps * barDuration))).toBeLessThan(0.0006);
          expect(Math.abs(snapped - time)).toBeLessThanOrEqual(barDuration / 2 + 0.0006);
        }
      } else {
        expect(snapped).toBe(Math.max(0, time));
      }
    }
  });

  test("bar helpers agree with brute-force references", () => {
    const rng = createRng(SEED + 6);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const times = randomBarTimes(rng);
      const target = roundMs(randFloat(rng, -5, 60));
      const bars = randInt(rng, 1, 5);
      const reference = referenceNearest(times, target);
      expect(nearestIndex(times, target)).toBe(reference);
      expect(closestValue(times, target)).toBe(reference >= 0 ? times[reference]! : null);
      expect(mappedBarEnd(times, target, bars)).toBe(reference >= 0 ? times[reference + bars] ?? null : null);
      expect(mappedBarStart(times, target, bars)).toBe(reference >= 0 ? times[reference - bars] ?? null : null);
      const current = roundMs(randFloat(rng, -5, 60));
      expect(moveOnBarMap(times, current, bars)).toBe(referenceMoveOnBarMap(times, current, bars));
    }
    expect(nearestIndex([0, 2, 6], 1)).toBe(0);
    expect(nearestIndex([0, 2, 6], 4)).toBe(1);
    expect(nearestIndex([0, 2, 6], 4.1)).toBe(2);
    expect(nearestIndex([], 5)).toBe(-1);
    expect(closestValue([], 5)).toBeNull();
    expect(mappedBarEnd([], 0, 1)).toBeNull();
    expect(mappedBarStart([], 0, 1)).toBeNull();
    expect(moveOnBarMap([], 0, 1)).toBeNull();
  });

  test("setTempoAt keeps maps normalized, clamped and immutable", () => {
    const rng = createRng(SEED + 7);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const map = randomNormalizedMap(rng);
      const snapshot = JSON.stringify(map);
      const time = randomSetTime(rng, map);
      const bpm = randomSetBpm(rng);
      const result = setTempoAt(map, time, bpm);
      expectNormalized(result);
      expect(JSON.stringify(map)).toBe(snapshot);
      if (!Number.isFinite(time) || !Number.isFinite(bpm) || bpm <= 0) {
        expect(result).toEqual(map);
        continue;
      }
      const expectedBpm = clampBpm(bpm);
      expect(bpmAt(result, Math.max(0, time), null)).toBe(expectedBpm);
      expect(result).toContainEqual({ startTime: Math.max(0, time), bpm: expectedBpm });
      const existing = map.some((segment) => segment.startTime === time);
      expect(result.length).toBe(time <= 0 || existing ? map.length : map.length + 1);
      for (const segment of map) {
        if (segment.startTime === 0 && time <= 0) continue;
        if (segment.startTime === time) continue;
        expect(result).toContainEqual(segment);
      }
    }
  });

  test("removeTempoAt drops non-first segments and round-trips through setTempoAt", () => {
    const rng = createRng(SEED + 8);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const map = randomNormalizedMap(rng);
      const snapshot = JSON.stringify(map);
      const index = rng() < 0.2
        ? pick(rng, [-1, 0, map.length, 1.5, 99])
        : randInt(rng, 1, map.length);
      const result = removeTempoAt(map, index);
      expectNormalized(result);
      expect(JSON.stringify(map)).toBe(snapshot);
      if (!Number.isInteger(index) || index <= 0 || index >= map.length) {
        expect(result).toEqual(map);
        continue;
      }
      const removed = map[index]!;
      expect(result).toEqual(map.filter((_, current) => current !== index));
      expect(result.length).toBe(map.length - 1);
      expect(setTempoAt(result, removed.startTime, removed.bpm)).toEqual(map);
    }
  });

  test("uniform beat helpers, shifts and index conversions match closed forms", () => {
    const rng = createRng(SEED + 9);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const bpm = randomBpm(rng);
      const duration = roundMs(randFloat(rng, 0, 30));
      const offset = roundMs(randFloat(rng, -1, 2));
      const beats = buildUniformBeatTimes(duration, bpm, offset);
      const interval = 60 / bpm;
      for (let index = 0; index < beats.length; index += 1) {
        const beat = beats[index]!;
        expect(beat).toBeGreaterThanOrEqual(0);
        expect(beat).toBeLessThanOrEqual(duration + 0.0005);
        if (index > 0) expect(beat).toBeGreaterThan(beats[index - 1]!);
        expect(Math.abs(beat - (Math.max(0, offset) + index * interval))).toBeLessThan(0.0011);
      }
      const time = roundMs(randFloat(rng, -5, 100));
      expect(getBeatIndexAtTime(time, offset, bpm)).toBe(Math.max(0, Math.round((time - offset) / interval)));
      const beatIndex = randInt(rng, -2, 200);
      expect(beatIndexToTime(beatIndex, beats, offset, bpm))
        .toBe(beats[beatIndex] ?? Math.max(0, offset + beatIndex * interval));
      const delta = roundMs(randFloat(rng, -2, 2));
      const shifted = shiftBeatTimes(beats, delta);
      expect(shifted.length).toBe(beats.length);
      if (delta === 0) expect(shifted).toBe(beats);
      else expect(shifted).toEqual(beats.map((beat) => Math.max(0, beat + delta)));
    }
    const beats = [0, 0.5, 1];
    expect(shiftBeatTimes(beats, 0)).toBe(beats);
  });

  test("saved loop ordering and beat position formatting match references", () => {
    const rng = createRng(SEED + 10);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const loops = Array.from({ length: randInt(rng, 0, 12) }, () => randomLoop(rng));
      const sorted = [...loops].sort(compareSavedLoops);
      for (let index = 1; index < sorted.length; index += 1) {
        expect(compareSavedLoops(sorted[index - 1]!, sorted[index]!)).toBeLessThanOrEqual(0);
      }
      const expected = [...loops].sort((left, right) => (
        left.startBeat - right.startBeat
        || left.endBeat - right.endBeat
        || left.id.localeCompare(right.id)
      ));
      expect(sorted).toEqual(expected);
      const beatIndex = randInt(rng, 0, 500);
      const meter: Meter = pick(rng, [3, 4] as const);
      expect(formatBeatPosition(beatIndex, meter))
        .toBe(`M${Math.floor(beatIndex / meter) + 1} B${(beatIndex % meter) + 1}`);
    }
  });

  test("edge cases: invalid inputs, clamping, dedupe and boundaries", () => {
    expect(normalizeTempoMap([])).toEqual([]);
    expect(normalizeTempoMap(null)).toEqual([]);
    expect(normalizeTempoMap("120")).toEqual([]);
    expect(normalizeTempoMap({ startTime: 0, bpm: 120 })).toEqual([]);
    expect(normalizeTempoMap([
      { startTime: 4, bpm: 90 },
      { startTime: 0, bpm: 120 },
      { startTime: 4, bpm: 150 },
    ])).toEqual([{ startTime: 0, bpm: 120 }, { startTime: 4, bpm: 150 }]);
    expect(normalizeTempoMap([{ startTime: 3, bpm: 10 }, { startTime: 6, bpm: 500 }]))
      .toEqual([{ startTime: 0, bpm: 30 }, { startTime: 6, bpm: 300 }]);
    expect(buildBeatTimes([], 10, 0)).toEqual([]);
    expect(buildBeatTimes([{ startTime: 0, bpm: 120 }], -1, 0)).toEqual([]);
    expect(buildBeatTimes([{ startTime: 0, bpm: 120 }], Number.NaN, 0)).toEqual([]);
    expect(buildBeatTimes([{ startTime: 0, bpm: 120 }], 4, 0)).toEqual([0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4]);
    expect(buildBeatTimes([{ startTime: 0, bpm: 120 }, { startTime: 2, bpm: 60 }], 5, 0))
      .toEqual([0, 0.5, 1, 1.5, 2, 3, 4, 5]);
    expect(buildBeatTimes([{ startTime: 0, bpm: 120 }, { startTime: 1, bpm: 60 }], 4, 1.5))
      .toEqual([1, 2, 3, 4]);
    expect(buildBeatTimes([{ startTime: 0, bpm: 180 }], 2, 0))
      .toEqual([0, 0.333, 0.667, 1, 1.333, 1.667, 2]);
    expect(buildBeatTimes([{ startTime: 0, bpm: 120 }, { startTime: 10, bpm: 60 }], 5, 0))
      .toEqual([0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5]);
    expect(snapToBar(3, null, 0, { barTimes: [], meter: 4 })).toBe(3);
    expect(snapToBar(-3, null, 0, { barTimes: [], meter: 4 })).toBe(0);
    expect(removeTempoAt([], 0)).toEqual([]);
    expect(setTempoAt([], 5, 140)).toEqual([{ startTime: 0, bpm: 140 }]);
    expect(setTempoAt([{ startTime: 0, bpm: 120 }], 0, 500)).toEqual([{ startTime: 0, bpm: 300 }]);
    expect(setTempoAt([{ startTime: 0, bpm: 120 }, { startTime: 2, bpm: 60 }], 2, Number.NaN))
      .toEqual([{ startTime: 0, bpm: 120 }, { startTime: 2, bpm: 60 }]);
  });
});
