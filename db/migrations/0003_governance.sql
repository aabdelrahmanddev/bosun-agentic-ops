-- Governance controls a tenant sets for itself (ADR-0036 egress, ADR-0037 capability profile, ADR-0039 spend scopes).
-- tenant_limits stays the provider's plan limits (read-only for tenant sessions); these are the tenant's own,
-- tighter choices inside those limits, changed by its administrators and recorded in the audit trail.

create table governance_settings (
  tenant_id uuid primary key references tenants(id) on delete cascade,
  -- enforce: run-time destinations (e-mail recipients, chat channels, HTTP hosts) must match an egress rule.
  -- monitor: unlisted destinations are allowed and recorded, to learn what agents actually use before enforcing.
  egress_mode text not null default 'enforce' check (egress_mode in ('enforce', 'monitor')),
  -- Rule of Two check at agent publish: off, warn (publish and record), enforce (refuse to publish).
  capability_policy text not null default 'warn' check (capability_policy in ('off', 'warn', 'enforce')),
  -- Hard stop for the model spend of one run (null: no per-run cap, the monthly budgets still apply).
  max_run_cost_usd numeric(14, 6) check (max_run_cost_usd is null or max_run_cost_usd > 0),
  updated_by uuid references users(id),
  updated_at timestamptz not null default now()
);

-- Tenants that exist before this migration keep sending where they send today, but every unlisted destination is
-- now recorded (monitor). New tenants start in enforce: nothing leaves until an administrator allows it.
insert into governance_settings (tenant_id, egress_mode) select id, 'monitor' from tenants on conflict do nothing;

create table egress_rules (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  channel text not null check (channel in ('email', 'chat', 'http')),
  pattern text not null,
  note text not null default '',
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  unique (tenant_id, channel, pattern)
);
create index egress_rules_tenant_channel on egress_rules (tenant_id, channel);

-- Team budget: a workspace's monthly model spend, inside the tenant's plan budget (null: no workspace cap).
alter table workspaces add column monthly_model_budget_usd numeric(12, 2) check (monthly_model_budget_usd is null or monthly_model_budget_usd >= 0);

create index usage_events_workspace_model on usage_events (tenant_id, workspace_id, at) where kind = 'model';

do $$
declare
  t text;
begin
  foreach t in array array['governance_settings', 'egress_rules']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy tenant_isolation on %I using (tenant_id = app_current_tenant()) with check (tenant_id = app_current_tenant())', t);
    execute format('grant select, insert, update, delete on %I to app_user', t);
  end loop;
end
$$;
