# Deterministic simulation harness

`sim/` drives the built static export (`out/`) in headless Chromium through `playwright-core`. Each scenario runs in a fresh browser context with a seeded PRNG and deterministic synthetic media.

## Quickstart

Needs Bun 1.5+, Chrome (`CHROME_PATH` or a Playwright-cached Chromium or `/Applications/Google Chrome.app`), and `ffmpeg` for synthetic media. `bun run sim` builds `out/` when missing or when `--build` is passed.

```sh
bun run sim                      # build if needed, generate media, run every scenario
bun run sim -- --list            # list discovered scenarios without running
bun run sim -- --filter=detect   # substring match on scenario name or tags
bun run sim -- --seed=7          # override scenario seeds with a single seed
bun run sim -- --json            # print the report JSON to stdout
bun run sim -- --build           # force `bun run build` first
bun run sim -- --concurrency=4   # worker processes (default: min(availableParallelism, tasks))
bun run sim:media                # generate missing sim/.media/ clips only
```

Each run prints one `PASS`/`FAIL` line per scenario/viewport/seed, writes `sim/.out/report.json`, saves screenshots under `sim/.out/<scenario>/`, and exits non-zero when any scenario fails.

## Adding a scenario

Create `sim/scenarios/<name>.ts` default-exporting `defineScenario({...})`:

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

Scenario files are discovered in sorted order (`_`-prefixed and `*.test.ts` files are ignored); scenario names must be unique; `run` throws or asserts to fail. Omitted `viewports` default to `[1024x768]` and omitted `seeds` to `[1]`. Harness types and helpers are exported from `sim/harness/index.ts`; `ensureSimMedia()` returns the cached `landscape`, `tempoChange`, `portrait`, and `silent` clips as `Record<string, SimMedia>`.
