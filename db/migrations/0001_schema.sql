-- Platform schema (Aurora PostgreSQL 16+/17; also runs on PGlite for local dev and tests).
-- Every tenant-owned table carries tenant_id and is protected by row-level security (0002_rls.sql).
-- Composite indexes lead with tenant_id so every hot query is tenant-local.

create table if not exists schema_migrations (
  name text primary key,
  applied_at timestamptz not null default now()
);

-- ------------------------------------------------------------------ tenancy and identity
create table tenants (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{1,40}$'),
  name text not null,
  plan text not null default 'standard' check (plan in ('standard', 'enterprise', 'regulated')),
  isolation_tier text not null default 'pool' check (isolation_tier in ('pool', 'bridge', 'silo')),
  status text not null default 'active' check (status in ('provisioning', 'active', 'suspended', 'deleting')),
  data_region text not null default 'eu-central-1',
  cell text not null default 'cell-eu-1',
  created_at timestamptz not null default now()
);

create table tenant_limits (
  tenant_id uuid primary key references tenants(id) on delete cascade,
  max_concurrent_runs int not null,
  max_runs_per_minute int not null,
  monthly_model_budget_usd numeric(12, 4) not null,
  max_agent_iterations int not null,
  max_workflow_nodes int not null,
  disabled_node_types text[] not null default '{}',
  allowed_models text[]
);

-- Users are global identities (one person may belong to several tenants, e.g. a consultant).
create table users (
  id uuid primary key default gen_random_uuid(),
  email text not null unique check (email = lower(email)),
  display_name text not null,
  created_at timestamptz not null default now()
);

