import { analyzeEnvelopeGenerator } from "./tempo-analyze";
import { onsetEnvelopeGenerator } from "./tempo-envelope";
import { driveSync } from "./tempo-scheduler";
import type { OnsetEnvelope, TempoAnalysis } from "./tempo-types";

interface WorkerScope {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent) => void) | null;
}

interface DecodeJob {
  type: "decode";
  id: number;
  bytes: ArrayBuffer;
  offsets: Uint32Array;
  sizes: Uint32Array;
  durations: Uint32Array;
  codec: string;
  sampleRate: number;
  channels: number;
  description: Uint8Array | null;
  timescale: number;
  frameSize: number;
  firstSample: number;
  origin: number;
  outStart: number;
  outEnd: number;
  ratio: number;
  integerStep: number;
}

interface EnvelopeJob {
  type: "envelope";
  id: number;
  samples: Float32Array;
  sampleRate: number;
  duration: number;
}

interface AnalyzeJob {
  type: "analyze";
  id: number;
  envelope: OnsetEnvelope;
  duration: number;
}

type WorkerJob = DecodeJob | EnvelopeJob | AnalyzeJob;

interface DecodeState {
  jobId: number;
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
  decodedFrames: number;
  expectedFrames: number;
  mono: Float32Array;
  left: Float32Array;
  right: Float32Array;
  error: unknown;
  lastProgressAt: number;
}

const scope = self as unknown as WorkerScope;
const DECODE_BATCH = 16;
const DECODE_QUEUE_LIMIT = 64;
const PROGRESS_INTERVAL_MS = 60;

function postProgress(id: number, fraction: number): void {
  scope.postMessage({ type: "progress", id, fraction });
}

function postError(id: number, error: unknown): void {
  scope.postMessage({ type: "error", id, message: error instanceof Error ? error.message : String(error) });
}

function createDecodeState(job: DecodeJob): DecodeState {
  const outLen = job.outEnd - job.outStart;
  const state: DecodeState = {
    jobId: job.id,
    origin: job.origin,
    ratio: job.ratio,
    integerStep: job.integerStep,
    out: new Float32Array(outLen),
    outStart: job.outStart,
    outEnd: job.outEnd,
    outLen,
    outIdx: 0,
    windowStart: 0,
    windowEnd: 0,
    acc: 0,
    sampleIndex: job.firstSample,
    decodedFrames: 0,
    expectedFrames: job.offsets.length * job.frameSize,
    mono: new Float32Array(0),
    left: new Float32Array(0),
    right: new Float32Array(0),
    error: null,
    lastProgressAt: 0,
  };
  setWindow(state, 0);
  return state;
}

function copyPlane(data: AudioData, planeIndex: number, dest: Float32Array, frames: number): void {
  const target = dest.subarray(0, frames);
  if (data.format === "f32-planar") data.copyTo(target, { planeIndex });
  else data.copyTo(target, { planeIndex, format: "f32-planar" });
}

function ensureScratch(state: DecodeState, frames: number, channels: number): void {
  if (state.mono.length < frames) state.mono = new Float32Array(frames);
  if (channels <= 1) return;
  if (state.left.length < frames) state.left = new Float32Array(frames);
  if (state.right.length < frames) state.right = new Float32Array(frames);
}

function readMono(data: AudioData, state: DecodeState, frames: number): Float32Array {
  const channels = data.numberOfChannels;
  if (channels === 1) {
    copyPlane(data, 0, state.mono, frames);
    return state.mono;
  }
  if (channels > 2) throw new Error("unsupported channel count");
  copyPlane(data, 0, state.left, frames);
  copyPlane(data, 1, state.right, frames);
  for (let index = 0; index < frames; index += 1) {
    state.mono[index] = ((state.left[index] ?? 0) + (state.right[index] ?? 0)) * 0.5;
  }
  return state.mono;
}

