import { describe, expect, test } from "bun:test";
import { loadConfig, saveConfig } from "./config-store";
import { createRng, MemoryStorage, pick, randFloat, randInt } from "./property-testing";
import { normalizeTempoMap } from "./tempo-map";
import { DEFAULT_CONFIG, type PracticeConfig, type SavedLoop, type TempoSegment } from "./types";

const SEED = 0xc0f1e5;
const CASES = 250;

const INVALID_FIELDS: Record<string, unknown[]> = {
  meter: [0, 2, 5, "4", null],
  bpm: [0, -10, "120", true, undefined],
  beatOffset: [null, "0", Number.NaN, undefined],
  beatTimes: ["x", {}, null, 5],
  barTimes: ["x", {}, null, 5],
  tempoMap: ["120", {}, null, 5],
  mirrored: ["true", 1, null, 0],
  loopStart: ["1", true, undefined],
  loopEnd: ["1", true, undefined],
  savedLoops: ["x", {}, null, 5],
};

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function randomTime(rng: () => number): number {
  return roundMs(randFloat(rng, 0, 300));
}

function randomTempoMap(rng: () => number): TempoSegment[] {
  const count = randInt(rng, 0, 6);
  const map: TempoSegment[] = [];
  let start = 0;
  for (let index = 0; index < count; index += 1) {
    if (index > 0) start = roundMs(start + randFloat(rng, 0.25, 30));
    map.push({ startTime: start, bpm: roundMs(randFloat(rng, 30, 300)) });
  }
  return map;
}

function randomLoops(rng: () => number): SavedLoop[] {
  const count = randInt(rng, 0, 5);
  const loops: SavedLoop[] = [];
  for (let index = 0; index < count; index += 1) {
    const startBeat = randInt(rng, 0, 32);
    loops.push({ id: `loop-${index}-${randInt(rng, 0, 99)}`, startBeat, endBeat: startBeat + randInt(rng, 1, 8) });
  }
  return loops;
}

function randomValidConfig(rng: () => number): PracticeConfig {
  return {
    meter: pick(rng, [3, 4] as const),
    bpm: rng() < 0.25 ? null : roundMs(randFloat(rng, 1, 300)),
    beatOffset: roundMs(randFloat(rng, -2, 2)),
    beatTimes: Array.from({ length: randInt(rng, 0, 12) }, () => randomTime(rng)),
    barTimes: Array.from({ length: randInt(rng, 0, 8) }, () => randomTime(rng)),
    tempoMap: randomTempoMap(rng),
    mirrored: rng() < 0.5,
    loopStart: rng() < 0.4 ? null : roundMs(randFloat(rng, 0, 60)),
    loopEnd: rng() < 0.4 ? null : roundMs(randFloat(rng, 0, 60)),
    savedLoops: randomLoops(rng),
  };
}

function randomJsonValue(rng: () => number, depth = 0): unknown {
  const roll = rng();
  if (depth < 2 && roll < 0.15) {
    return Array.from({ length: randInt(rng, 0, 4) }, () => randomJsonValue(rng, depth + 1));
  }
  if (depth < 2 && roll < 0.3) {
    const object: Record<string, unknown> = {};
    for (let index = 0; index < randInt(rng, 0, 5); index += 1) {
      const key = pick(rng, [
        "meter", "bpm", "beatOffset", "beatTimes", "barTimes", "tempoMap",
        "mirrored", "loopStart", "loopEnd", "savedLoops", "extra",
      ]);
      object[key] = randomJsonValue(rng, depth + 1);
    }
    return object;
  }
  return pick(rng, [null, true, false, 0, -1, 0.5, 3, 4, 5, 120, "120", "x", Number.NaN, Number.POSITIVE_INFINITY]);
}

function corruptConfig(rng: () => number): Record<string, unknown> {
  const config = { ...randomValidConfig(rng) } as Record<string, unknown>;
  const field = pick(rng, Object.keys(INVALID_FIELDS));
  config[field] = pick(rng, INVALID_FIELDS[field]!);
  return config;
}

function randomDirtyTimes(rng: () => number): unknown[] {
  return Array.from({ length: randInt(rng, 0, 8) }, () => pick(rng, [
    0, randomTime(rng), -1, -0.5, "2", null, Number.NaN, Number.POSITIVE_INFINITY, true, {},
  ]));
}

