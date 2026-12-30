export type WorkerJobType = "decode" | "envelope" | "analyze";

export interface WorkerJob {
  type: WorkerJobType;
  [key: string]: unknown;
}

export interface WorkerRequestOptions {
  transfer?: Transferable[];
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal | undefined;
}

export type WorkerOutcome<T> =
  | { status: "ok"; result: T }
  | { status: "error" }
  | { status: "aborted" };

interface WorkerReply {
  type?: string;
  id?: number;
  fraction?: number;
  result?: unknown;
}

interface IdleWorker {
  worker: Worker;
  timer: ReturnType<typeof setTimeout> | null;
}

const MAX_IDLE_WORKERS = 8;
const IDLE_TIMEOUT_MS = 10000;
const idleWorkers: IdleWorker[] = [];
let nextJobId = 1;

export function workersSupported(): boolean {
  return typeof Worker !== "undefined";
}

export function maxWorkerCount(): number {
  const cores = typeof navigator !== "undefined" && navigator.hardwareConcurrency > 0 ? navigator.hardwareConcurrency : 4;
  return Math.max(1, Math.min(6, cores - 1 || 1));
}

function spawnWorker(): Worker | null {
  try {
    return new Worker(new URL("./tempo-worker.ts", import.meta.url), { type: "module" });
  } catch {
    return null;
  }
}

function acquireWorker(): Worker | null {
  const entry = idleWorkers.pop();
  if (!entry) return spawnWorker();
  if (entry.timer !== null) clearTimeout(entry.timer);
  return entry.worker;
}

function terminateIdle(entry: IdleWorker): void {
  const index = idleWorkers.indexOf(entry);
  if (index >= 0) idleWorkers.splice(index, 1);
  entry.worker.terminate();
}

function releaseWorker(worker: Worker): void {
  worker.onmessage = null;
  worker.onerror = null;
  if (idleWorkers.length >= MAX_IDLE_WORKERS) {
    worker.terminate();
    return;
  }
  const entry: IdleWorker = { worker, timer: null };
  entry.timer = setTimeout(() => terminateIdle(entry), IDLE_TIMEOUT_MS);
  idleWorkers.push(entry);
}

function discardWorker(worker: Worker): void {
  worker.onmessage = null;
  worker.onerror = null;
  worker.terminate();
}

type Finish<T> = (outcome: WorkerOutcome<T>, keepWorker: boolean) => void;

function handleReply<T>(reply: WorkerReply, id: number, options: WorkerRequestOptions, finish: Finish<T>): void {
  if (!reply || reply.id !== id) return;
  if (reply.type === "progress") {
    if (typeof reply.fraction === "number") options.onProgress?.(reply.fraction);
    return;
  }
  if (reply.type === "done") finish({ status: "ok", result: reply.result as T }, true);
  else finish({ status: "error" }, false);
}

export function runWorkerJob<T>(
  job: WorkerJob,
  options: WorkerRequestOptions = {},
): Promise<WorkerOutcome<T>> {
  if (options.signal?.aborted) return Promise.resolve({ status: "aborted" });
  const worker = acquireWorker();
  if (!worker) return Promise.resolve({ status: "error" });
  const id = nextJobId;
  nextJobId += 1;
  return new Promise((resolve) => {
    let settled = false;
    let onAbort: () => void = () => undefined;
    const finish: Finish<T> = (outcome, keepWorker) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", onAbort);
      if (keepWorker) releaseWorker(worker);
      else discardWorker(worker);
      resolve(outcome);
    };
    onAbort = () => finish({ status: "aborted" }, false);
    worker.onmessage = (event: MessageEvent) => handleReply<T>(event.data as WorkerReply, id, options, finish);
    worker.onerror = () => finish({ status: "error" }, false);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      worker.postMessage({ ...job, id }, options.transfer ?? []);
    } catch {
      finish({ status: "error" }, false);
    }
  });
}
