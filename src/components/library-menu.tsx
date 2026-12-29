import { useEffect, useState, type RefObject } from "react";
import type { SavedVideo } from "@/lib/video-library";
import { UploadIcon } from "./choreo-icons";

interface LibraryMenuProps {
  menuRef: RefObject<HTMLDivElement | null>;
  savedVideos: SavedVideo[];
  offlineIds: Set<string>;
  savingIds: Set<string>;
  saveProgress: Record<string, number>;
  offlineSupported: boolean;
  storageSummary: string;
  onAddVideos: () => void;
  onOpen: (entry: SavedVideo) => void;
  onForget: (id: string) => void;
}

export function LibraryMenu(props: LibraryMenuProps) {
  const { menuRef, savedVideos, offlineIds, savingIds, saveProgress, offlineSupported, storageSummary, onAddVideos, onOpen, onForget } = props;
  const [pendingSongDelete, setPendingSongDelete] = useState<string | null>(null);

  useEffect(() => {
    const firstItem = menuRef.current?.querySelector<HTMLElement>("button");
    firstItem?.focus({ preventScroll: true });
  }, [menuRef]);

  const toggleDelete = (entry: SavedVideo) => {
    if (pendingSongDelete === entry.id) {
      setPendingSongDelete(null);
      onForget(entry.id);
    } else {
      setPendingSongDelete(entry.id);
    }
  };

  return <div ref={menuRef} className="video-library-menu" role="menu" aria-label="Song library">
    <button className="library-add" role="menuitem" onClick={onAddVideos}><UploadIcon /> Add videos</button>
    <div className="library-divider" />
    {savedVideos.length === 0 ? <span className="library-empty">No saved videos</span> : savedVideos.map((entry) => <div className="library-row" key={entry.id}>
      <button className="library-entry" role="menuitem" title={entry.name} onClick={() => onOpen(entry)}>{entry.name}</button>
      {savingIds.has(entry.id) ? <span className="library-badge saving">Saving {saveProgress[entry.id] !== undefined ? `${saveProgress[entry.id]}%` : "…"}</span> : offlineIds.has(entry.id) ? <span className="library-badge">Offline</span> : null}
      <button
        className={`library-remove ${pendingSongDelete === entry.id ? "confirming" : ""}`}
        aria-label={pendingSongDelete === entry.id ? `Confirm removing ${entry.name} from songs` : `Remove ${entry.name} from songs`}
        onBlur={() => setPendingSongDelete((current) => (current === entry.id ? null : current))}
        onClick={() => toggleDelete(entry)}
      >{pendingSongDelete === entry.id ? "Delete?" : "×"}</button>
    </div>)}
    {offlineSupported && <p className="library-notice">
      <strong>Keep your own copy.</strong> Offline copies live in this browser only and iPad may clear them to free space. Keep each video in Photos or Files.
      {storageSummary && <span className="library-storage">{storageSummary}</span>}
    </p>}
  </div>;
}
