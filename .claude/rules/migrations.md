---
paths:
  - "db/migrations/**"
---
# Migrations
- Append-only: create `db/migrations/NNNN_<name>.sql` with the next number; never edit an applied migration
  (a PreToolUse hook blocks edits to existing files here).
- Tenant tables: `tenant_id uuid not null`, RLS enable + force, policy with `using` and `with check` on
  `app_current_tenant()`, grants to `app_user`, a `platform_system` policy + grants for `app_system` (as in 0004),
  indexes leading with `tenant_id`. See the `tenant-isolation` skill.
- Must run on both PGlite (tests) and Aurora PostgreSQL; avoid extensions PGlite lacks.
- Expand → migrate → contract for anything a running API/worker reads; old and new code run side by side during an
  ECS rolling deploy.
- Run `npx vitest run packages/api/test/migrate.test.ts packages/api/test/isolation.test.ts` after.