function randomDirtyTempoMap(rng: () => number): unknown[] {
  const entries: unknown[] = [];
  for (let index = 0; index < randInt(rng, 0, 6); index += 1) {
    if (rng() < 0.25) {
      entries.push(pick(rng, [
        null, "x", { startTime: -1, bpm: 120 }, { startTime: 2, bpm: 0 },
        { startTime: 2, bpm: "120" }, { startTime: Number.NaN, bpm: 120 },
      ]));
    } else {
      entries.push({ startTime: roundMs(randFloat(rng, 0, 30)), bpm: roundMs(randFloat(rng, 1, 500)) });
    }
  }
  return entries;
}

function randomDirtyLoops(rng: () => number): { raw: unknown[]; expected: SavedLoop[] } {
  const raw: unknown[] = [];
  const expected: SavedLoop[] = [];
  for (let index = 0; index < randInt(rng, 0, 6); index += 1) {
    if (rng() < 0.5) {
      const startBeat = randInt(rng, 0, 16);
      const loop = { id: `loop-${index}`, startBeat, endBeat: startBeat + randInt(rng, 1, 8), extra: rng() < 0.5 ? true : "x" };
      raw.push(loop);
      expected.push({ id: loop.id, startBeat: loop.startBeat, endBeat: loop.endBeat });
    } else {
      raw.push(pick(rng, [
        null, "nope",
        { id: "equal", startBeat: 4, endBeat: 4 },
        { id: "reversed", startBeat: 8, endBeat: 4 },
        { id: "negative", startBeat: -1, endBeat: 4 },
        { id: "fractional", startBeat: 0.5, endBeat: 4 },
        { id: "fractional-end", startBeat: 0, endBeat: 1.5 },
        { startBeat: 0, endBeat: 4 },
      ]));
    }
  }
  return { raw, expected };
}

function expectNormalizedMap(map: TempoSegment[]): void {
  if (map.length === 0) return;
  expect(map[0]!.startTime).toBe(0);
  for (let index = 0; index < map.length; index += 1) {
    const segment = map[index]!;
    expect(segment.bpm).toBeGreaterThanOrEqual(30);
    expect(segment.bpm).toBeLessThanOrEqual(300);
    if (index > 0) expect(segment.startTime).toBeGreaterThan(map[index - 1]!.startTime);
  }
}

function expectValidConfig(config: PracticeConfig): void {
  expect([3, 4]).toContain(config.meter);
  expect(config.bpm === null || (Number.isFinite(config.bpm) && config.bpm > 0)).toBe(true);
  expect(Number.isFinite(config.beatOffset)).toBe(true);
  expect(typeof config.mirrored).toBe("boolean");
  expect(config.loopStart === null || Number.isFinite(config.loopStart)).toBe(true);
  expect(config.loopEnd === null || Number.isFinite(config.loopEnd)).toBe(true);
  for (const list of [config.beatTimes, config.barTimes]) {
    for (const time of list) {
      expect(Number.isFinite(time)).toBe(true);
      expect(time).toBeGreaterThanOrEqual(0);
    }
  }
  expectNormalizedMap(config.tempoMap);
  for (const loop of config.savedLoops) {
    expect(typeof loop.id).toBe("string");
    expect(Number.isInteger(loop.startBeat)).toBe(true);
    expect(Number.isInteger(loop.endBeat)).toBe(true);
    expect(loop.startBeat).toBeGreaterThanOrEqual(0);
    expect(loop.endBeat).toBeGreaterThan(loop.startBeat);
    expect(Object.keys(loop).sort()).toEqual(["endBeat", "id", "startBeat"]);
  }
}

