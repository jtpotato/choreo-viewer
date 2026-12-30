import type { Page } from "playwright-core";
import { consoleErrorsFor } from "./console";
import { measureLayout } from "./layout";
import type { Invariant, InvariantName, LayoutReport } from "./types";

export const INVARIANT_NAMES: InvariantName[] = [
  "page-fit",
  "transport-visible",
  "no-horizontal-overflow",
  "touch-targets-44",
  "no-clipped-panes",
  "no-console-errors",
];

interface InvariantInputs {
  coarse: boolean;
  hasVideo: boolean;
  controlCount: number;
  clipped: string[];
}

interface InvariantContext {
  layout: LayoutReport;
  inputs: InvariantInputs;
  consoleErrors: string[];
}

function collectInvariantInputsInPage(): InvariantInputs {
  const visible = (el: Element): boolean => {
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    if (el.closest("[inert]") || el.closest('[aria-hidden="true"]')) return false;
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  };
  const label = (el: Element): string => {
    const pane = el.getAttribute("data-pane");
    const className = typeof el.className === "string" ? el.className.trim().split(/\s+/)[0] : "";
    return [pane, className, el.tagName.toLowerCase()].filter(Boolean).join(".");
  };
  const clipped: string[] = [];
  const nodes = Array.from(document.querySelectorAll(".panel, .tools-column, .panel .pane-body-content, .panel .pane-body-inner"));
  for (const el of nodes) {
    if (!visible(el)) continue;
    const style = getComputedStyle(el);
    const clippedY = el.scrollHeight > el.clientHeight + 1 && (style.overflowY === "hidden" || style.overflowY === "clip");
    const clippedX = el.scrollWidth > el.clientWidth + 1 && (style.overflowX === "hidden" || style.overflowX === "clip");
    if (clippedY || clippedX) {
      clipped.push(`${label(el)} ${el.scrollWidth}x${el.scrollHeight} > ${el.clientWidth}x${el.clientHeight}`);
    }
  }
  const controls = Array.from(document.querySelectorAll('button, input:not([type="file"]), select, a[href], [role="button"]'))
    .filter((el) => !el.classList.contains("visually-hidden") && visible(el));
  return {
    coarse: matchMedia("(pointer: coarse)").matches,
    hasVideo: Boolean(document.querySelector(".video-frame video")),
    controlCount: controls.length,
    clipped,
  };
}

export async function settle(page: Page, timeoutMs = 2000): Promise<void> {
  await page.evaluate(async (timeout) => {
    const running = document.getAnimations().filter((animation) => animation.playState === "running");
    const finite = running.filter((animation) => {
      const endTime = animation.effect?.getComputedTiming().endTime;
      return typeof endTime === "number" && Number.isFinite(endTime);
    });
    const finished = Promise.all(finite.map((animation) => animation.finished.catch(() => undefined)));
    const timeoutPromise = new Promise<void>((resolve) => {
      setTimeout(resolve, timeout);
    });
    await Promise.race([finished, timeoutPromise]);
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  }, timeoutMs);
}

function evaluatePageFit({ layout }: InvariantContext): Invariant {
  const landscape = layout.viewport.width > layout.viewport.height;
  if (!landscape) return { name: "page-fit", ok: true, detail: "portrait viewport" };
  const ok = layout.scrollHeight <= layout.clientHeight + 1;
  return ok
    ? { name: "page-fit", ok }
    : { name: "page-fit", ok, detail: `scrollHeight ${layout.scrollHeight} > clientHeight ${layout.clientHeight}` };
}

function evaluateTransportVisible({ layout, inputs }: InvariantContext): Invariant {
  if (!inputs.hasVideo) return { name: "transport-visible", ok: true, detail: "no video loaded" };
  const ok = layout.elements.transport?.visible ?? false;
  return ok ? { name: "transport-visible", ok } : { name: "transport-visible", ok, detail: "transport missing or hidden" };
}

function evaluateHorizontalOverflow({ layout }: InvariantContext): Invariant {
  const ok = layout.scrollWidth <= layout.clientWidth + 1;
  return ok
    ? { name: "no-horizontal-overflow", ok }
    : { name: "no-horizontal-overflow", ok, detail: `scrollWidth ${layout.scrollWidth} > clientWidth ${layout.clientWidth}` };
}

function evaluateTouchTargets({ layout, inputs }: InvariantContext): Invariant {
  if (!inputs.coarse) return { name: "touch-targets-44", ok: true, detail: "pointer is not coarse" };
  if (inputs.controlCount === 0) return { name: "touch-targets-44", ok: true, detail: "no visible controls" };
  const ok = layout.minTouchTarget >= 43.5;
  return ok
    ? { name: "touch-targets-44", ok }
    : { name: "touch-targets-44", ok, detail: `min touch target ${layout.minTouchTarget}px < 44px` };
}

function evaluateClippedPanes({ inputs }: InvariantContext): Invariant {
  const ok = inputs.clipped.length === 0;
  return ok
    ? { name: "no-clipped-panes", ok }
    : { name: "no-clipped-panes", ok, detail: inputs.clipped.join("; ") };
}

function evaluateConsoleErrors({ consoleErrors }: InvariantContext): Invariant {
  const ok = consoleErrors.length === 0;
  return ok ? { name: "no-console-errors", ok } : { name: "no-console-errors", ok, detail: consoleErrors.join(" | ") };
}

const EVALUATORS: Record<InvariantName, (context: InvariantContext) => Invariant> = {
  "page-fit": evaluatePageFit,
  "transport-visible": evaluateTransportVisible,
  "no-horizontal-overflow": evaluateHorizontalOverflow,
  "touch-targets-44": evaluateTouchTargets,
  "no-clipped-panes": evaluateClippedPanes,
  "no-console-errors": evaluateConsoleErrors,
};

export async function checkInvariants(page: Page, names: InvariantName[] = INVARIANT_NAMES): Promise<Invariant[]> {
  await settle(page);
  const layout = await measureLayout(page, { touch: true });
  const inputs = await page.evaluate(collectInvariantInputsInPage);
  const context: InvariantContext = { layout, inputs, consoleErrors: consoleErrorsFor(page) };
  return names.map((name) => EVALUATORS[name](context));
}

export async function assertInvariants(page: Page, names?: InvariantName[]): Promise<Invariant[]> {
  const results = await checkInvariants(page, names);
  const failed = results.filter((item) => !item.ok);
  if (failed.length > 0) {
    const details = failed.map((item) => `${item.name}${item.detail ? ` (${item.detail})` : ""}`).join("; ");
    throw new Error(`Invariants failed: ${details}`);
  }
  return results;
}
