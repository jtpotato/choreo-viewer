import type { Page } from "playwright-core";

const errorsByPage = new WeakMap<Page, string[]>();

export function trackConsoleErrors(page: Page): string[] {
  const errors: string[] = [];
  errorsByPage.set(page, errors);
  page.on("pageerror", (error) => {
    errors.push(`pageerror: ${error.message}`);
  });
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`console: ${message.text()}`);
  });
  return errors;
}

export function consoleErrorsFor(page: Page): string[] {
  return errorsByPage.get(page) ?? [];
}
