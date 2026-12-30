import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync } from "node:fs";
import path from "node:path";
import type { Page } from "playwright-core";
import { formatTime } from "../../src/lib/format-time";
import type { SongCandidate } from "../../src/lib/lyrics-types";
import { lyricsStorageKey } from "../../src/lib/lyrics-store";
import { PANE_IDS, PANE_STATE_KEY, type PaneId, type PanePrefs } from "../../src/lib/pane-store";
import { buildBeatTimes, buildUniformBeatTimes, getBarTimes } from "../../src/lib/tempo-map";
import { DEFAULT_CONFIG, type Meter, type PracticeConfig, type SavedLoop, type TempoSegment } from "../../src/lib/types";
import { LAST_VIDEO_KEY } from "../../src/components/choreo-constants";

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
}

export interface PaneBodyReport {
  inert: boolean;
  ariaHidden: string | null;
  expanded: string | null;
  visibility: string;
  focusBlocked: boolean;
  toggleExpanded: string | null;
}

export interface Rect {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

export interface SimHelpers {
  microtask(): Promise<void>;
  finishAnimations(): void;
  finish(): Promise<void>;
  visible(el: Element | null): boolean;
  waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void>;
  query(selector: string, index?: number): HTMLElement;
  clickElement(el: HTMLElement): Promise<void>;
  click(selector: string, index?: number): Promise<HTMLElement>;
  setValue(selector: string, value: string): Promise<HTMLInputElement>;
  pressEnter(selector: string): Promise<void>;
  ensurePaneExpanded(pane: string): Promise<void>;
  collapsePane(pane: string): Promise<void>;
  seek(time: number, expectedLabel: string): Promise<void>;
}

export const TEMPO_CHANGE_FIXTURE = path.resolve(import.meta.dir, "../.out/fixtures/tempo-change-120-140-60s.mp4");

const HOMEBREW_FFMPEG = "/opt/homebrew/bin/ffmpeg";
const SAMPLE_SIZE = 64 * 1024;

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

const installedPages = new WeakSet<Page>();

function fastHelpers(): void {
  const scope = window as unknown as { __sim?: SimHelpers };
  if (scope.__sim) return;
  const microtask = async (): Promise<void> => {
    await Promise.resolve();
    await Promise.resolve();
  };
  const finishAnimations = (): void => {
    for (const animation of document.getAnimations()) {
      if (animation.playState !== "running") continue;
      const endTime = animation.effect?.getComputedTiming().endTime;
      if (typeof endTime !== "number" || !Number.isFinite(endTime)) continue;
      try {
        animation.finish();
      } catch {
        continue;
      }
    }
  };
  const visible = (el: Element | null): boolean => {
    if (!el) return false;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    if (el.closest("[inert]") || el.closest('[aria-hidden="true"]')) return false;
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  };
  const waitFor = async (predicate: () => boolean, timeoutMs: number, label: string): Promise<void> => {
    await microtask();
    if (predicate()) return;
    const deadline = performance.now() + timeoutMs;
    while (performance.now() <= deadline) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 2);
      });
      if (predicate()) return;
    }
    throw new Error(`timed out waiting for ${label}`);
  };
  const query = (selector: string, index = 0): HTMLElement => {
    const element = document.querySelectorAll(selector)[index] as HTMLElement | undefined;
    if (!element) throw new Error(`missing element ${selector}[${index}]`);
    return element;
  };
  const clickElement = async (el: HTMLElement): Promise<void> => {
    if ((el as HTMLButtonElement).disabled) throw new Error(`disabled element ${el.tagName.toLowerCase()}.${String(el.className).split(/\s+/)[0]}`);
    el.click();
    await microtask();
  };
  const click = async (selector: string, index = 0): Promise<HTMLElement> => {
    const element = query(selector, index);
    await clickElement(element);
    return element;
  };
  const finish = async (): Promise<void> => {
    finishAnimations();
    await microtask();
    finishAnimations();
  };
  const setValue = async (selector: string, value: string): Promise<HTMLInputElement> => {
    const input = query(selector) as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    input.focus();
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await microtask();
    return input;
  };
  const pressEnter = async (selector: string): Promise<void> => {
    const input = query(selector);
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await microtask();
  };
  const ensurePaneExpanded = async (pane: string): Promise<void> => {
    const toggle = query(`.pane-toggle[data-pane="${pane}"]`);
    if (toggle.getAttribute("aria-expanded") === "true") return;
    await clickElement(toggle);
    await waitFor(() => toggle.getAttribute("aria-expanded") === "true", 5000, `pane ${pane} expand`);
    await finish();
  };
  const collapsePane = async (pane: string): Promise<void> => {
    const toggle = query(`.pane-toggle[data-pane="${pane}"]`);
    if (toggle.getAttribute("aria-expanded") === "false") return;
    await clickElement(toggle);
    await waitFor(() => toggle.getAttribute("aria-expanded") === "false", 5000, `pane ${pane} collapse`);
    await finish();
  };
  const seek = async (time: number, expectedLabel: string): Promise<void> => {
    const video = document.querySelector(".video-frame video") as HTMLVideoElement | null;
    if (!video) throw new Error("missing video element");
    video.currentTime = time;
    await waitFor(() => {
      const readout = document.querySelector(".timeline-current time")?.textContent ?? "";
      return Math.abs(video.currentTime - time) < 0.2 && readout === expectedLabel;
    }, 5000, `seek ${time}s`);
  };
  scope.__sim = { microtask, finishAnimations, finish, visible, waitFor, query, clickElement, click, setValue, pressEnter, ensurePaneExpanded, collapsePane, seek };
}

