# Deterministic simulation harness

`sim/` drives the real static export (`out/`) in headless Chromium through `playwright-core`. Each scenario runs in a fresh browser context with a seeded PRNG and deterministic synthetic media, so a run is repeatable and any failure is a real app bug rather than test flakiness.

## Requirements

- Bun 1.5+
- Chrome: resolution order is `CHROME_PATH` (always wins), then the Playwright-cached headless shell (`~/Library/Caches/ms-playwright/chromium_headless_shell-*/.../chrome-headless-shell`), then `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`, then the Playwright-cached full Chromium (`~/Library/Caches/ms-playwright/chromium-*/...`). If none exists, the harness throws a clear error.
- `ffmpeg` for synthetic media: `/opt/homebrew/bin/ffmpeg` first, then `ffmpeg` on `PATH`. Media is cached in `sim/.media/` (gitignored), so ffmpeg is only needed on the first run or after clearing that directory.
- The app must be built (`bun run build` writes `out/`). `bun run sim` builds automatically when `out/index.html` is missing or when `--build` is passed.

## Running

```sh
bun run sim                      # build if needed, generate media, run every scenario
bun run sim -- --list            # list discovered scenarios without running
bun run sim -- --filter=detect   # substring match on scenario name or tags
bun run sim -- --seed=7          # override scenario seeds with a single seed
bun run sim -- --json            # print the report JSON to stdout
bun run sim -- --build           # force `bun run build` first
bun run sim -- --concurrency=4   # worker processes (default: min(availableParallelism, tasks))
bun run sim:media                # generate/refresh sim/.media/ clips only
```

Each run prints one `PASS`/`FAIL` line per scenario/viewport/seed in original task order, writes `sim/.out/report.json` with results in that same order, saves screenshots to `sim/.out/<scenario>/<name>.png`, and exits non-zero if any scenario fails.

### Parallel runner

- Tasks are every scenario × viewport × seed combination after `--filter`/`--seed`. The default worker count is `min(os.availableParallelism(), taskCount)`; `--concurrency=<n>` overrides it (positive integer), and the effective count is capped at the number of tasks. `--concurrency=1` runs every task in the main process.
- With more than one worker, `sim/run.ts` spawns `bun sim/harness/worker.ts` child processes and exchanges JSON lines over stdin/stdout (`task`/`shutdown` in, `ready`/`result` out). Each worker owns its static server on an ephemeral port and keeps one Chromium browser warm, opening a fresh browser context per task. A worker that fails to spawn or exits mid-task marks its in-flight and queued tasks failed with its stderr tail.
- Workers pull tasks dynamically from a shared queue. When a previous `sim/.out/report.json` exists, the queue is ordered longest-first using each task's recorded `scenario|viewport|seed` duration (tasks without history inherit the slowest recorded duration); otherwise discovery order is used. Dispatch order never changes result order.
- Results are buffered by original task index and printed as soon as the next index is available, and `report.json` is written once at the end, so output and report order are deterministic regardless of completion order.

## Adding a scenario

Create a file under `sim/scenarios/` whose default export is `defineScenario({...})`:

```ts
import assert from "node:assert/strict";
import { assertInvariants, defineScenario, IPAD_VIEWPORTS, loadVideo, measureLayout } from "../harness";

export default defineScenario({
  name: "my-scenario",
  tags: ["layout"],
  viewports: [IPAD_VIEWPORTS[0]],
  seeds: [1],
  run: async ({ session, media, viewport, seed, rng, log }) => {
    await loadVideo(session.page, media.landscape.path);
    await assertInvariants(session.page, ["page-fit", "no-console-errors"]);
    const layout = await measureLayout(session.page);
    assert.ok(layout.elements.transport?.visible);
    log("loaded");
  },
});
```

- Files are auto-discovered in sorted order. Files starting with `_` or ending in `.test.ts` are ignored. A module may also export `scenarios: Scenario[]` or a named `scenario`.
- Scenario names must be unique.
- `run` throws or asserts to fail.
- Defaults when omitted: `viewports` is `[1024x768]`; `seeds` is `[1]` unless `--seed` overrides it.
- `session.reload({ keepStorage: true })` reloads without clearing storage; the default clears localStorage, sessionStorage, and IndexedDB first (OPFS is never cleared by reload). Reload waits for `domcontentloaded` plus app hydration (`.app-shell` with React props), not `networkidle`, and does not wait for in-flight `blob:` media requests.
- `session.screenshot(name)` writes `sim/.out/<scenario>/<name>.png` and returns the path.
- `--filter` matches scenario names and tags by substring.

## Determinism rules

