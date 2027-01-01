import { describe, expect, test } from "bun:test";
import { createRng, pick, randInt } from "./property-testing";
import { demuxMp4Audio, type Mp4AudioTrack } from "./tempo-mp4";

const RATE_CHOICES = [
  { rateIndex: 0, rate: 96000 },
  { rateIndex: 3, rate: 48000 },
  { rateIndex: 4, rate: 44100 },
  { rateIndex: 5, rate: 32000 },
  { rateIndex: 11, rate: 8000 },
];

function u8(...values: number[]): Uint8Array {
  return new Uint8Array(values);
}

function u16(value: number): Uint8Array {
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, value);
  return out;
}

function u32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0);
  return out;
}

function i32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setInt32(0, value);
  return out;
}

function u64(value: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value));
  return out;
}

function i64(value: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigInt64(0, BigInt(value));
  return out;
}

function ascii(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index += 1) out[index] = text.charCodeAt(index);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function box(type: string, parts: Uint8Array[]): Uint8Array {
  const payload = concat(parts);
  const out = new Uint8Array(8 + payload.length);
  new DataView(out.buffer).setUint32(0, out.length);
  out.set(ascii(type), 4);
  out.set(payload, 8);
  return out;
}

function fullBox(type: string, version: number, flags: number, parts: Uint8Array[]): Uint8Array {
  const header = u8(version, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff);
  return box(type, [header, ...parts]);
}

function extendedBox(type: string, parts: Uint8Array[]): Uint8Array {
  const payload = concat(parts);
  const out = new Uint8Array(16 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, 1);
  out.set(ascii(type), 4);
  view.setBigUint64(8, BigInt(out.length));
  out.set(payload, 16);
  return out;
}

function zeroSizeBox(type: string, parts: Uint8Array[]): Uint8Array {
  const payload = concat(parts);
  const out = new Uint8Array(8 + payload.length);
  new DataView(out.buffer).setUint32(0, 0);
  out.set(ascii(type), 4);
  out.set(payload, 8);
  return out;
}

function descriptor(tag: number, payload: Uint8Array): Uint8Array {
  const lengths: number[] = [payload.length & 0x7f];
  let remaining = payload.length >> 7;
  while (remaining > 0) {
    lengths.unshift((remaining & 0x7f) | 0x80);
    remaining >>= 7;
  }
  return concat([u8(tag), new Uint8Array(lengths), payload]);
}

interface AscSpec {
  audioObjectType?: number;
  rateIndex: number;
  explicitRate?: number;
  channelConfig: number;
  frameLengthFlag: number;
}

function buildAsc(spec: AscSpec): Uint8Array {
  const bits: number[] = [];
  const push = (value: number, count: number): void => {
    for (let index = count - 1; index >= 0; index -= 1) bits.push((value >> index) & 1);
  };
  push(spec.audioObjectType ?? 2, 5);
  push(spec.rateIndex, 4);
  if (spec.rateIndex === 15) push(spec.explicitRate ?? 0, 24);
  push(spec.channelConfig, 4);
  push(spec.frameLengthFlag, 1);
  push(0, 1);
  push(0, 1);
  const bytes = new Uint8Array(Math.max(2, Math.ceil(bits.length / 8)));
  for (let index = 0; index < bits.length; index += 1) {
    if (bits[index]) bytes[index >> 3] = (bytes[index >> 3] ?? 0) | (1 << (7 - (index & 7)));
  }
  return bytes;
}

function buildEsds(asc: Uint8Array): Uint8Array {
  const decoderSpecific = descriptor(0x05, asc);
  const decoderConfig = descriptor(0x04, concat([u8(0x40, 0x15), u8(0, 0, 0), u32(0), u32(0), decoderSpecific]));
  const esDescriptor = descriptor(0x03, concat([u16(1), u8(0), decoderConfig]));
  return fullBox("esds", 0, 0, [esDescriptor]);
}

interface EditSpec {
  duration: number;
  mediaTime: number;
}

interface Mp4Spec {
  rateIndex: number;
  ascRate: number;
  explicitRate?: number;
  channelConfig: number;
  frameLengthFlag: number;
  entryChannels: number;
  entrySampleRate: number;
  audioObjectType?: number;
  ascBytes?: Uint8Array;
  format?: string;
  timescale: number;
  movieTimescale: number;
  samplesPerChunk: number[];
  durations: number[];
  sizes?: number[];
  uniformSize?: number;
  useCo64?: boolean;
  version?: number;
  edits?: EditSpec[];
  handler?: string;
  omit?: string[];
  includeFtyp?: boolean;
  mdatExtended?: boolean;
  moovExtended?: boolean;
  moovZeroSize?: boolean;
  extraTrak?: boolean;
}

