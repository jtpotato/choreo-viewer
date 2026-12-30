import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureSimMedia, IPAD_VIEWPORTS, type Scenario, type SimMedia, type SimViewport } from "./harness";
import { readLines } from "./harness/lines";
import { loadScenarios, matchesFilter } from "./harness/registry";
import { shutdownSim, warmSim } from "./harness/session";
import { failedResult, runTask, type ScenarioResult, type SimReport } from "./harness/task";

const ROOT = path.resolve(import.meta.dir, "..");
const REPORT_DIR = path.resolve(import.meta.dir, ".out");
const WORKER_ENTRY = path.resolve(import.meta.dir, "harness/worker.ts");

interface CliOptions {
  filter: string | null;
  seed: number | null;
  list: boolean;
  json: boolean;
  build: boolean;
  concurrency: number | null;
}

interface Task {
  index: number;
  scenario: Scenario;
  viewport: SimViewport;
  seed: number;
}

interface WorkerHandle {
  proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  stderr: string;
  ready: boolean;
  current: Task | null;
  alive: boolean;
}

function parseSeed(raw: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`Invalid --seed value: ${raw}`);
  return Math.trunc(value);
}

function parseConcurrency(raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error(`Invalid --concurrency value: ${raw}`);
  return value;
}

function argValue(argv: string[], index: number, flag: string): { value: string; next: number } | null {
  const arg = argv[index] ?? "";
  if (arg.startsWith(`${flag}=`)) return { value: arg.slice(flag.length + 1), next: index };
  if (arg === flag) return { value: argv[index + 1] ?? "", next: index + 1 };
  return null;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { filter: null, seed: null, list: false, json: false, build: false, concurrency: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--") continue;
    if (arg === "--list") options.list = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--build") options.build = true;
    else {
      const filter = argValue(argv, index, "--filter");
      const seed = filter ? null : argValue(argv, index, "--seed");
      const concurrency = filter || seed ? null : argValue(argv, index, "--concurrency");
      if (filter) {
        options.filter = filter.value;
        index = filter.next;
      } else if (seed) {
        options.seed = parseSeed(seed.value);
        index = seed.next;
      } else if (concurrency) {
        options.concurrency = parseConcurrency(concurrency.value);
        index = concurrency.next;
      } else throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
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

function buildTasks(scenarios: Scenario[], options: CliOptions): Task[] {
  const tasks: Task[] = [];
  for (const scenario of scenarios) {
    const viewports = scenario.viewports && scenario.viewports.length > 0 ? scenario.viewports : [IPAD_VIEWPORTS[0]];
    const seeds = options.seed !== null ? [options.seed] : scenario.seeds && scenario.seeds.length > 0 ? scenario.seeds : [1];
    for (const viewport of viewports) {
      for (const seed of seeds) {
        tasks.push({ index: tasks.length, scenario, viewport, seed });
      }
    }
  }
  return tasks;
}

function defaultConcurrency(): number {
  return typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
}

function taskKey(scenario: string, viewport: string, seed: number): string {
  return `${scenario}|${viewport}|${seed}`;
}

function loadDurationHistory(): Map<string, number> {
  const file = path.join(REPORT_DIR, "report.json");
  const history = new Map<string, number>();
  if (!existsSync(file)) return history;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { results?: unknown };
    if (!Array.isArray(parsed.results)) return history;
    for (const item of parsed.results as Array<Record<string, unknown>>) {
      if (typeof item.scenario !== "string" || typeof item.viewport !== "string" || typeof item.seed !== "number" || typeof item.durationMs !== "number") continue;
      history.set(taskKey(item.scenario, item.viewport, item.seed), item.durationMs);
    }
  } catch {
    return new Map();
  }
  return history;
}

function orderQueue(tasks: Task[], history: Map<string, number>): Task[] {
  if (history.size === 0) return [...tasks];
  const fallback = Math.max(...history.values());
  const estimate = (task: Task): number => history.get(taskKey(task.scenario.name, task.viewport.name, task.seed)) ?? fallback;
  return [...tasks].sort((a, b) => estimate(b) - estimate(a) || a.index - b.index);
}

async function runInProcess(tasks: Task[], media: Record<string, SimMedia>, options: CliOptions): Promise<ScenarioResult[]> {
  await warmSim();
  try {
    const results: ScenarioResult[] = [];
    for (const task of tasks) {
      const result = await runTask(task.scenario, task.viewport, task.seed, media);
      results.push(result);
      if (!options.json) printResult(result);
    }
    return results;
  } finally {
    await shutdownSim();
  }
}

function taskFailure(task: Task, error: string): ScenarioResult {
  return failedResult({ scenario: task.scenario.name, tags: task.scenario.tags ?? [], viewport: task.viewport.name, seed: task.seed }, error);
}

class WorkerPool {
  private readonly results: (ScenarioResult | undefined)[];
  private readonly queue: Task[];
  private readonly workers = new Set<WorkerHandle>();
  private readonly tasks: Task[];
  private readonly options: CliOptions;
  private readonly allDone: Promise<void>;
  private resolveAll: (() => void) | null = null;
  private nextToPrint = 0;
  private completed = 0;
  private shuttingDown = false;

  constructor(tasks: Task[], options: CliOptions, workerCount: number, history: Map<string, number>) {
    this.tasks = tasks;
    this.options = options;
    this.results = new Array<ScenarioResult | undefined>(tasks.length);
    this.queue = orderQueue(tasks, history);
    this.allDone = new Promise<void>((resolve) => {
      this.resolveAll = resolve;
    });
    for (let index = 0; index < workerCount; index += 1) this.spawnWorker();
  }

  async run(): Promise<ScenarioResult[]> {
    await this.allDone;
    await this.shutdown();
    return this.tasks.map((task) => this.results[task.index] ?? taskFailure(task, "task did not produce a result"));
  }

  private spawnWorker(): void {
    let proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
    try {
      proc = Bun.spawn([process.execPath, WORKER_ENTRY], { cwd: ROOT, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    } catch (error) {
      this.handleSpawnFailure(error);
      return;
    }
    const worker: WorkerHandle = { proc, stderr: "", ready: false, current: null, alive: true };
    this.workers.add(worker);
    void this.pumpStdout(worker);
    void this.pumpStderr(worker);
    void proc.exited.then((code) => this.handleExit(worker, code));
  }

  private handleSpawnFailure(error: unknown): void {
    if (this.workers.size > 0) return;
    const message = `failed to spawn sim worker: ${error instanceof Error ? error.message : String(error)}`;
    while (this.queue.length > 0) {
      const task = this.queue.shift()!;
      this.record(task, taskFailure(task, message));
    }
  }

  private async pumpStdout(worker: WorkerHandle): Promise<void> {
    try {
      await readLines(worker.proc.stdout, (line) => this.handleMessage(worker, line));
    } catch {
      return;
    }
  }

  private async pumpStderr(worker: WorkerHandle): Promise<void> {
    try {
      await readLines(worker.proc.stderr, (line) => {
        worker.stderr = `${worker.stderr}${line}\n`.slice(-8000);
      });
    } catch {
      return;
    }
  }

  private handleMessage(worker: WorkerHandle, line: string): void {
    let message: { type?: string; id?: number; result?: ScenarioResult };
    try {
      message = JSON.parse(line) as { type?: string; id?: number; result?: ScenarioResult };
    } catch {
      return;
    }
    if (message.type === "ready") {
      worker.ready = true;
      this.dispatch(worker);
      return;
    }
    if (message.type === "result" && message.result) {
      const task = worker.current;
      if (!task || task.index !== message.id) return;
      worker.current = null;
      this.record(task, message.result);
      this.dispatch(worker);
    }
  }

  private dispatch(worker: WorkerHandle): void {
    if (!worker.alive || !worker.ready || worker.current || this.queue.length === 0) return;
    const task = this.queue.shift()!;
    worker.current = task;
    this.send(worker, { type: "task", id: task.index, scenario: task.scenario.name, viewport: task.viewport, seed: task.seed }).catch((error: unknown) => {
      if (worker.current !== task) return;
      worker.current = null;
      this.record(task, taskFailure(task, `failed to dispatch task: ${error instanceof Error ? error.message : String(error)}`));
      this.dispatch(worker);
    });
  }

  private dispatchAll(): void {
    for (const worker of this.workers) this.dispatch(worker);
  }

  private async send(worker: WorkerHandle, message: unknown): Promise<void> {
    worker.proc.stdin.write(`${JSON.stringify(message)}\n`);
    await worker.proc.stdin.flush();
  }

  private handleExit(worker: WorkerHandle, code: number): void {
    worker.alive = false;
    this.workers.delete(worker);
    if (this.shuttingDown) return;
    if (worker.current) {
      const task = worker.current;
      worker.current = null;
      const tail = worker.stderr.trim();
      this.record(task, taskFailure(task, `worker exited with code ${code} before finishing${tail ? `\n${tail}` : ""}`));
    }
    if (this.workers.size === 0) {
      const tail = worker.stderr.trim();
      while (this.queue.length > 0) {
        const task = this.queue.shift()!;
        this.record(task, taskFailure(task, `worker exited with code ${code}${tail ? `\n${tail}` : ""}`));
      }
      return;
    }
    this.dispatchAll();
  }

  private record(task: Task, result: ScenarioResult): void {
    if (this.results[task.index]) return;
    this.results[task.index] = result;
    this.completed += 1;
    this.flushPrintable();
    if (this.completed === this.tasks.length) this.resolveAll?.();
  }

  private flushPrintable(): void {
    while (this.nextToPrint < this.tasks.length) {
      const result = this.results[this.nextToPrint];
      if (!result) return;
      if (!this.options.json) printResult(result);
      this.nextToPrint += 1;
    }
  }

  private async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const workers = [...this.workers];
    for (const worker of workers) {
      try {
        worker.proc.stdin.write(`${JSON.stringify({ type: "shutdown" })}\n`);
        await worker.proc.stdin.flush();
        worker.proc.stdin.end();
      } catch {
        continue;
      }
    }
    await Promise.all(
      workers.map(async (worker) => {
        const exited = await Promise.race([
          worker.proc.exited.then(() => true),
          new Promise<boolean>((resolve) => {
            setTimeout(() => resolve(false), 3000);
          }),
        ]);
        if (!exited) worker.proc.kill();
      }),
    );
    this.workers.clear();
  }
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
  const tasks = buildTasks(selected, options);
  const requested = options.concurrency ?? defaultConcurrency();
  const workerCount = Math.max(1, Math.min(requested, tasks.length));
  const startedAt = performance.now();
  const results = workerCount === 1 ? await runInProcess(tasks, media, options) : await new WorkerPool(tasks, options, workerCount, loadDurationHistory()).run();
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
