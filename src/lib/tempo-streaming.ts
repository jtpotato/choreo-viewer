import { analyzeEnvelopeGenerator } from "./tempo-analyze";
import { STREAM_FRAME_RATE, STREAM_SAMPLE_INTERVAL_MS } from "./tempo-constants";
import { createReporter, emitStage, type ProgressReporter } from "./tempo-callbacks";
import { driveAsync } from "./tempo-scheduler";
import type { OnsetEnvelope, TempoAnalysis, TempoAnalysisCallbacks, TempoSource } from "./tempo-types";
import { attempt, buildPrefixSums, clamp, isAborted } from "./tempo-util";

interface StreamingGraph {
  video: HTMLVideoElement;
  sourceNode: MediaElementAudioSourceNode;
  analyser: AnalyserNode;
  silentGain: GainNode;
  frequencies: Uint8Array<ArrayBuffer>;
  previous: Uint8Array<ArrayBuffer>;
  upperBin: number;
}

interface StreamingBuffers {
  times: number[];
  fluxes: number[];
  levels: number[];
}

interface StreamingSignals {
  times: number[];
  fluxes: number[];
  levels: number[];
}

function getStreamingAudioCtor(): typeof AudioContext | null {
  if (typeof window === "undefined" || typeof document === "undefined") return null;
  const scope = window as typeof window & { webkitAudioContext?: typeof AudioContext };
  const ctor = scope.AudioContext ?? scope.webkitAudioContext;
  return typeof ctor === "function" ? ctor : null;
}

function createStreamingGraph(context: AudioContext, url: string): StreamingGraph {
  const analyser = context.createAnalyser();
  analyser.fftSize = 2048;
  analyser.smoothingTimeConstant = 0.1;
  const binCount = analyser.frequencyBinCount;
  const frequencies = new Uint8Array(new ArrayBuffer(binCount));
  const previous = new Uint8Array(new ArrayBuffer(binCount));
  const upperBin = Math.min(430, Math.floor(binCount * 0.42));
  const silentGain = context.createGain();
  silentGain.gain.value = 0;
  analyser.connect(silentGain);
  silentGain.connect(context.destination);
  const video = document.createElement("video");
  video.preload = "auto";
  video.playsInline = true;
  video.controls = false;
  video.disableRemotePlayback = true;
  video.disablePictureInPicture = true;
  video.setAttribute("aria-hidden", "true");
  Object.assign(video.style, {
    position: "fixed",
    left: "-2px",
    top: "-2px",
    width: "1px",
    height: "1px",
    opacity: "0",
    pointerEvents: "none",
  });
  document.body.append(video);
  video.src = url;
  const sourceNode = context.createMediaElementSource(video);
  sourceNode.connect(analyser);
  return { video, sourceNode, analyser, silentGain, frequencies, previous, upperBin };
}

function computeSpectralFlux(graph: StreamingGraph): { flux: number; energy: number } {
  graph.analyser.getByteFrequencyData(graph.frequencies);
  let flux = 0;
  let energy = 0;
  for (let bin = 2; bin < graph.upperBin; bin += 1) {
    const value = graph.frequencies[bin] ?? 0;
    flux += Math.max(0, value - (graph.previous[bin] ?? 0));
    energy += value;
    graph.previous[bin] = value;
  }
  return { flux, energy };
}

function recordStreamingFrame(
  graph: StreamingGraph,
  buffers: StreamingBuffers,
  duration: number,
  report: ProgressReporter,
): boolean {
  const time = graph.video.currentTime;
  const { flux, energy } = computeSpectralFlux(graph);
  buffers.times.push(time);
  buffers.fluxes.push(flux / Math.max(1, graph.upperBin - 2));
  buffers.levels.push(energy / Math.max(1, (graph.upperBin - 2) * 255));
  report(0.05 + 0.75 * clamp(time / duration, 0, 1));
  return graph.video.ended || time >= duration - 0.03;
}

interface CaptureInput {
  graph: StreamingGraph;
  buffers: StreamingBuffers;
  duration: number;
  report: ProgressReporter;
  signal: AbortSignal | undefined;
}

function captureStreamingFrames(input: CaptureInput): Promise<boolean> {
  const { graph, buffers, duration, report, signal } = input;
  return new Promise((resolve) => {
    let timer = 0;
    let finished = false;
    let failure = false;
    let settled = false;
    let stop: () => void = () => undefined;
    const onAbort = () => {
      finished = true;
      stop();
    };
    const onError = () => {
      failure = true;
      finished = true;
      stop();
    };
    const onEnded = () => {
      finished = true;
    };
    stop = () => {
      if (settled) return;
      settled = true;
      if (timer) {
        window.clearInterval(timer);
        timer = 0;
      }
      signal?.removeEventListener("abort", onAbort);
      graph.video.removeEventListener("error", onError);
      graph.video.removeEventListener("ended", onEnded);
      resolve(failure);
    };
    if (isAborted(signal)) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    graph.video.addEventListener("error", onError, { once: true });
    graph.video.addEventListener("ended", onEnded);
    timer = window.setInterval(() => {
      if (!finished) {
        if (isAborted(signal)) finished = true;
        else finished = recordStreamingFrame(graph, buffers, duration, report);
      }
      if (finished) stop();
    }, STREAM_SAMPLE_INTERVAL_MS);
  });
}

