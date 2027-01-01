import { describe, expect, test } from "bun:test";
import { createRng, pick, randFloat, randInt } from "./property-testing";
import {
  buildDecodePlan,
  createResampler,
  downsampleFractionalBlock,
  downsampleIntegerBlock,
  fractionalSampleAt,
  processResamplerChunk,
  resolveSampleRate,
  type DecodePlan,
  type DownsampleContext,
  type ResamplerState,
} from "./tempo-decode-plan";
import type { Mp4AudioTrack } from "./tempo-mp4";
import { TARGET_SAMPLE_RATE } from "./tempo-constants";

const RATES = [8000, 11025, 16000, 22050, 32000, 44100, 48000];

interface GeneratedTrack {
  track: Mp4AudioTrack;
  data: ArrayBuffer;
}

function makeTrack(rng: () => number, rate: number): GeneratedTrack {
  const frameSize = 1024;
  const frameCount = randInt(rng, 3, 320);
  const totalSamples = frameCount * frameSize;
  const aligned = rng() < 0.5;
  const step = rate === 44100 ? 4 : rate === 22050 ? 2 : 1;
  const maxStart = (frameCount - 3) * frameSize;
  const rawStart = randInt(rng, 0, maxStart);
  const trimStart = aligned ? rawStart - (rawStart % step) : rawStart;
  const trimEnd = trimStart + randInt(rng, frameSize * 2 + 1, totalSamples - trimStart);
  const sizes = new Uint32Array(frameCount);
  const offsets = new Uint32Array(frameCount);
  const durations = new Uint32Array(frameCount);
  let cursor = randInt(rng, 0, 64);
  for (let index = 0; index < frameCount; index += 1) {
    sizes[index] = randInt(rng, 1, 48);
    offsets[index] = cursor;
    durations[index] = randInt(rng, 1, 1024);
    cursor += sizes[index]!;
  }
  const bytes = new Uint8Array(cursor + 8);
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = randInt(rng, 0, 255);
  const track: Mp4AudioTrack = {
    codec: "mp4a.40.2",
    description: null,
    sampleRate: rate,
    channels: randInt(rng, 1, 2),
    timescale: rate,
    frameSize,
    frameCount,
    trimStart,
    trimEnd,
    offsets,
    sizes,
    durations,
  };
  return { track, data: bytes.buffer as ArrayBuffer };
}

interface VerifyJobInput {
  job: DecodePlan["jobs"][number];
  track: Mp4AudioTrack;
  data: ArrayBuffer;
}

function verifyJob(input: VerifyJobInput): void {
  const { job, track, data } = input;
  const rates = resolveSampleRate(track)!;
  expect(job.firstSample % track.frameSize).toBe(0);
  const count = job.offsets.length;
  expect(count).toBeGreaterThan(0);
  expect(job.sizes.length).toBe(count);
  expect(job.durations.length).toBe(count);
  const frameStart = job.firstSample / track.frameSize;
  const frameEnd = frameStart + count;
  expect(frameEnd).toBeLessThanOrEqual(track.frameCount);
  const requiredStart = Math.floor(track.trimStart + job.outStart * rates.ratio);
  const requiredEnd = Math.ceil(track.trimStart + job.outEnd * rates.ratio);
  expect(job.firstSample).toBeLessThanOrEqual(requiredStart);
  expect(job.firstSample + count * track.frameSize).toBeGreaterThanOrEqual(requiredEnd);
  const joined = new Uint8Array(job.bytes);
  const view = new Uint8Array(data);
  let byteCursor = 0;
  for (let position = 0; position < count; position += 1) {
    const frame = frameStart + position;
    expect(job.offsets[position]).toBe(byteCursor);
    expect(job.sizes[position]).toBe(track.sizes[frame]);
    expect(job.durations[position]).toBe(track.durations[frame]);
    const offset = track.offsets[frame]!;
    const size = track.sizes[frame]!;
    expect(Array.from(joined.subarray(byteCursor, byteCursor + size))).toEqual(Array.from(view.subarray(offset, offset + size)));
    byteCursor += size;
  }
  expect(job.bytes.byteLength).toBe(byteCursor);
}

