import type { Page } from "playwright-core";
import { consoleErrorsFor } from "./console";
import { INVARIANT_NAMES } from "./invariants";
import type { Invariant, InvariantName } from "./types";

export interface BatchCheckOptions {
  invariants?: InvariantName[];
  readouts?: boolean;
  readoutLabel?: string;
  responsive?: boolean;
}

export interface BatchCheckResult {
  invariants: Invariant[];
  readoutFailures: string[];
  responsive: boolean;
}

interface BatchInput {
  names: InvariantName[];
  readouts: boolean;
  readoutLabel: string;
}

interface ReadoutEntry {
  name: string;
  text: string;
  required: boolean;
}

interface BatchPageResult {
  invariants: Invariant[];
  readouts: ReadoutEntry[];
  responsive: boolean;
}

function runBatchInPage(input: BatchInput): Promise<BatchPageResult> {
  const CONTROL_SELECTOR = 'button, input:not([type="file"]), select, a[href], [role="button"]';
  const PANE_SELECTOR = ".panel, .tools-column, .panel .pane-body-content, .panel .pane-body-inner";
  const visible = (el: Element | null): boolean => {
    if (!el) return false;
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
  const finishAnimations = (): void => {
    for (const animation of document.getAnimations()) {
      if (animation.playState !== "running") continue;
      const endTime = animation.effect?.getComputedTiming().endTime;
      if (typeof endTime !== "number" || !Number.isFinite(endTime)) continue;
      try {
        animation.finish();
      } catch {
        continue;
      }
    }
  };
  const evaluators: Record<InvariantName, () => Invariant> = {
    "page-fit": () => {
      if (window.innerWidth <= window.innerHeight) return { name: "page-fit", ok: true, detail: "portrait viewport" };
      const doc = document.documentElement;
      const ok = doc.scrollHeight <= doc.clientHeight + 1;
      return ok ? { name: "page-fit", ok } : { name: "page-fit", ok, detail: `scrollHeight ${doc.scrollHeight} > clientHeight ${doc.clientHeight}` };
    },
    "transport-visible": () => {
      if (!document.querySelector(".video-frame video")) return { name: "transport-visible", ok: true, detail: "no video loaded" };
      const ok = visible(document.querySelector(".transport"));
      return ok ? { name: "transport-visible", ok } : { name: "transport-visible", ok, detail: "transport missing or hidden" };
    },
    "no-horizontal-overflow": () => {
      const doc = document.documentElement;
      const ok = doc.scrollWidth <= doc.clientWidth + 1;
      return ok ? { name: "no-horizontal-overflow", ok } : { name: "no-horizontal-overflow", ok, detail: `scrollWidth ${doc.scrollWidth} > clientWidth ${doc.clientWidth}` };
    },
    "touch-targets-44": () => {
      if (!matchMedia("(pointer: coarse)").matches) return { name: "touch-targets-44", ok: true, detail: "pointer is not coarse" };
      const controls = Array.from(document.querySelectorAll(CONTROL_SELECTOR)).filter((el) => !el.classList.contains("visually-hidden") && visible(el));
      if (controls.length === 0) return { name: "touch-targets-44", ok: true, detail: "no visible controls" };
      const sizes = controls.map((el) => {
        const box = el.getBoundingClientRect();
        return Math.min(box.width, box.height);
      });
      const minTouchTarget = Math.round(Math.min(...sizes) * 10) / 10;
      const ok = minTouchTarget >= 43.5;
      return ok ? { name: "touch-targets-44", ok } : { name: "touch-targets-44", ok, detail: `min touch target ${minTouchTarget}px < 44px` };
    },
    "no-clipped-panes": () => {
      const clipped: string[] = [];
      for (const el of Array.from(document.querySelectorAll(PANE_SELECTOR))) {
        if (!visible(el)) continue;
        const style = getComputedStyle(el);
        const clippedY = el.scrollHeight > el.clientHeight + 1 && (style.overflowY === "hidden" || style.overflowY === "clip");
        const clippedX = el.scrollWidth > el.clientWidth + 1 && (style.overflowX === "hidden" || style.overflowX === "clip");
        if (clippedY || clippedX) clipped.push(`${label(el)} ${el.scrollWidth}x${el.scrollHeight} > ${el.clientWidth}x${el.clientHeight}`);
      }
      const ok = clipped.length === 0;
      return ok ? { name: "no-clipped-panes", ok } : { name: "no-clipped-panes", ok, detail: clipped.join("; ") };
    },
    "no-console-errors": () => ({ name: "no-console-errors", ok: true }),
  };
  const readoutEntries = (): ReadoutEntry[] => {
    const text = (selector: string): string => document.querySelector(selector)?.textContent?.trim() ?? "";
    const value = (selector: string): string => (document.querySelector(selector) as HTMLInputElement | null)?.value?.trim() ?? "";
    const hasVideo = Boolean(document.querySelector(".video-frame video"));
    return [
      { name: "time", text: text(".timeline-current time"), required: hasVideo },
      { name: "measure", text: text(".timeline-current > span"), required: hasVideo },
      { name: "now-bpm", text: text(".tempo-now-row strong"), required: true },
      { name: "tempo-summary", text: text('.pane-toggle[data-pane="tempo"] .pane-summary'), required: true },
      { name: "bars-stepper", text: text(".bar-stepper strong"), required: hasVideo },
      { name: "loop-summary", text: text('.loop-editor .pane-toggle[data-pane="loop"] .pane-summary'), required: hasVideo },
      { name: "sections-summary", text: text('.saved-sections .pane-toggle[data-pane="sections"] .pane-summary'), required: hasVideo },
      { name: "tempo-input", text: value('input[aria-label="Tempo in beats per minute"]'), required: false },
      { name: "loop-footer", text: text(".loop-footer > span"), required: false },
    ];
  };
  const main = async (): Promise<BatchPageResult> => {
    await Promise.resolve();
    finishAnimations();
    await Promise.resolve();
    return {
      invariants: input.names.map((name) => evaluators[name]()),
      readouts: input.readouts ? readoutEntries() : [],
      responsive: Boolean(document.querySelector(".app-shell")),
    };
  };
  return main();
}

function validateReadouts(entries: ReadoutEntry[], contextLabel: string): string[] {
  const invalid = /\b(?:NaN|undefined|Infinity|null)\b/;
  const failures: string[] = [];
  const prefix = contextLabel ? `${contextLabel}: ` : "";
  for (const entry of entries) {
    if (invalid.test(entry.text)) failures.push(`${prefix}${entry.name} readout is invalid: "${entry.text}"`);
    if (entry.required && entry.text.length === 0) failures.push(`${prefix}${entry.name} readout is empty`);
    if (entry.name === "tempo-input" && entry.text.length > 0 && !Number.isFinite(Number(entry.text))) failures.push(`${prefix}tempo input is not a number: "${entry.text}"`);
  }
  return failures;
}

export async function batchCheck(page: Page, options: BatchCheckOptions = {}): Promise<BatchCheckResult> {
  const input: BatchInput = {
    names: options.invariants ?? INVARIANT_NAMES,
    readouts: options.readouts ?? false,
    readoutLabel: options.readoutLabel ?? "",
  };
  const result = await page.evaluate(runBatchInPage, input);
  const errors = consoleErrorsFor(page);
  const invariants = result.invariants.map((item) => {
    if (item.name !== "no-console-errors") return item;
    return errors.length === 0 ? { name: item.name, ok: true } : { name: item.name, ok: false, detail: errors.join(" | ") };
  });
  return { invariants, readoutFailures: validateReadouts(result.readouts, input.readoutLabel), responsive: result.responsive };
}

export async function assertBatchCheck(page: Page, options: BatchCheckOptions = {}): Promise<BatchCheckResult> {
  const result = await batchCheck(page, options);
  const failures: string[] = [];
  const failed = result.invariants.filter((item) => !item.ok);
  if (failed.length > 0) {
    const details = failed.map((item) => `${item.name}${item.detail ? ` (${item.detail})` : ""}`).join("; ");
    failures.push(`Invariants failed: ${details}`);
  }
  failures.push(...result.readoutFailures);
  if (options.responsive && !result.responsive) failures.push("app did not paint a responsive frame");
  if (failures.length > 0) throw new Error(failures.join("; "));
  return result;
}
