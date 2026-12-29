import { describe, expect, test } from "bun:test";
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
import type { TempoSegment } from "./types";

const twoSegments: TempoSegment[] = [
  { startTime: 0, bpm: 120 },
  { startTime: 2, bpm: 60 },
];

const threeSegments: TempoSegment[] = [
  { startTime: 0, bpm: 120 },
  { startTime: 2, bpm: 60 },
  { startTime: 4, bpm: 180 },
];

describe("normalizeTempoMap", () => {
  test("returns an empty map for non-arrays and empty input", () => {
    expect(normalizeTempoMap([])).toEqual([]);
    expect(normalizeTempoMap(null)).toEqual([]);
    expect(normalizeTempoMap(undefined)).toEqual([]);
    expect(normalizeTempoMap("120")).toEqual([]);
    expect(normalizeTempoMap({ startTime: 0, bpm: 120 })).toEqual([]);
    expect(normalizeTempoMap(42)).toEqual([]);
  });

  test("sorts segments ascending by startTime", () => {
    expect(normalizeTempoMap([
      { startTime: 8, bpm: 90 },
      { startTime: 0, bpm: 120 },
      { startTime: 4, bpm: 150 },
    ])).toEqual([
      { startTime: 0, bpm: 120 },
      { startTime: 4, bpm: 150 },
      { startTime: 8, bpm: 90 },
    ]);
  });

  test("clamps bpm to 30..300 while preserving in-range values", () => {
    expect(normalizeTempoMap([
      { startTime: 0, bpm: 10 },
      { startTime: 2, bpm: 30 },
      { startTime: 4, bpm: 300 },
      { startTime: 6, bpm: 500 },
      { startTime: 8, bpm: 29.9 },
      { startTime: 10, bpm: 300.1 },
    ])).toEqual([
      { startTime: 0, bpm: 30 },
      { startTime: 2, bpm: 30 },
      { startTime: 4, bpm: 300 },
      { startTime: 6, bpm: 300 },
      { startTime: 8, bpm: 30 },
      { startTime: 10, bpm: 300 },
    ]);
  });

  test("dedupes equal startTimes keeping the last entry", () => {
    expect(normalizeTempoMap([
      { startTime: 0, bpm: 120 },
      { startTime: 4, bpm: 90 },
      { startTime: 4, bpm: 150 },
    ])).toEqual([
      { startTime: 0, bpm: 120 },
      { startTime: 4, bpm: 150 },
    ]);
    expect(normalizeTempoMap([
      { startTime: 4, bpm: 90 },
      { startTime: 0, bpm: 120 },
      { startTime: 4, bpm: 150 },
    ])).toEqual([
      { startTime: 0, bpm: 120 },
      { startTime: 4, bpm: 150 },
    ]);
  });

  test("forces the first segment to start at zero", () => {
    expect(normalizeTempoMap([
      { startTime: 3, bpm: 110 },
      { startTime: 6, bpm: 150 },
    ])).toEqual([
      { startTime: 0, bpm: 110 },
      { startTime: 6, bpm: 150 },
    ]);
    expect(normalizeTempoMap([{ startTime: 5, bpm: 100 }])).toEqual([{ startTime: 0, bpm: 100 }]);
  });

  test("drops invalid entries", () => {
    expect(normalizeTempoMap([
      { startTime: 0, bpm: 120 },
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
      null,
      undefined,
      "x",
      [1, 2],
    ])).toEqual([{ startTime: 0, bpm: 120 }]);
  });

  test("returns fresh objects without mutating the input", () => {
    const input = [{ startTime: 4, bpm: 90 }, { startTime: 0, bpm: 120 }];
    const snapshot = JSON.parse(JSON.stringify(input));
    const normalized = normalizeTempoMap(input);
    expect(input).toEqual(snapshot);
    expect(normalized[0]).not.toBe(input[1]);
    normalized[0]!.bpm = 200;
    expect(input[1]!.bpm).toBe(120);
  });
});

