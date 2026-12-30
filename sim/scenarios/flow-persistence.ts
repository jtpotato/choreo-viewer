import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { assertInvariants, defineScenario, IPAD_VIEWPORTS, loadVideo, settle, type SimSession } from "../harness";
import { LAST_VIDEO_KEY } from "../../src/components/choreo-constants";
import {
  assertNoInvalidReadouts,
  listOfflineFiles,
  setBpm,
  waitForOfflineSaved,
  waitForRestoredVideo,
} from "./_fixtures";

export default defineScenario({
  name: "flow-persistence",
  tags: ["flow", "persistence"],
  viewports: [IPAD_VIEWPORTS[0]],
  run: async ({ session, media, log }) => {
    const page = session.page;
    const opfsSupported = await page.evaluate(() => typeof navigator.storage?.getDirectory === "function");
    assert.equal(opfsSupported, true, "headless Chrome should expose OPFS for this scenario");
    await runSaveAndRestore(session, page, media.landscape.path);
    await runForget(session, page);
    await assertNoInvalidReadouts(page);
    await assertInvariants(page);
    log("OPFS offline badge, reload restore without re-picking, and two-step forget verified");
  },
});

async function openLibraryMenu(page: Page): Promise<void> {
  if ((await page.locator(".video-library-menu").count()) === 0) await page.locator(".library-trigger").click();
  await page.locator(".video-library-menu").waitFor({ state: "visible", timeout: 5000 });
}

async function closeLibraryMenu(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await page.locator(".video-library-menu").waitFor({ state: "detached", timeout: 5000 });
}

async function waitForOfflineBadge(page: Page): Promise<string> {
  await page.waitForFunction(() => {
    const badge = document.querySelector(".library-badge");
    return Boolean(badge && (badge.textContent ?? "").trim() === "Offline");
  }, undefined, { timeout: 15000, polling: 100 });
  return ((await page.locator(".library-badge").first().textContent()) ?? "").trim();
}

async function runSaveAndRestore(session: SimSession, page: Page, mediaPath: string): Promise<void> {
  await loadVideo(page, mediaPath);
  const files = await waitForOfflineSaved(page);
  assert.equal(files.length, 1, `expected one OPFS video file, got ${files.join(", ")}`);
  assert.ok((files[0] ?? "").endsWith(".mp4"), `expected an mp4 offline file, got ${files[0]}`);
  await openLibraryMenu(page);
  const badge = await waitForOfflineBadge(page);
  assert.equal(badge, "Offline");
  const row = (await page.locator(".library-row").first().textContent()) ?? "";
  assert.match(row, /landscape-120-30s\.mp4/);
  assert.equal(await page.locator(".library-row").count(), 1);
  await closeLibraryMenu(page);
  await setBpm(page, 120);
  assert.deepEqual(await page.locator(".tempo-changes .tempo-segment-bpm").allTextContents(), ["120 BPM"]);
  await session.reload({ keepStorage: true });
  await waitForRestoredVideo(page);
  assert.equal(await page.locator(".video-frame video").count(), 1, "saved video should restore without re-picking");
  assert.equal((await page.locator(".topbar-title").textContent()) ?? "", "landscape-120-30s.mp4");
  const notice = (await page.locator(".offline-notice").textContent()) ?? "";
  assert.match(notice, /Reopened from this browser's offline copy/);
  assert.equal(await page.locator('input[aria-label="Tempo in beats per minute"]').inputValue(), "120");
  assert.deepEqual(await page.locator(".tempo-changes .tempo-segment-bpm").allTextContents(), ["120 BPM"]);
}

async function runForget(session: SimSession, page: Page): Promise<void> {
  await openLibraryMenu(page);
  const remove = page.locator(".library-remove").first();
  assert.equal(await remove.getAttribute("aria-label"), "Remove landscape-120-30s.mp4 from songs");
  await remove.click();
  assert.equal(await remove.getAttribute("aria-label"), "Confirm removing landscape-120-30s.mp4 from songs");
  assert.equal(await remove.textContent(), "Delete?");
  assert.equal(await page.locator(".library-row").count(), 1, "first forget click should only ask for confirmation");
  await remove.click();
  await page.waitForFunction(() => document.querySelectorAll(".library-row").length === 0, undefined, { timeout: 5000 });
  await settle(page);
  assert.equal((await page.locator(".library-empty").textContent()) ?? "", "No saved videos");
  assert.deepEqual(await listOfflineFiles(page), [], "forgetting a song should remove its OPFS copy");
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), LAST_VIDEO_KEY), null, "forgetting should clear the last video key");
  await closeLibraryMenu(page);
  await session.reload({ keepStorage: true });
  await settle(page);
  assert.equal(await page.locator(".video-frame video").count(), 0, "forgotten video should not restore");
  assert.ok(await page.locator(".welcome-card").isVisible(), "welcome card should show after forgetting the saved video");
  await openLibraryMenu(page);
  assert.equal(await page.locator(".library-row").count(), 0);
  assert.equal((await page.locator(".library-empty").textContent()) ?? "", "No saved videos");
  await closeLibraryMenu(page);
  assert.deepEqual(await listOfflineFiles(page), []);
}
