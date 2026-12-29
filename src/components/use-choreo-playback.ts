import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";

interface LoopBounds {
  start: number | null;
  end: number | null;
}

interface VideoPlayerInput {
  videoUrl: string | null;
  loopStart: number | null;
  loopEnd: number | null;
  setError: Dispatch<SetStateAction<string>>;
}

interface PlaybackLoopInput {
  videoUrl: string | null;
  isPlaying: boolean;
  videoRef: RefObject<HTMLVideoElement | null>;
  loopBoundsRef: RefObject<LoopBounds>;
  loopSeekPendingRef: RefObject<boolean>;
  lastReportedTimeRef: RefObject<number>;
  setCurrentTime: Dispatch<SetStateAction<number>>;
}

export function usePlaybackLoop(input: PlaybackLoopInput): void {
  const { videoUrl, isPlaying, videoRef, loopBoundsRef, loopSeekPendingRef, lastReportedTimeRef, setCurrentTime } = input;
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
  }, [isPlaying, lastReportedTimeRef, loopBoundsRef, loopSeekPendingRef, setCurrentTime, videoRef, videoUrl]);
}

export function useVideoPlayer(input: VideoPlayerInput) {
  const { videoUrl, loopStart, loopEnd, setError } = input;
  const videoRef = useRef<HTMLVideoElement>(null);
  const loopBoundsRef = useRef<LoopBounds>({ start: null, end: null });
  const loopSeekPendingRef = useRef(false);
  const lastReportedTimeRef = useRef(0);
  const [videoAspect, setVideoAspect] = useState<number | null>(null);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);

  useEffect(() => {
    loopBoundsRef.current = { start: loopStart, end: loopEnd };
  }, [loopEnd, loopStart]);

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
      setError(
        code === 2
          ? "This video could not be loaded — check it is still available, then open it again."
          : "Safari can't play this video format. Try an MP4 (H.264) copy of the file.",
      );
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
  }, [setError, videoUrl]);

  usePlaybackLoop({
    videoUrl,
    isPlaying,
    videoRef,
    loopBoundsRef,
    loopSeekPendingRef,
    lastReportedTimeRef,
    setCurrentTime,
  });

  const seekTo = useCallback((time: number) => {
    if (videoRef.current) videoRef.current.currentTime = time;
    lastReportedTimeRef.current = time;
    setCurrentTime(time);
  }, []);

  return {
    videoRef,
    videoAspect,
    setVideoAspect,
    duration,
    setDuration,
    currentTime,
    setCurrentTime,
    isPlaying,
    setIsPlaying,
    loopSeekPendingRef,
    lastReportedTimeRef,
    seekTo,
  };
}

export function useSelfie(input: { setError: Dispatch<SetStateAction<string>> }) {
  const { setError } = input;
  const selfieVideoRef = useRef<HTMLVideoElement>(null);
  const cameraStreamRef = useRef<MediaStream | null>(null);
  const [selfieEnabled, setSelfieEnabled] = useState(false);

  useEffect(() => {
    const preview = selfieVideoRef.current;
    const stream = cameraStreamRef.current;
    if (!selfieEnabled || !preview || !stream) return;
    preview.srcObject = stream;
    void preview.play().catch(() => setError("Could not start the camera preview."));
    return () => {
      preview.srcObject = null;
    };
  }, [selfieEnabled, setError]);

  useEffect(() => () => {
    cameraStreamRef.current?.getTracks().forEach((track) => track.stop());
    cameraStreamRef.current = null;
  }, []);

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
  }, [setError]);

  return { selfieEnabled, selfieVideoRef, toggleSelfie };
}

export function usePlaybackTransport(input: {
  videoRef: RefObject<HTMLVideoElement | null>;
  setIsPlaying: Dispatch<SetStateAction<boolean>>;
  setError: Dispatch<SetStateAction<string>>;
}) {
  const { videoRef, setIsPlaying, setError } = input;
  const [speed, setSpeed] = useState(1);
  const [pipSupported, setPipSupported] = useState(false);

  useEffect(() => {
    const doc = document as Document & { pictureInPictureEnabled?: boolean };
    setPipSupported(doc.pictureInPictureEnabled === true);
  }, []);

  const setPlaybackSpeed = useCallback((nextSpeed: number) => {
    setSpeed(nextSpeed);
    if (videoRef.current) videoRef.current.playbackRate = nextSpeed;
  }, [videoRef]);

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
  }, [setError, setIsPlaying, videoRef]);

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
  }, [videoRef]);

  const togglePip = useCallback(async () => {
    const video = videoRef.current as (HTMLVideoElement & { requestPictureInPicture?: () => Promise<unknown> }) | null;
    if (!video?.requestPictureInPicture) return;
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await video.requestPictureInPicture();
    } catch {
      setError("Picture in Picture isn't available for this video.");
    }
  }, [setError, videoRef]);

  return { speed, setPlaybackSpeed, togglePlayback, toggleFullscreen, togglePip, pipSupported };
}
