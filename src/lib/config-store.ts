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
    return;
  }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isMeter(value: unknown): boolean {
  return value === 3 || value === 4;
}

function isPositiveBpmOrNull(value: unknown): boolean {
  return value === null || (isFiniteNumber(value) && value > 0);
}

function isOptionalArray(value: unknown): boolean {
  return value === undefined || Array.isArray(value);
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

function isNullableFiniteNumber(value: unknown): boolean {
  return value === null || isFiniteNumber(value);
}

function isPracticeConfig(value: unknown): value is PracticeConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const config = value as Partial<PracticeConfig>;
  return isMeter(config.meter)
    && isPositiveBpmOrNull(config.bpm)
    && isFiniteNumber(config.beatOffset)
    && isOptionalArray(config.beatTimes)
    && isOptionalArray(config.barTimes)
    && isOptionalArray(config.tempoMap)
    && isOptionalBoolean(config.mirrored)
    && isNullableFiniteNumber(config.loopStart)
    && isNullableFiniteNumber(config.loopEnd)
    && isOptionalArray(config.savedLoops);
}