function buildMp4aEntry(spec: Mp4Spec, asc: Uint8Array): Uint8Array {
  const omit = new Set(spec.omit ?? []);
  const fields = concat([
    new Uint8Array(6),
    u16(1),
    new Uint8Array(8),
    u16(spec.entryChannels),
    u16(16),
    u16(0),
    u16(0),
    u32((spec.entrySampleRate * 65536) >>> 0),
  ]);
  const parts = omit.has("esds") ? [fields] : [fields, buildEsds(asc)];
  return box(spec.format ?? "mp4a", parts);
}

function buildStts(durations: number[]): Uint8Array {
  const runs: Array<{ count: number; delta: number }> = [];
  for (const delta of durations) {
    const last = runs[runs.length - 1];
    if (last && last.delta === delta) last.count += 1;
    else runs.push({ count: 1, delta });
  }
  const entries = runs.map((run) => concat([u32(run.count), u32(run.delta)]));
  return fullBox("stts", 0, 0, [u32(runs.length), ...entries]);
}

function buildStsc(samplesPerChunk: number[]): Uint8Array {
  const entries: Array<{ firstChunk: number; samplesPerChunk: number }> = [];
  for (let index = 0; index < samplesPerChunk.length; index += 1) {
    const per = samplesPerChunk[index]!;
    const last = entries[entries.length - 1];
    if (!last || last.samplesPerChunk !== per) entries.push({ firstChunk: index + 1, samplesPerChunk: per });
  }
  const payload = entries.map((entry) => concat([u32(entry.firstChunk), u32(entry.samplesPerChunk), u32(1)]));
  return fullBox("stsc", 0, 0, [u32(entries.length), ...payload]);
}

function buildStsz(sizes: number[], uniformSize: number): Uint8Array {
  if (uniformSize > 0) return fullBox("stsz", 0, 0, [u32(uniformSize), u32(sizes.length)]);
  return fullBox("stsz", 0, 0, [u32(0), u32(sizes.length), ...sizes.map((size) => u32(size))]);
}

function buildChunkOffsets(offsets: number[], useCo64: boolean): Uint8Array {
  const payload = offsets.map((offset) => (useCo64 ? u64(offset) : u32(offset)));
  return fullBox(useCo64 ? "co64" : "stco", 0, 0, [u32(offsets.length), ...payload]);
}

function buildTimeHeader(type: string, version: number, timescale: number, duration: number): Uint8Array {
  if (version === 1) return fullBox(type, 1, 0, [u64(0), u64(0), u32(timescale), u64(duration), u16(0x55c4), u16(0)]);
  return fullBox(type, 0, 0, [u32(0), u32(0), u32(timescale), u32(duration), u16(0x55c4), u16(0)]);
}

function buildHdlr(handler: string): Uint8Array {
  return fullBox("hdlr", 0, 0, [u32(0), ascii(handler), new Uint8Array(12)]);
}

function buildElst(edits: EditSpec[], version: number): Uint8Array {
  const entries = edits.map((edit) =>
    version === 1
      ? concat([u64(edit.duration), i64(edit.mediaTime), u16(1), u16(0)])
      : concat([u32(edit.duration), i32(edit.mediaTime), u16(1), u16(0)]),
  );
  return fullBox("elst", version, 0, [u32(edits.length), ...entries]);
}

function chunkByteOffsets(samplesPerChunk: number[], sizes: number[]): number[] {
  const offsets: number[] = [];
  let sample = 0;
  let byte = 0;
  for (const per of samplesPerChunk) {
    offsets.push(byte);
    for (let index = 0; index < per; index += 1) {
      byte += sizes[sample]!;
      sample += 1;
    }
  }
  return offsets;
}

function sampleOffsets(samplesPerChunk: number[], relative: number[], sizes: number[], base: number): Uint32Array {
  const offsets = new Uint32Array(sizes.length);
  let sample = 0;
  for (let chunk = 0; chunk < samplesPerChunk.length; chunk += 1) {
    let cursor = base + relative[chunk]!;
    for (let index = 0; index < samplesPerChunk[chunk]!; index += 1) {
      offsets[sample] = cursor;
      cursor += sizes[sample]!;
      sample += 1;
    }
  }
  return offsets;
}

