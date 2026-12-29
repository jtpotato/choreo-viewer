import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { parseLyrics } from "@/lib/lyrics";
import { clearSavedSong, loadSavedSong, saveSavedSong } from "@/lib/lyrics-store";
import type { SongCandidate } from "@/lib/lyrics-types";
import { parseSongQuery, rankCandidates, searchSongs } from "@/lib/song-identify";
import type { VideoIdentity } from "@/lib/types";

export type LyricsStatus = "idle" | "searching" | "ready" | "error";

interface ChoreoLyricsInput {
  identity: VideoIdentity | null;
  duration: number;
}

export function useChoreoLyrics(input: ChoreoLyricsInput) {
  const { identity, duration } = input;
  const [song, setSong] = useState<SongCandidate | null>(null);
  const [results, setResults] = useState<SongCandidate[]>([]);
  const [status, setStatus] = useState<LyricsStatus>("idle");
  const [message, setMessage] = useState("");
  const [query, setQuery] = useState("");
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    if (!identity) {
      setSong(null);
      setResults([]);
      setStatus("idle");
      setMessage("");
      setQuery("");
      return;
    }
    setSong(loadSavedSong(identity.key));
    setResults([]);
    setStatus("idle");
    setMessage("");
    setQuery(parseSongQuery(identity.name));
  }, [identity]);

  useEffect(() => () => {
    abortRef.current?.abort();
  }, []);

  const identify = useCallback(async () => {
    if (!identity) return;
    const term = query.trim();
    if (!term) {
      setStatus("error");
      setMessage("Enter a song title or artist to identify.");
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setStatus("searching");
    setMessage("Searching for the song…");
    try {
      const found = await searchSongs(term, { signal: controller.signal });
      if (controller.signal.aborted) return;
      const ranked = rankCandidates(found, term, duration).slice(0, 8);
      setResults(ranked);
      if (ranked.length === 0) {
        setStatus("error");
        setMessage("No matching song found. Try entering the artist and title.");
        return;
      }
      setSong(ranked[0]);
      saveSavedSong(identity.key, ranked[0]);
      setStatus("ready");
      setMessage("");
    } catch {
      if (controller.signal.aborted) return;
      setStatus("error");
      setMessage("Couldn't reach the lyrics service. Check your connection and try again.");
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  }, [duration, identity, query]);

  const selectCandidate = useCallback((candidate: SongCandidate) => {
    if (!identity) return;
    setSong(candidate);
    saveSavedSong(identity.key, candidate);
    setStatus("ready");
    setMessage("");
  }, [identity]);

  const clearSong = useCallback(() => {
    if (identity) clearSavedSong(identity.key);
    setSong(null);
    setResults([]);
    setStatus("idle");
    setMessage("");
  }, [identity]);

  const lyrics = useMemo(
    () => (song ? parseLyrics(song.syncedLyrics, song.plainLyrics) : null),
    [song],
  );

  return { song, lyrics, query, setQuery, results, status, message, identify, selectCandidate, clearSong };
}
