import type { Page } from "playwright-core";
import { defineScenario, IPAD_VIEWPORTS, type ScenarioContext } from "../harness";
import { assertBatchCheck } from "../harness/batch";
import { PANE_IDS, type PaneId } from "../../src/lib/pane-store";
import {
  collapseAllPanes,
  deleteSection,
  deleteTempoRow,
  editTempoRow,
  ensurePaneExpanded,
  expandAllPanes,
  fastReload,
  loadVideoFast,
  loadSection,
  markLoopAt,
  openTempoChangeForm,
  paneStates,
  readText,
  saveSection,
  seekVideo,
  setBpm,
  submitTempoChangeForm,
  waitForOfflineSaved,
  waitForRestoredVideo,
  type SimHelpers,
} from "./_fixtures";

interface FuzzAction {
  name: string;
  weight: number;
  run: (ctx: ScenarioContext) => Promise<string>;
}

const ACTIONS_PER_SEED = 40;
const SPEED_PRESETS = ["0.25", "0.5", "0.75", "1"];

export default defineScenario({
  name: "fuzz-random-walk",
  tags: ["fuzz", "invariants"],
  viewports: [IPAD_VIEWPORTS[0]],
  seeds: [11, 23, 37],
  run: async (ctx) => {
    const page = ctx.session.page;
    await loadVideoFast(page, ctx.media.landscape.path);
    await waitForOfflineSaved(page);
    await setBpm(page, 120);
    await assertBatchCheck(page, { readouts: true, responsive: true });
    const actionLog: string[] = [];
    for (let index = 0; index < ACTIONS_PER_SEED; index += 1) {
      const action = pickAction(ctx.rng);
      let detail: string;
      try {
        detail = await action.run(ctx);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`fuzz action #${index} ${action.name} threw (seed ${ctx.seed}): ${message}\naction log:\n${actionLog.join("\n")}`, { cause: error });
      }
      const entry = `#${index} ${action.name}${detail ? ` ${detail}` : ""}`;
      actionLog.push(entry);
      ctx.log(entry);
      await verifyState(page, index, actionLog, ctx.seed);
    }
    ctx.log(`completed ${ACTIONS_PER_SEED} seeded actions for seed ${ctx.seed}`);
  },
});

function pickAction(rng: () => number): FuzzAction {
  const total = ACTIONS.reduce((sum, action) => sum + action.weight, 0);
  let roll = rng() * total;
  for (const action of ACTIONS) {
    roll -= action.weight;
    if (roll < 0) return action;
  }
  return ACTIONS[ACTIONS.length - 1]!;
}

function randomPane(rng: () => number): PaneId {
  return PANE_IDS[Math.floor(rng() * PANE_IDS.length)]!;
}

function randomBpm(rng: () => number): number {
  return 60 + Math.floor(rng() * 140);
}

function parsePreciseSeconds(text: string): number {
  const match = /^(\d+):(\d+(?:\.\d+)?)$/.exec(text.trim());
  if (!match) return Number.NaN;
  return Number(match[1]) * 60 + Number(match[2]);
}

async function activeLoopEnd(page: Page): Promise<number | null> {
  return page.evaluate(() => {
    const region = document.querySelector(".loop-region") as HTMLElement | null;
    const video = document.querySelector(".video-frame video") as HTMLVideoElement | null;
    if (!region || !video || !Number.isFinite(video.duration) || video.duration <= 0) return null;
    const left = Number.parseFloat(region.style.left);
    const width = Number.parseFloat(region.style.width);
    if (!Number.isFinite(left) || !Number.isFinite(width)) return null;
    return ((left + width) / 100) * video.duration;
  });
}

async function pickPlayheadTime(page: Page, rng: () => number): Promise<number> {
  const times = await page.evaluate(() => Array.from(document.querySelectorAll(".tempo-changes .tempo-segment-time")).map((el) => (el.textContent ?? "").trim()));
  const used = new Set(times.map(parsePreciseSeconds));
  const loopEnd = await activeLoopEnd(page);
  const upper = loopEnd === null ? 25 : Math.max(0.5, loopEnd - 0.25);
  const candidates: number[] = [];
  for (let time = 0.25; time <= upper; time += 0.25) {
    if (!used.has(time)) candidates.push(time);
  }
  if (candidates.length === 0) throw new Error("no free playhead time inside the active loop");
  return candidates[Math.floor(rng() * candidates.length)]!;
}

async function verifyState(page: Page, index: number, actionLog: string[], seed: number): Promise<void> {
  try {
    await assertBatchCheck(page, { readouts: true, readoutLabel: `action #${index}`, responsive: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`fuzz failed after action #${index} (seed ${seed}): ${message}\naction log:\n${actionLog.join("\n")}`, { cause: error });
  }
}

async function actionTogglePane(ctx: ScenarioContext): Promise<string> {
  const page = ctx.session.page;
  const pane = randomPane(ctx.rng);
  const before = await paneStates(page);
  const next = !before[pane];
  await page.evaluate(async ({ paneId, expected }) => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    await sim.click(`.pane-toggle[data-pane="${paneId}"]`);
    await sim.waitFor(() => document.querySelector(`.pane-toggle[data-pane="${paneId}"]`)?.getAttribute("aria-expanded") === expected, 5000, `pane ${paneId}`);
    await sim.finish();
  }, { paneId: pane, expected: String(next) });
  return `${pane} ${next ? "expand" : "collapse"}`;
}