interface BuiltMp4 {
  buffer: ArrayBuffer;
  asc: Uint8Array;
  timescale: number;
  frameSize: number;
  frameCount: number;
  offsets: Uint32Array;
  sizes: Uint32Array;
  durations: Uint32Array;
}

interface StblInput {
  spec: Mp4Spec;
  asc: Uint8Array;
  sizes: number[];
  chunkOffsets: number[];
  omit: Set<string>;
}

function buildStbl(input: StblInput): Uint8Array {
  const { spec, asc, sizes, chunkOffsets, omit } = input;
  const parts: Uint8Array[] = [];
  if (!omit.has("stsd")) parts.push(fullBox("stsd", 0, 0, [u32(1), buildMp4aEntry(spec, asc)]));
  if (!omit.has("stts")) parts.push(buildStts(spec.durations));
  if (!omit.has("stsc")) parts.push(buildStsc(spec.samplesPerChunk));
  if (!omit.has("stsz")) parts.push(buildStsz(sizes, spec.uniformSize ?? 0));
  if (!omit.has("stco")) parts.push(buildChunkOffsets(chunkOffsets, spec.useCo64 === true));
  return box("stbl", parts);
}

interface BuildContext {
  spec: Mp4Spec;
  omit: Set<string>;
  sizes: number[];
  frameSize: number;
  sampleCount: number;
}

function buildMdia(ctx: BuildContext, stbl: Uint8Array): Uint8Array {
  const { spec, omit, frameSize, sampleCount } = ctx;
  const parts: Uint8Array[] = [];
  if (!omit.has("mdhd")) parts.push(buildTimeHeader("mdhd", spec.version ?? 0, spec.timescale, sampleCount * frameSize));
  if (!omit.has("hdlr")) parts.push(buildHdlr(spec.handler ?? "soun"));
  parts.push(box("minf", [stbl]));
  return box("mdia", parts);
}

function buildTrak(ctx: BuildContext, stbl: Uint8Array): Uint8Array {
  const { spec, omit } = ctx;
  const parts: Uint8Array[] = [];
  if (spec.edits && !omit.has("elst")) parts.push(box("edts", [buildElst(spec.edits, spec.version ?? 0)]));
  parts.push(buildMdia(ctx, stbl));
  return box("trak", parts);
}

function buildMoov(ctx: BuildContext, traks: Uint8Array[]): Uint8Array | null {
  const { spec, omit } = ctx;
  if (omit.has("moov")) return null;
  const parts: Uint8Array[] = [];
  if (!omit.has("mvhd")) parts.push(buildTimeHeader("mvhd", spec.version ?? 0, spec.movieTimescale, 1000));
  parts.push(...traks);
  if (spec.moovExtended) return extendedBox("moov", parts);
  if (spec.moovZeroSize) return zeroSizeBox("moov", parts);
  return box("moov", parts);
}

function resolveSizes(spec: Mp4Spec, sampleCount: number, rng: () => number): number[] {
  if (spec.uniformSize) return new Array<number>(sampleCount).fill(spec.uniformSize);
  if (spec.sizes) return spec.sizes;
  return Array.from({ length: sampleCount }, () => randInt(rng, 4, 48));
}

function randomBytes(length: number, rng: () => number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = randInt(rng, 0, 255);
  return bytes;
}

