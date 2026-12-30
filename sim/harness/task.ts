import { mulberry32 } from "./rng";
import { startSim } from "./session";
import type { Scenario, ScenarioContext, SimMedia, SimSession, SimViewport } from "./types";

export interface ScenarioResult {
  scenario: string;
  tags: string[];
  viewport: string;
  seed: number;
  status: "passed" | "failed";
  durationMs: number;
  logs: string[];
  consoleErrors: string[];
  error?: string;
}

export interface FailedTaskInfo {
  scenario: string;
  tags?: string[];
  viewport: string;
  seed: number;
}

export interface SimReport {
  generatedAt: string;
  filter: string | null;
  seed: number | null;
  summary: { total: number; passed: number; failed: number; durationMs: number };
  results: ScenarioResult[];
}

export async function runTask(scenario: Scenario, viewport: SimViewport, seed: number, media: Record<string, SimMedia>): Promise<ScenarioResult> {
  const startedAt = performance.now();
  const logs: string[] = [];
  let session: SimSession | null = null;
  let error: string | undefined;
  try {
    session = await startSim({ viewport, seed, scenario: scenario.name });
    const context: ScenarioContext = {
      session,
      media,
      viewport,
      seed,
      rng: mulberry32(seed),
      log: (message) => logs.push(message),
    };
    await scenario.run(context);
  } catch (caught) {
    error = caught instanceof Error ? (caught.stack ?? caught.message) : String(caught);
  } finally {
    if (session) await session.close().catch(() => undefined);
  }
  return {
    scenario: scenario.name,
    tags: scenario.tags ?? [],
    viewport: viewport.name,
    seed,
    status: error ? "failed" : "passed",
    durationMs: Math.round(performance.now() - startedAt),
    logs,
    consoleErrors: session?.consoleErrors ?? [],
    ...(error ? { error } : {}),
  };
}

export function failedResult(info: FailedTaskInfo, error: string): ScenarioResult {
  return {
    scenario: info.scenario,
    tags: info.tags ?? [],
    viewport: info.viewport,
    seed: info.seed,
    status: "failed",
    durationMs: 0,
    logs: [],
    consoleErrors: [],
    error,
  };
}
