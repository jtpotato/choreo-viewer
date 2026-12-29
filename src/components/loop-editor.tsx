import { useMemo, useRef, useState } from "react";
import { formatTime } from "@/lib/format-time";
import { compareSavedLoops, formatBeatPosition, snapToBar } from "@/lib/tempo-map";
import type { PaneId, PaneState } from "@/lib/pane-store";
import type { PracticeConfig, SavedLoop } from "@/lib/types";
import { MAX_TICK_COUNT } from "./choreo-constants";
import { formatBarLabel, formatBarLength, formatMeasureBeat } from "./choreo-format";
import { PaneBody, PaneHeader } from "./pane";

interface LoopControlsProps {
  config: PracticeConfig;
  loopStart: number | null;
  loopEnd: number | null;
  bars: number;
  barDuration: number;
  enabled: boolean;
  onBars: (bars: number) => void;
  onMarkStart: () => void;
  onMarkEnd: () => void;
  onClear: () => void;
}

function LoopControls(props: LoopControlsProps) {
  const { config, loopStart, loopEnd, bars, barDuration, enabled, onBars, onMarkStart, onMarkEnd, onClear } = props;
  const active = loopStart !== null && loopEnd !== null;
  return <div className="loop-controls">
    <div className="bar-select-row">
      <span>BARS</span>
      <div className="bar-stepper"><button disabled={!enabled || bars <= 1} onClick={() => onBars(Math.max(1, bars - 1))}>−</button><strong>{bars} <small>{bars === 1 ? "bar" : "bars"}</small></strong><button disabled={!enabled} onClick={() => onBars(Math.min(16, bars + 1))}>+</button></div>
    </div>
    <div className="loop-actions"><button className={`mark-button ${active ? "marked" : ""}`} disabled={!enabled} onClick={onMarkStart}><span className="mark-letter">A</span><strong>{active && loopStart !== null ? formatBarLabel(loopStart, config) : "Set start"}</strong></button><button className={`mark-button ${active ? "marked" : ""}`} disabled={!enabled} onClick={onMarkEnd}><span className="mark-letter mark-b">B</span><strong>{active && loopEnd !== null ? formatBarLabel(loopEnd, config) : "Set end"}</strong></button></div>
    <div className="loop-footer">{loopStart !== null && loopEnd !== null ? <><span><span className="loop-status-dot" />{formatBarLength(loopStart, loopEnd, config, barDuration)}</span><button onClick={onClear}>Clear</button></> : <span />}</div>
  </div>;
}

interface SavedSectionsProps {
  savedLoops: SavedLoop[];
  config: PracticeConfig;
  bpm: number | null;
  active: boolean;
  expanded: boolean;
  onToggle: () => void;
  onSaveSection: () => void;
  onLoadSection: (section: SavedLoop) => void;
  onDeleteSection: (id: string) => void;
}

function SavedSections(props: SavedSectionsProps) {
  const { savedLoops, config, bpm, active, expanded, onToggle, onSaveSection, onLoadSection, onDeleteSection } = props;
  const [confirmSectionId, setConfirmSectionId] = useState<string | null>(null);
  const sortedLoops = useMemo(() => [...savedLoops].sort(compareSavedLoops), [savedLoops]);
  return <section className="panel saved-sections" aria-label="Saved sections">
    <PaneHeader
      pane="sections"
      label="Sections"
      summary={String(sortedLoops.length)}
      expanded={expanded}
      controlsId="pane-sections-body"
      onToggle={onToggle}
      action={<button className="pane-action" disabled={!active || !bpm} onClick={onSaveSection}>Save current loop</button>}
    />
    <PaneBody pane="sections" id="pane-sections-body" expanded={expanded}>
      {sortedLoops.length > 0 ? <ol>
        {sortedLoops.map((section, index) => <li key={section.id}>
          <button className="saved-section-load" disabled={!bpm} onClick={() => onLoadSection(section)} aria-label={`Load Section ${index + 1}`}>
            <strong>Section {index + 1}</strong>
            <span>{formatBeatPosition(section.startBeat, config.meter)} – {formatBeatPosition(section.endBeat, config.meter)}</span>
          </button>
          <button
            className={`saved-section-delete ${confirmSectionId === section.id ? "confirming" : ""}`}
            aria-label={confirmSectionId === section.id ? `Confirm deleting Section ${index + 1}` : `Delete Section ${index + 1}`}
            onBlur={() => setConfirmSectionId((current) => (current === section.id ? null : current))}
            onClick={() => {
              if (confirmSectionId === section.id) {
                setConfirmSectionId(null);
                onDeleteSection(section.id);
              } else {
                setConfirmSectionId(section.id);
              }
            }}
          >{confirmSectionId === section.id ? "Delete?" : "×"}</button>
        </li>)}
      </ol> : <p>No saved sections</p>}
    </PaneBody>
  </section>;
}