function verifyPlan(rng: () => number): void {
  const rate = pick(rng, RATES);
  const { track, data } = makeTrack(rng, rate);
  const maxWorkers = randInt(rng, 1, 6);
  const plan = buildDecodePlan(data, track, maxWorkers);
  expect(plan).not.toBeNull();
  if (!plan) return;
  const rates = resolveSampleRate(track)!;
  expect(plan.targetRate).toBe(rates.targetRate);
  expect(plan.ratio).toBe(rates.ratio);
  expect(plan.integerStep).toBe(rates.integerStep);
  expect(plan.jobs.length).toBeGreaterThanOrEqual(1);
  expect(plan.jobs.length).toBeLessThanOrEqual(maxWorkers);
  expect(plan.totalOut).toBeGreaterThanOrEqual(1);
  expect(track.trimStart + plan.totalOut * rates.ratio).toBeLessThanOrEqual(track.trimEnd + 1e-6);
  expect(track.trimStart + (plan.totalOut + 1) * rates.ratio).toBeGreaterThan(track.trimEnd - 1e-6);
  let boundary = 0;
  let stitchLength = 0;
  for (let index = 0; index < plan.jobs.length; index += 1) {
    const job = plan.jobs[index]!;
    expect(job.outStart).toBe(boundary);
    expect(job.outEnd).toBeGreaterThan(job.outStart);
    boundary = job.outEnd;
    stitchLength += job.outEnd - job.outStart;
    verifyJob({ job, track, data });
  }
  expect(boundary).toBe(plan.totalOut);
  expect(stitchLength).toBe(plan.totalOut);
  for (let index = 0; index + 1 < plan.jobs.length; index += 1) {
    const job = plan.jobs[index]!;
    const next = plan.jobs[index + 1]!;
    const sourceBoundary = (next.firstSample / track.frameSize + 1) * track.frameSize;
    expect(track.trimStart + job.outEnd * rates.ratio).toBeGreaterThanOrEqual(sourceBoundary - 1e-6);
    expect(track.trimStart + (job.outEnd - 1) * rates.ratio).toBeLessThan(sourceBoundary);
  }
}

function referenceFractional(full: Float32Array, windowStart: number, ratio: number): number {
  const windowEnd = windowStart + ratio;
  let sum = 0;
  for (let source = Math.floor(windowStart); source < Math.ceil(windowEnd); source += 1) {
    const overlap = Math.min(source + 1, windowEnd) - Math.max(source, windowStart);
    if (overlap > 0) sum += full[source]! * overlap;
  }
  return sum / ratio;
}

interface FractionalWindow {
  ratio: number;
  origin: number;
  outStart: number;
  outEnd: number;
}

function expectFractionalMatch(state: ResamplerState, full: Float32Array, window: FractionalWindow): void {
  const { ratio, origin, outStart, outEnd } = window;
  const reference = origin === 0 ? new Float32Array(outEnd) : null;
  if (reference) {
    const ctx: DownsampleContext = { channels: [full], output: reference, sourceLength: full.length };
    downsampleFractionalBlock(ctx, ratio, 0, outEnd);
  }
  for (let index = 0; index < outEnd - outStart; index += 1) {
    const n = outStart + index;
    const expected = referenceFractional(full, origin + n * ratio, ratio);
    expect(Math.abs(state.out[index]! - expected)).toBeLessThanOrEqual(1e-4);
    if (!reference) continue;
    expect(Math.abs(state.out[index]! - fractionalSampleAt([full], n, ratio, full.length))).toBeLessThanOrEqual(1e-5);
    expect(Math.abs(state.out[index]! - reference[n]!)).toBeLessThanOrEqual(1e-5);
  }
  expect(state.out.length).toBe(outEnd - outStart);
}

