import type { Meter, SavedLoop, TempoSegment } from "./types";

const MIN_BPM = 30;
const MAX_BPM = 300;

function clampBpm(bpm: number): number {
  return Math.min(MAX_BPM, Math.max(MIN_BPM, bpm));
}

export function normalizeTempoMap(segments: unknown): TempoSegment[] {
  if (!Array.isArray(segments)) return [];
  const valid: TempoSegment[] = [];
  for (const entry of segments) {
    if (!entry || typeof entry !== "object") continue;
    const { startTime, bpm } = entry as { startTime?: unknown; bpm?: unknown };
    if (typeof startTime !== "number" || !Number.isFinite(startTime) || startTime < 0) continue;
    if (typeof bpm !== "number" || !Number.isFinite(bpm) || bpm <= 0) continue;
    valid.push({ startTime, bpm: clampBpm(bpm) });
  }
  valid.sort((left, right) => left.startTime - right.startTime);
  const deduped: TempoSegment[] = [];
  for (const segment of valid) {
    const last = deduped[deduped.length - 1];
    if (last && last.startTime === segment.startTime) deduped[deduped.length - 1] = segment;
    else deduped.push(segment);
  }
  if (deduped.length > 0) deduped[0] = { ...deduped[0]!, startTime: 0 };
  return deduped;
}

export function bpmAt(map: TempoSegment[], time: number, fallbackBpm: number | null): number | null {
  const segments = normalizeTempoMap(map);
  if (segments.length === 0) return fallbackBpm;
  let bpm = segments[0]!.bpm;
  for (const segment of segments) {
    if (segment.startTime <= time) bpm = segment.bpm;
    else break;
  }
  return bpm;
}

export function setTempoAt(map: TempoSegment[], time: number, bpm: number): TempoSegment[] {
  const segments = normalizeTempoMap(map);
  if (!Number.isFinite(time) || !Number.isFinite(bpm) || bpm <= 0) return segments;
  const nextBpm = clampBpm(bpm);
  if (segments.length === 0) return [{ startTime: 0, bpm: nextBpm }];
  if (time <= 0) {
    return segments.map((segment, index) => (index === 0 ? { ...segment, startTime: 0, bpm: nextBpm } : segment));
  }
  const existing = segments.findIndex((segment) => segment.startTime === time);
  if (existing >= 0) {
    return segments.map((segment, index) => (index === existing ? { ...segment, bpm: nextBpm } : segment));
  }
  return normalizeTempoMap([...segments, { startTime: time, bpm: nextBpm }]);
}

export function removeTempoAt(map: TempoSegment[], index: number): TempoSegment[] {
  const segments = normalizeTempoMap(map);
  if (!Number.isInteger(index) || index <= 0 || index >= segments.length) return segments;
  return normalizeTempoMap(segments.filter((_, current) => current !== index));
}

interface SegmentBeatRun {
  segment: TempoSegment;
  nextStart: number;
  duration: number;
  isFirst: boolean;
  beatOffset: number;
}

function isDuplicateOrEarlier(beatTimes: number[], rounded: number): boolean {
  return beatTimes.length > 0 && rounded <= (beatTimes[beatTimes.length - 1] ?? -Infinity);
}

function appendSegmentBeats(beatTimes: number[], run: SegmentBeatRun): void {
  const interval = 60 / run.segment.bpm;
  const start = run.isFirst ? Math.max(0, run.beatOffset) : run.segment.startTime;
  const limit = Math.min(run.nextStart, run.duration);
  const inclusive = run.nextStart > run.duration;
  if (start > limit || (start === limit && !inclusive)) return;
  for (let time = start; inclusive ? time <= limit : time < limit; time += interval) {
    const rounded = Math.round(time * 1000) / 1000;
    if (!inclusive && rounded >= run.nextStart) break;
    if (isDuplicateOrEarlier(beatTimes, rounded)) continue;
    beatTimes.push(rounded);
  }
}

