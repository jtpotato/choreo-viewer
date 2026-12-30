import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { defineScenario, IPAD_VIEWPORTS } from "../harness";
import { assertBatchCheck } from "../harness/batch";
import {
  editTempoRow,
  ensureTempoChangeMedia,
  loadVideoFast,
  openTempoChangeForm,
  submitTempoChangeForm,
  type SimHelpers,
} from "./_fixtures";

interface TempoUi {
  status: string;
  times: string[];
  bpms: string[];
  bpmValue: string;
  nowBpm: string;
  rowCount: number;
  ticks: string[];
}

export default defineScenario({
  name: "flow-tempo-change",
  tags: ["flow", "tempo"],
  viewports: [IPAD_VIEWPORTS[0]],
  run: async ({ session, log }) => {
    const page = session.page;
    const detected = await runDetect(page);
    await runAddEditDelete(page, detected);
    await assertBatchCheck(page, { readouts: true });
    log(`${detected.status}; added, edited and two-step deleted a tempo change with bar ticks updating each time`);
  },
});

function parsePreciseTime(text: string): number {
  const match = /^(\d+):(\d+(?:\.\d+)?)$/.exec(text);
  assert.ok(match, `unexpected precise time format: ${text}`);
  return Number(match[1]) * 60 + Number(match[2]);
}

async function readTempoUi(page: Page): Promise<TempoUi> {
  return page.evaluate(() => {
    const text = (selector: string): string => {
      const element = document.querySelector(selector);
      return element ? (element.textContent ?? "").trim() : "";
    };
    const input = document.querySelector('input[aria-label="Tempo in beats per minute"]') as HTMLInputElement | null;
    return {
      status: text(".analysis-status"),
      times: Array.from(document.querySelectorAll(".tempo-changes .tempo-segment-time")).map((el) => (el.textContent ?? "").trim()),
      bpms: Array.from(document.querySelectorAll(".tempo-changes .tempo-segment-bpm")).map((el) => (el.textContent ?? "").trim()),
      bpmValue: input ? input.value : "",
      nowBpm: text(".tempo-now-row strong"),
      rowCount: document.querySelectorAll(".tempo-changes li").length,
      ticks: Array.from(document.querySelectorAll(".track-ticks i")).map((el) => (el as HTMLElement).style.left),
    };
  });
}

async function runDetect(page: Page): Promise<{ status: string; ticks: string[]; times: string[] }> {
  await loadVideoFast(page, await ensureTempoChangeMedia());
  await page.evaluate(async () => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    await sim.click(".analyze-button");
    await sim.waitFor(() => {
      const status = document.querySelector(".analysis-status");
      return Boolean(status && /Detected|No clear|failed/i.test(status.textContent ?? ""));
    }, 120000, "tempo analysis");
    await sim.waitFor(() => {
      const status = document.querySelector(".analysis-status")?.textContent ?? "";
      const input = document.querySelector('input[aria-label="Tempo in beats per minute"]') as HTMLInputElement | null;
      return !/Detected/.test(status) || Boolean(input && input.value !== "");
    }, 5000, "detected bpm input");
  });
  const ui = await readTempoUi(page);
  assert.match(ui.status, /^Detected 120(\.\d+)? BPM · 2 tempo changes$/, `unexpected analysis status: ${ui.status}`);
  assert.equal(ui.rowCount, 2, "detected tempo map should show two rows");
  assert.equal(ui.times.length, 2);
  const first = parsePreciseTime(ui.times[0] ?? "");
  const boundary = parsePreciseTime(ui.times[1] ?? "");
  assert.ok(first <= 0.5, `first tempo segment should start near 0s, got ${first}s`);
  assert.ok(Math.abs(boundary - 30) <= 1.5, `tempo change should land near 30s, got ${boundary}s`);
  const firstBpm = Number.parseFloat(ui.bpms[0] ?? "");
  const secondBpm = Number.parseFloat(ui.bpms[1] ?? "");
  assert.ok(Math.abs(firstBpm - 120) <= 1, `expected first tempo near 120 BPM, got ${firstBpm}`);
  assert.ok(Math.abs(secondBpm - 140) <= 1.5, `expected second tempo near 140 BPM, got ${secondBpm}`);
  assert.ok(Math.abs(Number(ui.bpmValue) - 120) <= 1, `expected BPM input near 120, got ${ui.bpmValue}`);
  assert.ok(ui.ticks.length > 0, "timeline should show bar ticks after detection");
  return { status: ui.status, ticks: ui.ticks, times: ui.times };
}

