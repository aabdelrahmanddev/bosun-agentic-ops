---
name: verify
description: Verify a change in this repo before calling it done — picks and runs the right checks (typecheck, targeted and full Vitest suites, web build, cdk synth, demo smoke test) for the files that changed and reports results with evidence. Use after any code/infra/migration edit, before a commit or PR, or when the user asks "does it work", "run the tests", "check everything".
allowed-tools: Bash(npm run *) Bash(npx vitest *) Bash(npx tsc *) Bash(git status *) Bash(git diff *) Bash(bash *) Bash(python3 *)
---

# Verify

1. See what changed and which checks it needs:
   `bash ${CLAUDE_SKILL_DIR}/scripts/affected.sh`
   (uses git when available; otherwise pass paths: `bash ${CLAUDE_SKILL_DIR}/scripts/affected.sh <files...>`).
2. Run the suggested commands, **targeted tests first** (fast feedback), then the full set it prints.
3. If something fails: read the failure, fix the cause (not the test), re-run that check, then re-run the full set.
   Never weaken an assertion, skip a test, or widen an RLS policy to make a test pass — if a test looks wrong, say so.
4. For UI or end-to-end behaviour changes, also exercise it: `npm run demo` (or the `platform` launch config) and
   walk the affected screen in the browser preview; check the console for errors.
5. Report: each command, pass/fail, test counts, and anything not verified (e.g. "not deployed to AWS",
   "Bedrock path only covered by the fake client").

## Mapping (what affected.sh encodes)
| Changed | Run |
|---|---|
| `packages/core/**` | `npx tsc -p packages/core/tsconfig.json`, `npx vitest run packages/core`, then api tests (api depends on core) |
| `packages/api/**`, `db/migrations/**` | api typecheck, `npx vitest run packages/api` (migrations → also `migrate.test.ts`, `isolation.test.ts`) |
| `packages/web/**` | web typecheck, `npm run build -w @platform/web` |
| `packages/infra/**` | infra typecheck, `npx vitest run packages/infra`, `npm run synth` |
| `.claude/**`, `CLAUDE.md` | `bash ${CLAUDE_SKILL_DIR}/scripts/lint-claude-config.sh` (frontmatter, JSON, hook exec bits, lengths) |
| `db/migrations/**` (also) | `python3 .claude/skills/postgres/scripts/schema-audit.py` |
| `packages/api/src/http/**` (also) | `bash .claude/skills/fastify-api/scripts/api-doc-coverage.sh` |
| docs only | check links/anchors you touched; diagrams → `python3 docs/diagrams/build.py` |

## Gotchas
- Tests use PGlite in-process; `pool: 'forks'` and 30 s timeouts are deliberate (WASM start-up). A slow first test
  is normal; a hang usually means a missing `ctx.drain()` or a lease/clock issue — tests control time via `TestClock`.
- `npm test` count is quoted in README and `docs/04-proof-of-concept.md`; if you add/remove tests, update both.
- `npm run synth` runs `cdk synth` with `npx tsx bin/app.ts`; it needs no AWS credentials. Docker image assets are
  not built during synth in tests.
