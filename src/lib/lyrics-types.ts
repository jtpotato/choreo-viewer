export interface SongCandidate {
  id: number;
  trackName: string;
  artistName: string;
  albumName: string;
  duration: number;
  instrumental: boolean;
  syncedLyrics: string | null;
  plainLyrics: string | null;
}

export interface LyricLine {
  time: number | null;
  text: string;
}

export interface LyricSection {
  name: string;
  startTime: number | null;
  lines: LyricLine[];
}

export interface ParsedLyrics {
  timed: boolean;
  sections: LyricSection[];
  lineCount: number;
}

export interface ActiveLyric {
  sectionIndex: number;
  lineIndex: number;
  text: string;
}