function interpolateValue(times: number[], values: number[], pointer: number, time: number): number {
  const t0 = times[pointer] ?? 0;
  const t1 = times[pointer + 1] ?? t0;
  const v0 = values[pointer] ?? 0;
  const v1 = values[pointer + 1] ?? v0;
  const alpha = t1 > t0 ? clamp((time - t0) / (t1 - t0), 0, 1) : 0;
  return v0 + (v1 - v0) * alpha;
}

function interpolateStreamingSignals(
  signals: StreamingSignals,
  frameRate: number,
  totalFrames: number,
): { rawFlux: Float32Array; level: Float32Array } {
  const rawFlux = new Float32Array(totalFrames);
  const level = new Float32Array(totalFrames);
  let pointer = 0;
  for (let frame = 0; frame < totalFrames; frame += 1) {
    const time = frame / frameRate;
    while (pointer + 1 < signals.times.length && (signals.times[pointer + 1] ?? 0) <= time) {
      pointer += 1;
    }
    rawFlux[frame] = interpolateValue(signals.times, signals.fluxes, pointer, time);
    level[frame] = interpolateValue(signals.times, signals.levels, pointer, time);
  }
  return { rawFlux, level };
}

function centerFluxValues(rawFlux: Float32Array, frameRate: number): Float32Array {
  const totalFrames = rawFlux.length;
  const halfWindow = Math.max(1, Math.round(frameRate * 0.25));
  const prefix = buildPrefixSums(rawFlux);
  const values = new Float32Array(totalFrames);
  for (let frame = 0; frame < totalFrames; frame += 1) {
    const low = Math.max(0, frame - halfWindow);
    const high = Math.min(totalFrames, frame + halfWindow + 1);
    const mean = ((prefix[high] ?? 0) - (prefix[low] ?? 0)) / (high - low);
    const value = (rawFlux[frame] ?? 0) - mean;
    values[frame] = value > 0 ? value : 0;
  }
  return values;
}

function buildStreamingEnvelope(
  times: number[],
  fluxes: number[],
  levels: number[],
  duration: number,
): OnsetEnvelope {
  const frameRate = STREAM_FRAME_RATE;
  const totalFrames = Math.max(1, Math.ceil(duration * frameRate) + 1);
  const { rawFlux, level } = interpolateStreamingSignals(
    { times, fluxes, levels },
    frameRate,
    totalFrames,
  );
  const values = centerFluxValues(rawFlux, frameRate);
  return { values, level, frameRate, duration };
}

function resolveStreamingDuration(sourceDuration: number, videoDuration: number): number | null {
  const duration = sourceDuration > 0 ? sourceDuration : videoDuration;
  if (!(duration > 0) || !Number.isFinite(duration)) return null;
  return duration;
}

export async function analyzeTempoStreaming(
  source: TempoSource,
  callbacks: TempoAnalysisCallbacks,
  signal?: AbortSignal,
): Promise<TempoAnalysis | null> {
  const AudioCtor = getStreamingAudioCtor();
  if (!AudioCtor) return null;
  const report = createReporter(callbacks, signal);
  if (isAborted(signal)) return null;
  let context: AudioContext | null = null;
  let graph: StreamingGraph | null = null;
  try {
    report(0, true);
    context = new AudioCtor();
    graph = createStreamingGraph(context, source.url);
    await context.resume();
    await graph.video.play();
    if (isAborted(signal)) return null;
    emitStage(callbacks, "analyze");
    const duration = resolveStreamingDuration(source.duration, graph.video.duration);
    if (duration === null) return null;
    const buffers: StreamingBuffers = { times: [], fluxes: [], levels: [] };
    const failure = await captureStreamingFrames({ graph, buffers, duration, report, signal });
    if (isAborted(signal) || failure || buffers.times.length < 8) return null;
    const envelope = buildStreamingEnvelope(buffers.times, buffers.fluxes, buffers.levels, duration);
    emitStage(callbacks, "track");
    report(0.8);
    const analysis = await driveAsync(
      analyzeEnvelopeGenerator(envelope, duration, {
        onProgress: (fraction) => report(0.8 + 0.2 * fraction),
      }),
      signal,
    );
    if (isAborted(signal)) return null;
    report(1, true);
    return analysis;
  } catch {
    return null;
  } finally {
    attempt(() => {
      graph?.video.pause();
      if (graph) {
        graph.video.removeAttribute("src");
        graph.video.load();
        graph.video.remove();
      }
    });
    attempt(() => {
      graph?.sourceNode.disconnect();
      graph?.analyser.disconnect();
      graph?.silentGain.disconnect();
    });
    if (context) void context.close().catch(() => undefined);
  }
}
