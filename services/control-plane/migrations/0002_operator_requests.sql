-- Operator requests (SYSTEM_DESIGN.md sections 6.3 and 6.9): the executor parks a run for a person when a denied
-- call's step escalates or a write's outcome cannot be established, and puts `OperatorRequestMessage` with a Step
-- Functions task token on the request queue. A person with the operator or owner role answers retry, continue or
-- abandon; the answer goes back with `SendTaskSuccess`.
--
-- Tenancy as in 0001: tenant_id, ENABLE and FORCE ROW LEVEL SECURITY, and a policy with USING and WITH CHECK on
-- `app.tenant_id`. No new grant to `bosun_system`: intake finds the owning tenant through `runs`, which it may read.

CREATE TABLE operator_requests (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  request_id text PRIMARY KEY,
  run_id text NOT NULL REFERENCES runs (run_id),
  environment text NOT NULL CHECK (environment IN ('test', 'prod')),
  step_id text NOT NULL,
  item_key text,
  reason text NOT NULL CHECK (reason IN ('denied', 'outcome_unknown')),
  -- `superseded`: a later park of the same step arrived with a new task token; the old token no longer resumes
  -- anything, so the request cannot be answered.
  state text NOT NULL CHECK (state IN ('open', 'decided', 'superseded')),
  requested_at timestamptz NOT NULL,
  -- The request as the API shows it: references and hashes from the message, never the call's input or result.
  record jsonb NOT NULL,
  -- SHA-256 of the task token. A redelivered message carries the same token and is recognised by it.
  task_token_hash text NOT NULL,
  -- The Step Functions task token: a capability to resume the run. Never returned by the API.
  task_token text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, task_token_hash)
);
CREATE INDEX operator_requests_listing ON operator_requests (tenant_id, requested_at DESC, request_id DESC);
CREATE INDEX operator_requests_open ON operator_requests (tenant_id, run_id, step_id) WHERE state = 'open';

-- One decision per request: the primary key makes a second decision fail.
CREATE TABLE operator_decisions (
  tenant_id text NOT NULL REFERENCES tenants (tenant_id),
  request_id text PRIMARY KEY REFERENCES operator_requests (request_id),
  decision text NOT NULL CHECK (decision IN ('retry', 'continue', 'abandon')),
  decided_by text NOT NULL,
  -- Why: a person settling an open write or overriding a denial always says so.
  reason text NOT NULL,
  decided_at timestamptz NOT NULL
);

CREATE TRIGGER operator_decisions_append_only BEFORE UPDATE OR DELETE ON operator_decisions
  FOR EACH ROW EXECUTE FUNCTION reject_change();

ALTER TABLE operator_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE operator_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON operator_requests
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

ALTER TABLE operator_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE operator_decisions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON operator_decisions
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

-- Requests are recorded and moved through their states, never deleted; decisions are append-only.
GRANT SELECT, INSERT, UPDATE ON operator_requests TO bosun_app;
GRANT SELECT, INSERT ON operator_decisions TO bosun_app;

-- The relay answers an operator request's task token, read from `operator_requests` by request id.
ALTER TABLE outbox DROP CONSTRAINT outbox_kind_check;
ALTER TABLE outbox ADD CONSTRAINT outbox_kind_check
  CHECK (kind IN ('start_execution', 'stop_execution', 'send_task_result', 'send_operator_result'));
