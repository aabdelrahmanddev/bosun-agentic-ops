# 02 · AWS architecture research

Research date: **2026-12-07** (the week of re:Invent 2026). Primary notes with every URL:
[research/sources-aws-reinvent-2026.md](research/sources-aws-reinvent-2026.md) and
[research/sources-platforms.md](research/sources-platforms.md).

Labels: **[AWS]** read on an AWS/Amazon primary page on 2026-12-07 · **[D]** AWS documentation read on 2026-12-07 ·
**[3P]** third-party report · **[K]** prior knowledge, not re-read today: confirm before relying on it ·
**NS** not stated in any source read.

---

## 1. Questions this research answers

1. Which re:Invent 2026 launches matter for a multi-tenant agent platform, and what is their **maturity and Regional
   availability today**?
2. Which established AWS services form the production critical path, and in which Region?
3. How do the Well-Architected Framework and the SaaS Lens shape the design?
4. For each capability: build, use managed, or wait, and how do we keep the option to switch?

---

## 2. Maturity and Region matrix (as of 2026-12-07)

### 2.1 re:Invent 2026 launches and recent previews

| Service | Status | Regions (as published) | In **eu-central-1**? | Pricing | How we use it | Source |
|---|---|---|---|---|---|---|
| **AWS Greenlight** (policy drafting + automated-reasoning verification for agent tool use) | **Preview** (Dec 1 2026) | us-east-1, us-east-2, us-west-2, **eu-central-1**, eu-west-1, eu-north-1, ap-southeast-2 | Yes (preview) | NS | **Advisory only**: export our Cedar rules and tool schemas for analysis; never on the enforcement path. Enforcement targets are AgentCore Gateway and Strands Box only, so it cannot enforce our own tool gateway or workflow connector calls | [AWS] |
| **AWS Context** (context graph, identity-scoped retrieval, MCP tools) | **GA** (Dec 1 2026) | us-east-1, us-west-2, eu-west-1 | **No** | $0.04/agent-unit; $5/GB-month in-memory graph for non-AWS sources; free graph for eligible AWS sources | Phase 3 candidate behind our `ContextService` port, **one graph per tenant** (multi-tenant isolation model NS; customer-managed KMS "coming soon") | [AWS] |
| **IAM agent & workload identity** | **Preview** | Feature Regions NS; works with EKS, AgentCore Runtime/Gateway "in all commercial Regions" | NS | NS | Phase 3: per-workload identity for platform services and silo tenants; not one IAM identity per tenant-defined agent | [AWS] |
| **AWS IAM Credential Broker** (OAuth tokens/API keys for agents off AgentCore) | **Public preview** (Nov 29 2026) | "all commercial Regions" | Yes (preview) | No charge in preview | Phase 3 candidate for per-user delegated OAuth (M365, carrier portals) | [D] |
| **Amazon Bedrock Gateway** + smart routing | **Gated preview** | NS | NS | NS | Future *provider* behind our model gateway; cannot hold tenant budgets (its principals are AWS identities) | [AWS] |
| **AWS Assurance** (AI continuous compliance) | **GA** | us-east-1, us-west-2, ap-southeast-2, ap-northeast-1, eu-west-1 | **No** (can still assess resources cross-Region: NS) | 60-day trial; paid pricing NS | Platform's own SOC 2 / ISO 27001 evidence; not per-tenant | [AWS] |
| **AWS Continuum for agents** (agent discovery across clouds) | **Gated preview** | us-east-1, us-west-2, eu-central-1, eu-west-1 | Yes (gated) | NS | Security team view of *platform* accounts; cannot see tenant-defined agents stored as rows | [AWS] |
| Amazon Athena powered by DuckDB | Preview | us-east-1, us-east-2, us-west-2, eu-west-1, ap-northeast-1 | No | no new price | Phase 2+ analytics over exported audit/usage | [AWS] |
| Amazon Ergo (open-weights model) | "Introduced"; GA/preview label NS | Runs on Bedrock | NS | $1/$3 per M tokens [3P only] | Candidate model for evaluation; not assumed | [AWS] partial, [3P] |
| Aurora PostgreSQL data groups / branching | Announced / preview [3P] | NS | NS | NS | Branching interesting for per-PR test databases; not used | [3P] |
| Claude Managed Agents for Amazon Bedrock | Preview (from URL slug) | NS | NS | NS | Not used; we own the harness | [AWS] roundup |
| Trainium3SR | Limited preview [3P] | NS | NS | NS | Not relevant to the MVP | [3P] |

### 2.2 Bedrock AgentCore (pre-existing)

