import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { identifyVideo } from "@/lib/video-identity";
import { listSavedVideos, removeSavedVideo, saveVideo, type SavedVideo } from "@/lib/video-library";
import {
  formatBytes,
  getStorageEstimate,
  isOfflineStorageSupported,
  listOfflineVideoNames,
  offlineFileName,
  OfflineStorageError,
  readOfflineVideo,
  removeOfflineVideo,
  requestPersistentStorage,
  saveOfflineVideo,
} from "@/lib/video-storage";
import type { VideoIdentity } from "@/lib/types";
import {
  LAST_VIDEO_KEY,
  OFFLINE_NOTICE_DISMISSED_KEY,
  OFFLINE_RESTORED_NOTICE,
  OFFLINE_SAVED_NOTICE,
} from "./choreo-constants";

export function readLastVideoKey(): string | null {
  try {
    return localStorage.getItem(LAST_VIDEO_KEY);
  } catch {
    return null;
  }
}

export function writeLastVideoKey(key: string): void {
  try {
    localStorage.setItem(LAST_VIDEO_KEY, key);
  } catch {
    return;
  }
}

function clearLastVideoKeyIf(id: string): void {
  try {
    if (localStorage.getItem(LAST_VIDEO_KEY) === id) localStorage.removeItem(LAST_VIDEO_KEY);
  } catch {
    return;
  }
}

async function saveVideoRecord(entry: SavedVideo): Promise<void> {
  try {
    await saveVideo(entry);
  } catch {
    return;
  }
}

async function removeSavedVideoRecord(id: string): Promise<void> {
  try {
    await removeSavedVideo(id);
  } catch {
    return;
  }
}

function isOfflineNoticeDismissed(): boolean {
  try {
    return Boolean(localStorage.getItem(OFFLINE_NOTICE_DISMISSED_KEY));
  } catch {
    return false;
  }
}

export function useOfflineNotice() {
  const [offlineNotice, setOfflineNotice] = useState("");
  const showOfflineNotice = useCallback((message: string) => {
    if (!isOfflineNoticeDismissed()) setOfflineNotice(message);
  }, []);
  const dismissOfflineNotice = useCallback(() => {
    setOfflineNotice("");
    try {
      localStorage.setItem(OFFLINE_NOTICE_DISMISSED_KEY, "1");
    } catch {
      return;
    }
  }, []);
  return { offlineNotice, setOfflineNotice, showOfflineNotice, dismissOfflineNotice };
}

export function useLibraryMenu() {
  const [libraryOpen, setLibraryOpen] = useState(false);
  const libraryMenuRef = useRef<HTMLDivElement>(null);
  const libraryTriggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!libraryOpen) return;
    const closeMenu = () => setLibraryOpen(false);
    const handlePointer = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (libraryMenuRef.current?.contains(target) || libraryTriggerRef.current?.contains(target))) return;
      closeMenu();
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      closeMenu();
      libraryTriggerRef.current?.focus();
    };
    document.addEventListener("pointerdown", handlePointer);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("pointerdown", handlePointer);
      document.removeEventListener("keydown", handleKey);
    };
  }, [libraryOpen]);
  return { libraryOpen, setLibraryOpen, libraryMenuRef, libraryTriggerRef };
}

interface RestoreSavedLibraryInput {
  libraryRef: RefObject<SavedVideo[]>;
  offlineIdsRef: RefObject<Set<string>>;
  setOfflineSupported: Dispatch<SetStateAction<boolean>>;
  setSavedVideos: Dispatch<SetStateAction<SavedVideo[]>>;
  setOfflineIds: Dispatch<SetStateAction<Set<string>>>;
  refreshStorageSummary: () => Promise<void>;
  restoreVideoRef: RefObject<(file: File, videoIdentity: VideoIdentity) => void>;
  showOfflineNotice: (message: string) => void;
  cancelled: () => boolean;
}

