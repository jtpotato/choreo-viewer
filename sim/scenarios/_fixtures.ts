import assert from "node:assert/strict";
import { existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import type { Page } from "playwright-core";
import { loadVideo, settle } from "../harness";
import { LAST_VIDEO_KEY } from "../../src/components/choreo-constants";
import { formatTime } from "../../src/lib/format-time";
import type { SongCandidate } from "../../src/lib/lyrics-types";
import { lyricsStorageKey } from "../../src/lib/lyrics-store";
import { PANE_IDS, PANE_STATE_KEY, type PaneId, type PanePrefs } from "../../src/lib/pane-store";
import { buildBeatTimes, buildUniformBeatTimes, getBarTimes } from "../../src/lib/tempo-map";
import { DEFAULT_CONFIG, type Meter, type PracticeConfig, type SavedLoop, type TempoSegment } from "../../src/lib/types";

export interface PracticeConfigInput {
  durationSeconds: number;
  bpm?: number | null;
  tempoMap?: TempoSegment[];
  meter?: Meter;
  beatOffset?: number;
  loopStart?: number | null;
  loopEnd?: number | null;
  savedLoops?: SavedLoop[];
  mirrored?: boolean;
}

export interface VideoFixtureOptions {
  config?: PracticeConfig;
  song?: SongCandidate | null;
  reselect?: boolean;
}

export interface PaneBodyReport {
  inert: boolean;
  ariaHidden: string | null;
  expanded: string | null;
  visibility: string;
  focusBlocked: boolean;
}

export interface Rect {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

export const TEMPO_CHANGE_FIXTURE = path.resolve(import.meta.dir, "../.out/fixtures/tempo-change-120-140-60s.mp4");

const HOMEBREW_FFMPEG = "/opt/homebrew/bin/ffmpeg";

const ENCODE_ARGS = [
  "-c:v", "libx264",
  "-preset", "veryfast",
  "-crf", "30",
  "-pix_fmt", "yuv420p",
  "-c:a", "aac",
  "-b:a", "96k",
  "-movflags", "+faststart",
  "-fflags", "+bitexact",
  "-flags:v", "+bitexact",
  "-flags:a", "+bitexact",
  "-map_metadata", "-1",
];

const CLICK_TEMPO_CHANGE = "0.8*exp(-40*if(lt(t\\,30)\\,mod(t\\,0.5)\\,mod(t-30\\,60/140)))*sin(2*PI*1200*t)";

const LYRIC_LINES = [
  "[ar:Sim Artist]",
  "[ti:Sim Song]",
  "[00:00.00] [Intro]",
  "[00:01.00] Count the first step",
  "[00:03.00] Hold the line",
  "[00:05.00] [Verse 1]",
  "[00:06.00] Move across the floor",
  "[00:08.00] Keep the rhythm tight",
  "[00:10.00] Watch the corner turn",
  "[00:12.00] [Chorus]",
  "[00:13.00] Dance until the morning",
  "[00:15.00] Every beat is ours",
  "[00:17.00] Dance until the morning",
  "[00:19.00] Every beat is ours",
  "[00:22.00] [Bridge]",
  "[00:23.00] Slow it down now",
  "[00:25.00] Breathe and reset",
  "[00:27.00] One more time around",
].join("\n");

export function makePracticeConfig(input: PracticeConfigInput): PracticeConfig {
  const meter = input.meter ?? 4;
  const beatOffset = input.beatOffset ?? 0;
  const tempoMap = input.tempoMap ?? [];
  const bpm = input.bpm ?? tempoMap[0]?.bpm ?? null;
  const beatTimes = tempoMap.length > 0
    ? buildBeatTimes(tempoMap, input.durationSeconds, beatOffset)
    : bpm
      ? buildUniformBeatTimes(input.durationSeconds, bpm, beatOffset)
      : [];
  return {
    ...DEFAULT_CONFIG,
    meter,
    bpm,
    beatOffset,
    beatTimes,
    barTimes: getBarTimes(beatTimes, meter),
    tempoMap,
    loopStart: input.loopStart ?? null,
    loopEnd: input.loopEnd ?? null,
    savedLoops: input.savedLoops ?? [],
    mirrored: input.mirrored ?? false,
  };
}

export function makeLyricsSong(overrides: Partial<SongCandidate> = {}): SongCandidate {
  return {
    id: 1,
    trackName: "Sim Song",
    artistName: "Sim Artist",
    albumName: "Sim Album",
    duration: 30,
    instrumental: false,
    syncedLyrics: LYRIC_LINES,
    plainLyrics: null,
    ...overrides,
  };
}

export async function readLastVideoKey(page: Page): Promise<string> {
  const key = await page.evaluate((storageKey) => localStorage.getItem(storageKey), LAST_VIDEO_KEY);
  if (!key) throw new Error("last video key was not written after loading a video");
  return key;
}

export async function seedVideoConfig(page: Page, key: string, config: PracticeConfig): Promise<void> {
  await page.evaluate(({ storageKey, value }) => localStorage.setItem(storageKey, JSON.stringify(value)), { storageKey: key, value: config });
}

export async function seedPanes(page: Page, prefs: PanePrefs | null): Promise<void> {
  await page.evaluate(({ key, value }) => {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  }, { key: PANE_STATE_KEY, value: prefs });
}

export async function loadVideoWithFixtures(page: Page, mediaPath: string, options: VideoFixtureOptions = {}): Promise<string> {
  await loadVideo(page, mediaPath);
  const key = await readLastVideoKey(page);
  await writeVideoStorage(page, key, options);
  if (options.reselect !== false) await reselectVideo(page, mediaPath, options);
  return key;
}

async function writeVideoStorage(page: Page, key: string, options: VideoFixtureOptions): Promise<void> {
  const config = options.config ?? null;
  const song = options.song ?? null;
  const lyricsKey = lyricsStorageKey(key);
  await page.evaluate(({ configKey, configValue, songKey, songValue }) => {
    if (configValue !== null) localStorage.setItem(configKey, JSON.stringify(configValue));
    if (songValue !== null) localStorage.setItem(songKey, JSON.stringify(songValue));
  }, { configKey: key, configValue: config, songKey: lyricsKey, songValue: song });
}

async function reselectVideo(page: Page, mediaPath: string, options: VideoFixtureOptions): Promise<void> {
  await page.locator('input[type="file"]').setInputFiles(mediaPath);
  await waitForFixtureApplied(page, options);
  await settle(page);
}

async function waitForFixtureApplied(page: Page, options: VideoFixtureOptions): Promise<void> {
  const config = options.config;
  const expect = {
    bpm: config?.bpm !== null && config?.bpm !== undefined ? String(config.bpm) : null,
    rows: config ? (config.tempoMap.length > 0 ? config.tempoMap.length : config.bpm ? 1 : 0) : null,
    lyrics: Boolean(options.song),
    sections: config ? config.savedLoops.length : null,
    loop: Boolean(config && config.loopStart !== null && config.loopEnd !== null),
  };
  await page.waitForFunction((expected) => {
    const video = document.querySelector(".video-frame video") as HTMLVideoElement | null;
    if (!video || video.readyState < 1 || !Number.isFinite(video.duration) || video.duration <= 0) return false;
    if (expected.lyrics && !document.querySelector(".lyrics-list")) return false;
    if (expected.loop && !document.querySelector(".loop-region")) return false;
    return true;
  }, { lyrics: expect.lyrics, loop: expect.loop }, { timeout: 15000 });
  await page.waitForFunction((expected) => {
    const input = document.querySelector('input[aria-label="Tempo in beats per minute"]') as HTMLInputElement | null;
    if (expected.bpm !== null && input?.value !== expected.bpm) return false;
    if (expected.rows !== null && document.querySelectorAll(".tempo-changes li").length !== expected.rows) return false;
    if (expected.sections !== null && document.querySelectorAll(".saved-sections li").length !== expected.sections) return false;
    return true;
  }, { bpm: expect.bpm, rows: expect.rows, sections: expect.sections }, { timeout: 15000 });
}

export async function listOfflineFiles(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    try {
      const root = await navigator.storage.getDirectory();
      const app = await root.getDirectoryHandle("choreo-viewer", { create: false });
      const directory = (await app.getDirectoryHandle("videos", { create: false })) as FileSystemDirectoryHandle & {
        keys(): AsyncIterableIterator<string>;
      };
      const names: string[] = [];
      for await (const name of directory.keys()) names.push(name);
      return names;
    } catch {
      return [];
    }
  });
}

