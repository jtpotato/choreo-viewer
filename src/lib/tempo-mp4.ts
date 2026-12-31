export interface Mp4AudioTrack {
  codec: string;
  description: Uint8Array | null;
  sampleRate: number;
  channels: number;
  timescale: number;
  frameSize: number;
  frameCount: number;
  trimStart: number;
  trimEnd: number;
  offsets: Uint32Array;
  sizes: Uint32Array;
  durations: Uint32Array;
}

interface Box {
  type: string;
  start: number;
  dataStart: number;
  end: number;
}

interface StsdInfo {
  codec: string;
  description: Uint8Array | null;
  channels: number;
  sampleRate: number;
  frameSize: number;
}

interface AscInfo {
  audioObjectType: number;
  sampleRate: number;
  channels: number | null;
  frameSize: number;
}

interface SampleTables {
  sizes: Uint32Array;
  offsets: Uint32Array;
  durations: Uint32Array;
  sampleCount: number;
}

const ASC_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];
const ASC_CHANNELS: Array<number | null> = [null, 1, 2, 3, 4, 5, 6, 8];

function readFourcc(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  );
}

function nextBox(view: DataView, offset: number, end: number): Box | null {
  if (offset + 8 > end) return null;
  let size = view.getUint32(offset);
  let header = 8;
  if (size === 1) {
    if (offset + 16 > end) return null;
    size = Number(view.getBigUint64(offset + 8));
    header = 16;
  } else if (size === 0) {
    size = end - offset;
  }
  if (size < header || offset + size > end) return null;
  return { type: readFourcc(view, offset + 4), start: offset, dataStart: offset + header, end: offset + size };
}

function findBox(view: DataView, start: number, end: number, type: string): Box | null {
  let offset = start;
  for (;;) {
    const box = nextBox(view, offset, end);
    if (!box) return null;
    if (box.type === type) return box;
    offset = box.end;
  }
}

function listBoxes(view: DataView, start: number, end: number, type: string): Box[] {
  const found: Box[] = [];
  let offset = start;
  for (;;) {
    const box = nextBox(view, offset, end);
    if (!box) return found;
    if (box.type === type) found.push(box);
    offset = box.end;
  }
}

interface EsdsCursor {
  offset: number;
}

function readDescriptorLength(view: DataView, cursor: EsdsCursor, end: number): number | null {
  let length = 0;
  for (let index = 0; index < 4; index += 1) {
    if (cursor.offset >= end) return null;
    const byte = view.getUint8(cursor.offset);
    cursor.offset += 1;
    length = (length << 7) | (byte & 0x7f);
    if ((byte & 0x80) === 0) return length;
  }
  return null;
}

function skipEsDescriptorHeader(view: DataView, cursor: EsdsCursor, end: number): boolean {
  if (cursor.offset + 3 > end) return false;
  const flags = view.getUint8(cursor.offset + 2);
  cursor.offset += 3;
  if (flags & 0x80) cursor.offset += 2;
  if (flags & 0x40) {
    if (cursor.offset >= end) return false;
    cursor.offset += 1 + view.getUint8(cursor.offset);
  }
  if (flags & 0x20) cursor.offset += 2;
  return cursor.offset <= end;
}

function parseEsds(view: DataView, buffer: ArrayBuffer, start: number, end: number): Uint8Array | null {
  const cursor: EsdsCursor = { offset: start + 4 };
  let limit = end;
  while (cursor.offset < limit) {
    const tag = view.getUint8(cursor.offset);
    cursor.offset += 1;
    const length = readDescriptorLength(view, cursor, limit);
    if (length === null) return null;
    const next = cursor.offset + length;
    if (next > limit) return null;
    if (tag === 0x03) {
      if (!skipEsDescriptorHeader(view, cursor, next)) return null;
      limit = next;
    } else if (tag === 0x04) {
      cursor.offset += 13;
      if (cursor.offset > next) return null;
      limit = next;
    } else if (tag === 0x05) {
      return new Uint8Array(buffer.slice(cursor.offset, next));
    } else {
      cursor.offset = next;
    }
  }
  return null;
}

interface BitCursor {
  position: number;
}

