import { describe, expect, test } from "bun:test";
import { findActiveLyric, normalizeSectionName, offsetLyricTime, parseLyrics } from "./lyrics";
import type { ActiveLyric, LyricSection, ParsedLyrics } from "./lyrics-types";
import { createRng, pick, randFloat, randInt } from "./property-testing";

const SEED = 0x1a2b3c;
const CASES = 200;
const WORDS = ["la", "night", "sweet", "baby", "me", "espresso", "dance", "one", "two", "golden"];

const SECTION_RAW: Record<string, string> = {
  "verse 2": "Verse 2",
  "Verse_2": "Verse 2",
  "verse 2:": "Verse 2",
  "[Verse 2]": "Verse 2",
  "pre chorus 2": "Pre-Chorus 2",
  "pre-chorus": "Pre-Chorus",
  "CHORUS": "Chorus",
  "post chorus": "Post-Chorus",
  "post-chorus": "Post-Chorus",
  "guitar solo": "Guitar Solo",
  "hook": "Hook",
  "refrain": "Refrain",
  "bridge": "Bridge",
  "intro": "Intro",
  "outro": "Outro",
  "instrumental": "Instrumental",
  "solo": "Solo",
  "spoken": "Spoken",
  "breakdown": "Breakdown",
  "interlude": "Interlude",
  "  Verse   1  ": "Verse 1",
  "Chorus 3": "Chorus 3",
  "chorus 10": "Chorus 10",
  "VERSE 12": "Verse 12",
  "custom label": "Custom label",
  "": "Section",
  "   ": "Section",
  "___": "Section",
};

interface TimedLine {
  time: number;
  text: string;
}

function randomLineText(rng: () => number): string {
  const words: string[] = [];
  for (let index = 0; index < randInt(rng, 1, 4); index += 1) words.push(pick(rng, WORDS));
  return words.join(" ");
}

function randomStamp(rng: () => number): { stamp: string; time: number } {
  const minutes = randInt(rng, 0, 9);
  const seconds = randInt(rng, 0, 59);
  const fraction = pick(rng, [0, 25, 50, 75]);
  const fracText = fraction === 0 ? "" : `.${String(fraction).padStart(2, "0")}`;
  const stamp = `[${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}${fracText}]`;
  return { stamp, time: minutes * 60 + seconds + fraction / 100 };
}

function randomTimedEntry(rng: () => number): { chunk: string; lines: TimedLine[] } {
  const first = randomStamp(rng);
  const text = randomLineText(rng);
  if (rng() < 0.25) {
    const second = randomStamp(rng);
    return {
      chunk: `${first.stamp}${second.stamp} ${text}`,
      lines: [{ time: first.time, text }, { time: second.time, text }],
    };
  }
  return { chunk: `${first.stamp} ${text}`, lines: [{ time: first.time, text }] };
}

function randomSynced(rng: () => number): { payload: string; lines: TimedLine[] } {
  const chunks: string[] = [];
  const lines: TimedLine[] = [];
  if (rng() < 0.5) chunks.push(`[ar:${pick(rng, ["Artist", "Someone"])}]`);
  if (rng() < 0.5) chunks.push(`[ti:${pick(rng, ["Song", "Title"])}]`);
  for (let index = 0; index < randInt(rng, 1, 25); index += 1) {
    const entry = randomTimedEntry(rng);
    chunks.push(entry.chunk);
    lines.push(...entry.lines);
  }
  const newline = rng() < 0.5 ? "\r\n" : "\n";
  return { payload: chunks.join(newline), lines };
}

function randomPlain(rng: () => number): { payload: string; lineCount: number; blocks: number } {
  const blocks = randInt(rng, 1, 6);
  const chunks: string[] = [];
  let lineCount = 0;
  for (let block = 0; block < blocks; block += 1) {
    const lines: string[] = [];
    for (let index = 0; index < randInt(rng, 1, 4); index += 1) lines.push(randomLineText(rng));
    chunks.push(lines.join("\n"));
    lineCount += lines.length;
  }
  return { payload: chunks.join("\n\n"), lineCount, blocks };
}

