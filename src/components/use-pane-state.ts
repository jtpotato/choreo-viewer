import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  PANE_IDS,
  PANE_STATE_KEY,
  loadPanePrefs,
  resolvePaneState,
  savePanePrefs,
  togglePanePref,
  type PaneId,
  type PanePrefs,
} from "@/lib/pane-store";

const BOOT_ATTRS = PANE_IDS.map((id) => `data-pane-${id}`);

function clearBootAttrs() {
  if (typeof document === "undefined") return;
  for (const attr of BOOT_ATTRS) document.documentElement.removeAttribute(attr);
}

export function usePaneState(hasSavedSections: boolean) {
  const [prefs, setPrefs] = useState<PanePrefs>({});
  const [loaded, setLoaded] = useState(false);
  const prefsRef = useRef<PanePrefs>({});

  useEffect(() => {
    const stored = loadPanePrefs();
    prefsRef.current = stored;
    setPrefs(stored);
    setLoaded(true);
  }, []);

  useEffect(() => {
    if (loaded) clearBootAttrs();
  }, [loaded]);

  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      if (event.key !== PANE_STATE_KEY) return;
      const next = loadPanePrefs();
      prefsRef.current = next;
      setPrefs(next);
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, []);

  const panes = useMemo(() => resolvePaneState(prefs, hasSavedSections), [prefs, hasSavedSections]);

  const togglePane = useCallback((pane: PaneId) => {
    const merged = { ...loadPanePrefs(), ...prefsRef.current };
    const next = togglePanePref(merged, pane, hasSavedSections);
    prefsRef.current = next;
    savePanePrefs(next);
    setPrefs(next);
  }, [hasSavedSections]);

  return { panes, togglePane };
}
