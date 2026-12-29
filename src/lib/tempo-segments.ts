import { MAX_SEGMENTS, MIN_SEGMENT_SECONDS, TEMPO_CENTER } from "./tempo-constants";
import { estimateRangeGenerator } from "./tempo-estimate";
import type {
  RoughSegment,
  SegmentState,
  TempoEstimate,
  TempoScratch,
  WindowEstimate,
} from "./tempo-types";
import { clamp, differs, median, round2, round3, sampleRangeAt } from "./tempo-util";

export function planWindows(duration: number): { windowSeconds: number; hopSeconds: number } {
  if (duration <= 8) return { windowSeconds: duration, hopSeconds: duration };
  const windowSeconds = Math.min(12, Math.max(6, duration * 0.5));
  const hopSeconds = duration > 300 ? 3 : Math.min(3, Math.max(1, windowSeconds / 6));
  return { windowSeconds, hopSeconds };
}

export function segmentWindows(
  windows: WindowEstimate[],
): Array<{ windows: WindowEstimate[]; bpm: number }> {
  const items = windows.filter((window) => window.valid);
  if (!items.length) return [];
  const groups: Array<{ windows: WindowEstimate[]; bpm: number }> = [];
  let current: { windows: WindowEstimate[]; bpm: number } = { windows: [items[0]!], bpm: items[0]!.bpm };
  let pending: WindowEstimate[] = [];
  const refreshBpm = (group: { windows: WindowEstimate[]; bpm: number }) => {
    const recent = group.windows.slice(-11);
    group.bpm = median(recent.map((window) => window.bpm));
  };
  const commitPending = () => {
    const recent = pending.slice(-2);
    const bpm = median(recent.map((window) => window.bpm));
    groups.push(current);
    current = { windows: recent.slice(), bpm };
    pending = [];
  };
  for (let index = 1; index < items.length; index += 1) {
    const window = items[index]!;
    if (!differs(window.bpm, current.bpm)) {
      pending = [];
      current.windows.push(window);
      refreshBpm(current);
      continue;
    }
    pending.push(window);
    if (pending.length > 6) pending = pending.slice(-4);
    if (pending.length >= 2) {
      const last = pending[pending.length - 1]!;
      const previous = pending[pending.length - 2]!;
      if (!differs(last.bpm, previous.bpm) && differs(last.bpm, current.bpm)) {
        commitPending();
      } else if (!differs(last.bpm, current.bpm) && !differs(previous.bpm, current.bpm)) {
        current.windows.push(...pending);
        refreshBpm(current);
        pending = [];
      }
    }
  }
  if (pending.length >= 2) {
    const last = pending[pending.length - 1]!;
    const previous = pending[pending.length - 2]!;
    if (!differs(last.bpm, previous.bpm) && differs(last.bpm, current.bpm)) commitPending();
  }
  groups.push(current);
  return groups;
}

export function roughSegmentsFromGroups(
  groups: Array<{ windows: WindowEstimate[]; bpm: number }>,
  duration: number,
): RoughSegment[] {
  if (!groups.length) return [];
  const boundaries: number[] = [0];
  for (let index = 1; index < groups.length; index += 1) {
    const previous = groups[index - 1]!.windows;
    const next = groups[index]!.windows;
    const previousLast = previous[previous.length - 1]!;
    const nextFirst = next[0]!;
    boundaries.push(clamp((previousLast.center + nextFirst.center) / 2, 0, duration));
  }
  boundaries.push(duration);
  const rough: RoughSegment[] = [];
  for (let index = 0; index < groups.length; index += 1) {
    const startTime = boundaries[index] ?? 0;
    const endTime = boundaries[index + 1] ?? duration;
    if (endTime - startTime < 0.25) continue;
    const hintBpm = median(groups[index]!.windows.map((window) => window.bpm));
    rough.push({ startTime, endTime, hintBpm });
  }
  return rough;
}

