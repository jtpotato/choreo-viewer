import type { ActiveLyric, LyricLine, LyricSection, ParsedLyrics } from "./lyrics-types";

interface TimedLine {
  time: number;
  text: string;
}

interface TimedMarker {
  time: number;
  name: string;
}

interface SyncedParse {
  lines: TimedLine[];
  markers: TimedMarker[];
}

interface LyricBlock {
  label: string | null;
  startTime: number | null;
  lines: LyricLine[];
}

interface LyricRun {
  repeated: boolean;
  lines: TimedLine[];
}

const TIMESTAMP_PATTERN = /^\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/;
const BRACKET_LABEL_PATTERN = /^\[([^\]]+)\]$/;
const METADATA_PATTERN = /^\[(ar|al|ti|au|by|offset|re|ve|length|tool|encoding|lang|language):/i;
const NUMBERED_SECTION_PATTERN = /^(verse|chorus|pre[- ]?chorus|post[- ]?chorus|hook|refrain|bridge)\s*(\d+)$/;

const SECTION_NAMES: Record<string, string> = {
  intro: "Intro",
  outro: "Outro",
  verse: "Verse",
  "pre-chorus": "Pre-Chorus",
  "pre chorus": "Pre-Chorus",
  prechorus: "Pre-Chorus",
  chorus: "Chorus",
  "post-chorus": "Post-Chorus",
  "post chorus": "Post-Chorus",
  postchorus: "Post-Chorus",
  bridge: "Bridge",
  hook: "Hook",
  refrain: "Refrain",
  interlude: "Interlude",
  instrumental: "Instrumental",
  breakdown: "Breakdown",
  spoken: "Spoken",
  solo: "Solo",
  "guitar solo": "Guitar Solo",
};

const NUMBERED_BASES: Record<string, string> = {
  verse: "Verse",
  chorus: "Chorus",
  prechorus: "Pre-Chorus",
  "pre-chorus": "Pre-Chorus",
  "pre chorus": "Pre-Chorus",
  postchorus: "Post-Chorus",
  "post-chorus": "Post-Chorus",
  "post chorus": "Post-Chorus",
  hook: "Hook",
  refrain: "Refrain",
  bridge: "Bridge",
};

function timestampSeconds(match: RegExpExecArray): number {
  const minutes = Number(match[1]);
  const seconds = Number(match[2]);
  const fraction = match[3] ? Number(match[3]) / 10 ** match[3].length : 0;
  return minutes * 60 + seconds + fraction;
}

function parseTimedLine(raw: string): { times: number[]; text: string } | null {
  let rest = raw.trim();
  const times: number[] = [];
  let match = TIMESTAMP_PATTERN.exec(rest);
  while (match) {
    times.push(timestampSeconds(match));
    rest = rest.slice(match[0].length).trimStart();
    match = TIMESTAMP_PATTERN.exec(rest);
  }
  if (times.length === 0) return null;
  return { times, text: rest.trim() };
}

function isSectionLabel(text: string): boolean {
  return BRACKET_LABEL_PATTERN.test(text) && !METADATA_PATTERN.test(text);
}

function labelInner(text: string): string {
  const match = BRACKET_LABEL_PATTERN.exec(text);
  return match ? match[1] : text;
}

export function normalizeSectionName(raw: string): string {
  const cleaned = raw
    .replace(/^\[|\]$/g, "")
    .replace(/[_]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/:$/, "")
    .trim();
  if (!cleaned) return "Section";
  const lower = cleaned.toLowerCase();
  const direct = SECTION_NAMES[lower];
  if (direct) return direct;
  const numbered = NUMBERED_SECTION_PATTERN.exec(lower);
  if (numbered) return `${NUMBERED_BASES[numbered[1]] ?? "Section"} ${numbered[2]}`;
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function parseSynced(raw: string): SyncedParse {
  const lines: TimedLine[] = [];
  const markers: TimedMarker[] = [];
  let pendingSection: string | null = null;
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || METADATA_PATTERN.test(trimmed)) continue;
    const timed = parseTimedLine(trimmed);
    if (!timed) {
      if (isSectionLabel(trimmed)) pendingSection = normalizeSectionName(labelInner(trimmed));
      continue;
    }
    if (timed.text && isSectionLabel(timed.text)) {
      markers.push({ time: timed.times[0], name: normalizeSectionName(labelInner(timed.text)) });
      continue;
    }
    if (!timed.text) continue;
    if (pendingSection) {
      markers.push({ time: timed.times[0], name: pendingSection });
      pendingSection = null;
    }
    for (const time of timed.times) lines.push({ time, text: timed.text });
  }
  lines.sort((a, b) => a.time - b.time);
  markers.sort((a, b) => a.time - b.time);
  return { lines, markers };
}

