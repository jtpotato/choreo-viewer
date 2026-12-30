import type { Fft } from "./tempo-types";

export interface RealFftPlan {
  size: number;
  half: number;
  cosTable: Float32Array;
  sinTable: Float32Array;
  transform: (re: Float32Array, im: Float32Array) => void;
}

function bitReversePermutation(size: number, levels: number): Uint16Array {
  const rev = new Uint16Array(size);
  for (let index = 0; index < size; index += 1) {
    let x = index;
    let reversed = 0;
    for (let bit = 0; bit < levels; bit += 1) {
      reversed = (reversed << 1) | (x & 1);
      x >>= 1;
    }
    rev[index] = reversed;
  }
  return rev;
}

function levelsFor(size: number): number {
  let levels = 0;
  let current = size;
  while (current > 1) {
    levels += 1;
    current >>= 1;
  }
  return levels;
}

function applyBitReversal(re: Float32Array, im: Float32Array, rev: Uint16Array): void {
  const size = rev.length;
  for (let index = 0; index < size; index += 1) {
    const target = rev[index];
    if (target <= index) continue;
    const real = re[index];
    re[index] = re[target];
    re[target] = real;
    const imaginary = im[index];
    im[index] = im[target];
    im[target] = imaginary;
  }
}

interface ButterflyTables {
  cosTable: Float32Array;
  sinTable: Float32Array;
  stride: number;
}

function applyButterflies(re: Float32Array, im: Float32Array, tables: ButterflyTables): void {
  const { cosTable, sinTable, stride } = tables;
  const size = re.length;
  for (let length = 2; length <= size; length <<= 1) {
    const halfLength = length >> 1;
    const step = (size / length) * stride;
    for (let base = 0; base < size; base += length) {
      for (let offset = 0; offset < halfLength; offset += 1) {
        const tableIndex = offset * step;
        const cos = cosTable[tableIndex];
        const sin = sinTable[tableIndex];
        const left = base + offset;
        const right = left + halfLength;
        const rightReal = re[right];
        const rightImag = im[right];
        const rotatedReal = rightReal * cos - rightImag * sin;
        const rotatedImag = rightReal * sin + rightImag * cos;
        const leftReal = re[left];
        const leftImag = im[left];
        re[right] = leftReal - rotatedReal;
        im[right] = leftImag - rotatedImag;
        re[left] = leftReal + rotatedReal;
        im[left] = leftImag + rotatedImag;
      }
    }
  }
}

function buildSignedTrigTables(size: number): { cosTable: Float32Array; sinTable: Float32Array } {
  const half = size >> 1;
  const cosTable = new Float32Array(half);
  const sinTable = new Float32Array(half);
  for (let index = 0; index < half; index += 1) {
    const angle = (-2 * Math.PI * index) / size;
    cosTable[index] = Math.cos(angle);
    sinTable[index] = Math.sin(angle);
  }
  return { cosTable, sinTable };
}

export function createFft(size: number): Fft {
  const rev = bitReversePermutation(size, levelsFor(size));
  const { cosTable, sinTable } = buildSignedTrigTables(size);
  return {
    size,
    transform(re, im) {
      applyBitReversal(re, im, rev);
      applyButterflies(re, im, { cosTable, sinTable, stride: 1 });
    },
  };
}

function buildRealTrigTables(size: number): { cosTable: Float32Array; sinTable: Float32Array } {
  const half = size >> 1;
  const cosTable = new Float32Array(half + 1);
  const sinTable = new Float32Array(half + 1);
  for (let index = 0; index <= half; index += 1) {
    const angle = (2 * Math.PI * index) / size;
    cosTable[index] = Math.cos(angle);
    sinTable[index] = -Math.sin(angle);
  }
  return { cosTable, sinTable };
}

export function createRealFft(size: number): RealFftPlan {
  const half = size >> 1;
  const rev = bitReversePermutation(half, levelsFor(half));
  const { cosTable, sinTable } = buildRealTrigTables(size);
  return {
    size,
    half,
    cosTable,
    sinTable,
    transform(re, im) {
      applyBitReversal(re, im, rev);
      applyButterflies(re, im, { cosTable, sinTable, stride: 2 });
    },
  };
}