describe("bpmAt", () => {
  test("returns the fallback when the map is empty", () => {
    expect(bpmAt([], 5, 120)).toBe(120);
    expect(bpmAt([], 5, null)).toBeNull();
  });

  test("returns the single segment bpm at any time", () => {
    expect(bpmAt([{ startTime: 0, bpm: 120 }], 0, null)).toBe(120);
    expect(bpmAt([{ startTime: 0, bpm: 120 }], 100, 90)).toBe(120);
  });

  test("switches bpm at segment boundaries", () => {
    expect(bpmAt(twoSegments, 0, null)).toBe(120);
    expect(bpmAt(twoSegments, 1.99, null)).toBe(120);
    expect(bpmAt(twoSegments, 2, null)).toBe(60);
    expect(bpmAt(twoSegments, 2.01, null)).toBe(60);
    expect(bpmAt(twoSegments, 100, null)).toBe(60);
  });

  test("handles three segments and negative times", () => {
    expect(bpmAt(threeSegments, 0, null)).toBe(120);
    expect(bpmAt(threeSegments, 1.9, null)).toBe(120);
    expect(bpmAt(threeSegments, 2, null)).toBe(60);
    expect(bpmAt(threeSegments, 3.9, null)).toBe(60);
    expect(bpmAt(threeSegments, 4, null)).toBe(180);
    expect(bpmAt(threeSegments, 20, null)).toBe(180);
    expect(bpmAt(twoSegments, -2, null)).toBe(120);
  });

  test("normalizes unsorted and out-of-range maps before lookup", () => {
    expect(bpmAt([{ startTime: 4, bpm: 90 }, { startTime: 0, bpm: 1000 }], 2, null)).toBe(300);
    expect(bpmAt([{ startTime: 4, bpm: 90 }, { startTime: 0, bpm: 1000 }], 5, null)).toBe(90);
  });
});

