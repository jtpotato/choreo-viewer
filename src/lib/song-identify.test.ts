import { describe, expect, test } from "bun:test";
import type { SongCandidate } from "./lyrics-types";
import { createRng, pick, randInt } from "./property-testing";
import { parseSongQuery, rankCandidates, searchSongs, type SongFetch } from "./song-identify";

const SEED = 0x50a6f1;
const CASES = 200;

const TITLES = ["Espresso", "Flowers", "Chandelier", "Levitating", "Golden"];
const ARTISTS = ["Sabrina Carpenter", "Miley Cyrus", "Sia", "Dua Lipa", "Artist"];
const NOISE_TOKENS = new Set([
  "official", "video", "audio", "lyrics", "lyric", "visualizer", "choreography",
  "choreo", "dance", "practice", "mirrored", "mirror", "performance", "live",
  "hd", "4k", "1080p", "720p", "2160p", "mv", "m/v", "remaster", "remastered",
  "clean", "explicit", "version", "edit", "full",
]);

function randomFilename(rng: () => number): { fileName: string; title: string; artist: string } {
  const title = pick(rng, TITLES);
  const artist = pick(rng, ARTISTS);
  const separator = pick(rng, [" - ", "_-_", "_", " - ", " – "]);
  const prefix = rng() < 0.3 ? `${randInt(rng, 1, 99)}${pick(rng, [". ", "-", "_"])}` : "";
  const noiseGroup = rng() < 0.6
    ? ` ${pick(rng, ["(Official Video)", "[Lyrics]", "(Dance Practice)", "(Mirrored)", "[Official Audio]"])}`
    : "";
  const extension = pick(rng, [".mp4", ".MOV", ".webm", ".mp3", ".MP4"]);
  return { fileName: `${prefix}${artist}${separator}${title}${noiseGroup}${extension}`, title, artist };
}

function randomCandidate(rng: () => number, id?: number): SongCandidate {
  const trackName = pick(rng, TITLES);
  const artistName = pick(rng, ARTISTS);
  return {
    id: id ?? randInt(rng, 1, 6),
    trackName: rng() < 0.2 ? `${artistName} - ${trackName}` : trackName,
    artistName: rng() < 0.2 ? `${artistName} - ${trackName}` : artistName,
    albumName: pick(rng, ["", "Album", "Single"]),
    duration: rng() < 0.1 ? 0 : randInt(rng, 90, 420),
    instrumental: rng() < 0.15,
    syncedLyrics: rng() < 0.4 ? "[00:01.00] Line" : null,
    plainLyrics: rng() < 0.4 ? "Line" : null,
  };
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

function overlap(queryTokens: string[], target: Set<string>): number {
  if (queryTokens.length === 0) return 0;
  let matched = 0;
  for (const token of queryTokens) {
    if (target.has(token)) matched += 1;
  }
  return matched / queryTokens.length;
}

function durationScore(candidateDuration: number, videoDuration: number): number {
  if (!candidateDuration || !videoDuration) return 0.5;
  return Math.max(0, 1 - Math.abs(candidateDuration - videoDuration) / 45);
}

function referenceScore(candidate: SongCandidate, query: string, videoDuration: number): number {
  const queryTokens = tokenize(query);
  const querySet = new Set(queryTokens);
  const combinedTokens = tokenize(`${candidate.trackName} ${candidate.artistName}`);
  const combined = new Set(combinedTokens);
  const lyricsBonus = candidate.syncedLyrics ? 0.15 : candidate.plainLyrics ? 0.05 : -0.15;
  const instrumentalPenalty = candidate.instrumental ? 0.1 : 0;
  return overlap(queryTokens, combined) * 0.4
    + overlap(combinedTokens, querySet) * 0.25
    + durationScore(candidate.duration, videoDuration) * 0.2
    + lyricsBonus
    - instrumentalPenalty;
}

function referenceRank(candidates: SongCandidate[], query: string, videoDuration: number): SongCandidate[] {
  const seen = new Set<number>();
  const unique: SongCandidate[] = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    unique.push(candidate);
  }
  return unique
    .map((candidate, index) => ({ candidate, index, score: referenceScore(candidate, query, videoDuration) }))
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map((entry) => entry.candidate);
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function randomPayloadEntry(rng: () => number): unknown {
  const roll = rng();
  if (roll < 0.15) return pick(rng, [null, "x", 42, [], {}]);
  if (roll < 0.3) return { id: pick(rng, ["bad", null, undefined]), trackName: "Song", artistName: "Artist" };
  if (roll < 0.4) return { id: randInt(rng, 1, 50), trackName: pick(rng, ["", "   ", null]), artistName: "Artist" };
  return {
    id: randInt(rng, 1, 50),
    trackName: pick(rng, ["Espresso", "Sabrina Carpenter - Espresso", "  Flowers  "]),
    artistName: pick(rng, ["Sabrina Carpenter", "Espresso", "Miley Cyrus - Flowers"]),
    albumName: pick(rng, [null, "", "Album"]),
    duration: pick(rng, [175, -5, 0, Number.NaN, "120", undefined]),
    instrumental: pick(rng, [true, false, "yes", undefined]),
    syncedLyrics: pick(rng, ["[00:01.00] Line", "", "   ", null, 5]),
    plainLyrics: pick(rng, ["Line", "", null, 7]),
  };
}

function isValidPayloadEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const record = entry as Record<string, unknown>;
  if (typeof record.id !== "number") return false;
  return textOrNull(record.trackName) !== null && textOrNull(record.artistName) !== null;
}

