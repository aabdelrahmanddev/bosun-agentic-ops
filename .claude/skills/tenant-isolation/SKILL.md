---
name: tenant-isolation
description: Rules, gotchas and test recipe for multi-tenant data isolation in this platform (Postgres row-level security, db.tenant vs db.system, tenant context propagation through API, worker, webhooks and queues). Use when adding or changing a table, migration, query, repository/service method, background job, webhook, cross-tenant feature, or when reviewing anything that touches tenant data.
---

# Tenant isolation

Two independent layers must both hold (SaaS Lens SEC 2): application authorization **and** RLS in Postgres.
Background: ADR-0002 (pool + RLS), ADR-0003 (tenant context), ADR-0018 (fairness), `db/migrations/0002_rls.sql`,
`docs/03-system-design.md` (tenant context propagation table and the list of `system()` call sites).

## How it works here
- `db.tenant(tenantId, fn)` opens a transaction, `SET LOCAL ROLE app_user`, `set_config('app.tenant_id', id, true)`.
  Policies compare to `app_current_tenant()`; with no tenant set they match **nothing** (deny by default).
- `db.system(fn)` runs as the connecting role with no `SET ROLE`. With `force row level security`, even the table
  owner is subject to RLS — `system()` only sees all rows because the test DB connects as a **superuser** (PGlite
  `postgres`). On Aurora the master user is (prior knowledge, unverified) neither superuser nor `BYPASSRLS`, so
  system queries may see nothing there. Target: a dedicated `app_system` role with `BYPASSRLS` via `SET LOCAL ROLE`.
  `system()` is allowed only for: provisioning, queue claiming /
  leases (`services/engine.ts`), webhook endpoint resolution, login + invitation lookups (`services/tenants.ts`).
- Tenant is selected by the `x-tenant-id` header (OIDC mode) or the token's `tid` claim (dev tokens), and is
  **authorized** by reloading the principal's membership from the DB on every request (`services/auth.ts`). Never
  trust a tenant id from a body/query param or skip the membership reload.

## Adding a tenant-owned table (new migration `db/migrations/NNNN_*.sql`)
```sql
create table things (id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id), ...);
create index on things (tenant_id, ...);              -- lead with tenant_id for pooled access paths
alter table things enable row level security;
alter table things force row level security;          -- owner would otherwise bypass
create policy things_tenant on things
  using (tenant_id = app_current_tenant())
  with check (tenant_id = app_current_tenant());      -- blocks writing rows into another tenant
grant select, insert, update, delete on things to app_user;
```
Append-only tables (audit, ledger): grant `select, insert` only.

## Gotchas
- **Foreign keys ignore RLS.** A single-column FK (`agents.workspace_id → workspaces(id)`) lets tenant B point a row
  at tenant A's workspace if the route accepts the id from the client (confirmed 2026-12-08 for workspace role
  bindings, knowledge docs and connections). Check every client-supplied id under `db.tenant` before insert, and
  prefer composite FKs `(tenant_id, x_id) references parent(tenant_id, id)` (needs `unique (tenant_id, id)` on parent).
  An FK violation's error text also leaks whether a foreign id exists.
- RLS here guards against a missing `WHERE`, not SQL injection: `app_user` can `RESET ROLE` / `set_config`.
  Keep every query parameterized.
- Don't return global identity sequences to tenants (`audit_events.id` reveals platform-wide volume).
- Raw Postgres error messages must not reach clients (constraint names, input syntax).
- **Known gap (review 2026-12-08):** API/worker/ops tasks connect as the Aurora master (table owner) and
  `PgPoolDb` sets only `tenantRole`; `systemRole` is unused. Inside a tenant transaction a `RESET ROLE` would drop
  RLS. Target: a non-owner runtime login that is only a member of `app_user`, and a separate system login. Don't add
  code that relies on the connection being the owner.
- Forgetting `force row level security` → the table owner (used by `system()`) and any owner-run query sees all rows.
- Be explicit with `with check` (as `0002_rls.sql` does in its table loop). A `for all` policy reuses `using` as the
  check, but per-command policies (`for insert`/`for update`) without `with check` let a write set another tenant's id.
- Migration `0002_rls.sql` applies RLS to a list of tables in a `foreach` loop — a new table can go into a new
  migration with its own statements (preferred, append-only) rather than editing that list.
- Child tables need their own `tenant_id` + policy; don't rely on a join to a protected parent.
- `set_config(..., true)` is transaction-local — any query outside `db.tenant`'s transaction has no tenant.
- Unique constraints/indexes are global: a `unique(name)` leaks existence across tenants → use `unique(tenant_id, name)`.
- Sequences, `count(*)` on system paths, error messages and timing can leak cross-tenant information.
- Work items carry `tenant_id`; the worker claims via `system()` and must then switch to `db.tenant(item.tenant_id)`
  for all processing. Never process tenant data inside the claim transaction.
- Webhooks resolve tenant from the endpoint token (system), then verify HMAC + timestamp, then switch to tenant scope.
  Suspended tenants must be rejected at resolution (join on `tenants.status = 'active'`).
- Workspaces are a *within-tenant* boundary that is not enforced yet (viewer role reads all workspaces; connection
  `workspace_id` is ignored by tool resolution) — don't document or build features that assume it is.
- Caches, S3 keys, secret paths, log lines and metrics need the tenant in the key too.

## Static check
`python3 .claude/skills/postgres/scripts/schema-audit.py` flags tenant tables (those with a `tenant_id` column)
missing RLS enable/force/policy, including tables covered by the `foreach` loop in `0002_rls.sql`.

## Test recipe (`packages/api/test/isolation.test.ts`)
For every new endpoint or query path add a case: create the resource as `hanse`, then as `northwind` try to
list/get/update/delete it by id → expect 404 (not 403: don't confirm existence) and no row change. For routes that take
ids of *other* resources in the body (workspace, user, connection), add a case passing the other tenant's id → 404
and no row created. For new tables, also assert directly: `p.db.tenant(northwindId, q => q.q('select * from things'))` returns none of hanse's rows.
