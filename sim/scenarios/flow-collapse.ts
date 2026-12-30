import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { defineScenario, IPAD_VIEWPORTS, measureLayout, type ScenarioContext } from "../harness";
import { assertBatchCheck } from "../harness/batch";
import { PANE_IDS, PANE_STATE_KEY, type PaneId } from "../../src/lib/pane-store";
import {
  collapsePane,
  ensurePaneExpanded,
  expandAllPanes,
  fastReload,
  loadVideoWithFixtures,
  makePracticeConfig,
  paneBodyReport,
  paneStates,
  waitForOfflineSaved,
  waitForRestoredVideo,
  type Rect,
  type SimHelpers,
} from "./_fixtures";

const PANEL_SELECTORS: Record<PaneId, string> = {
  tempo: ".beat-panel",
  lyrics: ".lyrics-panel",
  loop: ".loop-editor",
  sections: ".saved-sections",
};

interface ToggleSample {
  frames: number;
  before: Rect;
  after: Rect;
}

export default defineScenario({
  name: "flow-collapse",
  tags: ["flow", "layout", "panes"],
  viewports: [IPAD_VIEWPORTS[0]],
  run: async (ctx) => {
    const page = ctx.session.page;
    await loadVideoWithFixtures(page, ctx.media.landscape.path, {
      config: makePracticeConfig({
        durationSeconds: 30,
        tempoMap: [{ startTime: 0, bpm: 120 }, { startTime: 2, bpm: 128 }],
        savedLoops: [{ id: "sim-section-1", startBeat: 0, endBeat: 4 }],
      }),
    });
    await testStageGrowth(page);
    for (const pane of PANE_IDS) await testPaneToggle(page, pane);
    await testPersistence(ctx);
    await assertBatchCheck(ctx.session.page, { readouts: true });
    ctx.log("collapsed/expanded every pane, verified inert bodies, stage growth and reload persistence");
  },
});

async function assertCollapsed(page: Page, pane: PaneId): Promise<void> {
  const report = await paneBodyReport(page, pane);
  assert.equal(report.inert, true, `${pane} body should be inert`);
  assert.equal(report.ariaHidden, "true", `${pane} body should be aria-hidden`);
  assert.equal(report.expanded, "false", `${pane} body should be collapsed`);
  assert.equal(report.visibility, "hidden", `${pane} body should be hidden`);
  assert.equal(report.focusBlocked, true, `${pane} body controls should not be focusable`);
  assert.equal(report.toggleExpanded, "false", `${pane} toggle should report collapsed`);
}

async function assertExpanded(page: Page, pane: PaneId): Promise<void> {
  const report = await paneBodyReport(page, pane);
  assert.equal(report.inert, false, `${pane} body should not be inert`);
  assert.equal(report.ariaHidden, null, `${pane} body should not be aria-hidden`);
  assert.equal(report.expanded, "true", `${pane} body should be expanded`);
  assert.equal(report.visibility, "visible", `${pane} body should be visible`);
  assert.equal(report.focusBlocked, false, `${pane} body controls should be focusable`);
  assert.equal(report.toggleExpanded, "true", `${pane} toggle should report expanded`);
}

function assertRectsMatch(before: Rect, after: Rect, label: string): void {
  for (const key of ["top", "bottom", "left", "right", "width", "height"] as const) {
    assert.ok(Math.abs(before[key] - after[key]) <= 1, `${label} ${key} changed after re-expanding: ${before[key]} -> ${after[key]}`);
  }
}

async function sampleToggle(page: Page, pane: PaneId, selector: string): Promise<ToggleSample> {
  return page.evaluate(({ paneId, panelSelector }) => new Promise<ToggleSample>((resolve, reject) => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    const read = (): Rect => {
      const box = sim.query(panelSelector).getBoundingClientRect();
      return { top: box.top, bottom: box.bottom, left: box.left, right: box.right, width: box.width, height: box.height };
    };
    const toggle = sim.query(`.pane-toggle[data-pane="${paneId}"]`);
    const before = read();
    let frames = 0;
    const timer = setTimeout(() => reject(new Error(`pane ${paneId} transition did not settle`)), 5000);
    const tick = () => {
      frames += 1;
      if (frames === 2) sim.finishAnimations();
      const running = document.getAnimations().some((animation) => animation.playState === "running");
      if ((frames >= 3 && !running) || frames > 300) {
        clearTimeout(timer);
        resolve({ frames, before, after: read() });
        return;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    toggle.click();
  }), { paneId: pane, panelSelector: selector });
}

async function testStageGrowth(page: Page): Promise<void> {
  const layoutBefore = await measureLayout(page);
  const before = layoutBefore.elements.videoFrame;
  assert.ok(before?.visible, "video frame should be visible");
  const states = await paneStates(page);
  assert.equal(states.loop, true);
  assert.equal(states.sections, true);
  await collapsePane(page, "loop");
  await collapsePane(page, "sections");
  const layoutAfter = await measureLayout(page);
  const after = layoutAfter.elements.videoFrame;
  assert.ok(after, "video frame rect missing");
  assert.ok(after.height > before.height + 20, `collapsing Loop and Sections should grow the stage: ${before.height} -> ${after.height}`);
  await expandAllPanes(page);
  const restored = (await measureLayout(page)).elements.videoFrame;
  assert.ok(restored);
  assert.ok(Math.abs(restored.height - before.height) <= 1, `stage height should restore: ${before.height} vs ${restored.height}`);
}

async function testPaneToggle(page: Page, pane: PaneId): Promise<void> {
  await ensurePaneExpanded(page, pane);
  const selector = PANEL_SELECTORS[pane];
  const collapsedSample = await sampleToggle(page, pane, selector);
  await assertCollapsed(page, pane);
  const expandedSample = await sampleToggle(page, pane, selector);
  await assertExpanded(page, pane);
  assertRectsMatch(collapsedSample.before, expandedSample.after, `${pane} panel`);
  assert.ok(collapsedSample.after.height < collapsedSample.before.height, `${pane} panel should shrink when collapsed`);
  assert.ok(expandedSample.after.height > expandedSample.before.height, `${pane} panel should grow when expanded`);
}

async function testPersistence(ctx: ScenarioContext): Promise<void> {
  const { session, log } = ctx;
  const page = session.page;
  await waitForOfflineSaved(page);
  await collapsePane(page, "tempo");
  await collapsePane(page, "lyrics");
  await ensurePaneExpanded(page, "loop");
  await ensurePaneExpanded(page, "sections");
  const beforeStates = await paneStates(page);
  assert.deepEqual(beforeStates, { tempo: false, lyrics: false, loop: true, sections: true });
  const stored = await page.evaluate((key) => localStorage.getItem(key), PANE_STATE_KEY);
  assert.ok(stored, "pane prefs should be stored");
  assert.deepEqual(JSON.parse(stored) as Record<string, boolean>, beforeStates);
  await fastReload(page);
  await waitForRestoredVideo(page);
  const afterStates = await paneStates(page);
  assert.deepEqual(afterStates, beforeStates, "pane state should persist across reload");
  await assertCollapsed(page, "tempo");
  await assertCollapsed(page, "lyrics");
  await assertExpanded(page, "loop");
  await assertExpanded(page, "sections");
  const storedAfter = await page.evaluate((key) => localStorage.getItem(key), PANE_STATE_KEY);
  assert.deepEqual(JSON.parse(storedAfter ?? "null") as Record<string, boolean>, beforeStates);
  log(`persisted pane prefs ${JSON.stringify(afterStates)} across reload`);
}
