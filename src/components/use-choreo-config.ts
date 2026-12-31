import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { analyzeTempo, type TempoAnalysis } from "@/lib/tempo-analysis";
import { loadConfig, saveConfig } from "@/lib/config-store";
import {
  beatIndexToTime,
  bpmAt,
  buildBeatTimes,
  buildUniformBeatTimes,
  compareSavedLoops,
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
  DEFAULT_CONFIG,
  type PracticeConfig,
  type SavedLoop,
  type TempoSegment,
  type VideoIdentity,
} from "@/lib/types";
import { formatBpm } from "./choreo-format";
import { writeLastVideoKey } from "./use-choreo-library";

export function usePracticeConfig(identity: VideoIdentity | null) {
  const [config, setConfig] = useState<PracticeConfig>(DEFAULT_CONFIG);
  const [bpmInput, setBpmInput] = useState("");
  const [bars, setBars] = useState(4);
  const updateConfig = useCallback((updates: Partial<PracticeConfig>) => {
    setConfig((previous) => ({ ...previous, ...updates }));
  }, []);
  useEffect(() => {
    if (identity) saveConfig(identity.key, config);
  }, [config, identity]);
  useEffect(() => {
    setBpmInput(config.bpm?.toString() ?? "");
  }, [config.bpm]);
  return { config, setConfig, updateConfig, bpmInput, setBpmInput, bars, setBars };
}

export function useTempoDerived(config: PracticeConfig, currentTime: number) {
  const beatDuration = useMemo(() => (config.bpm ? 60 / config.bpm : 0), [config.bpm]);
  const barDuration = beatDuration * config.meter;
  const currentBpm = useMemo(
    () => bpmAt(config.tempoMap, currentTime, config.bpm),
    [config.bpm, config.tempoMap, currentTime],
  );
  const tempoSegments = useMemo<TempoSegment[]>(() => {
    if (config.tempoMap.length > 0) return config.tempoMap;
    return config.bpm ? [{ startTime: 0, bpm: config.bpm }] : [];
  }, [config.bpm, config.tempoMap]);
  return { beatDuration, barDuration, currentBpm, tempoSegments };
}

function applyAnalysisResult(
  result: TempoAnalysis | null,
  songDuration: number,
  setConfig: Dispatch<SetStateAction<PracticeConfig>>,
  setAnalysisMessage: Dispatch<SetStateAction<string>>,
): void {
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
  setAnalysisMessage(
    map.length > 1
      ? `Detected ${formatBpm(primaryBpm)} BPM · ${map.length} tempo changes`
      : `Detected ${formatBpm(primaryBpm)} BPM`,
  );
}

export function useBeatAnalysis(input: {
  videoRef: RefObject<HTMLVideoElement | null>;
  videoUrl: string | null;
  duration: number;
  setConfig: Dispatch<SetStateAction<PracticeConfig>>;
}) {
  const { videoRef, videoUrl, duration, setConfig } = input;
  const analysisAbortRef = useRef<AbortController | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [analysisMessage, setAnalysisMessage] = useState("");

  useEffect(() => () => {
    analysisAbortRef.current?.abort();
    analysisAbortRef.current = null;
  }, [videoUrl]);

  useEffect(() => () => {
    analysisAbortRef.current?.abort();
    analysisAbortRef.current = null;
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
      applyAnalysisResult(result, songDuration, setConfig, setAnalysisMessage);
    } catch {
      if (!controller.signal.aborted) setAnalysisMessage("Audio analysis failed.");
    } finally {
      if (analysisAbortRef.current === controller) {
        analysisAbortRef.current = null;
        setAnalyzing(false);
      }
    }
  }, [duration, setConfig, videoRef, videoUrl]);

  return { analyzing, analysisMessage, setAnalysisMessage, analysisAbortRef, setAnalyzing, cancelAnalysis, startBeatAnalysis };
}

