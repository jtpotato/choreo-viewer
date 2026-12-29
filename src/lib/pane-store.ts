export const PANE_IDS = ["tempo", "lyrics", "loop", "sections"] as const;

export type PaneId = (typeof PANE_IDS)[number];

export type PaneState = Record<PaneId, boolean>;

export type PanePrefs = Partial<PaneState>;

export interface PaneStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const PANE_STATE_KEY = "choreo:panes";

function resolveStorage(): PaneStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function isPaneId(value: string): value is PaneId {
  return (PANE_IDS as readonly string[]).includes(value);
}

/**
 * Default expanded state per pane: Tempo, Lyrics and Loop start expanded to keep
 * the first impression identical to the full layout, while Sections starts
 * expanded only when the current video already has saved sections.
 */
export function defaultPaneState(hasSavedSections: boolean): PaneState {
  return { tempo: true, lyrics: true, loop: true, sections: hasSavedSections };
}

export function loadPanePrefs(storage?: PaneStorage | null): PanePrefs {
  const target = storage === undefined ? resolveStorage() : storage;
  if (!target) return {};
  try {
    const raw = target.getItem(PANE_STATE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const prefs: PanePrefs = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "boolean" && isPaneId(key)) prefs[key] = value;
    }
    return prefs;
  } catch {
    return {};
  }
}

export function savePanePrefs(prefs: PanePrefs, storage?: PaneStorage | null): void {
  const target = storage === undefined ? resolveStorage() : storage;
  if (!target) return;
  try {
    const clean: PanePrefs = {};
    for (const id of PANE_IDS) {
      if (typeof prefs[id] === "boolean") clean[id] = prefs[id];
    }
    target.setItem(PANE_STATE_KEY, JSON.stringify(clean));
  } catch {
    return;
  }
}

export function resolvePaneState(prefs: PanePrefs, hasSavedSections: boolean): PaneState {
  return { ...defaultPaneState(hasSavedSections), ...prefs };
}

export function togglePanePref(prefs: PanePrefs, pane: PaneId, hasSavedSections: boolean): PanePrefs {
  const expanded = resolvePaneState(prefs, hasSavedSections)[pane];
  return { ...prefs, [pane]: !expanded };
}
