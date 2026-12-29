import { describe, expect, test } from "bun:test";
import { findActiveLyric, normalizeSectionName, offsetLyricTime, parseLyrics } from "./lyrics";
import type { ParsedLyrics } from "./lyrics-types";

function sectionNames(parsed: ParsedLyrics): string[] {
  return parsed.sections.map((section) => section.name);
}

function allLines(parsed: ParsedLyrics) {
  return parsed.sections.flatMap((section) => section.lines);
}

describe("normalizeSectionName", () => {
  test("canonicalizes common section labels", () => {
    expect(normalizeSectionName("verse 2")).toBe("Verse 2");
    expect(normalizeSectionName("pre chorus 2")).toBe("Pre-Chorus 2");
    expect(normalizeSectionName("CHORUS")).toBe("Chorus");
    expect(normalizeSectionName("post-chorus")).toBe("Post-Chorus");
    expect(normalizeSectionName("guitar solo")).toBe("Guitar Solo");
  });
});

describe("parseLyrics", () => {
  test("parses synced timestamps, metadata tags, and repeated timestamps", () => {
    const parsed = parseLyrics(
      [
        "[ar:Artist]",
        "[ti:Song]",
        "[00:01.50] First line",
        "[00:04.25][00:30.00] Repeated line",
        "[01:02.5] Last line",
      ].join("\n"),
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
  });

  test("groups timed lines under explicit section markers", () => {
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
    expect(sectionNames(parsed)).toEqual(["Intro", "Verse 1", "Chorus"]);
    expect(parsed.sections.map((section) => section.startTime)).toEqual([0, 10, 30]);
    expect(parsed.sections[1].lines.map((line) => line.text)).toEqual(["First verse line", "Second verse line"]);
  });

  test("supports untimed section labels inside synced lyrics", () => {
    const parsed = parseLyrics(
      [
        "[Verse 1]",
        "[00:01.00] Line one",
        "[00:03.00] Line two",
        "[Chorus]",
        "[00:10.00] Chorus line",
      ].join("\n"),
      null,
    );
    expect(sectionNames(parsed)).toEqual(["Verse 1", "Chorus"]);
    expect(parsed.sections[0].startTime).toBe(1);
    expect(parsed.sections[1].startTime).toBe(10);
    expect(parsed.sections[1].lines[0].text).toBe("Chorus line");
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
    expect(parsed.sections[0].lines).toHaveLength(2);
    expect(parsed.sections[1].startTime).toBe(12);
  });

  test("detects a repeated chorus even when line gaps are uniform", () => {
    const parsed = parseLyrics(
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
    expect(sectionNames(parsed)).toEqual(["Chorus", "Verse 1", "Chorus"]);
    expect(parsed.sections[0].lines).toHaveLength(4);
    expect(parsed.sections[1].lines.map((line) => line.text)).toEqual([
      "I can't relate to desperation",
      "My give-a-fucks are on vacation",
      "And I got this one boy",
    ]);
    expect(parsed.sections[2].startTime).toBe(15);
  });

  test("absorbs single-line repeats into the surrounding verse", () => {
    const parsed = parseLyrics(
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
    expect(sectionNames(parsed)).toEqual(["Verse 1"]);
    expect(parsed.lineCount).toBe(6);
  });

  test("falls back to plain lyrics with explicit labels", () => {
    const parsed = parseLyrics(
      null,
      [
        "[Verse 1]",
        "Line one",
        "Line two",
        "",
        "[Chorus]",
        "Chorus line",
      ].join("\n"),
    );
    expect(parsed.timed).toBe(false);
    expect(parsed.lineCount).toBe(3);
    expect(sectionNames(parsed)).toEqual(["Verse 1", "Chorus"]);
    expect(allLines(parsed).every((line) => line.time === null)).toBe(true);
  });

  test("infers repeated plain blocks as chorus", () => {
    const parsed = parseLyrics(
      null,
      ["Line one", "Line two", "", "Line three", "", "Line one", "Line two"].join("\n"),
    );
    expect(sectionNames(parsed)).toEqual(["Chorus", "Verse 1", "Chorus"]);
  });

  test("falls back to plain lyrics when synced lyrics contain no timed lines", () => {
    const parsed = parseLyrics("[ar:Artist]", "Plain line one\nPlain line two");
    expect(parsed.timed).toBe(false);
    expect(parsed.lineCount).toBe(2);
    expect(sectionNames(parsed)).toEqual(["Verse 1"]);
  });

  test("handles CRLF and empty input", () => {
    const parsed = parseLyrics("[00:01.00] Hi\r\n[00:02.00] There", null);
    expect(parsed.lineCount).toBe(2);
    expect(parseLyrics(null, null)).toEqual({ timed: false, sections: [], lineCount: 0 });
    expect(parseLyrics("", "")).toEqual({ timed: false, sections: [], lineCount: 0 });
  });
});

describe("findActiveLyric", () => {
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

  test("returns null before the first lyric", () => {
    expect(findActiveLyric(parsed.sections, 1)).toBeNull();
  });

  test("tracks the active line across sections", () => {
    expect(findActiveLyric(parsed.sections, 11.5)).toEqual({ sectionIndex: 0, lineIndex: 0, text: "La la" });
    expect(findActiveLyric(parsed.sections, 13)).toEqual({ sectionIndex: 1, lineIndex: 0, text: "First verse line" });
    expect(findActiveLyric(parsed.sections, 16)).toEqual({ sectionIndex: 1, lineIndex: 1, text: "Second verse line" });
    expect(findActiveLyric(parsed.sections, 31)).toEqual({ sectionIndex: 1, lineIndex: 1, text: "Second verse line" });
    expect(findActiveLyric(parsed.sections, 33)).toEqual({ sectionIndex: 2, lineIndex: 0, text: "Chorus line" });
  });

  test("returns null for plain lyrics", () => {
    const plain = parseLyrics(null, "Line one\nLine two");
    expect(findActiveLyric(plain.sections, 10)).toBeNull();
  });

  test("shifts active lines by the beat offset", () => {
    expect(findActiveLyric(parsed.sections, 12.5, 1)).toEqual({ sectionIndex: 0, lineIndex: 0, text: "La la" });
    expect(findActiveLyric(parsed.sections, 13.1, 1)).toEqual({ sectionIndex: 1, lineIndex: 0, text: "First verse line" });
  });
});

describe("offsetLyricTime", () => {
  test("shifts lyric times and clamps at zero", () => {
    expect(offsetLyricTime(12, 1)).toBe(13);
    expect(offsetLyricTime(3.5, 0)).toBe(3.5);
    expect(offsetLyricTime(0.5, -1)).toBe(0);
  });
});
