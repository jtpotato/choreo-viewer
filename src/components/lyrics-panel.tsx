import { useEffect, useMemo, useRef, type RefObject } from "react";
import { formatTime } from "@/lib/format-time";
import { findActiveLyric, offsetLyricTime } from "@/lib/lyrics";
import type { ActiveLyric, LyricSection, ParsedLyrics, SongCandidate } from "@/lib/lyrics-types";
import { PaneBody, PaneHeader } from "./pane";
import type { LyricsStatus } from "./use-choreo-lyrics";

interface LyricsPanelProps {
  song: SongCandidate | null;
  lyrics: ParsedLyrics | null;
  query: string;
  results: SongCandidate[];
  status: LyricsStatus;
  message: string;
  currentTime: number;
  offset: number;
  hasVideo: boolean;
  expanded: boolean;
  onToggle: () => void;
  onQueryChange: (value: string) => void;
  onIdentify: () => void;
  onSelect: (candidate: SongCandidate) => void;
  onClear: () => void;
  onSeek: (time: number) => void;
}

interface IdentifyFormProps {
  query: string;
  searching: boolean;
  disabled: boolean;
  onQueryChange: (value: string) => void;
  onIdentify: () => void;
}

function IdentifyForm(props: IdentifyFormProps) {
  const { query, searching, disabled, onQueryChange, onIdentify } = props;
  return <form className="lyrics-identify" onSubmit={(event) => {
    event.preventDefault();
    onIdentify();
  }}>
    <input
      aria-label="Song title and artist"
      type="search"
      value={query}
      placeholder="Song — Artist"
      disabled={disabled}
      onChange={(event) => onQueryChange(event.target.value)}
    />
    <button type="submit" className="lyrics-identify-button" disabled={disabled || searching || query.trim().length === 0}>
      {searching ? "Searching…" : "Identify"}
    </button>
  </form>;
}

interface MatchedSongProps {
  song: SongCandidate;
  results: SongCandidate[];
  onSelect: (candidate: SongCandidate) => void;
  onClear: () => void;
}

function MatchedSong(props: MatchedSongProps) {
  const { song, results, onSelect, onClear } = props;
  const lyricsLabel = song.syncedLyrics ? "Timed lyrics" : song.plainLyrics ? "Plain lyrics" : "No lyrics";
  return <div className="lyrics-song">
    <div className="lyrics-song-main">
      <strong>{song.trackName}</strong>
      <span>{song.artistName}</span>
    </div>
    <button className="lyrics-clear" aria-label="Clear identified song" onClick={onClear}>×</button>
    <div className="lyrics-song-meta">
      <span>{song.duration > 0 ? formatTime(song.duration) : "—"}</span>
      <span>{lyricsLabel}</span>
    </div>
    {results.length > 1 && <label className="lyrics-alternatives">
      <span>Match</span>
      <select
        aria-label="Choose a different song match"
        value={String(song.id)}
        onChange={(event) => {
          const next = results.find((item) => item.id === Number(event.target.value));
          if (next) onSelect(next);
        }}
      >
        {results.map((item) => <option key={item.id} value={String(item.id)}>{item.trackName} — {item.artistName}{item.duration > 0 ? ` · ${formatTime(item.duration)}` : ""}</option>)}
      </select>
    </label>}
  </div>;
}

interface SectionChipsProps {
  sections: LyricSection[];
  activeSectionIndex: number;
  offset: number;
  onSeek: (time: number) => void;
}

function SectionChips(props: SectionChipsProps) {
  const { sections, activeSectionIndex, offset, onSeek } = props;
  return <div className="lyrics-sections" role="group" aria-label="Song sections">
    {sections.map((section, index) => {
      const active = index === activeSectionIndex;
      const startTime = section.startTime;
      return <button
        key={`${section.name}-${index}`}
        className={active ? "active" : ""}
        aria-pressed={active}
        disabled={startTime === null}
        onClick={() => {
          if (startTime !== null) onSeek(offsetLyricTime(startTime, offset));
        }}
      >{section.name}</button>;
    })}
  </div>;
}

interface LyricsListProps {
  lyrics: ParsedLyrics;
  active: ActiveLyric | null;
  offset: number;
  listRef: RefObject<HTMLDivElement | null>;
  activeRef: RefObject<HTMLButtonElement | null>;
  onSeek: (time: number) => void;
}

function LyricsList(props: LyricsListProps) {
  const { lyrics, active, offset, listRef, activeRef, onSeek } = props;
  return <div className="lyrics-list" ref={listRef}>
    {lyrics.sections.map((section, sectionIndex) => <div className="lyrics-section" key={`${section.name}-${sectionIndex}`}>
      <h3 className="lyrics-section-heading">{section.name}</h3>
      {section.lines.map((line, lineIndex) => {
        const isActive = active?.sectionIndex === sectionIndex && active?.lineIndex === lineIndex;
        if (line.time === null) {
          return <p className="lyric-line plain" key={lineIndex}>{line.text}</p>;
        }
        const shiftedTime = offsetLyricTime(line.time, offset);
        return <button
          key={lineIndex}
          ref={isActive ? activeRef : undefined}
          className={`lyric-line ${isActive ? "active" : ""}`}
          aria-current={isActive ? "true" : undefined}
          onClick={() => onSeek(shiftedTime)}
        >
          <span className="lyric-time">{formatTime(shiftedTime)}</span>
          <span className="lyric-text">{line.text}</span>
        </button>;
      })}
    </div>)}
  </div>;
}