export async function ensureFastHelpers(page: Page): Promise<void> {
  if (installedPages.has(page)) return;
  await page.addInitScript(fastHelpers);
  await page.evaluate(fastHelpers);
  installedPages.add(page);
}

function identityKeyForMedia(filePath: string): string {
  const stat = statSync(filePath);
  const name = path.basename(filePath);
  const size = stat.size;
  const lastModified = Math.trunc(stat.mtimeMs);
  const headLength = Math.min(SAMPLE_SIZE, size);
  const tailStart = Math.max(0, size - SAMPLE_SIZE);
  const tailLength = size - tailStart;
  const head = Buffer.alloc(headLength);
  const tail = Buffer.alloc(tailLength);
  const fd = openSync(filePath, "r");
  try {
    readSync(fd, head, 0, headLength, 0);
    readSync(fd, tail, 0, tailLength, tailStart);
  } finally {
    closeSync(fd);
  }
  const metadata = Buffer.from(`${name}:${size}:${lastModified}`);
  const digest = createHash("sha256").update(head).update(tail).update(metadata).digest();
  return `choreo-viewer:v1:${digest.subarray(0, 12).toString("hex")}`;
}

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

export async function loadVideoFast(page: Page, filePath: string): Promise<void> {
  await ensureFastHelpers(page);
  await page.locator('input[type="file"]').setInputFiles(filePath);
  await page.evaluate(async () => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    await sim.waitFor(() => {
      const video = document.querySelector(".video-frame video") as HTMLVideoElement | null;
      return Boolean(video && video.readyState >= 1 && Number.isFinite(video.duration) && video.duration > 0);
    }, 15000, "video metadata");
  });
}

export async function loadVideoWithFixtures(page: Page, mediaPath: string, options: VideoFixtureOptions = {}): Promise<string> {
  await ensureFastHelpers(page);
  const key = identityKeyForMedia(mediaPath);
  const config = options.config ?? null;
  const song = options.song ?? null;
  const lyricsKey = lyricsStorageKey(key);
  await page.evaluate(({ configKey, configValue, songKey, songValue }) => {
    if (configValue !== null) localStorage.setItem(configKey, JSON.stringify(configValue));
    if (songValue !== null) localStorage.setItem(songKey, JSON.stringify(songValue));
  }, { configKey: key, configValue: config, songKey: lyricsKey, songValue: song });
  await loadVideoFast(page, mediaPath);
  await waitForFixtureApplied(page, options);
  return key;
}

