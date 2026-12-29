import { UploadIcon } from "./choreo-icons";

interface WelcomeCardProps {
  onChoose: () => void;
  hasSongs: boolean;
  onSongs: () => void;
}

export function WelcomeCard({ onChoose, hasSongs, onSongs }: WelcomeCardProps) {
  return <div className="welcome-card">
    <div className="welcome-content">
      <h1>Practice with your own choreography</h1>
      <p>Open a video, tap Detect to find the beat, then loop any section and slow it down.</p>
      <div className="welcome-actions">
        <button className="primary-button" onClick={onChoose}><UploadIcon /> Choose video</button>
        {hasSongs && <button className="secondary-button" onClick={onSongs}>Open saved song</button>}
      </div>
      <p className="welcome-note">Videos stay on this device. Keep your originals in Photos or Files as a backup.</p>
    </div>
  </div>;
}
