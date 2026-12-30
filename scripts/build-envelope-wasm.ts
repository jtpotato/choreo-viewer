import { spawnSync } from "bun";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const source = path.join(root, "scripts", "envelope-kernel.rs");
const output = path.join(root, "src", "lib", "tempo-envelope-wasm-binary.ts");
const scratch = mkdtempSync(path.join(tmpdir(), "envelope-kernel-"));
const wasmPath = path.join(scratch, "envelope-kernel.wasm");

const args = [
  "--target",
  "wasm32-unknown-unknown",
  "--edition",
  "2021",
  "-O",
  "--crate-type",
  "cdylib",
  "-C",
  "panic=abort",
  "-C",
  "target-feature=+simd128",
  "-C",
  "opt-level=3",
  "-C",
  "strip=debuginfo",
  "-C",
  "link-arg=-zstack-size=16384",
  source,
  "-o",
  wasmPath,
];

const result = spawnSync(["rustc", ...args], { stdout: "inherit", stderr: "inherit" });
if (result.exitCode !== 0) {
  console.error("rustc failed; is the wasm32-unknown-unknown target installed?");
  process.exit(1);
}

const bytes = readFileSync(wasmPath);
const base64 = Buffer.from(bytes).toString("base64");
const chunks: string[] = [];
for (let index = 0; index < base64.length; index += 100) chunks.push(base64.slice(index, index + 100));
const body = chunks.map((chunk) => `  "${chunk}"`).join(" +\n");
writeFileSync(output, `export const ENVELOPE_KERNEL_BASE64 =\n${body};\n`);
console.log(`wrote ${output} (${bytes.length} bytes wasm, ${base64.length} base64 chars)`);
