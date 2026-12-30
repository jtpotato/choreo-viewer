import { describe, expect, test } from "bun:test";
import {
  PANE_IDS,
  PANE_STATE_KEY,
  defaultPaneState,
  loadPanePrefs,
  resolvePaneState,
  savePanePrefs,
  togglePanePref,
  type PaneId,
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
  test("round-trips random preferences and writes only known booleans", () => {
    const rng = createRng(SEED);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const raw = randomPrefs(rng);
      const expected = cleanPrefs(raw);
      const storage = new MemoryStorage();
      savePanePrefs(raw as PanePrefs, storage);
      const loaded = loadPanePrefs(storage);
      expect(loaded).toEqual(expected);
      expectValidPrefs(loaded);
      expect(JSON.parse(storage.getItem(PANE_STATE_KEY) ?? "null")).toEqual(expected);
    }
  });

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

  test("defaultPaneState and resolvePaneState merge defaults with explicit prefs", () => {
    const rng = createRng(SEED + 2);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const hasSavedSections = rng() < 0.5;
      const defaults = defaultPaneState(hasSavedSections);
      expect(defaults).toEqual({ tempo: true, lyrics: true, loop: true, sections: hasSavedSections });
      const prefs = cleanPrefs(randomPrefs(rng));
      const resolved = resolvePaneState(prefs, hasSavedSections);
      expect(resolved).toEqual({ ...defaults, ...prefs });
      for (const pane of PANE_IDS) {
        expect(resolved[pane]).toBe(prefs[pane] ?? defaults[pane]);
      }
      resolved.tempo = !resolved.tempo;
      expect(resolvePaneState(prefs, hasSavedSections)).toEqual({ ...defaults, ...prefs });
    }
    const first = defaultPaneState(true);
    first.tempo = false;
    expect(defaultPaneState(true).tempo).toBe(true);
  });

  test("togglePanePref flips effective state without mutating inputs", () => {
    const rng = createRng(SEED + 3);
    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const hasSavedSections = rng() < 0.5;
      const prefs = cleanPrefs(randomPrefs(rng));
      const pane = pick(rng, PANE_IDS) as PaneId;
      const snapshot = { ...prefs };
      const before = resolvePaneState(prefs, hasSavedSections);
      const next = togglePanePref(prefs, pane, hasSavedSections);
      const after = resolvePaneState(next, hasSavedSections);
      expect(after[pane]).toBe(!before[pane]);
      expect(typeof next[pane]).toBe("boolean");
      for (const other of PANE_IDS) {
        if (other !== pane) expect(after[other]).toBe(before[other]);
      }
      expect(prefs).toEqual(snapshot);
      const twice = togglePanePref(next, pane, hasSavedSections);
      expect(resolvePaneState(twice, hasSavedSections)).toEqual(before);
    }
  });

  test("survives failing or missing storage and uses global localStorage", () => {
    const failing = new MemoryStorage();
    failing.failing = true;
    expect(loadPanePrefs(failing)).toEqual({});
    expect(() => savePanePrefs({ tempo: false }, failing)).not.toThrow();
    expect(loadPanePrefs(null)).toEqual({});
    expect(() => savePanePrefs({ tempo: false }, null)).not.toThrow();
    const original = globalThis.localStorage;
    try {
      const storage = new MemoryStorage();
      savePanePrefs({ tempo: false, sections: true }, storage);
      Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
      expect(loadPanePrefs()).toEqual({ tempo: false, sections: true });
      Object.defineProperty(globalThis, "localStorage", { value: undefined, configurable: true, writable: true });
      expect(loadPanePrefs()).toEqual({});
      expect(() => savePanePrefs({ tempo: false })).not.toThrow();
    } finally {
      Object.defineProperty(globalThis, "localStorage", { value: original, configurable: true, writable: true });
    }
  });
});
