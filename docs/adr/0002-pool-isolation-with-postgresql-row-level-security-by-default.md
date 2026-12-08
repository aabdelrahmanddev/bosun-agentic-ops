# ADR-0002: Pool isolation with PostgreSQL row-level security by default; silo tier for regulated tenants

- **Status:** Accepted (2026-12-07)
- **Horizon:** MVP: pool + RLS, silo modelled. Long-term: bridge tier (dedicated Aurora cluster per large tenant in a shared cell) and automated silo provisioning.

## Context
Freight forwarders compete with each other; a cross-tenant leak is existential. Per-tenant databases for every tenant
make onboarding, migrations and cost scale linearly with tenants.

## Decision
Every tenant table has `tenant_id` and an RLS policy `tenant_id = app_current_tenant()`. Tenant work runs inside a
transaction that executes `SET LOCAL ROLE app_user` and `set_config('app.tenant_id', …, true)`; with no tenant set,
policies match nothing. A short, reviewed list of system-role call sites bypasses RLS (provisioning, queue claim,
webhook resolution, login lookups). `audit_events`/`usage_events` are append-only for `app_user`; `tenant_limits` is
read-only. Plans map to isolation tiers: standard/enterprise → pool, regulated → silo (dedicated stack and account).

## Alternatives considered
Schema-per-tenant (catalog bloat, migrations × N); database-per-tenant for all (cost, operations); application-only
filtering (one missed WHERE clause leaks data).

## Consequences
+ Defence in depth: a bug in a query cannot read another tenant's rows (tested on all tenant tables).
+ Cheap onboarding (rows, not infrastructure).
− RLS adds planner overhead and requires discipline with the system role; connection pool must not leak session state
  (we only use transaction-local settings).
− Noisy neighbours share the database: mitigated by quotas and cells (ADR-0018).

## Requirements
- thousands of small tenants at low marginal cost
- isolation that is enforced by the database, not only by application code, and is testable
- dedicated infrastructure for regulated customers from the same code

## Risks
- a new tenant table shipped without a policy (mitigated: test enumerates tables; policies created in one loop)
- a system-role call site leaking across tenants (mitigated: reviewed list in 03 §16)
- noisy neighbours at the database level

## Reconsider when
- a cell's Aurora cluster nears its sizing limit
- contracts requiring a dedicated database become common (introduce the bridge tier)
- RLS overhead measurable on hot queries
