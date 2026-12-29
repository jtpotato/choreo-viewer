import { memo } from "react";
import { SPEED_PRESETS } from "./choreo-constants";
import { FullscreenIcon, PauseIcon, PipIcon, PlayIcon, SkipIcon } from "./choreo-icons";

interface TransportProps {
  speed: number;
  isPlaying: boolean;
  bpm: number | null;
  meter: 3 | 4;
  onSkip: (counts: number) => void;
  onToggle: () => void;
  onSpeed: (speed: number) => void;
  onFullscreen: () => void;
  onPip: () => void;
  showPip: boolean;
}

export const TransportControls = memo(function TransportControls(props: TransportProps) {
  const { speed, isPlaying, bpm, meter, onSkip, onToggle, onSpeed, onFullscreen, onPip, showPip } = props;
  return <div className="transport">
    <div className="control-row">
      <div className="speed-controls" role="group" aria-label="Playback speed">
        <span className="control-label">SPEED</span>
        {SPEED_PRESETS.map((preset) => <button key={preset} className={speed === preset ? "active" : ""} aria-pressed={speed === preset} onClick={() => onSpeed(preset)}>{preset}×</button>)}
        <label className="custom-speed"><input aria-label="Custom playback speed" type="range" min="0.25" max="2" step="0.05" value={speed} onChange={(event) => onSpeed(Number(event.target.value))} /><span>{speed.toFixed(2)}×</span></label>
      </div>
      <div className="center-controls">
        <button className="skip-button" aria-label={`Back two bars, ${meter * 2} counts`} onClick={() => onSkip(-meter * 2)} disabled={!bpm}><SkipIcon reverse /></button>
        <button className="play-button" aria-label={isPlaying ? "Pause video" : "Play video"} onClick={onToggle}>{isPlaying ? <PauseIcon /> : <PlayIcon />}</button>
        <button className="skip-button" aria-label={`Forward two bars, ${meter * 2} counts`} onClick={() => onSkip(meter * 2)} disabled={!bpm}><SkipIcon /></button>
        <button className="skip-button" aria-label="Fullscreen video" onClick={onFullscreen}><FullscreenIcon /></button>
        {showPip && <button className="skip-button" aria-label="Picture in Picture" onClick={onPip}><PipIcon /></button>}
      </div>
      <div className="counts-hint">{bpm ? <><span className="count-dot" />{meter * 2} counts <span>·</span> 2 bars</> : "DETECT BEAT TO COUNT"}</div>
    </div>
  </div>;
});