function buildMp4(spec: Mp4Spec, rng: () => number): BuiltMp4 {
  const omit = new Set(spec.omit ?? []);
  const sampleCount = spec.samplesPerChunk.reduce((sum, per) => sum + per, 0);
  const frameSize = spec.frameLengthFlag ? 960 : 1024;
  const sizes = resolveSizes(spec, sampleCount, rng);
  const asc = spec.ascBytes ?? buildAsc(spec);
  const ctx: BuildContext = { spec, omit, sizes, frameSize, sampleCount };
  const relative = chunkByteOffsets(spec.samplesPerChunk, sizes);
  const ftyp = spec.includeFtyp === false ? new Uint8Array(0) : box("ftyp", [ascii("isom"), u32(512), ascii("isom"), ascii("mp41")]);
  const mdatDataStart = ftyp.length + (spec.mdatExtended ? 16 : 8);
  const offsets = sampleOffsets(spec.samplesPerChunk, relative, sizes, mdatDataStart);
  const payload = randomBytes(sizes.reduce((sum, size) => sum + size, 0), rng);
  const mdat = spec.mdatExtended ? extendedBox("mdat", [payload]) : box("mdat", [payload]);
  const stbl = buildStbl({ spec, asc, sizes, chunkOffsets: relative.map((value) => value + mdatDataStart), omit });
  const traks: Uint8Array[] = [];
  if (spec.extraTrak) traks.push(box("trak", [box("mdia", [buildHdlr("vide")])]));
  traks.push(buildTrak(ctx, stbl));
  const moov = buildMoov(ctx, traks);
  const top: Uint8Array[] = [ftyp, mdat];
  if (moov) top.push(moov);
  const combined = concat(top);
  return {
    buffer: combined.buffer.slice(0) as ArrayBuffer,
    asc,
    timescale: spec.timescale,
    frameSize,
    frameCount: sampleCount,
    offsets,
    sizes: Uint32Array.from(sizes),
    durations: Uint32Array.from(spec.durations),
  };
}

function randomSpec(rng: () => number): Mp4Spec {
  const explicit = rng() < 0.25;
  const rateChoice = pick(rng, RATE_CHOICES);
  const rateIndex = explicit ? 15 : rateChoice.rateIndex;
  const explicitRate = explicit ? pick(rng, [44100, 48000, 96000, 32000, 0]) : undefined;
  const frameLengthFlag = rng() < 0.25 ? 1 : 0;
  const frameSize = frameLengthFlag ? 960 : 1024;
  const samplesPerChunk = Array.from({ length: randInt(rng, 1, 8) }, () => randInt(rng, 1, 6));
  const sampleCount = samplesPerChunk.reduce((sum, per) => sum + per, 0);
  const totalSamples = sampleCount * frameSize;
  const timescale = pick(rng, [44100, 48000, 90000]);
  const movieTimescale = pick(rng, [1000, 600, 90000]);
  const durations = Array.from({ length: sampleCount }, () => pick(rng, [1024, 1024, 1000, 1025]));
  const uniform = rng() < 0.3 ? randInt(rng, 4, 32) : undefined;
  const version = rng() < 0.5 ? 0 : 1;
  const edits: EditSpec[] | undefined =
    rng() < 0.5
      ? (() => {
          const mediaTime = randInt(rng, 0, Math.max(0, totalSamples - 2));
          const mediaLength = randInt(rng, 1, Math.max(1, totalSamples - mediaTime));
          const duration = Math.round((mediaLength * movieTimescale) / timescale);
          return rng() < 0.3
            ? [{ duration: 100, mediaTime: -1 }, { duration, mediaTime }]
            : [{ duration, mediaTime }];
        })()
      : undefined;
  return {
    rateIndex,
    ascRate: explicit ? (explicitRate ?? 0) : rateChoice.rate,
    explicitRate,
    channelConfig: pick(rng, [0, 1, 2]),
    frameLengthFlag,
    entryChannels: randInt(rng, 1, 2),
    entrySampleRate: pick(rng, [44100, 48000]),
    timescale,
    movieTimescale,
    samplesPerChunk,
    durations,
    uniformSize: uniform,
    useCo64: rng() < 0.5,
    version,
    edits,
    includeFtyp: rng() < 0.8,
    mdatExtended: rng() < 0.2,
    moovExtended: rng() < 0.15,
    moovZeroSize: rng() < 0.15,
    extraTrak: rng() < 0.3,
  };
}

function expectFixture(track: Mp4AudioTrack | null, built: BuiltMp4): Mp4AudioTrack | null {
  expect(track).not.toBeNull();
  if (!track) return null;
  expect(track.codec).toBe("mp4a.40.2");
  expect(Array.from(track.description ?? [])).toEqual(Array.from(built.asc));
  expect(track.timescale).toBe(built.timescale);
  expect(track.frameSize).toBe(built.frameSize);
  expect(track.frameCount).toBe(built.frameCount);
  expect(Array.from(track.offsets)).toEqual(Array.from(built.offsets));
  expect(Array.from(track.sizes)).toEqual(Array.from(built.sizes));
  expect(Array.from(track.durations)).toEqual(Array.from(built.durations));
  return track;
}

