export interface TempoSegment {
  startTime: number;
  bpm: number;
}

export interface TempoAnalysis {
  segments: TempoSegment[];
  beatTimes: number[];
  firstSignalAt: number | null;
  confidence: number;
}

export interface TempoAnalysisCallbacks {
  onProgress: (fraction: number) => void;
  onStage?: (stage: "decode" | "analyze" | "track") => void;
}

export interface TempoSource {
  url: string;
  duration: number;
}

export interface OnsetEnvelope {
  values: Float32Array;
  level: Float32Array;
  frameRate: number;
  duration: number;
}

export interface TempoEstimate {
  bpm: number;
  phaseSeconds: number;
  phaseFrames: number;
  periodFrames: number;
  autocorrPeak: number;
  beatMean: number;
  prominence: number;
  beatCount: number;
}

export interface OnsetOptions {
  onProgress?: (fraction: number) => void;
}

export interface AnalyzeOptions {
  onProgress?: (fraction: number) => void;
}

export interface Fft {
  size: number;
  transform: (re: Float32Array, im: Float32Array) => void;
}

export interface SignalSlice {
  values: Float32Array;
  frameRate: number;
  start: number;
  end: number;
  meanEnv: number;
}

export interface TempoScratch {
  ac: Float32Array;
  scores: Float32Array;
  prefix: Float64Array;
  centered: Float32Array;
}

export interface CombStats {
  phaseFrames: number;
  beatMean: number;
  beatSum: number;
  count: number;
  evenMean: number;
  oddMean: number;
  evenCount: number;
  oddCount: number;
  halfMean: number;
  halfCount: number;
  prominence: number;
}

export interface RefinedTempo {
  bpm: number;
  periodFrames: number;
  phaseFrames: number;
  stats: CombStats;
}

export interface TempoCandidate {
  bpm: number;
  period: number;
  stats: CombStats;
  score: number;
}

export interface EstimateOptions {
  hintBpm?: number;
  topK?: number;
  phaseStep?: number;
  refineBpm?: boolean;
}

export interface EstimateRangeInput {
  values: Float32Array;
  frameRate: number;
  startFrame: number;
  endFrame: number;
  options?: EstimateOptions;
  scratch?: TempoScratch;
}

export interface WindowEstimate {
  start: number;
  end: number;
  center: number;
  bpm: number;
  prominence: number;
  autocorrPeak: number;
  valid: boolean;
}

export interface RoughSegment {
  startTime: number;
  endTime: number;
  hintBpm: number | null;
}

export interface SegmentState {
  startTime: number;
  endTime: number;
  bpm: number;
  phaseSeconds: number;
  autocorrPeak: number;
  prominence: number;
  beatMean: number;
  valid: boolean;
}

export type DecodeResult =
  | { kind: "samples"; samples: Float32Array; sampleRate: number; duration: number }
  | { kind: "fallback" }
  | { kind: "failed" };
