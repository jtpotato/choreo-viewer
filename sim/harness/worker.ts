import { ensureSimMedia } from "../../scripts/make-sim-media";
import { readLines } from "./lines";
import { loadScenarios } from "./registry";
import { shutdownSim, warmSim } from "./session";
import { failedResult, runTask, type ScenarioResult } from "./task";
import type { Scenario, SimMedia, SimViewport } from "./types";

interface TaskMessage {
  type: "task";
  id: number;
  scenario: string;
  viewport: SimViewport;
  seed: number;
}

interface ShutdownMessage {
  type: "shutdown";
}

type IncomingMessage = TaskMessage | ShutdownMessage;

interface ScenarioLookup {
  scenarios: Map<string, Scenario>;
  media: Record<string, SimMedia>;
}

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function execute(message: TaskMessage, lookup: ScenarioLookup): Promise<void> {
  const scenario = lookup.scenarios.get(message.scenario);
  let result: ScenarioResult;
  if (!scenario) {
    result = failedResult({ scenario: message.scenario, viewport: message.viewport.name, seed: message.seed }, `Unknown scenario: ${message.scenario}`);
  } else {
    result = await runTask(scenario, message.viewport, message.seed, lookup.media);
  }
  send({ type: "result", id: message.id, result });
}

async function main(): Promise<void> {
  const loaded = await loadScenarios();
  const scenarios = new Map(loaded.map((scenario) => [scenario.name, scenario]));
  const media = await ensureSimMedia();
  await warmSim();
  send({ type: "ready" });
  await readLines(Bun.stdin.stream(), async (line) => {
    const message = JSON.parse(line) as IncomingMessage;
    if (message.type === "shutdown") return false;
    await execute(message, { scenarios, media });
    return true;
  });
  await shutdownSim();
  process.exit(0);
}

await main().catch(async (error: unknown) => {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  await shutdownSim().catch(() => undefined);
  process.exit(1);
});
