export type {
  TempoAnalysis,
  TempoAnalysisCallbacks,
  TempoSegment,
  TempoSource,
} from "./tempo-analysis";
export {
  analyzeTempo,
  analyzeTempoStreaming,
  analyzeEnvelope,
  computeOnsetEnvelope,
} from "./tempo-analysis";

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

// Poll the spectrum at 20 Hz instead of every display frame: enough time resolution for
// 60-180 BPM beats and 3-6x fewer main-thread wakeups (iPad displays refresh at 60-120 Hz).
const SAMPLE_INTERVAL_MS = 50;
// Only the last 9 s of novelty matters for a tempo estimate.
const ANALYSIS_WINDOW_SECONDS = 9;
// Ring capacity of 12 s so late frames never evict the analysis window.
const MAX_FRAMES = 240;
// First estimate after 6 s (~120 frames), then retry until a tempo is found.
const MIN_ANALYSIS_SECONDS = 6;
// Each estimate costs a few microseconds, so retrying quickly converges sooner.
const ESTIMATE_INTERVAL_SECONDS = 1.5;
// Give up on a silent video after 30 s of playback to tolerate quiet intros.
const NO_AUDIO_TIMEOUT_SECONDS = 30;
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
 * Legacy streaming detector kept for the current viewer until it switches to analyzeTempo.
 * It only listens to a 9 s window of live playback and stops at the first estimate.
 * @deprecated Use analyzeTempo from tempo-analysis.ts for full-song analysis and tempo changes.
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
  private timerId = 0;
  private session = 0;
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

    const session = this.nextSession();
    try {
      const analyser = this.ensureGraph();
      const analysisVideo = this.analysisVideo;
      const context = this.context;
      if (!analysisVideo || !context) return;

      this.startedAt = 0;
      this.lastEstimateAt = 0;
      this.lastProgressAt = 0;
      this.signalSamples = 0;
      this.firstSignalAt = null;
      this.listenedSeconds = 0;
      this.foundTempo = false;
      this.frameHead = 0;
      this.frameCount = 0;
      this.previousSpectrum?.fill(0);
      this.upperBin = Math.min(180, Math.floor(analyser.frequencyBinCount * 0.42));

      analysisVideo.src = sourceVideo.currentSrc || sourceVideo.src;
      // This copy reaches the device only through a zero-gain node, so it cannot
      // add a second audible stream beside the native player.
      const contextReady = context.resume();
      const silentPlayback = analysisVideo.play();
      await Promise.all([contextReady, silentPlayback]);
      if (session !== this.session) return;

      this.timerId = window.setInterval(this.sampleBound, SAMPLE_INTERVAL_MS);
    } catch {
      if (session === this.session) {
        this.releaseRun();
        this.callbacks.onFailure("Couldn't read audio from this video in the browser.");
      }
    }
  }

  stop(): void {
    this.session += 1;
    this.releaseRun();
  }

  /** Releases the hidden media element and audio graph when the viewer unmounts. */
  destroy(): void {
    this.session += 1;
    this.releaseRun();
    this.sourceNode?.disconnect();
    this.sourceNode = null;
    if (this.analysisVideo) {
      this.analysisVideo.remove();
      this.analysisVideo = null;
    }
    this.analyser?.disconnect();
    this.analyser = null;
    this.silentGain?.disconnect();
    this.silentGain = null;
    const context = this.context;
    this.context = null;
    if (context) void context.close().catch(() => undefined);
  }

  private nextSession(): number {
    this.session += 1;
    this.releaseRun();
    return this.session;
  }

  private ensureGraph(): AnalyserNode {
    if (!this.context) this.context = new AudioContext();
    if (!this.analyser) {
      const analyser = this.context.createAnalyser();
      analyser.fftSize = 2048;
      analyser.smoothingTimeConstant = 0.15;
      const binCount = analyser.frequencyBinCount;
      this.frequencies = new Uint8Array(new ArrayBuffer(binCount));
      this.previousSpectrum = new Uint8Array(new ArrayBuffer(binCount));
      this.upperBin = Math.min(180, Math.floor(binCount * 0.42));
      this.silentGain = this.context.createGain();
      this.silentGain.gain.value = 0;
      analyser.connect(this.silentGain);
      this.silentGain.connect(this.context.destination);
      this.analyser = analyser;
    }
    if (!this.analysisVideo) {
      const video = document.createElement("video");
      video.preload = "auto";
      video.playsInline = true;
      video.controls = false;
      video.disableRemotePlayback = true;
      video.disablePictureInPicture = true;
      video.setAttribute("aria-hidden", "true");
      Object.assign(video.style, {
        position: "fixed",
        left: "-2px",
        top: "-2px",
        width: "1px",
        height: "1px",
        opacity: "0",
        pointerEvents: "none",
      });
      document.body.append(video);
      this.analysisVideo = video;
    }
    if (!this.sourceNode) {
      this.sourceNode = this.context.createMediaElementSource(this.analysisVideo);
      this.sourceNode.connect(this.analyser);
    }
    return this.analyser;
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
      this.releaseRun();
      this.callbacks.onComplete(this.foundTempo);
      return;
    }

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
      this.releaseRun();
      this.callbacks.onFailure("No audio signal found in this video.");
      return;
    }

    if (this.listenedSeconds >= MIN_ANALYSIS_SECONDS && this.listenedSeconds - this.lastEstimateAt >= ESTIMATE_INTERVAL_SECONDS) {
      this.lastEstimateAt = this.listenedSeconds;
      const length = this.snapshotWindow(time);
      const estimate = estimateTempo(this.windowTimes, this.windowNovelties, length);
      if (estimate) {
        this.foundTempo = true;
        this.releaseRun();
        this.callbacks.onGrid(estimate.bpm, estimate.beatTimes, this.firstSignalAt);
        this.callbacks.onComplete(true);
        return;
      }
    }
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

  /** Stops playback and the poll timer while keeping the audio graph warm for the next run. */
  private releaseRun(): void {
    if (this.timerId) {
      window.clearInterval(this.timerId);
      this.timerId = 0;
    }
    const video = this.analysisVideo;
    if (video) {
      video.pause();
      if (video.hasAttribute("src")) {
        video.removeAttribute("src");
        video.load();
      }
    }
  }
}

/**
 * Pure tempo estimation over ordered frame samples. `length` frames live at the start of
 * `times`/`novelties`; the beat period is derived from the real sample spacing so timer
 * jitter cannot skew the BPM.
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
