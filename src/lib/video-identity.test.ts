import { describe, expect, test } from "bun:test";
import { createRng, pick, randInt } from "./property-testing";
import { identifyVideo } from "./video-identity";

const SEED = 0x71de01;
const CASES = 60;
const SAMPLE_SIZE = 64 * 1024;
const SIZES = [0, 1, 3, 1024, 65535, 65536, 65537, 131071, 131072, 131073, 200000, 400000];
const KEY_PATTERN = /^choreo-viewer:v1:[0-9a-f]{24}$/;

function randomSize(rng: () => number): number {
  return rng() < 0.5 ? pick(rng, SIZES) : randInt(rng, 0, 300000);
}

function filledBytes(rng: () => number, size: number): Uint8Array<ArrayBuffer> {
  return new Uint8Array(size).fill(randInt(rng, 0, 255));
}

function makeFile(contents: Uint8Array<ArrayBuffer>, name = "clip.mp4", lastModified = 1700000000000): File {
  return new File([contents], name, { lastModified });
}

describe("video-identity property simulations", () => {
  test("is deterministic and metadata-faithful", async () => {
    const rng = createRng(SEED);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const size = randomSize(rng);
      const bytes = filledBytes(rng, size);
      const name = `clip-${randInt(rng, 0, 999)}.mp4`;
      const lastModified = 1700000000000 + randInt(rng, 0, 1_000_000);
      const file = makeFile(bytes, name, lastModified);
      const first = await identifyVideo(file);
      const second = await identifyVideo(makeFile(new Uint8Array(bytes), name, lastModified));
      expect(first.key).toBe(second.key);
      expect(first.key).toMatch(KEY_PATTERN);
      expect(first.name).toBe(name);
      expect(first.size).toBe(size);
      expect(first.modifiedAt).toBe(lastModified);
    }
  });

  test("changes the key on head, tail, name, modification time or size changes", async () => {
    const rng = createRng(SEED + 1);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const size = randomSize(rng);
      const bytes = new Uint8Array(size).fill(1);
      const file = makeFile(bytes, "clip.mp4", 1700000000000);
      const baseKey = (await identifyVideo(file)).key;
      if (size > 0) {
        const head = new Uint8Array(bytes);
        head[randInt(rng, 0, Math.min(size, SAMPLE_SIZE) - 1)] = 2;
        expect((await identifyVideo(makeFile(head))).key).not.toBe(baseKey);
        const tail = new Uint8Array(bytes);
        tail[randInt(rng, Math.max(0, size - SAMPLE_SIZE), size - 1)] = 2;
        expect((await identifyVideo(makeFile(tail))).key).not.toBe(baseKey);
      }
      if (size >= SAMPLE_SIZE) {
        const lastHead = new Uint8Array(bytes);
        lastHead[SAMPLE_SIZE - 1] = 2;
        expect((await identifyVideo(makeFile(lastHead))).key).not.toBe(baseKey);
        const firstTail = new Uint8Array(bytes);
        firstTail[size - SAMPLE_SIZE] = 2;
        expect((await identifyVideo(makeFile(firstTail))).key).not.toBe(baseKey);
      }
      if (size > 2 * SAMPLE_SIZE) {
        const pastHead = new Uint8Array(bytes);
        pastHead[SAMPLE_SIZE] = 9;
        expect((await identifyVideo(makeFile(pastHead))).key).toBe(baseKey);
        const beforeTail = new Uint8Array(bytes);
        beforeTail[size - SAMPLE_SIZE - 1] = 9;
        expect((await identifyVideo(makeFile(beforeTail))).key).toBe(baseKey);
        const middle = new Uint8Array(bytes);
        middle[randInt(rng, SAMPLE_SIZE, size - SAMPLE_SIZE - 1)] = 9;
        expect((await identifyVideo(makeFile(middle))).key).toBe(baseKey);
      }
      expect((await identifyVideo(makeFile(new Uint8Array(bytes), "other.mp4"))).key).not.toBe(baseKey);
      expect((await identifyVideo(makeFile(new Uint8Array(bytes), "clip.mp4", 42))).key).not.toBe(baseKey);
      expect((await identifyVideo(makeFile(new Uint8Array(size + 1).fill(1)))).key).not.toBe(baseKey);
    }
  });
});
