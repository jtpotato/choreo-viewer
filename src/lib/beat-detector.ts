export interface BeatDetectorCallbacks {
  onGrid: (bpm: number, beatTimes: number[], firstSignalAt: number | null) => void;
  onProgress: (seconds: number) => void;
  onFailure: (message: string) => void;
  onComplete: (foundTempo: boolean) => void;
}

export interface TempoWindow {
  bpm: number;
  beatTimes: number[];
}

const SAMPLE_INTERVAL_MS = 50;
const ANALYSIS_WINDOW_SECONDS = 9;
const MAX_FRAMES = 600;
const NO_AUDIO_TIMEOUT_SECONDS = 30;
const ESTIMATE_INTERVAL_SECONDS = 2;
const PROGRESS_INTERVAL_MS = 1000;
const MIN_BPM = 60;
const MAX_BPM = 180;
const MIN_WINDOW_FRAMES = 120;
const MIN_AVERAGE_NOVELTY = 0.03;
const MIN_CORRELATION = 0.12;
const MIN_BEATS = 5;

const correlations = new Float64Array(MAX_FRAMES + 1);
const centered = new Float64Array(MAX_FRAMES);

/**
 * Analyzes a silent copy of the selected video; the visible player's audio graph is untouched.
 * Frames live in fixed typed-array ring buffers so the sampling loop allocates nothing per
 * sample and tempo estimation reuses one scratch buffer.
 */
export class BeatDetector {
  private context: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private analysisVideo: HTMLVideoElement | null = null;
  private sourceNode: MediaElementAudioSourceNode | null = null;
  private silentGain: GainNode | null = null;
  private frequencies: Uint8Array<ArrayBuffer> | null = null;
  private previousSpectrum: Uint8Array<ArrayBuffer> | null = null;
  private upperBin = 0;
  private frameTimes = new Float64Array(MAX_FRAMES);
  private frameNovelties = new Float32Array(MAX_FRAMES);
  private windowTimes = new Float64Array(MAX_FRAMES);
  private windowNovelties = new Float32Array(MAX_FRAMES);
  private frameHead = 0;
  private frameCount = 0;
  private rafId = 0;
  private lastSampleAt = 0;
  private lastEstimateAt = 0;
  private lastProgressAt = 0;
  private startedAt = 0;
  private signalSamples = 0;
  private firstSignalAt: number | null = null;
  private listenedSeconds = 0;
  private foundTempo = false;
  private readonly sampleBound: () => void;

  constructor(private readonly callbacks: BeatDetectorCallbacks) {
    this.sampleBound = this.sample.bind(this);
  }

  async start(sourceVideo: HTMLVideoElement): Promise<void> {
    if (typeof window === "undefined" || !("AudioContext" in window)) {
      this.callbacks.onFailure("Audio analysis is unavailable in this browser.");
      return;
    }

    try {
      cancelAnimationFrame(this.rafId);
      this.releaseAnalysisVideo();
      this.context ??= new AudioContext();
      this.analyser = this.context.createAnalyser();
      this.analyser.fftSize = 2048;
      this.analyser.smoothingTimeConstant = 0.15;
      const binCount = this.analyser.frequencyBinCount;
      this.frequencies = new Uint8Array(new ArrayBuffer(binCount));
      this.previousSpectrum = new Uint8Array(new ArrayBuffer(binCount));
      this.upperBin = Math.min(180, Math.floor(binCount * 0.42));
      this.silentGain = this.context.createGain();
      this.silentGain.gain.value = 0;
      this.analyser.connect(this.silentGain);
      this.silentGain.connect(this.context.destination);

      const analysisVideo = document.createElement("video");
      analysisVideo.src = sourceVideo.currentSrc || sourceVideo.src;
      analysisVideo.preload = "auto";
      analysisVideo.playsInline = true;
      analysisVideo.controls = false;
      analysisVideo.disableRemotePlayback = true;
      analysisVideo.disablePictureInPicture = true;
      analysisVideo.setAttribute("aria-hidden", "true");
      Object.assign(analysisVideo.style, {
        position: "fixed",
        left: "-2px",
        top: "-2px",
        width: "1px",
        height: "1px",
        opacity: "0",
        pointerEvents: "none",
      });
      document.body.append(analysisVideo);
      this.analysisVideo = analysisVideo;

      this.sourceNode = this.context.createMediaElementSource(analysisVideo);
      this.sourceNode.connect(this.analyser);
      // This copy reaches the device only through a zero-gain node, so it cannot
      // add a second audible stream beside the native player.
      const contextReady = this.context.resume();
      const silentPlayback = analysisVideo.play();
      await Promise.all([contextReady, silentPlayback]);

      this.startedAt = 0;
      this.lastSampleAt = 0;
      this.lastEstimateAt = 0;
      this.lastProgressAt = 0;
      this.signalSamples = 0;
      this.firstSignalAt = null;
      this.listenedSeconds = 0;
      this.foundTempo = false;
      this.frameHead = 0;
      this.frameCount = 0;
      this.previousSpectrum.fill(0);
      this.sample();
    } catch {
      this.releaseAnalysisVideo();
      this.callbacks.onFailure("Couldn't read audio from this video in the browser.");
    }
  }