function fractionalTrial(rng: () => number, trial: number): void {
  const rate = trial === 0 ? 32000 : trial === 1 ? 48000 : pick(rng, [16000, 32000, 44100, 48000]);
  const ratio = rate / TARGET_SAMPLE_RATE;
  const integerRatio = rate === 44100;
  const sourceLength = randInt(rng, 4000, 12000);
  const full = new Float32Array(sourceLength);
  for (let index = 0; index < sourceLength; index += 1) full[index] = randFloat(rng, -1, 1);
  const origin = trial < 2 ? 0 : integerRatio ? randInt(rng, 1, 60) : randInt(rng, 0, 40);
  const totalOut = Math.floor((sourceLength - origin) / ratio);
  const outStart = randInt(rng, 0, Math.min(10, totalOut - 1));
  const outEnd = outStart + randInt(rng, 1, Math.min(200, totalOut - outStart));
  const firstSample = origin - (origin % 1024);
  const state = createResampler({ origin, ratio, integerStep: 0, firstSample, outStart, outEnd });
  let cursor = firstSample;
  while (cursor < sourceLength) {
    const chunk = Math.min(sourceLength - cursor, randInt(rng, 1, 1500));
    processResamplerChunk(state, full.subarray(cursor, cursor + chunk), chunk);
    cursor += chunk;
  }
  expectFractionalMatch(state, full, { ratio, origin, outStart, outEnd });
}

describe("decode chunk plan invariants", () => {
  test("ranges partition the output contiguously and match outputBoundary", () => {
    const rng = createRng(0xdec0de);
    for (let trial = 0; trial < 80; trial += 1) verifyPlan(rng);
  });

  test("resampling with integer steps matches downsampleIntegerBlock across chunk splits", () => {
    const rng = createRng(0x1a7e6e);
    for (const rate of [44100, 22050]) {
      for (let trial = 0; trial < 12; trial += 1) {
        const step = rate === 44100 ? 4 : 2;
        const frames = randInt(rng, 300, 900);
        const full = new Float32Array(frames * 1024);
        for (let index = 0; index < full.length; index += 1) full[index] = randFloat(rng, -1, 1);
        const origin = step * randInt(rng, 0, 40);
        const outStart = randInt(rng, 0, 20);
        const outEnd = outStart + randInt(rng, 1, 180);
        const firstSample = origin - (origin % 1024);
        const state = createResampler({
          origin,
          ratio: step,
          integerStep: step,
          firstSample,
          outStart,
          outEnd,
        });
        let cursor = firstSample;
        while (cursor < full.length) {
          const chunk = Math.min(full.length - cursor, step * randInt(rng, 1, 300));
          processResamplerChunk(state, full.subarray(cursor, cursor + chunk), chunk);
          cursor += chunk;
        }
        const referenceLength = outEnd + Math.ceil(origin / step);
        const ctx: DownsampleContext = {
          channels: [full],
          output: new Float32Array(referenceLength),
          sourceLength: full.length,
        };
        downsampleIntegerBlock(ctx, step, 0, referenceLength);
        const shift = origin / step;
        for (let index = 0; index < outEnd - outStart; index += 1) {
          const expected = ctx.output[shift + outStart + index]!;
          expect(Math.abs(state.out[index]! - expected)).toBeLessThanOrEqual(1e-5);
        }
        expect(state.out.length).toBe(outEnd - outStart);
      }
    }
  });

  test("fractional resampling matches fractionalSampleAt and brute force across chunk splits", () => {
    const rng = createRng(0xf4ac7);
    for (let trial = 0; trial < 16; trial += 1) fractionalTrial(rng, trial);
  });

  test("direct resampling copies the trimmed source slice", () => {
    const rng = createRng(0xd1ec7);
    for (let trial = 0; trial < 10; trial += 1) {
      const sourceLength = randInt(rng, 200, 4000);
      const full = new Float32Array(sourceLength);
      for (let index = 0; index < sourceLength; index += 1) full[index] = randFloat(rng, -1, 1);
      const origin = randInt(rng, 0, 50);
      const totalOut = sourceLength - origin;
      const outStart = randInt(rng, 0, Math.min(10, totalOut - 1));
      const outEnd = outStart + randInt(rng, 1, totalOut - outStart);
      const firstSample = origin - (origin % 1024);
      const state = createResampler({
        origin,
        ratio: 1,
        integerStep: 0,
        firstSample,
        outStart,
        outEnd,
      });
      let cursor = firstSample;
      while (cursor < sourceLength) {
        const chunk = Math.min(sourceLength - cursor, randInt(rng, 1, 600));
        processResamplerChunk(state, full.subarray(cursor, cursor + chunk), chunk);
        cursor += chunk;
      }
      for (let index = 0; index < outEnd - outStart; index += 1) {
        expect(state.out[index]).toBe(full[origin + outStart + index]!);
      }
    }
  });
});
