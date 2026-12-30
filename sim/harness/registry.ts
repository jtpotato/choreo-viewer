import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Scenario } from "./types";

const SCENARIO_DIR = path.resolve(import.meta.dir, "../scenarios");

export interface ScenarioModule {
  default?: unknown;
  scenario?: unknown;
  scenarios?: unknown;
}

export function isScenario(value: unknown): value is Scenario {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<Scenario>;
  return typeof candidate.name === "string" && typeof candidate.run === "function";
}

export function collectModuleScenarios(module: ScenarioModule): Scenario[] {
  const raw: unknown[] = [];
  if (Array.isArray(module.default)) raw.push(...module.default);
  else if (module.default !== undefined) raw.push(module.default);
  if (module.scenario !== undefined) raw.push(module.scenario);
  if (Array.isArray(module.scenarios)) raw.push(...module.scenarios);
  const scenarios = raw.filter(isScenario);
  if (scenarios.length === 0) throw new Error("Scenario module exports no valid scenario");
  return scenarios;
}

export async function loadScenarios(): Promise<Scenario[]> {
  if (!existsSync(SCENARIO_DIR)) return [];
  const files = readdirSync(SCENARIO_DIR)
    .filter((file) => file.endsWith(".ts") && !file.startsWith("_") && !file.endsWith(".test.ts"))
    .sort();
  const scenarios: Scenario[] = [];
  for (const file of files) {
    const module = (await import(pathToFileURL(path.join(SCENARIO_DIR, file)).href)) as ScenarioModule;
    scenarios.push(...collectModuleScenarios(module));
  }
  const names = new Set<string>();
  for (const scenario of scenarios) {
    if (names.has(scenario.name)) throw new Error(`Duplicate scenario name: ${scenario.name}`);
    names.add(scenario.name);
  }
  return scenarios;
}

export function matchesFilter(scenario: Scenario, filter: string | null): boolean {
  if (!filter) return true;
  if (scenario.name.includes(filter)) return true;
  return (scenario.tags ?? []).some((tag) => tag.includes(filter));
}
