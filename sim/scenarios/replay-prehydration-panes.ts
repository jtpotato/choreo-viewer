import assert from "node:assert/strict";
import type { Page, Route } from "playwright-core";
import { defineScenario, IPAD_VIEWPORTS, waitForAppReady, type ScenarioContext } from "../harness";
import { assertBatchCheck } from "../harness/batch";
import {
  loadVideoFast,
  makePracticeConfig,
  readLastVideoKey,
  seedPanes,
  seedVideoConfig,
  waitForOfflineSaved,
  waitForRestoredVideo,
  type Rect,
  type SimHelpers,
} from "./_fixtures";

interface RailSnapshot {
  attrs: string[];
  beat: Rect | null;
  lyrics: Rect | null;
  hydrated: boolean;
  video: boolean;
  tempoRows: string[];
  bpmValue: string;
}

/**
 * Bug replay (fixed in 862018d): the pre-hydration boot script only wrote pane attributes
 * present in storage, so with stored {"lyrics":false} the Tempo panel did not grow before
 * hydration and the rail snapped ~386px when React mounted. Blocks JS chunks to measure
 * the SSR layout, then asserts the hydrated rail is identical (no snap) with saved tempo
 * state restored from storage.
 */
export default defineScenario({
  name: "replay-prehydration-panes",
  tags: ["replay", "layout", "boot"],
  viewports: [IPAD_VIEWPORTS[0]],
  run: runPrehydrationReplay,
});

async function runPrehydrationReplay(ctx: ScenarioContext): Promise<void> {
  const { session, media, log } = ctx;
  const page = session.page;
  await loadVideoFast(page, media.landscape.path);
  await waitForOfflineSaved(page);
  const key = await readLastVideoKey(page);
  await seedVideoConfig(page, key, makePracticeConfig({
    durationSeconds: 30,
    tempoMap: [{ startTime: 0, bpm: 120 }, { startTime: 2, bpm: 128 }],
  }));
  await seedPanes(page, { lyrics: false });
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const handler = async (route: Route): Promise<void> => {
    await gate;
    await route.continue();
  };
  await page.route("**/*.js", handler);
  await page.goto(`${session.baseUrl}/choreo-viewer/`, { waitUntil: "commit", timeout: 30000 });
  await waitForPreHydrationMarkup(page);
  const pre = await railSnapshot(page);
  release();
  await waitForAppReady(page);
  await waitForRestoredVideo(page);
  await page.unroute("**/*.js", handler);
  const post = await railSnapshot(page);
  assertPreHydrationRail(pre, post);
  await assertBatchCheck(page, { readouts: true });
  log(`pre-hydration tempo ${pre.beat?.height}px / lyrics ${pre.lyrics?.height}px matched post-hydration ${post.beat?.height}px / ${post.lyrics?.height}px`);
}

async function waitForPreHydrationMarkup(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    await sim.waitFor(() => {
      const shell = document.querySelector(".app-shell");
      const tools = document.querySelector(".tools-column");
      return Boolean(shell && tools && getComputedStyle(tools).display === "flex" && document.styleSheets.length > 0);
    }, 10000, "pre-hydration markup");
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => resolve());
      });
    });
  });
}

async function railSnapshot(page: Page): Promise<RailSnapshot> {
  return page.evaluate(() => {
    const rect = (selector: string) => {
      const element = document.querySelector(selector);
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return { top: box.top, bottom: box.bottom, left: box.left, right: box.right, width: box.width, height: box.height };
    };
    const shell = document.querySelector(".app-shell");
    const input = document.querySelector('input[aria-label="Tempo in beats per minute"]') as HTMLInputElement | null;
    return {
      attrs: Array.from(document.documentElement.attributes)
        .map((attribute) => `${attribute.name}=${attribute.value}`)
        .filter((entry) => entry.startsWith("data-pane"))
        .sort(),
      beat: rect(".beat-panel"),
      lyrics: rect(".lyrics-panel"),
      hydrated: Boolean(shell && Object.keys(shell).some((name) => name.startsWith("__reactProps$"))),
      video: Boolean(document.querySelector(".video-frame video")),
      tempoRows: Array.from(document.querySelectorAll(".tempo-changes .tempo-segment-bpm")).map((row) => row.textContent ?? ""),
      bpmValue: input?.value ?? "",
    };
  });
}

function assertPreHydrationRail(pre: RailSnapshot, post: RailSnapshot): void {
  assert.equal(pre.hydrated, false, "page should not be hydrated while JS chunks are held");
  assert.equal(pre.video, false, "video should not auto-open before hydration");
  assert.deepEqual(pre.attrs, ["data-pane-loop=expanded", "data-pane-lyrics=collapsed", "data-pane-tempo=expanded"], "boot script should write default pane attributes");
  assert.ok(pre.beat && pre.lyrics, "pre-hydration rail panels should be present");
  assert.equal(post.hydrated, true, "page should hydrate after releasing JS chunks");
  assert.equal(post.video, true, "saved video should restore from OPFS after hydration");
  assert.deepEqual(post.attrs, [], "boot attributes should be cleared after hydration");
  assert.deepEqual(post.tempoRows, ["120 BPM", "128 BPM"], "saved tempo map should restore");
  assert.equal(post.bpmValue, "120", "saved BPM should restore");
  assert.ok(post.beat && post.lyrics, "post-hydration rail panels should be present");
  assert.ok(post.beat.height > 600, `hydrated tempo panel should fill the rail, got ${post.beat.height}px`);
  assert.ok(post.lyrics.height <= 60, `collapsed lyrics panel should stay compact, got ${post.lyrics.height}px`);
  assertRectMatches(pre.beat, post.beat, "tempo panel");
  assertRectMatches(pre.lyrics, post.lyrics, "lyrics panel");
}

function assertRectMatches(before: Rect, after: Rect, label: string): void {
  for (const key of ["top", "bottom", "height"] as const) {
    assert.ok(Math.abs(before[key] - after[key]) <= 1, `${label} ${key} snapped from ${before[key]} to ${after[key]}`);
  }
}