- Every scenario/viewport/seed gets a fresh incognito browser context (empty storage). `StartOptions.storage` seeds localStorage for the app origin before the first load.
- `Math.random` is seeded per page with `mulberry32(seed)`; scenarios receive the same seeded `rng` as `ctx.rng`. Wall clocks (`Date.now`, `performance.now`) are not frozen, so assert on state and conditions rather than elapsed milliseconds.
- Media is generated from fixed `lavfi` graphs with bit-exact flags (`-fflags +bitexact`, `-flags:v/a +bitexact`, `-map_metadata -1`) and cached by filename, producing identical bytes across runs.
- Use `waitForFunction`/`waitForSelector` on app state instead of fixed sleeps. `settle(page)` waits for finite CSS animations/transitions and two animation frames; `checkInvariants` calls it first.
- Do not depend on audio output or real-time playback; tempo detection decodes the file in-memory and is deterministic for the synthetic clicks.
- External network (LRCLIB) is only contacted when the app presses Identify; route or stub it in scenarios that exercise lyrics search.

## Synthetic media

`ensureSimMedia()` returns `Record<string, SimMedia>`:

| Key | Kind | Clip |
| --- | --- | --- |
| `landscape` | `landscape` | 640x360, 30s, 120 BPM click track |
| `tempoChange` | `tempo-change` | 640x360, 60s, 120 BPM for 30s then 140 BPM |
| `portrait` | `portrait` | 360x640, 10s, 120 BPM click track |
| `silent` | `silent` | 640x360, 10s, silent audio |

Clicks are decaying 1200 Hz tones on the beat. `SimMedia` is `{ name, path, durationSeconds, kind }`.

## Harness API (`sim/harness/index.ts`)

- `IPAD_VIEWPORTS`: 1024x768, 1194x834, 1366x1024, 834x1194, 390x844, all `hasTouch: true` (coarse pointer in Chromium).
- `startSim(options?: StartOptions): Promise<SimSession>` with `StartOptions = { viewport?, seed?, storage?, reducedMotion?, scenario? }`. `scenario` names the screenshot folder and defaults to `default`.
- `SimSession`: `{ page, viewport, consoleErrors, baseUrl, close(), reload(opts?), screenshot(name) }`. `baseUrl` is the ephemeral localhost static server applying `vercel.json` rewrites (`/choreo-viewer`, `/choreo-viewer/`, `/choreo-viewer/:path*` -> `/`, `/:path*`), plain file resolution, `index.html` for directories, 404 otherwise.
- `measureLayout(page, opts?: { touch?: boolean }): Promise<LayoutReport>` returns page dimensions, viewport, `minTouchTarget`, `minFontSize`, and rects/visibility for `LAYOUT_SELECTORS`: `videoFrame`, `video`, `welcomeCard`, `topbar`, `transport`, `play`, `skipBack`, `skipForward`, `speed`, `fullscreen`, `pip`, `timelineSeek`, `timelineRail`, `loopHeader`, `loopControls`, `sectionsHeader`, `sectionsList`, `tempoHeader`, `tempoBody`, `tempoBpm`, `tempoDetect`, `tempoList`, `lyricsHeader`, `lyricsBody`, `lyricsInput`, `lyricsIdentify`, `lyricsList`.
- `checkInvariants(page, names?): Promise<Invariant[]>` and `assertInvariants(page, names?)` (throws on failure). Names:
  - `page-fit`: in landscape viewports, `scrollHeight <= clientHeight + 1`; passes in portrait.
  - `transport-visible`: when a video is loaded, `.transport` is visible; passes with no video.
  - `no-horizontal-overflow`: `scrollWidth <= clientWidth + 1`.
  - `touch-targets-44`: when the pointer is coarse, every visible control is at least 43.5px in both dimensions.
  - `no-clipped-panes`: visible panels, `.tools-column`, `.pane-body-content`, and `.pane-body-inner` with `overflow: hidden` must not overflow their box (internal scrollers are allowed).
  - `no-console-errors`: no console errors or page errors since the session started.
- `loadVideo(page, filePath)`: loads a file through the hidden file input and waits for video metadata.
- `settle(page, timeoutMs?)`, `waitForAppReady(page)`, `resolveChromeExecutable()`, `mulberry32(seed)`.
- `ensureSimMedia()` re-exported from `scripts/make-sim-media.ts`.
- `defineScenario`, `Scenario`, `ScenarioContext`, `SimViewport`, `SimMedia`, `SimSession`, `StartOptions`, `LayoutReport`, `ElementRect`, `Invariant`, `InvariantName`.

Extensions beyond the original contract: `StartOptions.scenario` for screenshot folders, `assertInvariants`, `loadVideo`, `settle`, `LAYOUT_SELECTORS`, `INVARIANT_NAMES`, `IPAD_VIEWPORTS` entries set `hasTouch: true`, and `--filter` also matches tags.
