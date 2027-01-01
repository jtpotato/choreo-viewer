import { describe, expect, test } from "bun:test";
import {
  PANE_IDS,
  PANE_STATE_KEY,
  loadPanePrefs,
  savePanePrefs,
  type PanePrefs,
} from "./pane-store";
import { createRng, MemoryStorage, pick } from "./property-testing";

const SEED = 0x9a3e01;
const CASES = 250;
const PANE_LIST = [...PANE_IDS, "extra", "Tempo", "tempo ", "lyrics2"];

function randomPrefs(rng: () => number): Record<string, unknown> {
  const prefs: Record<string, unknown> = {};
  for (const key of PANE_LIST) {
    if (rng() < 0.6) prefs[key] = pick(rng, [true, false, 0, 1, "true", null, undefined]);
  }
  return prefs;
}

function cleanPrefs(raw: Record<string, unknown>): PanePrefs {
  const clean: PanePrefs = {};
  for (const id of PANE_IDS) {
    if (typeof raw[id] === "boolean") clean[id] = raw[id] as boolean;
  }
  return clean;
}

function expectValidPrefs(prefs: PanePrefs): void {
  for (const [key, value] of Object.entries(prefs)) {
    expect(PANE_IDS as readonly string[]).toContain(key);
    expect(typeof value).toBe("boolean");
  }
}

describe("pane-store property simulations", () => {
  test("ignores unknown keys, non-booleans and corrupt storage", () => {
    const rng = createRng(SEED + 1);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const raw = randomPrefs(rng);
      const storage = new MemoryStorage();
      storage.items.set(PANE_STATE_KEY, JSON.stringify(raw));
      const loaded = loadPanePrefs(storage);
      expect(loaded).toEqual(cleanPrefs(raw));
      expectValidPrefs(loaded);
      const other = new MemoryStorage();
      other.items.set(PANE_STATE_KEY, JSON.stringify(pick(rng, [
        null, true, 42, "tempo", [true, false], { tempo: "false", lyrics: 0, sections: true, extra: true },
      ])));
      const otherLoaded = loadPanePrefs(other);
      expectValidPrefs(otherLoaded);
    }
    for (const raw of ["{not json", "", "null", "[]", "\"tempo\"", "42"]) {
      const storage = new MemoryStorage();
      storage.items.set(PANE_STATE_KEY, raw);
      expect(loadPanePrefs(storage)).toEqual({});
    }
  });

  test("survives failing or missing storage", () => {
    const failing = new MemoryStorage();
    failing.failing = true;
    expect(loadPanePrefs(failing)).toEqual({});
    expect(() => savePanePrefs({ tempo: false }, failing)).not.toThrow();
    expect(loadPanePrefs(null)).toEqual({});
    expect(() => savePanePrefs({ tempo: false }, null)).not.toThrow();
  });
});
