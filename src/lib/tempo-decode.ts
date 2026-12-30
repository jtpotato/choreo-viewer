import { MAIN_THREAD_BUDGET_MS, TARGET_SAMPLE_RATE } from "./tempo-constants";
import type { ProgressReporter } from "./tempo-callbacks";
import { demuxMp4Audio, type Mp4AudioTrack } from "./tempo-mp4";
import { yieldToMain } from "./tempo-scheduler";
import type { DecodeResult, TempoSource } from "./tempo-types";
import { isAborted, nowMs } from "./tempo-util";
import { maxWorkerCount, runWorkerJob, workersSupported, type WorkerJob } from "./tempo-worker-client";

type OfflineAudioContextCtor = new (
  channels: number,
  length: number,
  sampleRate: number,
) => OfflineAudioContext;

interface DecodeChunkPlan {
  bytes: ArrayBuffer;
  offsets: Uint32Array;
  sizes: Uint32Array;
  durations: Uint32Array;
  firstSample: number;
  outStart: number;
  outEnd: number;
}

interface DecodePlan {
  targetRate: number;
  ratio: number;
  integerStep: number;
  totalOut: number;
  jobs: DecodeChunkPlan[];
}

interface ChunkRange {
  startFrame: number;
  endFrame: number;
  startDecode: number;
  endDecode: number;
  outStart: number;
  outEnd: number;
}

const DOWNSAMPLE_BLOCK = 16384;
const FRAMES_PER_WORKER = 256;

function getOfflineAudioContextCtor(): OfflineAudioContextCtor | null {
  const scope = globalThis as typeof globalThis & {
    webkitOfflineAudioContext?: OfflineAudioContextCtor;
  };
  const ctor = scope.OfflineAudioContext ?? scope.webkitOfflineAudioContext;
  if (typeof ctor !== "function") return null;
  if (typeof ctor.prototype?.decodeAudioData !== "function") return null;
  return ctor;
}

function supportsWebCodecs(): boolean {
  return typeof AudioDecoder !== "undefined" && typeof EncodedAudioChunk !== "undefined" && workersSupported();
}

function decodeWithAbort(
  context: OfflineAudioContext,
  data: ArrayBuffer,
  signal: AbortSignal | undefined,
): Promise<AudioBuffer | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: AudioBuffer | null) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => finish(null);
    if (signal?.aborted) {
      finish(null);
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const maybePromise = context.decodeAudioData(
        data,
        (buffer) => finish(buffer),
        () => finish(null),
      ) as Promise<AudioBuffer> | undefined;
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(
          (buffer) => finish(buffer),
          () => finish(null),
        );
      }
    } catch {
      finish(null);
    }
  });
}

function channelDataOf(buffer: AudioBuffer): Float32Array[] {
  const channels: Float32Array[] = [];
  for (let channel = 0; channel < buffer.numberOfChannels; channel += 1) {
    channels.push(buffer.getChannelData(channel));
  }
  return channels;
}

interface DownsampleContext {
  channels: Float32Array[];
  output: Float32Array;
  sourceLength: number;
}

