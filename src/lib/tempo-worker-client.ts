import type {
  WorkerJob,
  WorkerJobOf,
  WorkerReply,
  WorkerRequest,
  WorkerResultMap,
} from "./tempo-worker-protocol";

export interface WorkerRequestOptions {
  transfer?: Transferable[];
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal | undefined;
}

export type WorkerOutcome<T> =
  | { status: "ok"; result: T }
  | { status: "error" }
  | { status: "aborted" };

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

function handleReply<R>(reply: WorkerReply<R> | null, id: number, options: WorkerRequestOptions, finish: Finish<R>): void {
  if (!reply || reply.id !== id) return;
  if (reply.type === "progress") {
    options.onProgress?.(reply.fraction);
    return;
  }
  if (reply.type === "done") finish({ status: "ok", result: reply.result }, true);
  else finish({ status: "error" }, false);
}

export function runWorkerJob<J extends WorkerJob>(
  job: J & Record<Exclude<keyof J, keyof WorkerJobOf<J["type"]>>, never>,
  options: WorkerRequestOptions = {},
): Promise<WorkerOutcome<WorkerResultMap[J["type"]]>> {
  type Result = WorkerResultMap[J["type"]];
  if (options.signal?.aborted) return Promise.resolve({ status: "aborted" });
  const worker = acquireWorker();
  if (!worker) return Promise.resolve({ status: "error" });
  const id = nextJobId;
  nextJobId += 1;
  return new Promise((resolve) => {
    let settled = false;
    let onAbort: () => void = () => undefined;
    const finish: Finish<Result> = (outcome, keepWorker) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", onAbort);
      if (keepWorker) releaseWorker(worker);
      else discardWorker(worker);
      resolve(outcome);
    };
    onAbort = () => finish({ status: "aborted" }, false);
    worker.onmessage = (event: MessageEvent) => {
      handleReply<Result>(event.data as WorkerReply<Result> | null, id, options, finish);
    };
    worker.onerror = () => finish({ status: "error" }, false);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const request: WorkerRequest = { ...job, id };
    try {
      worker.postMessage(request, options.transfer ?? []);
    } catch {
      finish({ status: "error" }, false);
    }
  });
}