async function restoreSavedLibrary(input: RestoreSavedLibraryInput): Promise<void> {
  const supported = isOfflineStorageSupported();
  input.setOfflineSupported(supported);
  let videos: SavedVideo[] = [];
  try {
    videos = await listSavedVideos();
  } catch {
    videos = [];
  }
  const merged = [...videos, ...input.libraryRef.current.filter((entry) => !videos.some((saved) => saved.id === entry.id))]
    .sort((left, right) => right.lastOpenedAt - left.lastOpenedAt);
  if (input.cancelled()) return;
  input.libraryRef.current = merged;
  input.setSavedVideos(merged);
  if (!supported) return;

  const names = await listOfflineVideoNames();
  if (input.cancelled()) return;
  input.offlineIdsRef.current = new Set(
    merged
      .filter((entry) => names.has(offlineFileName(entry.id, entry.name)))
      .map((entry) => entry.id),
  );
  input.setOfflineIds(new Set(input.offlineIdsRef.current));
  void input.refreshStorageSummary();

  const lastId = readLastVideoKey();
  const lastEntry = lastId ? merged.find((entry) => entry.id === lastId) : undefined;
  if (!lastEntry || !input.offlineIdsRef.current.has(lastEntry.id)) return;
  const file = await readOfflineVideo(lastEntry.id, lastEntry.name);
  if (file && !input.cancelled()) {
    input.restoreVideoRef.current(file, {
      key: lastEntry.id,
      name: lastEntry.name,
      size: lastEntry.size,
      modifiedAt: lastEntry.modifiedAt,
    });
    input.showOfflineNotice(OFFLINE_RESTORED_NOTICE);
  }
}

export interface LibraryStore {
  libraryRef: RefObject<SavedVideo[]>;
  sessionFilesRef: RefObject<Map<string, File>>;
  offlineIdsRef: RefObject<Set<string>>;
  savingIdsRef: RefObject<Set<string>>;
  restoreVideoRef: RefObject<(file: File, videoIdentity: VideoIdentity) => void>;
  savedVideos: SavedVideo[];
  setSavedVideos: Dispatch<SetStateAction<SavedVideo[]>>;
  offlineSupported: boolean;
  setOfflineSupported: Dispatch<SetStateAction<boolean>>;
  offlineIds: Set<string>;
  setOfflineIds: Dispatch<SetStateAction<Set<string>>>;
  savingIds: Set<string>;
  setSavingIds: Dispatch<SetStateAction<Set<string>>>;
  saveProgress: Record<string, number>;
  setSaveProgress: Dispatch<SetStateAction<Record<string, number>>>;
  storageSummary: string;
  setStorageSummary: Dispatch<SetStateAction<string>>;
  refreshStorageSummary: () => Promise<void>;
}

