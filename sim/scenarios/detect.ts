import assert from "node:assert/strict";
import { defineScenario, IPAD_VIEWPORTS } from "../harness";
import { assertBatchCheck } from "../harness/batch";
import { loadVideoFast, type SimHelpers } from "./_fixtures";

export default defineScenario({
  name: "detect",
  tags: ["tempo"],
  viewports: [IPAD_VIEWPORTS[0]],
  run: async ({ session, media, log }) => {
    const page = session.page;
    await loadVideoFast(page, media.landscape.path);
    const state = await page.evaluate(async () => {
      const sim = (window as unknown as { __sim: SimHelpers }).__sim;
      await sim.click(".analyze-button");
      const statusReady = (): boolean => {
        const status = document.querySelector(".analysis-status");
        return Boolean(status && /Detected|No clear|failed/i.test(status.textContent ?? ""));
      };
      await sim.waitFor(statusReady, 120000, "tempo analysis");
      const input = document.querySelector('input[aria-label="Tempo in beats per minute"]') as HTMLInputElement | null;
      await sim.waitFor(() => Boolean(input?.value), 5000, "tempo input populated");
      return {
        status: (document.querySelector(".analysis-status")?.textContent ?? "").trim(),
        bpm: Number(input?.value ?? Number.NaN),
        rows: Array.from(document.querySelectorAll(".tempo-changes li .tempo-segment-bpm")).map((el) => (el.textContent ?? "").trim()),
        ticks: document.querySelectorAll(".track-ticks i").length,
      };
    });
    assert.match(state.status, /Detected 120 BPM/, `unexpected analysis status: ${state.status}`);
    assert.ok(Math.abs(state.bpm - 120) <= 1, `expected ~120 BPM, got ${state.bpm}`);
    assert.ok(state.rows.length >= 1, "tempo list should show the detected tempo");
    assert.match(state.rows[0] ?? "", /^120(\.\d+)? BPM$/);
    assert.ok(state.ticks > 0, "timeline should show bar ticks for the detected grid");
    await assertBatchCheck(page, { invariants: ["no-console-errors", "page-fit"] });
    log(`detected ${state.status}; ${state.rows.length} tempo row(s), ${state.ticks} bar ticks`);
  },
});
