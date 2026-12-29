import { PROGRESS_INTERVAL_MS } from "./tempo-constants";
import type { TempoAnalysisCallbacks } from "./tempo-types";
import { clamp, nowMs } from "./tempo-util";

export type ProgressReporter = (fraction: number, force?: boolean) => void;

export function createReporter(
  callbacks: TempoAnalysisCallbacks,
  signal: AbortSignal | undefined,
): ProgressReporter {
  let lastEmit = -Infinity;
  let lastFraction = -1;
  return (fraction, force = false) => {
    if (signal?.aborted) return;
    const clamped = clamp(fraction, 0, 1);
    const now = nowMs();
    if (!force && (now - lastEmit < PROGRESS_INTERVAL_MS || clamped <= lastFraction)) return;
    lastEmit = now;
    lastFraction = clamped;
    try {
      callbacks.onProgress(clamped);
    } catch {
      return;
    }
  };
}

export function emitStage(
  callbacks: TempoAnalysisCallbacks,
  stage: "decode" | "analyze" | "track",
): void {
  try {
    callbacks.onStage?.(stage);
  } catch {
    return;
  }
}