function blocksFromMarkers(lines: TimedLine[], markers: TimedMarker[]): LyricBlock[] {
  const blocks: LyricBlock[] = [];
  let current: LyricBlock | null = null;
  let markerIndex = 0;
  for (const line of lines) {
    while (markerIndex < markers.length && markers[markerIndex].time <= line.time) {
      const marker = markers[markerIndex];
      current = { label: marker.name, startTime: marker.time, lines: [] };
      blocks.push(current);
      markerIndex += 1;
    }
    if (!current) {
      current = { label: null, startTime: line.time, lines: [] };
      blocks.push(current);
    }
    current.lines.push({ time: line.time, text: line.text });
  }
  return blocks.filter((block) => block.lines.length > 0);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function blocksFromGaps(lines: TimedLine[]): LyricBlock[] {
  if (lines.length === 0) return [];
  const gaps: number[] = [];
  for (let index = 1; index < lines.length; index += 1) {
    const gap = lines[index].time - lines[index - 1].time;
    if (gap > 0) gaps.push(gap);
  }
  const shortGaps = gaps.filter((gap) => gap <= 10);
  const reference = shortGaps.length > 0 ? median(shortGaps) : median(gaps);
  const threshold = Math.max(3, reference * 2.2);
  const blocks: LyricBlock[] = [];
  let current: LyricBlock | null = null;
  let previousTime = 0;
  for (const line of lines) {
    const boundary = !current || line.time - previousTime >= threshold;
    if (boundary) {
      current = { label: null, startTime: line.time, lines: [] };
      blocks.push(current);
    }
    current?.lines.push({ time: line.time, text: line.text });
    previousTime = line.time;
  }
  return blocks;
}

function normalizeLineKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function buildRuns(lines: TimedLine[]): LyricRun[] {
  const counts = new Map<string, number>();
  const keyed = lines.map((line) => {
    const key = normalizeLineKey(line.text);
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
    return { line, key };
  });
  const runs: LyricRun[] = [];
  let previousRepeated = false;
  for (const { line, key } of keyed) {
    const repeated: boolean = key ? (counts.get(key) ?? 0) >= 2 : previousRepeated;
    const last = runs[runs.length - 1];
    if (last && last.repeated === repeated) last.lines.push(line);
    else runs.push({ repeated, lines: [line] });
    previousRepeated = repeated;
  }
  return runs;
}

function mergeAdjacentRuns(runs: LyricRun[]): LyricRun[] {
  const merged: LyricRun[] = [];
  for (const run of runs) {
    const last = merged[merged.length - 1];
    if (last && last.repeated === run.repeated) last.lines.push(...run.lines);
    else merged.push({ repeated: run.repeated, lines: [...run.lines] });
  }
  return merged;
}

function absorbSingleLineRuns(runs: LyricRun[]): LyricRun[] {
  let current = mergeAdjacentRuns(runs);
  while (current.length > 1) {
    const index = current.findIndex((run) => run.lines.length === 1);
    if (index === -1) break;
    const single = current[index];
    const targetIndex = index > 0 ? index - 1 : index + 1;
    const target = current[targetIndex];
    const lines = index > 0 ? [...target.lines, ...single.lines] : [...single.lines, ...target.lines];
    const start = Math.min(index, targetIndex);
    const end = Math.max(index, targetIndex);
    current = mergeAdjacentRuns([
      ...current.slice(0, start),
      { repeated: target.repeated, lines },
      ...current.slice(end + 1),
    ]);
  }
  return current;
}

function inferTimedBlocks(lines: TimedLine[]): LyricBlock[] {
  const runs = absorbSingleLineRuns(buildRuns(lines));
  if (!runs.some((run) => run.repeated)) return blocksFromGaps(lines);
  const blocks: LyricBlock[] = [];
  let verse = 0;
  let chorusSeen = false;
  runs.forEach((run, index) => {
    const startTime = run.lines[0]?.time ?? null;
    if (run.repeated) {
      chorusSeen = true;
      blocks.push({ label: "Chorus", startTime, lines: run.lines });
      return;
    }
    const isLast = index === runs.length - 1;
    if (isLast && chorusSeen && run.lines.length <= 2) {
      blocks.push({ label: "Outro", startTime, lines: run.lines });
      return;
    }
    verse += 1;
    blocks.push({ label: `Verse ${verse}`, startTime, lines: run.lines });
  });
  return blocks;
}

function blocksFromSynced(parsed: SyncedParse): LyricBlock[] {
  if (parsed.lines.length === 0) return [];
  if (parsed.markers.length > 0) return blocksFromMarkers(parsed.lines, parsed.markers);
  return inferTimedBlocks(parsed.lines);
}

function parsePlain(raw: string): LyricBlock[] {
  const blocks: LyricBlock[] = [];
  let current: LyricBlock | null = null;
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      current = null;
      continue;
    }
    if (METADATA_PATTERN.test(trimmed)) continue;
    if (isSectionLabel(trimmed)) {
      current = { label: normalizeSectionName(labelInner(trimmed)), startTime: null, lines: [] };
      blocks.push(current);
      continue;
    }
    if (!current) {
      current = { label: null, startTime: null, lines: [] };
      blocks.push(current);
    }
    current.lines.push({ time: null, text: trimmed });
  }
  return blocks.filter((block) => block.lines.length > 0);
}

