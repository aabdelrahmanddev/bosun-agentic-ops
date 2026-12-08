-- 0004: platform system role, webhook replay protection, missing foreign-key indexes.
--
-- 1. app_system — the role db.system() switches to (SET LOCAL ROLE app_system).
--    With FORCE ROW LEVEL SECURITY even the table owner is subject to RLS; only superusers and BYPASSRLS roles skip
--    it. Local tests connect as a superuser, but the Aurora master user is not one, so system call sites (queue
--    claiming, webhook resolution, login, provisioning) would see no rows there. Instead of relying on superuser or
--    BYPASSRLS (which Aurora may not let the master grant), app_system gets an explicit permissive policy on every
--    RLS table. Every new RLS table needs the same policy (see .claude/rules/migrations.md).

do $$
begin
  if not exists (select from pg_roles where rolname = 'app_system') then
    create role app_system nologin;
  end if;
  if not pg_has_role(current_user, 'app_system', 'MEMBER') then
    execute format('grant app_system to %I', current_user);
  end if;
end
$$;

grant usage on schema public to app_system;
grant execute on function app_current_tenant() to app_system;
grant select, insert, update, delete on all tables in schema public to app_system;
grant usage, select on all sequences in schema public to app_system;
alter default privileges in schema public grant select, insert, update, delete on tables to app_system;
alter default privileges in schema public grant usage, select on sequences to app_system;

-- 2. Webhook replay protection: a signature (timestamp + body) is accepted once per tenant. Rows older than the
--    5-minute signature window are pruned on ingest.
create table webhook_deliveries (
  tenant_id uuid not null references tenants(id) on delete cascade,
  endpoint_kind text not null check (endpoint_kind in ('webhook', 'email')),
  signature_hash text not null,
  received_at timestamptz not null,
  primary key (tenant_id, signature_hash)
);
create index webhook_deliveries_received_idx on webhook_deliveries (tenant_id, received_at);
alter table webhook_deliveries enable row level security;
alter table webhook_deliveries force row level security;
create policy tenant_isolation on webhook_deliveries
  using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant());
grant select, insert, delete on webhook_deliveries to app_user;
grant select, insert, update, delete on webhook_deliveries to app_system;

do $$
declare
  t text;
begin
  for t in select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity
  loop
    execute format('create policy platform_system on %I to app_system using (true) with check (true)', t);
  end loop;
end
$$;

-- System paths never rewrite history either.
revoke update, delete on audit_events from app_system;
revoke update, delete on usage_events from app_system;

-- 3. Indexes on foreign-key columns (found by .claude/skills/postgres/scripts/schema-audit.py). Without them,
--    `on delete cascade` from a parent scans the child table, and lookups by parent (runs of a workflow,
--    approvals of a run) are sequential scans.
create index if not exists invitations_workspace_idx on invitations (workspace_id);
create index if not exists connections_workspace_idx on connections (workspace_id);
create index if not exists workflow_runs_workspace_idx on workflow_runs (workspace_id);
create index if not exists workflow_runs_workflow_idx on workflow_runs (workflow_id);
create index if not exists workflow_runs_version_idx on workflow_runs (workflow_version_id);
create index if not exists agent_runs_version_idx on agent_runs (agent_version_id);
create index if not exists agent_runs_workflow_run_idx on agent_runs (workflow_run_id);
create index if not exists approvals_run_idx on approvals (run_id);
create index if not exists approvals_agent_run_idx on approvals (agent_run_id);
create index if not exists tool_invocations_connection_idx on tool_invocations (connection_id);
create index if not exists documents_workspace_idx on documents (workspace_id);
create index if not exists documents_run_idx on documents (run_id);
create index if not exists knowledge_docs_workspace_idx on knowledge_docs (workspace_id);

-- 4. Tool ledger reservations: an entry is inserted as 'pending' before a side effect executes, so two concurrent
--    invocations with the same idempotency key (e.g. an approval executed by the API and by the engine's resume
--    path) cannot both run it. Completed by updating pending → succeeded/failed; released if nothing executed.
alter table tool_invocations drop constraint if exists tool_invocations_status_check;
alter table tool_invocations add constraint tool_invocations_status_check check (status in ('pending', 'succeeded', 'failed'));

-- 5. Sub-agent versions are pinned at publish: a parent's Rule of Two check judged the sub-agents' versions at that
--    moment, so a later republish of a sub-agent must not silently change what the parent can do.
alter table agent_versions add column if not exists sub_agent_versions jsonb not null default '{}'::jsonb;