export function useOpenVideoFile(input: {
  videoUrl: string | null;
  videoRef: RefObject<HTMLVideoElement | null>;
  setVideoUrl: Dispatch<SetStateAction<string | null>>;
  setIdentity: Dispatch<SetStateAction<VideoIdentity | null>>;
  setConfig: Dispatch<SetStateAction<PracticeConfig>>;
  setDuration: Dispatch<SetStateAction<number>>;
  setCurrentTime: Dispatch<SetStateAction<number>>;
  setVideoAspect: Dispatch<SetStateAction<number | null>>;
  loopSeekPendingRef: RefObject<boolean>;
  lastReportedTimeRef: RefObject<number>;
  setIsPlaying: Dispatch<SetStateAction<boolean>>;
  setAnalysisMessage: Dispatch<SetStateAction<string>>;
  setAnalyzing: Dispatch<SetStateAction<boolean>>;
  analysisAbortRef: RefObject<AbortController | null>;
  setError: Dispatch<SetStateAction<string>>;
}) {
  const { videoUrl, videoRef, setVideoUrl, setIdentity, setConfig, setDuration, setCurrentTime, setVideoAspect, loopSeekPendingRef, lastReportedTimeRef, setIsPlaying, setAnalysisMessage, setAnalyzing, analysisAbortRef, setError } = input;
  const pendingUrlRef = useRef<string | null>(null);
  useEffect(() => {
    pendingUrlRef.current = null;
  }, [videoUrl]);
  useEffect(() => () => {
    if (videoUrl) URL.revokeObjectURL(videoUrl);
  }, [videoUrl]);
  const openVideoFile = useCallback((file: File, videoIdentity: VideoIdentity) => {
    if (pendingUrlRef.current) URL.revokeObjectURL(pendingUrlRef.current);
    const nextUrl = URL.createObjectURL(file);
    pendingUrlRef.current = nextUrl;
    setVideoUrl(nextUrl);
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
    writeLastVideoKey(videoIdentity.key);
  }, [analysisAbortRef, lastReportedTimeRef, loopSeekPendingRef, setAnalysisMessage, setAnalyzing, setConfig, setCurrentTime, setDuration, setError, setIdentity, setIsPlaying, setVideoAspect, setVideoUrl]);
  const clearVideo = useCallback(() => {
    const video = videoRef.current;
    if (video) {
      video.pause();
      video.removeAttribute("src");
      video.load();
    }
    if (pendingUrlRef.current) {
      URL.revokeObjectURL(pendingUrlRef.current);
      pendingUrlRef.current = null;
    }
    setVideoUrl(null);
    setIdentity(null);
    setConfig(DEFAULT_CONFIG);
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
  }, [analysisAbortRef, lastReportedTimeRef, loopSeekPendingRef, setAnalysisMessage, setAnalyzing, setConfig, setCurrentTime, setDuration, setError, setIdentity, setIsPlaying, setVideoAspect, setVideoUrl, videoRef]);
  return { openVideoFile, clearVideo };
}

