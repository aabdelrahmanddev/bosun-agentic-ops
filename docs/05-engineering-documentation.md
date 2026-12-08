# 05 · Engineering documentation

Contents: [1 ADR index](#1-architecture-decision-records) · [2 Responsibility matrix](#2-responsibility-matrix) ·
[3 Trade-offs](#3-trade-offs) · [4 Security review](#4-security-review) · [5 Operational model](#5-operational-model) ·
[6 Roadmap](#6-roadmap-mvp-to-enterprise-scale-phases-14) · [7 Testing strategy](#7-testing-strategy) ·
[8 Cost analysis](#8-cost-analysis) · [9 Deployment](#9-deployment)

---

## 1. Architecture decision records

40 decisions and 6 boundary ADRs in [adr/](adr/README.md). Each records status, horizon (MVP decision vs long-term
direction), context, requirements, options considered, decision, advantages and disadvantages, risks and reconsideration
criteria. The [index](adr/README.md#coverage-of-the-topics-the-brief-requires) maps the 20 topics the brief requires to
ADRs, and [B6](adr/B6-boundary-questions-answered.md) answers the eight boundary questions one by one. Start with:

| Theme | ADRs |
|---|---|
| Isolation and tenancy | [0002 pool + RLS](adr/0002-pool-isolation-with-postgresql-row-level-security-by-default.md), [0003 tenant context](adr/0003-tenant-context-token-selects-the-tenant-principal-is-reloa.md), [0018 fairness](adr/0018-multi-tenant-fairness-admission-control-fair-claim-per-te.md) |
| Governance of AI | [0010 Cedar PDP/PEP](adr/0010-cedar-policy-decision-point-with-the-tool-gateway-as-policy.md), [0012 bound approvals](adr/0012-approvals-are-bound-to-the-exact-action-and-executed-by-the.md), [0017 injection containment](adr/0017-prompt-injection-containment-by-construction-not-by-detecti.md), [B4 model authority](adr/B4-model-authority-boundary.md) |
| AI operating layer ([research](research/ai-operating-layer.md)) | [0036 egress rules](adr/0036-egress-containment-tenant-rules-for-run-time-destinations-in.md), [0037 Rule of Two](adr/0037-rule-of-two-capability-profile-checked-when-an-agent-is-publi.md), [0038 external agents via MCP](adr/0038-external-agents-use-tenant-tools-only-through-the-governed-too.md), [0039 spend scopes](adr/0039-spend-scopes-workspace-budgets-and-per-run-caps-enforced-in-th.md), [0040 review loop](adr/0040-governance-review-loop-from-the-ledger-audit-trail-and-usage.md) |
| Durability | [0004 own engine](adr/0004-own-durable-workflow-engine-on-postgresql-instead-of-step-fu.md), [0005 outbox](adr/0005-transactional-outbox-in-postgresql-for-the-work-queue-sqs-l.md), [0013 ledger](adr/0013-idempotency-keys-and-a-side-effect-ledger-for-exactly-once-b.md) |
| Planes and identity | [0028 control vs application plane](adr/0028-control-plane-and-application-plane-separated-by-module-and.md), [0027 IAM for agents](adr/0027-iam-for-agents-platform-principals-for-tenant-agents-aws-ide.md), [0029 Step Functions vs Temporal](adr/0029-aws-step-functions-vs-temporal-neither-on-the-tenant-path-fo.md), [B6 boundary questions](adr/B6-boundary-questions-answered.md) |
| AWS adoption | [0011 Greenlight advisory](adr/0011-greenlight-is-advisory-never-on-the-enforcement-path-for-n.md), [0024 AgentCore](adr/0024-bedrock-agentcore-adopt-component-by-component-behind-adapt.md), [0021 runtime](adr/0021-aws-runtime-ecs-fargate-aurora-serverless-v2-cloudfront.md), [0022 Region](adr/0022-primary-region-eu-central-1-frankfurt.md), [B1](adr/B1-platform-vs-aws-managed-services-who-decides-business-actio.md) |

---

## 2. Responsibility matrix

### 2.1 Shared responsibility (who is accountable for what)

R = responsible, A = accountable, C = consulted, — = not involved.

| Concern | Platform vendor | Tenant org admin | Tenant builders | AWS | Customer system owner |
|---|---|---|---|---|---|
| Physical/infra security, managed service availability | C | — | — | **A/R** | — |
| Network, IAM, encryption configuration, patching images | **A/R** | — | — | C | — |
| Tenant isolation (RLS, secrets, objects, policy boundary) | **A/R** | — | — | — | — |
| Identity federation and MFA policy | R (Cognito/OIDC integration) | **A** (their IdP, who gets access) | — | C | — |
| Roles and memberships in the tenant | provides RBAC | **A/R** | — | — | — |
| Business-action policies (Cedar rules) | baseline rules **A/R**; tooling | **A/R** for tenant rules | C | — | C |
| Agent and workflow correctness | engine/harness correctness **A/R** | A (approval to publish) | **R** | — | — |
| Approval decisions | enforcement **R** | **A** (who may approve, limits) | — | — | — |
| Connector credentials | storage and access control **R** | **A** (issue, rotate, revoke) | — | — | C |
| Data in customer systems | ledger of what the platform did | — | — | — | **A/R** |
| Model providers' behaviour | routing, limits, fallback **R** | chooses allowed models | — | Bedrock **R** | — |
| Audit trail retention and export | **A/R** | consumes | — | — | — |
| GDPR controller/processor | processor (DPA) | **controller** | — | sub-processor | — |

### 2.2 Component ownership (vendor teams)

| Component | Owning team | On-call | Key dependencies |
|---|---|---|---|
| Control plane API, tenancy, RBAC | Platform core | yes | Aurora, IdP |
| Workflow engine, scheduler, compiler | Workflow | yes | Aurora |
| Agent harness, model gateway, evaluations | AI platform | yes | Bedrock |
| Tool gateway, policy engine, approvals | Governance | yes | Aurora, Secrets Manager |
| Connectors (TMS, M365, email, CRM…) | Integrations | business hours + escalation | customer systems |
| Web app | Product engineering | no (static) | API |
| Infrastructure (CDK), cells, observability | Platform SRE | yes | AWS |
| Templates per vertical (freight) | Solutions / forward-deployed | no | all |

---

## 3. Trade-offs

| Tension | We chose | We gave up | Revisit when |
|---|---|---|---|
| Own engine vs managed workflow service | Own engine on Postgres | Battle-tested durability of Step Functions/Temporal; we own scheduler correctness | sustained > ~200 work items/s per cell or very long histories (measure first) |
| Pool vs silo | Pool + RLS by default | Hard isolation for everyone; per-tenant maintenance windows | regulated customers, data residency contracts |
| Postgres queue vs SQS | Postgres (transactional, simple) | Push delivery, higher throughput, managed redrive | DB CPU from polling > 20 %, or latency SLO tightens |
| In-process Cedar vs managed policy service | In-process (fast, fail-closed under our control) | Central managed audit of decisions in AWS | multi-service enforcement points need one PDP |
| Own harness vs agent framework | Own bounded loop | Framework features (memory, planners) | agents need long-horizon planning or code execution |
| No Code node | Safety | Expressiveness for power users | sandbox (Firecracker) ready |
| Lexical retrieval | Zero infra, RLS for free | Semantic recall | knowledge corpora grow beyond SOP snippets |
| ID token as API credential (SPA) | Simple, standard | Refresh flow, token theft blast radius (1 h) | Phase 2 BFF with httpOnly session cookie |
| Draft vs published pins | Safety and reproducibility | Automatic propagation of agent fixes | add "update pins" assistant in the editor |
| Single Region | Simplicity, residency | Regional DR beyond backup/restore | enterprise SLA requires RTO < 1 h |

---

## 4. Security review

Scope: the POC code and the CDK stack as of 2026-12-07. Method: STRIDE per trust boundary, OWASP Top 10 for LLM
applications (2025 edition [K]) mapping, and a review of implemented controls against tests.

### 4.1 Trust boundaries

1. Browser ↔ CloudFront/API (user-controlled input, tokens)
2. External senders ↔ `/hooks/*` (unauthenticated except signatures)
3. API/worker ↔ model providers (untrusted outputs)
4. API/worker ↔ customer systems via connectors (untrusted responses, credentialed effects)
5. Tenant ↔ tenant inside the pool (shared DB, compute)
6. Vendor operators ↔ tenant data

### 4.2 STRIDE summary

| Threat | Example | Controls (implemented) | Residual / next |
|---|---|---|---|
| **Spoofing** | Forged token; forged webhook; header `x-tenant-id` of another tenant | JWKS verification (iss, aud, token_use, email_verified); HMAC + timestamp; membership re-check per request (spoofed header → 403/404) | Phase 2: nonce store for strict replay; IdP federation per tenant |
| **Tampering** | Change an approved refund amount; edit a workflow under a running run | Action-hash binding; immutable versions; pinned plans; ledger conflict on key reuse | — |
| **Repudiation** | "The agent did it" | Append-only audit with actor (user/agent/workflow run), on-behalf-of user, decision and matched rules | Export to WORM storage (S3 Object Lock) Phase 2 |
| **Information disclosure** | Cross-tenant read; secrets in logs/prompts; model leaking other tenants' data; injected instructions mailing private data out | RLS on all tenant tables; secret paths + IAM tag conditions; log redaction; credentials never passed to models; one tenant's context only; tenant egress rules on recipients, channels and hosts (ADR-0036) | PII redaction in traces (Phase 2); per-tenant KMS keys for silo |
| **Denial of service** | Tenant floods webhooks; agent loops; runaway recursion | Quotas (429), fair claim, iteration and budget caps, recursion limit, connector rate limit, body size limit (2 MB) | WAF rate rules at CloudFront (Phase 2) |
| **Elevation of privilege** | Builder invites an admin; agent calls ungranted tool; injected instruction triggers destructive action | `canGrantRole`; agent tool allow-list (harness + gateway); Cedar default deny; baseline approval for destructive; SoD | Policy linting on publish; Greenlight analysis (advisory) |

### 4.3 OWASP LLM Top 10 mapping

| Risk [K: 2025 list] | Mitigation in this design |
|---|---|
| LLM01 Prompt injection | Containment by construction (ADR-0017): data/instruction separation, tool allow-list, PDP, approvals, schema-validated outputs; tested with HF-SEA-10031 |
| LLM02 Sensitive information disclosure | Tenant-scoped context only; no credentials in context; least data per node (expressions select fields); egress rules stop sends to unapproved destinations (ADR-0036) |
| LLM03 Supply chain | Models via Bedrock only; dependencies pinned in `package-lock.json`; image built from lockfile |
| LLM04 Data and model poisoning | Knowledge writes require `knowledge:write`; sources recorded; no fine-tuning on tenant data |
| LLM05 Improper output handling | Outputs validated against JSON Schema before use; expressions cannot execute code; connector inputs validated |
| LLM06 Excessive agency | Explicit tool grants, risk classes, policy, approvals, budgets, iteration caps; Rule of Two profile at publish (ADR-0037); unused grants in the review (ADR-0040) |
| LLM07 System prompt leakage | Instructions contain no secrets; leakage has no privilege impact |
| LLM08 Vector and embedding weaknesses | Retrieval under RLS; per-tenant corpora (Phase 2 embeddings in tenant rows) |
| LLM09 Misinformation | Evidence fields in agent output; human approval for consequential actions; confidence in outputs |
| LLM10 Unbounded consumption | Budgets before calls (tenant, workspace, run: ADR-0039), quotas, iteration caps, breaker |

### 4.4 Review findings and status

| # | Finding | Severity | Status |
|---|---|---|---|
| S1 | Dev login must never be reachable in AWS | High | Fixed: refused when `NODE_ENV=production`; CDK sets `AUTH_MODE=oidc`; assertion test |
| S2 | OIDC email claim could be unverified (self sign-up pools) | High | Fixed: require `email_verified` and ID token; self sign-up disabled in Cognito; `oidc.test.ts` |
| S3 | Two workers could advance the same run concurrently (duplicate external call before ledger insert) | High | Fixed: run-row lock + lease re-check + heartbeat; `engine-concurrency.test.ts` |
| S4 | Approval reuse for a different action | High | Fixed by design (action hash incl. idempotency key); e2e tests |
| S5 | ALB reachable directly from the internet | Medium | Mitigated: 403 unless CloudFront origin secret; optional prefix-list SG; TLS to origin requires custom domain + ACM (Phase 2) |
| S6 | Single task role reads all tenants' secrets under the prefix | Medium | Accepted for MVP (code checks tenant path; IAM requires tag); Phase 2: STS session tags per tenant (ABAC) |
| S7 | ID token in `localStorage` (XSS → token theft for ≤ 1 h) | Medium | Mitigated by strict CSP and no third-party scripts; Phase 2: backend-for-frontend with httpOnly cookies |
| S8 | Webhook replay inside the 300 s window | Low | Accepted; Phase 2 nonce cache (signature id) |
| S9 | Run payloads may contain personal data indefinitely | Medium | Phase 2: retention policies per tenant, redaction, archive to S3 with lifecycle |
| S10 | DB master credentials used by the app (owner role) | Medium | Phase 2: separate least-privilege login role; owner only for migrations; IAM DB auth or RDS Proxy |
| S11 | `CORS_ORIGIN` unset reflects any origin (dev) | Low | CDK sets it to the CloudFront URL |
| S12 | E-mail recipients and chat channels chosen at run time were unrestricted (exfiltration leg of the lethal trifecta) | High | Fixed: tenant egress rules in the tool gateway, fail closed, before approval (ADR-0036); `governance-controls.test.ts` |
| S13 | Nothing flagged an agent version that combines untrusted input, private data and ungated actions | Medium | Fixed: Rule of Two profile at publish, warn or enforce (ADR-0037) |

### 4.5 Data protection

Encryption at rest with KMS CMKs (Aurora, S3 documents, secrets), in transit with TLS (`rds.force_ssl=1`,
HTTPS-only viewer policy, TLS 1.2+ with custom domain). Data residency: eu-central-1; model inference Region/profile
disclosed. Tenant deletion (offboarding): `on delete cascade` from `tenants`, plus S3 prefix and secret path deletion
(runbook R9).

---

## 5. Operational model

### 5.1 SLOs (MVP, per cell)

| SLI | SLO | Measurement |
|---|---|---|
| API availability (non-5xx for valid requests) | 99.9 % monthly | ALB target 5xx / requests |
| Webhook acceptance latency | p99 < 500 ms | ALB target response time on `/hooks/*` |
| Run start latency (accepted → first node running) | p95 < 5 s | `workflow_runs.created_at` vs first `node_runs.started_at` |
| Approval-to-resume latency | p95 < 10 s | `approvals.decided_at` vs next node start |
| Durability | 0 lost accepted runs; 0 duplicate side effects | outbox invariant; ledger uniqueness |

Error budget policy: if the monthly budget is exhausted, feature deploys pause for reliability work.

### 5.2 Alerts (in the CDK stack)

API 5xx > 10/min (3 periods), API p99 > 2 s, unhealthy targets, Aurora CPU > 80 %, Aurora ACU > 90 %, worker CPU > 85 %.
Phase 2 adds: oldest due work item age > 60 s, per-tenant failure rate, model breaker open, approval backlog age.

### 5.3 Runbooks

| ID | Situation | Steps |
|---|---|---|
| R1 | Runs stuck "running" | Query `work_items` for the run: leased with expired `lease_until` → a worker will pick it up; none → enqueue `insert into work_items (tenant_id, run_id, available_at)`; check worker logs by `runId` |
| R2 | Policy store / DB errors → all tool calls denied | Expected fail-closed; check Aurora health and connection count; nothing executes until resolved; communicate to tenants |
| R3 | Model provider outage | Breakers open; runs park with retries; verify fallback models in `tenant_limits.allowed_models`; no action needed unless prolonged |
| R4 | Tenant reports 429 | Check `tenant_limits` vs usage; raise limits via control plane (audited) or advise batching |
| R5 | Suspected cross-tenant access | Freeze: suspend affected memberships; query `audit_events` by actor/correlation; RLS tests in CI; incident process |
| R6 | Credential compromise at a customer | Tenant admin rotates the connection credential (new secret version); revoke at source; audit `tool.invoked` with that connection |
| R7 | Deploy failed / rollback | ECS circuit breaker rolls back automatically; for schema changes use expand/contract: migration (ops task) → deploy → contract in a later release |
| R8 | Aurora failover | Automatic; workers resume from state; verify no runs exceed lease; check for elevated `node.retry_scheduled` |
| R9 | Tenant offboarding | Export (audit, definitions), `delete from tenants where id = …` (cascade), delete S3 `tenants/<id>/`, delete secrets `…/tenants/<id>/*`, record in platform audit |
| R10 | Webhook signing secret leaked | `POST /api/workflows/:id/endpoints/:kind/rotate`; update sender |

### 5.4 Deployment and change management

Trunk-based; CI runs typecheck, unit, integration, isolation and CDK assertion tests, `cdk synth`, image build. CD:
`cdk deploy` to dev → staging (with tenant-like synthetic traffic) → prod; ECS rolling deploy with circuit breaker;
migrations are advisory-locked and backward-compatible (expand/contract). Feature flags per tenant via
`tenant_limits` / plan (e.g. disabled node types).

### 5.5 Backup and DR

Aurora automated backups (1 day dev, 14 days prod) + PITR (RPO ≤ 5 min [K: Aurora PITR granularity]); S3 versioning on
documents; secrets are replicated by re-entry or Secrets Manager replication (Phase 4). Region loss: restore to another
Region from snapshot copies (Phase 4: warm standby cell).

---

## 6. Roadmap: MVP to enterprise scale (Phases 1–4)

The rule for every phase: **the core abstractions do not change**: tenant context, published versions and pins,
`ExecutionPlan`, the tool gateway pipeline (PEP), the policy decision point, `ModelProvider`, `SecretStore`,
`ObjectStore`, `ContextService` and the harness ports. Phases change which *implementation* sits behind a port and how
many copies of the application plane exist.

### 6.1 The brief's phase scope against this repository

Status: **Built** = in this POC and tested; **Foundation** = the mechanism exists, the enterprise feature on top does
not; **Deferred** = designed, not built.

| Phase | Item from the brief | Status | Where / why deferred |
|---|---|---|---|
| 1 MVP | Tenant and workspace management | Built | signup, workspaces, tenant status (suspension enforced, tested); tenant export/delete deferred to Phase 2 (Step Functions pipeline, ADR-0029) |
| 1 | Users and roles | Built | 8 tenant roles × 27 permissions, workspace scope, invitations, member suspension |
| 1 | Agent creation | Built | builder, versions, test runs, publish, deprecate, "Draft with AI" |
| 1 | Basic visual workflow builder | Built | React Flow editor, catalog-driven forms, validate, test run, test step, publish, rollback |
| 1 | Workflow execution | Built | own durable engine on PostgreSQL (ADR-0004) |
| 1 | Agent runtime | Built | platform harness behind ports (ADR-0008) |
| 1 | Small integration catalog | Built | TMS, CRM, helpdesk, billing, e-mail, Slack, generic HTTP (sandboxed demo backends) |
| 1 | Model abstraction | Built | model gateway with tiers, fallback, budgets; Bedrock and demo providers |
| 1 | Execution history | Built | runs, steps, traces, approvals, audit in the run view |
| 1 | Basic tenant isolation | Built | forced RLS, tenant-scoped secrets and objects, isolation test suite |
| 2 Enterprise | Enterprise SSO | Foundation | OIDC verification (Cognito or a customer IdP) exists; per-tenant federation is deferred |
| 2 | Advanced RBAC/ABAC | Foundation | Cedar PDP with user/agent attributes and policy simulation exists; attribute sources from the IdP and admin UX deferred |
| 2 | SCIM | Deferred | needs per-tenant IdP federation first |
| 2 | Advanced audit | Foundation | append-only audit with actor and decision; governance review report (granted vs used, refusals, egress, budgets: ADR-0040) built; export to S3/Athena and WORM retention deferred |
| 2 | More integrations | Deferred | OAuth with refresh, MCP client connector type (ADR-0033); MCP *server* endpoint so external agents use tenant tools through our gateway (ADR-0038, moved here from Phase 4) |
| 2 | Context management | Foundation | full-text knowledge per tenant; pgvector or Bedrock Knowledge Bases deferred (ADR-0016, ADR-0030) |
| 2 | Advanced approval workflows | Foundation | action-bound approvals, expiry, separation of duties; multi-stage and delegated approvals deferred |
| 2 | Improved agent evaluation | Deferred | evaluation suites per agent version as a publish gate |
| 2 | Cost attribution | Foundation | usage metered per tenant, workspace, agent, workflow and run; showback UI and pricing deferred |
| 2 | Usage quotas | Built | admission 429, concurrency, model budgets per tenant, workspace and run (ADR-0039), iteration and recursion limits |
| 2 | Data containment | Built | tenant egress rules for e-mail, chat and HTTP destinations, enforce/monitor (ADR-0036); network-level domain lists (AWS Network Firewall) deferred |
| 3 Scale | Dedicated tenant infrastructure | Deferred | silo tier via account vending and the same CDK app |
| 3 | Cell-based architecture | Deferred | identical stacks + tenant router; the schema already leads with `tenant_id` |
| 3 | Advanced distributed execution | Deferred | SQS wake-ups, partitioned tables; Temporal re-evaluated (ADR-0029) |
| 3 | Larger connector ecosystem | Deferred | connector packages in an isolated runtime, partner review |
| 3 | Multi-agent collaboration | Foundation | sub-agents and workflows-as-tools with recursion limits exist (ADR-0026); shared blackboards and negotiation deferred |
| 3 | Advanced observability | Deferred | OpenTelemetry traces across planes, per-tenant dashboards |
| 3 | More sophisticated model routing | Foundation | tier routing and fallback exist; cost/quality routing on evaluation data deferred |
| 3 | Enterprise compliance features | Deferred | evidence export, per-tenant CMK, data residency per cell |
| 4 Advanced | Autonomous agent development | Investigate | "Draft with AI" is the first step: a model proposes, a human publishes, policy still decides |
| 4 | Specialized agent harnesses | Investigate | the harness is a port; AgentCore Runtime or Strands-hosted harnesses for code/browser agents |
| 4 | Agent-to-agent communication | Investigate | A2A behind the tool gateway, with the calling agent as principal |
| 4 | Agent marketplace | Investigate | needs tenant-to-tenant publishing, review and licensing |
| 4 | Reusable enterprise skills | Investigate | versioned skill packages (instructions + tools + schemas) pinned like sub-agents |
| 4 | Agent discovery and governance | Investigate | export our agent registry to enterprise catalogues (for example AWS Agent Registry) without making them the source of truth |
| 4 | Advanced automated reasoning | Investigate | Greenlight or Automated Reasoning checks as an *advisory* verifier of policies (ADR-0011) |
| 4 | More sophisticated business context graphs | Investigate | AWS Context per tenant where Region and tenancy model allow (ADR-0030) |

**Built now and why.** Everything that defines the product's semantics and safety: tenancy, versions, the engine, the
tool gateway with policy and approvals, budgets, audit. These are hard to retrofit, and every later phase builds on them.
**Deferred and why.** Everything that is a scale or breadth multiplier (cells, silo automation, more connectors,
marketplaces) or depends on services in preview or outside eu-central-1.

### 6.2 How ownership boundaries evolve, phase by phase

| Capability | Phase 1 (MVP) | Phase 2 | Phase 3 | Phase 4 | Abstraction that stays |
|---|---|---|---|---|---|
| Identity | Cognito user pool; principal reloaded per request | per-tenant IdP federation, SCIM | IAM agent/workload identity for platform workloads (when GA) | delegated user credentials via broker | tenant context + `Principal` |
| Authorization | Cedar in-process (our PDP) | Verified Permissions as an optional PDP host | AgentCore Policy for AgentCore-hosted tools | Greenlight analysis, advisory | Cedar policy text + PEP in the tool gateway |
| Workflow execution | own engine, Postgres outbox | + SQS wake-ups, EventBridge events, Scheduler triggers; Step Functions for platform pipelines | engine per cell; Temporal if SLOs require | — | `ExecutionPlan`, `startRun`/`processRun` |
| Agent runtime | in-process harness | + evaluation gate | AgentCore Runtime for sandboxed agents | specialised harnesses | `runAgent(request, ports)` |
| Models | Bedrock via our gateway | + prompt caching, batch | Bedrock Gateway as a provider (if GA) | routing on evaluation data | `ModelProvider` + budgets in our gateway |
| Tools and connectors | in-code connectors; tenant egress rules | + OAuth, MCP client, MCP server for external agents (ADR-0038) | isolated connector runtime, AgentCore Gateway targets | A2A, marketplace | tool gateway pipeline |
| Context | Postgres full-text | pgvector or Knowledge Bases | AWS Context per tenant (supported Regions) | richer graphs | `ContextService.retrieve` |
| Secrets | Secrets Manager, tenant paths | + STS session tags per tenant | per-tenant CMK for silo | credential broker | `SecretStore` |
| Data | one Aurora cluster | partitioning, audit export to S3 | one cluster per cell; silo clusters | multi-Region cells | SQL schema with `tenant_id` first |
| Tenant infrastructure | one pooled cell | per-tenant alarms | cells + silo accounts | further Regions | tenant router + tier attribute |

In every row the managed service moves *behind* an existing port. None of them becomes the source of truth for
tenants, definitions, run state, approvals or business-action permission ([B6](adr/B6-boundary-questions-answered.md)).

### 6.3 Exit criteria per phase

| Phase | Exit criteria |
|---|---|
| 1 | pilot tenants run both demos on real data; isolation and failure suites green; SLOs measured for 4 weeks |
| 2 | enterprise security review passed; **load test with k6** at 10× pilot volume (admission, fair claim, queue age SLO); SSO + SCIM live for one customer; audit export verified |
| 3 | second cell live with tenant migration rehearsed; one silo tenant onboarded by automation; DR restore rehearsal within RTO |
| 4 | marketplace governance (review, licensing, revocation) agreed; A2A calls pass through the PEP in production |

### 6.4 Scale triggers

| Phase | Scope | Platform changes | Triggers to move on |
|---|---|---|---|
| **1 · MVP (this POC)** | 1 cell, eu-central-1, pilot tenants (≤ 20), 2 demos | Everything in this repository; Cognito; Bedrock; RLS; own engine; Postgres queue | Pilot success; > 5 paying tenants |
| **2 · Production hardening** | 20–200 tenants | SQS work queue via outbox relay (fair queues); EventBridge domain events; OpenTelemetry; audit export to S3 + Athena; WAF; custom domain + TLS to ALB; BFF auth with cookies; tenant SSO federation + SCIM; retention/redaction; pgvector retrieval; evaluation suites for agent versions; templates gallery; nonce store for webhooks; least-privilege DB login role; per-tenant alarms; Greenlight export (advisory); MCP server endpoint for external agents (ADR-0038); "reply to verified sender" egress rule type; AWS Network Firewall domain lists; model routing by data classification | DB CPU > 50 % sustained, queue age SLO misses, enterprise security reviews |
| **3 · Scale-out and isolation** | 200–2,000 tenants; first regulated customers | Cells (identical stacks) + tenant router; silo automation (account vending, per-tenant CMK); bridge tier; AgentCore Runtime for sandboxed code/browser agents; per-user delegated OAuth (IAM Credential Broker / AgentCore Identity); AWS Context per tenant where Region allows; Bedrock Gateway as provider (if GA); weighted fair share | Cell size limits; regulated deals |
| **4 · Multi-Region and ecosystem** | international customers, enterprise SLAs | Cells in further Regions per `data_region`; warm-standby DR; connector marketplace with partner review; public API/SDK; AgentCore Gateway as MCP transport in front of the MCP server endpoint (the endpoint itself moved to Phase 2, ADR-0038) | — |

Capacity planning inputs to measure in Phase 1 (not assumed): work items/s per worker task, Aurora ACU per 1,000
runs, average model tokens per workflow type, p99 node latency by connector.

---

## 7. Testing strategy

| Level | What | Where | Count (last run) |
|---|---|---|---|
| Unit (pure core) | expressions, validator, compiler, scheduler, rules, policy decisions, harness, gateways, ISO 6346 | `packages/core/test` | see test report |
| Integration (API + PGlite) | services with real Postgres semantics (RLS, transactions) | `packages/api/test/*` | |
| API | HTTP routes via Fastify inject, status codes, auth | all API tests | |
| Workflow / agent runtime E2E | both demos end to end incl. approvals, sub-workflows, expiry | `e2e-manifest`, `e2e-email` | |
| Tenant isolation | RLS per table, API 404s, header spoofing, secrets, storage, knowledge, tool resolution | `isolation.test.ts` | |
| Authorization | roles, workspace scope, SoD, escalation, policy simulation, publish validation | `authz.test.ts`, `oidc.test.ts` | |
| Failure | crash recovery, retries, model fallback/outage, fail-closed policy, context degradation, quotas, budget, recursion, timers, cancel, concurrent workers | `failures.test.ts`, `engine-concurrency.test.ts` | |
| Migrations | ordering, idempotence, concurrent start-up, rollback | `migrate.test.ts` | |
| Infrastructure | security properties of the synthesized template | `packages/infra/test` | |

The final counts are in [04-proof-of-concept.md](04-proof-of-concept.md#6-test-results). Not covered: load tests (k6, a Phase 2 exit criterion, §6.3),
real Bedrock calls (mapping is unit-tested with recorded shapes), real AWS deployment, browser E2E automation (the UI was
exercised manually in a browser for the manifest flow).

---

## 8. Cost analysis

### 8.1 Method

Costs are modelled from **unit prices × usage**. AWS prices vary by Region and change; this document does **not**
present any price as verified. The reference unit prices below are labelled with their source and must be replaced with
eu-central-1 prices from the AWS Pricing Calculator before any commercial use. Official pages:
[Fargate](https://aws.amazon.com/fargate/pricing/), [Aurora](https://aws.amazon.com/rds/aurora/pricing/),
[Bedrock](https://aws.amazon.com/bedrock/pricing/), [VPC/NAT](https://aws.amazon.com/vpc/pricing/).

| Unit | Symbol | Reference value | Source / status |
|---|---|---|---|
| Fargate Linux/ARM per vCPU-hour | `P_vcpu` | $0.03238 | us-east-1, third-party (Vantage) via search 2026-12-07; **verify for eu-central-1** |
| Fargate Linux/ARM per GB-hour | `P_gb` | $0.00356 | same |
| Aurora Serverless v2 per ACU-hour | `P_acu` | ≈ $0.12 | [K] us-east-1 Standard; **verify** |
| NAT gateway per hour / per GB | `P_nat`, `P_natgb` | ≈ $0.045 / $0.045 | [K] us-east-1; **verify** |
| ALB per hour (+ LCU) | `P_alb` | ≈ $0.0225 | [K]; **verify** |
| Interface VPC endpoint per AZ-hour | `P_vpce` | ≈ $0.01 | [K]; **verify** |
| Secrets Manager per secret-month | `P_sec` | ≈ $0.40 | [K]; **verify** |
| KMS per CMK-month | `P_kms` | ≈ $1 | [K]; **verify** |
| Bedrock small model (input/output per 1M tokens) | `P_in_s`, `P_out_s` | $0.035 / $0.14 (Nova Micro) | [K] values used as defaults in `models/bedrock.ts`; **verify per Region/inference profile** |
| Bedrock large model | `P_in_l`, `P_out_l` | $0.80 / $3.20 (Nova Pro) | [K]; **verify** |

### 8.2 Fixed baseline per cell (730 h/month)

`Compute = Σ tasks × (vCPU × P_vcpu + GB × P_gb) × 730`

| Item | dev stage | prod stage (minimum) |
|---|---|---|
| ECS tasks | 1 API + 1 worker, 0.5 vCPU / 1 GB each → 2 × (0.5×0.03238 + 1×0.00356) × 730 ≈ **$29** | 2 API + 2 workers, 1 vCPU / 2 GB → 4 × (0.03238 + 2×0.00356) × 730 ≈ **$115** |
| Aurora Serverless v2 | 0.5 ACU idle floor × 730 × 0.12 ≈ **$44** + storage | writer + reader, assume avg 2 ACU each → 4 × 730 × 0.12 ≈ **$350** + storage/I/O |
| NAT | 1 × 730 × 0.045 ≈ **$33** + data | 2 × 730 × 0.045 ≈ **$66** + data |
| ALB | ≈ **$16** + LCU | ≈ **$16** + LCU |
| Interface endpoints | none | 6 × 2 AZ × 730 × 0.01 ≈ **$88** |
| KMS, Secrets, CloudWatch, CloudFront, Cognito | ≈ $10–30 | ≈ $50–150 (logs volume dominates) |
| **Indicative total** | **≈ $130–170 / month** | **≈ $700–900 / month** |

### 8.3 Variable cost per workflow run (manifest demo shape)

Token estimates (to be measured on real documents): extraction ≈ 1,500 input / 400 output tokens; investigator agent
(2 iterations) ≈ 3,500 input / 600 output tokens; total ≈ 5,000 in / 1,000 out.

| Model tier | Cost per run | Per 10,000 runs |
|---|---|---|
| small for both steps | 5,000 × 0.035/1M + 1,000 × 0.14/1M ≈ **$0.0003** | ≈ **$3** |
| large for the agent, small for extraction | ≈ **$0.0056** | ≈ **$56** |
| large for both | ≈ **$0.0072** | ≈ **$72** |

Only the discrepancy path runs the agent (in the demo data most manifests are clean), so expected cost per manifest is
lower. Compute per run is small relative to the baseline at pilot volumes; workers scale out on CPU.

### 8.4 Unit economics and levers

`Cost per tenant ≈ baseline_cell / tenants_in_cell + Σ runs × (model cost/run + compute/run) + secrets × P_sec`.
With 50 tenants on a prod cell, the fixed share is ≈ $14–18 per tenant-month before usage.

Levers: small-model routing by default (largest single lever), prompt caching and batch inference where supported,
Serverless v2 min ACU per stage, interface endpoints only where data volume justifies vs NAT data charges, log
retention, Graviton, consolidating secrets per connection (not per action), cells sized to keep Aurora in an efficient
ACU band. Budgets per tenant cap the downside (`BUDGET_EXCEEDED`).

---

## 9. Deployment

See [DEPLOYMENT.md](DEPLOYMENT.md) (local, docker-compose, AWS with CDK, first tenant, Cognito user, Bedrock model
access, teardown, troubleshooting).
