import { describe, expect, test } from "bun:test";
import type { SongCandidate } from "./lyrics-types";
import { parseSongQuery, rankCandidates, searchSongs, type SongFetch } from "./song-identify";

function candidate(overrides: Partial<SongCandidate> = {}): SongCandidate {
  return {
    id: 1,
    trackName: "Espresso",
    artistName: "Sabrina Carpenter",
    albumName: "Espresso",
    duration: 200,
    instrumental: false,
    syncedLyrics: "[00:01.00] Line",
    plainLyrics: "Line",
    ...overrides,
  };
}

describe("parseSongQuery", () => {
  test("strips media extensions and noise terms", () => {
    expect(parseSongQuery("Sabrina Carpenter - Espresso (Official Video).mp4")).toBe("Sabrina Carpenter Espresso");
    expect(parseSongQuery("Chandelier_-_Sia_choreo.mp4")).toBe("Chandelier Sia");
  });

  test("removes track numbers and bracket noise", () => {
    expect(parseSongQuery("01. Flowers - Miley Cyrus [Dance Practice] (Mirrored).mov")).toBe("Flowers Miley Cyrus");
    expect(parseSongQuery("Song (Lyrics) [Official Audio].mp3")).toBe("Song");
  });

  test("keeps useful bracket content and handles uppercase extensions", () => {
    expect(parseSongQuery("Unknown Song (Taylor's Version).mp3")).toBe("Unknown Song Taylor's");
    expect(parseSongQuery("VID_12345.MP4")).toBe("VID 12345");
    expect(parseSongQuery("track.mp4")).toBe("track");
  });
});

describe("rankCandidates", () => {
  test("ranks the matching title and closest duration first", () => {
    const candidates = [
      candidate({ id: 1, trackName: "Different Song", artistName: "Other" }),
      candidate({ id: 2 }),
      candidate({ id: 3, syncedLyrics: null }),
      candidate({ id: 4, duration: 320 }),
    ];
    const ranked = rankCandidates(candidates, "Espresso Sabrina Carpenter", 202);
    expect(ranked.map((item) => item.id)).toEqual([2, 3, 4, 1]);
  });

  test("prefers a candidate with synced lyrics over plain lyrics", () => {
    const candidates = [
      candidate({ id: 2, syncedLyrics: null, plainLyrics: "Line" }),
      candidate({ id: 3 }),
    ];
    const ranked = rankCandidates(candidates, "Espresso Sabrina Carpenter", 200);
    expect(ranked[0].id).toBe(3);
  });

  test("prefers clean metadata over uploads with extra artist tokens", () => {
    const candidates = [
      candidate({ id: 5, trackName: "Sabrina Carpenter - Espresso", artistName: "LatinHype" }),
      candidate({ id: 6, trackName: "Espresso", artistName: "Sabrina Carpenter" }),
    ];
    const ranked = rankCandidates(candidates, "Espresso Sabrina Carpenter", 200);
    expect(ranked[0].id).toBe(6);
  });

  test("deduplicates candidates by id", () => {
    const ranked = rankCandidates([candidate({ id: 2 }), candidate({ id: 2 })], "Espresso", 200);
    expect(ranked).toHaveLength(1);
  });
});

describe("searchSongs", () => {
  test("requests the encoded query and filters malformed results", async () => {
    let requestedUrl = "";
    const payload = [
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
        albumName: "Espresso",
        duration: 175,
        instrumental: false,
        syncedLyrics: "[00:01.00] Line",
        plainLyrics: "Line",
      },
      { id: "bad", trackName: "Bad id", artistName: "Someone" },
      null,
    ];
    const fetchImpl: SongFetch = async (input) => {
      requestedUrl = input;
      return { ok: true, status: 200, json: async () => payload };
    };

    const results = await searchSongs("Espresso & Sabrina", { fetchImpl });
    expect(new URL(requestedUrl).searchParams.get("q")).toBe("Espresso & Sabrina");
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
        albumName: "Espresso",
        duration: 175,
        instrumental: false,
        syncedLyrics: "[00:01.00] Line",
        plainLyrics: "Line",
      },
    ]);
  });

  test("returns an empty list for blank queries without fetching", async () => {
    const fetchImpl: SongFetch = async () => {
      throw new Error("should not fetch");
    };
    expect(await searchSongs("   ", { fetchImpl })).toEqual([]);
  });

  test("throws when the service responds with an error status", async () => {
    const fetchImpl: SongFetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
    await expect(searchSongs("Espresso", { fetchImpl })).rejects.toThrow("503");
  });

  test("returns an empty list for a non-array payload", async () => {
    const fetchImpl: SongFetch = async () => ({ ok: true, status: 200, json: async () => ({ error: "nope" }) });
    expect(await searchSongs("Espresso", { fetchImpl })).toEqual([]);
  });
});