describe("buildBeatTimes", () => {
  test("returns no beats for an empty map or invalid duration", () => {
    expect(buildBeatTimes([], 10, 0)).toEqual([]);
    expect(buildBeatTimes(twoSegments, -1, 0)).toEqual([]);
    expect(buildBeatTimes(twoSegments, Number.NaN, 0)).toEqual([]);
    expect(buildBeatTimes(twoSegments, Number.POSITIVE_INFINITY, 0)).toEqual([]);
  });

  test("matches buildUniformBeatTimes for a single segment", () => {
    const cases: Array<[number, number, number]> = [
      [4, 120, 0],
      [4, 120, 0.25],
      [2, 60, 0],
      [2, 180, 0],
      [5, 137, 0.1],
      [0, 120, 0],
      [4, 120, 5],
      [4, 120, -0.5],
    ];
    for (const [duration, bpm, offset] of cases) {
      expect(buildBeatTimes([{ startTime: 0, bpm }], duration, offset)).toEqual(buildUniformBeatTimes(duration, bpm, offset));
    }
    expect(buildBeatTimes([{ startTime: 0, bpm: 120 }], 4, 0)).toEqual([0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4]);
    expect(buildBeatTimes([{ startTime: 0, bpm: 120 }], 4, 0.25)).toEqual([0.25, 0.75, 1.25, 1.75,2.25, 2.75, 3.25, 3.75]);
  });

  test("builds beats across two segments with different bpm", () => {
    expect(buildBeatTimes(twoSegments, 5, 0)).toEqual([0, 0.5, 1, 1.5, 2, 3, 4, 5]);
  });

  test("builds beats across three segments with different bpm", () => {
    expect(buildBeatTimes(threeSegments, 5, 0)).toEqual([0, 0.5, 1, 1.5, 2, 3, 4, 4.333, 4.667, 5]);
  });

  test("keeps beat continuity at segment boundaries without duplicates", () => {
    const beats = buildBeatTimes(twoSegments, 5, 0);
    expect(beats.filter((time) => time === 2)).toEqual([2]);
    for (let index = 1; index < beats.length; index += 1) {
      expect(beats[index]!).toBeGreaterThan(beats[index - 1]!);
    }
    expect(buildBeatTimes(twoSegments, 2, 0)).toEqual([0, 0.5, 1, 1.5, 2]);
  });

  test("applies beatOffset only to segment 0", () => {
    expect(buildBeatTimes(twoSegments, 5, 0.25)).toEqual([0.25, 0.75, 1.25, 1.75, 2, 3, 4, 5]);
    expect(buildBeatTimes(twoSegments, 5, 1.75)).toEqual([1.75, 2, 3, 4, 5]);
  });

  test("skips segment 0 when beatOffset is at or past its end", () => {
    expect(buildBeatTimes([{ startTime: 0, bpm: 120 }, { startTime: 1, bpm: 60 }], 4, 1.5)).toEqual([1, 2, 3, 4]);
    expect(buildBeatTimes(twoSegments, 5, 2)).toEqual([2, 3, 4, 5]);
    expect(buildBeatTimes(twoSegments, 5, 3)).toEqual([2, 3, 4, 5]);
  });

  test("clamps negative beatOffset to zero", () => {
    expect(buildBeatTimes(twoSegments, 5, -1)).toEqual([0, 0.5, 1, 1.5, 2, 3, 4, 5]);
  });

  test("ignores segments that start after the duration", () => {
    expect(buildBeatTimes([{ startTime: 0, bpm: 120 }, { startTime: 10, bpm: 60 }], 5, 0))
      .toEqual([0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5]);
  });

  test("normalizes unsorted maps and clamps bpm before building", () => {
    expect(buildBeatTimes([{ startTime: 2, bpm: 60 }, { startTime: 0, bpm: 120 }], 5, 0))
      .toEqual([0, 0.5, 1, 1.5, 2, 3, 4, 5]);
    expect(buildBeatTimes([{ startTime: 0, bpm: 1000 }], 1, 0)).toEqual([0, 0.2, 0.4, 0.6, 0.8, 1]);
    expect(buildBeatTimes([{ startTime: 0, bpm: 10 }], 1, 0)).toEqual([0]);
  });

  test("rounds beat times to milliseconds", () => {
    expect(buildBeatTimes([{ startTime: 0, bpm: 180 }], 2, 0)).toEqual([0, 0.333, 0.667, 1, 1.333, 1.667, 2]);
  });
});

describe("getBarTimes", () => {
  test("returns every meter-th beat for meter 4", () => {
    const beats = buildBeatTimes(twoSegments, 8, 0);
    expect(getBarTimes(beats, 4)).toEqual([0, 2, 6]);
  });

  test("returns every meter-th beat for meter 3", () => {
    const beats = buildBeatTimes(twoSegments, 8, 0);
    expect(getBarTimes(beats, 3)).toEqual([0, 1.5, 4, 7]);
  });

  test("returns an empty array for empty beats", () => {
    expect(getBarTimes([], 4)).toEqual([]);
    expect(getBarTimes([], 3)).toEqual([]);
  });
});

