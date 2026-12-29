import type { SongCandidate } from "./lyrics-types";

export interface LyricsStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function lyricsStorageKey(videoKey: string): string {
  return `${videoKey}:lyrics`;
}

function resolveStorage(): LyricsStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function isSongCandidate(value: unknown): value is SongCandidate {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const song = value as Partial<SongCandidate>;
  return typeof song.id === "number"
    && Number.isFinite(song.id)
    && typeof song.trackName === "string"
    && typeof song.artistName === "string"
    && typeof song.albumName === "string"
    && typeof song.duration === "number"
    && Number.isFinite(song.duration)
    && typeof song.instrumental === "boolean"
    && (song.syncedLyrics === null || typeof song.syncedLyrics === "string")
    && (song.plainLyrics === null || typeof song.plainLyrics === "string");
}

export function loadSavedSong(videoKey: string, storage?: LyricsStorage | null): SongCandidate | null {
  const target = storage === undefined ? resolveStorage() : storage;
  if (!target) return null;
  try {
    const raw = target.getItem(lyricsStorageKey(videoKey));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isSongCandidate(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function saveSavedSong(videoKey: string, song: SongCandidate, storage?: LyricsStorage | null): void {
  const target = storage === undefined ? resolveStorage() : storage;
  if (!target) return;
  try {
    target.setItem(lyricsStorageKey(videoKey), JSON.stringify(song));
  } catch {
    return;
  }
}

export function clearSavedSong(videoKey: string, storage?: LyricsStorage | null): void {
  const target = storage === undefined ? resolveStorage() : storage;
  if (!target) return;
  try {
    target.removeItem(lyricsStorageKey(videoKey));
  } catch {
    return;
  }
}
