import { CHANGE_ABS_BPM, CHANGE_REL, TEMPO_CENTER, TEMPO_PRIOR_SIGMA } from "./tempo-constants";

export function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

export function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function clamp(value: number, low: number, high: number): number {
  return value < low ? low : value > high ? high : value;
}

export function tempoPrior(bpm: number): number {
  const x = Math.log2(bpm / TEMPO_CENTER) / TEMPO_PRIOR_SIGMA;
  return Math.exp(-0.5 * x * x);
}

export function differs(a: number, b: number): boolean {
  return Math.abs(a - b) > Math.max(CHANGE_ABS_BPM, CHANGE_REL * Math.min(a, b));
}

export function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

export function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

export function attempt(action: () => void): void {
  try {
    action();
  } catch {
    return;
  }
}

export function buildPrefixSums(values: Float32Array): Float64Array {
  const prefix = new Float64Array(values.length + 1);
  for (let index = 0; index < values.length; index += 1) {
    prefix[index + 1] = (prefix[index] ?? 0) + (values[index] ?? 0);
  }
  return prefix;
}

export function sampleRangeAt(values: Float32Array, start: number, end: number, frame: number): number {
  if (frame <= start) return values[start] ?? 0;
  if (frame >= end - 1) return values[end - 1] ?? 0;
  const index = Math.floor(frame);
  const fraction = frame - index;
  const left = values[index] ?? 0;
  const right = values[index + 1] ?? 0;
  return left + (right - left) * fraction;
}