export async function waitForOfflineSaved(page: Page, timeoutMs = 15000): Promise<string[]> {
  await page.waitForFunction(async () => {
    try {
      const root = await navigator.storage.getDirectory();
      const app = await root.getDirectoryHandle("choreo-viewer", { create: false });
      const directory = (await app.getDirectoryHandle("videos", { create: false })) as FileSystemDirectoryHandle & {
        keys(): AsyncIterableIterator<string>;
      };
      for await (const name of directory.keys()) {
        if (name.length > 0) return true;
      }
      return false;
    } catch {
      return false;
    }
  }, undefined, { timeout: timeoutMs, polling: 100 });
  return listOfflineFiles(page);
}

export async function waitForRestoredVideo(page: Page, timeoutMs = 15000): Promise<void> {
  await page.waitForSelector(".video-frame video", { timeout: timeoutMs });
  await page.waitForFunction(() => {
    const video = document.querySelector(".video-frame video") as HTMLVideoElement | null;
    return Boolean(video && video.readyState >= 1 && Number.isFinite(video.duration) && video.duration > 0);
  }, undefined, { timeout: timeoutMs });
  await settle(page);
}

export async function ensurePaneExpanded(page: Page, pane: PaneId): Promise<void> {
  const toggle = page.locator(`.pane-toggle[data-pane="${pane}"]`);
  if ((await toggle.getAttribute("aria-expanded")) === "true") return;
  await toggle.click();
  await page.waitForFunction((paneId) => document.querySelector(`.pane-toggle[data-pane="${paneId}"]`)?.getAttribute("aria-expanded") === "true", pane, { timeout: 5000 });
  await settle(page);
}

