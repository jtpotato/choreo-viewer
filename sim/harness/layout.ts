import type { Page } from "playwright-core";
import type { ElementRect, LayoutReport } from "./types";

export const LAYOUT_SELECTORS: Record<string, string> = {
  videoFrame: ".video-frame",
  video: ".video-frame video",
  welcomeCard: ".welcome-card",
  topbar: ".topbar",
  transport: ".transport",
  play: ".play-button",
  skipBack: 'button[aria-label^="Back two bars"]',
  skipForward: 'button[aria-label^="Forward two bars"]',
  speed: ".speed-controls",
  fullscreen: 'button[aria-label="Fullscreen video"]',
  pip: 'button[aria-label="Picture in Picture"]',
  timelineSeek: ".timeline-seek",
  timelineRail: ".timeline-rail",
  loopHeader: '.loop-editor .pane-toggle[data-pane="loop"]',
  loopControls: ".loop-controls",
  sectionsHeader: '.saved-sections .pane-toggle[data-pane="sections"]',
  sectionsList: ".saved-sections ol",
  tempoHeader: '.beat-panel .pane-toggle[data-pane="tempo"]',
  tempoBody: '.beat-panel .pane-body[data-pane="tempo"]',
  tempoBpm: 'input[aria-label="Tempo in beats per minute"]',
  tempoDetect: ".analyze-button",
  tempoList: ".tempo-changes ol",
  lyricsHeader: '.lyrics-panel .pane-toggle[data-pane="lyrics"]',
  lyricsBody: '.lyrics-panel .pane-body[data-pane="lyrics"]',
  lyricsInput: 'input[aria-label="Song title and artist"]',
  lyricsIdentify: ".lyrics-identify-button",
  lyricsList: ".lyrics-list",
};

interface MeasureInput {
  selectors: Record<string, string>;
  touch: boolean;
}

function measureInPage(input: MeasureInput): LayoutReport {
  const round = (value: number): number => Math.round(value * 10) / 10;
  const visible = (el: Element | null): boolean => {
    if (!el) return false;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    if (el.closest("[inert]") || el.closest('[aria-hidden="true"]')) return false;
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  };
  const rectOf = (el: Element | null): ElementRect => {
    if (!el) return { visible: false, top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
    const box = el.getBoundingClientRect();
    return {
      visible: visible(el),
      top: round(box.top),
      bottom: round(box.bottom),
      left: round(box.left),
      right: round(box.right),
      width: round(box.width),
      height: round(box.height),
    };
  };
  const elements: Record<string, ElementRect> = {};
  for (const [key, selector] of Object.entries(input.selectors)) {
    elements[key] = rectOf(document.querySelector(selector));
  }
  const controls = Array.from(document.querySelectorAll('button, input:not([type="file"]), select, a[href], [role="button"]'))
    .filter((el) => !el.classList.contains("visually-hidden") && visible(el));
  const touchSizes = controls.map((el) => {
    const box = el.getBoundingClientRect();
    return Math.min(box.width, box.height);
  });
  const minTouchTarget = input.touch && touchSizes.length > 0 ? round(Math.min(...touchSizes)) : 0;
  const textNodes = Array.from(document.querySelectorAll('span, button, label, h1, h2, h3, p, strong, small, time, a, input:not([type="file"])'));
  const fontSizes: number[] = [];
  for (const el of textNodes) {
    const isInput = el.tagName === "INPUT";
    if (!isInput && (el.children.length > 0 || !(el.textContent ?? "").trim())) continue;
    if (el.closest(".visually-hidden") || !visible(el)) continue;
    fontSizes.push(Number.parseFloat(getComputedStyle(el).fontSize));
  }
  const doc = document.documentElement;
  return {
    scrollHeight: doc.scrollHeight,
    clientHeight: doc.clientHeight,
    scrollWidth: doc.scrollWidth,
    clientWidth: doc.clientWidth,
    viewport: { width: window.innerWidth, height: window.innerHeight },
    elements,
    minTouchTarget,
    minFontSize: fontSizes.length > 0 ? round(Math.min(...fontSizes)) : 0,
  };
}

export async function measureLayout(page: Page, opts: { touch?: boolean } = {}): Promise<LayoutReport> {
  return page.evaluate(measureInPage, { selectors: LAYOUT_SELECTORS, touch: opts.touch ?? true });
}
