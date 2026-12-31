import { TARGET_SAMPLE_RATE } from "./tempo-constants";
import type { Mp4AudioTrack } from "./tempo-mp4";
import type { DecodeChunkPlan } from "./tempo-worker-protocol";

export interface SampleRatePlan {
  targetRate: number;
  ratio: number;
  integerStep: number;
}

export interface ChunkRange {
  startFrame: number;
  endFrame: number;
  startDecode: number;
  endDecode: number;
  outStart: number;
  outEnd: number;
}

export interface DecodePlan {
  targetRate: number;
  ratio: number;
  integerStep: number;
  totalOut: number;
  jobs: DecodeChunkPlan[];
}

export interface DownsampleContext {
  channels: Float32Array[];
  output: Float32Array;
  sourceLength: number;
}

export interface ResamplerInit {
  origin: number;
  ratio: number;
  integerStep: number;
  firstSample: number;
  outStart: number;
  outEnd: number;
}

export interface ResamplerState {
  origin: number;
  ratio: number;
  integerStep: number;
  out: Float32Array;
  outStart: number;
  outEnd: number;
  outLen: number;
  outIdx: number;
  windowStart: number;
  windowEnd: number;
  acc: number;
  sampleIndex: number;
}

const FRAMES_PER_WORKER = 256;
const WINDOW_EPSILON = 1e-6;

export function resolveSampleRate(track: Mp4AudioTrack): SampleRatePlan | null {
  if (!(track.sampleRate > 0) || track.frameSize !== 1024) return null;
  if (track.channels !== 1 && track.channels !== 2) return null;
  if (track.sampleRate <= TARGET_SAMPLE_RATE) return { targetRate: track.sampleRate, ratio: 1, integerStep: 0 };
  const ratio = track.sampleRate / TARGET_SAMPLE_RATE;
  const rounded = Math.round(ratio);
  const exact = Math.abs(ratio - rounded) < 1e-9 && track.frameSize % rounded === 0;
  const aligned = exact && track.trimStart % rounded === 0;
  return { targetRate: TARGET_SAMPLE_RATE, ratio, integerStep: aligned ? rounded : 0 };
}

export function outputBoundary(sourceBoundary: number, track: Mp4AudioTrack, rates: SampleRatePlan): number {
  if (rates.ratio === 1) return sourceBoundary - track.trimStart;
  return Math.ceil(((sourceBoundary - track.trimStart) * rates.targetRate) / track.sampleRate);
}

function clampOutput(value: number, totalOut: number): number {
  if (value < 0) return 0;
  return value > totalOut ? totalOut : value;
}

interface ChunkRangeInput {
  index: number;
  workers: number;
  track: Mp4AudioTrack;
  rates: SampleRatePlan;
  totalOut: number;
  firstFrame: number;
  lastFrame: number;
}

export function buildChunkRange(input: ChunkRangeInput): ChunkRange | null {
  const { index, workers, track, rates, totalOut, firstFrame, lastFrame } = input;
  const span = lastFrame - firstFrame;
  const startFrame = firstFrame + Math.floor((span * index) / workers);
  const endFrame = firstFrame + Math.floor((span * (index + 1)) / workers);
  if (endFrame <= startFrame) return null;
  const outStart = index === 0 ? 0 : clampOutput(outputBoundary(startFrame * track.frameSize, track, rates), totalOut);
  const outEnd = index === workers - 1 ? totalOut : clampOutput(outputBoundary(endFrame * track.frameSize, track, rates), totalOut);
  const startDecode = startFrame > 0 ? startFrame - 1 : 0;
  const neededEnd = track.trimStart + outEnd * rates.ratio;
  const needsExtra = rates.ratio > 1 && neededEnd > endFrame * track.frameSize + 1e-6 && endFrame < track.frameCount;
  return { startFrame, endFrame, startDecode, endDecode: needsExtra ? endFrame + 1 : endFrame, outStart, outEnd };
}

