import assert from "node:assert/strict";
import { defineScenario, IPAD_VIEWPORTS, measureLayout } from "../harness";
import { assertBatchCheck } from "../harness/batch";

export default defineScenario({
  name: "smoke",
  tags: ["boot"],
  viewports: [IPAD_VIEWPORTS[0]],
  run: async ({ session, log }) => {
    const url = new URL(session.page.url());
    assert.equal(url.pathname, "/choreo-viewer/");
    await assertBatchCheck(session.page, { invariants: ["no-console-errors", "no-horizontal-overflow"] });
    const layout = await measureLayout(session.page);
    assert.ok(layout.elements.welcomeCard?.visible, "welcome card should be visible");
    const heading = await session.page.evaluate(() => document.querySelector(".welcome-card h1")?.textContent ?? "");
    assert.match(heading, /Practice with your own choreography/);
    const shot = await session.screenshot("welcome");
    log(`welcome visible, screenshot ${shot}`);
  },
});
