import type { SongCandidate } from "./lyrics-types";

const LRCLIB_SEARCH_URL = "https://lrclib.net/api/search";
const MEDIA_EXTENSION_PATTERN = /\.(?:mp4|m4v|mov|webm|mkv|avi|mp3|m4a|wav|aac|flac|ogg)$/i;
const TRACK_NUMBER_PATTERN = /^\s*\d{1,3}\s*[-._)]\s*/;
const BRACKET_GROUP_PATTERN = /[([{][^)\]}]*[)\]}]+/g;
const NOISE_PATTERN = /\b(?:official|video|audio|lyrics?|visuali[sz]er|choreography|choreo|dance|practice|mirrored|mirror|performance|live|hd|4k|1080p|720p|2160p|mv|m\/v|remaster(?:ed)?|clean|explicit|version|edit|full)\b/gi;

export interface SongFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type SongFetch = (
  url: string,
  init?: { signal?: AbortSignal; headers?: Record<string, string> },
) => Promise<SongFetchResponse>;

export interface SongSearchOptions {
  signal?: AbortSignal;
  fetchImpl?: SongFetch;
}

function cleanBracketGroup(group: string): string {
  const inner = group.replace(/[()[\]{}]/g, " ").replace(/\s+/g, " ").trim();
  const withoutNoise = inner.replace(NOISE_PATTERN, " ").replace(/\s+/g, " ").trim();
  return withoutNoise.length === 0 ? " " : ` ${inner} `;
}

function normalizeQueryText(text: string): string {
  return text
    .replace(/[_+.]+/g, " ")
    .replace(/\s+[-–—|]+\s+/g, " ")
    .replace(/[()[\]{}]/g, " ")
    .replace(NOISE_PATTERN, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s\-–—|:]+|[\s\-–—|:]+$/g, "")
    .trim();
}

export function parseSongQuery(fileName: string): string {
  const base = fileName.replace(MEDIA_EXTENSION_PATTERN, "").replace(TRACK_NUMBER_PATTERN, "");
  const withoutNoiseGroups = base.replace(BRACKET_GROUP_PATTERN, cleanBracketGroup);
  const cleaned = normalizeQueryText(withoutNoiseGroups);
  if (cleaned) return cleaned;
  return base.replace(/[_+.]+/g, " ").replace(/\s+/g, " ").trim() || fileName;
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function cleanNames(trackName: string, artistName: string): { trackName: string; artistName: string } {
  const baseArtist = artistName.replace(/\s*[-–—|:]\s*$/, "").trim() || artistName;
  const strippedTrack = trackName.replace(new RegExp(`^${escapeRegExp(baseArtist)}\\s*[-–—]\\s*`, "i"), "").trim() || trackName;
  const strippedArtist = baseArtist.replace(new RegExp(`\\s*[-–—]\\s*${escapeRegExp(strippedTrack)}$`, "i"), "").trim() || baseArtist;
  return { trackName: strippedTrack, artistName: strippedArtist };
}

function toCandidate(value: unknown): SongCandidate | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "number") return null;
  const rawTrackName = textOrNull(record.trackName);
  const rawArtistName = textOrNull(record.artistName);
  if (!rawTrackName || !rawArtistName) return null;
  const names = cleanNames(rawTrackName, rawArtistName);
  const duration = typeof record.duration === "number" && Number.isFinite(record.duration)
    ? Math.max(0, record.duration)
    : 0;
  return {
    id: record.id,
    trackName: names.trackName,
    artistName: names.artistName,
    albumName: textOrNull(record.albumName) ?? "",
    duration,
    instrumental: record.instrumental === true,
    syncedLyrics: textOrNull(record.syncedLyrics),
    plainLyrics: textOrNull(record.plainLyrics),
  };
}

export async function searchSongs(query: string, options: SongSearchOptions = {}): Promise<SongCandidate[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const fetcher = options.fetchImpl ?? fetch;
  const response = await fetcher(`${LRCLIB_SEARCH_URL}?q=${encodeURIComponent(trimmed)}`, {
    signal: options.signal,
    headers: { Accept: "application/json" },
  });
  if (!response.ok) throw new Error(`Lyrics search failed (${response.status})`);
  const payload: unknown = await response.json();
  if (!Array.isArray(payload)) return [];
  const candidates: SongCandidate[] = [];
  for (const item of payload) {
    const candidate = toCandidate(item);
    if (candidate) candidates.push(candidate);
  }
  return candidates;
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

function scoreCandidate(candidate: SongCandidate, queryTokens: string[], videoDuration: number): number {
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

export function rankCandidates(
  candidates: SongCandidate[],
  query: string,
  videoDuration: number,
): SongCandidate[] {
  const queryTokens = tokenize(query);
  const seen = new Set<number>();
  const scored: { candidate: SongCandidate; score: number }[] = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    scored.push({ candidate, score: scoreCandidate(candidate, queryTokens, videoDuration) });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map((entry) => entry.candidate);
}