create table memberships (
  tenant_id uuid not null references tenants(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  role text not null,
  status text not null default 'active' check (status in ('active', 'suspended')),
  attributes jsonb not null default '{}',
  created_at timestamptz not null default now(),
  primary key (tenant_id, user_id)
);
create index memberships_user_idx on memberships (user_id);

create table workspaces (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  name text not null,
  slug text not null,
  created_at timestamptz not null default now(),
  unique (tenant_id, slug)
);

create table workspace_members (
  tenant_id uuid not null references tenants(id) on delete cascade,
  workspace_id uuid not null references workspaces(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  role text not null,
  primary key (workspace_id, user_id, role)
);
create index workspace_members_tenant_user_idx on workspace_members (tenant_id, user_id);

create table invitations (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  email text not null,
  role text not null,
  workspace_id uuid references workspaces(id) on delete cascade,
  token_hash text not null unique,
  invited_by uuid references users(id),
  expires_at timestamptz not null,
  accepted_at timestamptz,
  created_at timestamptz not null default now()
);

-- ------------------------------------------------------------------ agents
create table agents (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  workspace_id uuid not null references workspaces(id),
  name text not null,
  description text not null default '',
  status text not null default 'draft' check (status in ('draft', 'published', 'deprecated')),
  owner_id uuid references users(id),
  draft_spec jsonb not null,
  published_version int,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index agents_tenant_idx on agents (tenant_id, workspace_id);

create table agent_versions (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  agent_id uuid not null references agents(id) on delete cascade,
  version int not null,
  spec jsonb not null,
  spec_hash text not null,
  changelog text not null default '',
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  unique (agent_id, version)
);

-- ------------------------------------------------------------------ workflows
create table workflows (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  workspace_id uuid not null references workspaces(id),
  name text not null,
  description text not null default '',
  status text not null default 'draft' check (status in ('draft', 'published', 'deprecated')),
  owner_id uuid references users(id),
  draft_definition jsonb not null,
  published_version int,
  callable_by_agents boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index workflows_tenant_idx on workflows (tenant_id, workspace_id);

create table workflow_versions (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  workflow_id uuid not null references workflows(id) on delete cascade,
  version int not null,
  definition jsonb not null,
  plan jsonb not null,
  definition_hash text not null,
  changelog text not null default '',
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  unique (workflow_id, version)
);

create table webhook_endpoints (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  workflow_id uuid not null references workflows(id) on delete cascade,
  kind text not null check (kind in ('webhook', 'email')),
  token text not null unique,
  secret_ref text not null,
  created_at timestamptz not null default now(),
  unique (workflow_id, kind)
);

-- ------------------------------------------------------------------ integrations
-- Connector registry is platform-owned and global (definitions only, no tenant data).
create table connectors (
  id text primary key,
  name text not null,
  version text not null,
  category text not null,
  spec jsonb not null,
  updated_at timestamptz not null default now()
);

create table secrets (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  purpose text not null,
  ciphertext text not null,
  created_at timestamptz not null default now()
);

create table connections (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  connector_id text not null references connectors(id),
  name text not null check (name ~ '^[a-z0-9_-]{2,40}$'),
  workspace_id uuid references workspaces(id),
  secret_ref text,
  config jsonb not null default '{}',
  status text not null default 'active' check (status in ('active', 'disabled')),
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  unique (tenant_id, name)
);

-- ------------------------------------------------------------------ policy
create table policy_rules (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  name text not null,
  description text not null default '',
  effect text not null check (effect in ('allow', 'require_approval', 'deny')),
  cedar text not null,
  template jsonb,
  enabled boolean not null default true,
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index policy_rules_tenant_idx on policy_rules (tenant_id) where enabled;

-- ------------------------------------------------------------------ execution
create table workflow_runs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  workspace_id uuid not null references workspaces(id),
  workflow_id uuid not null references workflows(id),
  workflow_version_id uuid references workflow_versions(id),
  version int not null,
  plan jsonb not null,
  status text not null check (status in ('queued', 'running', 'waiting', 'succeeded', 'failed', 'cancelled')),
  trigger_type text not null,
  trigger_payload jsonb not null default '{}',
  node_states jsonb not null default '{}',
  output jsonb,
  error jsonb,
  is_test boolean not null default false,
  started_by uuid references users(id),
  parent_run_id uuid references workflow_runs(id),
  parent_node_id text,
  depth int not null default 0,
  call_chain text[] not null default '{}',
  correlation_id text not null,
  cost_usd numeric(14, 6) not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz
);
create index workflow_runs_tenant_created_idx on workflow_runs (tenant_id, created_at desc);
create index workflow_runs_tenant_status_idx on workflow_runs (tenant_id, status);
create index workflow_runs_parent_idx on workflow_runs (parent_run_id);

-- One row per node attempt: full history for debugging and replay.
create table node_runs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  run_id uuid not null references workflow_runs(id) on delete cascade,
  node_id text not null,
  node_type text not null,
  attempt int not null,
  status text not null,
  port text,
  input jsonb,
  output jsonb,
  error jsonb,
  started_at timestamptz not null default now(),
  completed_at timestamptz,
  unique (run_id, node_id, attempt)
);
create index node_runs_run_idx on node_runs (tenant_id, run_id);

create table agent_runs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  agent_id uuid not null references agents(id),
  agent_version_id uuid references agent_versions(id),
  version int not null,
  workflow_run_id uuid references workflow_runs(id),
  node_id text,
  status text not null,
  input jsonb,
  output jsonb,
  steps jsonb not null default '[]',
  usage jsonb not null default '{}',
  error jsonb,
  pending_approvals uuid[] not null default '{}',
  started_by uuid references users(id),
  created_at timestamptz not null default now(),
  completed_at timestamptz
);
create index agent_runs_tenant_idx on agent_runs (tenant_id, agent_id, created_at desc);

create table approvals (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  kind text not null check (kind in ('workflow_step', 'policy_gate')),
  status text not null check (status in ('pending', 'approved', 'rejected', 'expired', 'executed', 'failed')),
  title text not null,
  summary text not null default '',
  run_id uuid references workflow_runs(id),
  node_id text,
  agent_run_id uuid references agent_runs(id),
  required_role text,
  requested_by_type text not null,
  requested_by_id text not null,
  requested_by_user uuid references users(id),
  action jsonb,
  action_hash text,
  context jsonb not null default '{}',
  decision jsonb,
  decided_by uuid references users(id),
  decision_reason text,
  decided_at timestamptz,
  expires_at timestamptz,
  execution_result jsonb,
  created_at timestamptz not null default now()
);
create index approvals_tenant_status_idx on approvals (tenant_id, status, created_at desc);
create index approvals_action_idx on approvals (tenant_id, action_hash);

-- Idempotency ledger for every external side effect (exactly-once effects on retries and crash recovery).
create table tool_invocations (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  idempotency_key text not null,
  tool_ref text not null,
  connection_id uuid references connections(id),
  principal jsonb not null,
  input_hash text not null,
  status text not null check (status in ('succeeded', 'failed')),
  decision jsonb,
  output jsonb,
  error jsonb,
  duration_ms int not null default 0,
  created_at timestamptz not null default now(),
  unique (tenant_id, idempotency_key)
);

create table documents (
  id uuid primary key,
  tenant_id uuid not null references tenants(id) on delete cascade,
  workspace_id uuid references workspaces(id),
  run_id uuid references workflow_runs(id),
  filename text not null,
  content_type text not null,
  storage_key text not null,
  sha256 text not null,
  size_bytes int not null,
  created_at timestamptz not null default now()
);
create index documents_tenant_idx on documents (tenant_id, created_at desc);

-- Business context owned by the platform for the POC (AWS Context / Bedrock Knowledge Bases adapters in production).
create table knowledge_docs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  workspace_id uuid references workspaces(id),
  title text not null,
  body text not null,
  tags text[] not null default '{}',
  source text not null default 'manual',
  tsv tsvector generated always as (to_tsvector('english', title || ' ' || body)) stored,
  created_at timestamptz not null default now()
);
create index knowledge_docs_tsv_idx on knowledge_docs using gin (tsv);

-- ------------------------------------------------------------------ governance
create table audit_events (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references tenants(id) on delete cascade,
  at timestamptz not null default now(),
  actor_type text not null,
  actor_id text not null,
  action text not null,
  resource_type text,
  resource_id text,
  outcome text not null,
  details jsonb not null default '{}',
  correlation_id text
);
create index audit_events_tenant_at_idx on audit_events (tenant_id, at desc);

-- Production: partition by month (pg_partman) and roll up into S3 Tables / Athena for billing.
create table usage_events (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references tenants(id) on delete cascade,
  at timestamptz not null default now(),
  kind text not null check (kind in ('model', 'tool', 'run', 'agent_run', 'storage')),
  quantity numeric(18, 4) not null default 1,
  unit text not null,
  cost_usd numeric(14, 6) not null default 0,
  model text,
  workspace_id uuid,
  user_id uuid,
  agent_id uuid,
  workflow_id uuid,
  run_id uuid,
  details jsonb not null default '{}'
);
create index usage_events_tenant_at_idx on usage_events (tenant_id, at desc);

-- ------------------------------------------------------------------ dispatch queue
-- Carries IDs only (like an SQS message): business state stays in workflow_runs.
-- Enqueued in the same transaction as the state change (transactional outbox semantics).
create table work_items (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  run_id uuid not null references workflow_runs(id) on delete cascade,
  kind text not null default 'advance',
  available_at timestamptz not null,
  lease_owner text,
  lease_until timestamptz,
  attempts int not null default 0,
  created_at timestamptz not null default now()
);
create index work_items_available_idx on work_items (available_at) where lease_until is null;
create index work_items_run_idx on work_items (run_id);
create index work_items_tenant_idx on work_items (tenant_id);
