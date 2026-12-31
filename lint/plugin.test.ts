import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");

function lintSource(source: string): { exitCode: number; output: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "choreo-lint-"));
  const file = path.join(dir, "probe.ts");
  writeFileSync(file, source);
  try {
    const result = Bun.spawnSync([process.execPath, "lint", "--no-script", file], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    return { exitCode: result.exitCode ?? 1, output: `${result.stdout.toString()}\n${result.stderr.toString()}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("no-prose-comments rejects JSDoc on export default scenario objects", () => {
  const result = lintSource("/**\n * scenario prose\n */\nexport default { name: \"probe\" };\n");
  expect(result.exitCode).not.toBe(0);
  expect(result.output).toContain("Comment banned");
});

test("no-prose-comments allows JSDoc on exported declarations", () => {
  const result = lintSource("/** Contract. */\nexport function probe(): number {\n  return 1;\n}\n");
  expect(result.exitCode).toBe(0);
});

test("no-prose-comments allows JSDoc on default-exported function declarations", () => {
  const result = lintSource("/** Contract. */\nexport default function probe(): number {\n  return 1;\n}\n");
  expect(result.exitCode).toBe(0);
});
