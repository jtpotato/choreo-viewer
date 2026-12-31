# Repository instructions

- Commit completed changes in focused, coherent Git commits.
- Use a short imperative commit subject that describes the change.
- Do not leave user-requested repository work uncommitted unless the user asks otherwise.
- Keep unrelated changes in separate commits.

## Lint and code style

- Run `bun lint` before reporting; it uses Bun's built-in linter with `bunfig.toml` and the local plugin in `lint/plugin.js`.
- Fix lint errors in code. Do not add `eslint-disable` comments to silence rules.
- Comments are banned except license headers, URL links, `SAFETY:` notes, justified `eslint-disable ... -- reason` directives, and JSDoc on exported API contracts. Let names, types, and tests carry the rest.
- Complexity ceilings are errors: cyclomatic complexity 15, cognitive complexity 22, nesting depth 3, parameters 4, function length 100 lines, statements 30, nested callbacks 3. Extract cohesive helpers instead of suppressing.

## Testing

- Agent-written unit tests are banned by default. Do not add one-off tests that pin example outputs.
- For pure logic, add a seeded property/invariant test in `src/lib/*.test.ts` (fixed PRNG seed, many generated cases, invariants or brute-force references) instead. Keep tests deterministic and fast.
- For UI, playback, or end-to-end behavior, add a deterministic scenario under `sim/scenarios/` and run it with `bun run sim`.
- Every fixed bug gets a replay scenario (or, for pure logic, a seeded property/regression case) that fails before the fix.

## Verify

- Run `bun lint`, `bun test`, `bunx tsc --noEmit`, `bun run build`, and `bun run sim`.
- `bun test` needs only Bun. `bun run build:wasm --check` needs Rust with the `wasm32-unknown-unknown` target and is run when `scripts/envelope-kernel.rs` changes; regenerate with `bun run build:wasm`.
