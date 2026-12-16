-- The control-plane registry (SYSTEM_DESIGN.md section 8): ids, hashes and status only. Business payloads stay in
-- the tenant's slice of the pool account and are referenced by object key or hash.
--
-- Tenancy: every tenant-owned table has `tenant_id`, ENABLE and FORCE ROW LEVEL SECURITY, and a policy with USING
-- and WITH CHECK on the transaction-local setting `app.tenant_id`. The service never queries as the owner of these
-- tables: a tenant transaction runs as `bosun_app` (no BYPASSRLS), a cross-tenant lookup as `bosun_system`, which
-- holds SELECT on a handful of tables only. A missing setting reads as NULL, which matches no row.

-- Roles. Created here so that a fresh database and a test database get the same ones. The migrating user is
-- made a member so that it can `SET ROLE` to them; it keeps owning the tables.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bosun_app') THEN
    CREATE ROLE bosun_app NOLOGIN NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bosun_system') THEN
    CREATE ROLE bosun_system NOLOGIN NOBYPASSRLS;
  END IF;
  EXECUTE format('GRANT bosun_app TO %I', current_user);
  EXECUTE format('GRANT bosun_system TO %I', current_user);
END
$$;

GRANT USAGE ON SCHEMA public TO bosun_app, bosun_system;

-- --- Tenants and people ---------------------------------------------------------------------------------------

CREATE TABLE tenants (
  tenant_id text PRIMARY KEY,
  name text NOT NULL,
  status text NOT NULL CHECK (status IN ('provisioning', 'active', 'suspended')),
  pack_name text NOT NULL,
  pack_version integer NOT NULL CHECK (pack_version >= 1),
  -- Name the tenant's ontology versions are registered under: hf-ontology@12.
  ontology_name text NOT NULL,
  -- Admission limits (section 6.1). Money and cost in integer units: micro-USD.
  monthly_budget_micro_usd bigint NOT NULL CHECK (monthly_budget_micro_usd >= 0),
  max_concurrent_runs integer NOT NULL CHECK (max_concurrent_runs >= 1),
  runs_per_minute integer NOT NULL CHECK (runs_per_minute >= 1),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- A person as the identity provider knows them. Holds no tenant data, so it is the one table without RLS besides
-- the migration ledger; names and addresses live on the membership.
CREATE TABLE users (
  user_id text PRIMARY KEY,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  user_id text NOT NULL REFERENCES users (user_id),
  email text NOT NULL,
  display_name text NOT NULL,
  roles text[] NOT NULL,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  persona text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id)
);
CREATE INDEX memberships_user ON memberships (user_id);

CREATE TABLE tenant_environments (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  environment text NOT NULL CHECK (environment IN ('test', 'prod')),
  enforcement_mode text NOT NULL CHECK (enforcement_mode IN ('ENFORCE', 'LOG_ONLY')),
  enforcement_updated_at timestamptz,
  enforcement_updated_by text,
  PRIMARY KEY (tenant_id, environment)
);

CREATE TABLE personas (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  persona text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('user', 'workflow-service')),
  description text NOT NULL,
  tables text[] NOT NULL,
  document_sensitivities text[] NOT NULL,
  column_sensitivities text[] NOT NULL,
  PRIMARY KEY (tenant_id, persona)
);

-- --- Connections and context sources -------------------------------------------------------------------------

CREATE TABLE connections (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  connection_id text PRIMARY KEY,
  environment text NOT NULL CHECK (environment IN ('test', 'prod')),
  connector text NOT NULL,
  type text NOT NULL CHECK (type IN ('tool_target', 'document_source', 'structured_source')),
  display_name text NOT NULL,
  target text,
  auth text NOT NULL CHECK (auth IN ('oauth_consent', 'oauth_client_credentials', 'aws_iam')),
  has_credential boolean NOT NULL DEFAULT false,
  status text NOT NULL CHECK (status IN ('pending', 'connected', 'error')),
  tools text[] NOT NULL DEFAULT '{}',
  -- ARN of the AgentCore Identity credential provider. A reference, never a secret.
  credential_provider_arn text,
  last_sync_at timestamptz,
  object_count integer,
  document_count integer,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, environment, connector)
);

-- The documents the tenant's source configuration names (context/tenants/<id>/sources.json).
CREATE TABLE context_documents (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  document_id text NOT NULL,
  path text NOT NULL,
  title text NOT NULL,
  sensitivity text NOT NULL,
  placement text NOT NULL,
  PRIMARY KEY (tenant_id, document_id)
);

-- --- Ontology ------------------------------------------------------------------------------------------------