async function waitForFixtureApplied(page: Page, options: VideoFixtureOptions): Promise<void> {
  const config = options.config;
  const expected = {
    bpm: config?.bpm !== null && config?.bpm !== undefined ? String(config.bpm) : null,
    rows: config ? (config.tempoMap.length > 0 ? config.tempoMap.length : config.bpm ? 1 : 0) : null,
    lyrics: Boolean(options.song),
    sections: config ? config.savedLoops.length : null,
    loop: Boolean(config && config.loopStart !== null && config.loopEnd !== null),
  };
  await page.evaluate(async (want) => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    const mediaReady = (): boolean => {
      const video = document.querySelector(".video-frame video") as HTMLVideoElement | null;
      return Boolean(video && video.readyState >= 1 && Number.isFinite(video.duration) && video.duration > 0);
    };
    await sim.waitFor(mediaReady, 15000, "fixture media");
    await sim.waitFor(() => {
      const lyricsReady = !want.lyrics || Boolean(document.querySelector(".lyrics-list"));
      const loopReady = !want.loop || Boolean(document.querySelector(".loop-region"));
      return lyricsReady && loopReady;
    }, 15000, "fixture lyrics/loop");
    await sim.waitFor(() => {
      const input = document.querySelector('input[aria-label="Tempo in beats per minute"]') as HTMLInputElement | null;
      const bpmReady = want.bpm === null || input?.value === want.bpm;
      const rowsReady = want.rows === null || document.querySelectorAll(".tempo-changes li").length === want.rows;
      const sectionsReady = want.sections === null || document.querySelectorAll(".saved-sections li").length === want.sections;
      return bpmReady && rowsReady && sectionsReady;
    }, 15000, "fixture controls");
    await sim.finish();
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => resolve());
      });
    });
  }, expected);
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
      for await (const name of directory.keys()) if (!name.endsWith(".crswap")) names.push(name);
      return names;
    } catch {
      return [];
    }
  });
}

export async function waitForOfflineSaved(page: Page, timeoutMs = 15000): Promise<string[]> {
  return page.evaluate(async (timeout) => {
    const read = async (): Promise<string[]> => {
      try {
        const root = await navigator.storage.getDirectory();
        const app = await root.getDirectoryHandle("choreo-viewer", { create: false });
        const directory = (await app.getDirectoryHandle("videos", { create: false })) as FileSystemDirectoryHandle & {
          keys(): AsyncIterableIterator<string>;
        };
        const names: string[] = [];
        for await (const name of directory.keys()) if (!name.endsWith(".crswap")) names.push(name);
        return names;
      } catch {
        return [];
      }
    };
    const deadline = performance.now() + timeout;
    for (;;) {
      const names = await read();
      if (names.length > 0) return names;
      if (performance.now() > deadline) throw new Error("timed out waiting for offline save");
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 5);
      });
    }
  }, timeoutMs);
}

export async function waitForRestoredVideo(page: Page, timeoutMs = 15000): Promise<void> {
  await ensureFastHelpers(page);
  await page.evaluate(async (timeout) => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    await sim.waitFor(() => {
      const video = document.querySelector(".video-frame video") as HTMLVideoElement | null;
      return Boolean(video && video.readyState >= 1 && Number.isFinite(video.duration) && video.duration > 0);
    }, timeout, "restored video");
    await sim.finish();
  }, timeoutMs);
}

export async function ensurePaneExpanded(page: Page, pane: PaneId): Promise<void> {
  await ensureFastHelpers(page);
  await page.evaluate(async (paneId) => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    await sim.ensurePaneExpanded(paneId);
  }, pane);
}

export async function collapsePane(page: Page, pane: PaneId): Promise<void> {
  await ensureFastHelpers(page);
  await page.evaluate(async (paneId) => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    await sim.collapsePane(paneId);
  }, pane);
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
  await ensureFastHelpers(page);
  await page.evaluate(async (paneIds) => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    for (const pane of paneIds) {
      const toggle = sim.query(`.pane-toggle[data-pane="${pane}"]`);
      if (toggle.getAttribute("aria-expanded") === "true") continue;
      await sim.clickElement(toggle);
    }
    await sim.waitFor(() => paneIds.every((pane) => document.querySelector(`.pane-toggle[data-pane="${pane}"]`)?.getAttribute("aria-expanded") === "true"), 5000, "panes expanded");
    await sim.finish();
  }, [...PANE_IDS]);
}

