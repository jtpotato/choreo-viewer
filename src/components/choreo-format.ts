import { nearestIndex } from "@/lib/tempo-map";
import type { PracticeConfig } from "@/lib/types";

export function parseTempoBpm(value: string): number | null {
  if (value.trim() === "") return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(30, Math.min(300, Math.round(parsed)));
}

export function formatBpm(bpm: number): string {
  const rounded = Math.round(bpm * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

export function formatPreciseTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00.000";
  const minutes = Math.floor(seconds / 60);
  const remainder = (seconds % 60).toFixed(3).padStart(6, "0");
  return `${minutes}:${remainder}`;
}

export function formatMeasureBeat(time: number, config: PracticeConfig, bpm: number | null): string {
  const beatDuration = bpm ? 60 / bpm : 0;
  if (!beatDuration) return "—";

  let beatIndex: number;
  if (config.beatTimes.length > 0) {
    let low = 0;
    let high = config.beatTimes.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if ((config.beatTimes[middle] ?? Infinity) <= time) low = middle + 1;
      else high = middle;
    }
    beatIndex = Math.max(0, low - 1);
  } else {
    beatIndex = Math.max(0, Math.floor((time - config.beatOffset) / beatDuration));
  }

  const measure = Math.floor(beatIndex / config.meter) + 1;
  const beat = (beatIndex % config.meter) + 1;
  return `M${measure} · B${beat}`;
}

export function formatBarLabel(time: number, config: PracticeConfig): string {
  if (config.barTimes.length > 0) {
    const index = nearestIndex(config.barTimes, time);
    return `Bar ${index + 1}`;
  }
  const barDuration = config.bpm ? (60 / config.bpm) * config.meter : 0;
  const index = barDuration > 0 ? Math.max(0, Math.round((time - config.beatOffset) / barDuration)) : 0;
  return `Bar ${index + 1}`;
}

export function formatBarLength(
  start: number,
  end: number,
  config: PracticeConfig,
  barDuration: number,
): string {
  const startIndex = nearestIndex(config.barTimes, start);
  const endIndex = nearestIndex(config.barTimes, end);
  const numberOfBars = startIndex >= 0 && endIndex >= startIndex
    ? endIndex - startIndex
    : barDuration > 0
      ? Math.max(1, Math.round((end - start) / barDuration))
      : 1;
  return `${numberOfBars} ${numberOfBars === 1 ? "bar" : "bars"}`;
}
