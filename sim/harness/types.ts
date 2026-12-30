import type { Page } from "playwright-core";

export interface SimViewport {
  name: string;
  width: number;
  height: number;
  isMobile?: boolean;
  hasTouch?: boolean;
}

export interface SimMedia {
  name: string;
  path: string;
  durationSeconds: number;
  kind: "landscape" | "portrait" | "silent" | "tempo-change";
}

export interface StartOptions {
  viewport?: SimViewport;
  seed?: number;
  storage?: Record<string, string>;
  reducedMotion?: boolean;
  scenario?: string;
}

export interface SimSession {
  page: Page;
  viewport: SimViewport;
  consoleErrors: string[];
  baseUrl: string;
  close(): Promise<void>;
  reload(opts?: { keepStorage?: boolean }): Promise<void>;
  screenshot(name: string): Promise<string>;
}

export interface ElementRect {
  visible: boolean;
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

export interface LayoutReport {
  scrollHeight: number;
  clientHeight: number;
  scrollWidth: number;
  clientWidth: number;
  viewport: { width: number; height: number };
  elements: Record<string, ElementRect>;
  minTouchTarget: number;
  minFontSize: number;
}

export type InvariantName =
  | "page-fit"
  | "transport-visible"
  | "no-horizontal-overflow"
  | "touch-targets-44"
  | "no-clipped-panes"
  | "no-console-errors";

export interface Invariant {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface ScenarioContext {
  session: SimSession;
  media: Record<string, SimMedia>;
  viewport: SimViewport;
  seed: number;
  rng: () => number;
  log(msg: string): void;
}

export interface Scenario {
  name: string;
  tags?: string[];
  viewports?: SimViewport[];
  seeds?: number[];
  run(ctx: ScenarioContext): Promise<void>;
}
