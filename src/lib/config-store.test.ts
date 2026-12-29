import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { loadConfig, saveConfig } from "./config-store";
import { DEFAULT_CONFIG, type PracticeConfig } from "./types";

class MemoryStorage {
  private items = new Map<string, string>();
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
  removeItem(key: string): void {
    this.items.delete(key);
  }
  clear(): void {
    this.items.clear();
  }
}

const originalLocalStorage = globalThis.localStorage;
let storage: MemoryStorage;

beforeEach(() => {
  storage = new MemoryStorage();
  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  Object.defineProperty(globalThis, "localStorage", {
    value: originalLocalStorage,
    configurable: true,
    writable: true,
  });
});

function validConfig(overrides: Partial<PracticeConfig> = {}): PracticeConfig {
  return { ...DEFAULT_CONFIG, ...overrides };
}

describe("loadConfig", () => {
  test("returns defaults when nothing is stored", () => {
    expect(loadConfig("key")).toEqual(DEFAULT_CONFIG);
  });

  test("returns fresh defaults so callers cannot mutate shared state", () => {
    const first = loadConfig("missing");
    first.beatTimes.push(1);
    first.savedLoops.push({ id: "x", startBeat: 0, endBeat: 4 });
    const second = loadConfig("missing");
    expect(second.beatTimes).toEqual([]);
    expect(second.savedLoops).toEqual([]);
    expect(DEFAULT_CONFIG.beatTimes).toEqual([]);
  });

  test("returns defaults for corrupt JSON", () => {
    storage.setItem("key", "{not json");
    expect(loadConfig("key")).toEqual(DEFAULT_CONFIG);
  });

  test("falls back to the legacy key", () => {
    storage.setItem("eightcount:v1:abc", JSON.stringify(validConfig({ bpm: 120 })));
    const loaded = loadConfig("choreo-viewer:v1:abc", "eightcount:v1:abc");
    expect(loaded.bpm).toBe(120);
  });

  test("prefers the current key over the legacy key", () => {
    storage.setItem("current", JSON.stringify(validConfig({ bpm: 90 })));
    storage.setItem("legacy", JSON.stringify(validConfig({ bpm: 140 })));
    expect(loadConfig("current", "legacy").bpm).toBe(90);
  });

  test("round-trips a saved config", () => {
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
    saveConfig("key", config);
    expect(loadConfig("key")).toEqual(config);
  });

  test("falls back when required fields are missing or invalid", () => {
    storage.setItem("key", JSON.stringify({ meter: 5, bpm: null, beatOffset: 0 }));
    expect(loadConfig("key")).toEqual(DEFAULT_CONFIG);
    storage.setItem("key", JSON.stringify({ meter: 4, bpm: null, beatOffset: null }));
    expect(loadConfig("key")).toEqual(DEFAULT_CONFIG);
    storage.setItem("key", JSON.stringify([]));
    expect(loadConfig("key")).toEqual(DEFAULT_CONFIG);
  });

  test("rejects non-finite numeric fields", () => {
    const base = {
      meter: 4,
      bpm: null,
      beatOffset: 0,
      loopStart: null,
      loopEnd: null,
    };
    for (const field of ["bpm", "beatOffset", "loopStart", "loopEnd"]) {
      const raw = JSON.stringify({ ...base, [field]: 1e999 });
      storage.setItem("key", raw);
      expect(loadConfig("key")).toEqual(DEFAULT_CONFIG);
    }
  });

  test("rejects non-positive bpm", () => {
    storage.setItem("key", JSON.stringify(validConfig({ bpm: 0 })));
    expect(loadConfig("key")).toEqual(DEFAULT_CONFIG);
    storage.setItem("key", JSON.stringify(validConfig({ bpm: -10 })));
    expect(loadConfig("key")).toEqual(DEFAULT_CONFIG);
  });

  test("keeps only finite non-negative beat and bar times", () => {
    storage.setItem(
      "key",
      JSON.stringify({
        ...validConfig(),
        beatTimes: [0, 1.5, -1, "2", null, 3],
        barTimes: [0.25, -0.5, "x"],
      }),
    );
    const loaded = loadConfig("key");
    expect(loaded.beatTimes).toEqual([0, 1.5, 3]);
    expect(loaded.barTimes).toEqual([0.25]);
  });

  test("drops malformed saved loops and normalizes valid ones", () => {
    storage.setItem(
      "key",
      JSON.stringify({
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
      }),
    );
    expect(loadConfig("key").savedLoops).toEqual([{ id: "ok", startBeat: 0, endBeat: 4 }]);
  });

  test("defaults optional arrays when omitted", () => {
    storage.setItem(
      "key",
      JSON.stringify({
        meter: 4,
        bpm: 100,
        beatOffset: 0,
        loopStart: null,
        loopEnd: null,
      }),
    );
    const loaded = loadConfig("key");
    expect(loaded.beatTimes).toEqual([]);
    expect(loaded.barTimes).toEqual([]);
    expect(loaded.savedLoops).toEqual([]);
    expect(loaded.mirrored).toBe(false);
  });

  test("survives unavailable storage", () => {
    Object.defineProperty(globalThis, "localStorage", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    expect(loadConfig("key")).toEqual(DEFAULT_CONFIG);
    expect(() => saveConfig("key", DEFAULT_CONFIG)).not.toThrow();
  });
});