function mergeSegmentsAt(segments: RoughSegment[], index: number, intoIndex: number): void {
  const low = Math.min(index, intoIndex);
  const first = segments[low];
  const second = segments[Math.max(index, intoIndex)];
  if (!first || !second) return;
  const merged: RoughSegment = {
    startTime: first.startTime,
    endTime: second.endTime,
    hintBpm: first.hintBpm !== null && second.hintBpm !== null
      ? (first.hintBpm + second.hintBpm) / 2
      : (first.hintBpm ?? second.hintBpm),
  };
  segments.splice(low, 2, merged);
}

function mergeAdjacentCompatible(segments: RoughSegment[]): boolean {
  for (let index = 0; index < segments.length - 1; index += 1) {
    const left = segments[index]!;
    const right = segments[index + 1]!;
    if (left.hintBpm === null || right.hintBpm === null) {
      mergeSegmentsAt(segments, index, index + 1);
      return true;
    }
    if (!differs(left.hintBpm, right.hintBpm)) {
      mergeSegmentsAt(segments, index, index + 1);
      return true;
    }
  }
  return false;
}

function shortestSegment(segments: RoughSegment[]): { index: number; duration: number } {
  let index = -1;
  let duration = Infinity;
  for (let current = 0; current < segments.length; current += 1) {
    const length = (segments[current]?.endTime ?? 0) - (segments[current]?.startTime ?? 0);
    if (length < duration) {
      duration = length;
      index = current;
    }
  }
  return { index, duration };
}

function mergeTargetForShortest(segments: RoughSegment[], index: number): number {
  if (index === 0) return 1;
  if (index >= segments.length - 1) return index - 1;
  const current = segments[index]!;
  const previous = segments[index - 1]!;
  const next = segments[index + 1]!;
  const previousDiff = Math.abs((current.hintBpm ?? 0) - (previous.hintBpm ?? 0));
  const nextDiff = Math.abs((current.hintBpm ?? 0) - (next.hintBpm ?? 0));
  return previousDiff <= nextDiff ? index - 1 : index + 1;
}

function closestBpmPairIndex(segments: RoughSegment[]): number {
  let bestPair = 0;
  let bestDiff = Infinity;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const left = segments[index]!.hintBpm ?? 0;
    const right = segments[index + 1]!.hintBpm ?? 0;
    const diff = Math.abs(left - right);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestPair = index;
    }
  }
  return bestPair;
}

export function mergeRoughSegments(rough: RoughSegment[], duration: number): RoughSegment[] {
  const segments = rough.slice();
  for (let guard = 0; guard < 20 && segments.length > 1; guard += 1) {
    if (mergeAdjacentCompatible(segments)) continue;
    const shortest = shortestSegment(segments);
    if (shortest.index >= 0 && shortest.duration < MIN_SEGMENT_SECONDS) {
      mergeSegmentsAt(segments, shortest.index, mergeTargetForShortest(segments, shortest.index));
      continue;
    }
    if (segments.length > MAX_SEGMENTS) {
      const pair = closestBpmPairIndex(segments);
      mergeSegmentsAt(segments, pair, pair + 1);
      continue;
    }
    break;
  }
  if (segments.length) {
    segments[0] = { ...segments[0]!, startTime: 0 };
    segments[segments.length - 1] = { ...segments[segments.length - 1]!, endTime: duration };
  }
  return segments;
}

interface BeatGrid {
  values: Float32Array;
  frameRate: number;
  origin: number;
  period: number;
}

interface BoundaryScan {
  leftGrid: BeatGrid;
  rightGrid: BeatGrid;
  firstCenter: number;
  lastCenter: number;
  shortWindow: number;
  hop: number;
}

interface BeatChoice {
  values: Float32Array;
  frameRate: number;
  left: SegmentState;
  right: SegmentState;
  minMargin: number;
  estimate: number;
  rightOrigin: number;
  periodRight: number;
}

interface BoundaryRefineInput {
  values: Float32Array;
  frameRate: number;
  left: SegmentState;
  leftIndex: number;
  right: SegmentState;
  roughBoundary: number;
  regionHalf: number;
  minMargin: number;
}

