"use client";

import { ChangeEvent, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { analyzeTempo } from "@/lib/beat-detector";
import { loadConfig, saveConfig } from "@/lib/config-store";
import { formatTime } from "@/lib/format-time";
import {
  beatIndexToTime,
  bpmAt,
  buildBeatTimes,
  buildUniformBeatTimes,
  closestValue,
  compareSavedLoops,
  formatBeatPosition,
  getBarTimes,
  getBeatIndexAtTime,
  mappedBarEnd,
  mappedBarStart,
  moveOnBarMap,
  nearestIndex,
  normalizeTempoMap,
  removeTempoAt,
  setTempoAt,
  shiftBeatTimes,
  snapToBar,
} from "@/lib/tempo-map";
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
import { identifyVideo } from "@/lib/video-identity";
import { listSavedVideos, removeSavedVideo, saveVideo, type SavedVideo } from "@/lib/video-library";
import { DEFAULT_CONFIG, type PracticeConfig, type SavedLoop, type TempoSegment, type VideoIdentity } from "@/lib/types";

const SPEED_PRESETS = [0.25, 0.5, 0.75, 1] as const;
const MAX_TICK_COUNT = 120;
const LAST_VIDEO_KEY = "choreo-viewer:last-video";
const OFFLINE_NOTICE_DISMISSED_KEY = "choreo-viewer:offline-notice-dismissed";
const OFFLINE_SAVED_NOTICE = "Saved for offline use — it reopens after a refresh. Keep your own copy in Photos or Files: iPad can clear browser storage at any time.";
const OFFLINE_RESTORED_NOTICE = "Reopened from this browser's offline copy. Keep your own copy in Photos or Files: iPad can clear browser storage at any time.";

export function ChoreoViewer() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const selfieVideoRef = useRef<HTMLVideoElement>(null);
  const pickerRef = useRef<HTMLInputElement>(null);
  const analysisAbortRef = useRef<AbortController | null>(null);
  const cameraStreamRef = useRef<MediaStream | null>(null);
  const libraryRef = useRef<SavedVideo[]>([]);
  const sessionFilesRef = useRef(new Map<string, File>());
  const offlineIdsRef = useRef<Set<string>>(new Set());
  const savingIdsRef = useRef<Set<string>>(new Set());
  const restoreVideoRef = useRef<(file: File, videoIdentity: VideoIdentity) => void>(() => undefined);
  const libraryMenuRef = useRef<HTMLDivElement>(null);
  const libraryTriggerRef = useRef<HTMLButtonElement>(null);
  const loopBoundsRef = useRef<{ start: number | null; end: number | null }>({ start: null, end: null });
  const loopSeekPendingRef = useRef(false);
  const lastReportedTimeRef = useRef(0);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [videoAspect, setVideoAspect] = useState<number | null>(null);
  const [identity, setIdentity] = useState<VideoIdentity | null>(null);
  const [config, setConfig] = useState<PracticeConfig>(DEFAULT_CONFIG);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [speed, setSpeed] = useState(1);
  const [isPlaying, setIsPlaying] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [bpmInput, setBpmInput] = useState("");
  const [analysisMessage, setAnalysisMessage] = useState("");
  const [error, setError] = useState("");
  const [bars, setBars] = useState(4);
  const [savedVideos, setSavedVideos] = useState<SavedVideo[]>([]);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [selfieEnabled, setSelfieEnabled] = useState(false);
  const [offlineSupported, setOfflineSupported] = useState(false);
  const [offlineIds, setOfflineIds] = useState<Set<string>>(new Set());
  const [savingIds, setSavingIds] = useState<Set<string>>(new Set());
  const [offlineNotice, setOfflineNotice] = useState("");
  const [saveProgress, setSaveProgress] = useState<Record<string, number>>({});
  const [storageSummary, setStorageSummary] = useState("");
  const [pendingSongDelete, setPendingSongDelete] = useState<string | null>(null);
  const [pipSupported, setPipSupported] = useState(false);

  const showOfflineNotice = useCallback((message: string) => {
    try {
      if (localStorage.getItem(OFFLINE_NOTICE_DISMISSED_KEY)) return;
    } catch {
      // Without localStorage the reminder still shows every time.
    }
    setOfflineNotice(message);
  }, []);

  const dismissOfflineNotice = useCallback(() => {
    setOfflineNotice("");
    try {
      localStorage.setItem(OFFLINE_NOTICE_DISMISSED_KEY, "1");
    } catch {
      // Dismissal is only remembered when localStorage is available.
    }
  }, []);

  const refreshStorageSummary = useCallback(async () => {
    const estimate = await getStorageEstimate();
    if (!estimate) {
      setStorageSummary("");
      return;
    }
    setStorageSummary(estimate.quota > 0
      ? `${formatBytes(estimate.usage)} used of ${formatBytes(estimate.quota)} available`
      : `${formatBytes(estimate.usage)} used`);
  }, []);

  const beatDuration = useMemo(() => config.bpm ? 60 / config.bpm : 0, [config.bpm]);
  const barDuration = beatDuration * config.meter;
  const currentBpm = useMemo(() => bpmAt(config.tempoMap, currentTime, config.bpm), [config.tempoMap, currentTime, config.bpm]);
  const tempoSegments = useMemo<TempoSegment[]>(() => {
    if (config.tempoMap.length > 0) return config.tempoMap;
    return config.bpm ? [{ startTime: 0, bpm: config.bpm }] : [];
  }, [config.bpm, config.tempoMap]);

  useEffect(() => {
    if (identity) saveConfig(identity.key, config);
  }, [identity, config]);

  useEffect(() => {
    setBpmInput(config.bpm?.toString() ?? "");
  }, [config.bpm]);

  useEffect(() => {
    let cancelled = false;
    const restoreLastVideo = async () => {
      const supported = isOfflineStorageSupported();
      setOfflineSupported(supported);
      let videos: SavedVideo[] = [];
      try {
        videos = await listSavedVideos();
      } catch {
        videos = [];
      }
      const merged = [...videos, ...libraryRef.current.filter((entry) => !videos.some((saved) => saved.id === entry.id))]
        .sort((left, right) => right.lastOpenedAt - left.lastOpenedAt);
      if (cancelled) return;
      libraryRef.current = merged;
      setSavedVideos(merged);
      if (!supported) return;

      const names = await listOfflineVideoNames();
      if (cancelled) return;
      offlineIdsRef.current = new Set(merged.filter((entry) => names.has(offlineFileName(entry.id, entry.name))).map((entry) => entry.id));
      setOfflineIds(new Set(offlineIdsRef.current));
      void refreshStorageSummary();

      let lastId: string | null = null;
      try {
        lastId = localStorage.getItem(LAST_VIDEO_KEY);
      } catch {
        lastId = null;
      }
      const lastEntry = lastId ? merged.find((entry) => entry.id === lastId) : undefined;
      if (!lastEntry || !offlineIdsRef.current.has(lastEntry.id)) return;
      const file = await readOfflineVideo(lastEntry.id, lastEntry.name);
      if (file && !cancelled) {
        restoreVideoRef.current(file, { key: lastEntry.id, name: lastEntry.name, size: lastEntry.size, modifiedAt: lastEntry.modifiedAt });
        showOfflineNotice(OFFLINE_RESTORED_NOTICE);
      }
    };
    void restoreLastVideo().catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [refreshStorageSummary, showOfflineNotice]);

  useEffect(() => {
    const preview = selfieVideoRef.current;
    const stream = cameraStreamRef.current;
    if (!selfieEnabled || !preview || !stream) return;
    preview.srcObject = stream;
    void preview.play().catch(() => setError("Could not start the camera preview."));
    return () => {
      preview.srcObject = null;
    };
  }, [selfieEnabled]);

  useEffect(() => () => {
    cameraStreamRef.current?.getTracks().forEach((track) => track.stop());
    cameraStreamRef.current = null;
  }, []);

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
    const firstItem = libraryMenuRef.current?.querySelector<HTMLElement>("button");
    firstItem?.focus({ preventScroll: true });
    return () => {
      document.removeEventListener("pointerdown", handlePointer);
      document.removeEventListener("keydown", handleKey);
    };
  }, [libraryOpen]);

  useEffect(() => {
    const doc = document as Document & { pictureInPictureEnabled?: boolean };
    setPipSupported(doc.pictureInPictureEnabled === true);
  }, []);

  useEffect(() => {
    if (!libraryOpen) setPendingSongDelete(null);
  }, [libraryOpen]);

  useEffect(() => {
    loopBoundsRef.current = { start: config.loopStart, end: config.loopEnd };
  }, [config.loopStart, config.loopEnd]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const report = (time: number, force = false) => {
      if (!force && Math.abs(time - lastReportedTimeRef.current) < 0.08) return;
      lastReportedTimeRef.current = time;
      setCurrentTime(time);
    };
    const wrapLoop = () => {
      let time = video.currentTime;
      const { start, end } = loopBoundsRef.current;
      if (start !== null && end !== null && time >= end && !loopSeekPendingRef.current) {
        loopSeekPendingRef.current = true;
        video.currentTime = start;
        time = start;
      }
      return time;
    };
    const update = () => report(wrapLoop(), video.paused);
    const seeked = () => {
      loopSeekPendingRef.current = false;
      report(video.currentTime, true);
    };
    const metadata = () => {
      const width = video.videoWidth;
      const height = video.videoHeight;
      setDuration(video.duration || 0);
      setVideoAspect(width > 0 && height > 0 ? Math.min(16 / 9, Math.max(9 / 16, width / height)) : null);
      report(video.currentTime, true);
    };
    const handleError = () => {
      const code = video.error?.code;
      if (code === 1) return;
      setError(code === 2
        ? "This video could not be loaded — check it is still available, then open it again."
        : "Safari can't play this video format. Try an MP4 (H.264) copy of the file.");
      setIsPlaying(false);
    };
    video.addEventListener("timeupdate", update);
    video.addEventListener("seeked", seeked);
    video.addEventListener("loadedmetadata", metadata);
    video.addEventListener("error", handleError);
    if (video.readyState >= 1) metadata();
    return () => {
      video.removeEventListener("timeupdate", update);
      video.removeEventListener("seeked", seeked);
      video.removeEventListener("loadedmetadata", metadata);
      video.removeEventListener("error", handleError);
    };
  }, [videoUrl]);

  useEffect(() => {
    if (!isPlaying) return;
    const video = videoRef.current;
    if (!video) return;
    let frameId: number | null = null;
    const updateFrame = () => {
      const { start, end } = loopBoundsRef.current;
      let time = video.currentTime;
      if (start !== null && end !== null && time >= end && !loopSeekPendingRef.current) {
        loopSeekPendingRef.current = true;
        video.currentTime = start;
        time = start;
      }
      if (Math.abs(time - lastReportedTimeRef.current) >= 0.08) {
        lastReportedTimeRef.current = time;
        setCurrentTime(time);
      }
      frameId = window.requestAnimationFrame(updateFrame);
    };
    frameId = window.requestAnimationFrame(updateFrame);
    return () => {
      if (frameId !== null) window.cancelAnimationFrame(frameId);
    };
  }, [videoUrl, isPlaying]);

  useEffect(() => () => {
    analysisAbortRef.current?.abort();
    analysisAbortRef.current = null;
    if (videoUrl) URL.revokeObjectURL(videoUrl);
  }, [videoUrl]);

  useEffect(() => () => {
    analysisAbortRef.current?.abort();
    analysisAbortRef.current = null;
  }, []);

  const updateConfig = useCallback((updates: Partial<PracticeConfig>) => {
    setConfig((previous) => ({ ...previous, ...updates }));
  }, []);

  const applyTempoMap = useCallback((segments: TempoSegment[], nextOffset?: number) => {
    const map = normalizeTempoMap(segments);
    const songDuration = videoRef.current?.duration || duration;
    const offset = nextOffset ?? config.beatOffset;
    const primaryBpm = map.length > 0 ? map[0].bpm : config.bpm;
    const beatTimes = map.length > 0
      ? buildBeatTimes(map, songDuration, offset)
      : primaryBpm ? buildUniformBeatTimes(songDuration, primaryBpm, offset) : [];
    updateConfig({
      tempoMap: map,
      bpm: primaryBpm,
      beatTimes,
      barTimes: getBarTimes(beatTimes, config.meter),
    });
  }, [config.beatOffset, config.bpm, config.meter, duration, updateConfig]);

  const openVideoFile = useCallback((file: File, videoIdentity: VideoIdentity) => {
    if (videoUrl) URL.revokeObjectURL(videoUrl);
    setVideoUrl(URL.createObjectURL(file));
    setIdentity(videoIdentity);
    setConfig(loadConfig(videoIdentity.key, videoIdentity.key.replace("choreo-viewer:v1:", "eightcount:v1:")));
    setDuration(0);
    setCurrentTime(0);
    setVideoAspect(null);
    loopSeekPendingRef.current = false;
    lastReportedTimeRef.current = 0;
    setIsPlaying(false);
    setAnalysisMessage("");
    setError("");
    analysisAbortRef.current?.abort();
    analysisAbortRef.current = null;
    setAnalyzing(false);
    try {
      localStorage.setItem(LAST_VIDEO_KEY, videoIdentity.key);
    } catch {
      // Restoring the last video is optional; playback works without it.
    }
  }, [videoUrl]);

  useEffect(() => {
    restoreVideoRef.current = openVideoFile;
  }, [openVideoFile]);

  const persistOffline = useCallback(async (id: string, name: string, file: File) => {
    if (!isOfflineStorageSupported()) return;
    if (offlineIdsRef.current.has(id) || savingIdsRef.current.has(id)) return;
    savingIdsRef.current.add(id);
    setSavingIds(new Set(savingIdsRef.current));
    try {
      await requestPersistentStorage();
      await saveOfflineVideo(id, name, file, (fraction) => {
        const percent = Math.round(fraction * 100);
        setSaveProgress((previous) => previous[id] === percent ? previous : { ...previous, [id]: percent });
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
  }, [refreshStorageSummary, showOfflineNotice]);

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
    try {
      await saveVideo(entry);
    } catch {
      // The in-session library still works if IndexedDB or handle storage is unavailable.
    }
    return entry;
  }, []);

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
      let videoIdentity: VideoIdentity;
      try {
        videoIdentity = await identifyVideo(file);
      } catch {
        videoIdentity = {
          key: `choreo-viewer:v1:${file.name}:${file.size}:${file.lastModified}`,
          name: file.name,
          size: file.size,
          modifiedAt: file.lastModified,
        };
      }
      await rememberVideo(file, videoIdentity, handle);
      if (index === 0) openVideoFile(file, videoIdentity);
      void persistOffline(videoIdentity.key, file.name, file);
    }
    setLibraryOpen(false);
  }, [openVideoFile, persistOffline, rememberVideo]);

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
  }, [addVideoFiles]);

  const toggleSelfie = useCallback(async () => {
    if (cameraStreamRef.current) {
      cameraStreamRef.current.getTracks().forEach((track) => track.stop());
      cameraStreamRef.current = null;
      setSelfieEnabled(false);
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setError("Camera access is unavailable in this browser.");
      return;
    }
    try {
      cameraStreamRef.current = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user" },
        audio: false,
      });
      setError("");
      setSelfieEnabled(true);
    } catch {
      setError("Camera access was denied or unavailable.");
    }
  }, []);

  const openSavedVideo = useCallback(async (entry: SavedVideo) => {
    const sessionFile = sessionFilesRef.current.get(entry.id);
    const videoIdentity = {
      key: entry.id,
      name: entry.name,
      size: entry.size,
      modifiedAt: entry.modifiedAt,
    };
    if (sessionFile) {
      openVideoFile(sessionFile, videoIdentity);
      setLibraryOpen(false);
      return;
    }
    if (entry.handle) {
      try {
        const permissionedHandle = entry.handle as FileSystemFileHandle & {
          requestPermission?: (descriptor: { mode: "read" }) => Promise<PermissionState>;
          queryPermission?: (descriptor: { mode: "read" }) => Promise<PermissionState>;
        };
        const permission = permissionedHandle.requestPermission
          ? await permissionedHandle.requestPermission({ mode: "read" })
          : permissionedHandle.queryPermission
            ? await permissionedHandle.queryPermission({ mode: "read" })
            : "granted";
        if (permission === "granted") {
          const file = await entry.handle.getFile();
          const currentIdentity = await identifyVideo(file);
          await rememberVideo(file, currentIdentity, entry.handle);
          openVideoFile(file, currentIdentity);
          setLibraryOpen(false);
          return;
        }
      } catch {
        // If the handle expired, fall through to the platform's file picker.
      }
    }
    const offlineFile = await readOfflineVideo(entry.id, entry.name);
    if (offlineFile) {
      sessionFilesRef.current.set(entry.id, offlineFile);
      const refreshed: SavedVideo = { ...entry, lastOpenedAt: Date.now() };
      const nextLibrary = [refreshed, ...libraryRef.current.filter((saved) => saved.id !== entry.id)]
        .sort((left, right) => right.lastOpenedAt - left.lastOpenedAt);
      libraryRef.current = nextLibrary;
      setSavedVideos(nextLibrary);
      try {
        await saveVideo(refreshed);
      } catch {
        // The offline copy still opens even if the library record cannot be updated.
      }
      openVideoFile(offlineFile, videoIdentity);
      setLibraryOpen(false);
      return;
    }
    setLibraryOpen(false);
    pickerRef.current?.click();
  }, [openVideoFile, rememberVideo]);

  const forgetVideo = useCallback(async (id: string) => {
    const entry = libraryRef.current.find((saved) => saved.id === id);
    const next = libraryRef.current.filter((saved) => saved.id !== id);
    libraryRef.current = next;
    setSavedVideos(next);
    sessionFilesRef.current.delete(id);
    try {
      await removeSavedVideo(id);
    } catch {
      // Removing a browser-library entry does not affect the current video.
    }
    if (entry) await removeOfflineVideo(id, entry.name);
    offlineIdsRef.current.delete(id);
    setOfflineIds(new Set(offlineIdsRef.current));
    void refreshStorageSummary();
    try {
      if (localStorage.getItem(LAST_VIDEO_KEY) === id) localStorage.removeItem(LAST_VIDEO_KEY);
    } catch {
      // Nothing else to clean up when storage is unavailable.
    }
  }, [refreshStorageSummary]);

  const setPlaybackSpeed = useCallback((nextSpeed: number) => {
    setSpeed(nextSpeed);
    if (videoRef.current) videoRef.current.playbackRate = nextSpeed;
  }, []);

  const seekByCounts = useCallback((counts: number) => {
    if (!videoRef.current || !beatDuration) return;
    const barsToMove = counts / config.meter;
    const mappedBarTime = Number.isInteger(barsToMove)
      ? moveOnBarMap(config.barTimes, videoRef.current.currentTime, barsToMove)
      : null;
    if (mappedBarTime !== null) {
      videoRef.current.currentTime = mappedBarTime;
      setCurrentTime(mappedBarTime);
      return;
    }
    const alignedBar = snapToBar(videoRef.current.currentTime, config.bpm, config.beatOffset, config.barTimes, config.meter);
    const nextTime = Math.min(duration, Math.max(0, alignedBar + barsToMove * barDuration));
    videoRef.current.currentTime = nextTime;
    setCurrentTime(nextTime);
  }, [barDuration, beatDuration, config.barTimes, config.beatOffset, config.bpm, config.meter, duration]);

  const togglePlayback = useCallback(async () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      try {
        await video.play();
        setIsPlaying(true);
      } catch {
        setError("This video could not be played in your browser.");
      }
    } else {
      video.pause();
      setIsPlaying(false);
    }
  }, []);

  const cancelAnalysis = useCallback(() => {
    analysisAbortRef.current?.abort();
    analysisAbortRef.current = null;
    setAnalyzing(false);
  }, []);

  const startBeatAnalysis = useCallback(async () => {
    const video = videoRef.current;
    if (!video || !videoUrl) return;
    analysisAbortRef.current?.abort();
    const controller = new AbortController();
    analysisAbortRef.current = controller;
    setAnalyzing(true);
    setAnalysisMessage("Analyzing 0%");
    const songDuration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : duration;
    try {
      const result = await analyzeTempo(
        { url: video.currentSrc || video.src || videoUrl, duration: songDuration },
        {
          onProgress: (fraction) => {
            if (controller.signal.aborted) return;
            const percent = Math.round(Math.max(0, Math.min(1, fraction)) * 100);
            setAnalysisMessage(`Analyzing ${percent}%`);
          },
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (!result) {
        setAnalysisMessage("No clear pulse — enter BPM manually");
        return;
      }
      const map = normalizeTempoMap(result.segments);
      if (map.length === 0) {
        setAnalysisMessage("No clear pulse — enter BPM manually");
        return;
      }
      const primaryBpm = map[0].bpm;
      const offset = result.firstSignalAt ?? 0;
      const beatTimes = result.beatTimes.length > 0
        ? result.beatTimes
        : buildBeatTimes(map, songDuration, offset);
      setConfig((previous) => ({
        ...previous,
        tempoMap: map,
        bpm: primaryBpm,
        beatTimes,
        barTimes: getBarTimes(beatTimes, previous.meter),
        beatOffset: offset,
      }));
      setAnalysisMessage(map.length > 1
        ? `Detected ${formatBpm(primaryBpm)} BPM · ${map.length} tempo changes`
        : `Detected ${formatBpm(primaryBpm)} BPM`);
    } catch {
      if (controller.signal.aborted) return;
      setAnalysisMessage("Audio analysis failed.");
    } finally {
      if (analysisAbortRef.current === controller) {
        analysisAbortRef.current = null;
        setAnalyzing(false);
      }
    }
  }, [duration, videoUrl]);

  const markLoopStart = useCallback(() => {
    const start = snapToBar(currentTime, config.bpm, config.beatOffset, config.barTimes, config.meter);
    const defaultEnd = mappedBarEnd(config.barTimes, start, bars) ?? start + Math.max(barDuration, bars * barDuration);
    updateConfig({ loopStart: start, loopEnd: Math.min(duration || defaultEnd, defaultEnd) });
  }, [bars, barDuration, config.beatOffset, config.barTimes, config.bpm, config.meter, currentTime, duration, updateConfig]);

  const markLoopEnd = useCallback(() => {
    const end = snapToBar(currentTime, config.bpm, config.beatOffset, config.barTimes, config.meter);
    const minimumLength = barDuration || 0.1;
    const safeEnd = Math.max(minimumLength, end);
    const mappedStart = mappedBarStart(config.barTimes, safeEnd, bars);
    const start = config.loopStart ?? mappedStart ?? Math.max(0, safeEnd - bars * barDuration);
    updateConfig({ loopStart: Math.max(0, Math.min(start, safeEnd - minimumLength)), loopEnd: safeEnd });
  }, [bars, barDuration, config.beatOffset, config.barTimes, config.bpm, config.loopStart, config.meter, currentTime, updateConfig]);

  const changeBarCount = useCallback((nextBars: number) => {
    setBars(nextBars);
    if (config.loopStart !== null) {
      const mappedEnd = mappedBarEnd(config.barTimes, config.loopStart, nextBars);
      const loopEnd = mappedEnd ?? config.loopStart + nextBars * barDuration;
      updateConfig({ loopEnd: Math.min(duration || Infinity, loopEnd) });
    }
  }, [barDuration, config.barTimes, config.loopStart, duration, updateConfig]);

  const seekTo = useCallback((time: number) => {
    if (videoRef.current) videoRef.current.currentTime = time;
    lastReportedTimeRef.current = time;
    setCurrentTime(time);
  }, []);

  const toggleFullscreen = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    const doc = document as Document & { webkitFullscreenElement?: Element; webkitExitFullscreen?: () => void };
    const webkitVideo = video as HTMLVideoElement & { webkitEnterFullscreen?: () => void };
    if (document.fullscreenElement || doc.webkitFullscreenElement) {
      if (doc.webkitExitFullscreen) doc.webkitExitFullscreen();
      else void document.exitFullscreen?.();
      return;
    }
    const target = video.parentElement ?? video;
    if (target.requestFullscreen) {
      void target.requestFullscreen().catch(() => webkitVideo.webkitEnterFullscreen?.());
    } else {
      webkitVideo.webkitEnterFullscreen?.();
    }
  }, []);

  const togglePip = useCallback(async () => {
    const video = videoRef.current as (HTMLVideoElement & { requestPictureInPicture?: () => Promise<unknown> }) | null;
    if (!video?.requestPictureInPicture) return;
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await video.requestPictureInPicture();
    } catch {
      setError("Picture in Picture isn't available for this video.");
    }
  }, []);

  const changeMeter = useCallback((meter: 3 | 4) => {
    updateConfig({ meter, barTimes: getBarTimes(config.beatTimes, meter) });
  }, [config.beatTimes, updateConfig]);

  const saveSection = useCallback(() => {
    if (config.loopStart === null || config.loopEnd === null || !config.bpm) return;
    const startBeat = config.beatTimes.length > 0
      ? Math.max(0, nearestIndex(config.beatTimes, config.loopStart))
      : getBeatIndexAtTime(config.loopStart, config.beatOffset, config.bpm);
    const endBeat = config.beatTimes.length > 0
      ? Math.max(0, nearestIndex(config.beatTimes, config.loopEnd))
      : getBeatIndexAtTime(config.loopEnd, config.beatOffset, config.bpm);
    if (endBeat <= startBeat) return;
    const id = typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random()}`;
    const savedLoops = [...config.savedLoops, { id, startBeat, endBeat }].sort(compareSavedLoops);
    updateConfig({ savedLoops });
  }, [config.beatOffset, config.beatTimes, config.bpm, config.loopEnd, config.loopStart, config.savedLoops, updateConfig]);

  const loadSection = useCallback((section: SavedLoop) => {
    if (!config.bpm) return;
    const start = beatIndexToTime(section.startBeat, config.beatTimes, config.beatOffset, config.bpm);
    const end = beatIndexToTime(section.endBeat, config.beatTimes, config.beatOffset, config.bpm);
    const loopStart = Math.max(0, duration > 0 ? Math.min(duration, start) : start);
    const loopEnd = Math.max(loopStart + 0.1, duration > 0 ? Math.min(duration, end) : end);
    updateConfig({ loopStart, loopEnd });
    setBars(Math.max(1, Math.round((section.endBeat - section.startBeat) / config.meter)));
    seekTo(loopStart);
  }, [config.beatOffset, config.beatTimes, config.bpm, config.meter, duration, seekTo, updateConfig]);

  const deleteSection = useCallback((id: string) => {
    updateConfig({ savedLoops: config.savedLoops.filter((section) => section.id !== id) });
  }, [config.savedLoops, updateConfig]);

  const changeBeatOffset = useCallback((delta: number) => {
    const nextOffset = Math.max(0, config.beatOffset + delta);
    const appliedDelta = nextOffset - config.beatOffset;
    const songDuration = videoRef.current?.duration || duration;
    const beatTimes = config.tempoMap.length > 0
      ? buildBeatTimes(config.tempoMap, songDuration, nextOffset)
      : config.beatTimes.length
        ? shiftBeatTimes(config.beatTimes, appliedDelta)
        : config.bpm ? buildUniformBeatTimes(songDuration, config.bpm, nextOffset) : [];
    updateConfig({
      beatOffset: nextOffset,
      beatTimes,
      barTimes: getBarTimes(beatTimes, config.meter),
    });
  }, [config.beatOffset, config.beatTimes, config.bpm, config.meter, config.tempoMap, duration, updateConfig]);

  const saveManualBpm = useCallback(() => {
    if (bpmInput === "") {
      if (config.bpm === null) return;
      cancelAnalysis();
      updateConfig({ bpm: null, beatTimes: [], barTimes: [], tempoMap: [] });
      return;
    }
    const value = Number(bpmInput);
    if (!Number.isFinite(value)) return;
    if (value === config.bpm && config.beatTimes.length > 0) return;
    const bpm = Math.max(30, Math.min(300, Math.round(value)));
    if (bpm !== value) setAnalysisMessage(`Tempo is kept between 30 and 300 BPM — using ${bpm}.`);
    cancelAnalysis();
    const songDuration = videoRef.current?.duration || duration;
    if (config.tempoMap.length > 0) {
      const map = normalizeTempoMap(setTempoAt(config.tempoMap, 0, bpm));
      const beatTimes = buildBeatTimes(map, songDuration, config.beatOffset);
      updateConfig({
        tempoMap: map,
        bpm: map[0]?.bpm ?? bpm,
        beatTimes,
        barTimes: getBarTimes(beatTimes, config.meter),
      });
      return;
    }
    const beatTimes = buildUniformBeatTimes(songDuration, bpm, config.beatOffset);
    updateConfig({ bpm, beatTimes, barTimes: getBarTimes(beatTimes, config.meter) });
  }, [bpmInput, cancelAnalysis, config.beatOffset, config.beatTimes.length, config.bpm, config.meter, config.tempoMap, duration, updateConfig]);

  const addTempoChange = useCallback((time: number, bpm: number) => {
    const base = config.tempoMap.length > 0
      ? config.tempoMap
      : config.bpm ? [{ startTime: 0, bpm: config.bpm }] : [];
    const next = base.length === 0 ? [{ startTime: 0, bpm }] : setTempoAt(base, time, bpm);
    applyTempoMap(next);
  }, [applyTempoMap, config.bpm, config.tempoMap]);

  const editTempoChange = useCallback((index: number, bpm: number) => {
    const segment = config.tempoMap[index];
    if (!segment) return;
    applyTempoMap(setTempoAt(config.tempoMap, segment.startTime, bpm));
  }, [applyTempoMap, config.tempoMap]);

  const deleteTempoChange = useCallback((index: number) => {
    if (index <= 0) return;
    applyTempoMap(removeTempoAt(config.tempoMap, index));
  }, [applyTempoMap, config.tempoMap]);

  const clearLoop = useCallback(() => updateConfig({ loopStart: null, loopEnd: null }), [updateConfig]);

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="wordmark" href="#top">CHOREO</a>
        <div className="topbar-title">{identity?.name ?? ""}</div>
        <div className="header-actions">
          <button className={`text-button selfie-button ${selfieEnabled ? "active" : ""}`} aria-label={selfieEnabled ? "Close selfie camera" : "Open selfie camera"} aria-pressed={selfieEnabled} onClick={() => void toggleSelfie()}><SelfieIcon /><span>Selfie</span></button>
          {videoUrl && <button className={`text-button mirror-button ${config.mirrored ? "active" : ""}`} aria-label="Mirror choreography video" title="Mirror" aria-pressed={config.mirrored} onClick={() => updateConfig({ mirrored: !config.mirrored })}><MirrorIcon /><span>Mirror</span></button>}
          <button ref={libraryTriggerRef} className="text-button library-trigger" aria-label="Songs" aria-expanded={libraryOpen} aria-haspopup="true" onClick={() => setLibraryOpen((open) => !open)}><LibraryIcon /><span>Songs</span> <span className="menu-chevron">▾</span></button>
          <button className="text-button open-video-button" aria-label="Open video" onClick={() => void openPicker()}><UploadIcon /><span>Open video</span></button>
          {libraryOpen && <div ref={libraryMenuRef} className="video-library-menu" role="menu" aria-label="Song library">
            <button className="library-add" role="menuitem" onClick={() => void openPicker()}><UploadIcon /> Add videos</button>
            <div className="library-divider" />
            {savedVideos.length === 0 ? <span className="library-empty">No saved videos</span> : savedVideos.map((entry) => <div className="library-row" key={entry.id}>
              <button className="library-entry" role="menuitem" title={entry.name} onClick={() => void openSavedVideo(entry)}>{entry.name}</button>
              {savingIds.has(entry.id) ? <span className="library-badge saving">Saving {saveProgress[entry.id] !== undefined ? `${saveProgress[entry.id]}%` : "…"}</span> : offlineIds.has(entry.id) ? <span className="library-badge">Offline</span> : null}
              <button
                className={`library-remove ${pendingSongDelete === entry.id ? "confirming" : ""}`}
                aria-label={pendingSongDelete === entry.id ? `Confirm removing ${entry.name} from songs` : `Remove ${entry.name} from songs`}
                onBlur={() => setPendingSongDelete((current) => current === entry.id ? null : current)}
                onClick={() => {
                  if (pendingSongDelete === entry.id) {
                    setPendingSongDelete(null);
                    void forgetVideo(entry.id);
                  } else {
                    setPendingSongDelete(entry.id);
                  }
                }}
              >{pendingSongDelete === entry.id ? "Delete?" : "×"}</button>
            </div>)}
            {offlineSupported && <p className="library-notice">
              <strong>Keep your own copy.</strong> Offline copies live in this browser only and iPad may clear them to free space. Keep each video in Photos or Files.
              {storageSummary && <span className="library-storage">{storageSummary}</span>}
            </p>}
          </div>}
        </div>
        <input ref={pickerRef} className="visually-hidden" type="file" accept="video/*" multiple onChange={handleFileSelection} />
      </header>

      <div className="workspace" id="top">
        <section className="practice-column" aria-label="Video practice player">
          {offlineNotice && <div className="offline-notice" role="status">
            <span>{offlineNotice}</span>
            <button aria-label="Dismiss offline notice" onClick={dismissOfflineNotice}>×</button>
          </div>}
          <div className={`video-stage ${selfieEnabled ? "with-selfie" : ""}`}>
            <div
              className={`video-frame ${videoUrl ? "has-video" : ""} ${videoAspect ? "has-aspect" : ""}`}
              style={videoAspect ? { aspectRatio: String(videoAspect), maxWidth: `calc(var(--stage-max-h, 70svh) * ${videoAspect})` } : undefined}
            >
              {videoUrl ? (
                <video
                  ref={videoRef}
                  className={config.mirrored ? "is-mirrored" : ""}
                  src={videoUrl}
                  aria-label={identity?.name ? `Choreography video: ${identity.name}` : "Choreography video"}
                  playsInline
                  preload="metadata"
                  onClick={() => void togglePlayback()}
                  onPlay={() => setIsPlaying(true)}
                  onPause={() => setIsPlaying(false)}
                  onEnded={() => setIsPlaying(false)}
                />
              ) : <WelcomeCard onChoose={() => void openPicker()} hasSongs={savedVideos.length > 0} onSongs={() => setLibraryOpen(true)} />}
            </div>
            {selfieEnabled && <div className="selfie-frame">
              <video ref={selfieVideoRef} className="selfie-video" autoPlay muted playsInline aria-label="Selfie camera preview" />
              <span className="selfie-caption">SELFIE</span>
            </div>}
          </div>

          {videoUrl && <LoopEditor
            config={config}
            currentTime={currentTime}
            duration={duration}
            bpm={config.bpm}
            bars={bars}
            barDuration={barDuration}
            enabled
            onBars={changeBarCount}
            onMarkStart={markLoopStart}
            onMarkEnd={markLoopEnd}
            onClear={clearLoop}
            onSeek={seekTo}
            onScrub={seekTo}
            onSaveSection={saveSection}
            onLoadSection={loadSection}
            onDeleteSection={deleteSection}
          />}

          {error && <p className="inline-error" role="alert">{error}</p>}
          {videoUrl && <TransportControls
            speed={speed}
            isPlaying={isPlaying}
            bpm={config.bpm}
            meter={config.meter}
            onSkip={seekByCounts}
            onToggle={togglePlayback}
            onSpeed={setPlaybackSpeed}
            onFullscreen={toggleFullscreen}
            onPip={togglePip}
            showPip={pipSupported}
          />}
        </section>

        <aside className="tools-column" aria-label="Practice tools">
          <div className="panel beat-panel">
            <div className="tempo-display">
              <label className="tempo-input-wrap"><span>BPM</span><input aria-label="Tempo in beats per minute" type="number" inputMode="numeric" enterKeyHint="done" min="30" max="300" value={bpmInput} placeholder="—" onChange={(event) => setBpmInput(event.target.value)} onBlur={saveManualBpm} onKeyDown={(event) => { if (event.key === "Enter") { event.currentTarget.blur(); } }} /></label>
              <button className={`analyze-button ${analyzing ? "is-listening" : ""}`} onClick={() => {
                if (analyzing) {
                  cancelAnalysis();
                  setAnalysisMessage("");
                  return;
                }
                void startBeatAnalysis();
              }} disabled={!videoUrl || duration === 0}>
                <PulseIcon /> {analyzing ? "Stop" : "Detect"}
              </button>
            </div>
            <div className="tempo-now-row">
              <span>NOW · {formatTime(currentTime)}</span>
              <strong>{currentBpm ? `${formatBpm(currentBpm)} BPM` : "—"}</strong>
            </div>
            {analysisMessage && <p className="analysis-status" role="status">{analysisMessage}</p>}
            {config.bpm && <div className="offset-row">
              <span>OFFSET</span>
              <span className="offset-value">{formatPreciseTime(config.beatOffset)}</span>
              <button aria-label="Move beat offset earlier" onClick={() => changeBeatOffset(-beatDuration / 4)}>−</button>
              <button aria-label="Move beat offset later" onClick={() => changeBeatOffset(beatDuration / 4)}>+</button>
            </div>}
            <div className="meter-row">
              <span>METER</span>
              <div className="segmented-control" role="group" aria-label="Time signature">
                <button className={config.meter === 4 ? "selected" : ""} aria-pressed={config.meter === 4} onClick={() => changeMeter(4)}>4/4</button>
                <button className={config.meter === 3 ? "selected" : ""} aria-pressed={config.meter === 3} onClick={() => changeMeter(3)}>3/4</button>
              </div>
            </div>
            <TempoChanges
              segments={tempoSegments}
              currentTime={currentTime}
              currentBpm={currentBpm}
              disabled={!videoUrl || duration === 0}
              onAdd={addTempoChange}
              onEdit={editTempoChange}
              onDelete={deleteTempoChange}
            />
          </div>

        </aside>
      </div>
    </main>
  );
}

function WelcomeCard({ onChoose, hasSongs, onSongs }: { onChoose: () => void; hasSongs: boolean; onSongs: () => void }) {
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

const TransportControls = memo(function TransportControls(props: TransportProps) {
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

interface LoopEditorProps {
  config: PracticeConfig;
  currentTime: number;
  duration: number;
  bpm: number | null;
  bars: number;
  barDuration: number;
  enabled: boolean;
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

function LoopEditor({ config, currentTime, duration, bpm, bars, barDuration, enabled, onBars, onMarkStart, onMarkEnd, onClear, onSeek, onScrub, onSaveSection, onLoadSection, onDeleteSection }: LoopEditorProps) {
  const loopStart = config.loopStart;
  const loopEnd = config.loopEnd;
  const active = loopStart !== null && loopEnd !== null;
  const savedLoops = useMemo(() => [...config.savedLoops].sort(compareSavedLoops), [config.savedLoops]);
  const [confirmSectionId, setConfirmSectionId] = useState<string | null>(null);
  const ticks = useMemo(() => {
    const barTimes = config.barTimes;
    const stride = Math.max(1, Math.ceil(barTimes.length / MAX_TICK_COUNT));
    return barTimes.filter((_, index) => index % stride === 0);
  }, [config.barTimes]);
  const scrubbingRef = useRef<number | null>(null);
  const commitScrub = () => {
    if (scrubbingRef.current === null) return;
    const value = scrubbingRef.current;
    scrubbingRef.current = null;
    onSeek(snapToBar(value, config.bpm, config.beatOffset, config.barTimes, config.meter));
  };
  return <div className="loop-editor">
    <div className={`loop-track ${active ? "loop-active" : ""}`}>
      <div className="timeline-rail">
        <div className="track-line" />
        <div className="track-ticks">{ticks.map((time, index) => <i key={index} style={{ left: `${duration ? time / duration * 100 : 0}%` }} />)}</div>
        {active && duration > 0 && <div className="loop-region" style={{ left: `${loopStart! / duration * 100}%`, width: `${(loopEnd! - loopStart!) / duration * 100}%` }}><span>A</span><span>B</span></div>}
      </div>
      <input
        className="timeline-seek"
        aria-label="Seek and snap to nearest bar"
        aria-valuetext={`${formatTime(currentTime)} · ${formatMeasureBeat(currentTime, config, bpm)}`}
        type="range"
        min="0"
        max={duration || 1}
        step="0.02"
        value={Math.min(currentTime, duration || 1)}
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
    <div className="loop-controls">
    <div className="bar-select-row">
      <span>LOOP</span>
      <div className="bar-stepper"><button disabled={!enabled || bars <= 1} onClick={() => onBars(Math.max(1, bars - 1))}>−</button><strong>{bars} <small>{bars === 1 ? "bar" : "bars"}</small></strong><button disabled={!enabled} onClick={() => onBars(Math.min(16, bars + 1))}>+</button></div>
    </div>
    <div className="loop-actions"><button className={`mark-button ${active ? "marked" : ""}`} disabled={!enabled} onClick={onMarkStart}><span className="mark-letter">A</span><strong>{active ? formatBarLabel(loopStart, config) : "Set start"}</strong></button><button className={`mark-button ${active ? "marked" : ""}`} disabled={!enabled} onClick={onMarkEnd}><span className="mark-letter mark-b">B</span><strong>{active ? formatBarLabel(loopEnd, config) : "Set end"}</strong></button></div>
    <div className="loop-footer">{active ? <><span><span className="loop-status-dot" />{formatBarLength(loopStart, loopEnd!, config, barDuration)}</span><button onClick={onClear}>Clear</button></> : <span />}</div>
    </div>
    <div className="saved-sections">
      <div className="saved-sections-heading"><span>SECTIONS</span><button disabled={!active || !bpm} onClick={onSaveSection}>Save current loop</button></div>
      {savedLoops.length > 0 ? <ol>
        {savedLoops.map((section, index) => <li key={section.id}>
          <button className="saved-section-load" disabled={!bpm} onClick={() => onLoadSection(section)} aria-label={`Load Section ${index + 1}`}>
            <strong>Section {index + 1}</strong>
            <span>{formatBeatPosition(section.startBeat, config.meter)} – {formatBeatPosition(section.endBeat, config.meter)}</span>
          </button>
          <button
            className={`saved-section-delete ${confirmSectionId === section.id ? "confirming" : ""}`}
            aria-label={confirmSectionId === section.id ? `Confirm deleting Section ${index + 1}` : `Delete Section ${index + 1}`}
            onBlur={() => setConfirmSectionId((current) => current === section.id ? null : current)}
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
    </div>
  </div>;
}

interface TempoChangesProps {
  segments: TempoSegment[];
  currentTime: number;
  currentBpm: number | null;
  disabled: boolean;
  onAdd: (time: number, bpm: number) => void;
  onEdit: (index: number, bpm: number) => void;
  onDelete: (index: number) => void;
}

function parseTempoBpm(value: string): number | null {
  if (value.trim() === "") return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(30, Math.min(300, Math.round(parsed)));
}

function formatBpm(bpm: number): string {
  const rounded = Math.round(bpm * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function TempoChanges({ segments, currentTime, currentBpm, disabled, onAdd, onEdit, onDelete }: TempoChangesProps) {
  const [adding, setAdding] = useState(false);
  const [addBpmInput, setAddBpmInput] = useState("");
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editBpmInput, setEditBpmInput] = useState("");
  const [confirmDeleteIndex, setConfirmDeleteIndex] = useState<number | null>(null);

  useEffect(() => {
    if (editingIndex !== null && editingIndex >= segments.length) setEditingIndex(null);
    if (confirmDeleteIndex !== null && confirmDeleteIndex >= segments.length) setConfirmDeleteIndex(null);
  }, [confirmDeleteIndex, editingIndex, segments.length]);

  const beginAdd = () => {
    setEditingIndex(null);
    setConfirmDeleteIndex(null);
    setAddBpmInput(currentBpm ? formatBpm(currentBpm) : "");
    setAdding(true);
  };

  const submitAdd = () => {
    const bpm = parseTempoBpm(addBpmInput);
    if (bpm === null) return;
    onAdd(currentTime, bpm);
    setAdding(false);
    setAddBpmInput("");
  };

  const beginEdit = (index: number, bpm: number) => {
    setAdding(false);
    setConfirmDeleteIndex(null);
    setEditingIndex(index);
    setEditBpmInput(String(Math.round(bpm)));
  };

  const submitEdit = (index: number) => {
    const bpm = parseTempoBpm(editBpmInput);
    if (bpm === null) return;
    onEdit(index, bpm);
    setEditingIndex(null);
    setEditBpmInput("");
  };

  return <div className="tempo-changes">
    <div className="tempo-changes-heading">
      <span>TEMPO CHANGES</span>
      <button disabled={disabled || adding} onClick={beginAdd}>Add change here</button>
    </div>
    {adding && <div className="tempo-change-add">
      <label>
        <span>At {formatPreciseTime(currentTime)}</span>
        <input
          aria-label="BPM for new tempo change"
          type="number"
          inputMode="numeric"
          enterKeyHint="done"
          min="30"
          max="300"
          value={addBpmInput}
          placeholder="—"
          autoFocus
          onChange={(event) => setAddBpmInput(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter") submitAdd(); }}
        />
      </label>
      <button className="primary" disabled={parseTempoBpm(addBpmInput) === null} onClick={submitAdd}>Add</button>
      <button onClick={() => { setAdding(false); setAddBpmInput(""); }}>Cancel</button>
    </div>}
    {segments.length === 0 ? <p className="tempo-changes-empty">No tempo yet — detect or enter a BPM.</p> : <ol>
      {segments.map((segment, index) => <li key={`${segment.startTime}-${index}`}>
        {editingIndex === index ? <div className="tempo-segment-edit">
          <span className="tempo-segment-time">{formatPreciseTime(segment.startTime)}</span>
          <input
            aria-label={`BPM from ${formatPreciseTime(segment.startTime)}`}
            type="number"
            inputMode="numeric"
            enterKeyHint="done"
            min="30"
            max="300"
            value={editBpmInput}
            autoFocus
            onChange={(event) => setEditBpmInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") submitEdit(index);
              if (event.key === "Escape") setEditingIndex(null);
            }}
          />
          <button className="primary" disabled={parseTempoBpm(editBpmInput) === null} onClick={() => submitEdit(index)}>Save</button>
          <button onClick={() => setEditingIndex(null)}>Cancel</button>
        </div> : <>
          <div className="tempo-segment-info">
            <span className="tempo-segment-time">{formatPreciseTime(segment.startTime)}</span>
            <strong className="tempo-segment-bpm">{formatBpm(segment.bpm)} BPM</strong>
          </div>
          {index > 0 && <button className="tempo-segment-edit-button" aria-label={`Edit tempo from ${formatPreciseTime(segment.startTime)}`} onClick={() => beginEdit(index, segment.bpm)}>Edit</button>}
          {index > 0 && <button
            className={`tempo-segment-delete ${confirmDeleteIndex === index ? "confirming" : ""}`}
            aria-label={confirmDeleteIndex === index ? `Confirm deleting tempo change at ${formatPreciseTime(segment.startTime)}` : `Delete tempo change at ${formatPreciseTime(segment.startTime)}`}
            onBlur={() => setConfirmDeleteIndex((current) => current === index ? null : current)}
            onClick={() => {
              if (confirmDeleteIndex === index) {
                setConfirmDeleteIndex(null);
                onDelete(index);
              } else {
                setConfirmDeleteIndex(index);
              }
            }}
          >{confirmDeleteIndex === index ? "Delete?" : "×"}</button>}
        </>}
      </li>)}
    </ol>}
  </div>;
}

function formatMeasureBeat(time: number, config: PracticeConfig, bpm: number | null): string {
  const beatDuration = bpm ? 60 / bpm : 0;
  if (!beatDuration) return "—";

  let beatIndex: number;
  if (config.beatTimes.length > 0) {
    let low = 0;
    let high = config.beatTimes.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if ((config.beatTimes[middle] ?? Infinity) <= time) low = middle + 1;
      else high = middle;
    }
    beatIndex = Math.max(0, low - 1);
  } else {
    beatIndex = Math.max(0, Math.floor((time - config.beatOffset) / beatDuration));
  }

  const measure = Math.floor(beatIndex / config.meter) + 1;
  const beat = (beatIndex % config.meter) + 1;
  return `M${measure} · B${beat}`;
}

function formatPreciseTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00.000";
  const minutes = Math.floor(seconds / 60);
  const remainder = (seconds % 60).toFixed(3).padStart(6, "0");
  return `${minutes}:${remainder}`;
}

function formatBarLabel(time: number, config: PracticeConfig): string {
  if (config.barTimes.length > 0) {
    const index = nearestIndex(config.barTimes, time);
    return `Bar ${index + 1}`;
  }
  const barDuration = config.bpm ? 60 / config.bpm * config.meter : 0;
  const index = barDuration > 0 ? Math.max(0, Math.round((time - config.beatOffset) / barDuration)) : 0;
  return `Bar ${index + 1}`;
}

function formatBarLength(start: number, end: number, config: PracticeConfig, barDuration: number): string {
  const startIndex = nearestIndex(config.barTimes, start);
  const endIndex = nearestIndex(config.barTimes, end);
  const numberOfBars = startIndex >= 0 && endIndex >= startIndex
    ? endIndex - startIndex
    : barDuration > 0 ? Math.max(1, Math.round((end - start) / barDuration)) : 1;
  return `${numberOfBars} ${numberOfBars === 1 ? "bar" : "bars"}`;
}

function UploadIcon() { return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V4m0 0L7.5 8.5M12 4l4.5 4.5M5 14v5h14v-5" /></svg>; }
function SelfieIcon() { return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7.5h3l1.5-2h7l1.5 2h3v11H4z" /><circle cx="12" cy="13" r="3.5" /></svg>; }
function PlayIcon() { return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8 5 11 7-11 7z" fill="currentColor" stroke="none" /></svg>; }
function PauseIcon() { return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14M16 5v14" /></svg>; }
function PulseIcon() { return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12h4l3-7 4 14 3-7h4" /></svg>; }
function MirrorIcon() { return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v18M4 7h5v10H4zM15 7h5v10h-5z" /></svg>; }
function LibraryIcon() { return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16M4 12h16M4 19h16" /></svg>; }
function SkipIcon({ reverse = false }: { reverse?: boolean }) { return <svg className={reverse ? "reverse-icon" : ""} viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5v14l11-7zM19 5v14"/></svg>; }
function FullscreenIcon() { return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" /></svg>; }
function PipIcon() { return <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="1.5" /><rect x="12" y="12" width="7" height="5" rx="1" /></svg>; }
