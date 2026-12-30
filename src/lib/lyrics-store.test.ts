import { describe, expect, test } from "bun:test";
import type { SongCandidate } from "./lyrics-types";
import {
  clearSavedSong,
  loadSavedSong,
  lyricsStorageKey,
  saveSavedSong,
} from "./lyrics-store";
import { createRng, MemoryStorage, pick, randFloat, randInt } from "./property-testing";

const SEED = 0x1a3c01;
const CASES = 250;

const INVALID_FIELDS: Record<string, unknown[]> = {
  id: ["1", null],
  trackName: [null, 5],
  artistName: [null, {}],
  albumName: [null, 1],
  duration: ["10", null],
  instrumental: [1, "false", null],
  syncedLyrics: [5, false],
  plainLyrics: [5, false],
};

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function randomText(rng: () => number): string {
  const words: string[] = [];
  for (let index = 0; index < randInt(rng, 0, 5); index += 1) {
    words.push(pick(rng, ["Espresso", "Line", "one", "two", "sweet", "night", "x"]));
  }
  return words.join(" ");
}

function randomSong(rng: () => number): SongCandidate {
  return {
    id: roundMs(randFloat(rng, -1000, 1_000_000)),
    trackName: pick(rng, ["Espresso", "Song", "Track 1", ""]),
    artistName: pick(rng, ["Sabrina Carpenter", "Artist", ""]),
    albumName: pick(rng, ["Album", "", "Single"]),
    duration: roundMs(randFloat(rng, 0, 600)),
    instrumental: rng() < 0.5,
    syncedLyrics: rng() < 0.5 ? null : randomText(rng),
    plainLyrics: rng() < 0.5 ? null : randomText(rng),
  };
}

function corruptSong(rng: () => number): Record<string, unknown> {
  const song = { ...randomSong(rng) } as Record<string, unknown>;
  const field = pick(rng, Object.keys(INVALID_FIELDS));
  song[field] = pick(rng, INVALID_FIELDS[field]!);
  return song;
}

function expectValidSong(song: SongCandidate): void {
  expect(typeof song.id).toBe("number");
  expect(Number.isFinite(song.id)).toBe(true);
  expect(typeof song.trackName).toBe("string");
  expect(typeof song.artistName).toBe("string");
  expect(typeof song.albumName).toBe("string");
  expect(typeof song.duration).toBe("number");
  expect(Number.isFinite(song.duration)).toBe(true);
  expect(typeof song.instrumental).toBe("boolean");
  expect(song.syncedLyrics === null || typeof song.syncedLyrics === "string").toBe(true);
  expect(song.plainLyrics === null || typeof song.plainLyrics === "string").toBe(true);
}

describe("lyrics-store property simulations", () => {
  test("round-trips random songs and isolates video keys", () => {
    const rng = createRng(SEED);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const storage = new MemoryStorage();
      const song = randomSong(rng);
      const videoKey = `choreo-viewer:v1:${randInt(rng, 0, 999999)}`;
      saveSavedSong(videoKey, song, storage);
      expect(lyricsStorageKey(videoKey)).toBe(`${videoKey}:lyrics`);
      expect(storage.items.has(`${videoKey}:lyrics`)).toBe(true);
      expect(loadSavedSong(videoKey, storage)).toEqual(song);
      expect(loadSavedSong(`${videoKey}:other`, storage)).toBeNull();
      clearSavedSong(videoKey, storage);
      expect(loadSavedSong(videoKey, storage)).toBeNull();
      expect(storage.items.has(`${videoKey}:lyrics`)).toBe(false);
    }
  });

  test("returns null for corrupt JSON and invalid candidate shapes", () => {
    const rng = createRng(SEED + 1);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const storage = new MemoryStorage();
      storage.items.set(lyricsStorageKey("bad"), JSON.stringify(corruptSong(rng)));
      expect(loadSavedSong("bad", storage)).toBeNull();
      const other = new MemoryStorage();
      other.items.set(lyricsStorageKey("random"), JSON.stringify(pick(rng, [
        null, "x", 42, [], {}, { id: 1, trackName: "Only title" }, randomSong(rng),
      ])));
      const loaded = loadSavedSong("random", other);
      if (loaded) expectValidSong(loaded);
    }
    for (const raw of ["{not json", "", "null", "[]", "\"song\"", "42"]) {
      const storage = new MemoryStorage();
      storage.items.set(lyricsStorageKey("corrupt"), raw);
      expect(loadSavedSong("corrupt", storage)).toBeNull();
    }
  });

  test("survives failing or missing storage and uses global localStorage", () => {
    const failing = new MemoryStorage();
    failing.failing = true;
    const song = randomSong(createRng(SEED + 2));
    expect(loadSavedSong("key", failing)).toBeNull();
    expect(() => saveSavedSong("key", song, failing)).not.toThrow();
    expect(() => clearSavedSong("key", failing)).not.toThrow();
    expect(loadSavedSong("key", null)).toBeNull();
    expect(() => saveSavedSong("key", song, null)).not.toThrow();
    expect(() => clearSavedSong("key", null)).not.toThrow();
    const original = globalThis.localStorage;
    try {
      const storage = new MemoryStorage();
      Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
      saveSavedSong("key", song);
      expect(loadSavedSong("key")).toEqual(song);
      clearSavedSong("key");
      expect(loadSavedSong("key")).toBeNull();
      Object.defineProperty(globalThis, "localStorage", { value: undefined, configurable: true, writable: true });
      expect(loadSavedSong("key")).toBeNull();
      expect(() => saveSavedSong("key", song)).not.toThrow();
      expect(() => clearSavedSong("key")).not.toThrow();
    } finally {
      Object.defineProperty(globalThis, "localStorage", { value: original, configurable: true, writable: true });
    }
  });
});