interface LoopEditorProps {
  config: PracticeConfig;
  currentTime: number;
  duration: number;
  bpm: number | null;
  bars: number;
  barDuration: number;
  enabled: boolean;
  panes: PaneState;
  onTogglePane: (pane: PaneId) => void;
  onBars: (bars: number) => void;
  onMarkStart: () => void;
  onMarkEnd: () => void;
  onClear: () => void;
  onSeek: (time: number) => void;
  onScrub: (time: number) => void;
  onSaveSection: () => void;
  onLoadSection: (section: SavedLoop) => void;
  onDeleteSection: (id: string) => void;
}

export function LoopEditor(props: LoopEditorProps) {
  const { config, currentTime, duration, bpm, bars, barDuration, enabled, panes, onTogglePane, onBars, onMarkStart, onMarkEnd, onClear, onSeek, onScrub, onSaveSection, onLoadSection, onDeleteSection } = props;
  const loopStart = config.loopStart;
  const loopEnd = config.loopEnd;
  const active = loopStart !== null && loopEnd !== null;
  const loopSummary = `${bars} ${bars === 1 ? "bar" : "bars"}${active ? " · A–B" : ""}`;
  const ticks = useMemo(() => {
    const barTimes = config.barTimes;
    const stride = Math.max(1, Math.ceil(barTimes.length / MAX_TICK_COUNT));
    return barTimes.filter((_, index) => index % stride === 0);
  }, [config.barTimes]);
  const seekValue = Math.min(Math.max(currentTime, 0), duration || 1);
  const progress = duration > 0 ? (seekValue / duration) * 100 : 0;
  const scrubbingRef = useRef<number | null>(null);
  const commitScrub = () => {
    if (scrubbingRef.current === null) return;
    const value = scrubbingRef.current;
    scrubbingRef.current = null;
    onSeek(snapToBar(value, config.bpm, config.beatOffset, { barTimes: config.barTimes, meter: config.meter }));
  };
  return <>
    <section className="panel loop-editor" aria-label="Loop">
      <PaneHeader
        pane="loop"
        label="Loop"
        summary={loopSummary}
        expanded={panes.loop}
        controlsId="pane-loop-body"
        onToggle={() => onTogglePane("loop")}
      />
      <PaneBody pane="loop" id="pane-loop-body" expanded={panes.loop}>
        <div className={`loop-track ${active ? "loop-active" : ""}`}>
          <div className="timeline-rail">
            <div className="track-line" />
            <div className="track-ticks">{ticks.map((time, index) => <i key={index} style={{ left: `${duration ? (time / duration) * 100 : 0}%` }} />)}</div>
            {loopStart !== null && loopEnd !== null && duration > 0 && <div className="loop-region" style={{ left: `${(loopStart / duration) * 100}%`, width: `${((loopEnd - loopStart) / duration) * 100}%` }}><span>A</span><span>B</span></div>}
            <span className="timeline-playhead" style={{ left: `${progress}%` }} />
          </div>
          <input
            className="timeline-seek"
            aria-label="Seek and snap to nearest bar"
            aria-valuetext={`${formatTime(currentTime)} · ${formatMeasureBeat(currentTime, config, bpm)}`}
            type="range"
            min="0"
            max={duration || 1}
            step="0.02"
            value={seekValue}
            onChange={(event) => {
              const value = Number(event.target.value);
              scrubbingRef.current = value;
              onScrub(value);
            }}
            onPointerUp={commitScrub}
            onTouchEnd={commitScrub}
            onKeyUp={commitScrub}
            onBlur={commitScrub}
            disabled={!enabled || duration === 0}
          />
        </div>
        <div className="timeline-timecodes"><span className="timeline-current"><time>{formatTime(currentTime)}</time><span>{formatMeasureBeat(currentTime, config, bpm)}</span></span><span>{formatTime(duration)}</span></div>
        <LoopControls
          config={config}
          loopStart={loopStart}
          loopEnd={loopEnd}
          bars={bars}
          barDuration={barDuration}
          enabled={enabled}
          onBars={onBars}
          onMarkStart={onMarkStart}
          onMarkEnd={onMarkEnd}
          onClear={onClear}
        />
      </PaneBody>
    </section>
    <SavedSections
      savedLoops={config.savedLoops}
      config={config}
      bpm={bpm}
      active={active}
      expanded={panes.sections}
      onToggle={() => onTogglePane("sections")}
      onSaveSection={onSaveSection}
      onLoadSection={onLoadSection}
      onDeleteSection={onDeleteSection}
    />
  </>;
}