function gridMean(grid: BeatGrid, windowStart: number, windowEnd: number): number {
  let step = Math.ceil((windowStart - grid.origin) / grid.period);
  let sum = 0;
  let count = 0;
  for (let time = grid.origin + step * grid.period; time < windowEnd; time += grid.period, step += 1) {
    sum += sampleRangeAt(grid.values, 0, grid.values.length, time * grid.frameRate);
    count += 1;
  }
  return count ? sum / count : 0;
}

function findBoundaryTransition(scan: BoundaryScan): number | null {
  let lastOldCenter = -Infinity;
  let transition: number | null = null;
  for (let center = scan.firstCenter; center <= scan.lastCenter + 1e-6; center += scan.hop) {
    const windowStart = center - scan.shortWindow / 2;
    const windowEnd = center + scan.shortWindow / 2;
    const oldMean = gridMean(scan.leftGrid, windowStart, windowEnd);
    const newMean = gridMean(scan.rightGrid, windowStart, windowEnd);
    if (oldMean <= 1e-6 && newMean <= 1e-6) continue;
    if (oldMean > newMean * 1.08) {
      lastOldCenter = center;
      transition = null;
    } else if (newMean > oldMean * 1.08) {
      if (lastOldCenter > -Infinity && transition === null) {
        transition = (lastOldCenter + center) / 2;
      }
    }
  }
  return transition;
}

function samplePeakAt(values: Float32Array, frameRate: number, time: number): number {
  const frame = time * frameRate;
  let peak = sampleRangeAt(values, 0, values.length, frame);
  for (const offset of [-1.5, -1, -0.5, 0.5, 1, 1.5]) {
    const value = sampleRangeAt(values, 0, values.length, frame + offset);
    if (value > peak) peak = value;
  }
  return peak;
}

function chooseRefinedBeat(choice: BeatChoice): number {
  const baseK = Math.round((choice.estimate - choice.rightOrigin) / choice.periodRight);
  const minTime = choice.left.startTime + choice.minMargin;
  const maxTime = choice.right.endTime - choice.minMargin;
  let bestBeat = clamp(choice.estimate, minTime, maxTime);
  let bestScore = -Infinity;
  for (let delta = -1; delta <= 1; delta += 1) {
    const beat = choice.rightOrigin + (baseK + delta) * choice.periodRight;
    if (beat < minTime || beat > maxTime) continue;
    const distance = Math.abs(beat - choice.estimate) / choice.periodRight;
    if (distance > 1.25) continue;
    const score = samplePeakAt(choice.values, choice.frameRate, beat) - 0.02 * distance;
    if (score > bestScore) {
      bestScore = score;
      bestBeat = beat;
    }
  }
  return bestBeat;
}

function refineBoundary(input: BoundaryRefineInput): number {
  const regionStart = Math.max(input.left.startTime + input.minMargin, input.roughBoundary - input.regionHalf);
  const regionEnd = Math.min(input.right.endTime - input.minMargin, input.roughBoundary + input.regionHalf);
  if (regionEnd - regionStart < 1) return input.roughBoundary;
  const periodLeft = 60 / input.left.bpm;
  const periodRight = 60 / input.right.bpm;
  const leftOrigin = input.leftIndex === 0 ? input.left.phaseSeconds : input.left.startTime;
  const rightOrigin = input.right.phaseSeconds;
  const shortWindow = Math.min(4, Math.max(1.5, regionEnd - regionStart));
  const hop = 0.25;
  const transition = findBoundaryTransition({
    leftGrid: { values: input.values, frameRate: input.frameRate, origin: leftOrigin, period: periodLeft },
    rightGrid: { values: input.values, frameRate: input.frameRate, origin: rightOrigin, period: periodRight },
    firstCenter: regionStart + shortWindow / 2,
    lastCenter: regionEnd - shortWindow / 2,
    shortWindow,
    hop,
  });
  const estimate = transition ?? input.roughBoundary;
  return chooseRefinedBeat({
    values: input.values,
    frameRate: input.frameRate,
    left: input.left,
    right: input.right,
    minMargin: input.minMargin,
    estimate,
    rightOrigin,
    periodRight,
  });
}