AgentCore reached GA in October 2025 [K]. Documentation read today [D]: 22 Regions including GovCloud, "feature
availability varies by Region". Runtime: session-isolated Firecracker microVMs, sessions up to 8 h. Gateway: tools as
MCP, IAM/OAuth/API keys, $0.005 per 1,000 invocations. Policy: Cedar, deny by default, enforced at Gateway, temporal
policies, $0.000025 per authorization request. Identity: inbound/outbound auth, token vault. Memory, Observability
(OpenTelemetry), Evaluations, Registry, Harness. AgentCore *Connections* is in public preview. **Per-component status
and per-Region availability for eu-central-1 were not stated on the pages read: confirm in the AgentCore developer
guide before adopting a component.**

### 2.4 The ten research steps, per service (brief §5 A–H)

The brief asks for ten steps per service. Step 3 (re:Invent keynote and technical sessions) was **not done**: no
session recordings or transcripts were reviewed for this work; everything below comes from announcement pages,
product pages, FAQs and documentation listed in the research notes. Where a step produced nothing, the cell says NS.

| Service | 1 Announcement | 2 Docs read | 3 Sessions | 4 Architecture (as published) | 5 Integrations | 6 Regions | 7 Status | 8 Limits / pricing | 9 Production-suitable for us now? | 10 Where it belongs |
|---|---|---|---|---|---|---|---|---|---|---|
| **A. AWS Context** | What's New, Dec 1 2026 [AWS] | product, features, pricing pages | not reviewed | context graph (terms, metrics, rules, ontologies, skills) over structured sources; identity-scoped retrieval; MCP tools | S3, Redshift, Athena, Aurora PostgreSQL, RDS for Oracle, DynamoDB, Glue (GA sources); others preview | us-east-1, us-west-2, eu-west-1 | GA | per agent-unit and per GB-month (published); CMK "coming soon"; ISV multi-tenant model NS | no (Region, multi-tenant model, CMK) | Phase 3, per-tenant graph behind `ContextService` |
| **B. AWS Greenlight** | What's New, Dec 1 2026 | product page, FAQ | not reviewed | LLM drafts policies from procedures; automated reasoning verifies rule sets and reachable access; enforcement at AgentCore Gateway or Strands Box | AgentCore Gateway, Strands Box, AWS Context graphs, agent traces | 7 Regions incl. eu-central-1 | Preview | pricing, quotas, policy language NS | no (preview; cannot enforce at our PEP) | advisory analysis of our exported Cedar rules (Phase 2–3) |
| **C. IAM for agents** (agent and workload identity; Credential Broker) | What's New, Dec 1 2026; Nov 29 2026 (broker) | IAM user guide page for the broker | not reviewed | attested workload identity on IAM roles, short-lived JWT/X.509, SPIFFE-compliant, CloudTrail attribution; broker vaults and refreshes OAuth tokens/API keys | EKS, AgentCore Runtime/Gateway; Secrets Manager (broker) | NS (identity); all commercial Regions (broker) | Preview (both) | pricing NS (broker free in preview); on-behalf-of-user delegation NS | no (preview) | Phase 3: platform workloads and silo tenants; broker behind our credential port |
| **D. Bedrock Gateway + smart routing** | What's New, Dec 2026 | product page | not reviewed | central model access with identity, per-user/group dollar limits, allow-lists, aliases, fallback, cost logs; routing within a model family | Anthropic/OpenAI SDKs, Bedrock models, external providers (list NS) | NS | Gated preview | NS; savings figure is an AWS claim | no | Phase 3 provider behind our model gateway |
| **E. Bedrock AgentCore + Strands** | AgentCore GA Oct 2025 [K]; 2026 product page | developer guide pages (runtime, sessions, policy, registry), FAQ, pricing | not reviewed | see §2.5 | — | 22 Regions incl. GovCloud; per-feature NS | GA (components vary) | per-second runtime, per-invocation gateway, per-request policy prices published | selectively (see §2.5) | §2.5 |
| **F. AWS Assurance** | What's New, Dec 1 2026 | — (announcement only) | not reviewed | continuous compliance: resource discovery, evidence, framework mapping, MCP server | AWS Organizations; 600+ resource types incl. AgentCore | 5 Regions, not eu-central-1 | GA | 60-day trial; price NS | for the platform's own compliance once cross-Region assessment is confirmed | Phase 2 platform compliance |
| **G. AWS Continuum** | What's New, Dec 1 2026 | product page, FAQ, features | not reviewed | agent discovery across AWS, Azure, Google Cloud; permission analysis; registry publishing | AWS Agent Registry | 4 Regions incl. eu-central-1 | Gated preview | NS | no | security team view of platform accounts |
| **H. Amazon Ergo and others** | aboutamazon.com (Ergo, partial); What's New (Athena DuckDB); roundup (Claude Managed Agents, Trainium3SR) | partial | not reviewed | Ergo: open-weights model on Bedrock; Athena on DuckDB | Bedrock; Athena | Ergo NS; Athena DuckDB 5 Regions | Ergo label NS; Athena preview; others preview/limited | Ergo price only from third parties | evaluate Ergo as a model option; not assumed | model catalogue entry after evaluation; Athena for analytics (Phase 2+) |

