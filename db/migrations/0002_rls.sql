-- Row-level security: the database enforces tenant isolation even if application code forgets a WHERE clause.
--
-- The application runs tenant work as role app_user inside a transaction that sets app.tenant_id
-- (SET LOCAL ROLE app_user; SELECT set_config('app.tenant_id', $1, true)). With no tenant set, policies
-- match nothing: the default is "see nothing", not "see everything".
-- A small number of platform components (tenant provisioning, queue claiming, webhook resolution, migrations)
-- use the owner/system role, which bypasses RLS. Those call sites are enumerated in docs/03-system-design.md.

do $$
begin
  if not exists (select from pg_roles where rolname = 'app_user') then
    create role app_user nologin;
  end if;
  -- The connecting (owner) role must be able to SET ROLE app_user. On Aurora/RDS the master user is not a
  -- superuser, so membership has to be granted explicitly.
  if not pg_has_role(current_user, 'app_user', 'MEMBER') then
    execute format('grant app_user to %I', current_user);
  end if;
end
$$;

create or replace function app_current_tenant() returns uuid
language sql stable as $$
  select nullif(current_setting('app.tenant_id', true), '')::uuid
$$;

grant usage on schema public to app_user;
grant execute on function app_current_tenant() to app_user;

-- Tenants: a tenant session can read its own tenant row only.
alter table tenants enable row level security;
alter table tenants force row level security;
create policy tenant_self on tenants using (id = app_current_tenant());
grant select on tenants to app_user;

-- Users: visible only when they are a member of the current tenant.
alter table users enable row level security;
alter table users force row level security;
create policy users_in_tenant on users using (
  exists (select 1 from memberships m where m.user_id = users.id and m.tenant_id = app_current_tenant())
);
grant select on users to app_user;

-- Connector registry: global, read-only for tenants.
grant select on connectors to app_user;

do $$
declare
  t text;
begin
  foreach t in array array[
    'tenant_limits', 'memberships', 'workspaces', 'workspace_members', 'invitations',
    'agents', 'agent_versions', 'workflows', 'workflow_versions', 'webhook_endpoints',
    'secrets', 'connections', 'policy_rules', 'workflow_runs', 'node_runs', 'agent_runs',
    'approvals', 'tool_invocations', 'documents', 'knowledge_docs', 'audit_events', 'usage_events', 'work_items'
  ]
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy tenant_isolation on %I using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant())', t);
    execute format('grant select, insert, update, delete on %I to app_user', t);
  end loop;
end
$$;

-- Audit and usage are append-only for the application role (tamper resistance; export to S3 Object Lock in production).
revoke update, delete on audit_events from app_user;
revoke update, delete on usage_events from app_user;
-- Tenant sessions cannot change their own plan limits.
revoke insert, update, delete on tenant_limits from app_user;

grant usage, select on all sequences in schema public to app_user;
