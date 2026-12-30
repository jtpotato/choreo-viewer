import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const MAC_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HEADLESS_SHELL_PREFIX = "chromium_headless_shell-";

function playwrightCacheRoot(prefix?: string): string[] {
  const cacheRoot = path.join(os.homedir(), "Library/Caches/ms-playwright");
  if (!existsSync(cacheRoot)) return [];
  return readdirSync(cacheRoot)
    .filter((entry) => (prefix ? entry.startsWith(prefix) : entry.startsWith("chromium-")))
    .sort()
    .reverse()
    .map((entry) => path.join(cacheRoot, entry));
}

function headlessShellCandidates(root: string): string[] {
  const candidates = [path.join(root, "chrome-headless-shell"), path.join(root, "chrome-headless-shell.exe")];
  for (const sub of readdirSync(root)) {
    const base = path.join(root, sub);
    candidates.push(path.join(base, "chrome-headless-shell"), path.join(base, "chrome-headless-shell.exe"));
  }
  return candidates;
}

function resolveHeadlessShell(): string | null {
  for (const root of playwrightCacheRoot(HEADLESS_SHELL_PREFIX)) {
    const match = headlessShellCandidates(root).find((candidate) => existsSync(candidate));
    if (match) return match;
  }
  return null;
}

function browserBinaryCandidates(root: string): string[] {
  const candidates: string[] = [];
  for (const sub of readdirSync(root)) {
    const base = path.join(root, sub);
    candidates.push(
      path.join(base, "chrome"),
      path.join(base, "chrome-linux", "chrome"),
      path.join(base, "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
      path.join(base, "Chromium.app", "Contents", "MacOS", "Chromium"),
    );
  }
  return candidates;
}

export function resolveChromeExecutable(): string {
  const fromEnv = process.env.CHROME_PATH;
  if (fromEnv) {
    if (!existsSync(fromEnv)) throw new Error(`CHROME_PATH is set to "${fromEnv}", but no executable exists there.`);
    return fromEnv;
  }
  const headlessShell = resolveHeadlessShell();
  if (headlessShell) return headlessShell;
  if (existsSync(MAC_CHROME)) return MAC_CHROME;
  for (const root of playwrightCacheRoot()) {
    const match = browserBinaryCandidates(root).find((candidate) => existsSync(candidate));
    if (match) return match;
  }
  throw new Error("No Chrome executable found. Set CHROME_PATH, install Google Chrome, or run `bunx playwright install chromium`.");
}
