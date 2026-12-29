import { MAIN_THREAD_BUDGET_MS, TARGET_SAMPLE_RATE } from "./tempo-constants";
import type { ProgressReporter } from "./tempo-callbacks";
import { yieldToMain } from "./tempo-scheduler";
import type { DecodeResult, TempoSource } from "./tempo-types";
import { isAborted, nowMs } from "./tempo-util";

type OfflineAudioContextCtor = new (
  channels: number,
  length: number,
  sampleRate: number,
) => OfflineAudioContext;

function getOfflineAudioContextCtor(): OfflineAudioContextCtor | null {
  const scope = globalThis as typeof globalThis & {
    webkitOfflineAudioContext?: OfflineAudioContextCtor;
  };
  const ctor = scope.OfflineAudioContext ?? scope.webkitOfflineAudioContext;
  if (typeof ctor !== "function") return null;
  if (typeof ctor.prototype?.decodeAudioData !== "function") return null;
  return ctor;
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

function integerSample(
  channelData: Float32Array[],
  index: number,
  step: number,
  sourceLength: number,
): number {
  const start = index * step;
  let sum = 0;
  let count = 0;
  for (const data of channelData) {
    for (let offset = 0; offset < step; offset += 1) {
      const sourceIndex = start + offset;
      if (sourceIndex >= sourceLength) continue;
      sum += data[sourceIndex] ?? 0;
      count += 1;
    }
  }
  return count ? sum / count : 0;
}

function fractionalSample(
  channelData: Float32Array[],
  index: number,
  ratio: number,
  sourceLength: number,
): number {
  const start = index * ratio;
  const end = Math.min(sourceLength, start + ratio);
  const first = Math.floor(start);
  const last = Math.min(sourceLength, Math.ceil(end));
  let sum = 0;
  let weightSum = 0;
  for (const data of channelData) {
    for (let sourceIndex = first; sourceIndex < last; sourceIndex += 1) {
      const overlap = Math.min(sourceIndex + 1, end) - Math.max(sourceIndex, start);
      if (overlap <= 0) continue;
      sum += (data[sourceIndex] ?? 0) * overlap;
      weightSum += overlap;
    }
  }
  return weightSum > 0 ? sum / weightSum : 0;
}

interface BufferPacing {
  index: number;
  outputLength: number;
  signal: AbortSignal | undefined;
  lastYield: number;
  onProgress: (fraction: number) => void;
}

async function paceBufferLoop(pacing: BufferPacing): Promise<number | null> {
  if ((pacing.index & 4095) !== 0) return pacing.lastYield;
  if (pacing.signal?.aborted) return null;
  let lastYield = pacing.lastYield;
  const now = nowMs();
  if (now - lastYield >= MAIN_THREAD_BUDGET_MS) {
    await yieldToMain();
    lastYield = nowMs();
    if (pacing.signal?.aborted) return null;
  }
  pacing.onProgress(pacing.index / pacing.outputLength);
  return lastYield;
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
  const channelData = channelDataOf(buffer);
  const ratio = sourceRate / targetRate;
  const outputLength = Math.max(1, Math.ceil(sourceLength / ratio));
  const output = new Float32Array(outputLength);
  const integerRatio = Math.abs(ratio - Math.round(ratio)) < 1e-6 && Math.round(ratio) >= 1;
  const step = Math.round(ratio);
  let lastYield = nowMs();
  for (let index = 0; index < outputLength; index += 1) {
    const nextYield = await paceBufferLoop({ index, outputLength, signal, lastYield, onProgress });
    if (nextYield === null) return null;
    lastYield = nextYield;
    output[index] = integerRatio
      ? integerSample(channelData, index, step, sourceLength)
      : fractionalSample(channelData, index, ratio, sourceLength);
  }
  onProgress(1);
  return { samples: output, sampleRate: Math.min(sourceRate, targetRate) };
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

async function fetchAudioData(
  url: string,
  signal: AbortSignal | undefined,
): Promise<ArrayBuffer | null> {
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

export async function loadAudioSamples(
  source: TempoSource,
  report: ProgressReporter,
  signal: AbortSignal | undefined,
): Promise<DecodeResult> {
  const OfflineCtor = getOfflineAudioContextCtor();
  if (!OfflineCtor) return { kind: "fallback" };
  if (!source.url) return { kind: "failed" };
  const data = await fetchAudioData(source.url, signal);
  if (!data || isAborted(signal)) return { kind: "failed" };
  report(0.08);
  const context = createOfflineContext(OfflineCtor);
  if (!context) return { kind: "fallback" };
  const decoded = await decodeWithAbort(context, data, signal);
  if (!decoded) return { kind: "failed" };
  return decodeMonoSamples(decoded, source, report, signal);
}
