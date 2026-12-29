import type { Fft } from "./tempo-types";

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

function buildTrigTables(size: number): { cosTable: Float32Array; sinTable: Float32Array } {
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

function applyBitReversal(re: Float32Array, im: Float32Array, rev: Uint16Array, size: number): void {
  for (let index = 0; index < size; index += 1) {
    const target = rev[index] ?? 0;
    if (target <= index) continue;
    const real = re[index] ?? 0;
    re[index] = re[target] ?? 0;
    re[target] = real;
    const imaginary = im[index] ?? 0;
    im[index] = im[target] ?? 0;
    im[target] = imaginary;
  }
}

interface FftTables {
  cosTable: Float32Array;
  sinTable: Float32Array;
  size: number;
}

function applyButterflies(re: Float32Array, im: Float32Array, tables: FftTables): void {
  const { cosTable, sinTable, size } = tables;
  for (let length = 2; length <= size; length <<= 1) {
    const halfLength = length >> 1;
    const step = size / length;
    for (let base = 0; base < size; base += length) {
      for (let offset = 0; offset < halfLength; offset += 1) {
        const tableIndex = offset * step;
        const cos = cosTable[tableIndex] ?? 0;
        const sin = sinTable[tableIndex] ?? 0;
        const left = base + offset;
        const right = left + halfLength;
        const rightReal = re[right] ?? 0;
        const rightImag = im[right] ?? 0;
        const rotatedReal = rightReal * cos - rightImag * sin;
        const rotatedImag = rightReal * sin + rightImag * cos;
        const leftReal = re[left] ?? 0;
        const leftImag = im[left] ?? 0;
        re[right] = leftReal - rotatedReal;
        im[right] = leftImag - rotatedImag;
        re[left] = leftReal + rotatedReal;
        im[left] = leftImag + rotatedImag;
      }
    }
  }
}

export function createFft(size: number): Fft {
  const levels = Math.round(Math.log2(size));
  const rev = bitReversePermutation(size, levels);
  const { cosTable, sinTable } = buildTrigTables(size);
  return {
    size,
    transform(re, im) {
      applyBitReversal(re, im, rev, size);
      applyButterflies(re, im, { cosTable, sinTable, size });
    },
  };
}
