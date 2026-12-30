import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { assertInvariants, defineScenario, IPAD_VIEWPORTS, measureLayout, settle, type ScenarioContext } from "../harness";
import { PANE_IDS, PANE_STATE_KEY, type PaneId } from "../../src/lib/pane-store";
import {
  assertNoInvalidReadouts,
  collapsePane,
  elementRect,
  ensurePaneExpanded,
  loadVideoWithFixtures,
  makePracticeConfig,
  paneBodyReport,
  paneStates,
  waitForOfflineSaved,
  waitForRestoredVideo,
} from "./_fixtures";

const PANEL_SELECTORS: Record<PaneId, string> = {
  tempo: ".beat-panel",
  lyrics: ".lyrics-panel",
  loop: ".loop-editor",
  sections: ".saved-sections",
};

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
    await assertNoInvalidReadouts(page);
    await assertInvariants(page);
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
  assert.equal(await page.locator(`.pane-toggle[data-pane="${pane}"]`).getAttribute("aria-expanded"), "false");
}

async function assertExpanded(page: Page, pane: PaneId): Promise<void> {
  const report = await paneBodyReport(page, pane);
  assert.equal(report.inert, false, `${pane} body should not be inert`);
  assert.equal(report.ariaHidden, null, `${pane} body should not be aria-hidden`);
  assert.equal(report.expanded, "true", `${pane} body should be expanded`);
  assert.equal(report.visibility, "visible", `${pane} body should be visible`);
  assert.equal(report.focusBlocked, false, `${pane} body controls should be focusable`);
  assert.equal(await page.locator(`.pane-toggle[data-pane="${pane}"]`).getAttribute("aria-expanded"), "true");
}

function assertRectsMatch(before: Awaited<ReturnType<typeof elementRect>>, after: Awaited<ReturnType<typeof elementRect>>, label: string): void {
  for (const key of ["top", "bottom", "left", "right", "width", "height"] as const) {
    assert.ok(Math.abs(before[key] - after[key]) <= 1, `${label} ${key} changed after re-expanding: ${before[key]} -> ${after[key]}`);
  }
}

async function testStageGrowth(page: Page): Promise<void> {
  const layoutBefore = await measureLayout(page);
  const before = layoutBefore.elements.videoFrame;
  assert.ok(before?.visible, "video frame should be visible");
  assert.equal((await paneStates(page)).loop, true);
  assert.equal((await paneStates(page)).sections, true);
  await collapsePane(page, "loop");
  await collapsePane(page, "sections");
  const layoutAfter = await measureLayout(page);
  const after = layoutAfter.elements.videoFrame;
  assert.ok(after, "video frame rect missing");
  assert.ok(after.height > before.height + 20, `collapsing Loop and Sections should grow the stage: ${before.height} -> ${after.height}`);
  await ensurePaneExpanded(page, "loop");
  await ensurePaneExpanded(page, "sections");
  const restored = (await measureLayout(page)).elements.videoFrame;
  assert.ok(restored);
  assert.ok(Math.abs(restored.height - before.height) <= 1, `stage height should restore: ${before.height} vs ${restored.height}`);
}

async function testPaneToggle(page: Page, pane: PaneId): Promise<void> {
  await ensurePaneExpanded(page, pane);
  const selector = PANEL_SELECTORS[pane];
  const before = await elementRect(page, selector);
  const toggle = page.locator(`.pane-toggle[data-pane="${pane}"]`);
  await toggle.click();
  await page.waitForFunction((paneId) => document.querySelector(`.pane-toggle[data-pane="${paneId}"]`)?.getAttribute("aria-expanded") === "false", pane, { timeout: 5000 });
  await settle(page);
  await assertCollapsed(page, pane);
  await toggle.click();
  await page.waitForFunction((paneId) => document.querySelector(`.pane-toggle[data-pane="${paneId}"]`)?.getAttribute("aria-expanded") === "true", pane, { timeout: 5000 });
  await settle(page);
  await assertExpanded(page, pane);
  const after = await elementRect(page, selector);
  assertRectsMatch(before, after, `${pane} panel`);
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
  await session.reload({ keepStorage: true });
  await waitForRestoredVideo(page);
  await settle(page);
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
