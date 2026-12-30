import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { defineScenario, IPAD_VIEWPORTS } from "../harness";
import { assertBatchCheck } from "../harness/batch";
import {
  clickControl,
  loadSection,
  loadVideoFast,
  markLoopAt,
  readAttribute,
  readText,
  saveSection,
  seekVideo,
  setBpm,
  type SimHelpers,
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
    await loadVideoFast(page, media.landscape.path);
    await setBpm(page, 120);
    await runMarkAndBars(page);
    await runClearLoadDelete(page);
    await assertBatchCheck(page, { readouts: true });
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
  const index = direction === "down" ? 0 : 1;
  const enabled = await page.evaluate((target) => {
    const button = document.querySelectorAll(".bar-stepper button")[target] as HTMLButtonElement | undefined;
    return Boolean(button && !button.disabled);
  }, index);
  assert.equal(enabled, true, `bars ${direction} button should be enabled`);
  await clickControl(page, ".bar-stepper button", index);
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
  assert.match(await readText(page, ".saved-sections li", 0), /Section 1.*M1 B1 – M2 B1/);
  assert.equal(await readAttribute(page, '.pane-body[data-pane="sections"]', "data-expanded"), "true");
  await clickControl(page, ".loop-footer button");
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
  assert.equal(await readText(page, ".timeline-current time"), "0:00");
  await deleteSectionChecked(page);
  const deleted = await readLoopState(page);
  assert.equal(deleted.sections, 0);
  assert.equal(deleted.sectionsSummary, "0");
  assert.equal(deleted.footer, "1 bar", "deleting a saved section should not clear the active loop");
  assert.match(await readText(page, ".saved-sections .pane-body-content"), /No saved sections/);
}

async function deleteSectionChecked(page: Page): Promise<void> {
  const state = await page.evaluate(async () => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    const before = document.querySelectorAll(".saved-sections li").length;
    const button = sim.query(".saved-section-delete", 0);
    const label = button.getAttribute("aria-label") ?? "";
    await sim.clickElement(button);
    return {
      before,
      label,
      confirmLabel: button.getAttribute("aria-label") ?? "",
      text: button.textContent ?? "",
      count: document.querySelectorAll(".saved-sections li").length,
    };
  });
  assert.equal(state.label, "Delete Section 1");
  assert.equal(state.confirmLabel, "Confirm deleting Section 1");
  assert.equal(state.text, "Delete?");
  assert.equal(state.count, state.before, "first delete click should not remove the section");
  await page.evaluate(async (before) => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    await sim.clickElement(sim.query(".saved-section-delete", 0));
    await sim.waitFor(() => document.querySelectorAll(".saved-sections li").length < before, 5000, "section deleted");
    await sim.finish();
  }, state.before);
}