describe("snapToBar", () => {
  const barTimes = [0, 2, 6];

  test("snaps to the nearest mapped bar across a tempo change", () => {
    expect(snapToBar(0, 120, 0, { barTimes: barTimes, meter: 4 })).toBe(0);
    expect(snapToBar(0.9, 120, 0, { barTimes: barTimes, meter: 4 })).toBe(0);
    expect(snapToBar(1, 120, 0, { barTimes: barTimes, meter: 4 })).toBe(0);
    expect(snapToBar(1.1, 120, 0, { barTimes: barTimes, meter: 4 })).toBe(2);
    expect(snapToBar(3.9, 120, 0, { barTimes: barTimes, meter: 4 })).toBe(2);
    expect(snapToBar(4, 120, 0, { barTimes: barTimes, meter: 4 })).toBe(2);
    expect(snapToBar(4.1, 120, 0, { barTimes: barTimes, meter: 4 })).toBe(6);
    expect(snapToBar(100, 120, 0, { barTimes: barTimes, meter: 4 })).toBe(6);
    expect(snapToBar(-5, 120, 0, { barTimes: barTimes, meter: 4 })).toBe(0);
  });

  test("falls back to uniform bar snapping without barTimes", () => {
    expect(snapToBar(1.1, 120, 0, { barTimes: [], meter: 4 })).toBe(2);
    expect(snapToBar(0.9, 120, 0, { barTimes: [], meter: 4 })).toBe(0);
    expect(snapToBar(2.9, 120, 0, { barTimes: [], meter: 4 })).toBe(2);
    expect(snapToBar(3.1, 120, 0, { barTimes: [], meter: 4 })).toBe(4);
    expect(snapToBar(0.6, 120, 0.5, { barTimes: [], meter: 4 })).toBe(0.5);
    expect(snapToBar(2.6, 120, 0.5, { barTimes: [], meter: 4 })).toBe(2.5);
    expect(snapToBar(3.6, 120, 0.5, { barTimes: [], meter: 4 })).toBe(4.5);
    expect(snapToBar(-5, 120, 0, { barTimes: [], meter: 4 })).toBe(0);
  });

  test("clamps to zero when bpm is missing", () => {
    expect(snapToBar(-3, null, 0, { barTimes: [], meter: 4 })).toBe(0);
    expect(snapToBar(3, null, 0, { barTimes: [], meter: 4 })).toBe(3);
  });
});

describe("beat index helpers", () => {
  test("getBeatIndexAtTime rounds to the nearest uniform beat", () => {
    expect(getBeatIndexAtTime(0, 0, 120)).toBe(0);
    expect(getBeatIndexAtTime(0.5, 0, 120)).toBe(1);
    expect(getBeatIndexAtTime(1, 0, 120)).toBe(2);
    expect(getBeatIndexAtTime(0.24, 0, 120)).toBe(0);
    expect(getBeatIndexAtTime(0.26, 0, 120)).toBe(1);
    expect(getBeatIndexAtTime(-1, 0, 120)).toBe(0);
    expect(getBeatIndexAtTime(0.25, 0.25, 120)).toBe(0);
    expect(getBeatIndexAtTime(0.75, 0.25, 120)).toBe(1);
    expect(getBeatIndexAtTime(0.5, 0.25, 120)).toBe(1);
  });

  test("beatIndexToTime prefers mapped beatTimes and falls back to uniform timing", () => {
    const beats = buildBeatTimes(twoSegments, 8, 0);
    expect(beatIndexToTime(0, beats, 0, 120)).toBe(0);
    expect(beatIndexToTime(4, beats, 0, 120)).toBe(2);
    expect(beatIndexToTime(5, beats, 0, 120)).toBe(3);
    expect(beatIndexToTime(7, beats, 0, 120)).toBe(5);
    expect(beatIndexToTime(8, beats, 0, 120)).toBe(6);
    expect(beatIndexToTime(12, beats, 0.25, 60)).toBe(12.25);
    expect(beatIndexToTime(-1, beats, 0, 120)).toBe(0);
    expect(beatIndexToTime(2, [], 0.25, 60)).toBe(2.25);
  });
});

describe("buildUniformBeatTimes", () => {
  test("builds uniform beats with offset and duration bounds", () => {
    expect(buildUniformBeatTimes(4, 120, 0)).toEqual([0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4]);
    expect(buildUniformBeatTimes(4, 120, 0.25)).toEqual([0.25, 0.75, 1.25, 1.75, 2.25, 2.75, 3.25, 3.75]);
    expect(buildUniformBeatTimes(2, 60, 0)).toEqual([0, 1, 2]);
    expect(buildUniformBeatTimes(2, 180, 0)).toEqual([0, 0.333, 0.667, 1, 1.333, 1.667, 2]);
    expect(buildUniformBeatTimes(4, 120, 5)).toEqual([]);
    expect(buildUniformBeatTimes(4, 120, -0.5)).toEqual([0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4]);
  });
});

