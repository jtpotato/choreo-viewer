import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { assertInvariants, defineScenario, IPAD_VIEWPORTS, loadVideo, settle } from "../harness";
import {
  assertNoInvalidReadouts,
  loadSection,
  markLoopAt,
  saveSection,
  seekVideo,
  setBpm,
} from "./_fixtures";

interface LoopState {
  footer: string;
  summary: string;
  stepper: string;
  markA: string;
  markB: string;
  region: boolean;
  sections: number;
  sectionsSummary: string;
  minusDisabled: boolean;
  plusDisabled: boolean;
}

export default defineScenario({
  name: "flow-loop-sections",
  tags: ["flow", "loop"],
  viewports: [IPAD_VIEWPORTS[0]],
  run: async ({ session, media, log }) => {
    const page = session.page;
    await loadVideo(page, media.landscape.path);
    await setBpm(page, 120);
    await runMarkAndBars(page);
    await runClearLoadDelete(page);
    await assertNoInvalidReadouts(page);
    await assertInvariants(page);
    log("marked A/B, stepped bars, cleared, saved/loaded and two-step deleted a section");
  },
});

async function readLoopState(page: Page): Promise<LoopState> {
  return page.evaluate(() => {
    const text = (selector: string): string => {
      const element = document.querySelector(selector);
      return element ? (element.textContent ?? "").trim() : "";
    };
    const markButtons = document.querySelectorAll(".loop-actions .mark-button");
    const stepperButtons = document.querySelectorAll(".bar-stepper button");
    const markA = markButtons[0] as HTMLButtonElement | undefined;
    const markB = markButtons[1] as HTMLButtonElement | undefined;
    const minus = stepperButtons[0] as HTMLButtonElement | undefined;
    const plus = stepperButtons[1] as HTMLButtonElement | undefined;
    const summary = text('.loop-editor .pane-toggle[data-pane="loop"] .pane-summary');
    const sectionsSummary = text('.saved-sections .pane-toggle[data-pane="sections"] .pane-summary');
    return {
      footer: text(".loop-footer > span"),
      summary: summary.replace(/^\s*·\s*/, "").trim(),
      stepper: text(".bar-stepper strong"),
      markA: markA ? (markA.textContent ?? "").replace(/^A/, "") : "",
      markB: markB ? (markB.textContent ?? "").replace(/^B/, "") : "",
      region: Boolean(document.querySelector(".loop-region")),
      sections: document.querySelectorAll(".saved-sections li").length,
      sectionsSummary: sectionsSummary.replace(/^\s*·\s*/, "").trim(),
      minusDisabled: minus ? minus.disabled : true,
      plusDisabled: plus ? plus.disabled : true,
    };
  });
}

async function clickBars(page: Page, direction: "up" | "down"): Promise<LoopState> {
  const button = page.locator(".bar-stepper button").nth(direction === "down" ? 0 : 1);
  assert.equal(await button.isDisabled(), false, `bars ${direction} button should be enabled`);
  await button.click();
  await settle(page);
  return readLoopState(page);
}

async function runMarkAndBars(page: Page): Promise<void> {
  await runMarkLoop(page);
  await runBarStepper(page);
}

async function runMarkLoop(page: Page): Promise<void> {
  await markLoopAt(page, "start", 0);
  const start = await readLoopState(page);
  assert.equal(start.footer, "4 bars");
  assert.equal(start.summary, "4 bars · A–B");
  assert.equal(start.markA, "Bar 1");
  assert.equal(start.markB, "Bar 5");
  assert.equal(start.region, true);
  await markLoopAt(page, "end", 2);
  const oneBar = await readLoopState(page);
  assert.equal(oneBar.footer, "1 bar");
  assert.equal(oneBar.summary, "1 bar · A–B");
  assert.equal(oneBar.stepper, "4 bars");
  assert.equal(oneBar.markB, "Bar 2");
}

async function runBarStepper(page: Page): Promise<void> {
  const five = await clickBars(page, "up");
  assert.equal(five.stepper, "5 bars");
  assert.equal(five.footer, "5 bars");
  assert.equal(five.summary, "5 bars · A–B");
  assert.equal(five.markB, "Bar 6");
  const four = await clickBars(page, "down");
  assert.equal(four.footer, "4 bars");
  const three = await clickBars(page, "down");
  assert.equal(three.footer, "3 bars");
  assert.equal(three.summary, "3 bars · A–B");
  assert.equal(three.markB, "Bar 4");
  const two = await clickBars(page, "down");
  assert.equal(two.footer, "2 bars");
  const one = await clickBars(page, "down");
  assert.equal(one.footer, "1 bar");
  assert.equal(one.summary, "1 bar · A–B");
  assert.equal(one.minusDisabled, true, "bars stepper should stop at 1 bar");
  const backTwo = await clickBars(page, "up");
  assert.equal(backTwo.footer, "2 bars");
  const backOne = await clickBars(page, "down");
  assert.equal(backOne.footer, "1 bar");
  assert.equal(backOne.summary, "1 bar · A–B");
}

async function runClearLoadDelete(page: Page): Promise<void> {
  await saveSection(page);
  const saved = await readLoopState(page);
  assert.equal(saved.sections, 1);
  assert.equal(saved.sectionsSummary, "1");
  assert.match((await page.locator(".saved-sections li").first().textContent()) ?? "", /Section 1.*M1 B1 – M2 B1/);
  assert.equal(await page.locator('.pane-body[data-pane="sections"]').getAttribute("data-expanded"), "true");
  await page.locator(".loop-footer button").click();
  await settle(page);
  const cleared = await readLoopState(page);
  assert.equal(cleared.footer, "");
  assert.equal(cleared.region, false);
  assert.equal(cleared.markA, "Set start");
  assert.equal(cleared.markB, "Set end");
  assert.equal(cleared.summary, "1 bar");
  assert.equal(cleared.sections, 1, "clearing the active loop should keep saved sections");
  await seekVideo(page, 5);
  await loadSection(page, 0);
  const loaded = await readLoopState(page);
  assert.equal(loaded.footer, "1 bar");
  assert.equal(loaded.summary, "1 bar · A–B");
  assert.equal(loaded.stepper, "1 bar");
  assert.equal(loaded.region, true);
  assert.equal(await page.locator(".timeline-current time").textContent(), "0:00");
  await deleteSectionChecked(page);
  const deleted = await readLoopState(page);
  assert.equal(deleted.sections, 0);
  assert.equal(deleted.sectionsSummary, "0");
  assert.equal(deleted.footer, "1 bar", "deleting a saved section should not clear the active loop");
  assert.match((await page.locator(".saved-sections .pane-body-content").textContent()) ?? "", /No saved sections/);
}

async function deleteSectionChecked(page: Page): Promise<void> {
  const remove = page.locator(".saved-section-delete").first();
  const before = await page.locator(".saved-sections li").count();
  const label = (await remove.getAttribute("aria-label")) ?? "";
  assert.equal(label, "Delete Section 1");
  await remove.click();
  const confirmLabel = (await remove.getAttribute("aria-label")) ?? "";
  assert.equal(confirmLabel, "Confirm deleting Section 1");
  assert.equal(await remove.textContent(), "Delete?");
  assert.equal(await page.locator(".saved-sections li").count(), before, "first delete click should not remove the section");
  await remove.click();
  await page.waitForFunction((count) => document.querySelectorAll(".saved-sections li").length < count, before, { timeout: 5000 });
  await settle(page);
}
