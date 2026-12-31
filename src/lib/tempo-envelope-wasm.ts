import { LOG_GAMMA } from "./tempo-constants";
import { ENVELOPE_KERNEL_BASE64 } from "./tempo-envelope-wasm-binary";

const MAX_FRAME_SIZE = 1024;
const CHUNK_FRAME_CAP = 1020;

export function envelopeScale(frameSize: number): number {
  return (LOG_GAMMA * 2) / frameSize;
}

export interface EnvelopeTables {
  window: Float32Array;
  cos: Float32Array;
  sin: Float32Array;
  weights: Float32Array;
  maxBin: number;
}

export interface EnvelopeKernelSlot {
  chunkFrames: number;
  inputView: Float32Array;
  fluxView: Float32Array;
  levelView: Float32Array;
  process: (count: number) => void;
  release: () => void;
}

export interface EnvelopeKernel {
  acquire: (sampleRate: number, frameSize: number, hop: number) => EnvelopeKernelSlot | null;
}

interface KernelExports {
  memory: WebAssembly.Memory;
  alloc_slot: () => number;
  release_slot: (slot: number) => void;
  input_ptr: (slot: number) => number;
  flux_ptr: (slot: number) => number;
  level_ptr: (slot: number) => number;
  window_ptr: (slot: number) => number;
  cos_ptr: (slot: number) => number;
  sin_ptr: (slot: number) => number;
  weights_ptr: (slot: number) => number;
  scale_ptr: (slot: number) => number;
  input_capacity: () => number;
  init_slot: (slot: number, frameSize: number, hop: number, maxBin: number) => void;
  process_chunk: (slot: number, frameCount: number) => void;
}

interface SlotViews {
  input: Float32Array;
  flux: Float32Array;
  level: Float32Array;
  window: Float32Array;
  cos: Float32Array;
  sin: Float32Array;
  weights: Float32Array;
  scale: Float32Array;
}

const tableCache = new Map<string, EnvelopeTables>();

function buildTables(sampleRate: number, frameSize: number): EnvelopeTables {
  const half = frameSize >> 1;
  const window = new Float32Array(frameSize);
  for (let index = 0; index < half; index += 1) {
    window[index] = 0.5 - 0.5 * Math.cos((2 * Math.PI * (2 * index)) / frameSize);
    window[half + index] = 0.5 - 0.5 * Math.cos((2 * Math.PI * (2 * index + 1)) / frameSize);
  }
  const cos = new Float32Array(half + 1);
  const sin = new Float32Array(half + 1);
  for (let index = 0; index <= half; index += 1) {
    const angle = (2 * Math.PI * index) / frameSize;
    cos[index] = Math.cos(angle);
    sin[index] = -Math.sin(angle);
  }
  const binWidth = sampleRate / frameSize;
  const maxBin = Math.min(half - 1, Math.floor(4800 / binWidth));
  const weights = new Float32Array(maxBin + 1);
  for (let bin = 1; bin <= maxBin; bin += 1) {
    const frequency = bin * binWidth;
    weights[bin] = frequency < 35 ? 0.2 : frequency < 200 ? 1.4 : frequency < 1200 ? 0.9 : 0.35;
  }
  return { window, cos, sin, weights, maxBin };
}

export function envelopeTablesFor(sampleRate: number, frameSize: number): EnvelopeTables {
  const key = `${sampleRate}:${frameSize}`;
  const cached = tableCache.get(key);
  if (cached) return cached;
  const tables = buildTables(sampleRate, frameSize);
  tableCache.set(key, tables);
  return tables;
}

function decodeBase64(text: string): Uint8Array<ArrayBuffer> | null {
  try {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}

function loadExports(): KernelExports | null {
  const bytes = decodeBase64(ENVELOPE_KERNEL_BASE64);
  if (!bytes) return null;
  try {
    const module = new WebAssembly.Module(bytes);
    const instance = new WebAssembly.Instance(module, {});
    const exports = instance.exports as unknown as KernelExports;
    if (typeof exports.alloc_slot !== "function" || !(exports.memory instanceof WebAssembly.Memory)) return null;
    return exports;
  } catch {
    return null;
  }
}

function createSlotViews(exports: KernelExports, slot: number): SlotViews {
  const buffer = exports.memory.buffer;
  return {
    input: new Float32Array(buffer, exports.input_ptr(slot), exports.input_capacity()),
    flux: new Float32Array(buffer, exports.flux_ptr(slot), CHUNK_FRAME_CAP),
    level: new Float32Array(buffer, exports.level_ptr(slot), CHUNK_FRAME_CAP),
    window: new Float32Array(buffer, exports.window_ptr(slot), MAX_FRAME_SIZE),
    cos: new Float32Array(buffer, exports.cos_ptr(slot), MAX_FRAME_SIZE / 2 + 1),
    sin: new Float32Array(buffer, exports.sin_ptr(slot), MAX_FRAME_SIZE / 2 + 1),
    weights: new Float32Array(buffer, exports.weights_ptr(slot), MAX_FRAME_SIZE / 2 + 1),
    scale: new Float32Array(buffer, exports.scale_ptr(slot), 1),
  };
}

function chunkFramesFor(capacity: number, frameSize: number, hop: number): number {
  const raw = Math.min(CHUNK_FRAME_CAP, Math.floor((capacity - frameSize) / hop) + 1);
  return raw - (raw % 4);
}

function createKernel(exports: KernelExports): EnvelopeKernel {
  const capacity = exports.input_capacity();
  const slotViews = new Map<number, SlotViews>();
  const viewsFor = (slot: number): SlotViews => {
    const cached = slotViews.get(slot);
    if (cached) return cached;
    const views = createSlotViews(exports, slot);
    slotViews.set(slot, views);
    return views;
  };
  const acquire = (sampleRate: number, frameSize: number, hop: number): EnvelopeKernelSlot | null => {
    if (frameSize > MAX_FRAME_SIZE || frameSize < 32) return null;
    const chunkFrames = chunkFramesFor(capacity, frameSize, hop);
    if (chunkFrames < 4) return null;
    const slot = exports.alloc_slot();
    if (slot < 0) return null;
    const tables = envelopeTablesFor(sampleRate, frameSize);
    const views = viewsFor(slot);
    views.window.set(tables.window);
    views.cos.set(tables.cos);
    views.sin.set(tables.sin);
    views.weights.set(tables.weights);
    views.scale[0] = envelopeScale(frameSize);
    exports.init_slot(slot, frameSize, hop, tables.maxBin);
    return {
      chunkFrames,
      inputView: views.input,
      fluxView: views.flux,
      levelView: views.level,
      process: (count) => exports.process_chunk(slot, count),
      release: () => exports.release_slot(slot),
    };
  };
  return { acquire };
}

let cachedKernel: EnvelopeKernel | null | undefined;

export function getEnvelopeKernel(): EnvelopeKernel | null {
  if (cachedKernel === undefined) {
    const exports = loadExports();
    cachedKernel = exports ? createKernel(exports) : null;
  }
  return cachedKernel;
}
