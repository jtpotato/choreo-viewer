import { MAIN_THREAD_BUDGET_MS } from "./tempo-constants";
import { nowMs } from "./tempo-util";

let yieldPort: MessagePort | null = null;
const yieldQueue: Array<() => void> = [];

function getYieldPort(): MessagePort | null {
  if (typeof MessageChannel === "undefined") return null;
  if (!yieldPort) {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      const resolve = yieldQueue.shift();
      resolve?.();
    };
    yieldPort = channel.port2;
  }
  return yieldPort;
}

export function yieldToMain(): Promise<void> {
  const port = getYieldPort();
  if (!port) return new Promise((resolve) => setTimeout(resolve, 0));
  return new Promise((resolve) => {
    yieldQueue.push(resolve);
    port.postMessage(0);
  });
}

export function driveSync<T>(generator: Generator<void, T, void>): T {
  for (;;) {
    const step = generator.next();
    if (step.done) return step.value;
  }
}

export async function driveAsync<T>(
  generator: Generator<void, T, void>,
  signal: AbortSignal | undefined,
  budgetMs = MAIN_THREAD_BUDGET_MS,
): Promise<T | null> {
  let last = nowMs();
  for (;;) {
    if (signal?.aborted) {
      generator.return(undefined as never);
      return null;
    }
    const step = generator.next();
    if (step.done) return step.value;
    const current = nowMs();
    if (current - last >= budgetMs) {
      await yieldToMain();
      last = nowMs();
    }
  }
}
