import { afterEach, describe, expect, test } from "bun:test";
import { computeOnsetEnvelope } from "./tempo-envelope";
import type { OnsetEnvelope, TempoAnalysis } from "./tempo-types";
import { runWorkerJob } from "./tempo-worker-client";
import type { WorkerJob, WorkerReply, WorkerRequest, WorkerResultMap } from "./tempo-worker-protocol";

interface PostedJob {
  worker: FakeWorker;
  message: WorkerRequest;
  transfer: Transferable[];
}

const posts: PostedJob[] = [];

class FakeWorker {
  static instances: FakeWorker[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  terminated = false;

  constructor() {
    FakeWorker.instances.push(this);
  }

  postMessage(message: WorkerRequest, transfer: Transferable[] = []): void {
    posts.push({ worker: this, message, transfer });
  }

  terminate(): void {
    this.terminated = true;
  }

  reply(data: WorkerReply<unknown>): void {
    this.onmessage?.({ data });
  }

  fail(): void {
    this.onerror?.();
  }
}

const originalWorker = globalThis.Worker;

function installFakeWorker(): void {
  posts.length = 0;
  (globalThis as unknown as { Worker: unknown }).Worker = FakeWorker;
}

function latestPost(): PostedJob {
  const post = posts[posts.length - 1];
  if (!post) throw new Error("no job posted");
  return post;
}

function tone(seconds: number): Float32Array {
  const sampleRate = 11025;
  const samples = new Float32Array(Math.round(sampleRate * seconds));
  for (let index = 0; index < samples.length; index += 1) {
    const beat = Math.exp(-((index % 1103) / 80));
    samples[index] = Math.sin((2 * Math.PI * 440 * index) / sampleRate) * beat;
  }
  return samples;
}

afterEach(() => {
  if (originalWorker === undefined) {
    delete (globalThis as unknown as { Worker?: unknown }).Worker;
  } else {
    (globalThis as unknown as { Worker: unknown }).Worker = originalWorker;
  }
});

describe("worker client protocol", () => {
  test("routes envelope progress and done replies to the typed result", async () => {
    installFakeWorker();
    const samples = tone(2);
    const envelope = computeOnsetEnvelope(samples, 11025, 2);
    const fractions: number[] = [];
    const pending = runWorkerJob(
      { type: "envelope", samples, sampleRate: 11025, duration: 2 },
      { transfer: [samples.buffer as ArrayBuffer], onProgress: (fraction) => fractions.push(fraction) },
    );
    const posted = latestPost();
    expect(posted.message.type).toBe("envelope");
    expect(posted.transfer).toEqual([samples.buffer]);
    posted.worker.reply({ type: "progress", id: posted.message.id, fraction: 0.5 });
    posted.worker.reply({ type: "done", id: posted.message.id, result: envelope });
    const outcome = await pending;
    expect(fractions).toEqual([0.5]);
    expect(outcome.status).toBe("ok");
    if (outcome.status !== "ok") return;
    const result: WorkerResultMap["envelope"] = outcome.result;
    expect(result.frameRate).toBe(envelope.frameRate);
    expect(result.values.length).toBe(envelope.values.length);
    expect(Array.from(result.values)).toEqual(Array.from(envelope.values));
  });

  test("carries a null analysis result through the done reply", async () => {
    installFakeWorker();
    const envelope = computeOnsetEnvelope(tone(1), 11025, 1);
    const pending = runWorkerJob({ type: "analyze", envelope, duration: 1 });
    const posted = latestPost();
    expect(posted.message.type).toBe("analyze");
    posted.worker.reply({ type: "done", id: posted.message.id, result: null });
    const outcome = await pending;
    expect(outcome).toEqual({ status: "ok", result: null });
    const typed: TempoAnalysis | null = outcome.status === "ok" ? outcome.result : null;
    expect(typed).toBeNull();
  });

  test("ignores replies for other job ids and resolves on matching id", async () => {
    installFakeWorker();
    const pending = runWorkerJob({ type: "analyze", envelope: computeOnsetEnvelope(tone(1), 11025, 1) });
    const posted = latestPost();
    posted.worker.reply({ type: "done", id: posted.message.id + 99, result: null });
    posted.worker.reply({ type: "progress", id: posted.message.id, fraction: 0.25 });
    posted.worker.reply({ type: "done", id: posted.message.id, result: null });
    expect(await pending).toEqual({ status: "ok", result: null });
  });

  test("error replies discard the worker and report failure", async () => {
    installFakeWorker();
    const pending = runWorkerJob({ type: "analyze", envelope: computeOnsetEnvelope(tone(1), 11025, 1) });
    const posted = latestPost();
    posted.worker.reply({ type: "error", id: posted.message.id, message: "boom" });
    expect(await pending).toEqual({ status: "error" });
    expect(posted.worker.terminated).toBe(true);
  });

  test("worker errors discard the worker and report failure", async () => {
    installFakeWorker();
    const pending = runWorkerJob({ type: "analyze", envelope: computeOnsetEnvelope(tone(1), 11025, 1) });
    const posted = latestPost();
    posted.worker.fail();
    expect(await pending).toEqual({ status: "error" });
    expect(posted.worker.terminated).toBe(true);
  });

  test("aborting an in-flight job terminates its worker", async () => {
    installFakeWorker();
    const controller = new AbortController();
    const pending = runWorkerJob(
      { type: "analyze", envelope: computeOnsetEnvelope(tone(1), 11025, 1) },
      { signal: controller.signal },
    );
    const posted = latestPost();
    controller.abort();
    expect(await pending).toEqual({ status: "aborted" });
    expect(posted.worker.terminated).toBe(true);
    posted.worker.reply({ type: "done", id: posted.message.id, result: null });
  });

  test("a pre-aborted signal never spawns a worker", async () => {
    installFakeWorker();
    const controller = new AbortController();
    controller.abort();
    const outcome = await runWorkerJob(
      { type: "analyze", envelope: computeOnsetEnvelope(tone(1), 11025, 1) },
      { signal: controller.signal },
    );
    expect(outcome).toEqual({ status: "aborted" });
    expect(posts.length).toBe(0);
  });

  test("a spawned worker is reused for the next job", async () => {
    installFakeWorker();
    const envelope = computeOnsetEnvelope(tone(1), 11025, 1);
    const before = FakeWorker.instances.length;
    const first = runWorkerJob({ type: "analyze", envelope });
    const firstPost = latestPost();
    firstPost.worker.reply({ type: "done", id: firstPost.message.id, result: null });
    await first;
    const second = runWorkerJob({ type: "analyze", envelope });
    const secondPost = latestPost();
    secondPost.worker.reply({ type: "done", id: secondPost.message.id, result: null });
    await second;
    expect(secondPost.worker).toBe(firstPost.worker);
    expect(FakeWorker.instances.length - before).toBeLessThanOrEqual(1);
    expect(firstPost.worker.terminated).toBe(false);
  });
});

describe("worker dispatch", () => {
  test("executes envelope, analyze and failed decode jobs and posts typed replies", async () => {
    const posted: unknown[] = [];
    const scope = {
      postMessage: (message: unknown) => posted.push(message),
      onmessage: null as ((event: { data: unknown }) => void) | null,
    };
    const globals = globalThis as unknown as { self: unknown };
    const originalSelf = globals.self;
    globals.self = scope;
    try {
      await import("./tempo-worker");
      const samples = tone(2);
      scope.onmessage?.({ data: { type: "envelope", id: 11, samples, sampleRate: 11025, duration: 2 } });
      const done = posted[posted.length - 1] as { type: string; id: number; result: OnsetEnvelope };
      expect(done.type).toBe("done");
      expect(done.id).toBe(11);
      const expected = computeOnsetEnvelope(samples, 11025, 2);
      expect(Array.from(done.result.values)).toEqual(Array.from(expected.values));

      scope.onmessage?.({ data: { type: "analyze", id: 12, envelope: expected, duration: 2 } });
      const analyzed = posted[posted.length - 1] as { type: string; id: number; result: TempoAnalysis | null };
      expect(analyzed.type).toBe("done");
      expect(analyzed.id).toBe(12);

      const decodeJob: WorkerJob = {
        type: "decode",
        bytes: new ArrayBuffer(8),
        offsets: new Uint32Array([0]),
        sizes: new Uint32Array([8]),
        durations: new Uint32Array([1024]),
        codec: "mp4a.40.2",
        sampleRate: 44100,
        channels: 2,
        description: null,
        timescale: 44100,
        frameSize: 1024,
        firstSample: 0,
        origin: 0,
        outStart: 0,
        outEnd: 1024,
        ratio: 1,
        integerStep: 0,
      };
      scope.onmessage?.({ data: { ...decodeJob, id: 13 } });
      await Promise.resolve();
      await Promise.resolve();
      const failed = posted[posted.length - 1] as { type: string; id: number; message: string };
      expect(failed.type).toBe("error");
      expect(failed.id).toBe(13);
      expect(failed.message).toContain("AudioDecoder");
    } finally {
      globals.self = originalSelf;
    }
  });
});