interface TrackExpectation {
  channels: number;
  sampleRate: number;
  trimStart: number;
  trimEnd: number;
}

function expectTrack(track: Mp4AudioTrack | null, built: BuiltMp4, expected: TrackExpectation): void {
  const parsed = expectFixture(track, built);
  if (!parsed) return;
  expect(parsed.channels).toBe(expected.channels);
  expect(parsed.sampleRate).toBe(expected.sampleRate);
  expect(parsed.trimStart).toBe(expected.trimStart);
  expect(parsed.trimEnd).toBe(expected.trimEnd);
}

function simpleSpec(overrides: Partial<Mp4Spec> = {}): Mp4Spec {
  return {
    rateIndex: 4,
    ascRate: 44100,
    channelConfig: 2,
    frameLengthFlag: 0,
    entryChannels: 2,
    entrySampleRate: 44100,
    timescale: 44100,
    movieTimescale: 1000,
    samplesPerChunk: [3, 2, 4],
    durations: [1024, 1024, 1024, 1024, 1024, 1024, 1024, 1024, 1024],
    sizes: [12, 10, 14, 8, 9, 11, 13, 15, 7],
    ...overrides,
  };
}

function findFourcc(buffer: ArrayBuffer, type: string): number {
  const view = new Uint8Array(buffer);
  const needle = ascii(type);
  for (let index = 0; index + 4 <= view.length; index += 1) {
    let match = true;
    for (let offset = 0; offset < 4; offset += 1) {
      if (view[index + offset] !== needle[offset]) {
        match = false;
        break;
      }
    }
    if (match) return index;
  }
  throw new Error(`fourcc ${type} not found`);
}

function mutateByte(buffer: ArrayBuffer, offset: number, value: number): ArrayBuffer {
  const copy = buffer.slice(0);
  new Uint8Array(copy)[offset] = value;
  return copy;
}

function mutateU32(buffer: ArrayBuffer, offset: number, value: number): ArrayBuffer {
  const copy = buffer.slice(0);
  new DataView(copy).setUint32(offset, value >>> 0);
  return copy;
}

function expectConsistent(track: Mp4AudioTrack | null, byteLength: number): void {
  if (!track) return;
  expect(track.frameCount).toBeGreaterThan(0);
  expect(track.offsets.length).toBe(track.frameCount);
  expect(track.sizes.length).toBe(track.frameCount);
  expect(track.durations.length).toBe(track.frameCount);
  for (let index = 0; index < track.frameCount; index += 1) {
    expect(track.offsets[index]! + track.sizes[index]!).toBeLessThanOrEqual(byteLength);
  }
  expect(track.frameSize === 960 || track.frameSize === 1024).toBe(true);
  expect(track.channels).toBeGreaterThanOrEqual(1);
  expect(track.sampleRate).toBeGreaterThan(0);
  expect(track.timescale).toBeGreaterThan(0);
  expect(track.trimStart).toBeGreaterThanOrEqual(0);
  expect(track.trimEnd).toBeGreaterThan(track.trimStart);
  expect(track.trimEnd).toBeLessThanOrEqual(track.frameCount * track.frameSize);
}