interface SegmentRangeInput {
  values: Float32Array;
  frameRate: number;
  signalStart: number;
  signalEnd: number;
  scratch: TempoScratch;
}

interface SegmentEstimateInput extends SegmentRangeInput {
  segment: RoughSegment;
}

interface RefineSegmentsInput extends SegmentRangeInput {
  rough: RoughSegment[];
  duration: number;
  onProgress?: (fraction: number) => void;
}

function* estimateSegmentState(input: SegmentEstimateInput): Generator<void, SegmentState, void> {
  const startFrame = Math.max(input.signalStart, input.segment.startTime * input.frameRate);
  const endFrame = Math.min(input.signalEnd, input.segment.endTime * input.frameRate);
  let estimate: TempoEstimate | null = null;
  if (endFrame - startFrame >= input.frameRate * 0.8) {
    estimate = yield* estimateRangeGenerator({
      values: input.values,
      frameRate: input.frameRate,
      startFrame,
      endFrame,
      options: { hintBpm: input.segment.hintBpm ?? undefined, refineBpm: true },
      scratch: input.scratch,
    });
  }
  if (estimate) {
    return {
      startTime: input.segment.startTime,
      endTime: input.segment.endTime,
      bpm: estimate.bpm,
      phaseSeconds: estimate.phaseSeconds,
      autocorrPeak: estimate.autocorrPeak,
      prominence: estimate.prominence,
      beatMean: estimate.beatMean,
      valid: true,
    };
  }
  return {
    startTime: input.segment.startTime,
    endTime: input.segment.endTime,
    bpm: input.segment.hintBpm ?? TEMPO_CENTER,
    phaseSeconds: 0,
    autocorrPeak: 0,
    prominence: 0,
    beatMean: 0,
    valid: false,
  };
}

function refineSegmentBoundaries(
  values: Float32Array,
  frameRate: number,
  duration: number,
  states: SegmentState[],
): void {
  const regionHalf = Math.max(4, planWindows(duration).windowSeconds * 0.75);
  for (let index = 0; index < states.length - 1; index += 1) {
    const left = states[index]!;
    const right = states[index + 1]!;
    if (!left.valid || !right.valid) continue;
    const boundary = refineBoundary({
      values,
      frameRate,
      left,
      leftIndex: index,
      right,
      roughBoundary: left.endTime,
      regionHalf,
      minMargin: Math.min(2, MIN_SEGMENT_SECONDS / 2),
    });
    left.endTime = boundary;
    right.startTime = boundary;
  }
}

function* reestimateSegment(input: SegmentRangeInput, state: SegmentState): Generator<void, void, void> {
  const startFrame = Math.max(input.signalStart, state.startTime * input.frameRate);
  const endFrame = Math.min(input.signalEnd, state.endTime * input.frameRate);
  if (endFrame - startFrame < input.frameRate * 0.8) return;
  const estimate = yield* estimateRangeGenerator({
    values: input.values,
    frameRate: input.frameRate,
    startFrame,
    endFrame,
    options: { hintBpm: state.bpm, refineBpm: true },
    scratch: input.scratch,
  });
  if (!estimate) return;
  state.bpm = estimate.bpm;
  state.phaseSeconds = estimate.phaseSeconds;
  state.autocorrPeak = estimate.autocorrPeak;
  state.prominence = estimate.prominence;
  state.beatMean = estimate.beatMean;
  state.valid = true;
}

function roughFromStates(states: SegmentState[]): RoughSegment[] {
  const rough: RoughSegment[] = [];
  for (const state of states) {
    rough.push({
      startTime: state.startTime,
      endTime: state.endTime,
      hintBpm: state.valid ? state.bpm : null,
    });
  }
  return rough;
}

