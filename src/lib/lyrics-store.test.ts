import { describe, expect, test } from "bun:test";
import type { SongCandidate } from "./lyrics-types";
import {
  clearSavedSong,
  loadSavedSong,
  lyricsStorageKey,
  saveSavedSong,
  type LyricsStorage,
} from "./lyrics-store";

class MemoryStorage implements LyricsStorage {
  items = new Map<string, string>();
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
  removeItem(key: string): void {
    this.items.delete(key);
  }
}

const failingStorage: LyricsStorage = {
  getItem() {
    throw new Error("SecurityError");
  },
  setItem() {
    throw new Error("QuotaExceededError");
  },
  removeItem() {
    throw new Error("SecurityError");
  },
};

const song: SongCandidate = {
  id: 42,
  trackName: "Espresso",
  artistName: "Sabrina Carpenter",
  albumName: "Espresso",
  duration: 175,
  instrumental: false,
  syncedLyrics: "[00:08.63] Now he's thinkin' 'bout me every night",
  plainLyrics: "Now he's thinkin' 'bout me every night",
};

describe("lyrics store", () => {
  test("round-trips a saved song under the video key", () => {
    const storage = new MemoryStorage();
    saveSavedSong("choreo-viewer:v1:abc", song, storage);
    expect(storage.items.has(lyricsStorageKey("choreo-viewer:v1:abc"))).toBe(true);
    expect(loadSavedSong("choreo-viewer:v1:abc", storage)).toEqual(song);
  });

  test("returns null when nothing is stored or the video key differs", () => {
    const storage = new MemoryStorage();
    expect(loadSavedSong("missing", storage)).toBeNull();
    saveSavedSong("video-a", song, storage);
    expect(loadSavedSong("video-b", storage)).toBeNull();
  });

  test("returns null for corrupt JSON or an invalid shape", () => {
    const storage = new MemoryStorage();
    storage.items.set(lyricsStorageKey("corrupt"), "{not json");
    expect(loadSavedSong("corrupt", storage)).toBeNull();
    storage.items.set(lyricsStorageKey("invalid"), JSON.stringify({ id: 1, trackName: "Only title" }));
    expect(loadSavedSong("invalid", storage)).toBeNull();
  });

  test("clears a saved song", () => {
    const storage = new MemoryStorage();
    saveSavedSong("video-a", song, storage);
    clearSavedSong("video-a", storage);
    expect(loadSavedSong("video-a", storage)).toBeNull();
  });

  test("ignores storage failures and missing storage", () => {
    expect(loadSavedSong("key", failingStorage)).toBeNull();
    expect(() => saveSavedSong("key", song, failingStorage)).not.toThrow();
    expect(() => clearSavedSong("key", failingStorage)).not.toThrow();
    expect(loadSavedSong("key", null)).toBeNull();
    expect(() => saveSavedSong("key", song, null)).not.toThrow();
    expect(() => clearSavedSong("key", null)).not.toThrow();
  });
});