  stop(): void {
    cancelAnimationFrame(this.rafId);
    this.releaseAnalysisVideo();
  }

  private sample(): void {
    const video = this.analysisVideo;
    const analyser = this.analyser;
    const frequencies = this.frequencies;
    const previous = this.previousSpectrum;
    if (!video || !analyser || !frequencies || !previous) return;

    const now = performance.now();
    if (now - this.lastProgressAt >= PROGRESS_INTERVAL_MS) {
      this.lastProgressAt = now;
      this.callbacks.onProgress(video.currentTime);
    }

    if (video.ended) {
      this.releaseAnalysisVideo();
      this.callbacks.onComplete(this.foundTempo);
      return;
    }

    if (now - this.lastSampleAt >= SAMPLE_INTERVAL_MS) {
      this.lastSampleAt = now;
      analyser.getByteFrequencyData(frequencies);
      const upperBin = this.upperBin;
      let flux = 0;
      let energy = 0;
      for (let bin = 2; bin < upperBin; bin += 1) {
        const value = frequencies[bin] ?? 0;
        flux += Math.max(0, value - (previous[bin] ?? 0));
        energy += value;
        previous[bin] = value;
      }

      const time = video.currentTime;
      if (energy > 10) {
        this.signalSamples += 1;
        this.firstSignalAt ??= time;
      }
      this.pushFrame(time, energy < 10 ? 0 : flux / (upperBin - 2));
      this.listenedSeconds = time - this.startedAt;

      if (this.listenedSeconds >= NO_AUDIO_TIMEOUT_SECONDS && this.signalSamples < 10) {
        this.releaseAnalysisVideo();
        this.callbacks.onFailure("No audio signal found in this video.");
        return;
      }

      if (this.listenedSeconds >= ANALYSIS_WINDOW_SECONDS && this.listenedSeconds - this.lastEstimateAt >= ESTIMATE_INTERVAL_SECONDS) {
        this.lastEstimateAt = this.listenedSeconds;
        const length = this.snapshotWindow(time);
        const estimate = estimateTempo(this.windowTimes, this.windowNovelties, length);
        if (estimate) {
          this.foundTempo = true;
          this.releaseAnalysisVideo();
          this.callbacks.onGrid(estimate.bpm, estimate.beatTimes, this.firstSignalAt);
          this.callbacks.onComplete(true);
          return;
        }
      }
    }

    this.rafId = requestAnimationFrame(this.sampleBound);
  }

  private pushFrame(time: number, novelty: number): void {
    this.frameTimes[this.frameHead] = time;
    this.frameNovelties[this.frameHead] = novelty;
    this.frameHead = this.frameHead + 1 === MAX_FRAMES ? 0 : this.frameHead + 1;
    if (this.frameCount < MAX_FRAMES) this.frameCount += 1;
  }

  /** Copies frames inside the analysis window, oldest first, into the reusable scratch buffers. */
  private snapshotWindow(currentTime: number): number {
    const oldest = (this.frameHead - this.frameCount + MAX_FRAMES) % MAX_FRAMES;
    let length = 0;
    for (let offset = 0; offset < this.frameCount; offset += 1) {
      const raw = oldest + offset;
      const index = raw >= MAX_FRAMES ? raw - MAX_FRAMES : raw;
      const frameTime = this.frameTimes[index] ?? 0;
      if (currentTime - frameTime <= ANALYSIS_WINDOW_SECONDS) {
        this.windowTimes[length] = frameTime;
        this.windowNovelties[length] = this.frameNovelties[index] ?? 0;
        length += 1;
      }
    }
    return length;
  }