describe("config-store property simulations", () => {
  test("round-trips random valid configs through save and load", () => {
    const rng = createRng(SEED);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const storage = new MemoryStorage();
      const config = randomValidConfig(rng);
      saveConfig("key", config, storage);
      expect(loadConfig("key", undefined, storage)).toEqual(config);
      expect(JSON.parse(storage.getItem("key") ?? "null")).toEqual(config);
    }
  });

  test("always yields a valid config for corrupt or JSON-ish input", () => {
    const rng = createRng(SEED + 1);
    const rawStrings = ["{not json", "", "null", "[]", "\"string\"", "42", "true", "undefined", "{", "[1,2,3]"];
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const storage = new MemoryStorage();
      const value = randomJsonValue(rng);
      storage.items.set("key", JSON.stringify(value));
      const loaded = loadConfig("key", undefined, storage);
      expectValidConfig(loaded);
    }
    for (const raw of rawStrings) {
      const storage = new MemoryStorage();
      storage.items.set("key", raw);
      expect(loadConfig("key", undefined, storage)).toEqual(DEFAULT_CONFIG);
    }
  });

  test("rejects configs with one corrupted required or optional field", () => {
    const rng = createRng(SEED + 2);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const storage = new MemoryStorage();
      storage.items.set("key", JSON.stringify(corruptConfig(rng)));
      expect(loadConfig("key", undefined, storage)).toEqual(DEFAULT_CONFIG);
    }
  });

  test("normalizes stored beatTimes, barTimes, tempoMap and savedLoops", () => {
    const rng = createRng(SEED + 3);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const base = randomValidConfig(rng);
      const rawBeatTimes = randomDirtyTimes(rng);
      const rawBarTimes = randomDirtyTimes(rng);
      const rawTempoMap = randomDirtyTempoMap(rng);
      const loops = randomDirtyLoops(rng);
      const stored = {
        ...base,
        beatTimes: rawBeatTimes,
        barTimes: rawBarTimes,
        tempoMap: rawTempoMap,
        savedLoops: loops.raw,
      };
      const storage = new MemoryStorage();
      storage.items.set("key", JSON.stringify(stored));
      const loaded = loadConfig("key", undefined, storage);
      expect(loaded.meter).toBe(base.meter);
      expect(loaded.bpm).toBe(base.bpm);
      expect(loaded.beatOffset).toBe(base.beatOffset);
      expect(loaded.mirrored).toBe(base.mirrored);
      expect(loaded.loopStart).toBe(base.loopStart);
      expect(loaded.loopEnd).toBe(base.loopEnd);
      expect(loaded.beatTimes).toEqual(rawBeatTimes.filter((time): time is number => (
        typeof time === "number" && Number.isFinite(time) && time >= 0
      )));
      expect(loaded.barTimes).toEqual(rawBarTimes.filter((time): time is number => (
        typeof time === "number" && Number.isFinite(time) && time >= 0
      )));
      expect(loaded.tempoMap).toEqual(normalizeTempoMap(rawTempoMap));
      expect(loaded.savedLoops).toEqual(loops.expected);
    }
  });

  test("migrates from the legacy key and prefers the current key", () => {
    const rng = createRng(SEED + 4);
    for (let caseIndex = 0; caseIndex < 100; caseIndex += 1) {
      const legacy = randomValidConfig(rng);
      const current = randomValidConfig(rng);
      const storage = new MemoryStorage();
      storage.items.set("eightcount:v1:abc", JSON.stringify(legacy));
      expect(loadConfig("choreo-viewer:v1:abc", "eightcount:v1:abc", storage)).toEqual(legacy);
      expect(loadConfig("choreo-viewer:v1:abc", undefined, storage)).toEqual(DEFAULT_CONFIG);
      saveConfig("choreo-viewer:v1:abc", current, storage);
      expect(loadConfig("choreo-viewer:v1:abc", "eightcount:v1:abc", storage)).toEqual(current);
    }
  });

  test("returns fresh defaults and survives failing or missing storage", () => {
    const storage = new MemoryStorage();
    const first = loadConfig("missing", undefined, storage);
    first.beatTimes.push(1);
    first.savedLoops.push({ id: "x", startBeat: 0, endBeat: 4 });
    first.tempoMap.push({ startTime: 0, bpm: 120 });
    const second = loadConfig("missing", undefined, storage);
    expect(second.beatTimes).toEqual([]);
    expect(second.savedLoops).toEqual([]);
    expect(second.tempoMap).toEqual([]);
    expect(DEFAULT_CONFIG.beatTimes).toEqual([]);
    expect(DEFAULT_CONFIG.savedLoops).toEqual([]);
    expect(DEFAULT_CONFIG.tempoMap).toEqual([]);
    const failing = new MemoryStorage();
    failing.failing = true;
    expect(loadConfig("key", undefined, failing)).toEqual(DEFAULT_CONFIG);
    expect(loadConfig("key", undefined, null)).toEqual(DEFAULT_CONFIG);
    expect(() => saveConfig("key", DEFAULT_CONFIG, failing)).not.toThrow();
    expect(() => saveConfig("key", DEFAULT_CONFIG, null)).not.toThrow();
  });

  test("uses the global localStorage when present and tolerates its absence", () => {
    const original = globalThis.localStorage;
    try {
      const storage = new MemoryStorage();
      const config = { ...DEFAULT_CONFIG, bpm: 111 };
      saveConfig("key", config, storage);
      Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
      expect(loadConfig("key")).toEqual(config);
      Object.defineProperty(globalThis, "localStorage", { value: undefined, configurable: true, writable: true });
      expect(loadConfig("key")).toEqual(DEFAULT_CONFIG);
      expect(() => saveConfig("key", config)).not.toThrow();
    } finally {
      Object.defineProperty(globalThis, "localStorage", { value: original, configurable: true, writable: true });
    }
  });
});