function processDirect(mono: Float32Array, frames: number, state: DecodeState): void {
  const start = state.sampleIndex;
  const end = start + frames;
  const targetStart = state.origin + state.outStart;
  const targetEnd = state.origin + state.outEnd;
  const from = Math.max(start, targetStart);
  const to = Math.min(end, targetEnd);
  if (to > from) state.out.set(mono.subarray(from - start, to - start), from - targetStart);
  state.sampleIndex = end;
}

function processIntegerFour(mono: Float32Array, frames: number, state: DecodeState): void {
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

function processIntegerGeneric(mono: Float32Array, frames: number, state: DecodeState): void {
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

function accumulateOverlap(state: DecodeState, sample: number, sampleStart: number, sampleEnd: number): void {
  const low = sampleStart > state.windowStart ? sampleStart : state.windowStart;
  const high = sampleEnd < state.windowEnd ? sampleEnd : state.windowEnd;
  if (high > low) state.acc += sample * (high - low);
}

const WINDOW_EPSILON = 1e-6;

function setWindow(state: DecodeState, outIdx: number): void {
  const n = state.outStart + outIdx;
  state.windowStart = state.origin + n * state.ratio;
  state.windowEnd = state.origin + (n + 1) * state.ratio;
}

function processFractionalSample(state: DecodeState, sample: number, sampleStart: number, sampleEnd: number): void {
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

function processFractional(mono: Float32Array, frames: number, state: DecodeState): void {
  for (let index = 0; index < frames; index += 1) {
    const sampleStart = state.sampleIndex;
    const sampleEnd = sampleStart + 1;
    state.sampleIndex = sampleEnd;
    processFractionalSample(state, mono[index] ?? 0, sampleStart, sampleEnd);
  }
}

function emitDecodeProgress(state: DecodeState): void {
  const now = performance.now();
  if (now - state.lastProgressAt < PROGRESS_INTERVAL_MS) return;
  state.lastProgressAt = now;
  postProgress(state.jobId, Math.min(1, state.decodedFrames / Math.max(1, state.expectedFrames)));
}

function processAudioData(data: AudioData, state: DecodeState): void {
  try {
    const frames = data.numberOfFrames;
    if (frames <= 0) return;
    ensureScratch(state, frames, data.numberOfChannels);
    const mono = readMono(data, state, frames);
    state.decodedFrames += frames;
    if (state.ratio <= 1) processDirect(mono, frames, state);
    else if (state.integerStep === 4) processIntegerFour(mono, frames, state);
    else if (state.integerStep > 0) processIntegerGeneric(mono, frames, state);
    else processFractional(mono, frames, state);
    emitDecodeProgress(state);
  } catch (error) {
    state.error = error;
  } finally {
    data.close();
  }
}

function waitForDequeue(decoder: AudioDecoder): Promise<void> {
  return new Promise((resolve) => {
    decoder.addEventListener("dequeue", () => resolve(), { once: true });
  });
}

function batchBytes(bytes: Uint8Array, job: DecodeJob, start: number, end: number): Uint8Array {
  let size = 0;
  for (let index = start; index < end; index += 1) size += job.sizes[index] ?? 0;
  const joined = new Uint8Array(size);
  let position = 0;
  for (let index = start; index < end; index += 1) {
    const offset = job.offsets[index] ?? 0;
    const length = job.sizes[index] ?? 0;
    joined.set(bytes.subarray(offset, offset + length), position);
    position += length;
  }
  return joined;
}

function batchDuration(durations: Uint32Array, start: number, end: number): number {
  let total = 0;
  for (let index = start; index < end; index += 1) total += durations[index] ?? 0;
  return total;
}

async function feedFrames(decoder: AudioDecoder, job: DecodeJob, state: DecodeState): Promise<void> {
  const bytes = new Uint8Array(job.bytes);
  const total = job.offsets.length;
  let timestamp = 0;
  for (let start = 0; start < total; start += DECODE_BATCH) {
    if (state.error) throw state.error;
    const end = Math.min(total, start + DECODE_BATCH);
    const duration = batchDuration(job.durations, start, end);
    const chunk = new EncodedAudioChunk({
      type: "key",
      timestamp: Math.round((timestamp * 1e6) / job.timescale),
      duration: Math.round((duration * 1e6) / job.timescale),
      data: batchBytes(bytes, job, start, end),
    });
    decoder.decode(chunk);
    timestamp += duration;
    if (decoder.decodeQueueSize > DECODE_QUEUE_LIMIT) await waitForDequeue(decoder);
  }
}

function createDecoder(job: DecodeJob, state: DecodeState, onFailure: (error: unknown) => void): AudioDecoder {
  const decoder = new AudioDecoder({
    output: (data) => processAudioData(data, state),
    error: (error) => onFailure(error),
  });
  const config: AudioDecoderConfig = {
    codec: job.codec,
    sampleRate: job.sampleRate,
    numberOfChannels: job.channels,
  };
  if (job.description) config.description = job.description;
  decoder.configure(config);
  return decoder;
}

function validateDecodeOutput(job: DecodeJob, state: DecodeState): void {
  if (state.error) throw state.error;
  if (state.decodedFrames !== state.expectedFrames) throw new Error("decoded frame count mismatch");
  if (job.ratio <= 1 && state.sampleIndex < job.origin + job.outEnd) throw new Error("direct output incomplete");
  if (job.integerStep > 0 && state.sampleIndex < job.origin + job.outEnd * job.integerStep) {
    throw new Error("resample output incomplete");
  }
  if (job.ratio > 1 && job.integerStep === 0 && state.outIdx !== state.outLen) throw new Error("resample output incomplete");
}

async function decodeChunk(job: DecodeJob): Promise<Float32Array> {
  if (typeof AudioDecoder === "undefined") throw new Error("AudioDecoder unavailable");
  const state = createDecodeState(job);
  let rejectFailure: (error: unknown) => void = () => undefined;
  const failure = new Promise<never>((_, reject) => {
    rejectFailure = reject;
  });
  failure.catch(() => undefined);
  const decoder = createDecoder(job, state, (error) => rejectFailure(error));
  try {
    await feedFrames(decoder, job, state);
    await Promise.race([decoder.flush(), failure]);
  } finally {
    if (decoder.state !== "closed") decoder.close();
  }
  validateDecodeOutput(job, state);
  return state.out;
}

async function runDecodeJob(job: DecodeJob): Promise<void> {
  try {
    const samples = await decodeChunk(job);
    scope.postMessage({ type: "done", id: job.id, result: { samples } }, [samples.buffer as ArrayBuffer]);
  } catch (error) {
    postError(job.id, error);
  }
}

function createThrottledProgress(id: number): (fraction: number) => void {
  let lastAt = 0;
  return (fraction) => {
    const now = performance.now();
    if (now - lastAt < PROGRESS_INTERVAL_MS) return;
    lastAt = now;
    postProgress(id, fraction);
  };
}

function runEnvelopeJob(job: EnvelopeJob): void {
  try {
    const envelope = driveSync(
      onsetEnvelopeGenerator(job.samples, job.sampleRate, job.duration, {
        onProgress: createThrottledProgress(job.id),
      }),
    );
    scope.postMessage({ type: "done", id: job.id, result: envelope }, [
      envelope.values.buffer as ArrayBuffer,
      envelope.level.buffer as ArrayBuffer,
    ]);
  } catch (error) {
    postError(job.id, error);
  }
}

function runAnalyzeJob(job: AnalyzeJob): void {
  try {
    const analysis = driveSync(
      analyzeEnvelopeGenerator(job.envelope, job.duration, {
        onProgress: createThrottledProgress(job.id),
      }),
    );
    scope.postMessage({ type: "done", id: job.id, result: analysis as TempoAnalysis | null });
  } catch (error) {
    postError(job.id, error);
  }
}

function dispatch(message: WorkerJob): void {
  if (message.type === "decode") void runDecodeJob(message);
  else if (message.type === "envelope") runEnvelopeJob(message);
  else runAnalyzeJob(message);
}

scope.onmessage = (event: MessageEvent) => {
  const message = event.data as WorkerJob | null;
  if (!message || typeof message !== "object") return;
  dispatch(message);
};
