import { describe, expect, test } from "bun:test";
import { listSavedVideos, sortByRecentlyOpened, type SavedVideo } from "./video-library";

function video(id: string, lastOpenedAt: number): SavedVideo {
  return { id, name: `${id}.mp4`, size: 1, modifiedAt: 0, lastOpenedAt };
}

describe("sortByRecentlyOpened", () => {
  test("orders newest first", () => {
    const sorted = sortByRecentlyOpened([video("a", 10), video("b", 30), video("c", 20)]);
    expect(sorted.map((entry) => entry.id)).toEqual(["b", "c", "a"]);
  });

  test("does not mutate the input array", () => {
    const input = [video("a", 10), video("b", 30)];
    const snapshot = input.map((entry) => entry.id);
    sortByRecentlyOpened(input);
    expect(input.map((entry) => entry.id)).toEqual(snapshot);
  });

  test("places entries without a finite timestamp last", () => {
    const sorted = sortByRecentlyOpened([
      video("bad", Number.NaN),
      video("old", 5),
      video("inf", Number.POSITIVE_INFINITY),
      video("new", 50),
    ]);
    expect(sorted.slice(0, 2).map((entry) => entry.id)).toEqual(["new", "old"]);
    expect(sorted.slice(2).map((entry) => entry.id)).toEqual(["bad", "inf"]);
  });

  test("handles an empty list", () => {
    expect(sortByRecentlyOpened([])).toEqual([]);
  });
});

describe("listSavedVideos without IndexedDB", () => {
  test("rejects with a readable error", async () => {
    if (typeof indexedDB !== "undefined") return;
    await expect(listSavedVideos()).rejects.toThrow("IndexedDB is unavailable.");
  });
});
