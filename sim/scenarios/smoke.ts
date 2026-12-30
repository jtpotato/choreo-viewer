import assert from "node:assert/strict";
import { assertInvariants, defineScenario, IPAD_VIEWPORTS, measureLayout } from "../harness";

export default defineScenario({
  name: "smoke",
  tags: ["boot"],
  viewports: [IPAD_VIEWPORTS[0]],
  run: async ({ session, log }) => {
    const url = new URL(session.page.url());
    assert.equal(url.pathname, "/choreo-viewer/");
    await assertInvariants(session.page, ["no-console-errors", "no-horizontal-overflow"]);
    const layout = await measureLayout(session.page);
    assert.ok(layout.elements.welcomeCard?.visible, "welcome card should be visible");
    const heading = (await session.page.locator(".welcome-card h1").textContent()) ?? "";
    assert.match(heading, /Practice with your own choreography/);
    const shot = await session.screenshot("welcome");
    log(`welcome visible, screenshot ${shot}`);
  },
});