export async function collapsePane(page: Page, pane: PaneId): Promise<void> {
  const toggle = page.locator(`.pane-toggle[data-pane="${pane}"]`);
  if ((await toggle.getAttribute("aria-expanded")) === "false") return;
  await toggle.click();
  await page.waitForFunction((paneId) => document.querySelector(`.pane-toggle[data-pane="${paneId}"]`)?.getAttribute("aria-expanded") === "false", pane, { timeout: 5000 });
  await settle(page);
}

export async function paneStates(page: Page): Promise<Record<PaneId, boolean>> {
  const raw = await page.evaluate((ids) => {
    const states: Record<string, boolean> = {};
    for (const id of ids) {
      const toggle = document.querySelector(`.pane-toggle[data-pane="${id}"]`);
      states[id] = toggle?.getAttribute("aria-expanded") === "true";
    }
    return states;
  }, [...PANE_IDS]);
  return raw as Record<PaneId, boolean>;
}

export async function expandAllPanes(page: Page): Promise<void> {
  for (const pane of PANE_IDS) await ensurePaneExpanded(page, pane);
}

export async function collapseAllPanes(page: Page): Promise<void> {
  for (const pane of PANE_IDS) await collapsePane(page, pane);
}

export async function paneBodyReport(page: Page, pane: PaneId): Promise<PaneBodyReport> {
  const report = await page.evaluate((paneId) => {
    const body = document.querySelector(`.pane-body[data-pane="${paneId}"]`) as HTMLElement | null;
    if (!body) return null;
    const control = body.querySelector<HTMLElement>("button, input, select, a[href]");
    let focusBlocked = true;
    if (control) {
      control.focus({ preventScroll: true });
      focusBlocked = document.activeElement !== control;
      if (!focusBlocked) control.blur();
    }
    return {
      inert: body.hasAttribute("inert"),
      ariaHidden: body.getAttribute("aria-hidden"),
      expanded: body.getAttribute("data-expanded"),
      visibility: getComputedStyle(body).visibility,
      focusBlocked,
    };
  }, pane);
  assert.ok(report, `missing pane body for ${pane}`);
  return report;
}

export async function elementRect(page: Page, selector: string): Promise<Rect> {
  return page.evaluate((target) => {
    const element = document.querySelector(target);
    if (!element) throw new Error(`missing element ${target}`);
    const box = element.getBoundingClientRect();
    return { top: box.top, bottom: box.bottom, left: box.left, right: box.right, width: box.width, height: box.height };
  }, selector);
}

export async function setBpm(page: Page, bpm: number): Promise<void> {
  await ensurePaneExpanded(page, "tempo");
  const input = page.locator('input[aria-label="Tempo in beats per minute"]');
  await input.fill(String(bpm));
  await input.press("Enter");
  await page.waitForFunction((expected) => {
    const field = document.querySelector('input[aria-label="Tempo in beats per minute"]') as HTMLInputElement | null;
    const firstRow = document.querySelector(".tempo-changes .tempo-segment-bpm")?.textContent ?? "";
    const ticks = document.querySelectorAll(".track-ticks i").length;
    return field?.value === String(expected) && firstRow === `${expected} BPM` && ticks > 0;
  }, bpm, { timeout: 10000 });
  await settle(page);
}

