import { describe, expect, test } from "bun:test";
import { identifyVideo } from "./video-identity";

function makeFile(contents: Uint8Array<ArrayBuffer>, name = "clip.mp4", lastModified = 1700000000000): File {
  return new File([contents], name, { lastModified });
}

describe("identifyVideo", () => {
  test("returns file metadata with a prefixed short hash", async () => {
    const contents = new Uint8Array(1024).fill(7);
    const file = makeFile(contents, "dance.mp4", 12345);
    const identity = await identifyVideo(file);
    expect(identity.name).toBe("dance.mp4");
    expect(identity.size).toBe(1024);
    expect(identity.modifiedAt).toBe(12345);
    expect(identity.key).toMatch(/^choreo-viewer:v1:[0-9a-f]{24}$/);
  });

  test("is deterministic for the same file metadata and bytes", async () => {
    const contents = new Uint8Array(2048).fill(3);
    const first = await identifyVideo(makeFile(contents));
    const second = await identifyVideo(makeFile(contents));
    expect(first.key).toBe(second.key);
  });

  test("changes the key when head or tail bytes change", async () => {
    const base = new Uint8Array(200_000).fill(1);
    const baseKey = (await identifyVideo(makeFile(base))).key;

    const headChanged = new Uint8Array(base);
    headChanged[0] = 2;
    expect((await identifyVideo(makeFile(headChanged))).key).not.toBe(baseKey);

    const tailChanged = new Uint8Array(base);
    tailChanged[tailChanged.length - 1] = 2;
    expect((await identifyVideo(makeFile(tailChanged))).key).not.toBe(baseKey);
  });

  test("changes the key when name or modification time changes", async () => {
    const contents = new Uint8Array(512).fill(9);
    const baseKey = (await identifyVideo(makeFile(contents))).key;
    expect((await identifyVideo(makeFile(contents, "other.mp4"))).key).not.toBe(baseKey);
    expect((await identifyVideo(makeFile(contents, "clip.mp4", 42))).key).not.toBe(baseKey);
  });

  test("handles empty and small files", async () => {
    const empty = await identifyVideo(makeFile(new Uint8Array(0)));
    expect(empty.size).toBe(0);
    expect(empty.key).toMatch(/^choreo-viewer:v1:[0-9a-f]{24}$/);

    const small = await identifyVideo(makeFile(new Uint8Array([1, 2, 3])));
    expect(small.size).toBe(3);
  });

  test("includes the file size in the key", async () => {
    const short = await identifyVideo(makeFile(new Uint8Array(100).fill(1)));
    const longer = await identifyVideo(makeFile(new Uint8Array(200).fill(1)));
    expect(short.key).not.toBe(longer.key);
    expect(longer.size).toBe(200);
  });

  test("only samples the head and tail of large files", async () => {
    const base = new Uint8Array(400_000).fill(1);
    const middleChanged = new Uint8Array(base);
    middleChanged[200_000] = 9;
    expect((await identifyVideo(makeFile(base))).key).toBe((await identifyVideo(makeFile(middleChanged))).key);
  });
});
