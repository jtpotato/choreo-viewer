import type { OnsetEnvelope, TempoAnalysis } from "./tempo-types";

export interface DecodeChunkPlan {
  bytes: ArrayBuffer;
  offsets: Uint32Array;
  sizes: Uint32Array;
  durations: Uint32Array;
  firstSample: number;
  outStart: number;
  outEnd: number;
}

export interface DecodeJob extends DecodeChunkPlan {
  type: "decode";
  codec: string;
  sampleRate: number;
  channels: number;
  description: Uint8Array | null;
  timescale: number;
  frameSize: number;
  origin: number;
  ratio: number;
  integerStep: number;
}

export interface EnvelopeJob {
  type: "envelope";
  samples: Float32Array;
  sampleRate: number;
  duration?: number;
}

export interface AnalyzeJob {
  type: "analyze";
  envelope: OnsetEnvelope;
  duration?: number;
}

export type WorkerJob = DecodeJob | EnvelopeJob | AnalyzeJob;
export type WorkerJobType = WorkerJob["type"];
export type WorkerJobOf<K extends WorkerJobType> = Extract<WorkerJob, { type: K }>;

export interface WorkerResultMap {
  decode: { samples: Float32Array };
  envelope: OnsetEnvelope;
  analyze: TempoAnalysis | null;
}

export type WorkerRequest = WorkerJob & { id: number };
export type WorkerRequestOf<K extends WorkerJobType> = Extract<WorkerJob, { type: K }> & { id: number };

export interface WorkerProgressReply {
  type: "progress";
  id: number;
  fraction: number;
}

export interface WorkerDoneReply<R> {
  type: "done";
  id: number;
  result: R;
}

export interface WorkerErrorReply {
  type: "error";
  id: number;
  message: string;
}

export type WorkerReply<R> = WorkerProgressReply | WorkerDoneReply<R> | WorkerErrorReply;
