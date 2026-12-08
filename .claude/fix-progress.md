# Review-findings fix (started 2026-12-08)

Source: architecture-reviewer + security-reviewer runs on 2026-12-08 (findings recorded as "Known gap" in skills).
Resume: read this file, `git diff`, then continue with the first unchecked item. Verify with the `verify` skill.

## Group A — tenants/auth
- [x] H1 member update: caller must be able to grant target's current role; keep ≥1 active owner; no self role/attr edits
- [x] M2 validate client-supplied workspace/user ids under db.tenant (addWorkspaceRole, context.create, connections)
- [x] L3 OIDC audience required in OIDC mode; pin JWT algorithms
- [x] L4 refuse dev defaults when real infra env is set
- [x] L7 secrets tenant check exact prefix
## Group B — HTTP
- [x] M1 /hooks require JSON raw body; delivery-id replay protection
- [x] L1 generic 5xx message
- [x] L6 document content: attachment + content-type allow-list
- [x] L8 policy template schema
- [x] Health: shallow /healthz, deep /readyz
- [x] CORS fail closed in production
- [x] kick() runs engine only in worker/all roles
- [x] docs/API.md: 3 undocumented routes
## Group C — engine/tools
- [x] M3 atomic approval claim before execution
- [x] Lease: heartbeat all claimed items from claim time; fence state writes
- [x] Shutdown: stop polling/claiming, app.close, then idle, with deadline
- [x] L5 scrub connector error messages
- [x] M4 draft agent runs refused when publish would refuse; test runs require approval for writes
- [x] M5 provenance attrs on agent-originated workflow runs + baseline approval rule; pin sub-agent versions
- [x] L12 redact trigger_payload; acceptInvitation checks tenant status
## Group D — models
- [x] AbortSignal to Bedrock; maxAttempts 1
- [x] Throttling = backpressure (no breaker count, no tier escalation)
## Group E — core
- [x] M8 regex: length caps + reject nested quantifiers
- [x] L9 FUNCTIONS own-property lookup
## Group F — DB migration 0004
- [x] app_system role + policies; db.system uses SET LOCAL ROLE app_system
- [x] FK indexes (13)
## Group G — infra/docker/web
- [x] Bedrock IAM restricted to EU Regions
- [x] Worker container health check; queue-age metric + alarm
- [x] .dockerignore additions
- [x] Web: route error boundary, lazy editor, model-generated label on approvals
## Deferred (with reason)
- M7 workspace-level authorization: product decision on roles; contradicts docs today
- Separate non-owner runtime DB login (RESET ROLE threat): needs IAM DB auth/credential design verified on Aurora
- CloudFront→ALB HTTPS / VPC origins: needs domain/ACM + Region check
- Worker concurrency slots (queue-age metric, alarm and scale-out now exist)
- Budget reservation before model call

## Status (2026-12-08)
All groups A–G done and committed locally. Tests: 19 files / 144. New regression suites:
`packages/core/test/review-fixes.test.ts`, `packages/api/test/review-fixes.test.ts`.
Not separately tested: lease-loss fencing under a real takeover, sub-agent version pinning, draft-run Rule of Two refusal.
