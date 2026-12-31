import { MAIN_THREAD_BUDGET_MS, TARGET_SAMPLE_RATE } from "./tempo-constants";
import type { ProgressReporter } from "./tempo-callbacks";
import {
  buildDecodePlan,
  downsampleFractionalBlock,
  downsampleIntegerBlock,
  type DecodePlan,
  type DownsampleContext,
} from "./tempo-decode-plan";
import { demuxMp4Audio, type Mp4AudioTrack } from "./tempo-mp4";
import { yieldToMain } from "./tempo-scheduler";
import type { DecodeResult, TempoSource } from "./tempo-types";
import { isAborted, nowMs } from "./tempo-util";
import { maxWorkerCount, runWorkerJob, workersSupported } from "./tempo-worker-client";
import type { DecodeChunkPlan, DecodeJob } from "./tempo-worker-protocol";

type OfflineAudioContextCtor = new (
  channels: number,
  length: number,
  sampleRate: number,
) => OfflineAudioContext;

const DOWNSAMPLE_BLOCK = 16384;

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
    if (integerRatio) downsampleIntegerBlock(ctx, rounded, start, end);
    else downsampleFractionalBlock(ctx, ratio, start, end);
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

interface DecodeProgressState {
  fractions: number[];
  report: ProgressReporter;
}

function decodeJobMessage(plan: DecodePlan, track: Mp4AudioTrack, job: DecodeChunkPlan): DecodeJob {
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
  const outcome = await runWorkerJob(decodeJobMessage(input.plan, input.track, input.job), {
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
  const plan = buildDecodePlan(data, track, maxWorkerCount());
  if (!plan) return null;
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
