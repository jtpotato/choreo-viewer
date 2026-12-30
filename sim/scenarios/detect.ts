import assert from "node:assert/strict";
import { assertInvariants, defineScenario, IPAD_VIEWPORTS, loadVideo } from "../harness";

export default defineScenario({
  name: "detect",
  tags: ["tempo"],
  viewports: [IPAD_VIEWPORTS[0]],
  run: async ({ session, media, log }) => {
    await loadVideo(session.page, media.landscape.path);
    await session.page.locator(".analyze-button").click();
    await session.page.waitForFunction(() => {
      const status = document.querySelector(".analysis-status");
      return Boolean(status && /Detected|No clear|failed/i.test(status.textContent ?? ""));
    }, undefined, { timeout: 120000 });
    const status = (await session.page.locator(".analysis-status").textContent()) ?? "";
    assert.match(status, /Detected 120 BPM/, `unexpected analysis status: ${status}`);
    const bpm = Number(await session.page.locator('input[aria-label="Tempo in beats per minute"]').inputValue());
    assert.ok(Math.abs(bpm - 120) <= 1, `expected ~120 BPM, got ${bpm}`);
    const rows = await session.page.locator(".tempo-changes li .tempo-segment-bpm").allTextContents();
    assert.ok(rows.length >= 1, "tempo list should show the detected tempo");
    assert.match(rows[0] ?? "", /^120(\.\d+)? BPM$/);
    const ticks = await session.page.locator(".track-ticks i").count();
    assert.ok(ticks > 0, "timeline should show bar ticks for the detected grid");
    await assertInvariants(session.page, ["no-console-errors", "page-fit"]);
    log(`detected ${status}; ${rows.length} tempo row(s), ${ticks} bar ticks`);
  },
});
