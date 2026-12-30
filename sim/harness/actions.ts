import type { Page } from "playwright-core";
import { settle } from "./invariants";

export async function loadVideo(page: Page, filePath: string): Promise<void> {
  await page.locator('input[type="file"]').setInputFiles(filePath);
  await page.waitForSelector(".video-frame video", { timeout: 15000 });
  await page.waitForFunction(() => {
    const video = document.querySelector(".video-frame video") as HTMLVideoElement | null;
    if (!video) return false;
    return video.readyState >= 1 && Number.isFinite(video.duration) && video.duration > 0;
  }, undefined, { timeout: 15000 });
  await settle(page);
}
