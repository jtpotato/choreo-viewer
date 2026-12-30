import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { assertInvariants, defineScenario, IPAD_VIEWPORTS } from "../harness";
import { assertNoInvalidReadouts, loadVideoWithFixtures, makeLyricsSong, makePracticeConfig } from "./_fixtures";

interface PanelFrame {
  beatTop: number;
  beatHeight: number;
  lyricsTop: number;
  lyricsHeight: number;
}

const METRICS: Array<keyof PanelFrame> = ["beatHeight", "lyricsHeight", "lyricsTop"];

/**
 * Bug replay (fixed in 862018d): collapsing or expanding Lyrics in the 1024x768 rail
 * jumped ~162px on the first frame because the flex-basis/shrink switch squeezed the
 * Tempo panel before the 240ms transition ran. Samples layout every requestAnimationFrame
 * and asserts both panels move monotonically toward the target with no opposite-direction
 * first-frame jump, then expand back to the original layout.
 */
export default defineScenario({
  name: "replay-lyrics-toggle",
  tags: ["replay", "layout"],
  viewports: [IPAD_VIEWPORTS[0]],
  run: async ({ session, media, log }) => {
    const page = session.page;
    await loadVideoWithFixtures(page, media.landscape.path, {
      config: makePracticeConfig({
        durationSeconds: 30,
        tempoMap: [{ startTime: 0, bpm: 120 }, { startTime: 2, bpm: 128 }],
      }),
      song: makeLyricsSong(),
    });
    const initial = await panelFrame(page);
    assert.ok(initial.beatHeight > 200, `expected expanded tempo panel, got ${initial.beatHeight}px`);
    assert.ok(initial.lyricsHeight > 200, `expected expanded lyrics panel, got ${initial.lyricsHeight}px`);
    assert.ok(await page.locator(".lyrics-list").isVisible(), "lyrics list should be visible before toggling");
    const collapseFrames = await sampleLyricsToggle(page);
    assertLyricsTransition(collapseFrames, "collapse");
    const collapsed = collapseFrames[collapseFrames.length - 1]!;
    const expandFrames = await sampleLyricsToggle(page);
    assertLyricsTransition(expandFrames, "expand");
    const restored = expandFrames[expandFrames.length - 1]!;
    assertLayoutMatches(initial, restored);
    assert.ok(Math.abs(collapsed.lyricsHeight - 54) <= 2, `expected collapsed lyrics ~54px, got ${collapsed.lyricsHeight}px`);
    await assertNoInvalidReadouts(page);
    await assertInvariants(page);
    log(`tempo ${initial.beatHeight.toFixed(1)} -> ${collapsed.beatHeight.toFixed(1)} -> ${restored.beatHeight.toFixed(1)}px over ${collapseFrames.length}/${expandFrames.length} frames`);
  },
});

async function panelFrame(page: Page): Promise<PanelFrame> {
  return page.evaluate(() => {
    const beat = document.querySelector(".beat-panel")!.getBoundingClientRect();
    const lyrics = document.querySelector(".lyrics-panel")!.getBoundingClientRect();
    return { beatTop: beat.top, beatHeight: beat.height, lyricsTop: lyrics.top, lyricsHeight: lyrics.height };
  });
}