function sliceChunk(data: ArrayBuffer, track: Mp4AudioTrack, range: ChunkRange): DecodeChunkPlan | null {
  const count = range.endDecode - range.startDecode;
  const offsets = new Uint32Array(count);
  const sizes = new Uint32Array(count);
  const durations = new Uint32Array(count);
  let total = 0;
  for (let index = 0; index < count; index += 1) {
    const source = range.startDecode + index;
    const size = track.sizes[source] ?? 0;
    offsets[index] = total;
    sizes[index] = size;
    durations[index] = track.durations[source] ?? 0;
    total += size;
  }
  if (total <= 0) return null;
  const joined = new Uint8Array(total);
  const view = new Uint8Array(data);
  let position = 0;
  for (let index = 0; index < count; index += 1) {
    const source = range.startDecode + index;
    const start = track.offsets[source] ?? 0;
    const size = track.sizes[source] ?? 0;
    if (start + size > data.byteLength) return null;
    joined.set(view.subarray(start, start + size), position);
    position += size;
  }
  return {
    bytes: joined.buffer as ArrayBuffer,
    offsets,
    sizes,
    durations,
    firstSample: range.startDecode * track.frameSize,
    outStart: range.outStart,
    outEnd: range.outEnd,
  };
}

export function buildDecodePlan(data: ArrayBuffer, track: Mp4AudioTrack, maxWorkers: number): DecodePlan | null {
  const rates = resolveSampleRate(track);
  if (!rates) return null;
  const trimmedLength = track.trimEnd - track.trimStart;
  if (trimmedLength <= 0) return null;
  const totalOut = rates.ratio === 1 ? trimmedLength : Math.floor((trimmedLength * rates.targetRate) / track.sampleRate);
  if (totalOut < 1) return null;
  const firstFrame = Math.max(0, Math.floor(track.trimStart / track.frameSize));
  const lastFrame = Math.min(track.frameCount, Math.ceil(track.trimEnd / track.frameSize));
  if (lastFrame - firstFrame < 2) return null;
  const workers = Math.max(1, Math.min(maxWorkers, Math.ceil((lastFrame - firstFrame) / FRAMES_PER_WORKER)));
  const jobs: DecodeChunkPlan[] = [];
  for (let index = 0; index < workers; index += 1) {
    const range = buildChunkRange({ index, workers, track, rates, totalOut, firstFrame, lastFrame });
    if (!range) continue;
    if (range.outEnd <= range.outStart) continue;
    const job = sliceChunk(data, track, range);
    if (!job) return null;
    jobs.push(job);
  }
  if (!jobs.length) return null;
  return { targetRate: rates.targetRate, ratio: rates.ratio, integerStep: rates.integerStep, totalOut, jobs };
}

export function createResampler(init: ResamplerInit): ResamplerState {
  const outLen = init.outEnd - init.outStart;
  const state: ResamplerState = {
    origin: init.origin,
    ratio: init.ratio,
    integerStep: init.integerStep,
    out: new Float32Array(outLen),
    outStart: init.outStart,
    outEnd: init.outEnd,
    outLen,
    outIdx: 0,
    windowStart: 0,
    windowEnd: 0,
    acc: 0,
    sampleIndex: init.firstSample,
  };
  setWindow(state, 0);
  return state;
}

function processDirect(mono: Float32Array, frames: number, state: ResamplerState): void {
  const start = state.sampleIndex;
  const end = start + frames;
  const targetStart = state.origin + state.outStart;
  const targetEnd = state.origin + state.outEnd;
  const from = Math.max(start, targetStart);
  const to = Math.min(end, targetEnd);
  if (to > from) state.out.set(mono.subarray(from - start, to - start), from - targetStart);
  state.sampleIndex = end;
}

function processIntegerFour(mono: Float32Array, frames: number, state: ResamplerState): void {
  const base = (state.sampleIndex - state.origin) / 4;
  const count = frames / 4;
  for (let window = 0; window < count; window += 1) {
    const outIndex = base + window;
    if (outIndex < state.outStart || outIndex >= state.outEnd) continue;
    const offset = window * 4;
    const sum = (mono[offset] ?? 0) + (mono[offset + 1] ?? 0) + (mono[offset + 2] ?? 0) + (mono[offset + 3] ?? 0);
    state.out[outIndex - state.outStart] = sum * 0.25;
  }
  state.sampleIndex += count * 4;
}

