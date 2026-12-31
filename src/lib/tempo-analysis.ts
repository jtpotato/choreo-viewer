import { createReporter, emitStage } from "./tempo-callbacks";
import { loadAudioSamples } from "./tempo-decode";
import { analyzeEnvelopeOffloaded, computeOnsetEnvelopeOffloaded } from "./tempo-offload";
import { analyzeTempoStreaming } from "./tempo-streaming";
import type { TempoAnalysis, TempoAnalysisCallbacks, TempoSource } from "./tempo-types";

export { TARGET_SAMPLE_RATE } from "./tempo-constants";
export {
  computeOnsetEnvelope,
  computeOnsetEnvelopeChunked,
  onsetEnvelopeGenerator,
} from "./tempo-envelope";
export { estimateTempoInRange } from "./tempo-estimate";
export {
  analyzeEnvelope,
  analyzeEnvelopeChunked,
  analyzeEnvelopeGenerator,
} from "./tempo-analyze";
export { analyzeTempoStreaming } from "./tempo-streaming";
export type {
  AnalyzeOptions,
  OnsetEnvelope,
  OnsetOptions,
  TempoAnalysis,
  TempoAnalysisCallbacks,
  TempoEstimate,
  TempoSegment,
  TempoSource,
} from "./tempo-types";

export async function analyzeTempo(
  source: TempoSource,
  callbacks: TempoAnalysisCallbacks,
  signal?: AbortSignal,
): Promise<TempoAnalysis | null> {
  const report = createReporter(callbacks, signal);
  if (signal?.aborted) return null;
  try {
    emitStage(callbacks, "decode");
    report(0, true);
    const decoded = await loadAudioSamples(source, report, signal);
    if (signal?.aborted) return null;
    if (decoded.kind === "fallback") return analyzeTempoStreaming(source, callbacks, signal);
    if (decoded.kind === "failed") {
      report(1, true);
      return null;
    }
    emitStage(callbacks, "analyze");
    report(0.3);
    const envelope = await computeOnsetEnvelopeOffloaded(decoded.samples, decoded.sampleRate, decoded.duration, {
      signal,
      onProgress: (fraction) => report(0.3 + 0.4 * fraction),
    });
    if (!envelope || signal?.aborted) return null;
    emitStage(callbacks, "track");
    report(0.72);
    const analysis = await analyzeEnvelopeOffloaded(envelope, decoded.duration, {
      signal,
      onProgress: (fraction) => report(0.72 + 0.28 * fraction),
    });
    if (signal?.aborted) return null;
    report(1, true);
    return analysis;
  } catch {
    return null;
  }
}
