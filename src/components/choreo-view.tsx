import type { CSSProperties } from "react";
import { formatTime } from "@/lib/format-time";
import type { PaneId, PaneState } from "@/lib/pane-store";
import { formatBpm, formatPreciseTime } from "./choreo-format";
import { LibraryIcon, MirrorIcon, PulseIcon, SelfieIcon, UploadIcon } from "./choreo-icons";
import { LibraryMenu } from "./library-menu";
import { LoopEditor } from "./loop-editor";
import { LyricsPanel } from "./lyrics-panel";
import { PaneBody, PaneHeader } from "./pane";
import { TempoChanges } from "./tempo-changes";
import { TransportControls } from "./transport-controls";
import type { ChoreoController } from "./use-choreo-controller";
import { usePaneState } from "./use-pane-state";
import { WelcomeCard } from "./welcome-card";

interface ChoreoViewProps {
  controller: ChoreoController;
}

interface PaneControlProps {
  panes: PaneState;
  onTogglePane: (pane: PaneId) => void;
}

interface ColumnProps extends PaneControlProps {
  controller: ChoreoController;
}

function TopBar({ controller }: ChoreoViewProps) {
  const { menu, selfie, practice, videoUrl, identity, importer, library, openSavedVideo, persistence, pickerRef } = controller;
  return <header className="topbar">
    <a className="wordmark" href="#top">CHOREO</a>
    <div className="topbar-title">{identity?.name ?? ""}</div>
    <div className="header-actions">
      <button className={`text-button selfie-button ${selfie.selfieEnabled ? "active" : ""}`} aria-label={selfie.selfieEnabled ? "Close selfie camera" : "Open selfie camera"} aria-pressed={selfie.selfieEnabled} onClick={() => void selfie.toggleSelfie()}><SelfieIcon /><span>Selfie</span></button>
      {videoUrl && <button className={`text-button mirror-button ${practice.config.mirrored ? "active" : ""}`} aria-label="Mirror choreography video" title="Mirror" aria-pressed={practice.config.mirrored} onClick={() => practice.updateConfig({ mirrored: !practice.config.mirrored })}><MirrorIcon /><span>Mirror</span></button>}
      <button ref={menu.libraryTriggerRef} className="text-button library-trigger" aria-label="Songs" aria-expanded={menu.libraryOpen} aria-haspopup="true" onClick={() => menu.setLibraryOpen((open) => !open)}><LibraryIcon /><span>Songs</span> <span className="menu-chevron">▾</span></button>
      <button className="text-button open-video-button" aria-label="Open video" onClick={() => void importer.openPicker()}><UploadIcon /><span>Open video</span></button>
      {menu.libraryOpen && <LibraryMenu
        menuRef={menu.libraryMenuRef}
        savedVideos={library.savedVideos}
        offlineIds={library.offlineIds}
        savingIds={library.savingIds}
        saveProgress={library.saveProgress}
        offlineSupported={library.offlineSupported}
        storageSummary={library.storageSummary}
        onAddVideos={() => void importer.openPicker()}
        onOpen={(entry) => void openSavedVideo(entry)}
        onForget={(id) => void persistence.forgetVideo(id)}
      />}
    </div>
    <input ref={pickerRef} className="visually-hidden" type="file" accept="video/*" multiple onChange={importer.handleFileSelection} />
  </header>;
}

function PracticeColumn({ controller, panes, onTogglePane }: ColumnProps) {
  const { offline, selfie, videoUrl, identity, playback, practice, derived, library, importer, menu, loop, sections, error, transport } = controller;
  return <section className="practice-column" aria-label="Video practice player">
    {offline.offlineNotice && <div className="offline-notice" role="status">
      <span>{offline.offlineNotice}</span>
      <button aria-label="Dismiss offline notice" onClick={offline.dismissOfflineNotice}>×</button>
    </div>}
    <div className={`video-stage ${selfie.selfieEnabled ? "with-selfie" : ""}`}>
      <div
        className={`video-frame ${videoUrl ? "has-video" : ""} ${playback.videoAspect ? "has-aspect" : ""}`}
        style={playback.videoAspect ? ({ "--video-aspect": String(playback.videoAspect) } as CSSProperties) : undefined}
      >
        {videoUrl ? (
          <video
            ref={playback.videoRef}
            className={practice.config.mirrored ? "is-mirrored" : ""}
            src={videoUrl}
            aria-label={identity?.name ? `Choreography video: ${identity.name}` : "Choreography video"}
            playsInline
            preload="metadata"
            onClick={() => void transport.togglePlayback()}
            onPlay={() => playback.setIsPlaying(true)}
            onPause={() => playback.setIsPlaying(false)}
            onEnded={() => playback.setIsPlaying(false)}
          />
        ) : <WelcomeCard onChoose={() => void importer.openPicker()} hasSongs={library.savedVideos.length > 0} onSongs={() => menu.setLibraryOpen(true)} />}
      </div>
      {selfie.selfieEnabled && <div className="selfie-frame">
        <video ref={selfie.selfieVideoRef} className="selfie-video" autoPlay muted playsInline aria-label="Selfie camera preview" />
        <span className="selfie-caption">SELFIE</span>
      </div>}
    </div>

    {videoUrl && <TransportControls
      speed={transport.speed}
      isPlaying={playback.isPlaying}
      bpm={practice.config.bpm}
      meter={practice.config.meter}
      onSkip={loop.seekByCounts}
      onToggle={transport.togglePlayback}
      onSpeed={transport.setPlaybackSpeed}
      onFullscreen={transport.toggleFullscreen}
      onPip={transport.togglePip}
      showPip={transport.pipSupported}
    />}

    {error && <p className="inline-error" role="alert">{error}</p>}

    {videoUrl && <LoopEditor
      config={practice.config}
      currentTime={playback.currentTime}
      duration={playback.duration}
      bpm={practice.config.bpm}
      bars={practice.bars}
      barDuration={derived.barDuration}
      enabled
      panes={panes}
      onTogglePane={onTogglePane}
      onBars={loop.changeBarCount}
      onMarkStart={loop.markLoopStart}
      onMarkEnd={loop.markLoopEnd}
      onClear={loop.clearLoop}
      onSeek={playback.seekTo}
      onScrub={playback.seekTo}
      onSaveSection={sections.saveSection}
      onLoadSection={sections.loadSection}
      onDeleteSection={sections.deleteSection}
    />}
  </section>;
}