### 2.5 Bedrock AgentCore and Strands: component by component

| Component | What it does (docs read) | Use in this platform | Phase | Why / why not now |
|---|---|---|---|---|
| AgentCore **Runtime** | session-isolated Firecracker microVMs, sessions up to 8 h, framework-agnostic | host for agents that execute code or need long interactive sessions; second implementation of our agent runtime port | 3 | our MVP agents are bounded loops calling our gateways; running them in-process keeps one source of truth for run state |
| AgentCore **Gateway** | APIs/Lambdas as MCP tools, MCP servers, IAM/OAuth/API-key auth; AgentCore Policy enforced here | reach third-party MCP servers and APIs *behind* our tool gateway | 2–3 | our PEP must stay in front (ledger, approvals, tenant policy) |
| AgentCore **Policy** | Cedar, deny by default, temporal policies over session history | evaluate the same Cedar text where AgentCore Gateway is in the path | 3 | our PDP already evaluates Cedar in-process with fail-closed semantics |
| AgentCore **Identity** | inbound/outbound auth, token vault (2LO/3LO) | user-delegated OAuth for connectors (M365, carrier portals) | 3 | not needed for API-key connectors; broker alternative for non-AgentCore compute |
| AgentCore **Memory** | short- and long-term memory with namespaces | adapter behind a `MemoryStore` port, namespace = tenant/agent/user | 2 | MVP has run memory only |
| AgentCore **Observability** | OpenTelemetry, CloudWatch-based | export our traces as OTel | 2 | we keep run traces in our DB for tenant-facing views |
| AgentCore **Evaluations** | built-in and custom evaluators | run evaluation sets before publishing a version | 2 | evaluation sets not built yet |
| AgentCore **Code Interpreter / Browser** | sandboxed code execution and browsing | tools for agents that need them | 3 | no demo needs them |
| AWS **Agent Registry** | catalogue of MCP servers, agents, skills with approval | publish *platform* agents for enterprise customers who use it | 3 | tenant-defined agents live in our registry |
| AgentCore **Harness** | managed agent loop via one API call | alternative harness implementation for simple agents | evaluate | would move budgets and tool checks outside our code |
| AgentCore **Connections** | public preview; shared credentials only | — | — | preview, no per-user OAuth |
| **Strands Agents** SDK | open-source agent SDK (Python, TypeScript, Rust) | possible loop implementation inside a runtime adapter | 3 | keep the harness interface; avoid coupling definitions to one SDK |
| **Strands Box** | open-source local agent sandbox with Cedar-style policy (Greenlight enforcement target) | not used (developer-machine sandbox) | — | not a server-side multi-tenant runtime |

### 2.3 Established services on the critical path

All GA for years [K]. Regional availability in eu-central-1 is from prior knowledge unless marked [D]: confirm with the
AWS Regional Services List during deployment planning.

| Service | Role | eu-central-1 | Notes |
|---|---|---|---|
| Amazon ECS on AWS Fargate (ARM64) | API and worker services | ✔ [K] | Fargate pricing per vCPU-hour and GB-hour; ARM cheaper than x86 [K] |
| Amazon Aurora PostgreSQL Serverless v2 | System of record, RLS, work queue | ✔ ([D] Region support page lists Frankfurt) | Engine version availability per Region varies: check `describe-db-engine-versions` |
| Amazon S3 + AWS KMS | Documents, web assets; encryption keys | ✔ [K] | SSE-KMS with bucket keys |
| AWS Secrets Manager | Tenant connector credentials, platform secrets | ✔ [K] | Tag-based IAM conditions |
| Amazon Cognito | Human sign-in (OIDC), MFA, federation | ✔ [K] | Or the customer's IdP directly |
| Amazon Bedrock (Converse API) | Models | ✔ [K] | Several models in EU Regions are offered through **cross-Region inference profiles** (`eu.` prefix) [K]: data may be processed in other EU Regions; document this for customers |
| Amazon CloudFront + AWS WAF | Edge, TLS, SPA, rate limiting | Global; WAF web ACL for CloudFront lives in us-east-1 [K] | |
| Elastic Load Balancing (ALB) | API ingress | ✔ [K] | Origin restricted by secret header |
| Amazon CloudWatch, AWS CloudTrail, VPC Flow Logs | Observability, audit of infrastructure | ✔ [K] | |
| Amazon SQS, Amazon EventBridge | Phase 2 queue and domain events | ✔ [K] | SQS fair queues for multi-tenant noisy-neighbour mitigation (2025) [K] |
| Amazon Verified Permissions | Optional managed Cedar evaluation | ✔ [K] | Same Cedar text as our PDP |

