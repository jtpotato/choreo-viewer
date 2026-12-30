import { useRef, useState } from "react";
import type { VideoIdentity } from "@/lib/types";
import {
  useLibraryMenu,
  useLibraryPersistence,
  useLibraryStore,
  useOfflineNotice,
  useOfflineSaving,
  useSavedVideoOpener,
  useVideoImport,
} from "./use-choreo-library";
import {
  useBeatAnalysis,
  useLoopActions,
  useManualBpm,
  useOpenVideoFile,
  usePracticeConfig,
  useSectionActions,
  useTempoDerived,
  useTempoMapActions,
} from "./use-choreo-config";
import { useChoreoLyrics } from "./use-choreo-lyrics";
import { usePlaybackTransport, useSelfie, useVideoPlayer } from "./use-choreo-playback";

export function useChoreoController() {
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [identity, setIdentity] = useState<VideoIdentity | null>(null);
  const [error, setError] = useState("");
  const pickerRef = useRef<HTMLInputElement>(null);

  const offline = useOfflineNotice();
  const menu = useLibraryMenu();
  const practice = usePracticeConfig(identity);
  const playback = useVideoPlayer({ videoUrl, loopStart: practice.config.loopStart, loopEnd: practice.config.loopEnd, setError });
  const derived = useTempoDerived(practice.config, playback.currentTime);
  const selfie = useSelfie({ setError });
  const transport = usePlaybackTransport({ videoRef: playback.videoRef, setIsPlaying: playback.setIsPlaying, setError });
  const analysis = useBeatAnalysis({ videoRef: playback.videoRef, videoUrl, duration: playback.duration, setConfig: practice.setConfig });
  const { openVideoFile, clearVideo } = useOpenVideoFile({
    videoUrl, videoRef: playback.videoRef, setVideoUrl, setIdentity, setConfig: practice.setConfig,
    setDuration: playback.setDuration, setCurrentTime: playback.setCurrentTime, setVideoAspect: playback.setVideoAspect,
    loopSeekPendingRef: playback.loopSeekPendingRef, lastReportedTimeRef: playback.lastReportedTimeRef,
    setIsPlaying: playback.setIsPlaying, setAnalysisMessage: analysis.setAnalysisMessage,
    setAnalyzing: analysis.setAnalyzing, analysisAbortRef: analysis.analysisAbortRef, setError,
  });
  const library = useLibraryStore({ openVideoFile, showOfflineNotice: offline.showOfflineNotice });
  const saving = useOfflineSaving({ store: library, setOfflineNotice: offline.setOfflineNotice, showOfflineNotice: offline.showOfflineNotice });
  const persistence = useLibraryPersistence(library, { id: identity?.key ?? null, clearVideo });
  const openSavedVideo = useSavedVideoOpener({ store: library, openVideoFile, rememberVideo: persistence.rememberVideo, setLibraryOpen: menu.setLibraryOpen, pickerRef });
  const importer = useVideoImport({
    openVideoFile, rememberVideo: persistence.rememberVideo, persistOffline: saving.persistOffline,
    setLibraryOpen: menu.setLibraryOpen, setError, pickerRef,
  });
  const tempo = useTempoMapActions({ config: practice.config, updateConfig: practice.updateConfig, duration: playback.duration, videoRef: playback.videoRef });
  const saveManualBpm = useManualBpm({
    bpmInput: practice.bpmInput, config: practice.config, updateConfig: practice.updateConfig,
    duration: playback.duration, videoRef: playback.videoRef,
    setAnalysisMessage: analysis.setAnalysisMessage, cancelAnalysis: analysis.cancelAnalysis,
  });
  const loop = useLoopActions({
    config: practice.config, updateConfig: practice.updateConfig, bars: practice.bars, setBars: practice.setBars,
    barDuration: derived.barDuration, beatDuration: derived.beatDuration, currentTime: playback.currentTime,
    duration: playback.duration, videoRef: playback.videoRef, setCurrentTime: playback.setCurrentTime,
  });
  const sections = useSectionActions({
    config: practice.config, updateConfig: practice.updateConfig, setBars: practice.setBars,
    duration: playback.duration, seekTo: playback.seekTo,
  });
  const lyrics = useChoreoLyrics({ identity, duration: playback.duration });

  return {
    videoUrl, identity, error, pickerRef, offline, menu, practice, derived, playback, selfie,
    transport, analysis, library, persistence, openSavedVideo, importer, tempo, saveManualBpm, loop, sections, lyrics,
  };
}

export type ChoreoController = ReturnType<typeof useChoreoController>;
