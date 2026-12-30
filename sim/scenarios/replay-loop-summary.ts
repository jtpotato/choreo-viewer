import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { assertInvariants, defineScenario, IPAD_VIEWPORTS, loadVideo, settle, type SimSession } from "../harness";
import {
  assertNoInvalidReadouts,
  collapsePane,
  ensurePaneExpanded,
  loadSection,
  markLoopAt,
  readLastVideoKey,
  saveSection,
  setBpm,
  waitForOfflineSaved,
  waitForRestoredVideo,
} from "./_fixtures";

interface LoopUi {
  footer: string;
  summary: string;
  stepper: string;
  markA: string;
  markB: string;
  region: boolean;
  sections: number;
  sectionsSummary: string;
}

/**
 * Bug replay (fixed in 862018d): the collapsed Loop header summary was built from the
 * BARS stepper (e.g. "4 bars · A–B") instead of the active loop length, so a 1-bar loop
 * showed "1 bar" in the footer and "4 bars · A–B" in the header. Asserts the summary
 * matches the footer for a marked/saved/loaded 1-bar loop (including after reload) and
 * falls back to the stepper when no loop is active.
 */
export default defineScenario({
  name: "replay-loop-summary",
  tags: ["replay", "loop"],
  viewports: [IPAD_VIEWPORTS[0]],
  run: async (ctx) => {
    const page = ctx.session.page;
    await loadVideo(page, ctx.media.landscape.path);
    await setBpm(page, 120);
    await runMarkedLoop(page);
    await runSectionLoop(ctx.session, page);
    await assertNoInvalidReadouts(page);
    await assertInvariants(page);
    ctx.log("collapsed Loop summary matched footer for marked, saved/loaded and reloaded 1-bar loops");
  },
});

function assertLoopUi(ui: LoopUi, expected: Partial<LoopUi>): void {
  for (const [key, value] of Object.entries(expected)) {
    assert.equal(ui[key as keyof LoopUi], value, `loop UI ${key}`);
  }
  if (ui.footer) assert.equal(ui.summary, `${ui.footer} · A–B`, "loop summary should match the footer bar count");
  else assert.equal(ui.summary, ui.stepper, "loop summary should fall back to the bars stepper");
}

async function readLoopUi(page: Page): Promise<LoopUi> {
  const core = await page.evaluate(() => {
    const text = (selector: string): string => {
      const element = document.querySelector(selector);
      return element ? (element.textContent ?? "").trim() : "";
    };
    const markButtons = document.querySelectorAll(".loop-actions .mark-button");
    const markA = markButtons[0];
    const markB = markButtons[1];
    return {
      footer: text(".loop-footer > span"),
      summary: text('.loop-editor .pane-toggle[data-pane="loop"] .pane-summary'),
      stepper: text(".bar-stepper strong"),
      markA: markA ? (markA.textContent ?? "").replace(/^A/, "") : "",
      markB: markB ? (markB.textContent ?? "").replace(/^B/, "") : "",
      region: Boolean(document.querySelector(".loop-region")),
      sections: document.querySelectorAll(".saved-sections li").length,
      sectionsSummary: text('.saved-sections .pane-toggle[data-pane="sections"] .pane-summary'),
    };
  });
  return {
    ...core,
    summary: core.summary.replace(/^\s*·\s*/, "").trim(),
    sectionsSummary: core.sectionsSummary.replace(/^\s*·\s*/, "").trim(),
  };
}

async function runMarkedLoop(page: Page): Promise<void> {
  await markLoopAt(page, "start", 0);
  const start = await readLoopUi(page);
  assertLoopUi(start, { footer: "4 bars", summary: "4 bars · A–B", stepper: "4 bars", markA: "Bar 1", markB: "Bar 5", region: true });
  await markLoopAt(page, "end", 2);
  const oneBar = await readLoopUi(page);
  assertLoopUi(oneBar, { footer: "1 bar", summary: "1 bar · A–B", stepper: "4 bars", markA: "Bar 1", markB: "Bar 2", region: true });
  assert.notEqual(oneBar.stepper, oneBar.footer, "test setup should keep the bars stepper at 4 while the loop is 1 bar");
  await collapsePane(page, "loop");
  const collapsed = await readLoopUi(page);
  assertLoopUi(collapsed, { footer: "1 bar", summary: "1 bar · A–B", stepper: "4 bars" });
  assert.equal(await page.locator('.pane-toggle[data-pane="loop"]').getAttribute("aria-expanded"), "false");
}

async function runSectionLoop(session: SimSession, page: Page): Promise<void> {
  await saveSection(page);
  const saved = await readLoopUi(page);
  assertLoopUi(saved, { footer: "1 bar", summary: "1 bar · A–B", stepper: "4 bars", sections: 1, sectionsSummary: "1" });
  assert.match((await page.locator(".saved-sections li").first().textContent()) ?? "", /Section 1/);
  await ensurePaneExpanded(page, "loop");
  await page.locator(".loop-footer button").click();
  await settle(page);
  const cleared = await readLoopUi(page);
  assertLoopUi(cleared, { footer: "", summary: "4 bars", stepper: "4 bars", markA: "Set start", markB: "Set end", region: false });
  assert.doesNotMatch(cleared.summary, /A–B/);
  await loadSection(page, 0);
  const loaded = await readLoopUi(page);
  assertLoopUi(loaded, { footer: "1 bar", summary: "1 bar · A–B", stepper: "1 bar", region: true });
  assert.match((await page.locator(".timeline-current time").textContent()) ?? "", /^0:00$/);
  await waitForOfflineSaved(page);
  await readLastVideoKey(page);
  await collapsePane(page, "loop");
  await session.reload({ keepStorage: true });
  await waitForRestoredVideo(page);
  await settle(page);
  const reloaded = await readLoopUi(page);
  assertLoopUi(reloaded, { footer: "1 bar", summary: "1 bar · A–B", stepper: "4 bars", region: true });
  assert.equal(await page.locator('.pane-toggle[data-pane="loop"]').getAttribute("aria-expanded"), "false");
  assert.notEqual(reloaded.stepper, reloaded.footer, "after reload the stepper resets to 4 while the saved loop stays 1 bar");
}
