# Claude Code setup for this repo

| Layer | Where | Loaded |
|---|---|---|
| Personal working style | `~/.claude/CLAUDE.md` | every session, every project |
| Project brief, commands, invariants | `CLAUDE.md` | every session here |
| Path rules (migrations, core, web) | `.claude/rules/*.md` | only when Claude touches matching files |
| General skills: `system-design`, `well-architected-review`, `adr` | `~/.claude/skills/` | on demand, any project |
| Project skills: `verify`, `tenant-isolation`, `tool-gateway`, `workflow-node`, `cdk-infra`, `aws-diagrams` | `.claude/skills/` | on demand |
| Stack skills: `node-typescript`, `fastify-api`, `postgres`, `react-web`, `vitest-testing`, `docker-containers`, `bedrock-models` | `.claude/skills/` | on demand |
| Audit scripts: `verify/scripts/lint-claude-config.sh`, `postgres/scripts/schema-audit.py`, `fastify-api/scripts/api-doc-coverage.sh` | inside the skills | run by `verify` when relevant files change |
| Subagents: `architecture-reviewer`, `security-reviewer` (read-only, Opus, high effort, own memory) | `.claude/agents/` | when delegated |
| Hooks: block edits to applied migrations / lockfile / `.env` / generated files; typecheck the package after each TS edit | `.claude/settings.json`, `.claude/hooks/` | always (deterministic) |
| Permissions: checks auto-allowed; deploy/`aws`/`git push` ask; real `.env` unreadable | `.claude/settings.json` | always |
| Auto memory | `~/.claude/projects/-Users-ibra-projects-agents-c/memory/` | index at session start |

## Everyday use
- Skills trigger from plain requests ("add a node type that…", "review the infra for production readiness"), or
  call them directly: `/verify`, `/system-design <problem>`, `/well-architected-review packages/infra`, `/adr`.
- "Use the security-reviewer agent on my changes" / "have the architecture-reviewer check ADR-0041".
- Effort: Opus 5.5 defaults to `medium`, which is tuned for normal coding. The architecture skills and reviewers run at
  `high` on their own; use `/effort xhigh` for a hard bug or a big design, `/effort low` for quick edits.
- Big changes: plan mode (Shift+Tab) → approve → implement → `/verify` → `/code-review`.
- `/clear` between unrelated tasks; `/memory` to see or edit what Claude remembers; tell Claude "remember that…" for
  durable facts.
- Git is initialised, so `/rewind` checkpoints, `/code-review` and worktrees work.

## Maintaining it
- When Claude makes the same mistake twice, add a line to the relevant skill's **Gotchas** (or a rule), not to
  CLAUDE.md. Keep CLAUDE.md under ~200 lines.
- Rules that must never bend go in a hook or a `permissions.deny` entry; CLAUDE.md is advice.
- Personal, uncommitted overrides: `CLAUDE.local.md` and `.claude/settings.local.json` (both gitignored).