async function actionToggleAll(ctx: ScenarioContext): Promise<string> {
  const page = ctx.session.page;
  const states = await paneStates(page);
  const anyExpanded = PANE_IDS.some((pane) => states[pane]);
  if (anyExpanded) {
    await collapseAllPanes(page);
    return "collapse-all";
  }
  await expandAllPanes(page);
  return "expand-all";
}

async function actionAddTempo(ctx: ScenarioContext): Promise<string> {
  const page = ctx.session.page;
  await ensurePaneExpanded(page, "tempo");
  const time = await pickPlayheadTime(page, ctx.rng);
  const prefill = await openTempoChangeForm(page, time);
  const bpm = randomBpm(ctx.rng);
  await submitTempoChangeForm(page, bpm);
  return `at ${time}s bpm ${bpm} (prefill ${prefill})`;
}

async function actionEditTempo(ctx: ScenarioContext): Promise<string> {
  const page = ctx.session.page;
  await ensurePaneExpanded(page, "tempo");
  const rows = await page.locator(".tempo-changes li").count();
  if (rows < 2) return actionAddTempo(ctx);
  const index = 1 + Math.floor(ctx.rng() * (rows - 1));
  const bpm = randomBpm(ctx.rng);
  await editTempoRow(page, index, bpm);
  return `row ${index} -> ${bpm} BPM`;
}

async function actionDeleteTempo(ctx: ScenarioContext): Promise<string> {
  const page = ctx.session.page;
  await ensurePaneExpanded(page, "tempo");
  const rows = await page.locator(".tempo-changes li").count();
  if (rows < 2) return actionAddTempo(ctx);
  const index = 1 + Math.floor(ctx.rng() * (rows - 1));
  await deleteTempoRow(page, index);
  return `row ${index}`;
}

