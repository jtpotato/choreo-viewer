import { describe, expect, test } from "bun:test";
import {
  PANE_STATE_KEY,
  defaultPaneState,
  loadPanePrefs,
  resolvePaneState,
  savePanePrefs,
  togglePanePref,
  type PaneStorage,
} from "./pane-store";

class MemoryStorage implements PaneStorage {
  items = new Map<string, string>();
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
}

const failingStorage: PaneStorage = {
  getItem() {
    throw new Error("SecurityError");
  },
  setItem() {
    throw new Error("QuotaExceededError");
  },
};

function stored(value: unknown): MemoryStorage {
  const storage = new MemoryStorage();
  storage.items.set(PANE_STATE_KEY, JSON.stringify(value));
  return storage;
}

describe("defaultPaneState", () => {
  test("keeps tempo, lyrics and loop expanded without saved sections", () => {
    expect(defaultPaneState(false)).toEqual({ tempo: true, lyrics: true, loop: true, sections: false });
  });

  test("expands sections when saved sections exist", () => {
    expect(defaultPaneState(true)).toEqual({ tempo: true, lyrics: true, loop: true, sections: true });
  });

  test("returns fresh objects so callers cannot mutate shared state", () => {
    const first = defaultPaneState(true);
    first.tempo = false;
    expect(defaultPaneState(true).tempo).toBe(true);
  });
});

describe("loadPanePrefs", () => {
  test("returns empty prefs when nothing is stored", () => {
    expect(loadPanePrefs(new MemoryStorage())).toEqual({});
  });

  test("loads boolean pane preferences", () => {
    const storage = stored({ tempo: false, lyrics: true, loop: false, sections: true });
    expect(loadPanePrefs(storage)).toEqual({ tempo: false, lyrics: true, loop: false, sections: true });
  });

  test("ignores unknown keys and non-boolean values", () => {
    const storage = stored({ tempo: "false", lyrics: 0, loop: null, sections: false, extra: true });
    expect(loadPanePrefs(storage)).toEqual({ sections: false });
  });

  test("returns empty prefs for corrupt or non-object JSON", () => {
    const corrupt = new MemoryStorage();
    corrupt.items.set(PANE_STATE_KEY, "{not json");
    expect(loadPanePrefs(corrupt)).toEqual({});
    expect(loadPanePrefs(stored([true, false]))).toEqual({});
    expect(loadPanePrefs(stored("tempo"))).toEqual({});
    expect(loadPanePrefs(stored(null))).toEqual({});
  });

  test("survives throwing or unavailable storage", () => {
    expect(loadPanePrefs(failingStorage)).toEqual({});
    expect(loadPanePrefs(null)).toEqual({});
  });

  test("uses the global localStorage by default when available", () => {
    const original = globalThis.localStorage;
    try {
      const storage = stored({ tempo: false });
      Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
      expect(loadPanePrefs()).toEqual({ tempo: false });
    } finally {
      Object.defineProperty(globalThis, "localStorage", { value: original, configurable: true, writable: true });
    }
  });

  test("survives an unavailable global localStorage", () => {
    const original = globalThis.localStorage;
    try {
      Object.defineProperty(globalThis, "localStorage", { value: undefined, configurable: true, writable: true });
      expect(loadPanePrefs()).toEqual({});
      expect(() => savePanePrefs({ tempo: false })).not.toThrow();
    } finally {
      Object.defineProperty(globalThis, "localStorage", { value: original, configurable: true, writable: true });
    }
  });
});

describe("savePanePrefs", () => {
  test("round-trips preferences through storage", () => {
    const storage = new MemoryStorage();
    savePanePrefs({ tempo: false, sections: true }, storage);
    expect(JSON.parse(storage.getItem(PANE_STATE_KEY) ?? "null")).toEqual({ tempo: false, sections: true });
    expect(loadPanePrefs(storage)).toEqual({ tempo: false, sections: true });
  });

  test("writes only known boolean pane keys", () => {
    const storage = new MemoryStorage();
    savePanePrefs({ tempo: false, lyrics: undefined, bogus: true } as never, storage);
    expect(JSON.parse(storage.getItem(PANE_STATE_KEY) ?? "null")).toEqual({ tempo: false });
  });

  test("survives throwing or unavailable storage", () => {
    expect(() => savePanePrefs({ tempo: false }, failingStorage)).not.toThrow();
    expect(() => savePanePrefs({ tempo: false }, null)).not.toThrow();
  });
});

describe("resolvePaneState", () => {
  test("merges stored preferences over defaults", () => {
    expect(resolvePaneState({ tempo: false }, false)).toEqual({ tempo: false, lyrics: true, loop: true, sections: false });
    expect(resolvePaneState({ tempo: false }, true)).toEqual({ tempo: false, lyrics: true, loop: true, sections: true });
  });

  test("keeps explicit section preferences over the saved-section default", () => {
    expect(resolvePaneState({ sections: false }, true).sections).toBe(false);
    expect(resolvePaneState({ sections: true }, false).sections).toBe(true);
  });
});

describe("togglePanePref", () => {
  test("flips the effective state and records an explicit preference", () => {
    expect(togglePanePref({}, "tempo", false)).toEqual({ tempo: false });
    expect(togglePanePref({ tempo: false }, "tempo", false)).toEqual({ tempo: true });
    expect(togglePanePref({}, "sections", false)).toEqual({ sections: true });
    expect(togglePanePref({}, "sections", true)).toEqual({ sections: false });
  });

  test("does not mutate the previous preferences", () => {
    const previous = { lyrics: false };
    const next = togglePanePref(previous, "tempo", false);
    expect(previous).toEqual({ lyrics: false });
    expect(next).toEqual({ lyrics: false, tempo: false });
  });
});