---

## 3. Region strategy

**Decision: eu-central-1 (Frankfurt) as the primary Region** (ADR-0022).

| Factor | eu-central-1 | eu-west-1 (Ireland) |
|---|---|---|
| Customer expectation for German forwarders ("Made in Germany. Hosted in the EU." [Claim, Zauber]) | Strongest fit | EU, not Germany |
| Critical-path services (ECS, Aurora Serverless v2, Bedrock, Cognito, Secrets Manager) | ✔ | ✔ |
| AWS Context (GA) | ✗ | ✔ |
| AWS Assurance (GA) | ✗ | ✔ |
| Greenlight (preview), Continuum (gated) | ✔ | ✔ |

Consequences: the MVP does not depend on AWS Context or Assurance; both sit behind ports. If a customer accepts Ireland,
a second cell in eu-west-1 can use AWS Context per tenant. Model inference through EU cross-Region profiles keeps
processing inside the EU geography [K], which is stated in the customer DPA.

---

## 4. AWS Well-Architected mapping

| Pillar | Design choices |
|---|---|
| **Operational excellence** | Everything as code (CDK); one image, process roles; run state queryable in SQL; structured logs with correlation ids; alarms + dashboard in the stack; runbooks in [05](05-engineering-documentation.md#5-operational-model) |
| **Security** | OIDC + MFA; least-privilege task roles (tenant secret path + TenantId tag condition); KMS CMKs with rotation; TLS everywhere (`rds.force_ssl`, HTTPS-only CloudFront); private subnets, isolated DB subnets; ALB only reachable via CloudFront secret header; RLS; Cedar PEP; append-only audit; secrets never in prompts/logs (log redaction) |
| **Reliability** | Multi-AZ; Aurora PITR; ECS circuit breaker with rollback; durable workflow state; leases; retries with backoff and jitter; idempotency ledger; graceful shutdown (`stopTimeout`); fail-closed authorization |
| **Performance efficiency** | Async 202 for inbound events; workers scale separately; Graviton (ARM64); Serverless v2 ACU scaling; small-model routing for simple AI steps |
| **Cost optimisation** | Serverless v2 min 0.5 ACU in dev; one NAT in dev; ARM64; budgets per tenant; cost attribution per run; interface endpoints only in prod |
| **Sustainability** | ARM64; scale to small in dev; small models by default |

**Risks per pillar (what is not yet good enough, and the mitigation planned).**

| Pillar | Risk in the current design | Mitigation / phase |
|---|---|---|
| Operational excellence | no CI/CD pipeline yet (POC deploys with `cdk deploy`); no runbooks exercised | pipeline with waves (03 §15 diagram), game days before GA (Phase 2) |
| Security | MFA optional; shared NAT egress for all tenants; secrets protected by code + tag condition, not per-tenant STS sessions | enforce MFA for admins; per-host egress allow-lists; STS session tags per tenant (Phase 2) |
| Reliability | Aurora is a single point of failure per cell; no restore test; no load test | Multi-AZ prod, restore drill, k6 load test as Phase 2 exit criterion, cells (Phase 3) |
| Performance efficiency | polling claim loop; branches within one run are sequential | SQS wake-ups, partitioned `work_items`, intra-run concurrency (Phase 2) |
| Cost optimisation | Aurora baseline dominates small cells; interface endpoints cost per AZ | right-size min ACUs, endpoint-vs-NAT review per stage, tenant density per cell |
| Sustainability | idle baseline capacity in every cell; model calls are the largest energy and cost driver per run | ARM64, scale-in on idle stages, small models by default, deterministic steps before AI steps (only discrepancies reach the agent), retention limits on logs and traces |

**Generative AI Lens** (AWS published a Well-Architected Generative AI Lens [K]): prompt/data separation, model choice
per task, guardrails, evaluation, cost monitoring per request: reflected in the harness design, the model gateway, and
the evaluation roadmap (FR-19).

---

## 5. SaaS Lens mapping

| SaaS Lens topic | Our design |
|---|---|
| Silo / pool / bridge isolation | Pool by default (RLS); silo = dedicated stack + account for the `regulated` plan; bridge modelled (ADR-0002) |
| Tenant context propagation | Token selects tenant; principal re-loaded per request; `tenantId` carried in every service call, DB session (`app.tenant_id`), audit, usage, logs |
| Identity | One user identity, many memberships; IdP federation per tenant (Phase 2) |
| Onboarding | Automated provisioning (`provision` CLI / API): tenant, limits by plan, owner, workspace, default policies, audit |
| Tiering | Plans set limits (runs/min, concurrency, budget, iterations, nodes, disabled node types) and isolation tier |
| Metering and billing | `usage_events` per model call/tool/run with cost; per-tenant budget; export to billing (Phase 2) |
| Noisy neighbour | Per-tenant admission control, fair queue claim, per-tenant tool rate limit, per-model breakers |
| Tenant-aware operations | Run state and audit filterable by tenant; dashboards per cell; tenant-level alarms (Phase 2) |
| Data partitioning | `tenant_id` on every row; S3 `tenants/<id>/`; secrets `…/tenants/<id>/…` |
| Cell-based architecture | `tenants.cell`; identical stacks per cell; Phase 3 router |

**Control plane and application plane (AWS SaaS Factory terms) [K].** AWS SaaS guidance and the open-source SaaS
Builder Toolkit (SBT) split a SaaS system into a **control plane** (onboarding, tenant management, identity, metering,
billing, system admin) and an **application plane** (the multi-tenant workload), integrated through events. We use the
same split: our control plane is the API's tenancy, identity, definitions, versions, limits, policy and usage
modules; our application plane is the workflow, agent and integration execution plus the tenant data plane
([03 §2](03-system-design.md#2-planes-and-components), diagram 07). We do not use SBT itself in the MVP (one deployable is
simpler); its event contract (tenant onboarding/offboarding events on EventBridge driving provisioning in the
application plane) is the model for Phase 3 silo provisioning.

---

## 6. Service selection: decisions and alternatives

| Capability | Chosen | Alternatives considered | Why |
|---|---|---|---|
| Compute | **ECS Fargate** (ARM64) | Lambda; EKS; AgentCore Runtime | Long-lived workers with leases and DB pools fit containers; no cluster to operate (vs EKS); Lambda's 15-min limit and connection churn don't fit the worker; AgentCore Runtime is attractive for isolating *code-executing* agents (Phase 3) but our agents are bounded loops calling our gateways |
| Workflow execution | **Own engine on Postgres** | Step Functions; Temporal (self-hosted or cloud); n8n | Tenant-authored graphs need per-tenant fairness, quotas, policy-bound approvals and UI-renderable state; Step Functions per-tenant state machines add quotas/IAM sprawl and per-transition cost; Temporal adds a second stateful system; n8n licence (ADR-0004, ADR-0023) |
| System of record | **Aurora PostgreSQL Serverless v2** | DynamoDB; DocumentDB/MongoDB Atlas; RDS PostgreSQL | RLS for pooled isolation, transactions for outbox + ledger, JSONB for definitions, SQL for audit/usage; Serverless v2 scales with load |
| Work queue | **Postgres `work_items`** (Phase 2: SQS) | SQS now; Redis/Bull | Same-transaction enqueue (no dual write); fair claim in SQL; SQS fair queues later at higher throughput |
| Authorization of business actions | **Cedar in-process** (cedar-wasm), rules in Postgres | Amazon Verified Permissions; AgentCore Policy; Greenlight; OPA | No network hop on every tool call, fail-closed semantics we control, Cedar text portable to AVP/AgentCore Policy; Greenlight is preview and enforces only at AgentCore Gateway/Strands Box |
| Models | **Amazon Bedrock** via our model gateway | Direct provider APIs; Bedrock Gateway | EU data processing, IAM, one bill; gateway keeps tenant budgets/routing ours |
| Human identity | **Cognito** or customer IdP (OIDC) | IAM Identity Center; Auth0/Okta | Cognito is AWS-native and supports federation; customer IdPs plug in via OIDC config |
| Secrets | **Secrets Manager** (tenant paths + tags, KMS CMK) | Parameter Store SecureString; DB-encrypted (dev only) | Rotation, auditing, per-secret IAM conditions |
| Documents | **S3** with KMS, tenant prefixes | EFS; DB blobs | Cost, durability, lifecycle |
| Knowledge retrieval | **Postgres full-text** (POC) → pgvector / Bedrock Knowledge Bases | OpenSearch Serverless; AWS Context | Simplest thing with RLS; vector search is a port swap; AWS Context not in eu-central-1 and multi-tenant model NS |
| Edge | **CloudFront + S3 + ALB** with origin secret | API Gateway; Amplify Hosting | Single domain for SPA + API, WAF at edge; ALB suits long-lived API containers |
| Observability | **CloudWatch** (logs, metrics, alarms, Container Insights) + run traces in DB | X-Ray / ADOT; Datadog (Zauber's stack [Claim]) | Native and in-stack; OpenTelemetry export in Phase 2 keeps Datadog an option |

### 6.1 Stack evaluation catalogue (the nine questions)

For every service the brief lists: **(1)** why selected or not, **(2)** alternatives, **(3)** limitations, **(4)**
operational complexity, **(5)** scalability, **(6)** security implications, **(7)** pricing dimensions, **(8)** MVP?,
**(9)** evolution. Columns 1+2 are merged. Pricing is given as the billing dimension only (prices change and are
modelled in [05 §8](05-engineering-documentation.md#8-cost-analysis)); capability statements are [K] unless the
service appears in §2 with a source.

**Compute**

| Service | (1–2) Decision and alternatives | (3) Limitations | (4) Ops | (5) Scale | (6) Security | (7) Pricing | (8) MVP | (9) Later |
|---|---|---|---|---|---|---|---|---|
| ECS on Fargate | **selected** for API and workers; vs Lambda, EKS, EC2 | task start latency (tens of seconds) limits burst scaling; no GPU | low: no nodes, rolling deploys | service autoscaling on CPU/requests | task roles, private subnets, no SSH | vCPU-hour + GB-hour (ARM cheaper) | yes | Fargate Spot for workers; per-cell services |
| Lambda | not for workers (15-min limit, connection churn to Postgres); fine for glue (e.g. SES inbound, schedulers) | duration and payload limits; cold starts | lowest | very high concurrency | per-function roles | requests + GB-seconds | no | connector isolation for third-party connectors; webhook buffering |
| EKS | rejected for MVP | cluster operations, upgrades, add-ons | high | very high | pod identity, network policies | cluster-hour + nodes | no | only if the organization standardises on Kubernetes or needs IAM agent identity on EKS |
| Agent execution infra (AgentCore Runtime) | Phase 3 for code-executing agents | session model and limits per docs; tenant mapping is ours | low (managed) | managed | microVM isolation per session | vCPU-hour + GB-hour, per second | no | see §2.5 |

**API and networking**

| Service | (1–2) Decision and alternatives | (3) Limitations | (4) Ops | (5) Scale | (6) Security | (7) Pricing | (8) MVP | (9) Later |
|---|---|---|---|---|---|---|---|---|
| CloudFront | **selected**: one domain for SPA, API and hooks; vs Amplify Hosting, API Gateway edge | cache behaviours must not cache API responses (configured) | low | global | TLS, security headers, WAF attachment, origin secret | requests + data out | yes | multi-Region origins (Phase 4) |
| ALB | **selected** for API ingress; vs API Gateway (REST/HTTP), NLB | no request-level auth/throttling per tenant (done in app) | low | automatic | reachable only via CloudFront prefix list + secret header | hours + LCUs | yes | per-cell ALBs behind a cell router |
| API Gateway | not selected: per-request cost and integration timeout limits [K] add little over ALB for a container API; usage plans are per API key, not per our tenant | timeouts, payload limits | low | high | IAM/JWT authorizers | per request | no | public developer API with usage plans (Phase 3) |
| WAF | optional web ACL (CDK parameter) | rule tuning needed | low–medium | managed | managed rule groups, rate-based rules | per ACL, rule, request | optional | enable in prod with managed rules + rate limits |
| VPC, subnets | **selected**: public/private/isolated, 2 AZs | NAT is a shared egress path | low | — | segmentation, SGs, Flow Logs | NAT hours + GB | yes | IPAM per cell |
| VPC endpoints | gateway (S3) everywhere; interface endpoints in prod | interface endpoints cost per AZ | low | — | AWS API traffic stays private; endpoint policies | hourly per AZ + GB | prod only | endpoint policies restricting to our accounts |
| PrivateLink | Phase 2–3 for customer private APIs (TMS on-prem/VPC) | customer must expose an endpoint service | medium (per customer) | per endpoint | no public exposure of customer systems | per endpoint-hour + GB | no | standard connector option for enterprise |

**Event-driven**

| Service | (1–2) Decision and alternatives | (3) Limitations | (4) Ops | (5) Scale | (6) Security | (7) Pricing | (8) MVP | (9) Later |
|---|---|---|---|---|---|---|---|---|
| SQS | Phase 2 as wake-up signal (state stays in Aurora); vs Postgres-only queue | at-least-once delivery; separate system to reason about | low | very high; fair queues for multi-tenant | queue policies, KMS | per request | no (Postgres outbox) | fair queues keyed by tenant |
| EventBridge | Phase 2 for platform domain events (tenant created, run completed) and Scheduler for cron triggers | event size limits; at-least-once | low | high | resource policies | per event / per schedule invocation | no | tenant-facing event subscriptions |
| SNS | **selected** for alarm notifications | fan-out only | low | high | topic policies | per publish | yes | tenant notifications via e-mail/chat connectors instead |
| Kinesis Data Streams | not selected: no streaming workload in the MVP; Firehose for audit/usage export later | shard management (provisioned) | medium | very high | KMS | shard-hour or on-demand | no | Firehose → S3 for analytics (Phase 2) |

**Workflow orchestration** — see [03 §5.2](03-system-design.md#52-engine-options-compared): own engine selected;
Step Functions for platform pipelines (provisioning, export) in Phase 2; Temporal re-evaluated at scale.

**Databases**

| Service | (1–2) Decision and alternatives | (3) Limitations | (4) Ops | (5) Scale | (6) Security | (7) Pricing | (8) MVP | (9) Later |
|---|---|---|---|---|---|---|---|---|
| Aurora PostgreSQL Serverless v2 | **selected** system of record | single writer per cluster; ACU scaling has a floor | low–medium (managed; migrations ours) | readers; cells | RLS, KMS, TLS, IAM auth possible | ACU-hours + storage + I/O | yes | I/O-optimised config at volume; bridge tier per tenant |
| RDS PostgreSQL | alternative with fixed instances | manual scaling | low–medium | vertical + replicas | same | instance-hours | no | silo tenants with steady load |
| DynamoDB | not selected for core entities (no RLS, no multi-row transactions across our model at this simplicity, harder ad-hoc audit queries) | data modelling up-front | low | virtually unlimited | IAM fine-grained access by partition key | on-demand requests or capacity | no | high-volume idempotency or rate-limit counters if Postgres becomes the bottleneck |
| ElastiCache (Valkey/Redis) | not selected | another stateful system | medium | high | in-VPC, auth | node-hours or serverless | no | shared token buckets and breaker state across workers (Phase 2) |
| OpenSearch Serverless | not selected | minimum capacity cost per collection [K] | low–medium | high | collection policies | OCU-hours | no | if hybrid search over large corpora outgrows pgvector |

**Storage and knowledge**

| Service | (1–2) Decision and alternatives | (3) Limitations | (4) Ops | (5) Scale | (6) Security | (7) Pricing | (8) MVP | (9) Later |
|---|---|---|---|---|---|---|---|---|
| S3 | **selected** for documents and web assets | request-rate limits per prefix (spread keys by tenant prefix) [K] | low | unlimited | KMS, prefix-scoped IAM, Block Public Access, OAC | GB-month + requests | yes | Object Lock for audit archive |
| Postgres full text → pgvector | **selected** (FTS now) | FTS is lexical only | low | with Aurora | RLS applies | included | yes (FTS) | pgvector hybrid search (Phase 2) |
| Bedrock Knowledge Bases | candidate | per-tenant KB or metadata filtering needed | low | managed | IAM, KMS | by underlying store + model calls | no | managed ingestion for large tenants |
| AWS Context | Phase 3 | §2.4 | low | managed | identity-scoped retrieval | agent-units + GB-month | no | §2.4 |

**AI and models** — Bedrock (selected, via our model gateway); AgentCore and Strands (§2.5); Bedrock Gateway,
Greenlight, Ergo (§2.4); external providers (OpenAI-compatible endpoints) as additional `ModelProvider`s when a tenant
requires a model not on Bedrock, with data-processing terms reviewed per provider.

**Security**

| Service | (1–2) Decision and alternatives | (3) Limitations | (4) Ops | (5) Scale | (6) Security | (7) Pricing | (8) MVP | (9) Later |
|---|---|---|---|---|---|---|---|---|
| IAM | **selected**: task roles, least privilege, tag conditions | roles are per workload, not per tenant-defined agent | low | — | foundation | free | yes | STS session tags per tenant; agent identity (preview) |
| IAM Identity Center | **selected for workforce access** to AWS accounts (operators), not for tenant users | not a customer identity store for SaaS end users | low | — | SSO + permission sets | free | landing zone | — |
| Cognito | **selected** for tenant users (or federation to the customer IdP) | per-pool customisation limits | low | high | MFA, PKCE, advanced security features (paid tiers) [K] | MAU tiers | yes | per-tenant IdP federation |
| Secrets Manager | **selected** | API rate limits per account (cache needed) | low | high | KMS, resource tags, rotation | per secret-month + API calls | yes | rotation Lambdas per connector type |
| KMS | **selected** (CMKs per stage) | key policy complexity | low | high | envelope encryption, rotation | per key-month + requests | yes | per-tenant keys for bridge/silo (BYOK) |
| CloudTrail | **selected** (org trail in landing zone) | data events cost extra | low | — | AWS API audit | management events (first trail) free; data events per event | yes | Lake/Athena queries |
| Security Hub | landing zone (security account) | findings need triage process | low–medium | org-wide | CSPM | per check/finding | landing zone | automated remediation |
| GuardDuty | landing zone | — | low | org-wide | threat detection (CloudTrail, VPC, DNS, runtime) | by analysed volume | landing zone | runtime monitoring for ECS |
| AWS Assurance | Phase 2 for platform compliance evidence | §2.4 | low | org-wide | evidence collection | trial; NS | no | SOC 2 / ISO 27001 |
| Organizations | **selected** for the landing zone (diagram 02) | SCP design effort | low | — | SCPs as guardrails | free | landing zone | account per silo tenant |

**Observability**

| Service | (1–2) Decision and alternatives | (3) Limitations | (4) Ops | (5) Scale | (6) Security | (7) Pricing | (8) MVP | (9) Later |
|---|---|---|---|---|---|---|---|---|
| CloudWatch | **selected**: logs, metrics, alarms, dashboard | high-cardinality metrics are costly (tenant as log field, not metric dimension) | low | managed | log encryption, retention | GB ingested + stored, metrics, alarms | yes | EMF metrics for top tenants |
| X-Ray / OpenTelemetry (ADOT) | Phase 2 | sampling decisions | low–medium | managed | — | traces recorded/scanned | no | distributed traces across connectors |
| Managed Grafana | only if operators need cross-account dashboards beyond CloudWatch | another tool to manage | low | managed | Identity Center auth | per editor/viewer | no | Phase 3 |

### 6.2 Infrastructure as code: CDK vs Terraform vs CloudFormation

| Criterion | AWS CDK (TypeScript) — **selected** | Terraform / OpenTofu | CloudFormation (YAML/JSON) |
|---|---|---|---|
| Language | same language as the platform (TypeScript); constructs, loops, types | HCL; modules | declarative templates |
| Engine and state | synthesises CloudFormation; AWS keeps state, rollback on failure | own state file (S3 + lock) to manage; plan/apply | AWS keeps state, rollback |
| Multi-cloud / non-AWS resources | limited (custom resources) | strongest (providers for Datadog, Okta, GitHub, …) | limited |
| Testing | assertion tests in the same test runner (we have 9) | `terraform test`, Terratest | cfn-lint, cfn-guard |
| New AWS features | L1 constructs generated from CloudFormation; L2 lag | provider releases follow quickly [K] | native, sometimes later than APIs |
| Drift and imports | CloudFormation drift detection; imports possible | plan shows drift; import blocks | drift detection |
| Team fit | one team, TypeScript everywhere, AWS-only | ops teams with Terraform standards | small static stacks |

Decision: **CDK** for the platform (one language, constructs for cells, assertion tests, CloudFormation rollback).
Terraform is the reasonable choice for the *organization's* SaaS tools around AWS (IdP, observability vendor, Git
hosting) if needed; the two do not manage the same resources. Raw CloudFormation is what CDK emits; we do not author it.


A managed service moves from "adapter/advisory" to the critical path only when **all** hold:

1. **GA** in the Regions where our tenants' data lives (eu-central-1 first).
2. A **multi-tenant model** compatible with pooled SaaS (per-tenant isolation, quotas and attribution), or a clean
   per-tenant (silo) deployment model.
3. **Enforcement at or behind our PEP**, or our PEP can delegate to it without losing fail-closed semantics and audit.
4. **Pricing** published and modelled per tenant.
5. **Exit path**: the data and rules stay in our source of truth (e.g. Cedar text in Postgres).

| Service | Earliest phase | Blocking criteria today |
|---|---|---|
| Greenlight | Phase 3 (advisory in Phase 2) | 1 (preview), 3 (enforces only at AgentCore Gateway / Strands Box), 4 |
| AWS Context | Phase 3 (eu-west-1 cell or when in eu-central-1) | 1 (not in eu-central-1), 2 (multi-tenant model NS), CMK "coming soon" |
| Bedrock Gateway | Phase 3 | 1 (gated preview), 4 |
| IAM agent identity | Phase 3 (platform workloads, silo tenants) | 1 (preview), on-behalf-of-user delegation NS |
| IAM Credential Broker | Phase 3 | 1 (preview) |
| AgentCore Runtime / Gateway / Identity | Phase 2–3 per component | confirm per-component status and eu-central-1 availability |
| AWS Assurance | Phase 2 (platform compliance) | not in eu-central-1 (assess whether it can evaluate resources there: NS) |

---

## 8. What we explicitly did not assume

- No benchmark numbers for any AWS service (latency, throughput) are used as facts in this design.
- No AWS price is used as a verified figure: the cost model in [05](05-engineering-documentation.md#8-cost-analysis)
  is parametric, with reference prices labelled for verification.
- No preview service is required for the POC to run, locally or on AWS.
