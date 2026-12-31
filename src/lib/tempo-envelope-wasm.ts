import { LOG_GAMMA } from "./tempo-constants";
import { ENVELOPE_KERNEL_BASE64 } from "./tempo-envelope-wasm-binary";

const SLOT_COUNT = 4;
const MIN_FRAME_SIZE = 32;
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
  process: () => void;
  release: () => void;
}

export interface EnvelopeKernel {
  acquire: (sampleRate: number, frameSize: number, hop: number) => EnvelopeKernelSlot | null;
}

export interface EnvelopeKernelExports {
  memory: WebAssembly.Memory;
  alloc_slot: () => number;
  release_slot: (slot: number) => number;
  input_ptr: (slot: number) => number;
  flux_ptr: (slot: number) => number;
  level_ptr: (slot: number) => number;
  window_ptr: (slot: number) => number;
  cos_ptr: (slot: number) => number;
  sin_ptr: (slot: number) => number;
  weights_ptr: (slot: number) => number;
  scale_ptr: (slot: number) => number;
  input_capacity: () => number;
  init_slot: (slot: number, frameSize: number, hop: number, maxBin: number) => number;
  process_chunk: (slot: number) => number;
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

interface PreparedSlot {
  slot: number;
  chunkFrames: number;
  views: SlotViews;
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

const REQUIRED_EXPORTS = [
  "alloc_slot",
  "release_slot",
  "input_ptr",
  "flux_ptr",
  "level_ptr",
  "window_ptr",
  "cos_ptr",
  "sin_ptr",
  "weights_ptr",
  "scale_ptr",
  "input_capacity",
  "init_slot",
  "process_chunk",
] as const;

export function isEnvelopeKernelExports(value: unknown): value is EnvelopeKernelExports {
  if (typeof value !== "object" || value === null) return false;
  const exports = value as Record<string, unknown>;
  if (!(exports.memory instanceof WebAssembly.Memory)) return false;
  for (const name of REQUIRED_EXPORTS) {
    if (typeof exports[name] !== "function") return false;
  }
  return true;
}

export function loadEnvelopeKernelExports(): EnvelopeKernelExports | null {
  const bytes = decodeBase64(ENVELOPE_KERNEL_BASE64);
  if (!bytes) return null;
  try {
    const module = new WebAssembly.Module(bytes);
    const instance = new WebAssembly.Instance(module, {});
    return isEnvelopeKernelExports(instance.exports) ? instance.exports : null;
  } catch {
    return null;
  }
}

function floatView(buffer: ArrayBuffer, pointer: number, length: number): Float32Array | null {
  if (!Number.isInteger(pointer) || pointer <= 0 || pointer % 4 !== 0) return null;
  if (pointer + length * 4 > buffer.byteLength) return null;
  return new Float32Array(buffer, pointer, length);
}

function createSlotViews(exports: EnvelopeKernelExports, slot: number): SlotViews | null {
  const buffer = exports.memory.buffer;
  const input = floatView(buffer, exports.input_ptr(slot), exports.input_capacity());
  const flux = floatView(buffer, exports.flux_ptr(slot), CHUNK_FRAME_CAP);
  const level = floatView(buffer, exports.level_ptr(slot), CHUNK_FRAME_CAP);
  const window = floatView(buffer, exports.window_ptr(slot), MAX_FRAME_SIZE);
  const cos = floatView(buffer, exports.cos_ptr(slot), MAX_FRAME_SIZE / 2 + 1);
  const sin = floatView(buffer, exports.sin_ptr(slot), MAX_FRAME_SIZE / 2 + 1);
  const weights = floatView(buffer, exports.weights_ptr(slot), MAX_FRAME_SIZE / 2 + 1);
  const scale = floatView(buffer, exports.scale_ptr(slot), 1);
  if (!input || !flux || !level || !window || !cos || !sin || !weights || !scale) return null;
  return { input, flux, level, window, cos, sin, weights, scale };
}

function isValidFrameSize(frameSize: number): boolean {
  return (
    Number.isInteger(frameSize) &&
    frameSize >= MIN_FRAME_SIZE &&
    frameSize <= MAX_FRAME_SIZE &&
    (frameSize & (frameSize - 1)) === 0
  );
}

function validRateAndHop(sampleRate: number, hop: number): boolean {
  return (
    Number.isFinite(sampleRate) &&
    sampleRate > 0 &&
    Number.isInteger(hop) &&
    hop > 0 &&
    hop <= 0x7fffffff
  );
}

function validTables(tables: EnvelopeTables, frameSize: number): boolean {
  return Number.isInteger(tables.maxBin) && tables.maxBin >= 1 && tables.maxBin < frameSize >> 1;
}

function validScale(scale: number): boolean {
  return Number.isFinite(scale) && scale > 0;
}

function validChunkFrames(chunkFrames: number): boolean {
  return Number.isInteger(chunkFrames) && chunkFrames >= 4 && chunkFrames % 4 === 0 && chunkFrames <= CHUNK_FRAME_CAP;
}

function writeTables(views: SlotViews, tables: EnvelopeTables, scale: number): void {
  views.window.set(tables.window);
  views.cos.set(tables.cos);
  views.sin.set(tables.sin);
  views.weights.set(tables.weights);
  views.scale[0] = scale;
}

function prepareSlot(
  exports: EnvelopeKernelExports,
  sampleRate: number,
  frameSize: number,
  hop: number,
): PreparedSlot | null {
  if (!validRateAndHop(sampleRate, hop) || !isValidFrameSize(frameSize)) return null;
  const tables = envelopeTablesFor(sampleRate, frameSize);
  if (!validTables(tables, frameSize)) return null;
  const scale = envelopeScale(frameSize);
  if (!validScale(scale)) return null;
  const slot = exports.alloc_slot();
  if (!Number.isInteger(slot) || slot < 0 || slot >= SLOT_COUNT) return null;
  const views = createSlotViews(exports, slot);
  if (!views) {
    exports.release_slot(slot);
    return null;
  }
  writeTables(views, tables, scale);
  const chunkFrames = exports.init_slot(slot, frameSize, hop, tables.maxBin);
  if (!validChunkFrames(chunkFrames)) {
    exports.release_slot(slot);
    return null;
  }
  return { slot, chunkFrames, views };
}

export function createEnvelopeKernel(exports: EnvelopeKernelExports): EnvelopeKernel {
  return {
    acquire: (sampleRate, frameSize, hop) => {
      const prepared = prepareSlot(exports, sampleRate, frameSize, hop);
      if (!prepared) return null;
      let released = false;
      return {
        chunkFrames: prepared.chunkFrames,
        inputView: prepared.views.input,
        fluxView: prepared.views.flux,
        levelView: prepared.views.level,
        process: () => {
          const status = exports.process_chunk(prepared.slot);
          if (status !== 0) throw new Error(`envelope kernel rejected chunk (${status})`);
        },
        release: () => {
          if (released) return;
          released = true;
          exports.release_slot(prepared.slot);
        },
      };
    },
  };
}

let cachedKernel: EnvelopeKernel | null | undefined;

export function getEnvelopeKernel(): EnvelopeKernel | null {
  if (cachedKernel === undefined) {
    const exports = loadEnvelopeKernelExports();
    cachedKernel = exports ? createEnvelopeKernel(exports) : null;
  }
  return cachedKernel;
}