function readBits(bytes: Uint8Array, cursor: BitCursor, count: number): number {
  let value = 0;
  for (let index = 0; index < count; index += 1) {
    const byte = bytes[cursor.position >> 3] ?? 0;
    const bit = (byte >> (7 - (cursor.position & 7))) & 1;
    value = (value << 1) | bit;
    cursor.position += 1;
  }
  return value;
}

function parseAsc(bytes: Uint8Array): AscInfo | null {
  const cursor: BitCursor = { position: 0 };
  if (bytes.length < 2) return null;
  let audioObjectType = readBits(bytes, cursor, 5);
  if (audioObjectType === 31) audioObjectType = 32 + readBits(bytes, cursor, 6);
  const rateIndex = readBits(bytes, cursor, 4);
  const sampleRate = rateIndex === 15 ? readBits(bytes, cursor, 24) : (ASC_RATES[rateIndex] ?? 0);
  const channelConfig = readBits(bytes, cursor, 4);
  if (audioObjectType !== 2) return null;
  const frameLengthFlag = readBits(bytes, cursor, 1);
  return {
    audioObjectType,
    sampleRate,
    channels: ASC_CHANNELS[channelConfig] ?? null,
    frameSize: frameLengthFlag ? 960 : 1024,
  };
}

function parseStsd(view: DataView, buffer: ArrayBuffer, stsd: Box): StsdInfo | null {
  const entryStart = stsd.dataStart + 8;
  if (entryStart + 36 > stsd.end) return null;
  const entrySize = view.getUint32(entryStart);
  const format = readFourcc(view, entryStart + 4);
  if (format !== "mp4a") return null;
  const entryEnd = Math.min(stsd.end, entryStart + entrySize);
  const channelCount = view.getUint16(entryStart + 24);
  const sampleRate = view.getUint32(entryStart + 32) >>> 16;
  const esds = findBox(view, entryStart + 36, entryEnd, "esds");
  if (!esds) return null;
  const description = parseEsds(view, buffer, esds.dataStart, esds.end);
  if (!description) return null;
  const asc = parseAsc(description);
  if (!asc) return null;
  return {
    codec: `mp4a.40.${asc.audioObjectType}`,
    description,
    channels: asc.channels ?? channelCount,
    sampleRate: asc.sampleRate > 0 ? asc.sampleRate : sampleRate,
    frameSize: asc.frameSize,
  };
}

function parseStts(view: DataView, box: Box, sampleCount: number): Uint32Array | null {
  const count = view.getUint32(box.dataStart + 4);
  if (box.dataStart + 8 + count * 8 > box.end) return null;
  const durations = new Uint32Array(sampleCount);
  let written = 0;
  let offset = box.dataStart + 8;
  for (let index = 0; index < count && written < sampleCount; index += 1) {
    const entryCount = view.getUint32(offset);
    const delta = view.getUint32(offset + 4);
    offset += 8;
    for (let entry = 0; entry < entryCount && written < sampleCount; entry += 1) {
      durations[written] = delta;
      written += 1;
    }
  }
  return written === sampleCount ? durations : null;
}

interface StscEntry {
  firstChunk: number;
  samplesPerChunk: number;
}

function parseStsc(view: DataView, box: Box): StscEntry[] | null {
  const count = view.getUint32(box.dataStart + 4);
  if (box.dataStart + 8 + count * 12 > box.end) return null;
  const entries: StscEntry[] = [];
  let offset = box.dataStart + 8;
  for (let index = 0; index < count; index += 1) {
    entries.push({ firstChunk: view.getUint32(offset), samplesPerChunk: view.getUint32(offset + 4) });
    offset += 12;
  }
  return entries;
}

function parseStsz(view: DataView, box: Box, byteLength: number): { sampleCount: number; sizes: Uint32Array } | null {
  const uniformSize = view.getUint32(box.dataStart + 4);
  const sampleCount = view.getUint32(box.dataStart + 8);
  if (uniformSize > 0) {
    if (sampleCount * uniformSize > byteLength) return null;
    const uniform = new Uint32Array(sampleCount);
    uniform.fill(uniformSize);
    return { sampleCount, sizes: uniform };
  }
  if (box.dataStart + 12 + sampleCount * 4 > box.end) return null;
  const sizes = new Uint32Array(sampleCount);
  let offset = box.dataStart + 12;
  for (let index = 0; index < sampleCount; index += 1) {
    sizes[index] = view.getUint32(offset);
    offset += 4;
  }
  return { sampleCount, sizes };
}