async function runAddEditDelete(page: Page, detected: { ticks: string[]; times: string[] }): Promise<void> {
  const baselineTicks = detected.ticks;
  const prefill = await openTempoChangeForm(page, 10);
  assert.equal(prefill, "120", "add form should prefill the BPM at the playhead");
  await submitTempoChangeForm(page, 150);
  const added = await readTempoUi(page);
  assert.equal(added.rowCount, 3, "adding a tempo change should create a third row");
  assert.deepEqual(added.times, [detected.times[0], "0:10.000", detected.times[1]]);
  assert.deepEqual(added.bpms, ["120 BPM", "150 BPM", "140 BPM"]);
  assert.equal(added.nowBpm, "150 BPM");
  assert.notDeepEqual(added.ticks, baselineTicks, "bar ticks should update after adding a tempo change");
  await editTempoRow(page, 1, 160);
  const edited = await readTempoUi(page);
  assert.deepEqual(edited.bpms, ["120 BPM", "160 BPM", "140 BPM"]);
  assert.equal(edited.nowBpm, "160 BPM");
  assert.notDeepEqual(edited.ticks, added.ticks, "bar ticks should update after editing a tempo change");
  await deleteTempoRowChecked(page, 1);
  const deleted = await readTempoUi(page);
  assert.equal(deleted.rowCount, 2);
  assert.deepEqual(deleted.times, [detected.times[0], detected.times[1]]);
  assert.deepEqual(deleted.bpms, ["120 BPM", "140 BPM"]);
  assert.equal(deleted.nowBpm, "120 BPM");
  assert.equal(deleted.ticks.length, baselineTicks.length, "bar tick count should return to the detected grid after deleting the change");
  assert.notDeepEqual(deleted.ticks, edited.ticks, "bar ticks should update after deleting the change");
  assert.equal(deleted.ticks[0], "0%", "rebuilt grid should start at the first bar");
}

async function deleteTempoRowChecked(page: Page, rowIndex: number): Promise<void> {
  const state = await page.evaluate(async (index) => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    const before = document.querySelectorAll(".tempo-changes li").length;
    const row = sim.query(".tempo-changes li", index);
    const button = row.querySelector(".tempo-segment-delete") as HTMLElement | null;
    if (!button) throw new Error(`missing delete button for tempo row ${index}`);
    await sim.clickElement(button);
    return {
      before,
      label: button.getAttribute("aria-label") ?? "",
      text: button.textContent ?? "",
      count: document.querySelectorAll(".tempo-changes li").length,
    };
  }, rowIndex);
  assert.ok(state.label.startsWith("Confirm deleting tempo change"), `first delete click should ask for confirmation, got ${state.label}`);
  assert.equal(state.text, "Delete?");
  assert.equal(state.count, state.before, "first delete click should not remove the row");
  await page.evaluate(async ({ index, before }) => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    const row = sim.query(".tempo-changes li", index);
    const button = row.querySelector(".tempo-segment-delete") as HTMLElement | null;
    if (!button) throw new Error(`missing delete button for tempo row ${index}`);
    await sim.clickElement(button);
    await sim.waitFor(() => document.querySelectorAll(".tempo-changes li").length < before, 5000, "tempo row deleted");
    await sim.finish();
  }, { index: rowIndex, before: state.before });
}