export async function seekVideo(page: Page, seconds: number): Promise<void> {
  await page.evaluate((time) => {
    const video = document.querySelector(".video-frame video") as HTMLVideoElement | null;
    if (video) video.currentTime = time;
  }, seconds);
  const label = formatTime(seconds);
  await page.waitForFunction(({ time, label: expected }) => {
    const video = document.querySelector(".video-frame video") as HTMLVideoElement | null;
    const readout = document.querySelector(".timeline-current time")?.textContent ?? "";
    return Boolean(video && Math.abs(video.currentTime - time) < 0.2 && readout === expected);
  }, { time: seconds, label }, { timeout: 5000 });
}

export async function seekTimeline(page: Page, seconds: number): Promise<void> {
  await ensurePaneExpanded(page, "loop");
  await page.evaluate((value) => {
    const input = document.querySelector(".timeline-seek") as HTMLInputElement | null;
    if (!input) return;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, String(value));
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("pointerup", { bubbles: true }));
  }, seconds);
  const label = formatTime(seconds);
  await page.waitForFunction(({ time, label: expected }) => {
    const video = document.querySelector(".video-frame video") as HTMLVideoElement | null;
    const readout = document.querySelector(".timeline-current time")?.textContent ?? "";
    return Boolean(video && Math.abs(video.currentTime - time) < 0.2 && readout === expected);
  }, { time: seconds, label }, { timeout: 5000 });
}

export async function openTempoChangeForm(page: Page, timeSeconds: number): Promise<string> {
  await ensurePaneExpanded(page, "tempo");
  await seekVideo(page, timeSeconds);
  await page.locator(".tempo-changes-heading button").click();
  const input = page.locator('input[aria-label="BPM for new tempo change"]');
  await input.waitFor({ state: "visible", timeout: 5000 });
  return input.inputValue();
}

export async function submitTempoChangeForm(page: Page, bpm: number): Promise<void> {
  const input = page.locator('input[aria-label="BPM for new tempo change"]');
  const before = await page.locator(".tempo-changes li").count();
  await input.fill(String(bpm));
  await page.locator(".tempo-change-add button.primary").click();
  await page.waitForFunction((count) => document.querySelectorAll(".tempo-changes li").length > count, before, { timeout: 5000 });
  await settle(page);
}

export async function editTempoRow(page: Page, rowIndex: number, bpm: number): Promise<void> {
  await ensurePaneExpanded(page, "tempo");
  await page.locator(".tempo-changes li").nth(rowIndex).locator(".tempo-segment-edit-button").click();
  const edit = page.locator(".tempo-segment-edit");
  await edit.waitFor({ state: "visible", timeout: 5000 });
  await edit.locator('input[type="number"]').fill(String(bpm));
  await edit.locator("button.primary").click();
  await edit.waitFor({ state: "detached", timeout: 5000 });
  await settle(page);
}

export async function deleteTempoRow(page: Page, rowIndex: number): Promise<void> {
  await ensurePaneExpanded(page, "tempo");
  const before = await page.locator(".tempo-changes li").count();
  const row = page.locator(".tempo-changes li").nth(rowIndex);
  const remove = row.locator(".tempo-segment-delete");
  await remove.click();
  await page.waitForFunction((index) => {
    const button = document.querySelectorAll(".tempo-changes li")[index]?.querySelector(".tempo-segment-delete");
    return (button?.getAttribute("aria-label") ?? "").startsWith("Confirm");
  }, rowIndex, { timeout: 5000 });
  await remove.click();
  await page.waitForFunction((count) => document.querySelectorAll(".tempo-changes li").length < count, before, { timeout: 5000 });
  await settle(page);
}

export async function markLoopAt(page: Page, which: "start" | "end", timeSeconds: number): Promise<void> {
  await ensurePaneExpanded(page, "loop");
  await seekVideo(page, timeSeconds);
  await page.locator(".loop-actions .mark-button").nth(which === "start" ? 0 : 1).click();
  await settle(page);
}

export async function saveSection(page: Page): Promise<void> {
  const before = await page.locator(".saved-sections li").count();
  await page.locator(".saved-sections .pane-action").click();
  await page.waitForFunction((count) => document.querySelectorAll(".saved-sections li").length > count, before, { timeout: 5000 });
  await settle(page);
}