function blockSignature(block: LyricBlock): string {
  return block.lines
    .map((line) => line.text.toLowerCase().replace(/[^a-z0-9]+/g, ""))
    .join("|");
}

function nameBlocks(blocks: LyricBlock[]): LyricSection[] {
  const counts = new Map<string, number>();
  for (const block of blocks) {
    const signature = blockSignature(block);
    counts.set(signature, (counts.get(signature) ?? 0) + 1);
  }
  const anyExplicit = blocks.some((block) => block.label !== null);
  let verseNumber = 0;
  let seenExplicit = false;
  return blocks.map((block) => {
    if (block.label) {
      seenExplicit = true;
      return { name: block.label, startTime: block.startTime, lines: block.lines };
    }
    const repeated = (counts.get(blockSignature(block)) ?? 0) > 1;
    let name: string;
    if (repeated) {
      name = "Chorus";
    } else if (anyExplicit && !seenExplicit) {
      name = "Intro";
    } else {
      verseNumber += 1;
      name = `Verse ${verseNumber}`;
    }
    return { name, startTime: block.startTime, lines: block.lines };
  });
}

export function parseLyrics(syncedLyrics: string | null, plainLyrics: string | null): ParsedLyrics {
  const synced = syncedLyrics ? parseSynced(syncedLyrics) : null;
  const blocks = synced && synced.lines.length > 0
    ? blocksFromSynced(synced)
    : plainLyrics
      ? parsePlain(plainLyrics)
      : [];
  const sections = nameBlocks(blocks);
  const timed = sections.some((section) => section.lines.some((line) => line.time !== null));
  const lineCount = sections.reduce((count, section) => count + section.lines.length, 0);
  return { timed, sections, lineCount };
}

export function offsetLyricTime(time: number, offset: number): number {
  return Math.max(0, time + offset);
}

export function findActiveLyric(sections: LyricSection[], time: number, offset = 0): ActiveLyric | null {
  let active: ActiveLyric | null = null;
  for (let sectionIndex = 0; sectionIndex < sections.length; sectionIndex += 1) {
    const lines = sections[sectionIndex].lines;
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const lineTime = lines[lineIndex].time;
      if (lineTime === null) continue;
      if (lineTime + offset <= time + 0.05) active = { sectionIndex, lineIndex, text: lines[lineIndex].text };
    }
  }
  return active;
}
