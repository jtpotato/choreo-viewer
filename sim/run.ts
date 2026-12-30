import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  ensureSimMedia,
  IPAD_VIEWPORTS,
  mulberry32,
  startSim,
  type Scenario,
  type ScenarioContext,
  type SimMedia,
  type SimSession,
  type SimViewport,
} from "./harness";

const ROOT = path.resolve(import.meta.dir, "..");
const SCENARIO_DIR = path.resolve(import.meta.dir, "scenarios");
const REPORT_DIR = path.resolve(import.meta.dir, ".out");

interface CliOptions {
  filter: string | null;
  seed: number | null;
  list: boolean;
  json: boolean;
  build: boolean;
}

interface ScenarioResult {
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

interface SimReport {
  generatedAt: string;
  filter: string | null;
  seed: number | null;
  summary: { total: number; passed: number; failed: number; durationMs: number };
  results: ScenarioResult[];
}

interface ScenarioModule {
  default?: unknown;
  scenario?: unknown;
  scenarios?: unknown;
}

function parseSeed(raw: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`Invalid --seed value: ${raw}`);
  return Math.trunc(value);
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { filter: null, seed: null, list: false, json: false, build: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--") continue;
    if (arg === "--list") options.list = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--build") options.build = true;
    else if (arg.startsWith("--filter=")) options.filter = arg.slice("--filter=".length);
    else if (arg === "--filter") {
      index += 1;
      options.filter = argv[index] ?? null;
    } else if (arg.startsWith("--seed=")) options.seed = parseSeed(arg.slice("--seed=".length));
    else if (arg === "--seed") {
      index += 1;
      options.seed = parseSeed(argv[index] ?? "");
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function isScenario(value: unknown): value is Scenario {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<Scenario>;
  return typeof candidate.name === "string" && typeof candidate.run === "function";
}

function collectModuleScenarios(module: ScenarioModule): Scenario[] {
  const raw: unknown[] = [];
  if (Array.isArray(module.default)) raw.push(...module.default);
  else if (module.default !== undefined) raw.push(module.default);
  if (module.scenario !== undefined) raw.push(module.scenario);
  if (Array.isArray(module.scenarios)) raw.push(...module.scenarios);
  const scenarios = raw.filter(isScenario);
  if (scenarios.length === 0) throw new Error("Scenario module exports no valid scenario");
  return scenarios;
}

async function loadScenarios(): Promise<Scenario[]> {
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

function matchesFilter(scenario: Scenario, filter: string | null): boolean {
  if (!filter) return true;
  if (scenario.name.includes(filter)) return true;
  return (scenario.tags ?? []).some((tag) => tag.includes(filter));
}

async function runBuild(): Promise<void> {
  const proc = Bun.spawn(["bun", "run", "build"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  if (code !== 0) {
    console.error(stdout);
    console.error(stderr);
    throw new Error(`bun run build failed with exit code ${code}`);
  }
  console.error("sim: built out/");
}

async function runOne(scenario: Scenario, viewport: SimViewport, seed: number, media: Record<string, SimMedia>): Promise<ScenarioResult> {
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

function printResult(result: ScenarioResult): void {
  const label = `${result.scenario} [${result.viewport} seed=${result.seed}]`;
  if (result.status === "passed") {
    console.log(`PASS ${label} ${result.durationMs}ms`);
    return;
  }
  const firstLine = (result.error ?? "unknown error").split("\n")[0];
  console.log(`FAIL ${label} ${result.durationMs}ms — ${firstLine}`);
  for (const message of result.logs) console.log(`  log: ${message}`);
  for (const message of result.consoleErrors) console.log(`  console: ${message}`);
}

async function runScenario(scenario: Scenario, options: CliOptions, media: Record<string, SimMedia>): Promise<ScenarioResult[]> {
  const viewports = scenario.viewports && scenario.viewports.length > 0 ? scenario.viewports : [IPAD_VIEWPORTS[0]];
  const seeds = options.seed !== null ? [options.seed] : scenario.seeds && scenario.seeds.length > 0 ? scenario.seeds : [1];
  const results: ScenarioResult[] = [];
  for (const viewport of viewports) {
    for (const seed of seeds) {
      const result = await runOne(scenario, viewport, seed, media);
      results.push(result);
      if (!options.json) printResult(result);
    }
  }
  return results;
}

function writeReport(report: SimReport): string {
  mkdirSync(REPORT_DIR, { recursive: true });
  const file = path.join(REPORT_DIR, "report.json");
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
  return file;
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  const scenarios = await loadScenarios();
  if (options.list) {
    for (const scenario of scenarios) {
      console.log(`${scenario.name}${scenario.tags ? ` [${scenario.tags.join(", ")}]` : ""}`);
    }
    return 0;
  }
  const selected = scenarios.filter((scenario) => matchesFilter(scenario, options.filter));
  if (selected.length === 0) {
    console.error(options.filter ? `No scenarios matched filter "${options.filter}"` : "No scenarios found in sim/scenarios");
    return 1;
  }
  if (options.build || !existsSync(path.join(ROOT, "out", "index.html"))) await runBuild();
  const media = await ensureSimMedia();
  const startedAt = performance.now();
  const results: ScenarioResult[] = [];
  for (const scenario of selected) {
    results.push(...(await runScenario(scenario, options, media)));
  }
  const failed = results.filter((result) => result.status === "failed").length;
  const report: SimReport = {
    generatedAt: new Date().toISOString(),
    filter: options.filter,
    seed: options.seed,
    summary: {
      total: results.length,
      passed: results.length - failed,
      failed,
      durationMs: Math.round(performance.now() - startedAt),
    },
    results,
  };
  const reportPath = writeReport(report);
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else console.log(`\n${report.summary.passed}/${report.summary.total} passed in ${report.summary.durationMs}ms — report: ${reportPath}`);
  return failed > 0 ? 1 : 0;
}

const exitCode = await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  return 1;
});
process.exit(exitCode);