describe("shiftBeatTimes", () => {
  test("returns the same array when delta is zero", () => {
    const beats = [0, 0.5, 1];
    expect(shiftBeatTimes(beats, 0)).toBe(beats);
  });

  test("shifts all beats and clamps at zero", () => {
    expect(shiftBeatTimes([0, 0.5, 1], 0.25)).toEqual([0.25, 0.75, 1.25]);
    expect(shiftBeatTimes([0, 0.5, 1], -0.5)).toEqual([0, 0, 0.5]);
  });

  test("shifting beatOffset with a map only changes segment 0 phase", () => {
    const base = buildBeatTimes(twoSegments, 5, 0);
    const shiftedOffset = buildBeatTimes(twoSegments, 5, 0.25);
    expect(base).toEqual([0, 0.5, 1, 1.5, 2, 3, 4, 5]);
    expect(shiftedOffset).toEqual([0.25, 0.75, 1.25, 1.75, 2, 3, 4, 5]);
    expect(shiftedOffset.filter((time) => time >= 2)).toEqual(base.filter((time) => time >= 2));
    expect(shiftBeatTimes(base, 0.25)).toEqual([0.25, 0.75, 1.25, 1.75, 2.25, 3.25, 4.25, 5.25]);
  });
});

describe("mapped bar helpers", () => {
  const barTimes = [0, 2, 6];

  test("mappedBarEnd walks forward across a tempo change", () => {
    expect(mappedBarEnd(barTimes, 0, 1)).toBe(2);
    expect(mappedBarEnd(barTimes, 0, 2)).toBe(6);
    expect(mappedBarEnd(barTimes, 2, 1)).toBe(6);
    expect(mappedBarEnd(barTimes, 6, 1)).toBeNull();
    expect(mappedBarEnd(barTimes, 2, 5)).toBeNull();
    expect(mappedBarEnd([], 0, 1)).toBeNull();
  });

  test("mappedBarStart walks backward across a tempo change", () => {
    expect(mappedBarStart(barTimes, 6, 1)).toBe(2);
    expect(mappedBarStart(barTimes, 6, 2)).toBe(0);
    expect(mappedBarStart(barTimes, 2, 1)).toBe(0);
    expect(mappedBarStart(barTimes, 0, 1)).toBeNull();
    expect(mappedBarStart(barTimes, 6, 5)).toBeNull();
    expect(mappedBarStart([], 0, 1)).toBeNull();
  });

  test("moveOnBarMap moves relative to the bar containing current", () => {
    expect(moveOnBarMap(barTimes, 0, 1)).toBe(2);
    expect(moveOnBarMap(barTimes, 1.9, 1)).toBe(2);
    expect(moveOnBarMap(barTimes, 2, 1)).toBe(6);
    expect(moveOnBarMap(barTimes, 5.9, 1)).toBe(6);
    expect(moveOnBarMap(barTimes, 6, 1)).toBeNull();
    expect(moveOnBarMap(barTimes, 0, 2)).toBe(6);
    expect(moveOnBarMap(barTimes, 2, 2)).toBeNull();
    expect(moveOnBarMap(barTimes, 100, 1)).toBeNull();
    expect(moveOnBarMap([], 0, 1)).toBeNull();
  });

  test("bar helpers work with meter 3 across a tempo change", () => {
    const bars = getBarTimes(buildBeatTimes(twoSegments, 8, 0), 3);
    expect(bars).toEqual([0, 1.5, 4, 7]);
    expect(mappedBarEnd(bars, 1.5, 1)).toBe(4);
    expect(mappedBarStart(bars, 4, 1)).toBe(1.5);
    expect(moveOnBarMap(bars, 1.5, 1)).toBe(4);
    expect(moveOnBarMap(bars, 4, 1)).toBe(7);
  });
});

