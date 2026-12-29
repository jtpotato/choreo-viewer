import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  PANE_IDS,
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

  const panes = useMemo(() => resolvePaneState(prefs, hasSavedSections), [prefs, hasSavedSections]);

  const togglePane = useCallback((pane: PaneId) => {
    const next = togglePanePref(prefsRef.current, pane, hasSavedSections);
    prefsRef.current = next;
    savePanePrefs(next);
    setPrefs(next);
  }, [hasSavedSections]);

  return { panes, togglePane };
}
