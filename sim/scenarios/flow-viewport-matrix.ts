import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { assertInvariants, defineScenario, IPAD_VIEWPORTS, measureLayout } from "../harness";
import { PANE_IDS } from "../../src/lib/pane-store";
import {
  assertNoInvalidReadouts,
  collapseAllPanes,
  loadVideoWithFixtures,
  makeLyricsSong,
  makePracticeConfig,
  paneBodyReport,
  paneStates,
} from "./_fixtures";

export default defineScenario({
  name: "flow-viewport-matrix",
  tags: ["flow", "layout", "viewports"],
  viewports: IPAD_VIEWPORTS,
  run: async ({ session, media, viewport, log }) => {
    const page = session.page;
    await loadVideoWithFixtures(page, media.landscape.path, {
      config: makePracticeConfig({
        durationSeconds: 30,
        tempoMap: [{ startTime: 0, bpm: 120 }, { startTime: 2, bpm: 128 }],
        loopStart: 0,
        loopEnd: 2,
        savedLoops: [{ id: "sim-section-1", startBeat: 0, endBeat: 4 }],
      }),
      song: makeLyricsSong(),
    });
    await assertDefaultState(page, viewport.name);
    await assertInvariants(page);
    await assertNoInvalidReadouts(page, `${viewport.name} default`);
    await collapseAllPanes(page);
    await assertCollapsedState(page, viewport.name);
    await assertInvariants(page);
    await assertNoInvalidReadouts(page, `${viewport.name} collapsed`);
    log(`${viewport.name}: default and all-collapsed pane states satisfy every invariant`);
  },
});

async function assertDefaultState(page: Page, viewportName: string): Promise<void> {
  const layout = await measureLayout(page);
  assert.ok(layout.elements.videoFrame?.visible, `${viewportName}: video frame should be visible`);
  assert.ok(layout.elements.transport?.visible, `${viewportName}: transport should be visible`);
  assert.ok(layout.elements.lyricsList?.visible, `${viewportName}: lyrics list should be visible`);
  assert.ok(layout.elements.tempoList?.visible, `${viewportName}: tempo list should be visible`);
  assert.ok(layout.elements.sectionsList?.visible, `${viewportName}: sections list should be visible`);
  const states = await paneStates(page);
  assert.deepEqual(states, { tempo: true, lyrics: true, loop: true, sections: true });
}

async function assertCollapsedState(page: Page, viewportName: string): Promise<void> {
  const states = await paneStates(page);
  for (const pane of PANE_IDS) {
    assert.equal(states[pane], false, `${viewportName}: ${pane} should be collapsed`);
    const report = await paneBodyReport(page, pane);
    assert.equal(report.inert, true, `${viewportName}: ${pane} body should be inert`);
    assert.equal(report.ariaHidden, "true", `${viewportName}: ${pane} body should be aria-hidden`);
    assert.equal(report.expanded, "false", `${viewportName}: ${pane} body should be collapsed`);
  }
  const layout = await measureLayout(page);
  assert.ok(layout.elements.videoFrame?.visible, `${viewportName}: video frame should stay visible when collapsed`);
  assert.ok(layout.elements.transport?.visible, `${viewportName}: transport should stay visible when collapsed`);
}
