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
- `db.system(fn)` runs as the owner role → **bypasses RLS**. Allowed only for: provisioning, queue claiming /
  leases (`services/engine.ts`), webhook endpoint resolution, login + invitation lookups (`services/tenants.ts`).
- Tenant id comes from the verified JWT; the principal is reloaded from the DB per request.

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
- Caches, S3 keys, secret paths, log lines and metrics need the tenant in the key too.

## Test recipe (`packages/api/test/isolation.test.ts`)
For every new endpoint or query path add a case: create the resource as `hanse`, then as `northwind` try to
list/get/update/delete it by id → expect 404 (not 403: don't confirm existence) and no row change. For new tables,
also assert directly: `p.db.tenant(northwindId, q => q.q('select * from things'))` returns none of hanse's rows.
