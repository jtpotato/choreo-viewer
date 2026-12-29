import { normalizeTempoMap } from "./tempo-map";
import { DEFAULT_CONFIG, type PracticeConfig, type SavedLoop } from "./types";

export interface ConfigStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function resolveStorage(): ConfigStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function loadConfig(key: string, legacyKey?: string, storage?: ConfigStorage | null): PracticeConfig {
  const target = storage === undefined ? resolveStorage() : storage;
  if (!target) return freshDefault();
  try {
    const saved = target.getItem(key) ?? (legacyKey ? target.getItem(legacyKey) : null);
    if (!saved) return freshDefault();
    const parsed: unknown = JSON.parse(saved);
    if (!isPracticeConfig(parsed)) return freshDefault();
    return {
      ...DEFAULT_CONFIG,
      ...parsed,
      beatTimes: numericTimes(parsed.beatTimes),
      barTimes: numericTimes(parsed.barTimes),
      tempoMap: normalizeTempoMap(parsed.tempoMap),
      savedLoops: savedLoops(parsed.savedLoops),
    };
  } catch {
    return freshDefault();
  }
}

function freshDefault(): PracticeConfig {
  return { ...DEFAULT_CONFIG, beatTimes: [], barTimes: [], tempoMap: [], savedLoops: [] };
}

function savedLoops(value: unknown): SavedLoop[] {
  if (!Array.isArray(value)) return [];
  const loops: SavedLoop[] = [];
  for (const loop of value) {
    if (
      loop
      && typeof loop === "object"
      && typeof (loop as { id?: unknown }).id === "string"
      && Number.isInteger((loop as { startBeat?: unknown }).startBeat)
      && Number.isInteger((loop as { endBeat?: unknown }).endBeat)
      && (loop as { startBeat: number }).startBeat >= 0
      && (loop as { endBeat: number }).endBeat > (loop as { startBeat: number }).startBeat
    ) {
      loops.push({
        id: (loop as SavedLoop).id,
        startBeat: (loop as SavedLoop).startBeat,
        endBeat: (loop as SavedLoop).endBeat,
      });
    }
  }
  return loops;
}

function numericTimes(value: unknown): number[] {
  return Array.isArray(value)
    ? value.filter((time): time is number => typeof time === "number" && Number.isFinite(time) && time >= 0)
    : [];
}

export function saveConfig(key: string, config: PracticeConfig, storage?: ConfigStorage | null): void {
  const target = storage === undefined ? resolveStorage() : storage;
  if (!target) return;
  try {
    target.setItem(key, JSON.stringify(config));
  } catch {
    // Private browsing and full storage can disable persistence; practice still works.
  }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPracticeConfig(value: unknown): value is PracticeConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const config = value as Partial<PracticeConfig>;
  return (config.meter === 3 || config.meter === 4)
    && (config.bpm === null || (isFiniteNumber(config.bpm) && config.bpm > 0))
    && isFiniteNumber(config.beatOffset)
    && (config.beatTimes === undefined || Array.isArray(config.beatTimes))
    && (config.barTimes === undefined || Array.isArray(config.barTimes))
    && (config.tempoMap === undefined || Array.isArray(config.tempoMap))
    && (config.mirrored === undefined || typeof config.mirrored === "boolean")
    && (config.loopStart === null || isFiniteNumber(config.loopStart))
    && (config.loopEnd === null || isFiniteNumber(config.loopEnd))
    && (config.savedLoops === undefined || Array.isArray(config.savedLoops));
}
