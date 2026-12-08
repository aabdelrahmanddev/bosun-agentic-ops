---
name: postgres
description: PostgreSQL 17 / Aurora PostgreSQL (and PGlite in tests) practices for this platform — schema and column types, indexes, query performance and EXPLAIN, RLS policy performance, transactions and locking, SKIP LOCKED work queues, keyset pagination, connection pooling, partitioning and retention, safe migrations. Use when writing SQL or migrations, adding indexes, diagnosing slow queries, lock waits or pool exhaustion, or designing tables. Pair with tenant-isolation for anything tenant-owned.
---

# PostgreSQL

Access layer: `packages/api/src/db.ts` (`Db.tenant` / `Db.system`, `Q.q` / `Q.one`, parameterised `$1..$n`).
Schema: `db/migrations/*.sql`. Local/test: PGlite (Postgres compiled to WASM); prod: Aurora PostgreSQL Serverless v2.

## Audit script
`python3 ${CLAUDE_SKILL_DIR}/scripts/schema-audit.py` — tenant tables missing RLS enable/force/policy, FK columns
with no index, `timestamp` without tz, `varchar`, unique constraints not scoped by tenant. Run it after every
migration. As of 2026-12-08 it reports 13 FK columns without an index (e.g. `workflow_runs.workflow_id`,
`approvals.run_id`, `documents.run_id`) — with `on delete cascade` FKs, deleting a parent scans the child table.

## Queries
- Always parameterise (`$1`); never interpolate values. Identifiers that must be dynamic go through `format('%I')`
  in SQL or a fixed allow-list in TS.
- Select only needed columns on hot paths; JSONB columns (`output`, `config`) can be large.
- Pagination: keyset (`where (created_at, id) < ($1, $2) order by created_at desc, id desc limit $3`) with an index
  on `(tenant_id, created_at desc, id desc)`; avoid large `offset`.
- N+1: batch with `where id = any($1::uuid[])` or a join.
- Check plans with `explain (analyze, buffers)` on realistic data (seed several tenants; RLS filters change plans).

## Indexes
- Pooled multi-tenancy: lead composite indexes with `tenant_id`, then the filter/sort columns.
- Index every foreign key you join or cascade on (Postgres doesn't do it automatically).
- Partial indexes for queue-like predicates (`where status = 'pending'`), expression indexes for `lower(email)`.
- Unique constraints are global — scope them `(tenant_id, …)` unless global uniqueness is intended.
- `create index concurrently` for large live tables (can't run inside a transaction block — needs its own migration
  step; PGlite tolerates the plain form).

## RLS performance
- Policies call `app_current_tenant()` (STABLE). Keep the predicate a simple `tenant_id = app_current_tenant()` so
  the planner can use the `tenant_id` index; avoid per-row subqueries in policies (e.g. the `users` membership
  `exists` policy) on large tables — wrap function calls as `(select app_current_tenant())` so they are evaluated once
  (initplan) when a policy gets more complex.
- `force row level security` on every tenant table; test with the `app_user` role, not the owner — and run at least
  CI's isolation tests on a **non-superuser** connection (PGlite's superuser hides privilege bugs).
- FK checks bypass RLS: reference tenant-owned parents with composite `(tenant_id, id)` keys.
- Roles: DDL/migration owner ≠ runtime login ≠ system (`BYPASSRLS`) role.

## Transactions, locking, queues
- `db.tenant`/`db.system` each run one transaction; keep them short — no model or HTTP calls inside a transaction.
- Work queue: claim with `for update skip locked` + lease (`lease_until`, `lease_owner`) as `services/engine.ts`
  does; renew leases for long steps; reclaim expired leases; fair claim per tenant (ADR-0018).
- **Known gap (review 2026-12-08):** the engine claims up to 8 items with one 60 s lease, then processes them
  serially and starts each heartbeat only when its turn comes; state writes don't check lease owner. Long steps let
  a second worker take the same run. Any change to claiming must keep per-item leases alive from claim time and
  fence state writes (`where id = $1 and lease_owner = $2` / version CAS).
- Optimistic concurrency with a `version` column for definitions edited concurrently; return 409 on conflict.
- Outbox: write the event in the same transaction as the state change (ADR-0005); consumers dedupe by id.
- Set `statement_timeout`/`lock_timeout` for migrations and long admin queries so they can't block the app.

## Connections
- `pg.Pool` per process (API, worker). Aurora Serverless v2 max connections scale with ACUs — size
  `DB_POOL_SIZE × tasks` below it, or add RDS Proxy. Always release clients (`db.ts` does in `finally`).
- TLS to Aurora with the RDS CA bundle (`DB_SSL=true`, bundle baked into the image).

## Schema & migrations
- Types: `uuid` ids (`gen_random_uuid()`), `timestamptz` (never `timestamp`), `text` over `varchar(n)`, `numeric`
  for money, `jsonb` for flexible payloads with a Zod schema in code; `check` constraints for enums/status.
- Append-only migrations; expand → migrate → contract; adding a `not null` column to a big table: add nullable →
  backfill in batches → add constraint `not valid` → `validate constraint`.
- Large append-only tables (audit, node_runs, usage): plan time partitioning + retention (system design §9).

## Gotchas
- PGlite runs single-connection: concurrency/locking behaviour (SKIP LOCKED races, lock waits) is only realistic
  against real Postgres — run `docker compose up` and the concurrency test there when changing claim logic.
- `pg` returns `bigint`/`numeric` as strings and `timestamptz` as JS `Date`.
- `set local` / `set_config(..., true)` last for the transaction only — exactly what tenant context relies on.
