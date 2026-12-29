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
- Verify with `bun lint`, `bun test`, `bunx tsc --noEmit`, and `bun run build`.
