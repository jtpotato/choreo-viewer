import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { defineScenario, IPAD_VIEWPORTS } from "../harness";
import { assertBatchCheck } from "../harness/batch";
import { LAST_VIDEO_KEY } from "../../src/components/choreo-constants";
import {
  fastReload,
  listOfflineFiles,
  loadVideoFast,
  setBpm,
  waitForOfflineSaved,
  waitForRestoredVideo,
  type SimHelpers,
} from "./_fixtures";

export default defineScenario({
  name: "flow-persistence",
  tags: ["flow", "persistence"],
  viewports: [IPAD_VIEWPORTS[0]],
  run: async ({ session, media, log }) => {
    const page = session.page;
    const opfsSupported = await page.evaluate(() => typeof navigator.storage?.getDirectory === "function");
    assert.equal(opfsSupported, true, "headless Chrome should expose OPFS for this scenario");
    await runSaveAndRestore(page, media.landscape.path);
    await runForget(page);
    await assertBatchCheck(page, { readouts: true });
    log("OPFS offline badge, reload restore without re-picking, and two-step forget verified");
  },
});

async function openLibraryMenu(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    if (!document.querySelector(".video-library-menu")) await sim.click(".library-trigger");
    await sim.waitFor(() => sim.visible(document.querySelector(".video-library-menu")), 5000, "library menu open");
  });
}

async function closeLibraryMenu(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await sim.waitFor(() => !document.querySelector(".video-library-menu"), 5000, "library menu closed");
  });
}

async function waitForOfflineBadge(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    await sim.waitFor(() => {
      const badge = document.querySelector(".library-badge");
      return Boolean(badge && (badge.textContent ?? "").trim() === "Offline");
    }, 15000, "offline badge");
    return (document.querySelector(".library-badge")?.textContent ?? "").trim();
  });
}

async function readTempoRows(page: Page): Promise<string[]> {
  return page.evaluate(() => Array.from(document.querySelectorAll(".tempo-changes .tempo-segment-bpm")).map((row) => (row.textContent ?? "").trim()));
}

async function runSaveAndRestore(page: Page, mediaPath: string): Promise<void> {
  await loadVideoFast(page, mediaPath);
  const files = await waitForOfflineSaved(page);
  assert.equal(files.length, 1, `expected one OPFS video file, got ${files.join(", ")}`);
  assert.ok((files[0] ?? "").endsWith(".mp4"), `expected an mp4 offline file, got ${files[0]}`);
  await openLibraryMenu(page);
  const badge = await waitForOfflineBadge(page);
  assert.equal(badge, "Offline");
  const row = await page.evaluate(() => ({
    text: document.querySelector(".library-row")?.textContent ?? "",
    count: document.querySelectorAll(".library-row").length,
  }));
  assert.match(row.text, /landscape-120-30s\.mp4/);
  assert.equal(row.count, 1);
  await closeLibraryMenu(page);
  await setBpm(page, 120);
  assert.deepEqual(await readTempoRows(page), ["120 BPM"]);
  await fastReload(page);
  await waitForRestoredVideo(page);
  const restored = await page.evaluate((key) => {
    const input = document.querySelector('input[aria-label="Tempo in beats per minute"]') as HTMLInputElement | null;
    return {
      videoCount: document.querySelectorAll(".video-frame video").length,
      title: document.querySelector(".topbar-title")?.textContent ?? "",
      notice: document.querySelector(".offline-notice")?.textContent ?? "",
      bpmValue: input?.value ?? "",
      rows: Array.from(document.querySelectorAll(".tempo-changes .tempo-segment-bpm")).map((entry) => (entry.textContent ?? "").trim()),
      lastKey: localStorage.getItem(key),
    };
  }, LAST_VIDEO_KEY);
  assert.equal(restored.videoCount, 1, "saved video should restore without re-picking");
  assert.equal(restored.title, "landscape-120-30s.mp4");
  assert.match(restored.notice, /Reopened from this browser's offline copy/);
  assert.equal(restored.bpmValue, "120");
  assert.deepEqual(restored.rows, ["120 BPM"]);
  assert.ok(restored.lastKey, "restored video should keep its last video key");
}

async function runForget(page: Page): Promise<void> {
  await openLibraryMenu(page);
  const state = await page.evaluate(async () => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    const remove = sim.query(".library-remove", 0);
    const label = remove.getAttribute("aria-label") ?? "";
    await sim.clickElement(remove);
    return {
      label,
      confirmLabel: remove.getAttribute("aria-label") ?? "",
      text: remove.textContent ?? "",
      count: document.querySelectorAll(".library-row").length,
    };
  });
  assert.equal(state.label, "Remove landscape-120-30s.mp4 from songs");
  assert.equal(state.confirmLabel, "Confirm removing landscape-120-30s.mp4 from songs");
  assert.equal(state.text, "Delete?");
  assert.equal(state.count, 1, "first forget click should only ask for confirmation");
  await page.evaluate(async () => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    await sim.clickElement(sim.query(".library-remove", 0));
    await sim.waitFor(() => document.querySelectorAll(".library-row").length === 0, 5000, "library row removed");
    await sim.finish();
  });
  assert.equal(await page.evaluate(() => (document.querySelector(".library-empty")?.textContent ?? "").trim()), "No saved videos");
  assert.deepEqual(await listOfflineFiles(page), [], "forgetting a song should remove its OPFS copy");
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), LAST_VIDEO_KEY), null, "forgetting should clear the last video key");
  await closeLibraryMenu(page);
  await fastReload(page);
  const after = await page.evaluate(() => ({
    videoCount: document.querySelectorAll(".video-frame video").length,
    welcomeVisible: Boolean(document.querySelector(".welcome-card")),
  }));
  assert.equal(after.videoCount, 0, "forgotten video should not restore");
  assert.ok(after.welcomeVisible, "welcome card should show after forgetting the saved video");
  await openLibraryMenu(page);
  const menu = await page.evaluate(() => ({
    rows: document.querySelectorAll(".library-row").length,
    empty: (document.querySelector(".library-empty")?.textContent ?? "").trim(),
  }));
  assert.equal(menu.rows, 0);
  assert.equal(menu.empty, "No saved videos");
  await closeLibraryMenu(page);
  assert.deepEqual(await listOfflineFiles(page), []);
}
