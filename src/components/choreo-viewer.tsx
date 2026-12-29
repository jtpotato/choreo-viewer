"use client";

import { ChoreoView } from "./choreo-view";
import { useChoreoController } from "./use-choreo-controller";

export function ChoreoViewer() {
  const controller = useChoreoController();
  return <ChoreoView controller={controller} />;
}