function processIntegerGeneric(mono: Float32Array, frames: number, state: ResamplerState): void {
  const step = state.integerStep;
  if (frames % step !== 0) throw new Error("unaligned integer resample");
  const base = (state.sampleIndex - state.origin) / step;
  const count = frames / step;
  for (let window = 0; window < count; window += 1) {
    const outIndex = base + window;
    if (outIndex < state.outStart || outIndex >= state.outEnd) continue;
    let sum = 0;
    const offset = window * step;
    for (let index = 0; index < step; index += 1) sum += mono[offset + index] ?? 0;
    state.out[outIndex - state.outStart] = sum / step;
  }
  state.sampleIndex += count * step;
}

function accumulateOverlap(state: ResamplerState, sample: number, sampleStart: number, sampleEnd: number): void {
  const low = sampleStart > state.windowStart ? sampleStart : state.windowStart;
  const high = sampleEnd < state.windowEnd ? sampleEnd : state.windowEnd;
  if (high > low) state.acc += sample * (high - low);
}

function setWindow(state: ResamplerState, outIdx: number): void {
  const n = state.outStart + outIdx;
  state.windowStart = state.origin + n * state.ratio;
  state.windowEnd = state.origin + (n + 1) * state.ratio;
}

function processFractionalSample(state: ResamplerState, sample: number, sampleStart: number, sampleEnd: number): void {
  if (sampleEnd <= state.windowStart || state.outIdx >= state.outLen) return;
  accumulateOverlap(state, sample, sampleStart, sampleEnd);
  while (state.outIdx < state.outLen && sampleEnd >= state.windowEnd - WINDOW_EPSILON) {
    state.out[state.outIdx] = state.acc / state.ratio;
    state.outIdx += 1;
    state.acc = 0;
    if (state.outIdx >= state.outLen) return;
    setWindow(state, state.outIdx);
    accumulateOverlap(state, sample, sampleStart, sampleEnd);
  }
}

function processFractional(mono: Float32Array, frames: number, state: ResamplerState): void {
  for (let index = 0; index < frames; index += 1) {
    const sampleStart = state.sampleIndex;
    const sampleEnd = sampleStart + 1;
    state.sampleIndex = sampleEnd;
    processFractionalSample(state, mono[index] ?? 0, sampleStart, sampleEnd);
  }
}

export function processResamplerChunk(state: ResamplerState, mono: Float32Array, frames: number): void {
  if (state.ratio <= 1) processDirect(mono, frames, state);
  else if (state.integerStep === 4) processIntegerFour(mono, frames, state);
  else if (state.integerStep > 0) processIntegerGeneric(mono, frames, state);
  else processFractional(mono, frames, state);
}

export function downsampleIntegerBlock(ctx: DownsampleContext, step: number, start: number, end: number): void {
  for (let index = start; index < end; index += 1) {
    const base = index * step;
    const limit = Math.min(ctx.sourceLength, base + step);
    const count = (limit - base) * ctx.channels.length;
    if (count <= 0) {
      ctx.output[index] = 0;
      continue;
    }
    let sum = 0;
    for (const data of ctx.channels) {
      for (let offset = base; offset < limit; offset += 1) sum += data[offset] ?? 0;
    }
    ctx.output[index] = sum / count;
  }
}

export function fractionalSampleAt(channels: Float32Array[], index: number, ratio: number, sourceLength: number): number {
  const windowStart = index * ratio;
  const windowEnd = Math.min(sourceLength, windowStart + ratio);
  const first = Math.floor(windowStart);
  const last = Math.min(sourceLength, Math.ceil(windowEnd));
  let sum = 0;
  let weight = 0;
  for (const data of channels) {
    for (let source = first; source < last; source += 1) {
      const overlap = Math.min(source + 1, windowEnd) - Math.max(source, windowStart);
      if (overlap <= 0) continue;
      sum += (data[source] ?? 0) * overlap;
      weight += overlap;
    }
  }
  return weight > 0 ? sum / weight : 0;
}

export function downsampleFractionalBlock(ctx: DownsampleContext, ratio: number, start: number, end: number): void {
  for (let index = start; index < end; index += 1) {
    ctx.output[index] = fractionalSampleAt(ctx.channels, index, ratio, ctx.sourceLength);
  }
}