CREATE TABLE ontology_elements (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  iri text NOT NULL,
  layer text NOT NULL CHECK (layer IN ('core', 'extension')),
  kind text NOT NULL CHECK (kind IN ('entity', 'relationship', 'rule')),
  -- The element as `OntologyElementSchema` describes it, review state included.
  element jsonb NOT NULL,
  review_state text NOT NULL CHECK (review_state IN ('proposed', 'approved', 'rejected')),
  -- Tool fields the element maps to (`ont:mapsToToolField`), for the compiler's context pack.
  tool_fields text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, iri)
);

CREATE TABLE ontology_versions (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  version integer NOT NULL CHECK (version >= 1),
  ref text NOT NULL,
  core_version integer NOT NULL,
  turtle_hash text NOT NULL,
  turtle text NOT NULL,
  -- The approved elements frozen into this version, with their tool fields.
  elements jsonb NOT NULL,
  element_count integer NOT NULL,
  approved_by text NOT NULL,
  approved_at timestamptz NOT NULL,
  uploaded_test_at timestamptz,
  uploaded_prod_at timestamptz,
  PRIMARY KEY (tenant_id, version)
);

-- --- Workflows -----------------------------------------------------------------------------------------------

CREATE TABLE workflows (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  name text NOT NULL,
  description text,
  latest_version integer NOT NULL,
  live_test integer,
  live_prod integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, name)
);

CREATE TABLE workflow_versions (
  tenant_id text NOT NULL,
  name text NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  stage text NOT NULL CHECK (stage IN ('draft', 'test', 'prod')),
  spec jsonb NOT NULL,
  sops jsonb NOT NULL,
  schemas jsonb NOT NULL DEFAULT '{}'::jsonb,
  spec_hash text NOT NULL,
  bundle_hash text,
  ontology_ref text NOT NULL,
  state_machine_version_arn_test text,
  state_machine_version_arn_prod text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  promoted_by text,
  promoted_at timestamptz,
  PRIMARY KEY (tenant_id, name, version),
  FOREIGN KEY (tenant_id, name) REFERENCES workflows (tenant_id, name)
);

-- Every promotion and rollback, in order. Append-only: the release history is evidence.
CREATE TABLE workflow_promotions (
  tenant_id text NOT NULL,
  promotion_id text PRIMARY KEY,
  name text NOT NULL,
  version integer NOT NULL,
  environment text NOT NULL CHECK (environment IN ('test', 'prod')),
  action text NOT NULL CHECK (action IN ('promote', 'rollback')),
  previous_version integer,
  actor text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX workflow_promotions_order ON workflow_promotions (tenant_id, name, environment, at);

-- Release bundles, content-addressed. The copy the executor reads is in the pool account's bucket.
CREATE TABLE bundles (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  bundle_hash text NOT NULL,
  workflow text NOT NULL,
  version integer NOT NULL,
  content jsonb NOT NULL,
  signature jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, bundle_hash)
);

CREATE TABLE evaluations (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  eval_run_id text PRIMARY KEY,
  workflow text NOT NULL,
  version integer NOT NULL,
  status text NOT NULL CHECK (status IN ('running', 'passed', 'failed')),
  result jsonb NOT NULL,
  started_at timestamptz NOT NULL
);

-- --- Triggers ------------------------------------------------------------------------------------------------

CREATE TABLE webhooks (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  hook_id text PRIMARY KEY,
  workflow text NOT NULL,
  environment text NOT NULL CHECK (environment IN ('test', 'prod')),
  -- The HMAC key of the endpoint (section "Also" of the report: moves to Secrets Manager in Phase B).
  secret text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);

CREATE TABLE webhook_deliveries (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  hook_id text NOT NULL,
  delivery_id text NOT NULL,
  run_id text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (hook_id, delivery_id)
);

-- One-time values that must not be accepted twice within their window: webhook signatures.
CREATE TABLE used_nonces (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  scope text NOT NULL,
  nonce text NOT NULL,
  -- What the first use produced, so that a replay answers the same way.
  result text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, nonce)
);

-- Responses of API writes sent with an Idempotency-Key header, so that a retried request has no second effect.
CREATE TABLE api_idempotency (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  route text NOT NULL,
  idempotency_key text NOT NULL,
  user_id text NOT NULL,
  request_hash text NOT NULL,
  status integer NOT NULL,
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, route, idempotency_key)
);

-- Cross-account calls are written here in the transaction that decides them, then relayed (section 6.1).
CREATE TABLE outbox (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  outbox_id text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('start_execution', 'stop_execution', 'send_task_result')),
  payload jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'done', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  done_at timestamptz
);
CREATE INDEX outbox_pending ON outbox (next_attempt_at) WHERE status = 'pending';

