import assert from "node:assert/strict";
import { defineScenario, IPAD_VIEWPORTS, measureLayout } from "../harness";
import { assertBatchCheck } from "../harness/batch";
import { loadVideoFast } from "./_fixtures";

export default defineScenario({
  name: "open-video",
  tags: ["video", "layout"],
  viewports: [IPAD_VIEWPORTS[0]],
  run: async ({ session, media, log }) => {
    await loadVideoFast(session.page, media.landscape.path);
    const layout = await measureLayout(session.page);
    assert.ok(layout.elements.videoFrame?.visible, "video frame should be visible");
    assert.ok(layout.elements.transport?.visible, "transport should be visible");
    assert.ok(layout.elements.play?.visible, "play control should be visible");
    assert.ok(layout.elements.timelineSeek?.visible, "timeline seek should be visible");
    await assertBatchCheck(session.page, {
      invariants: [
        "page-fit",
        "transport-visible",
        "no-horizontal-overflow",
        "touch-targets-44",
        "no-clipped-panes",
        "no-console-errors",
      ],
    });
    const shot = await session.screenshot("video-loaded");
    log(`video loaded, page ${layout.scrollHeight}/${layout.clientHeight}, screenshot ${shot}`);
  },
});
