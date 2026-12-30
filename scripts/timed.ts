export {};

const args = process.argv.slice(2);
const label = args[0];
const command = args.slice(1);

if (!label || command.length === 0) {
  console.error("usage: bun scripts/timed.ts <label> <command> [...args]");
  process.exit(2);
}

const startedAt = performance.now();
const proc = Bun.spawn(command, { stdout: "inherit", stderr: "inherit" });
const exitCode = await proc.exited;
const seconds = (performance.now() - startedAt) / 1000;
const outcome = exitCode === 0 ? "finished" : `failed (exit ${exitCode})`;
console.log(`${label} ${outcome} in ${seconds.toFixed(2)}s`);
process.exit(exitCode);
