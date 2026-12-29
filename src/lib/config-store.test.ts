import { describe, expect, test } from "bun:test";
import { loadConfig, saveConfig, type ConfigStorage } from "./config-store";
import { DEFAULT_CONFIG, type PracticeConfig } from "./types";

class MemoryStorage implements ConfigStorage {
  items = new Map<string, string>();
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
}

const failingStorage: ConfigStorage = {
  getItem() {
    throw new Error("SecurityError");
  },
  setItem() {
    throw new Error("QuotaExceededError");
  },
};

function validConfig(overrides: Partial<PracticeConfig> = {}): PracticeConfig {
  return { ...DEFAULT_CONFIG, ...overrides };
}

function stored(value: unknown): MemoryStorage {
  const storage = new MemoryStorage();
  storage.items.set("key", JSON.stringify(value));
  return storage;
}

describe("loadConfig", () => {
  test("returns defaults when nothing is stored", () => {
    expect(loadConfig("key", undefined, new MemoryStorage())).toEqual(DEFAULT_CONFIG);
  });

  test("returns fresh defaults so callers cannot mutate shared state", () => {
    const storage = new MemoryStorage();
    const first = loadConfig("missing", undefined, storage);
    first.beatTimes.push(1);
    first.savedLoops.push({ id: "x", startBeat: 0, endBeat: 4 });
    const second = loadConfig("missing", undefined, storage);
    expect(second.beatTimes).toEqual([]);
    expect(second.savedLoops).toEqual([]);
    expect(DEFAULT_CONFIG.beatTimes).toEqual([]);
    expect(DEFAULT_CONFIG.savedLoops).toEqual([]);
  });

  test("returns defaults for corrupt JSON", () => {
    const storage = new MemoryStorage();
    storage.items.set("key", "{not json");
    expect(loadConfig("key", undefined, storage)).toEqual(DEFAULT_CONFIG);
  });

  test("migrates from the legacy key when the current key is absent", () => {
    const storage = new MemoryStorage();
    storage.items.set("eightcount:v1:abc", JSON.stringify(validConfig({ bpm: 120 })));
    expect(loadConfig("choreo-viewer:v1:abc", "eightcount:v1:abc", storage).bpm).toBe(120);
  });

  test("prefers the current key over the legacy key", () => {
    const storage = new MemoryStorage();
    storage.items.set("current", JSON.stringify(validConfig({ bpm: 90 })));
    storage.items.set("legacy", JSON.stringify(validConfig({ bpm: 140 })));
    expect(loadConfig("current", "legacy", storage).bpm).toBe(90);
  });

  test("round-trips a saved config", () => {
    const storage = new MemoryStorage();
    const config = validConfig({
      meter: 3,
      bpm: 132,
      beatOffset: 0.25,
      beatTimes: [0.5, 1, 1.5],
      barTimes: [0.5],
      mirrored: true,
      loopStart: 1,
      loopEnd: 3,
      savedLoops: [{ id: "loop-1", startBeat: 0, endBeat: 4 }],
    });
    saveConfig("key", config, storage);
    expect(loadConfig("key", undefined, storage)).toEqual(config);
  });

  test("falls back when required fields are missing or invalid", () => {
    expect(loadConfig("key", undefined, stored({ meter: 5, bpm: null, beatOffset: 0 }))).toEqual(DEFAULT_CONFIG);
    expect(loadConfig("key", undefined, stored({ meter: 4, bpm: null, beatOffset: null }))).toEqual(DEFAULT_CONFIG);
    expect(loadConfig("key", undefined, stored([]))).toEqual(DEFAULT_CONFIG);
    expect(loadConfig("key", undefined, stored("string"))).toEqual(DEFAULT_CONFIG);
    expect(loadConfig("key", undefined, stored(null))).toEqual(DEFAULT_CONFIG);
  });

  test("rejects non-finite numeric fields", () => {
    const base = { meter: 4, bpm: null, beatOffset: 0, loopStart: null, loopEnd: null };
    for (const field of ["bpm", "beatOffset", "loopStart", "loopEnd"]) {
      const storage = new MemoryStorage();
      storage.items.set("key", JSON.stringify({ ...base, [field]: 1e999 }));
      expect(loadConfig("key", undefined, storage)).toEqual(DEFAULT_CONFIG);
    }
  });

  test("rejects non-positive bpm", () => {
    expect(loadConfig("key", undefined, stored(validConfig({ bpm: 0 })))).toEqual(DEFAULT_CONFIG);
    expect(loadConfig("key", undefined, stored(validConfig({ bpm: -10 })))).toEqual(DEFAULT_CONFIG);
  });

  test("keeps only finite non-negative beat and bar times", () => {
    const storage = stored({
      ...validConfig(),
      beatTimes: [0, 1.5, -1, "2", null, 3],
      barTimes: [0.25, -0.5, "x"],
    });
    const loaded = loadConfig("key", undefined, storage);
    expect(loaded.beatTimes).toEqual([0, 1.5, 3]);
    expect(loaded.barTimes).toEqual([0.25]);
  });

  test("drops malformed saved loops and normalizes valid ones", () => {
    const storage = stored({
      ...validConfig(),
      savedLoops: [
        { id: "ok", startBeat: 0, endBeat: 4, extra: true },
        { id: "equal", startBeat: 4, endBeat: 4 },
        { id: "reversed", startBeat: 8, endBeat: 4 },
        { id: "negative", startBeat: -1, endBeat: 4 },
        { id: "fractional", startBeat: 0.5, endBeat: 4 },
        { startBeat: 0, endBeat: 4 },
        null,
        "nope",
      ],
    });
    expect(loadConfig("key", undefined, storage).savedLoops).toEqual([{ id: "ok", startBeat: 0, endBeat: 4 }]);
  });

  test("defaults optional arrays when omitted", () => {
    const storage = stored({ meter: 4, bpm: 100, beatOffset: 0, loopStart: null, loopEnd: null });
    const loaded = loadConfig("key", undefined, storage);
    expect(loaded.beatTimes).toEqual([]);
    expect(loaded.barTimes).toEqual([]);
    expect(loaded.savedLoops).toEqual([]);
    expect(loaded.mirrored).toBe(false);
  });

  test("survives throwing or unavailable storage", () => {
    expect(loadConfig("key", undefined, failingStorage)).toEqual(DEFAULT_CONFIG);
    expect(loadConfig("key", undefined, null)).toEqual(DEFAULT_CONFIG);
    expect(() => saveConfig("key", DEFAULT_CONFIG, failingStorage)).not.toThrow();
    expect(() => saveConfig("key", DEFAULT_CONFIG, null)).not.toThrow();
  });

  test("uses the global localStorage by default when available", () => {
    const original = globalThis.localStorage;
    try {
      const storage = new MemoryStorage();
      storage.items.set("key", JSON.stringify(validConfig({ bpm: 111 })));
      Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
      expect(loadConfig("key").bpm).toBe(111);
    } finally {
      Object.defineProperty(globalThis, "localStorage", { value: original, configurable: true, writable: true });
    }
  });

  test("survives an unavailable global localStorage", () => {
    const original = globalThis.localStorage;
    try {
      Object.defineProperty(globalThis, "localStorage", { value: undefined, configurable: true, writable: true });
      expect(loadConfig("key")).toEqual(DEFAULT_CONFIG);
      expect(() => saveConfig("key", DEFAULT_CONFIG)).not.toThrow();
    } finally {
      Object.defineProperty(globalThis, "localStorage", { value: original, configurable: true, writable: true });
    }
  });
});