-- --- Policies ------------------------------------------------------------------------------------------------

CREATE TABLE policies (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  policy_id text PRIMARY KEY,
  -- The pack policy id (also the engine's policy name) or the custom-policy pipeline id.
  source_id text NOT NULL,
  title text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('baseline', 'variant', 'custom')),
  assurance text NOT NULL CHECK (assurance IN ('verified', 'proven_per_call', 'analysed', 'tested')),
  language text NOT NULL CHECK (language IN ('cedar', 'dogwood')),
  text text NOT NULL,
  text_hash text NOT NULL,
  tools text[] NOT NULL,
  reading text,
  provenance jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('draft', 'awaiting_confirmation', 'active', 'rejected', 'retired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX policies_source ON policies (tenant_id, source_id);

CREATE TABLE policy_activations (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  policy_id text NOT NULL REFERENCES policies (policy_id),
  environment text NOT NULL CHECK (environment IN ('test', 'prod')),
  mode text NOT NULL CHECK (mode IN ('ENFORCE', 'LOG_ONLY')),
  engine_policy_id text NOT NULL,
  activated_by text NOT NULL,
  activated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (policy_id, environment)
);

CREATE TABLE variant_selections (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  tool text NOT NULL,
  variant_id text NOT NULL,
  pack_name text NOT NULL,
  pack_version integer NOT NULL,
  selected_by text NOT NULL,
  selected_at timestamptz NOT NULL DEFAULT now(),
  report_shown_ref text NOT NULL,
  PRIMARY KEY (tenant_id, tool)
);

CREATE TABLE custom_policy_pipelines (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  pipeline_id text PRIMARY KEY,
  state text NOT NULL,
  -- `CustomPolicyPipelineSchema`, and the drafted property kept apart for the checks.
  record jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Gateway call sessions recorded from the tenant's runs, for replays. Empty until recordings are imported.
CREATE TABLE recorded_sessions (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  session_id text NOT NULL,
  environment text NOT NULL CHECK (environment IN ('test', 'prod')),
  session jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, session_id)
);

-- --- Runs ----------------------------------------------------------------------------------------------------

CREATE TABLE runs (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  run_id text PRIMARY KEY,
  environment text NOT NULL CHECK (environment IN ('test', 'prod')),
  workflow text NOT NULL,
  version integer NOT NULL,
  status text NOT NULL CHECK (status IN ('queued', 'running', 'parked', 'completed', 'failed', 'cancelled')),
  initiator text NOT NULL,
  trigger_ref text NOT NULL,
  state_machine_version_arn text NOT NULL,
  trace_id text NOT NULL,
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  cost_micro_usd bigint NOT NULL DEFAULT 0 CHECK (cost_micro_usd >= 0),
  last_seq integer NOT NULL DEFAULT 0,
  audit_hash text,
  cancel_requested_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX runs_listing ON runs (tenant_id, started_at DESC, run_id DESC);

CREATE TABLE steps (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  run_id text NOT NULL REFERENCES runs (run_id),
  step_key text NOT NULL,
  ordinal integer NOT NULL,
  record jsonb NOT NULL,
  PRIMARY KEY (run_id, step_key)
);

CREATE TABLE run_events (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  run_id text NOT NULL REFERENCES runs (run_id),
  seq integer NOT NULL CHECK (seq >= 0),
  type text NOT NULL,
  event jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, seq)
);

CREATE TABLE policy_decisions (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  decision_id text PRIMARY KEY,
  run_id text NOT NULL,
  environment text NOT NULL,
  step_id text NOT NULL,
  tool text NOT NULL,
  lane text NOT NULL,
  effect text NOT NULL CHECK (effect IN ('allow', 'deny')),
  source text NOT NULL CHECK (source IN ('policy_engine', 'interceptor')),
  policy_ids text[] NOT NULL,
  reason text,
  session_id text NOT NULL,
  seq integer,
  decided_at timestamptz NOT NULL
);
CREATE INDEX policy_decisions_listing ON policy_decisions (tenant_id, environment, decided_at DESC, decision_id DESC);

CREATE TABLE approvals (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  approval_id text PRIMARY KEY,
  run_id text NOT NULL,
  environment text NOT NULL,
  state text NOT NULL CHECK (state IN ('pending', 'approved', 'rejected', 'expired', 'escalated')),
  required_role text NOT NULL,
  expires_at timestamptz NOT NULL,
  -- `ApprovalRequestSchema` without the action, which stays in the tenant's bucket.
  record jsonb NOT NULL,
  -- The Step Functions task token: a capability to resume the run. Never returned by the API.
  task_token text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX approvals_open ON approvals (expires_at) WHERE state IN ('pending', 'escalated');

-- One decision per request: the primary key makes a second decision fail.
CREATE TABLE approval_decisions (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  approval_id text PRIMARY KEY REFERENCES approvals (approval_id),
  verdict text NOT NULL CHECK (verdict IN ('approve', 'reject')),
  decided_by text NOT NULL,
  reason text,
  token_nonce text,
  decided_at timestamptz NOT NULL
);

-- --- Learn ---------------------------------------------------------------------------------------------------

CREATE TABLE improvement_proposals (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  proposal_id text PRIMARY KEY,
  status text NOT NULL CHECK (status IN ('proposed', 'accepted', 'rejected')),
  record jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- --- Audit and accounting ------------------------------------------------------------------------------------

-- Where a run's audit chain is and how it ends, as reported by the run's final event.
CREATE TABLE audit_pointers (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  run_id text PRIMARY KEY,
  environment text NOT NULL,
  object_prefix text NOT NULL,
  final_hash text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now()
);

-- What people did through the control plane: decisions, selections, promotions, confirmations.
CREATE TABLE audit_log (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  entry_id text PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  actor text NOT NULL,
  action text NOT NULL,
  subject text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE model_calls (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  call_id text PRIMARY KEY,
  purpose text NOT NULL,
  model_id text NOT NULL,
  fallback boolean NOT NULL,
  input_tokens integer NOT NULL,
  output_tokens integer NOT NULL,
  latency_ms integer NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);

-- --- Append-only tables reject UPDATE and DELETE -------------------------------------------------------------

CREATE FUNCTION reject_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'table % is append-only', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END
$$;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'run_events', 'policy_decisions', 'audit_pointers', 'audit_log', 'approval_decisions',
    'workflow_promotions', 'model_calls'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION reject_change()',
      t || '_append_only', t);
  END LOOP;
END
$$;

-- --- Row-level security on every tenant-owned table ----------------------------------------------------------

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'tenants', 'memberships', 'tenant_environments', 'personas', 'connections', 'context_documents',
    'ontology_elements', 'ontology_versions', 'workflows', 'workflow_versions', 'workflow_promotions', 'bundles',
    'evaluations', 'webhooks', 'webhook_deliveries', 'used_nonces', 'api_idempotency', 'outbox', 'policies',
    'policy_activations', 'variant_selections', 'custom_policy_pipelines', 'recorded_sessions', 'runs', 'steps',
    'run_events', 'policy_decisions', 'approvals', 'approval_decisions', 'improvement_proposals',
    'audit_pointers', 'audit_log', 'model_calls'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_setting(''app.tenant_id'', true)) '
      'WITH CHECK (tenant_id = current_setting(''app.tenant_id'', true))', t);
  END LOOP;
END
$$;

-- Grants of the tenant role. Append-only tables get no UPDATE or DELETE at all; the trigger is the second line.
GRANT SELECT, INSERT, UPDATE, DELETE ON
  tenants, memberships, tenant_environments, personas, connections, context_documents, ontology_elements,
  ontology_versions, workflows, workflow_versions, bundles, evaluations, webhooks, webhook_deliveries, used_nonces,
  api_idempotency, outbox, policies, policy_activations, variant_selections, custom_policy_pipelines,
  recorded_sessions, runs, steps, approvals, improvement_proposals
  TO bosun_app;
GRANT SELECT, INSERT ON
  run_events, policy_decisions, audit_pointers, audit_log, approval_decisions, workflow_promotions, model_calls
  TO bosun_app;
GRANT SELECT, INSERT, UPDATE ON users TO bosun_app;

-- The system role: the few cross-tenant reads, each named at its one call site in the service.
--   memberships, tenants: sign-in (which tenant does this verified user belong to)
--   webhooks: which tenant a hook id belongs to
--   runs: which tenant a run event or an approval request belongs to (projector and approval intake)
--   approvals: which requests are due for expiry (sweep)
--   outbox: which cross-account calls are due (relay)
GRANT SELECT ON memberships, tenants, webhooks, runs, approvals, outbox TO bosun_system;
GRANT SELECT, INSERT, UPDATE ON users TO bosun_system;
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['memberships', 'tenants', 'webhooks', 'runs', 'approvals', 'outbox'] LOOP
    EXECUTE format('CREATE POLICY system_read ON %I FOR SELECT TO bosun_system USING (true)', t);
  END LOOP;
END
$$;