export function buildBeatTimes(map: TempoSegment[], duration: number, beatOffset: number): number[] {
  if (!Number.isFinite(duration) || duration < 0) return [];
  const segments = normalizeTempoMap(map);
  if (segments.length === 0) return [];
  const beatTimes: number[] = [];
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (segment.startTime > duration) break;
    const next = segments[index + 1];
    appendSegmentBeats(beatTimes, {
      segment,
      nextStart: next ? next.startTime : Infinity,
      duration,
      isFirst: index === 0,
      beatOffset,
    });
  }
  return beatTimes;
}

export function getBarTimes(beatTimes: number[], meter: Meter): number[] {
  return beatTimes.filter((_, index) => index % meter === 0);
}

export function snapToBar(
  time: number,
  bpm: number | null,
  offset: number,
  grid: { barTimes: number[]; meter: Meter },
): number {
  if (grid.barTimes.length > 0) return closestValue(grid.barTimes, time) ?? Math.max(0, time);
  const barDuration = bpm ? (60 / bpm) * grid.meter : 0;
  if (!barDuration) return Math.max(0, time);
  return Math.max(0, offset + Math.round((time - offset) / barDuration) * barDuration);
}

export function compareSavedLoops(left: SavedLoop, right: SavedLoop): number {
  return left.startBeat - right.startBeat || left.endBeat - right.endBeat || left.id.localeCompare(right.id);
}

export function formatBeatPosition(beatIndex: number, meter: Meter): string {
  const measure = Math.floor(beatIndex / meter) + 1;
  const beat = (beatIndex % meter) + 1;
  return `M${measure} B${beat}`;
}

export function getBeatIndexAtTime(time: number, offset: number, bpm: number): number {
  return Math.max(0, Math.round((time - offset) / (60 / bpm)));
}

export function beatIndexToTime(beatIndex: number, beatTimes: number[], offset: number, bpm: number): number {
  return beatTimes[beatIndex] ?? Math.max(0, offset + beatIndex * (60 / bpm));
}

export function buildUniformBeatTimes(duration: number, bpm: number, offset: number): number[] {
  const interval = 60 / bpm;
  const beatTimes: number[] = [];
  for (let time = Math.max(0, offset); time <= duration; time += interval) {
    beatTimes.push(Math.round(time * 1000) / 1000);
  }
  return beatTimes;
}

export function shiftBeatTimes(beatTimes: number[], delta: number): number[] {
  if (!delta) return beatTimes;
  return beatTimes.map((time) => Math.max(0, time + delta));
}

export function mappedBarEnd(barTimes: number[], start: number, bars: number): number | null {
  const startIndex = nearestIndex(barTimes, start);
  const endIndex = startIndex + bars;
  return startIndex >= 0 ? barTimes[endIndex] ?? null : null;
}

export function mappedBarStart(barTimes: number[], end: number, bars: number): number | null {
  const endIndex = nearestIndex(barTimes, end);
  const startIndex = endIndex - bars;
  return endIndex >= 0 ? barTimes[startIndex] ?? null : null;
}

export function moveOnBarMap(barTimes: number[], current: number, bars: number): number | null {
  if (barTimes.length === 0) return null;
  let index = 0;
  while (index + 1 < barTimes.length && (barTimes[index + 1] ?? Infinity) <= current) index += 1;
  return barTimes[index + bars] ?? null;
}

export function nearestIndex(times: number[], target: number): number {
  if (times.length === 0) return -1;
  let low = 0;
  let high = times.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((times[middle] ?? 0) < target) low = middle + 1;
    else high = middle;
  }
  if (low > 0 && Math.abs((times[low - 1] ?? 0) - target) <= Math.abs((times[low] ?? 0) - target)) return low - 1;
  return low;
}

export function closestValue(times: number[], target: number): number | null {
  const index = nearestIndex(times, target);
  return index >= 0 ? times[index] ?? null : null;
}