interface LyricsBodyProps {
  lyrics: ParsedLyrics;
  active: ActiveLyric | null;
  offset: number;
  listRef: RefObject<HTMLDivElement | null>;
  activeRef: RefObject<HTMLButtonElement | null>;
  onSeek: (time: number) => void;
}

function LyricsBody(props: LyricsBodyProps) {
  const { lyrics, active, offset, listRef, activeRef, onSeek } = props;
  if (lyrics.lineCount === 0) return null;
  return <LyricsList lyrics={lyrics} active={active} offset={offset} listRef={listRef} activeRef={activeRef} onSeek={onSeek} />;
}

function LyricsStatusLine({ status, message }: { status: LyricsStatus; message: string }) {
  if (status === "searching") return <p className="lyrics-status" role="status">{message}</p>;
  if (status === "error" && message) return <p className="lyrics-status error" role="alert">{message}</p>;
  return null;
}

interface LyricsHintProps {
  song: SongCandidate | null;
  lyrics: ParsedLyrics | null;
  status: LyricsStatus;
  hasVideo: boolean;
}

function LyricsHint(props: LyricsHintProps) {
  const { song, lyrics, status, hasVideo } = props;
  if (song && lyrics && lyrics.lineCount === 0) {
    return <p className="lyrics-empty">No lyrics are available for this track.</p>;
  }
  if (song || status !== "idle") return null;
  return <p className="lyrics-empty">
    {hasVideo
      ? "Check the song name and press Identify to load timed lyrics and section names."
      : "Open a video to identify its song and pull timed lyrics."}
  </p>;
}

function activeLyricFor(lyrics: ParsedLyrics | null, currentTime: number, offset: number): ActiveLyric | null {
  if (!lyrics || !lyrics.timed) return null;
  return findActiveLyric(lyrics.sections, currentTime, offset);
}

function sectionLabel(lyrics: ParsedLyrics | null, active: ActiveLyric | null, currentTime: number): string {
  if (!lyrics || !lyrics.timed) return "";
  if (active) return lyrics.sections[active.sectionIndex]?.name ?? "";
  const firstStart = lyrics.sections[0]?.startTime;
  if (firstStart === null || firstStart === undefined) return "";
  return currentTime < firstStart ? "Intro" : "";
}

export function LyricsPanel(props: LyricsPanelProps) {
  const { song, lyrics, query, results, status, message, currentTime, offset, hasVideo, expanded, onToggle, onQueryChange, onIdentify, onSelect, onClear, onSeek } = props;
  const active = useMemo(() => activeLyricFor(lyrics, currentTime, offset), [currentTime, lyrics, offset]);
  const listRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef<HTMLButtonElement>(null);
  const activeKey = active ? `${active.sectionIndex}:${active.lineIndex}` : "";
  const currentSection = sectionLabel(lyrics, active, currentTime - offset);
  const summary = currentSection ? currentSection.toUpperCase() : song?.trackName;

  useEffect(() => {
    if (!expanded) return;
    const container = listRef.current;
    if (!container) return;
    const centerActive = (behavior: ScrollBehavior) => {
      const element = activeRef.current;
      if (!element) return;
      const top = element.offsetTop - container.clientHeight / 2 + element.clientHeight / 2;
      container.scrollTo({ top: Math.max(0, top), behavior });
    };
    if (container.clientHeight > 0) centerActive("smooth");
    if (typeof ResizeObserver === "undefined") return;
    let lastHeight = container.clientHeight;
    const observer = new ResizeObserver(() => {
      const height = container.clientHeight;
      if (height === lastHeight) return;
      lastHeight = height;
      if (height > 0) centerActive("auto");
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [activeKey, expanded]);

  useEffect(() => {
    listRef.current?.scrollTo({ top: 0 });
  }, [song?.id]);

  return <section className="panel lyrics-panel" aria-label="Song lyrics">
    <PaneHeader
      pane="lyrics"
      label="Lyrics"
      summary={summary}
      expanded={expanded}
      onToggle={onToggle}
    />
    <PaneBody pane="lyrics" expanded={expanded}>
      <IdentifyForm
        query={query}
        searching={status === "searching"}
        disabled={!hasVideo}
        onQueryChange={onQueryChange}
        onIdentify={onIdentify}
      />
      <LyricsStatusLine status={status} message={message} />
      {song && <div className="lyrics-song-bar">
        <MatchedSong song={song} results={results} onSelect={onSelect} onClear={onClear} />
        {lyrics && lyrics.lineCount > 0 && <SectionChips
          sections={lyrics.sections}
          activeSectionIndex={active ? active.sectionIndex : -1}
          offset={offset}
          onSeek={onSeek}
        />}
      </div>}
      {song && lyrics && lyrics.lineCount > 0 && !lyrics.timed && <p className="lyrics-status">Timed lyrics aren't available — showing plain lyrics.</p>}
      {song && lyrics && <LyricsBody lyrics={lyrics} active={active} offset={offset} listRef={listRef} activeRef={activeRef} onSeek={onSeek} />}
      <LyricsHint song={song} lyrics={lyrics} status={status} hasVideo={hasVideo} />
    </PaneBody>
  </section>;
}