describe("nearestIndex and closestValue", () => {
  test("returns -1 and null for empty arrays", () => {
    expect(nearestIndex([], 5)).toBe(-1);
    expect(closestValue([], 5)).toBeNull();
  });

  test("finds the nearest index, preferring the earlier entry on ties", () => {
    const times = [0, 2, 6];
    expect(nearestIndex(times, 0)).toBe(0);
    expect(nearestIndex(times, 1)).toBe(0);
    expect(nearestIndex(times, 1.1)).toBe(1);
    expect(nearestIndex(times, 3.9)).toBe(1);
    expect(nearestIndex(times, 4)).toBe(1);
    expect(nearestIndex(times, 4.1)).toBe(2);
    expect(nearestIndex(times, 100)).toBe(2);
    expect(nearestIndex(times, -5)).toBe(0);
    expect(nearestIndex([5], 0)).toBe(0);
    expect(nearestIndex([5], 10)).toBe(0);
  });

  test("closestValue returns the nearest time", () => {
    const times = [0, 2, 6];
    expect(closestValue(times, 1)).toBe(0);
    expect(closestValue(times, 1.1)).toBe(2);
    expect(closestValue(times, 4.1)).toBe(6);
    expect(closestValue(times, -5)).toBe(0);
  });
});

describe("compareSavedLoops and formatBeatPosition", () => {
  test("sorts saved loops by startBeat, endBeat, then id", () => {
    const loops = [
      { id: "b", startBeat: 0, endBeat: 4 },
      { id: "a", startBeat: 0, endBeat: 4 },
      { id: "c", startBeat: 0, endBeat: 2 },
      { id: "d", startBeat: 4, endBeat: 8 },
    ];
    expect([...loops].sort(compareSavedLoops).map((loop) => loop.id)).toEqual(["c", "a", "b", "d"]);
    expect(compareSavedLoops({ id: "a", startBeat: 0, endBeat: 4 }, { id: "b", startBeat: 0, endBeat: 4 })).toBeLessThan(0);
  });

  test("formats beat positions for meter 4 and meter 3", () => {
    expect(formatBeatPosition(0, 4)).toBe("M1 B1");
    expect(formatBeatPosition(1, 4)).toBe("M1 B2");
    expect(formatBeatPosition(3, 4)).toBe("M1 B4");
    expect(formatBeatPosition(4, 4)).toBe("M2 B1");
    expect(formatBeatPosition(7, 4)).toBe("M2 B4");
    expect(formatBeatPosition(8, 4)).toBe("M3 B1");
    expect(formatBeatPosition(0, 3)).toBe("M1 B1");
    expect(formatBeatPosition(2, 3)).toBe("M1 B3");
    expect(formatBeatPosition(3, 3)).toBe("M2 B1");
    expect(formatBeatPosition(5, 3)).toBe("M2 B3");
    expect(formatBeatPosition(6, 3)).toBe("M3 B1");
  });
});