async function sampleLyricsToggle(page: Page): Promise<PanelFrame[]> {
  await page.evaluate(() => {
    const state = window as unknown as { __simFrames?: PanelFrame[]; __simDone?: boolean };
    const read = (): PanelFrame => {
      const beat = document.querySelector(".beat-panel")!.getBoundingClientRect();
      const lyrics = document.querySelector(".lyrics-panel")!.getBoundingClientRect();
      return { beatTop: beat.top, beatHeight: beat.height, lyricsTop: lyrics.top, lyricsHeight: lyrics.height };
    };
    const baseline = read();
    state.__simFrames = [];
    state.__simDone = false;
    let stable = 0;
    let changed = false;
    let last: PanelFrame | null = null;
    const tick = () => {
      const frame = read();
      state.__simFrames!.push(frame);
      const moved = Math.abs(frame.beatHeight - baseline.beatHeight) > 0.1
        || Math.abs(frame.lyricsHeight - baseline.lyricsHeight) > 0.1
        || Math.abs(frame.lyricsTop - baseline.lyricsTop) > 0.1;
      changed = changed || moved;
      const same = last !== null
        && Math.abs(frame.beatHeight - last.beatHeight) < 0.05
        && Math.abs(frame.lyricsHeight - last.lyricsHeight) < 0.05
        && Math.abs(frame.lyricsTop - last.lyricsTop) < 0.05;
      stable = same ? stable + 1 : 0;
      last = frame;
      if ((changed && stable >= 8) || state.__simFrames!.length > 300) {
        state.__simDone = true;
        return;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await page.waitForFunction(() => ((window as unknown as { __simFrames?: unknown[] }).__simFrames?.length ?? 0) >= 2);
  await page.locator(".lyrics-panel .pane-toggle").click();
  await page.waitForFunction(() => (window as unknown as { __simDone?: boolean }).__simDone === true, undefined, { timeout: 5000, polling: 50 });
  return page.evaluate(() => (window as unknown as { __simFrames: PanelFrame[] }).__simFrames);
}

function firstChangedIndex(frames: PanelFrame[]): number {
  const initial = frames[0]!;
  for (let index = 1; index < frames.length; index += 1) {
    const frame = frames[index]!;
    if (Math.abs(frame.beatHeight - initial.beatHeight) > 0.1
      || Math.abs(frame.lyricsHeight - initial.lyricsHeight) > 0.1
      || Math.abs(frame.lyricsTop - initial.lyricsTop) > 0.1) return index;
  }
  throw new Error("no frame changed after toggling Lyrics");
}

function assertMetricMotion(frames: PanelFrame[], startIndex: number, metric: keyof PanelFrame, label: string): void {
  const initial = frames[0]![metric];
  const target = frames[frames.length - 1]![metric];
  const direction = Math.sign(target - initial);
  const total = Math.abs(target - initial);
  assert.ok(direction !== 0, `${label} did not change`);
  assert.ok(total > 100, `${label} total movement ${total.toFixed(1)}px is too small`);
  const min = Math.min(initial, target) - 3;
  const max = Math.max(initial, target) + 3;
  let previous = initial;
  let intermediate = 0;
  let firstDelta = 0;
  for (let index = startIndex; index < frames.length; index += 1) {
    const value = frames[index]![metric];
    assert.ok(value >= min && value <= max, `${label} jumped opposite or overshot at frame ${index}: ${value} (initial ${initial}, target ${target})`);
    const delta = value - previous;
    assert.ok(delta * direction >= -1.5, `${label} moved backwards at frame ${index}: ${previous} -> ${value}`);
    if (index === startIndex) firstDelta = value - initial;
    if (Math.abs(value - initial) > 1 && Math.abs(value - target) > 1) intermediate += 1;
    previous = value;
  }
  assert.ok(firstDelta * direction > 0, `${label} first changed frame moved the wrong way (${firstDelta.toFixed(1)}px)`);
  assert.ok(Math.abs(firstDelta) <= total * 0.6, `${label} first-frame jump ${Math.abs(firstDelta).toFixed(1)}px of ${total.toFixed(1)}px`);
  assert.ok(intermediate >= 3, `${label} had only ${intermediate} intermediate frame(s); expected a smooth animation`);
}

function assertLyricsTransition(frames: PanelFrame[], direction: "collapse" | "expand"): void {
  const start = firstChangedIndex(frames);
  for (const metric of METRICS) assertMetricMotion(frames, start, metric, `${direction} ${metric}`);
  const initial = frames[0]!;
  const target = frames[frames.length - 1]!;
  if (direction === "collapse") {
    assert.ok(target.beatHeight > initial.beatHeight + 100, "tempo panel should grow when lyrics collapses");
    assert.ok(target.lyricsHeight < initial.lyricsHeight - 100, "lyrics panel should shrink when lyrics collapses");
    return;
  }
  assert.ok(target.beatHeight < initial.beatHeight - 100, "tempo panel should shrink when lyrics expands");
  assert.ok(target.lyricsHeight > initial.lyricsHeight + 100, "lyrics panel should grow when lyrics expands");
}

function assertLayoutMatches(before: PanelFrame, after: PanelFrame): void {
  for (const metric of METRICS) {
    assert.ok(Math.abs(before[metric] - after[metric]) <= 0.5, `${metric} did not return to original layout: ${before[metric]} vs ${after[metric]}`);
  }
}