function parseChunkOffsets(view: DataView, stblStart: number, stblEnd: number): number[] | null {
  const stco = findBox(view, stblStart, stblEnd, "stco");
  if (stco) {
    const count = view.getUint32(stco.dataStart + 4);
    if (stco.dataStart + 8 + count * 4 > stco.end) return null;
    const offsets: number[] = [];
    for (let index = 0; index < count; index += 1) offsets.push(view.getUint32(stco.dataStart + 8 + index * 4));
    return offsets;
  }
  const co64 = findBox(view, stblStart, stblEnd, "co64");
  if (!co64) return null;
  const count = view.getUint32(co64.dataStart + 4);
  if (co64.dataStart + 8 + count * 8 > co64.end) return null;
  const offsets: number[] = [];
  for (let index = 0; index < count; index += 1) {
    offsets.push(Number(view.getBigUint64(co64.dataStart + 8 + index * 8)));
  }
  return offsets;
}

function buildSampleOffsets(
  stsc: StscEntry[],
  chunkOffsets: number[],
  sizes: Uint32Array,
  byteLength: number,
): Uint32Array | null {
  const sampleCount = sizes.length;
  const offsets = new Uint32Array(sampleCount);
  let sampleIndex = 0;
  let entryIndex = 0;
  for (let chunk = 0; chunk < chunkOffsets.length && sampleIndex < sampleCount; chunk += 1) {
    while (entryIndex + 1 < stsc.length && (stsc[entryIndex + 1]?.firstChunk ?? 0) <= chunk + 1) entryIndex += 1;
    const perChunk = stsc[entryIndex]?.samplesPerChunk ?? 0;
    let offset = chunkOffsets[chunk] ?? 0;
    for (let entry = 0; entry < perChunk && sampleIndex < sampleCount; entry += 1) {
      const size = sizes[sampleIndex] ?? 0;
      if (offset + size > byteLength) return null;
      offsets[sampleIndex] = offset;
      offset += size;
      sampleIndex += 1;
    }
  }
  return sampleIndex === sampleCount ? offsets : null;
}

function readSampleTables(view: DataView, buffer: ArrayBuffer, stbl: Box): SampleTables | null {
  const stts = findBox(view, stbl.dataStart, stbl.end, "stts");
  const stscBox = findBox(view, stbl.dataStart, stbl.end, "stsc");
  const stszBox = findBox(view, stbl.dataStart, stbl.end, "stsz");
  if (!stts || !stscBox || !stszBox) return null;
  const stsc = parseStsc(view, stscBox);
  const sizeInfo = parseStsz(view, stszBox, buffer.byteLength);
  const chunkOffsets = parseChunkOffsets(view, stbl.dataStart, stbl.end);
  if (!stsc || !sizeInfo || !chunkOffsets || sizeInfo.sampleCount <= 0) return null;
  const durations = parseStts(view, stts, sizeInfo.sampleCount);
  const offsets = buildSampleOffsets(stsc, chunkOffsets, sizeInfo.sizes, buffer.byteLength);
  if (!durations || !offsets) return null;
  return { sizes: sizeInfo.sizes, offsets, durations, sampleCount: sizeInfo.sampleCount };
}

function parseStbl(view: DataView, buffer: ArrayBuffer, stbl: Box): Omit<Mp4AudioTrack, "timescale" | "trimStart" | "trimEnd"> | null {
  const stsd = findBox(view, stbl.dataStart, stbl.end, "stsd");
  if (!stsd) return null;
  const info = parseStsd(view, buffer, stsd);
  if (!info) return null;
  const tables = readSampleTables(view, buffer, stbl);
  if (!tables) return null;
  return {
    codec: info.codec,
    description: info.description,
    sampleRate: info.sampleRate,
    channels: info.channels,
    frameSize: info.frameSize,
    frameCount: tables.sampleCount,
    offsets: tables.offsets,
    sizes: tables.sizes,
    durations: tables.durations,
  };
}