export function useLibraryStore(input: {
  openVideoFile: (file: File, videoIdentity: VideoIdentity) => void;
  showOfflineNotice: (message: string) => void;
}): LibraryStore {
  const { openVideoFile, showOfflineNotice } = input;
  const libraryRef = useRef<SavedVideo[]>([]);
  const sessionFilesRef = useRef(new Map<string, File>());
  const offlineIdsRef = useRef<Set<string>>(new Set());
  const savingIdsRef = useRef<Set<string>>(new Set());
  const restoreVideoRef = useRef<(file: File, videoIdentity: VideoIdentity) => void>(() => undefined);
  const [savedVideos, setSavedVideos] = useState<SavedVideo[]>([]);
  const [offlineSupported, setOfflineSupported] = useState(false);
  const [offlineIds, setOfflineIds] = useState<Set<string>>(new Set());
  const [savingIds, setSavingIds] = useState<Set<string>>(new Set());
  const [saveProgress, setSaveProgress] = useState<Record<string, number>>({});
  const [storageSummary, setStorageSummary] = useState("");

  const refreshStorageSummary = useCallback(async () => {
    const estimate = await getStorageEstimate();
    if (!estimate) {
      setStorageSummary("");
      return;
    }
    setStorageSummary(
      estimate.quota > 0
        ? `${formatBytes(estimate.usage)} used of ${formatBytes(estimate.quota)} available`
        : `${formatBytes(estimate.usage)} used`,
    );
  }, []);

  useEffect(() => {
    restoreVideoRef.current = openVideoFile;
  }, [openVideoFile]);

  useEffect(() => {
    let cancelled = false;
    void restoreSavedLibrary({
      libraryRef,
      offlineIdsRef,
      setOfflineSupported,
      setSavedVideos,
      setOfflineIds,
      refreshStorageSummary,
      restoreVideoRef,
      showOfflineNotice,
      cancelled: () => cancelled,
    }).catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [refreshStorageSummary, showOfflineNotice]);

  return {
    libraryRef,
    sessionFilesRef,
    offlineIdsRef,
    savingIdsRef,
    restoreVideoRef,
    savedVideos,
    setSavedVideos,
    offlineSupported,
    setOfflineSupported,
    offlineIds,
    setOfflineIds,
    savingIds,
    setSavingIds,
    saveProgress,
    setSaveProgress,
    storageSummary,
    setStorageSummary,
    refreshStorageSummary,
  };
}

export function useOfflineSaving(input: {
  store: LibraryStore;
  setOfflineNotice: Dispatch<SetStateAction<string>>;
  showOfflineNotice: (message: string) => void;
}) {
  const { store, setOfflineNotice, showOfflineNotice } = input;
  const { offlineIdsRef, savingIdsRef, setSavingIds, setSaveProgress, setOfflineIds, refreshStorageSummary } = store;
  const persistOffline = useCallback(async (id: string, name: string, file: File) => {
    if (!isOfflineStorageSupported()) return;
    if (offlineIdsRef.current.has(id) || savingIdsRef.current.has(id)) return;
    savingIdsRef.current.add(id);
    setSavingIds(new Set(savingIdsRef.current));
    try {
      await requestPersistentStorage();
      await saveOfflineVideo(id, name, file, (fraction) => {
        const percent = Math.round(fraction * 100);
        setSaveProgress((previous) => (previous[id] === percent ? previous : { ...previous, [id]: percent }));
      });
      offlineIdsRef.current.add(id);
      setOfflineIds(new Set(offlineIdsRef.current));
      showOfflineNotice(OFFLINE_SAVED_NOTICE);
      void refreshStorageSummary();
    } catch (reason) {
      if (!(reason instanceof OfflineStorageError && reason.code === "unsupported")) {
        setOfflineNotice(reason instanceof OfflineStorageError ? reason.message : "Could not save this video for offline use.");
      }
    } finally {
      savingIdsRef.current.delete(id);
      setSavingIds(new Set(savingIdsRef.current));
      setSaveProgress((previous) => {
        if (!(id in previous)) return previous;
        const next = { ...previous };
        delete next[id];
        return next;
      });
    }
  }, [offlineIdsRef, refreshStorageSummary, savingIdsRef, setOfflineIds, setOfflineNotice, setSaveProgress, setSavingIds, showOfflineNotice]);
  return { persistOffline };
}

export interface CurrentVideoControl {
  id: string | null;
  clearVideo: () => void;
}

export function useLibraryPersistence(store: LibraryStore, currentVideo: CurrentVideoControl) {
  const { libraryRef, sessionFilesRef, offlineIdsRef, setSavedVideos, setOfflineIds, refreshStorageSummary } = store;
  const { id: currentVideoId, clearVideo } = currentVideo;
  const rememberVideo = useCallback(async (file: File, videoIdentity: VideoIdentity, handle?: FileSystemFileHandle) => {
    sessionFilesRef.current.set(videoIdentity.key, file);
    const existing = libraryRef.current.find((entry) => entry.id === videoIdentity.key);
    const entry: SavedVideo = {
      id: videoIdentity.key,
      name: file.name,
      size: file.size,
      modifiedAt: file.lastModified,
      lastOpenedAt: Date.now(),
      ...(handle ?? existing?.handle ? { handle: handle ?? existing?.handle } : {}),
    };
    const next = [entry, ...libraryRef.current.filter((saved) => saved.id !== entry.id)]
      .sort((left, right) => right.lastOpenedAt - left.lastOpenedAt);
    libraryRef.current = next;
    setSavedVideos(next);
    await saveVideoRecord(entry);
    return entry;
  }, [libraryRef, sessionFilesRef, setSavedVideos]);

  const forgetVideo = useCallback(async (id: string) => {
    if (currentVideoId === id) clearVideo();
    const entry = libraryRef.current.find((saved) => saved.id === id);
    const next = libraryRef.current.filter((saved) => saved.id !== id);
    libraryRef.current = next;
    setSavedVideos(next);
    sessionFilesRef.current.delete(id);
    await removeSavedVideoRecord(id);
    if (entry) await removeOfflineVideo(id, entry.name);
    offlineIdsRef.current.delete(id);
    setOfflineIds(new Set(offlineIdsRef.current));
    void refreshStorageSummary();
    clearLastVideoKeyIf(id);
  }, [clearVideo, currentVideoId, libraryRef, offlineIdsRef, refreshStorageSummary, sessionFilesRef, setOfflineIds, setSavedVideos]);

  return { rememberVideo, forgetVideo };
}

interface PermissionedFileHandle extends FileSystemFileHandle {
  requestPermission?: (descriptor: { mode: "read" }) => Promise<PermissionState>;
  queryPermission?: (descriptor: { mode: "read" }) => Promise<PermissionState>;
}

async function requestHandlePermission(handle: PermissionedFileHandle): Promise<PermissionState> {
  if (handle.requestPermission) return handle.requestPermission({ mode: "read" });
  if (handle.queryPermission) return handle.queryPermission({ mode: "read" });
  return "granted";
}

async function openFromHandle(
  entry: SavedVideo,
  videoIdentity: VideoIdentity,
  rememberVideo: (file: File, identity: VideoIdentity, handle?: FileSystemFileHandle) => Promise<SavedVideo>,
  openVideoFile: (file: File, identity: VideoIdentity) => void,
): Promise<boolean> {
  if (!entry.handle) return false;
  try {
    const permissionedHandle = entry.handle as PermissionedFileHandle;
    const permission = await requestHandlePermission(permissionedHandle);
    if (permission !== "granted") return false;
    const file = await entry.handle.getFile();
    const currentIdentity = await identifyVideo(file);
    await rememberVideo(file, currentIdentity, entry.handle);
    openVideoFile(file, currentIdentity);
    return true;
  } catch {
    return false;
  }
}

interface OpenOfflineInput {
  entry: SavedVideo;
  videoIdentity: VideoIdentity;
  libraryRef: RefObject<SavedVideo[]>;
  sessionFilesRef: RefObject<Map<string, File>>;
  setSavedVideos: Dispatch<SetStateAction<SavedVideo[]>>;
  openVideoFile: (file: File, videoIdentity: VideoIdentity) => void;
}

async function openFromOffline(input: OpenOfflineInput): Promise<boolean> {
  const offlineFile = await readOfflineVideo(input.entry.id, input.entry.name);
  if (!offlineFile) return false;
  input.sessionFilesRef.current.set(input.entry.id, offlineFile);
  const refreshed: SavedVideo = { ...input.entry, lastOpenedAt: Date.now() };
  const nextLibrary = [refreshed, ...input.libraryRef.current.filter((saved) => saved.id !== input.entry.id)]
    .sort((left, right) => right.lastOpenedAt - left.lastOpenedAt);
  input.libraryRef.current = nextLibrary;
  input.setSavedVideos(nextLibrary);
  await saveVideoRecord(refreshed);
  input.openVideoFile(offlineFile, input.videoIdentity);
  return true;
}

export function useSavedVideoOpener(input: {
  store: LibraryStore;
  openVideoFile: (file: File, videoIdentity: VideoIdentity) => void;
  rememberVideo: (file: File, identity: VideoIdentity, handle?: FileSystemFileHandle) => Promise<SavedVideo>;
  setLibraryOpen: Dispatch<SetStateAction<boolean>>;
  pickerRef: RefObject<HTMLInputElement | null>;
}) {
  const { store, openVideoFile, rememberVideo, setLibraryOpen, pickerRef } = input;
  const { sessionFilesRef, libraryRef, setSavedVideos } = store;
  return useCallback(async (entry: SavedVideo) => {
    const videoIdentity = {
      key: entry.id,
      name: entry.name,
      size: entry.size,
      modifiedAt: entry.modifiedAt,
    };
    const sessionFile = sessionFilesRef.current.get(entry.id);
    if (sessionFile) {
      openVideoFile(sessionFile, videoIdentity);
      setLibraryOpen(false);
      return;
    }
    if (await openFromHandle(entry, videoIdentity, rememberVideo, openVideoFile)) {
      setLibraryOpen(false);
      return;
    }
    if (await openFromOffline({ entry, videoIdentity, libraryRef, sessionFilesRef, setSavedVideos, openVideoFile })) {
      setLibraryOpen(false);
      return;
    }
    setLibraryOpen(false);
    pickerRef.current?.click();
  }, [libraryRef, openVideoFile, pickerRef, rememberVideo, sessionFilesRef, setLibraryOpen, setSavedVideos]);
}

async function identifyVideoOrFallback(file: File): Promise<VideoIdentity> {
  try {
    return await identifyVideo(file);
  } catch {
    return {
      key: `choreo-viewer:v1:${file.name}:${file.size}:${file.lastModified}`,
      name: file.name,
      size: file.size,
      modifiedAt: file.lastModified,
    };
  }
}

export function useVideoImport(input: {
  openVideoFile: (file: File, videoIdentity: VideoIdentity) => void;
  rememberVideo: (file: File, identity: VideoIdentity, handle?: FileSystemFileHandle) => Promise<SavedVideo>;
  persistOffline: (id: string, name: string, file: File) => Promise<void>;
  setLibraryOpen: Dispatch<SetStateAction<boolean>>;
  setError: Dispatch<SetStateAction<string>>;
  pickerRef: RefObject<HTMLInputElement | null>;
}) {
  const { openVideoFile, rememberVideo, persistOffline, setLibraryOpen, setError, pickerRef } = input;
  const addVideoFiles = useCallback(async (files: File[], handles: FileSystemFileHandle[] = []) => {
    const validFiles = files.map((file, index) => ({ file, handle: handles[index] }))
      .filter(({ file }) => file.type.startsWith("video/"));
    if (validFiles.length === 0) {
      setError("Choose a video file.");
      return;
    }
    setError("");
    for (const [index, selected] of validFiles.entries()) {
      const { file, handle } = selected;
      const videoIdentity = await identifyVideoOrFallback(file);
      await rememberVideo(file, videoIdentity, handle);
      if (index === 0) openVideoFile(file, videoIdentity);
      void persistOffline(videoIdentity.key, file.name, file);
    }
    setLibraryOpen(false);
  }, [openVideoFile, persistOffline, rememberVideo, setError, setLibraryOpen]);

  const handleFileSelection = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = "";
    void addVideoFiles(files);
  }, [addVideoFiles]);

  const openPicker = useCallback(async () => {
    const filePicker = window as Window & {
      showOpenFilePicker?: (options?: { multiple?: boolean }) => Promise<FileSystemFileHandle[]>;
    };
    if (!filePicker.showOpenFilePicker) {
      pickerRef.current?.click();
      return;
    }
    try {
      const handles = await filePicker.showOpenFilePicker({ multiple: true });
      const files = await Promise.all(handles.map((handle) => handle.getFile()));
      await addVideoFiles(files, handles);
    } catch (reason) {
      if (reason instanceof DOMException && reason.name === "AbortError") return;
      pickerRef.current?.click();
    }
  }, [addVideoFiles, pickerRef]);

  return { addVideoFiles, handleFileSelection, openPicker };
}