export async function collapseAllPanes(page: Page): Promise<void> {
  await ensureFastHelpers(page);
  await page.evaluate(async (paneIds) => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    for (const pane of paneIds) {
      const toggle = sim.query(`.pane-toggle[data-pane="${pane}"]`);
      if (toggle.getAttribute("aria-expanded") === "false") continue;
      await sim.clickElement(toggle);
    }
    await sim.waitFor(() => paneIds.every((pane) => document.querySelector(`.pane-toggle[data-pane="${pane}"]`)?.getAttribute("aria-expanded") === "false"), 5000, "panes collapsed");
    await sim.finish();
  }, [...PANE_IDS]);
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
    const toggle = document.querySelector(`.pane-toggle[data-pane="${paneId}"]`);
    return {
      inert: body.hasAttribute("inert"),
      ariaHidden: body.getAttribute("aria-hidden"),
      expanded: body.getAttribute("data-expanded"),
      visibility: getComputedStyle(body).visibility,
      focusBlocked,
      toggleExpanded: toggle?.getAttribute("aria-expanded") ?? null,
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
  await ensureFastHelpers(page);
  await page.evaluate(async (expected) => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    await sim.ensurePaneExpanded("tempo");
    const selector = 'input[aria-label="Tempo in beats per minute"]';
    const input = await sim.setValue(selector, String(expected));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    input.blur();
    await sim.waitFor(() => {
      const field = document.querySelector('input[aria-label="Tempo in beats per minute"]') as HTMLInputElement | null;
      const firstRow = document.querySelector(".tempo-changes .tempo-segment-bpm")?.textContent ?? "";
      const ticks = document.querySelectorAll(".track-ticks i").length;
      return field?.value === String(expected) && firstRow === `${expected} BPM` && ticks > 0;
    }, 10000, `bpm ${expected}`);
    await sim.finish();
  }, bpm);
}

export async function seekVideo(page: Page, seconds: number): Promise<void> {
  await ensureFastHelpers(page);
  await page.evaluate(async ({ time, label }) => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    await sim.seek(time, label);
  }, { time: seconds, label: formatTime(seconds) });
}

export async function seekTimeline(page: Page, seconds: number): Promise<void> {
  await ensureFastHelpers(page);
  await ensurePaneExpanded(page, "loop");
  await page.evaluate(async ({ time, label }) => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    const input = sim.query(".timeline-seek") as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, String(time));
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("pointerup", { bubbles: true }));
    await sim.waitFor(() => {
      const video = document.querySelector(".video-frame video") as HTMLVideoElement | null;
      const readout = document.querySelector(".timeline-current time")?.textContent ?? "";
      return Boolean(video && Math.abs(video.currentTime - time) < 0.2 && readout === label);
    }, 5000, `timeline seek ${time}s`);
  }, { time: seconds, label: formatTime(seconds) });
}

export async function openTempoChangeForm(page: Page, timeSeconds: number): Promise<string> {
  await ensureFastHelpers(page);
  return page.evaluate(async ({ time, label }) => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    await sim.ensurePaneExpanded("tempo");
    await sim.seek(time, label);
    await sim.click(".tempo-changes-heading button");
    await sim.waitFor(() => Boolean(document.querySelector('input[aria-label="BPM for new tempo change"]')), 5000, "tempo change form");
    const input = sim.query('input[aria-label="BPM for new tempo change"]') as HTMLInputElement;
    return input.value;
  }, { time: timeSeconds, label: formatTime(timeSeconds) });
}

export async function submitTempoChangeForm(page: Page, bpm: number): Promise<void> {
  await ensureFastHelpers(page);
  await page.evaluate(async (value) => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    const before = document.querySelectorAll(".tempo-changes li").length;
    await sim.setValue('input[aria-label="BPM for new tempo change"]', String(value));
    await sim.click(".tempo-change-add button.primary");
    await sim.waitFor(() => document.querySelectorAll(".tempo-changes li").length > before, 5000, "tempo change added");
    await sim.finish();
  }, bpm);
}

export async function editTempoRow(page: Page, rowIndex: number, bpm: number): Promise<void> {
  await ensureFastHelpers(page);
  await page.evaluate(async ({ index, value }) => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    await sim.ensurePaneExpanded("tempo");
    const row = sim.query(".tempo-changes li", index);
    const editButton = row.querySelector(".tempo-segment-edit-button") as HTMLElement | null;
    if (!editButton) throw new Error(`missing edit button for tempo row ${index}`);
    await sim.clickElement(editButton);
    await sim.waitFor(() => Boolean(document.querySelector(".tempo-segment-edit")), 5000, "tempo edit form");
    await sim.setValue('.tempo-segment-edit input[type="number"]', String(value));
    await sim.click(".tempo-segment-edit button.primary");
    await sim.waitFor(() => !document.querySelector(".tempo-segment-edit"), 5000, "tempo edit closed");
    await sim.finish();
  }, { index: rowIndex, value: bpm });
}

