import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { defineScenario, IPAD_VIEWPORTS } from "../harness";
import { assertBatchCheck } from "../harness/batch";
import { LAST_VIDEO_KEY } from "../../src/components/choreo-constants";
import {
  listOfflineFiles,
  loadVideoFast,
  waitForOfflineSaved,
  waitForRestoredVideo,
  type SimHelpers,
} from "./_fixtures";

export default defineScenario({
  name: "replay-forget-playing",
  tags: ["replay", "persistence"],
  viewports: [IPAD_VIEWPORTS[0]],
  run: async ({ session, media, log }) => {
    const page = session.page;
    await loadVideoFast(page, media.landscape.path);
    await waitForOfflineSaved(page);
    await session.reload({ keepStorage: true });
    await waitForRestoredVideo(page);
    await forgetWhilePlaying(page);
    const after = await page.evaluate(async (key) => {
      const sim = (window as unknown as { __sim: SimHelpers }).__sim;
      await sim.waitFor(() => !document.querySelector(".video-frame video") && localStorage.getItem(key) === null, 5000, "video cleared and last key removed");
      await sim.finish();
      return {
        videoCount: document.querySelectorAll(".video-frame video").length,
        welcomeVisible: Boolean(document.querySelector(".welcome-card")),
        libraryRows: document.querySelectorAll(".library-row").length,
        libraryEmpty: (document.querySelector(".library-empty")?.textContent ?? "").trim(),
        lastKey: localStorage.getItem(key),
      };
    }, LAST_VIDEO_KEY);
    assert.equal(after.videoCount, 0, "forgetting the open video should close it");
    assert.ok(after.welcomeVisible, "welcome card should return after forgetting the open video");
    assert.equal(after.libraryRows, 0);
    assert.equal(after.libraryEmpty, "No saved videos");
    assert.equal(after.lastKey, null, "forgetting should clear the last video key");
    assert.deepEqual(await listOfflineFiles(page), [], "forgetting a song should remove its OPFS copy");
    await assertBatchCheck(page, { readouts: true });
    log("forgetting the restored OPFS video while playing closed it cleanly with no console errors");
  },
});

async function forgetWhilePlaying(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    await sim.click(".library-trigger");
    await sim.waitFor(() => sim.visible(document.querySelector(".video-library-menu")), 5000, "library menu open");
    const video = document.querySelector(".video-frame video") as HTMLVideoElement | null;
    if (!video) throw new Error("missing restored video");
    video.currentTime = 20;
    await video.play();
    await sim.waitFor(() => !video.paused && video.currentTime >= 20.05, 5000, "playback started");
    await sim.clickElement(sim.query(".library-remove", 0));
    await sim.clickElement(sim.query(".library-remove", 0));
    await sim.waitFor(() => document.querySelectorAll(".library-row").length === 0, 5000, "library row removed");
    await sim.finish();
  });
}