function sectionNames(parsed: ParsedLyrics): string[] {
  return parsed.sections.map((section) => section.name);
}

function allLines(parsed: ParsedLyrics): { time: number | null; text: string }[] {
  return parsed.sections.flatMap((section) => section.lines);
}

function referenceActive(sections: LyricSection[], time: number, offset: number): ActiveLyric | null {
  let active: ActiveLyric | null = null;
  sections.forEach((section, sectionIndex) => {
    section.lines.forEach((line, lineIndex) => {
      if (line.time === null) return;
      if (line.time + offset <= time + 0.05) active = { sectionIndex, lineIndex, text: line.text };
    });
  });
  return active;
}

describe("lyrics property simulations", () => {
  test("normalizeSectionName is canonical and idempotent", () => {
    const rng = createRng(SEED + 4);
    for (const [raw, expected] of Object.entries(SECTION_RAW)) {
      const once = normalizeSectionName(raw);
      expect(once).toBe(expected);
      expect(normalizeSectionName(once)).toBe(once);
      expect(once.length).toBeGreaterThan(0);
    }
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const base = pick(rng, [
        "verse 2", "Verse 2", "pre chorus 2", "pre-chorus", "CHORUS", "post-chorus",
        "guitar solo", "hook", "refrain", "bridge", "intro", "outro", "instrumental",
        "solo", "spoken", "breakdown", "interlude", "chorus 3", "custom label", "  Verse   1  ",
      ]);
      const transformed = pick(rng, [
        base,
        base.toUpperCase(),
        base.toLowerCase(),
        base.replace(/ /g, "_"),
        `${base}:`,
        `[${base}]`,
      ]);
      const once = normalizeSectionName(transformed);
      expect(once.length).toBeGreaterThan(0);
      expect(normalizeSectionName(once)).toBe(once);
    }
  });

  test("parseLyrics preserves generated synced lines, order and CRLF equivalence", () => {
    const rng = createRng(SEED);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const generated = randomSynced(rng);
      const parsed = parseLyrics(generated.payload, null);
      const expected = [...generated.lines].sort((left, right) => left.time - right.time);
      expect(parsed.timed).toBe(true);
      expect(parsed.lineCount).toBe(expected.length);
      expect(allLines(parsed)).toEqual(expected);
      expect(sectionNames(parsed).every((name) => name.length > 0)).toBe(true);
      expect(parsed.sections.every((section) => section.lines.length > 0)).toBe(true);
      expect(parsed.sections.reduce((count, section) => count + section.lines.length, 0)).toBe(parsed.lineCount);
      const lf = generated.payload.replace(/\r\n/g, "\n");
      expect(parseLyrics(lf.replace(/\n/g, "\r\n"), null)).toEqual(parseLyrics(lf, null));
      expect(parseLyrics(generated.payload, null)).toEqual(parsed);
    }
  });

  test("parseLyrics preserves generated plain blocks and counts lines", () => {
    const rng = createRng(SEED + 1);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const generated = randomPlain(rng);
      const parsed = parseLyrics(null, generated.payload);
      expect(parsed.timed).toBe(false);
      expect(parsed.lineCount).toBe(generated.lineCount);
      expect(parsed.sections.length).toBe(generated.blocks);
      expect(allLines(parsed).every((line) => line.time === null)).toBe(true);
      expect(sectionNames(parsed).every((name) => name.length > 0)).toBe(true);
      expect(parsed.sections.every((section) => section.lines.length > 0)).toBe(true);
      const lf = generated.payload.replace(/\r\n/g, "\n");
      expect(parseLyrics(null, lf.replace(/\n/g, "\r\n"))).toEqual(parseLyrics(null, lf));
    }
  });

  test("parses synced timestamps, metadata, repeated stamps and CRLF", () => {
    const parsed = parseLyrics(
      [
        "[ar:Artist]",
        "[ti:Song]",
        "[00:01.50] First line",
        "[00:04.25][00:30.00] Repeated line",
        "[01:02.5] Last line",
      ].join("\r\n"),
      null,
    );
    expect(parsed.timed).toBe(true);
    expect(parsed.lineCount).toBe(4);
    expect(allLines(parsed).map((line) => line.time)).toEqual([1.5, 4.25, 30, 62.5]);
    expect(allLines(parsed).map((line) => line.text)).toEqual([
      "First line",
      "Repeated line",
      "Repeated line",
      "Last line",
    ]);
    expect(parseLyrics("[00:01.00] Hi\r\n[00:02.00] There", null).lineCount).toBe(2);
    expect(parseLyrics(null, null)).toEqual({ timed: false, sections: [], lineCount: 0 });
    expect(parseLyrics("", "")).toEqual({ timed: false, sections: [], lineCount: 0 });
  });

  test("groups timed lines under explicit and untimed section labels", () => {
    const explicit = parseLyrics(
      [
        "[00:00.00] [Intro]",
        "[00:05.00] La la",
        "[00:10.00] [Verse 1]",
        "[00:12.00] First verse line",
        "[00:15.00] Second verse line",
        "[00:30.00] [Chorus]",
        "[00:32.00] Chorus line",
      ].join("\n"),
      null,
    );
    expect(sectionNames(explicit)).toEqual(["Intro", "Verse 1", "Chorus"]);
    expect(explicit.sections.map((section) => section.startTime)).toEqual([0, 10, 30]);
    expect(explicit.sections[1]!.lines.map((line) => line.text)).toEqual(["First verse line", "Second verse line"]);
    const untimed = parseLyrics(
      [
        "[Verse 1]",
        "[00:01.00] Line one",
        "[00:03.00] Line two",
        "[Chorus]",
        "[00:10.00] Chorus line",
      ].join("\n"),
      null,
    );
    expect(sectionNames(untimed)).toEqual(["Verse 1", "Chorus"]);
    expect(untimed.sections[0]!.startTime).toBe(1);
    expect(untimed.sections[1]!.startTime).toBe(10);
  });

  test("infers chorus and verse sections from repeated lines", () => {
    const parsed = parseLyrics(
      [
        "[00:01.00] Verse one a",
        "[00:03.00] Verse one b",
        "[00:12.00] Chorus a",
        "[00:14.00] Chorus b",
        "[00:25.00] Verse two a",
        "[00:27.00] Verse two b",
        "[00:36.00] Chorus a",
        "[00:38.00] Chorus b",
      ].join("\n"),
      null,
    );
    expect(sectionNames(parsed)).toEqual(["Verse 1", "Chorus", "Verse 2", "Chorus"]);
    expect(parsed.sections[0]!.lines).toHaveLength(2);
    expect(parsed.sections[1]!.startTime).toBe(12);
    const uniform = parseLyrics(
      [
        "[00:01.00] Now he's thinkin' 'bout me every night",
        "[00:03.00] Is it that sweet? I guess so",
        "[00:05.00] Say you can't sleep, baby, I know",
        "[00:07.00] That's that me espresso",
        "[00:09.00] I can't relate to desperation",
        "[00:11.00] My give-a-fucks are on vacation",
        "[00:13.00] And I got this one boy",
        "[00:15.00] Now he's thinkin' 'bout me every night",
        "[00:17.00] Is it that sweet? I guess so (yes)",
        "[00:19.00] Say you can't sleep, baby, I know",
        "[00:21.00] That's that me espresso",
      ].join("\n"),
      null,
    );
    expect(sectionNames(uniform)).toEqual(["Chorus", "Verse 1", "Chorus"]);
    expect(uniform.sections[0]!.lines).toHaveLength(4);
    expect(uniform.sections[1]!.lines).toHaveLength(3);
    expect(uniform.sections[2]!.startTime).toBe(15);
    const singleRepeat = parseLyrics(
      [
        "[00:01.00] First unique line",
        "[00:03.00] Second unique line",
        "[00:05.00] Repeated tag line",
        "[00:07.00] Third unique line",
        "[00:09.00] Fourth unique line",
        "[00:11.00] Repeated tag line",
      ].join("\n"),
      null,
    );
    expect(sectionNames(singleRepeat)).toEqual(["Verse 1"]);
    expect(singleRepeat.lineCount).toBe(6);
  });

  test("falls back to plain lyrics with labels and repeated blocks", () => {
    const labeled = parseLyrics(null, ["[Verse 1]", "Line one", "Line two", "", "[Chorus]", "Chorus line"].join("\n"));
    expect(labeled.timed).toBe(false);
    expect(labeled.lineCount).toBe(3);
    expect(sectionNames(labeled)).toEqual(["Verse 1", "Chorus"]);
    expect(allLines(labeled).every((line) => line.time === null)).toBe(true);
    const repeated = parseLyrics(null, ["Line one", "Line two", "", "Line three", "", "Line one", "Line two"].join("\n"));
    expect(sectionNames(repeated)).toEqual(["Chorus", "Verse 1", "Chorus"]);
    const fallback = parseLyrics("[ar:Artist]", "Plain line one\nPlain line two");
    expect(fallback.timed).toBe(false);
    expect(fallback.lineCount).toBe(2);
    expect(sectionNames(fallback)).toEqual(["Verse 1"]);
  });

  test("findActiveLyric agrees with a linear scan", () => {
    const rng = createRng(SEED + 2);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const generated = randomSynced(rng);
      const parsed = parseLyrics(generated.payload, null);
      const time = Math.round(randFloat(rng, -5, 600) * 100) / 100;
      const offset = Math.round(randFloat(rng, -3, 3) * 100) / 100;
      expect(findActiveLyric(parsed.sections, time, offset)).toEqual(referenceActive(parsed.sections, time, offset));
    }
    const parsed = parseLyrics(
      [
        "[00:00.00] [Intro]",
        "[00:05.00] La la",
        "[00:10.00] [Verse 1]",
        "[00:12.00] First verse line",
        "[00:15.00] Second verse line",
        "[00:30.00] [Chorus]",
        "[00:32.00] Chorus line",
      ].join("\n"),
      null,
    );
    expect(findActiveLyric(parsed.sections, 1)).toBeNull();
    expect(findActiveLyric(parsed.sections, 11.5)).toEqual({ sectionIndex: 0, lineIndex: 0, text: "La la" });
    expect(findActiveLyric(parsed.sections, 13)).toEqual({ sectionIndex: 1, lineIndex: 0, text: "First verse line" });
    expect(findActiveLyric(parsed.sections, 33)).toEqual({ sectionIndex: 2, lineIndex: 0, text: "Chorus line" });
    expect(findActiveLyric(parsed.sections, 12.5, 1)).toEqual({ sectionIndex: 0, lineIndex: 0, text: "La la" });
    expect(findActiveLyric(parsed.sections, 13.1, 1)).toEqual({ sectionIndex: 1, lineIndex: 0, text: "First verse line" });
    const plain = parseLyrics(null, "Line one\nLine two");
    expect(findActiveLyric(plain.sections, 10)).toBeNull();
  });

  test("offsetLyricTime clamps at zero and is monotonic", () => {
    const rng = createRng(SEED + 3);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const time = Math.round(randFloat(rng, 0, 300) * 100) / 100;
      const offset = Math.round(randFloat(rng, -30, 30) * 100) / 100;
      const shifted = offsetLyricTime(time, offset);
      expect(shifted).toBe(Math.max(0, time + offset));
      expect(shifted).toBeGreaterThanOrEqual(0);
      expect(offsetLyricTime(time + 1, offset)).toBeGreaterThanOrEqual(shifted);
      expect(offsetLyricTime(time, offset + 1)).toBeGreaterThanOrEqual(shifted);
    }
    expect(offsetLyricTime(12, 1)).toBe(13);
    expect(offsetLyricTime(0.5, -1)).toBe(0);
  });
});
