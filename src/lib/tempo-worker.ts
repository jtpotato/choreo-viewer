import { analyzeEnvelopeGenerator } from "./tempo-analyze";
import {
  createResampler,
  processResamplerChunk,
  type ResamplerState,
} from "./tempo-decode-plan";
import { onsetEnvelopeGenerator } from "./tempo-envelope";
import { driveSync } from "./tempo-scheduler";
import type {
  DecodeJob,
  WorkerDoneReply,
  WorkerErrorReply,
  WorkerJobType,
  WorkerProgressReply,
  WorkerReply,
  WorkerRequest,
  WorkerRequestOf,
  WorkerResultMap,
} from "./tempo-worker-protocol";

interface WorkerScope {
  postMessage(message: WorkerReply<unknown>, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent) => void) | null;
}

interface DecodeState {
  jobId: number;
  resampler: ResamplerState;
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
  const reply: WorkerProgressReply = { type: "progress", id, fraction };
  scope.postMessage(reply);
}

function postError(id: number, error: unknown): void {
  const reply: WorkerErrorReply = { type: "error", id, message: error instanceof Error ? error.message : String(error) };
  scope.postMessage(reply);
}

function postDone<K extends WorkerJobType>(
  job: WorkerRequestOf<K>,
  result: WorkerResultMap[K],
  transfer?: Transferable[],
): void {
  const reply: WorkerDoneReply<WorkerResultMap[K]> = { type: "done", id: job.id, result };
  scope.postMessage(reply, transfer);
}

function createDecodeState(job: WorkerRequestOf<"decode">): DecodeState {
  return {
    jobId: job.id,
    resampler: createResampler({
      origin: job.origin,
      ratio: job.ratio,
      integerStep: job.integerStep,
      firstSample: job.firstSample,
      outStart: job.outStart,
      outEnd: job.outEnd,
    }),
    decodedFrames: 0,
    expectedFrames: job.offsets.length * job.frameSize,
    mono: new Float32Array(0),
    left: new Float32Array(0),
    right: new Float32Array(0),
    error: null,
    lastProgressAt: 0,
  };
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
    processResamplerChunk(state.resampler, mono, frames);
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
  const resampler = state.resampler;
  if (state.error) throw state.error;
  if (state.decodedFrames !== state.expectedFrames) throw new Error("decoded frame count mismatch");
  if (job.ratio <= 1 && resampler.sampleIndex < job.origin + job.outEnd) throw new Error("direct output incomplete");
  if (job.integerStep > 0 && resampler.sampleIndex < job.origin + job.outEnd * job.integerStep) {
    throw new Error("resample output incomplete");
  }
  if (job.ratio > 1 && job.integerStep === 0 && resampler.outIdx !== resampler.outLen) {
    throw new Error("resample output incomplete");
  }
}

async function decodeChunk(job: WorkerRequestOf<"decode">): Promise<Float32Array> {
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
  return state.resampler.out;
}

async function runDecodeJob(job: WorkerRequestOf<"decode">): Promise<void> {
  try {
    const samples = await decodeChunk(job);
    postDone(job, { samples }, [samples.buffer as ArrayBuffer]);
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

function runEnvelopeJob(job: WorkerRequestOf<"envelope">): void {
  try {
    const envelope = driveSync(
      onsetEnvelopeGenerator(job.samples, job.sampleRate, job.duration, {
        onProgress: createThrottledProgress(job.id),
      }),
    );
    postDone(job, envelope, [
      envelope.values.buffer as ArrayBuffer,
      envelope.level.buffer as ArrayBuffer,
    ]);
  } catch (error) {
    postError(job.id, error);
  }
}

function runAnalyzeJob(job: WorkerRequestOf<"analyze">): void {
  try {
    const analysis = driveSync(
      analyzeEnvelopeGenerator(job.envelope, job.duration, {
        onProgress: createThrottledProgress(job.id),
      }),
    );
    postDone(job, analysis);
  } catch (error) {
    postError(job.id, error);
  }
}

function dispatch(message: WorkerRequest): void {
  if (message.type === "decode") void runDecodeJob(message);
  else if (message.type === "envelope") runEnvelopeJob(message);
  else runAnalyzeJob(message);
}

scope.onmessage = (event: MessageEvent) => {
  const message = event.data as WorkerRequest | null;
  if (!message || typeof message !== "object") return;
  dispatch(message);
};