describe("song-identify property simulations", () => {
  test("parseSongQuery strips noise, track numbers and extensions on generated filenames", () => {
    const rng = createRng(SEED);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const { fileName, title, artist } = randomFilename(rng);
      const query = parseSongQuery(fileName);
      const tokens = query.toLowerCase().split(/\s+/);
      expect(parseSongQuery(fileName)).toBe(query);
      expect(query.length).toBeGreaterThan(0);
      expect(query).toBe(query.trim());
      expect(query).not.toMatch(/\.(mp4|mov|webm|mp3)$/i);
      expect(query).not.toMatch(/^\s*\d{1,3}\s*[-._)]\s*/);
      expect(tokens.some((token) => NOISE_TOKENS.has(token))).toBe(false);
      for (const token of tokenize(`${artist} ${title}`)) expect(tokens).toContain(token);
      expect(parseSongQuery(`${query}.mp4`)).toBe(query);
    }
    expect(parseSongQuery("Sabrina Carpenter - Espresso (Official Video).mp4")).toBe("Sabrina Carpenter Espresso");
    expect(parseSongQuery("Chandelier_-_Sia_choreo.mp4")).toBe("Chandelier Sia");
    expect(parseSongQuery("01. Flowers - Miley Cyrus [Dance Practice] (Mirrored).mov")).toBe("Flowers Miley Cyrus");
    expect(parseSongQuery("Song (Lyrics) [Official Audio].mp3")).toBe("Song");
    expect(parseSongQuery("Unknown Song (Taylor's Version).mp3")).toBe("Unknown Song Taylor's");
    expect(parseSongQuery("VID_12345.MP4")).toBe("VID 12345");
    expect(parseSongQuery("track.mp4")).toBe("track");
    expect(parseSongQuery("choreo.mp4")).toBe("choreo");
  });

  test("rankCandidates dedupes, orders by score and matches the reference ranking", () => {
    const rng = createRng(SEED + 1);
    const queries = ["Espresso", "Espresso Sabrina Carpenter", "Flowers Miley Cyrus", "Sia Chandelier", "  "];
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const candidates = Array.from({ length: randInt(rng, 0, 8) }, () => randomCandidate(rng));
      const query = pick(rng, queries);
      const videoDuration = randInt(rng, 0, 500);
      const ranked = rankCandidates(candidates, query, videoDuration);
      const uniqueIds = [...new Set(candidates.map((candidate) => candidate.id))].sort((left, right) => left - right);
      expect(ranked).toEqual(referenceRank(candidates, query, videoDuration));
      expect(ranked.map((candidate) => candidate.id).sort((left, right) => left - right)).toEqual(uniqueIds);
      expect(new Set(ranked.map((candidate) => candidate.id)).size).toBe(ranked.length);
      for (let index = 1; index < ranked.length; index += 1) {
        expect(referenceScore(ranked[index - 1]!, query, videoDuration))
          .toBeGreaterThanOrEqual(referenceScore(ranked[index]!, query, videoDuration));
      }
    }
    const base = { albumName: "Espresso", duration: 200, instrumental: false, syncedLyrics: "[00:01.00] Line", plainLyrics: "Line" };
    const ranked = rankCandidates(
      [
        { ...base, id: 1, trackName: "Different Song", artistName: "Other" },
        { ...base, id: 2, trackName: "Espresso", artistName: "Sabrina Carpenter" },
        { ...base, id: 3, trackName: "Espresso", artistName: "Sabrina Carpenter", syncedLyrics: null },
        { ...base, id: 4, trackName: "Espresso", artistName: "Sabrina Carpenter", duration: 320 },
      ],
      "Espresso Sabrina Carpenter",
      202,
    );
    expect(ranked.map((candidate) => candidate.id)).toEqual([2, 3, 4, 1]);
    const clean = rankCandidates(
      [
        { ...base, id: 5, trackName: "Sabrina Carpenter - Espresso", artistName: "LatinHype" },
        { ...base, id: 6, trackName: "Espresso", artistName: "Sabrina Carpenter" },
      ],
      "Espresso Sabrina Carpenter",
      200,
    );
    expect(clean.map((candidate) => candidate.id)).toEqual([6, 5]);
    const duplicate = { ...base, id: 2, trackName: "Espresso", artistName: "Sabrina Carpenter" };
    expect(rankCandidates([duplicate, duplicate], "Espresso", 200)).toHaveLength(1);
  });

  test("searchSongs encodes queries, filters malformed results and handles errors", async () => {
    const rng = createRng(SEED + 2);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const payload = Array.from({ length: randInt(rng, 0, 8) }, () => randomPayloadEntry(rng));
      const query = pick(rng, ["Espresso", "Espresso & Sabrina", "  Flowers Miley  ", "Sia Chandelier"]);
      let requestedUrl = "";
      const fetchImpl: SongFetch = async (input) => {
        requestedUrl = input;
        return { ok: true, status: 200, json: async () => payload };
      };
      const results = await searchSongs(query, { fetchImpl });
      expect(new URL(requestedUrl).searchParams.get("q")).toBe(query.trim());
      const validIds = payload.filter(isValidPayloadEntry).map((entry) => (entry as { id: number }).id);
      expect(results.map((candidate) => candidate.id)).toEqual(validIds);
      for (const candidate of results) {
        expect(typeof candidate.id).toBe("number");
        expect(candidate.trackName.length).toBeGreaterThan(0);
        expect(candidate.artistName.length).toBeGreaterThan(0);
        expect(candidate.trackName).toBe(candidate.trackName.trim());
        expect(candidate.artistName).toBe(candidate.artistName.trim());
        expect(typeof candidate.albumName).toBe("string");
        expect(Number.isFinite(candidate.duration)).toBe(true);
        expect(candidate.duration).toBeGreaterThanOrEqual(0);
        expect(typeof candidate.instrumental).toBe("boolean");
        expect(candidate.syncedLyrics === null || candidate.syncedLyrics.trim().length > 0).toBe(true);
        expect(candidate.plainLyrics === null || candidate.plainLyrics.trim().length > 0).toBe(true);
      }
    }
    let capturedSignal: AbortSignal | undefined;
    let capturedInit: { signal?: AbortSignal; headers?: Record<string, string> } | undefined;
    const controller = new AbortController();
    const fetchImpl: SongFetch = async (_input, init) => {
      capturedSignal = init?.signal;
      capturedInit = init;
      return {
        ok: true,
        status: 200,
        json: async () => [
          {
            id: 10,
            trackName: "Sabrina Carpenter - Espresso",
            artistName: "Sabrina Carpenter",
            albumName: "Espresso",
            duration: 175,
            instrumental: false,
            syncedLyrics: "[00:01.00] Line",
            plainLyrics: "Line",
          },
          { id: 11, trackName: "Missing artist", duration: 100 },
          {
            id: 12,
            trackName: "Espresso",
            artistName: "Sabrina Carpenter - Espresso",
            albumName: null,
            duration: -3,
            instrumental: true,
            syncedLyrics: "   ",
            plainLyrics: null,
          },
        ],
      };
    };
    const results = await searchSongs("  Espresso  ", { fetchImpl, signal: controller.signal });
    expect(capturedSignal).toBe(controller.signal);
    expect(capturedInit?.headers?.Accept).toBe("application/json");
    expect(results).toEqual([
      {
        id: 10,
        trackName: "Espresso",
        artistName: "Sabrina Carpenter",
        albumName: "Espresso",
        duration: 175,
        instrumental: false,
        syncedLyrics: "[00:01.00] Line",
        plainLyrics: "Line",
      },
      {
        id: 12,
        trackName: "Espresso",
        artistName: "Sabrina Carpenter",
        albumName: "",
        duration: 0,
        instrumental: true,
        syncedLyrics: null,
        plainLyrics: null,
      },
    ]);
    const noFetch: SongFetch = async () => {
      throw new Error("should not fetch");
    };
    expect(await searchSongs("   ", { fetchImpl: noFetch })).toEqual([]);
    const failing: SongFetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
    await expect(searchSongs("Espresso", { fetchImpl: failing })).rejects.toThrow("503");
    const nonArray: SongFetch = async () => ({ ok: true, status: 200, json: async () => ({ error: "nope" }) });
    expect(await searchSongs("Espresso", { fetchImpl: nonArray })).toEqual([]);
  });
});