export function useTempoMapActions(input: {
  config: PracticeConfig;
  updateConfig: (updates: Partial<PracticeConfig>) => void;
  duration: number;
  videoRef: RefObject<HTMLVideoElement | null>;
}) {
  const { config, updateConfig, duration, videoRef } = input;
  const applyTempoMap = useCallback((segments: TempoSegment[], nextOffset?: number) => {
    const map = normalizeTempoMap(segments);
    const songDuration = videoRef.current?.duration || duration;
    const offset = nextOffset ?? config.beatOffset;
    const primaryBpm = map.length > 0 ? map[0].bpm : config.bpm;
    const beatTimes = map.length > 0
      ? buildBeatTimes(map, songDuration, offset)
      : primaryBpm
        ? buildUniformBeatTimes(songDuration, primaryBpm, offset)
        : [];
    updateConfig({
      tempoMap: map,
      bpm: primaryBpm,
      beatTimes,
      barTimes: getBarTimes(beatTimes, config.meter),
    });
  }, [config.beatOffset, config.bpm, config.meter, duration, updateConfig, videoRef]);

  const changeBeatOffset = useCallback((delta: number) => {
    const nextOffset = Math.max(0, config.beatOffset + delta);
    const appliedDelta = nextOffset - config.beatOffset;
    const songDuration = videoRef.current?.duration || duration;
    const beatTimes = config.tempoMap.length > 0
      ? buildBeatTimes(config.tempoMap, songDuration, nextOffset)
      : config.beatTimes.length
        ? shiftBeatTimes(config.beatTimes, appliedDelta)
        : config.bpm
          ? buildUniformBeatTimes(songDuration, config.bpm, nextOffset)
          : [];
    updateConfig({
      beatOffset: nextOffset,
      beatTimes,
      barTimes: getBarTimes(beatTimes, config.meter),
    });
  }, [config.beatOffset, config.beatTimes, config.bpm, config.meter, config.tempoMap, duration, updateConfig, videoRef]);

  const changeMeter = useCallback((meter: 3 | 4) => {
    updateConfig({ meter, barTimes: getBarTimes(config.beatTimes, meter) });
  }, [config.beatTimes, updateConfig]);

  const addTempoChange = useCallback((time: number, bpm: number) => {
    const base = config.tempoMap.length > 0
      ? config.tempoMap
      : config.bpm
        ? [{ startTime: 0, bpm: config.bpm }]
        : [];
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

  return { applyTempoMap, changeBeatOffset, changeMeter, addTempoChange, editTempoChange, deleteTempoChange };
}

export function useManualBpm(input: {
  bpmInput: string;
  config: PracticeConfig;
  updateConfig: (updates: Partial<PracticeConfig>) => void;
  duration: number;
  videoRef: RefObject<HTMLVideoElement | null>;
  setAnalysisMessage: Dispatch<SetStateAction<string>>;
  cancelAnalysis: () => void;
}) {
  const { bpmInput, config, updateConfig, duration, videoRef, setAnalysisMessage, cancelAnalysis } = input;
  return useCallback(() => {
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
  }, [bpmInput, cancelAnalysis, config.beatOffset, config.beatTimes.length, config.bpm, config.meter, config.tempoMap, duration, setAnalysisMessage, updateConfig, videoRef]);
}

export function useLoopActions(input: {
  config: PracticeConfig;
  updateConfig: (updates: Partial<PracticeConfig>) => void;
  bars: number;
  setBars: Dispatch<SetStateAction<number>>;
  barDuration: number;
  beatDuration: number;
  currentTime: number;
  duration: number;
  videoRef: RefObject<HTMLVideoElement | null>;
  setCurrentTime: Dispatch<SetStateAction<number>>;
}) {
  const { config, updateConfig, bars, setBars, barDuration, beatDuration, currentTime, duration, videoRef, setCurrentTime } = input;

  const markLoopStart = useCallback(() => {
    const start = snapToBar(currentTime, config.bpm, config.beatOffset, { barTimes: config.barTimes, meter: config.meter });
    const defaultEnd = mappedBarEnd(config.barTimes, start, bars) ?? start + Math.max(barDuration, bars * barDuration);
    updateConfig({ loopStart: start, loopEnd: Math.min(duration || defaultEnd, defaultEnd) });
  }, [bars, barDuration, config.beatOffset, config.barTimes, config.bpm, config.meter, currentTime, duration, updateConfig]);

  const markLoopEnd = useCallback(() => {
    const end = snapToBar(currentTime, config.bpm, config.beatOffset, { barTimes: config.barTimes, meter: config.meter });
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
  }, [barDuration, config.barTimes, config.loopStart, duration, setBars, updateConfig]);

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
    const alignedBar = snapToBar(videoRef.current.currentTime, config.bpm, config.beatOffset, { barTimes: config.barTimes, meter: config.meter });
    const nextTime = Math.min(duration, Math.max(0, alignedBar + barsToMove * barDuration));
    videoRef.current.currentTime = nextTime;
    setCurrentTime(nextTime);
  }, [barDuration, beatDuration, config.barTimes, config.beatOffset, config.bpm, config.meter, duration, setCurrentTime, videoRef]);

  const clearLoop = useCallback(() => updateConfig({ loopStart: null, loopEnd: null }), [updateConfig]);

  return { markLoopStart, markLoopEnd, changeBarCount, seekByCounts, clearLoop };
}

export function useSectionActions(input: {
  config: PracticeConfig;
  updateConfig: (updates: Partial<PracticeConfig>) => void;
  setBars: Dispatch<SetStateAction<number>>;
  duration: number;
  seekTo: (time: number) => void;
}) {
  const { config, updateConfig, setBars, duration, seekTo } = input;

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
  }, [config.beatOffset, config.beatTimes, config.bpm, config.meter, duration, seekTo, setBars, updateConfig]);

  const deleteSection = useCallback((id: string) => {
    updateConfig({ savedLoops: config.savedLoops.filter((section) => section.id !== id) });
  }, [config.savedLoops, updateConfig]);

  return { saveSection, loadSection, deleteSection };
}