describe("setTempoAt", () => {
  test("creates the first segment for an empty map", () => {
    expect(setTempoAt([], 0, 120)).toEqual([{ startTime: 0, bpm: 120 }]);
    expect(setTempoAt([], 5, 140)).toEqual([{ startTime: 0, bpm: 140 }]);
  });

  test("replaces the first segment when time is zero or negative", () => {
    expect(setTempoAt([{ startTime: 0, bpm: 120 }], 0, 140)).toEqual([{ startTime: 0, bpm: 140 }]);
    expect(setTempoAt(twoSegments, 0, 140)).toEqual([{ startTime: 0, bpm: 140 }, { startTime: 2, bpm: 60 }]);
    expect(setTempoAt(twoSegments, -2, 140)).toEqual([{ startTime: 0, bpm: 140 }, { startTime: 2, bpm: 60 }]);
  });

  test("replaces an existing segment at the same time", () => {
    expect(setTempoAt(twoSegments, 2, 150)).toEqual([{ startTime: 0, bpm: 120 }, { startTime: 2, bpm: 150 }]);
    expect(setTempoAt([{ startTime: 0, bpm: 120 }, { startTime: 2, bpm: 60 }, { startTime: 2, bpm: 80 }], 2, 150))
      .toEqual([{ startTime: 0, bpm: 120 }, { startTime: 2, bpm: 150 }]);
  });

  test("inserts a new segment in sorted order", () => {
    expect(setTempoAt(twoSegments, 1, 150)).toEqual([
      { startTime: 0, bpm: 120 },
      { startTime: 1, bpm: 150 },
      { startTime: 2, bpm: 60 },
    ]);
    expect(setTempoAt(twoSegments, 8, 150)).toEqual([
      { startTime: 0, bpm: 120 },
      { startTime: 2, bpm: 60 },
      { startTime: 8, bpm: 150 },
    ]);
  });

  test("clamps bpm to 30..300", () => {
    expect(setTempoAt([{ startTime: 0, bpm: 120 }], 0, 10)).toEqual([{ startTime: 0, bpm: 30 }]);
    expect(setTempoAt([{ startTime: 0, bpm: 120 }], 0, 500)).toEqual([{ startTime: 0, bpm: 300 }]);
    expect(setTempoAt(twoSegments, 2, 29)).toEqual([{ startTime: 0, bpm: 120 }, { startTime: 2, bpm: 30 }]);
  });

  test("ignores invalid bpm or time", () => {
    expect(setTempoAt(twoSegments, 2, 0)).toEqual(twoSegments);
    expect(setTempoAt(twoSegments, 2, -10)).toEqual(twoSegments);
    expect(setTempoAt(twoSegments, 2, Number.NaN)).toEqual(twoSegments);
    expect(setTempoAt(twoSegments, 2, Number.POSITIVE_INFINITY)).toEqual(twoSegments);
    expect(setTempoAt(twoSegments, Number.NaN, 150)).toEqual(twoSegments);
    expect(setTempoAt(twoSegments, Number.POSITIVE_INFINITY, 150)).toEqual(twoSegments);
  });

  test("normalizes unsorted input and does not mutate it", () => {
    const input = [{ startTime: 4, bpm: 90 }, { startTime: 0, bpm: 120 }];
    const snapshot = JSON.parse(JSON.stringify(input));
    expect(setTempoAt(input, 2, 150)).toEqual([
      { startTime: 0, bpm: 120 },
      { startTime: 2, bpm: 150 },
      { startTime: 4, bpm: 90 },
    ]);
    expect(input).toEqual(snapshot);
  });
});

describe("removeTempoAt", () => {
  test("never removes the first segment", () => {
    expect(removeTempoAt(twoSegments, 0)).toEqual(twoSegments);
    expect(removeTempoAt([{ startTime: 0, bpm: 120 }], 0)).toEqual([{ startTime: 0, bpm: 120 }]);
  });

  test("removes a non-first segment", () => {
    expect(removeTempoAt(twoSegments, 1)).toEqual([{ startTime: 0, bpm: 120 }]);
    expect(removeTempoAt(threeSegments, 1)).toEqual([
      { startTime: 0, bpm: 120 },
      { startTime: 4, bpm: 180 },
    ]);
    expect(removeTempoAt(threeSegments, 2)).toEqual([
      { startTime: 0, bpm: 120 },
      { startTime: 2, bpm: 60 },
    ]);
  });

  test("ignores out-of-range and non-integer indices", () => {
    expect(removeTempoAt(twoSegments, 2)).toEqual(twoSegments);
    expect(removeTempoAt(twoSegments, 5)).toEqual(twoSegments);
    expect(removeTempoAt(twoSegments, -1)).toEqual(twoSegments);
    expect(removeTempoAt(twoSegments, 1.5)).toEqual(twoSegments);
    expect(removeTempoAt([], 0)).toEqual([]);
    expect(removeTempoAt([], 1)).toEqual([]);
  });

  test("normalizes unsorted input and does not mutate it", () => {
    const input = [{ startTime: 8, bpm: 150 }, { startTime: 0, bpm: 120 }, { startTime: 4, bpm: 90 }];
    const snapshot = JSON.parse(JSON.stringify(input));
    expect(removeTempoAt(input, 1)).toEqual([
      { startTime: 0, bpm: 120 },
      { startTime: 8, bpm: 150 },
    ]);
    expect(input).toEqual(snapshot);
  });
});