export async function loadSection(page: Page, index: number): Promise<void> {
  await ensurePaneExpanded(page, "sections");
  await page.locator(".saved-section-load").nth(index).click();
  await settle(page);
}

export async function deleteSection(page: Page, index: number): Promise<void> {
  await ensurePaneExpanded(page, "sections");
  const before = await page.locator(".saved-sections li").count();
  const remove = page.locator(".saved-section-delete").nth(index);
  await remove.click();
  await page.waitForFunction((target) => {
    const button = document.querySelectorAll(".saved-section-delete")[target];
    return (button?.getAttribute("aria-label") ?? "").startsWith("Confirm");
  }, index, { timeout: 5000 });
  await remove.click();
  await page.waitForFunction((count) => document.querySelectorAll(".saved-sections li").length < count, before, { timeout: 5000 });
  await settle(page);
}

export async function assertNoInvalidReadouts(page: Page, contextLabel = ""): Promise<void> {
  const entries = await page.evaluate(() => {
    const text = (selector: string): string => document.querySelector(selector)?.textContent?.trim() ?? "";
    const value = (selector: string): string => (document.querySelector(selector) as HTMLInputElement | null)?.value?.trim() ?? "";
    const hasVideo = Boolean(document.querySelector(".video-frame video"));
    return [
      { name: "time", text: text(".timeline-current time"), required: hasVideo },
      { name: "measure", text: text(".timeline-current > span"), required: hasVideo },
      { name: "now-bpm", text: text(".tempo-now-row strong"), required: true },
      { name: "tempo-summary", text: text('.pane-toggle[data-pane="tempo"] .pane-summary'), required: true },
      { name: "bars-stepper", text: text(".bar-stepper strong"), required: hasVideo },
      { name: "loop-summary", text: text('.loop-editor .pane-toggle[data-pane="loop"] .pane-summary'), required: hasVideo },
      { name: "sections-summary", text: text('.saved-sections .pane-toggle[data-pane="sections"] .pane-summary'), required: hasVideo },
      { name: "tempo-input", text: value('input[aria-label="Tempo in beats per minute"]'), required: false },
      { name: "loop-footer", text: text(".loop-footer > span"), required: false },
    ];
  });
  const invalid = /\b(?:NaN|undefined|Infinity|null)\b/;
  for (const entry of entries) {
    const prefix = contextLabel ? `${contextLabel}: ` : "";
    assert.ok(!invalid.test(entry.text), `${prefix}${entry.name} readout is invalid: "${entry.text}"`);
    if (entry.required) assert.ok(entry.text.length > 0, `${prefix}${entry.name} readout is empty`);
    if (entry.name === "tempo-input" && entry.text.length > 0) {
      assert.ok(Number.isFinite(Number(entry.text)), `${prefix}tempo input is not a number: "${entry.text}"`);
    }
  }
}

export async function assertResponsive(page: Page): Promise<void> {
  const painted = await page.evaluate(() => new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 2000);
    requestAnimationFrame(() => {
      clearTimeout(timer);
      resolve(Boolean(document.querySelector(".app-shell")));
    });
  }));
  assert.equal(painted, true, "app did not paint a responsive frame");
}

function resolveFfmpeg(): string {
  if (existsSync(HOMEBREW_FFMPEG)) return HOMEBREW_FFMPEG;
  const onPath = Bun.which("ffmpeg");
  if (onPath) return onPath;
  throw new Error("ffmpeg is required for the tempo-change fixture");
}

export async function ensureTempoChangeMedia(): Promise<string> {
  if (existsSync(TEMPO_CHANGE_FIXTURE) && statSync(TEMPO_CHANGE_FIXTURE).size > 0) return TEMPO_CHANGE_FIXTURE;
  mkdirSync(path.dirname(TEMPO_CHANGE_FIXTURE), { recursive: true });
  const inputs = [
    "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=15:duration=60",
    "-f", "lavfi", "-i", `aevalsrc=${CLICK_TEMPO_CHANGE}:s=44100:d=60`,
    "-t", "60",
  ];
  const result = Bun.spawnSync([resolveFfmpeg(), "-y", "-hide_banner", "-loglevel", "error", ...inputs, ...ENCODE_ARGS, TEMPO_CHANGE_FIXTURE], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(`ffmpeg failed generating tempo-change fixture: ${result.stderr.toString().trim()}`);
  }
  return TEMPO_CHANGE_FIXTURE;
}