describe("mp4 audio demuxer", () => {
  test("parses constructed boxes across seeded table, edit list and ASC variants", () => {
    const rng = createRng(0x4d5034);
    for (let trial = 0; trial < 80; trial += 1) {
      const spec = randomSpec(rng);
      const built = buildMp4(spec, rng);
      const track = expectFixture(demuxMp4Audio(built.buffer), built);
      if (!track) continue;
      expect(track.channels).toBe(spec.channelConfig === 0 ? spec.entryChannels : spec.channelConfig);
      const expectedRate = spec.rateIndex === 15
        ? (spec.explicitRate && spec.explicitRate > 0 ? spec.explicitRate : spec.entrySampleRate)
        : spec.ascRate;
      expect(track.sampleRate).toBe(expectedRate);
      const mediaTimes = (spec.edits ?? []).filter((edit) => edit.mediaTime >= 0).map((edit) => edit.mediaTime);
      expect(track.trimStart === 0 || mediaTimes.includes(track.trimStart)).toBe(true);
      expect(track.trimEnd).toBeGreaterThan(track.trimStart);
      expect(track.trimEnd).toBeLessThanOrEqual(built.frameCount * built.frameSize);
      if (!spec.edits) {
        expect(track.trimStart).toBe(0);
        expect(track.trimEnd).toBe(built.frameCount * built.frameSize);
      }
      expectConsistent(track, built.buffer.byteLength);
    }
  });

  test("channel configuration zero falls back to the sample entry channel count", () => {
    const rng = createRng(0xc4a0);
    const built = buildMp4(simpleSpec({ channelConfig: 0, entryChannels: 2 }), rng);
    expectTrack(demuxMp4Audio(built.buffer), built, { channels: 2, sampleRate: 44100, trimStart: 0, trimEnd: 9216 });
  });

  test("explicit ASC sample rate falls back to the sample entry rate when zero", () => {
    const rng = createRng(0x5a3);
    const built = buildMp4(simpleSpec({ rateIndex: 15, ascRate: 0, explicitRate: 0, entrySampleRate: 48000 }), rng);
    expectTrack(demuxMp4Audio(built.buffer), built, { channels: 2, sampleRate: 48000, trimStart: 0, trimEnd: 9216 });
  });

  test("edit lists trim to the rounded media range and missing headers keep the full range", () => {
    const rng = createRng(0xe1e7);
    const edits = [{ duration: 200, mediaTime: 500 }];
    const trimmed = buildMp4(
      simpleSpec({
        edits,
        samplesPerChunk: [3, 2, 5],
        durations: Array(10).fill(1024),
        sizes: [12, 10, 14, 8, 9, 11, 13, 15, 7, 6],
      }),
      rng,
    );
    expectTrack(demuxMp4Audio(trimmed.buffer), trimmed, { channels: 2, sampleRate: 44100, trimStart: 500, trimEnd: 9320 });
    const roundedUp = buildMp4(simpleSpec({ edits: [{ duration: 207, mediaTime: 50 }] }), rng);
    expectTrack(demuxMp4Audio(roundedUp.buffer), roundedUp, { channels: 2, sampleRate: 44100, trimStart: 50, trimEnd: 9179 });
    const roundedDown = buildMp4(simpleSpec({ edits: [{ duration: 203, mediaTime: 50 }] }), rng);
    expectTrack(demuxMp4Audio(roundedDown.buffer), roundedDown, { channels: 2, sampleRate: 44100, trimStart: 50, trimEnd: 9002 });
    const withoutElst = buildMp4(simpleSpec({ edits, omit: ["elst"] }), rng);
    expectTrack(demuxMp4Audio(withoutElst.buffer), withoutElst, { channels: 2, sampleRate: 44100, trimStart: 0, trimEnd: 9216 });
    const withoutMvhd = buildMp4(simpleSpec({ edits, omit: ["mvhd"] }), rng);
    expectTrack(demuxMp4Audio(withoutMvhd.buffer), withoutMvhd, { channels: 2, sampleRate: 44100, trimStart: 0, trimEnd: 9216 });
  });

  test("missing or broken boxes return null", () => {
    const rng = createRng(0xbad0);
    for (const omitted of ["moov", "stsd", "stts", "stsc", "stsz", "stco", "esds", "mdhd", "hdlr"]) {
      const built = buildMp4(simpleSpec({ edits: [{ duration: 300, mediaTime: 100 }], omit: [omitted] }), rng);
      expect(demuxMp4Audio(built.buffer)).toBeNull();
    }
    expect(demuxMp4Audio(buildMp4(simpleSpec({ format: "avc1" }), rng).buffer)).toBeNull();
    expect(demuxMp4Audio(buildMp4(simpleSpec({ audioObjectType: 5 }), rng).buffer)).toBeNull();
    expect(demuxMp4Audio(buildMp4(simpleSpec({ ascBytes: new Uint8Array([0x12]) }), rng).buffer)).toBeNull();
    expect(demuxMp4Audio(buildMp4(simpleSpec({ handler: "vide" }), rng).buffer)).toBeNull();
    expect(demuxMp4Audio(buildMp4(simpleSpec({ timescale: 0 }), rng).buffer)).toBeNull();
  });

  test("malformed esds descriptor lengths return null", () => {
    const rng = createRng(0xe5d5);
    const valid = buildMp4(simpleSpec(), rng).buffer;
    expect(demuxMp4Audio(valid)).not.toBeNull();
    const esds = findFourcc(valid, "esds");
    expect(demuxMp4Audio(mutateByte(valid, esds + 29, 0x7f))).toBeNull();
    expect(demuxMp4Audio(mutateByte(valid, esds + 9, 0x7f))).toBeNull();
    expect(demuxMp4Audio(mutateByte(valid, esds + 29, 0x85))).toBeNull();
  });

  test("uniform stsz claiming more sample bytes than the file returns null", () => {
    const rng = createRng(0x5ca1e);
    const valid = buildMp4(simpleSpec({ uniformSize: 16 }), rng).buffer;
    expect(demuxMp4Audio(valid)).not.toBeNull();
    const stsz = findFourcc(valid, "stsz");
    const stsc = findFourcc(valid, "stsc");
    const stts = findFourcc(valid, "stts");
    const stco = findFourcc(valid, "stco");
    const mutated = valid.slice(0);
    const view = new DataView(mutated);
    view.setUint32(stsz + 12, 90);
    view.setUint32(stts + 12, 90);
    for (let entry = 0; entry < 3; entry += 1) view.setUint32(stsc + 16 + entry * 12, 30);
    const firstOffset = view.getUint32(stco + 12);
    for (let entry = 0; entry < 3; entry += 1) view.setUint32(stco + 12 + entry * 4, firstOffset);
    expect(90 * 16).toBeGreaterThan(valid.byteLength);
    expect(demuxMp4Audio(mutated)).toBeNull();
  });

  test("every truncated prefix of a valid file returns null", () => {
    const rng = createRng(0x7a0c);
    const built = buildMp4(simpleSpec({ edits: [{ duration: 400, mediaTime: 120 }], useCo64: true }), rng);
    for (let cut = 0; cut < built.buffer.byteLength; cut += 1) {
      expect(demuxMp4Audio(built.buffer.slice(0, cut))).toBeNull();
    }
  });

  test("corrupted tables and box sizes return null", () => {
    const rng = createRng(0xc0ffee);
    const valid = buildMp4(simpleSpec({ uniformSize: 16 }), rng).buffer;
    const stco = findFourcc(valid, "stco");
    expect(demuxMp4Audio(mutateU32(valid, stco + 12, valid.byteLength + 64))).toBeNull();
    const stsz = findFourcc(valid, "stsz");
    expect(demuxMp4Audio(mutateU32(valid, stsz + 12, 0x7fffffff))).toBeNull();
    const variable = buildMp4(simpleSpec(), rng).buffer;
    const variableStsz = findFourcc(variable, "stsz");
    expect(demuxMp4Audio(mutateU32(variable, variableStsz + 16, 0xfffffff0))).toBeNull();
    const stts = findFourcc(valid, "stts");
    expect(demuxMp4Audio(mutateU32(valid, stts + 8, 0x7fffffff))).toBeNull();
    const moov = findFourcc(valid, "moov") - 4;
    expect(demuxMp4Audio(mutateU32(valid, moov, 4))).toBeNull();
    expect(demuxMp4Audio(mutateU32(valid, moov, valid.byteLength + 100))).toBeNull();
    expect(demuxMp4Audio(new ArrayBuffer(0))).toBeNull();
    expect(demuxMp4Audio(new ArrayBuffer(15))).toBeNull();
  });

  test("seeded random garbage never throws and only yields consistent tracks", () => {
    const rng = createRng(0xfeed);
    for (let trial = 0; trial < 40; trial += 1) {
      const bytes = new Uint8Array(randInt(rng, 0, 200));
      for (let index = 0; index < bytes.length; index += 1) bytes[index] = randInt(rng, 0, 255);
      expect(demuxMp4Audio(bytes.buffer as ArrayBuffer)).toBeNull();
    }
  });

  test("seeded byte corruption never throws and keeps parsed fields consistent", () => {
    const rng = createRng(0xf17);
    const built = buildMp4(simpleSpec({ edits: [{ duration: 500, mediaTime: 200 }] }), rng);
    for (let trial = 0; trial < 120; trial += 1) {
      const copy = new Uint8Array(built.buffer.slice(0));
      const flips = randInt(rng, 1, 6);
      for (let flip = 0; flip < flips; flip += 1) {
        const position = randInt(rng, 0, copy.length - 1);
        copy[position] = (copy[position] ?? 0) ^ (1 << randInt(rng, 0, 7));
      }
      const track = demuxMp4Audio(copy.buffer as ArrayBuffer);
      expectConsistent(track, copy.length);
    }
  });
});