function ToolsColumn({ controller, panes, onTogglePane }: ColumnProps) {
  const { practice, derived, playback, analysis, tempo, videoUrl, saveManualBpm, lyrics } = controller;
  const tempoSummary = derived.currentBpm ? `${formatBpm(derived.currentBpm)} BPM` : "—";
  return <aside className="tools-column" aria-label="Practice tools" data-tempo-expanded={panes.tempo} data-lyrics-expanded={panes.lyrics}>
    <section className="panel beat-panel" aria-label="Tempo">
      <PaneHeader
        pane="tempo"
        label="Tempo"
        summary={tempoSummary}
        expanded={panes.tempo}
        controlsId="pane-tempo-body"
        onToggle={() => onTogglePane("tempo")}
      />
      <PaneBody pane="tempo" id="pane-tempo-body" expanded={panes.tempo}>
        <div className="tempo-display">
          <label className="tempo-input-wrap"><span>BPM</span><input aria-label="Tempo in beats per minute" type="number" inputMode="numeric" enterKeyHint="done" min="30" max="300" value={practice.bpmInput} placeholder="—" onChange={(event) => practice.setBpmInput(event.target.value)} onBlur={saveManualBpm} onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }} /></label>
          <button className={`analyze-button ${analysis.analyzing ? "is-listening" : ""}`} onClick={() => {
            if (analysis.analyzing) {
              analysis.cancelAnalysis();
              analysis.setAnalysisMessage("");
              return;
            }
            void analysis.startBeatAnalysis();
          }} disabled={!videoUrl || playback.duration === 0}>
            <PulseIcon /> {analysis.analyzing ? "Stop" : "Detect"}
          </button>
        </div>
        <div className="tempo-now-row">
          <span>NOW · {formatTime(playback.currentTime)}</span>
          <strong>{derived.currentBpm ? `${formatBpm(derived.currentBpm)} BPM` : "—"}</strong>
        </div>
        {analysis.analysisMessage && <p className="analysis-status" role="status">{analysis.analysisMessage}</p>}
        <div className="tempo-tuning-row">
          {practice.config.bpm && <div className="offset-row">
            <span>OFFSET</span>
            <span className="offset-value">{formatPreciseTime(practice.config.beatOffset)}</span>
            <button aria-label="Move beat offset earlier" onClick={() => tempo.changeBeatOffset(-derived.beatDuration / 4)}>−</button>
            <button aria-label="Move beat offset later" onClick={() => tempo.changeBeatOffset(derived.beatDuration / 4)}>+</button>
          </div>}
          <div className="meter-row">
            <span>METER</span>
            <div className="segmented-control" role="group" aria-label="Time signature">
              <button className={practice.config.meter === 4 ? "selected" : ""} aria-pressed={practice.config.meter === 4} onClick={() => tempo.changeMeter(4)}>4/4</button>
              <button className={practice.config.meter === 3 ? "selected" : ""} aria-pressed={practice.config.meter === 3} onClick={() => tempo.changeMeter(3)}>3/4</button>
            </div>
          </div>
        </div>
        <TempoChanges
          segments={derived.tempoSegments}
          currentTime={playback.currentTime}
          currentBpm={derived.currentBpm}
          disabled={!videoUrl || playback.duration === 0}
          onAdd={tempo.addTempoChange}
          onEdit={tempo.editTempoChange}
          onDelete={tempo.deleteTempoChange}
        />
      </PaneBody>
    </section>
    <LyricsPanel
      song={lyrics.song}
      lyrics={lyrics.lyrics}
      query={lyrics.query}
      results={lyrics.results}
      status={lyrics.status}
      message={lyrics.message}
      currentTime={playback.currentTime}
      offset={practice.config.beatOffset}
      hasVideo={Boolean(videoUrl)}
      expanded={panes.lyrics}
      onToggle={() => onTogglePane("lyrics")}
      onQueryChange={lyrics.setQuery}
      onIdentify={() => void lyrics.identify()}
      onSelect={lyrics.selectCandidate}
      onClear={lyrics.clearSong}
      onSeek={playback.seekTo}
    />
  </aside>;
}

export function ChoreoView({ controller }: ChoreoViewProps) {
  const hasSavedSections = controller.practice.config.savedLoops.length > 0;
  const { panes, togglePane } = usePaneState(hasSavedSections);
  return <main className="app-shell">
    <TopBar controller={controller} />
    <div className="workspace" id="top">
      <PracticeColumn controller={controller} panes={panes} onTogglePane={togglePane} />
      <ToolsColumn controller={controller} panes={panes} onTogglePane={togglePane} />
    </div>
  </main>;
}