function audioTimescale(view: DataView, mdia: Box): number | null {
  const mdhd = findBox(view, mdia.dataStart, mdia.end, "mdhd");
  if (!mdhd) return null;
  const version = view.getUint8(mdhd.dataStart);
  return view.getUint32(mdhd.dataStart + (version === 1 ? 20 : 12));
}

function movieTimescale(view: DataView, moov: Box): number {
  const mvhd = findBox(view, moov.dataStart, moov.end, "mvhd");
  if (!mvhd) return 0;
  const version = view.getUint8(mvhd.dataStart);
  return view.getUint32(mvhd.dataStart + (version === 1 ? 20 : 12));
}

interface EditEntry {
  duration: number;
  mediaTime: number;
}

function readEditEntry(view: DataView, offset: number, version: number): EditEntry {
  if (version === 1) {
    return { duration: Number(view.getBigUint64(offset)), mediaTime: Number(view.getBigInt64(offset + 8)) };
  }
  return { duration: view.getUint32(offset), mediaTime: view.getInt32(offset + 4) };
}

function readEditList(view: DataView, elst: Box): EditEntry[] {
  const version = view.getUint8(elst.dataStart);
  const count = view.getUint32(elst.dataStart + 4);
  const stride = version === 1 ? 20 : 12;
  const entries: EditEntry[] = [];
  const base = elst.dataStart + 8;
  if (base + count * stride > elst.end) return entries;
  for (let index = 0; index < count; index += 1) entries.push(readEditEntry(view, base + index * stride, version));
  return entries;
}

interface TrimRangeInput {
  view: DataView;
  trak: Box;
  mediaTimescale: number;
  movieRate: number;
  totalSamples: number;
}

function resolveTrimRange(input: TrimRangeInput): { trimStart: number; trimEnd: number } {
  const { view, trak, mediaTimescale, movieRate, totalSamples } = input;
  const fallback = { trimStart: 0, trimEnd: totalSamples };
  if (!(movieRate > 0) || !(mediaTimescale > 0)) return fallback;
  const edts = findBox(view, trak.dataStart, trak.end, "edts");
  const elst = edts ? findBox(view, edts.dataStart, edts.end, "elst") : null;
  if (!elst) return fallback;
  let trimStart = -1;
  let duration = 0;
  for (const entry of readEditList(view, elst)) {
    if (entry.mediaTime < 0) continue;
    if (trimStart < 0) trimStart = entry.mediaTime;
    duration += Math.round((entry.duration * mediaTimescale) / movieRate);
  }
  if (trimStart < 0 || duration <= 0 || trimStart >= totalSamples) return fallback;
  const trimEnd = Math.min(totalSamples, trimStart + duration);
  if (trimEnd <= trimStart) return fallback;
  return { trimStart, trimEnd };
}

function parseAudioTrack(view: DataView, buffer: ArrayBuffer, moov: Box): Mp4AudioTrack | null {
  const movieRate = movieTimescale(view, moov);
  const tracks = listBoxes(view, moov.dataStart, moov.end, "trak");
  for (const trak of tracks) {
    const mdia = findBox(view, trak.dataStart, trak.end, "mdia");
    if (!mdia) continue;
    const hdlr = findBox(view, mdia.dataStart, mdia.end, "hdlr");
    if (!hdlr || readFourcc(view, hdlr.dataStart + 8) !== "soun") continue;
    const timescale = audioTimescale(view, mdia);
    const minf = findBox(view, mdia.dataStart, mdia.end, "minf");
    const stbl = minf ? findBox(view, minf.dataStart, minf.end, "stbl") : null;
    if (!timescale || !stbl) continue;
    const track = parseStbl(view, buffer, stbl);
    if (!track) continue;
    const totalSamples = track.frameCount * track.frameSize;
    const trim = resolveTrimRange({ view, trak, mediaTimescale: timescale, movieRate, totalSamples });
    return { timescale, ...track, ...trim };
  }
  return null;
}

export function demuxMp4Audio(buffer: ArrayBuffer): Mp4AudioTrack | null {
  if (buffer.byteLength < 16) return null;
  try {
    const view = new DataView(buffer);
    const moov = findBox(view, 0, buffer.byteLength, "moov");
    if (!moov) return null;
    return parseAudioTrack(view, buffer, moov);
  } catch {
    return null;
  }
}
