import { describe, expect, test } from "bun:test";
import { createRng, randFloat } from "./property-testing";
import { computeOnsetEnvelope } from "./tempo-envelope";
import { createRealFft } from "./tempo-fft";

function naiveMagnitude(frame: Float32Array, bin: number): number {
  let real = 0;
  let imaginary = 0;
  for (let index = 0; index < frame.length; index += 1) {
    const angle = (-2 * Math.PI * bin * index) / frame.length;
    real += frame[index] * Math.cos(angle);
    imaginary += frame[index] * Math.sin(angle);
  }
  return Math.hypot(real, imaginary);
}

function realFftMagnitude(plan: ReturnType<typeof createRealFft>, frame: Float32Array, bin: number): number {
  const zr = new Float32Array(plan.half);
  const zi = new Float32Array(plan.half);
  for (let index = 0; index < plan.half; index += 1) {
    zr[index] = frame[2 * index];
    zi[index] = frame[2 * index + 1];
  }
  plan.transform(zr, zi);
  const mirror = plan.half - bin;
  const ar = zr[bin];
  const ai = zi[bin];
  const br = zr[mirror];
  const bi = zi[mirror];
  const er = (ar + br) * 0.5;
  const ei = (ai - bi) * 0.5;
  const dr = ar - br;
  const di = ai + bi;
  const ov = di * 0.5;
  const oi = dr * -0.5;
  const wr = plan.cosTable[bin];
  const wi = plan.sinTable[bin];
  const xr = er + wr * ov - wi * oi;
  const xi = ei + wr * oi + wi * ov;
  return Math.hypot(xr, xi);
}

describe("onset envelope invariants", () => {
  test("real FFT magnitudes match a naive DFT on seeded frames", () => {
    const rng = createRng(0x0ff7);
    for (const size of [64, 128, 256]) {
      const plan = createRealFft(size);
      for (let trial = 0; trial < 6; trial += 1) {
        const frame = new Float32Array(size);
        for (let index = 0; index < size; index += 1) frame[index] = randFloat(rng, -1, 1);
        for (let bin = 1; bin < plan.half; bin += 1) {
          const expected = naiveMagnitude(frame, bin);
          const actual = realFftMagnitude(plan, frame, bin);
          expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1e-3 * Math.max(1, expected));
        }
      }
    }
  });

  test("stationary tones produce no sustained flux", () => {
    const rng = createRng(0x51a7e);
    const sampleRate = 11025;
    for (let trial = 0; trial < 10; trial += 1) {
      const frequency = randFloat(rng, 80, 4200);
      const amplitude = randFloat(rng, 0.05, 1);
      const phase = randFloat(rng, 0, Math.PI * 2);
      const samples = new Float32Array(sampleRate * 2);
      for (let index = 0; index < samples.length; index += 1) {
        samples[index] = amplitude * Math.sin((2 * Math.PI * frequency * index) / sampleRate + phase);
      }
      const envelope = computeOnsetEnvelope(samples, sampleRate, 2);
      let peak = 0;
      for (let index = 20; index < envelope.values.length - 10; index += 1) {
        peak = Math.max(peak, envelope.values[index]);
      }
      expect(peak).toBeLessThan(0.05);
    }
  });
});