export async function deleteTempoRow(page: Page, rowIndex: number): Promise<void> {
  await ensureFastHelpers(page);
  await page.evaluate(async (index) => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    await sim.ensurePaneExpanded("tempo");
    const before = document.querySelectorAll(".tempo-changes li").length;
    const remove = () => {
      const row = sim.query(".tempo-changes li", index);
      const button = row.querySelector(".tempo-segment-delete") as HTMLElement | null;
      if (!button) throw new Error(`missing delete button for tempo row ${index}`);
      return button;
    };
    await sim.clickElement(remove());
    await sim.waitFor(() => (remove().getAttribute("aria-label") ?? "").startsWith("Confirm"), 5000, "tempo delete confirm");
    await sim.clickElement(remove());
    await sim.waitFor(() => document.querySelectorAll(".tempo-changes li").length < before, 5000, "tempo row deleted");
    await sim.finish();
  }, rowIndex);
}

export async function markLoopAt(page: Page, which: "start" | "end", timeSeconds: number): Promise<void> {
  await ensureFastHelpers(page);
  await page.evaluate(async ({ time, label, index }) => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    await sim.ensurePaneExpanded("loop");
    await sim.seek(time, label);
    await sim.click(".loop-actions .mark-button", index);
    await sim.finish();
  }, { time: timeSeconds, label: formatTime(timeSeconds), index: which === "start" ? 0 : 1 });
}

export async function saveSection(page: Page): Promise<number> {
  await ensureFastHelpers(page);
  return page.evaluate(async () => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    const before = document.querySelectorAll(".saved-sections li").length;
    await sim.click(".saved-sections .pane-action");
    await sim.waitFor(() => document.querySelectorAll(".saved-sections li").length > before, 5000, "section saved");
    await sim.finish();
    return document.querySelectorAll(".saved-sections li").length;
  });
}

export async function loadSection(page: Page, index: number): Promise<void> {
  await ensureFastHelpers(page);
  await page.evaluate(async (target) => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    await sim.ensurePaneExpanded("sections");
    await sim.click(".saved-section-load", target);
    await sim.finish();
  }, index);
}

export async function deleteSection(page: Page, index: number): Promise<void> {
  await ensureFastHelpers(page);
  await page.evaluate(async (target) => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    await sim.ensurePaneExpanded("sections");
    const before = document.querySelectorAll(".saved-sections li").length;
    const remove = () => sim.query(".saved-section-delete", target);
    await sim.clickElement(remove());
    await sim.waitFor(() => (remove().getAttribute("aria-label") ?? "").startsWith("Confirm"), 5000, "section delete confirm");
    await sim.clickElement(remove());
    await sim.waitFor(() => document.querySelectorAll(".saved-sections li").length < before, 5000, "section deleted");
    await sim.finish();
  }, index);
}

export async function clickControl(page: Page, selector: string, index = 0): Promise<void> {
  await ensureFastHelpers(page);
  await page.evaluate(async ({ target, targetIndex }) => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    await sim.click(target, targetIndex);
    await sim.finish();
  }, { target: selector, targetIndex: index });
}

export async function readText(page: Page, selector: string, index = 0): Promise<string> {
  return page.evaluate(({ target, targetIndex }) => (document.querySelectorAll(target)[targetIndex]?.textContent ?? "").trim(), { target: selector, targetIndex: index });
}

export async function readAttribute(page: Page, selector: string, name: string, index = 0): Promise<string | null> {
  return page.evaluate(({ target, targetIndex, attribute }) => document.querySelectorAll(target)[targetIndex]?.getAttribute(attribute) ?? null, { target: selector, targetIndex: index, attribute: name });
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

export async function fastReload(page: Page): Promise<void> {
  await page.reload({ waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForSelector(".app-shell", { state: "attached", timeout: 15000 });
  await page.waitForFunction(() => {
    const shell = document.querySelector(".app-shell");
    if (!shell) return false;
    return Object.keys(shell).some((key) => key.startsWith("__reactProps$"));
  }, undefined, { timeout: 15000 });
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
