import { mkdir } from "node:fs/promises";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type BrowserContextOptions, type Page, type Request } from "playwright-core";
import { resolveChromeExecutable } from "./chrome";
import { trackConsoleErrors } from "./console";
import { mulberry32 } from "./rng";
import { startStaticServer, type StaticServer } from "./server";
import type { SimSession, SimViewport, StartOptions } from "./types";
import { IPAD_VIEWPORTS } from "./viewports";

const OUT_DIR = path.resolve(import.meta.dir, "../../out");
const SIM_OUT_DIR = path.resolve(import.meta.dir, "../.out");
const APP_PATH = "/choreo-viewer/";

interface SharedRuntime {
  server: StaticServer;
  browser: Browser;
  sessions: number;
}

interface SessionParts {
  runtime: SharedRuntime;
  context: BrowserContext;
  page: Page;
  viewport: SimViewport;
  consoleErrors: string[];
  options: StartOptions;
}

let runtimePromise: Promise<SharedRuntime> | null = null;

async function createRuntime(): Promise<SharedRuntime> {
  const server = startStaticServer(OUT_DIR);
  try {
    const browser = await chromium.launch({
      executablePath: resolveChromeExecutable(),
      headless: true,
      args: ["--autoplay-policy=no-user-gesture-required"],
    });
    return { server, browser, sessions: 0 };
  } catch (error) {
    server.stop();
    throw error;
  }
}

async function acquireRuntime(): Promise<SharedRuntime> {
  if (!runtimePromise) runtimePromise = createRuntime();
  let runtime: SharedRuntime;
  try {
    runtime = await runtimePromise;
  } catch (error) {
    runtimePromise = null;
    throw error;
  }
  runtime.sessions += 1;
  return runtime;
}

async function releaseRuntime(runtime: SharedRuntime): Promise<void> {
  runtime.sessions -= 1;
  if (runtime.sessions > 0) return;
  runtimePromise = null;
  await runtime.browser.close().catch(() => undefined);
  runtime.server.stop();
}

function sanitizeName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "unnamed";
}

function storageStateFor(baseUrl: string, storage: Record<string, string> | undefined): BrowserContextOptions["storageState"] {
  if (!storage) return undefined;
  const localStorage = Object.entries(storage).map(([name, value]) => ({ name, value }));
  return { cookies: [], origins: [{ origin: baseUrl, localStorage }] };
}

function buildContextOptions(baseUrl: string, viewport: SimViewport, options: StartOptions): BrowserContextOptions {
  return {
    viewport: { width: viewport.width, height: viewport.height },
    screen: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: 1,
    hasTouch: viewport.hasTouch ?? true,
    isMobile: viewport.isMobile ?? false,
    reducedMotion: options.reducedMotion ? "reduce" : "no-preference",
    locale: "en-US",
    timezoneId: "UTC",
    storageState: storageStateFor(baseUrl, options.storage),
  };
}

export async function waitForAppReady(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const shell = document.querySelector(".app-shell");
    if (!shell) return false;
    return Object.keys(shell).some((key) => key.startsWith("__reactProps$"));
  }, undefined, { timeout: 15000 });
}

async function gotoApp(page: Page, baseUrl: string): Promise<void> {
  await page.goto(`${baseUrl}${APP_PATH}`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await waitForAppReady(page);
}

async function resetStorage(page: Page): Promise<void> {
  await page.evaluate(async () => {
    localStorage.clear();
    sessionStorage.clear();
    const databases = typeof indexedDB.databases === "function" ? await indexedDB.databases() : [];
    const names = databases.map((database) => database.name).filter((name): name is string => Boolean(name));
    for (const name of names) indexedDB.deleteDatabase(name);
  });
}

function trackPendingMedia(page: Page): Set<Request> {
  const pending = new Set<Request>();
  const settle = (request: Request): void => {
    pending.delete(request);
  };
  page.on("request", (request) => {
    if (request.url().startsWith("blob:")) pending.add(request);
  });
  page.on("requestfinished", settle);
  page.on("requestfailed", settle);
  return pending;
}

async function waitForMediaSettle(page: Page, pending: Set<Request>, timeoutMs = 500): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (pending.size > 0) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 5);
      });
      continue;
    }
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));
    if (pending.size === 0) return true;
  }
  return false;
}

const RELOAD_ATTEMPTS = 4;

function buildSession(parts: SessionParts): SimSession {
  const { runtime, context, page, viewport, consoleErrors, options } = parts;
  const scenario = sanitizeName(options.scenario ?? "default");
  const pendingMedia = trackPendingMedia(page);
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await context.close().catch(() => undefined);
    await releaseRuntime(runtime);
  };
  const reload = async (reloadOptions: { keepStorage?: boolean } = {}): Promise<void> => {
    if (!reloadOptions.keepStorage) await resetStorage(page);
    for (let attempt = 0; attempt < RELOAD_ATTEMPTS; attempt += 1) {
      pendingMedia.clear();
      await page.reload({ waitUntil: "domcontentloaded", timeout: 30000 });
      await waitForAppReady(page);
      if (await waitForMediaSettle(page, pendingMedia)) return;
    }
  };
  const screenshot = async (name: string): Promise<string> => {
    const dir = path.join(SIM_OUT_DIR, scenario);
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `${sanitizeName(name)}.png`);
    await page.screenshot({ path: file });
    return file;
  };
  return { page, viewport, consoleErrors, baseUrl: runtime.server.baseUrl, close, reload, screenshot };
}

async function openSession(runtime: SharedRuntime, viewport: SimViewport, options: StartOptions): Promise<SimSession> {
  const context = await runtime.browser.newContext(buildContextOptions(runtime.server.baseUrl, viewport, options));
  try {
    const page = await context.newPage();
    const seed = Math.trunc(options.seed ?? 1);
    await page.addInitScript(`Math.random = (${mulberry32.toString()})(${seed});`);
    const consoleErrors = trackConsoleErrors(page);
    await gotoApp(page, runtime.server.baseUrl);
    return buildSession({ runtime, context, page, viewport, consoleErrors, options });
  } catch (error) {
    await context.close().catch(() => undefined);
    throw error;
  }
}

export async function warmSim(): Promise<void> {
  await acquireRuntime();
}

export async function shutdownSim(): Promise<void> {
  const pending = runtimePromise;
  runtimePromise = null;
  if (!pending) return;
  const runtime = await pending.catch(() => null);
  if (!runtime) return;
  runtime.sessions = 0;
  await runtime.browser.close().catch(() => undefined);
  runtime.server.stop();
}

export async function startSim(options: StartOptions = {}): Promise<SimSession> {
  const viewport = options.viewport ?? IPAD_VIEWPORTS[0];
  const runtime = await acquireRuntime();
  try {
    return await openSession(runtime, viewport, options);
  } catch (error) {
    await releaseRuntime(runtime);
    throw error;
  }
}