async function actionMarkLoop(ctx: ScenarioContext): Promise<string> {
  const page = ctx.session.page;
  const loopEnd = await activeLoopEnd(page);
  const roll = ctx.rng();
  const time = loopEnd === null
    ? 2 * Math.floor(roll * 15)
    : Math.max(0, Math.min(Math.round(roll * (loopEnd - 0.25) * 2) / 2, loopEnd - 0.25));
  const which = ctx.rng() < 0.5 ? "start" : "end";
  try {
    await markLoopAt(page, which, time);
  } catch (error) {
    throw new Error(`markLoop ${which}@${time}s failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  return `${which}@${time}s`;
}

async function actionBars(ctx: ScenarioContext): Promise<string> {
  const page = ctx.session.page;
  await ensurePaneExpanded(page, "loop");
  const state = await page.evaluate(() => {
    const buttons = document.querySelectorAll(".bar-stepper button");
    const down = buttons[0] as HTMLButtonElement | undefined;
    const up = buttons[1] as HTMLButtonElement | undefined;
    return { downDisabled: down?.disabled ?? true, upDisabled: up?.disabled ?? true };
  });
  let direction = ctx.rng() < 0.5 ? "down" : "up";
  if (direction === "down" && state.downDisabled) direction = "up";
  if (direction === "up" && state.upDisabled) direction = "down";
  const disabled = direction === "down" ? state.downDisabled : state.upDisabled;
  if (disabled) return actionTogglePane(ctx);
  await page.evaluate(async (index) => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    await sim.click(".bar-stepper button", index);
    await sim.finish();
  }, direction === "down" ? 0 : 1);
  const stepper = await readText(page, ".bar-stepper strong");
  return `${direction} -> ${stepper}`;
}

async function actionSaveSection(ctx: ScenarioContext): Promise<string> {
  const page = ctx.session.page;
  const disabled = await page.evaluate(() => {
    const button = document.querySelector(".saved-sections .pane-action") as HTMLButtonElement | null;
    return Boolean(button?.disabled);
  });
  if (disabled) return actionMarkLoop(ctx);
  const count = await saveSection(page);
  return `sections=${count}`;
}

async function actionLoadSection(ctx: ScenarioContext): Promise<string> {
  const page = ctx.session.page;
  await ensurePaneExpanded(page, "sections");
  const count = await page.locator(".saved-section-load").count();
  if (count === 0) return actionSaveSection(ctx);
  const index = Math.floor(ctx.rng() * count);
  await loadSection(page, index);
  return `section ${index + 1}`;
}

async function actionDeleteSection(ctx: ScenarioContext): Promise<string> {
  const page = ctx.session.page;
  await ensurePaneExpanded(page, "sections");
  const count = await page.locator(".saved-section-delete").count();
  if (count === 0) return actionSaveSection(ctx);
  const index = Math.floor(ctx.rng() * count);
  await deleteSection(page, index);
  return `section ${index + 1}`;
}

async function actionPlayPause(ctx: ScenarioContext): Promise<string> {
  const page = ctx.session.page;
  const wasPaused = await page.evaluate(() => (document.querySelector(".video-frame video") as HTMLVideoElement).paused);
  if (wasPaused) {
    await page.evaluate(async () => {
      const sim = (window as unknown as { __sim: SimHelpers }).__sim;
      await sim.click(".play-button");
      await sim.waitFor(() => !(document.querySelector(".video-frame video") as HTMLVideoElement).paused, 5000, "video playing");
      await sim.click(".play-button");
      await sim.waitFor(() => (document.querySelector(".video-frame video") as HTMLVideoElement).paused, 5000, "video paused");
    });
    return "play then pause";
  }
  await page.evaluate(async () => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    await sim.click(".play-button");
    await sim.waitFor(() => (document.querySelector(".video-frame video") as HTMLVideoElement).paused, 5000, "video paused");
  });
  return "pause";
}

async function actionSeek(ctx: ScenarioContext): Promise<string> {
  const page = ctx.session.page;
  const loopEnd = await activeLoopEnd(page);
  const upper = loopEnd === null ? 28 : Math.max(0, loopEnd - 0.25);
  const time = Math.max(0, Math.min(Math.round(ctx.rng() * upper * 2) / 2, upper));
  await seekVideo(page, time);
  return `t=${time}s`;
}

async function actionSpeed(ctx: ScenarioContext): Promise<string> {
  const page = ctx.session.page;
  const index = Math.floor(ctx.rng() * SPEED_PRESETS.length);
  await page.evaluate(async (target) => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    await sim.click(".speed-controls > button", target);
    await sim.waitFor(() => document.querySelectorAll(".speed-controls > button")[target]?.getAttribute("aria-pressed") === "true", 5000, "speed preset");
  }, index);
  return `${SPEED_PRESETS[index]}x`;
}

async function actionMeter(ctx: ScenarioContext): Promise<string> {
  const page = ctx.session.page;
  await ensurePaneExpanded(page, "tempo");
  const meter = ctx.rng() < 0.5 ? 4 : 3;
  const index = meter === 4 ? 0 : 1;
  await page.evaluate(async (target) => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    await sim.click(".segmented-control button", target);
    await sim.waitFor(() => document.querySelectorAll(".segmented-control button")[target]?.getAttribute("aria-pressed") === "true", 5000, "meter");
  }, index);
  return `${meter}/4`;
}

async function actionOffset(ctx: ScenarioContext): Promise<string> {
  const page = ctx.session.page;
  await ensurePaneExpanded(page, "tempo");
  const index = ctx.rng() < 0.5 ? 0 : 1;
  const result = await page.evaluate(async (index) => {
    const sim = (window as unknown as { __sim: SimHelpers }).__sim;
    if (document.querySelectorAll(".offset-row button").length === 0) return null;
    const before = (document.querySelector(".offset-value")?.textContent ?? "").trim();
    await sim.click(".offset-row button", index);
    await sim.finish();
    const after = (document.querySelector(".offset-value")?.textContent ?? "").trim();
    return { before, after };
  }, index);
  if (!result) return actionSetBpm(ctx);
  return `${index === 0 ? "-" : "+"} ${result.before}->${result.after}`;
}

async function actionSetBpm(ctx: ScenarioContext): Promise<string> {
  const page = ctx.session.page;
  const bpm = randomBpm(ctx.rng);
  await setBpm(page, bpm);
  return `${bpm}`;
}

async function actionReload(ctx: ScenarioContext): Promise<string> {
  const page = ctx.session.page;
  await fastReload(page);
  await waitForRestoredVideo(page);
  return "keepStorage";
}

const ACTIONS: FuzzAction[] = [
  { name: "toggle-pane", weight: 14, run: actionTogglePane },
  { name: "toggle-all-panes", weight: 3, run: actionToggleAll },
  { name: "add-tempo", weight: 8, run: actionAddTempo },
  { name: "edit-tempo", weight: 6, run: actionEditTempo },
  { name: "delete-tempo", weight: 6, run: actionDeleteTempo },
  { name: "mark-loop", weight: 8, run: actionMarkLoop },
  { name: "bars", weight: 6, run: actionBars },
  { name: "save-section", weight: 5, run: actionSaveSection },
  { name: "load-section", weight: 5, run: actionLoadSection },
  { name: "delete-section", weight: 4, run: actionDeleteSection },
  { name: "play-pause", weight: 5, run: actionPlayPause },
  { name: "seek", weight: 8, run: actionSeek },
  { name: "speed", weight: 5, run: actionSpeed },
  { name: "meter", weight: 4, run: actionMeter },
  { name: "offset", weight: 4, run: actionOffset },
  { name: "set-bpm", weight: 4, run: actionSetBpm },
  { name: "reload", weight: 3, run: actionReload },
];