function statesNeedMerge(states: SegmentState[]): boolean {
  let needsMerge = states.length > MAX_SEGMENTS;
  for (let index = 0; index < states.length; index += 1) {
    const state = states[index]!;
    if (state.endTime - state.startTime < MIN_SEGMENT_SECONDS) needsMerge = true;
    if (!state.valid) needsMerge = true;
    if (index > 0) {
      const previous = states[index - 1]!;
      if (previous.valid && state.valid && !differs(previous.bpm, state.bpm)) needsMerge = true;
    }
  }
  return needsMerge;
}

function* reestimateSegments(
  input: RefineSegmentsInput,
  states: SegmentState[],
): Generator<void, void, void> {
  const rangeInput: SegmentRangeInput = {
    values: input.values,
    frameRate: input.frameRate,
    signalStart: input.signalStart,
    signalEnd: input.signalEnd,
    scratch: input.scratch,
  };
  for (const state of states) yield* reestimateSegment(rangeInput, state);
}

function* refineSegmentPasses(
  input: RefineSegmentsInput,
  states: SegmentState[],
): Generator<void, void, void> {
  if (states.length <= 1) return;
  for (let pass = 0; pass < 2; pass += 1) {
    refineSegmentBoundaries(input.values, input.frameRate, input.duration, states);
    if (pass !== 0) continue;
    yield* reestimateSegments(input, states);
  }
}

export function* refineSegmentsGenerator(
  input: RefineSegmentsInput,
): Generator<void, SegmentState[], void> {
  let currentRough = input.rough.slice();
  let states: SegmentState[] = [];
  for (let iteration = 0; iteration < 4; iteration += 1) {
    states = [];
    for (let index = 0; index < currentRough.length; index += 1) {
      const segment = currentRough[index]!;
      const state = yield* estimateSegmentState({
        values: input.values,
        frameRate: input.frameRate,
        signalStart: input.signalStart,
        signalEnd: input.signalEnd,
        scratch: input.scratch,
        segment,
      });
      states.push(state);
      input.onProgress?.(0.3 + (0.4 * (index + 1)) / Math.max(1, currentRough.length));
    }
    yield* refineSegmentPasses(input, states);
    const mergedRough = roughFromStates(states);
    if (!statesNeedMerge(states)) break;
    const merged = mergeRoughSegments(mergedRough, input.duration);
    if (merged.length === currentRough.length) break;
    currentRough = merged;
  }
  return states;
}

function normalizedPhase(phaseSeconds: number, period: number): number {
  let time = phaseSeconds;
  while (time < 0) time += period;
  while (time >= period) time -= period;
  return time;
}

interface BeatRun {
  endTime: number;
  duration: number;
  period: number;
}

function appendBeatRun(beatTimes: number[], run: BeatRun, phase: number): void {
  let time = phase;
  let guard = 0;
  while (time < run.endTime - 1e-6 && guard < 100000) {
    const rounded = round3(time);
    if (rounded >= 0 && rounded < run.duration + 1e-6) {
      const last = beatTimes[beatTimes.length - 1];
      if (last === undefined || rounded > last) beatTimes.push(rounded);
    }
    time += run.period;
    guard += 1;
  }
}

export function buildBeatTimes(
  segments: SegmentState[],
  duration: number,
): { segments: Array<{ startTime: number; bpm: number }>; beatTimes: number[] } {
  const output: Array<{ startTime: number; bpm: number }> = [];
  const beatTimes: number[] = [];
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    const startTime = index === 0 ? 0 : segment.startTime;
    const endTime = index === segments.length - 1
      ? duration
      : (segments[index + 1]?.startTime ?? duration);
    const bpm = clamp(segment.bpm, 30, 300);
    output.push({ startTime: round3(startTime), bpm: round2(bpm) });
    const period = 60 / bpm;
    const phase = index === 0 ? normalizedPhase(segment.phaseSeconds, period) : startTime;
    appendBeatRun(beatTimes, { endTime, duration, period }, phase);
  }
  return { segments: output, beatTimes };
}