  private releaseAnalysisVideo(): void {
    if (this.sourceNode) {
      this.sourceNode.disconnect();
      this.sourceNode = null;
    }
    if (this.analysisVideo) {
      this.analysisVideo.pause();
      this.analysisVideo.removeAttribute("src");
      this.analysisVideo.load();
      this.analysisVideo.remove();
      this.analysisVideo = null;
    }
    this.analyser?.disconnect();
    this.analyser = null;
    this.silentGain?.disconnect();
    this.silentGain = null;
  }
}

/**
 * Pure tempo estimation over ordered frame samples. `length` frames live at the start of
 * `times`/`novelties`; the beat period is derived from the real sample spacing so display
 * refresh jitter cannot skew the BPM.
 */
export function estimateTempo(times: Float64Array, novelties: Float32Array, length: number): TempoWindow | null {
  if (length < MIN_WINDOW_FRAMES) return null;

  let total = 0;
  for (let index = 0; index < length; index += 1) total += novelties[index] ?? 0;
  const average = total / length;
  if (average < MIN_AVERAGE_NOVELTY) return null;

  const elapsed = (times[length - 1] ?? 0) - (times[0] ?? 0);
  if (elapsed <= 0) return null;
  const sampleRate = (length - 1) / elapsed;
  const minLag = Math.max(1, Math.floor(sampleRate * 60 / MAX_BPM));
  const maxLag = Math.min(length - 1, correlations.length - 1, Math.ceil(sampleRate * 60 / MIN_BPM));

  for (let index = 0; index < length; index += 1) {
    centered[index] = (novelties[index] ?? 0) - average;
  }

  for (let lag = minLag; lag <= maxLag; lag += 1) {
    let product = 0;
    let leftPower = 0;
    let rightPower = 0;
    for (let index = lag; index < length; index += 1) {
      const left = centered[index] ?? 0;
      const right = centered[index - lag] ?? 0;
      product += left * right;
      leftPower += left * left;
      rightPower += right * right;
    }
    correlations[lag] = product / Math.sqrt(Math.max(1, leftPower * rightPower));
  }

  let bestLag = 0;
  let bestBpm = 0;
  let bestScore = 0;
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    const base = correlations[lag] ?? 0;
    const half = Math.round(lag / 2);
    const doubleTempo = half >= minLag && half <= maxLag ? correlations[half] ?? 0 : 0;
    const score = base + doubleTempo * 0.02;
    const bpm = sampleRate * 60 / lag;
    if (score > bestScore + 0.04 || (Math.abs(score - bestScore) <= 0.04 && bpm > bestBpm)) {
      bestScore = score;
      bestLag = lag;
      bestBpm = bpm;
    }
  }

  if (bestLag === 0 || bestScore < MIN_CORRELATION) return null;

  let refinedLag = bestLag;
  if (bestLag > minLag && bestLag < maxLag) {
    const left = correlations[bestLag - 1] ?? 0;
    const center = correlations[bestLag] ?? 0;
    const right = correlations[bestLag + 1] ?? 0;
    const curvature = left - 2 * center + right;
    if (curvature < 0) {
      const delta = 0.5 * (left - right) / curvature;
      if (Math.abs(delta) <= 1) refinedLag = bestLag + delta;
    }
  }

  let strongestPhase = 0;
  let strongestPhaseScore = Number.NEGATIVE_INFINITY;
  for (let phase = 0; phase < bestLag; phase += 1) {
    let score = 0;
    for (let index = phase; index < length; index += bestLag) {
      score += Math.max(0, centered[index] ?? 0);
    }
    if (score > strongestPhaseScore) {
      strongestPhase = phase;
      strongestPhaseScore = score;
    }
  }

  const beatTimes: number[] = [];
  const peakThreshold = Math.max(0.025, average * 0.5);
  for (let index = strongestPhase; index < length; index += bestLag) {
    if ((centered[index] ?? 0) >= peakThreshold) beatTimes.push(times[index] ?? 0);
  }
  if (beatTimes.length < MIN_BEATS) return null;
  return { bpm: Math.round(sampleRate * 60 / refinedLag), beatTimes };
}