function downsampleIntegerBlock(ctx: DownsampleContext, start: number, end: number, step: number): void {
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

function fractionalSampleAt(channels: Float32Array[], index: number, ratio: number, sourceLength: number): number {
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

function downsampleFractionalBlock(ctx: DownsampleContext, start: number, end: number, ratio: number): void {
  for (let index = start; index < end; index += 1) {
    ctx.output[index] = fractionalSampleAt(ctx.channels, index, ratio, ctx.sourceLength);
  }
}

interface DownsamplePacing {
  lastYield: number;
  signal: AbortSignal | undefined;
  onProgress: (fraction: number) => void;
}

async function paceDownsample(pacing: DownsamplePacing, fraction: number): Promise<boolean> {
  if (pacing.signal?.aborted) return false;
  pacing.onProgress(fraction);
  const now = nowMs();
  if (now - pacing.lastYield < MAIN_THREAD_BUDGET_MS) return true;
  await yieldToMain();
  pacing.lastYield = nowMs();
  return !pacing.signal?.aborted;
}

async function bufferToMonoSamples(
  buffer: AudioBuffer,
  targetRate: number,
  signal: AbortSignal | undefined,
  onProgress: (fraction: number) => void,
): Promise<{ samples: Float32Array; sampleRate: number } | null> {
  const channels = buffer.numberOfChannels;
  const sourceRate = buffer.sampleRate;
  const sourceLength = buffer.length;
  if (channels <= 0 || sourceLength <= 0 || !(sourceRate > 0)) return null;
  if (channels === 1 && sourceRate <= targetRate * 1.02) {
    onProgress(1);
    return { samples: buffer.getChannelData(0), sampleRate: sourceRate };
  }
  const ratio = sourceRate / targetRate;
  const outputLength = Math.max(1, Math.ceil(sourceLength / ratio));
  const ctx: DownsampleContext = {
    channels: channelDataOf(buffer),
    output: new Float32Array(outputLength),
    sourceLength,
  };
  const rounded = Math.round(ratio);
  const integerRatio = Math.abs(ratio - rounded) < 1e-6 && rounded >= 1;
  const pacing: DownsamplePacing = { lastYield: nowMs(), signal, onProgress };
  for (let start = 0; start < outputLength; start += DOWNSAMPLE_BLOCK) {
    const end = Math.min(outputLength, start + DOWNSAMPLE_BLOCK);
    if (integerRatio) downsampleIntegerBlock(ctx, start, end, rounded);
    else downsampleFractionalBlock(ctx, start, end, ratio);
    if (!(await paceDownsample(pacing, end / outputLength))) return null;
  }
  onProgress(1);
  return { samples: ctx.output, sampleRate: Math.min(sourceRate, targetRate) };
}

function createOfflineContext(OfflineCtor: OfflineAudioContextCtor): OfflineAudioContext | null {
  for (const rate of [TARGET_SAMPLE_RATE, 22050, 44100]) {
    try {
      return new OfflineCtor(1, 1, rate);
    } catch {
      continue;
    }
  }
  return null;
}

async function fetchAudioData(url: string, signal: AbortSignal | undefined): Promise<ArrayBuffer | null> {
  let response: Response;
  try {
    response = await fetch(url, { signal });
  } catch {
    return null;
  }
  if (!response.ok) return null;
  try {
    return await response.arrayBuffer();
  } catch {
    return null;
  }
}

interface SampleRatePlan {
  targetRate: number;
  ratio: number;
  integerStep: number;
}

function resolveSampleRate(track: Mp4AudioTrack): SampleRatePlan | null {
  if (!(track.sampleRate > 0) || track.frameSize !== 1024) return null;
  if (track.channels !== 1 && track.channels !== 2) return null;
  if (track.sampleRate <= TARGET_SAMPLE_RATE) return { targetRate: track.sampleRate, ratio: 1, integerStep: 0 };
  const ratio = track.sampleRate / TARGET_SAMPLE_RATE;
  const rounded = Math.round(ratio);
  const exact = Math.abs(ratio - rounded) < 1e-9 && track.frameSize % rounded === 0;
  const aligned = exact && track.trimStart % rounded === 0;
  return { targetRate: TARGET_SAMPLE_RATE, ratio, integerStep: aligned ? rounded : 0 };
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

function outputBoundary(sourceBoundary: number, track: Mp4AudioTrack, rates: SampleRatePlan): number {
  if (rates.ratio === 1) return sourceBoundary - track.trimStart;
  return Math.ceil(((sourceBoundary - track.trimStart) * rates.targetRate) / track.sampleRate);
}

function clampOutput(value: number, totalOut: number): number {
  if (value < 0) return 0;
  return value > totalOut ? totalOut : value;
}

function buildChunkRange(input: ChunkRangeInput): ChunkRange | null {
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

function buildDecodePlan(data: ArrayBuffer, track: Mp4AudioTrack): DecodePlan | null {
  const rates = resolveSampleRate(track);
  if (!rates) return null;
  const trimmedLength = track.trimEnd - track.trimStart;
  if (trimmedLength <= 0) return null;
  const totalOut = rates.ratio === 1 ? trimmedLength : Math.floor((trimmedLength * rates.targetRate) / track.sampleRate);
  if (totalOut < 1) return null;
  const firstFrame = Math.max(0, Math.floor(track.trimStart / track.frameSize));
  const lastFrame = Math.min(track.frameCount, Math.ceil(track.trimEnd / track.frameSize));
  if (lastFrame - firstFrame < 2) return null;
  const workers = Math.max(1, Math.min(maxWorkerCount(), Math.ceil((lastFrame - firstFrame) / FRAMES_PER_WORKER)));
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

interface DecodeProgressState {
  fractions: number[];
  report: ProgressReporter;
}

function decodeJobMessage(plan: DecodePlan, track: Mp4AudioTrack, job: DecodeChunkPlan): WorkerJob {
  return {
    type: "decode",
    bytes: job.bytes,
    offsets: job.offsets,
    sizes: job.sizes,
    durations: job.durations,
    codec: track.codec,
    sampleRate: track.sampleRate,
    channels: track.channels,
    description: track.description,
    timescale: track.timescale,
    frameSize: track.frameSize,
    firstSample: job.firstSample,
    origin: track.trimStart,
    outStart: job.outStart,
    outEnd: job.outEnd,
    ratio: plan.ratio,
    integerStep: plan.integerStep,
  };
}

function reportDecodeProgress(state: DecodeProgressState, index: number, fraction: number): void {
  state.fractions[index] = fraction;
  const total = state.fractions.reduce((sum, value) => sum + value, 0);
  state.report(0.08 + (0.2 * total) / Math.max(1, state.fractions.length));
}

interface DecodeJobInput {
  plan: DecodePlan;
  track: Mp4AudioTrack;
  job: DecodeChunkPlan;
  index: number;
  state: DecodeProgressState;
  signal: AbortSignal | undefined;
}

async function runDecodeJob(input: DecodeJobInput): Promise<{ samples: Float32Array } | null> {
  const outcome = await runWorkerJob<{ samples: Float32Array }>(decodeJobMessage(input.plan, input.track, input.job), {
    transfer: [input.job.bytes],
    onProgress: (fraction) => reportDecodeProgress(input.state, input.index, fraction),
    signal: input.signal,
  });
  return outcome.status === "ok" ? outcome.result : null;
}

async function decodeWithWebCodecs(
  data: ArrayBuffer,
  source: TempoSource,
  report: ProgressReporter,
  signal: AbortSignal | undefined,
): Promise<DecodeResult | null> {
  const track = demuxMp4Audio(data);
  if (!track) return null;
  const plan = buildDecodePlan(data, track);
  if (!plan || !plan.jobs.length) return null;
  const state: DecodeProgressState = { fractions: plan.jobs.map(() => 0), report };
  const outcomes = await Promise.all(
    plan.jobs.map((job, index) => runDecodeJob({ plan, track, job, index, state, signal })),
  );
  if (isAborted(signal)) return { kind: "failed" };
  if (outcomes.some((outcome) => !outcome)) return null;
  const samples = new Float32Array(plan.totalOut);
  let position = 0;
  for (const outcome of outcomes) {
    if (!outcome || position + outcome.samples.length > samples.length) return null;
    samples.set(outcome.samples, position);
    position += outcome.samples.length;
  }
  if (position !== samples.length) return null;
  report(0.28);
  const decodedDuration = samples.length / plan.targetRate;
  const sourceDuration = source.duration > 0 ? source.duration : 0;
  return {
    kind: "samples",
    samples,
    sampleRate: plan.targetRate,
    duration: Math.max(decodedDuration, sourceDuration),
  };
}

async function decodeMonoSamples(
  decoded: AudioBuffer,
  source: TempoSource,
  report: ProgressReporter,
  signal: AbortSignal | undefined,
): Promise<DecodeResult> {
  if (isAborted(signal)) return { kind: "failed" };
  if (decoded.length <= 0 || decoded.duration <= 0) return { kind: "failed" };
  report(0.2);
  const mono = await bufferToMonoSamples(decoded, TARGET_SAMPLE_RATE, signal, (fraction) => {
    report(0.2 + 0.1 * fraction);
  });
  if (!mono || isAborted(signal)) return { kind: "failed" };
  const decodedDuration = mono.samples.length / mono.sampleRate;
  const sourceDuration = source.duration > 0 ? source.duration : 0;
  return {
    kind: "samples",
    samples: mono.samples,
    sampleRate: mono.sampleRate,
    duration: Math.max(decodedDuration, sourceDuration),
  };
}

async function decodeWithOfflineContext(
  data: ArrayBuffer,
  source: TempoSource,
  report: ProgressReporter,
  signal: AbortSignal | undefined,
): Promise<DecodeResult> {
  const OfflineCtor = getOfflineAudioContextCtor();
  if (!OfflineCtor) return { kind: "fallback" };
  const context = createOfflineContext(OfflineCtor);
  if (!context) return { kind: "fallback" };
  const decoded = await decodeWithAbort(context, data, signal);
  if (!decoded) return { kind: "failed" };
  return decodeMonoSamples(decoded, source, report, signal);
}

export async function loadAudioSamples(
  source: TempoSource,
  report: ProgressReporter,
  signal: AbortSignal | undefined,
): Promise<DecodeResult> {
  const webCodecs = supportsWebCodecs();
  if (!webCodecs && !getOfflineAudioContextCtor()) return { kind: "fallback" };
  if (!source.url) return { kind: "failed" };
  const data = await fetchAudioData(source.url, signal);
  if (!data || isAborted(signal)) return { kind: "failed" };
  report(0.08);
  if (webCodecs) {
    const decoded = await decodeWithWebCodecs(data, source, report, signal);
    if (decoded) return decoded;
    if (isAborted(signal)) return { kind: "failed" };
  }
  return decodeWithOfflineContext(data, source, report, signal);
}
