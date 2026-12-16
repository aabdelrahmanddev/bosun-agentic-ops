# Bosun: system design for a governed agentic workflow operating system

| | |
|---|---|
| Status | **Approved design; Phase A built, not yet deployed (2026-12-13).** Sections 1–15 are the design as approved. §16 lists where the build differs and why. |
| Date | 2026-12-12 |
| Basis | The documentation in `docs/` only. No code, script, log or execution output was read or run. Where the docs point at code, the reference is treated as a statement of intent. |
| AWS facts | Checked against official AWS documentation on 2026-12-12. Labels: **[V]** read on an AWS page that day · **[K]** prior knowledge, not re-read · **[3P]** third-party source · **`UNVERIFIED`** the AWS pages read do not state it. Every `UNVERIFIED` item has a fallback in §4. |
| Assumptions | Numbered `A-01` … in §15.1. Decisions are numbered `TD-01` … in §12. |

---

## 1. Executive summary

**What it is.** A multi-tenant platform on which a company turns its repeated operational tasks into versioned
workflows, runs them with AI agents that are grounded in the company's own ontology and context graph, and governs
every action with formally verified policy that is enforced outside the agent. The POC's principle stays: *agents
propose; deterministic controls decide and execute.*

**The architecture in one paragraph.** A pooled **control plane** (web app, API, registry on Aurora PostgreSQL with
row-level security, compiler, approvals, evaluation) lives in a cell account and holds definitions and metadata only.
The product is **self-service only** (decided on 2026-12-12): there is no enterprise tier and no AWS account per
tenant. The **data plane** is a set of small pooled AWS accounts, 8 tenants each at default quotas. A company signs
up and gets a slice of one, with its own gateways, policy engines, company context graphs and tenant-scoped credentials. Every tenant has a test and a prod environment, each with its own context graph (decided on 2026-12-13). A free trial is a test-only slice in separate trial accounts; prod is created when the company starts paying (TD-25). A workflow is a
declarative **Workflow Spec** plus **Agent SOPs**. The compiler turns a version into a release bundle: an AWS Step
Functions Standard state machine (durable execution), a Strands agent configuration on Amazon Bedrock AgentCore
Runtime, tool bindings on the tenant's AgentCore Gateway, and a Dogwood policy set. Every tool call, from an agent or
from a deterministic step, goes through that gateway. There, Policy in AgentCore decides (default deny), and a request
interceptor backed by a tenant-local ledger enforces idempotency, approval tokens bound to the exact action, and
durable cumulative limits. **AWS Greenlight** is the design-time workbench that drafts, verifies and replays the
policies of each vertical pack; a tenant's own policies are proven per call by an automated pipeline (TD-24). **AWS Context** serves the ontology and context graph over MCP under the caller's own IAM identity.
**Amazon Quick** is not part of the first release (decided on 2026-12-12); agents are built with Strands only.

**Top five decisions**

| # | Decision | Rejected alternative |
|---|---|---|
| TD-01 | Bridge tenancy for a self-service product: pooled control plane; data plane in small pooled accounts of 8 tenants. Every tenant has its own gateway, policy engine and context graph in test and in prod | An AWS account per tenant; one large shared account |
| TD-03 | Durable execution on Step Functions Standard, compiled from the Workflow Spec | Keep the POC's own Postgres engine; Lambda durable functions |
| TD-06 | Enforcement at AgentCore Gateway + Policy (Dogwood, default deny). Greenlight authors and verifies; it is never in the request path | The POC's in-process Cedar decision point; Greenlight as a runtime service (it is not one) |
| TD-07 | A gateway interceptor plus a tenant ledger owns idempotency, approval binding and cumulative limits that outlive a policy session | Rely on Dogwood temporal policies alone (24-hour window, per session) |
| TD-09 | Agents query AWS Context directly over MCP with a persona IAM role, plus a compile-time context pack | Route context queries through the gateway (collapses caller identity) |

**Top five risks**

| # | Risk | Mitigation |
|---|---|---|
| R-01 | Greenlight is in preview, has no documented API, and is an interactive coding-agent plugin on a workstation | Policies are plain Dogwood in our registry. Tenants' own policies do not depend on it (TD-24). Fallback: AgentCore Policy authoring and analysis (GA) plus our own replay harness |
| R-02 | Several gateway behaviours we depend on are not documented (interceptor failure mode, interceptor order versus policy for MCP targets, engine-outage behaviour) | Phase A conformance tests; a must-deny canary per gateway; fallback of a tool-proxy target that fails closed by construction |
| R-03 | AWS Context exists in one EU Region (eu-west-1), ontologies are preview, the graph has no documented rollback | Context pack compiled into each agent version; ontology versioned as Turtle in our registry; region loss is a stated limitation |
| R-13 | Tenant isolation in the data plane rests on IAM tags and correct configuration, not on an account boundary; open sign-up also invites abuse | Tenant always derived from infrastructure the deployer set; small pools; cross-tenant probes in every release; trial budgets and verified senders (§6.12) |
| R-05 | A live demo on real models and preview services is nondeterministic and slow in places | Denial and recovery are caused by structure, not by model luck; fixed model IDs; seeded data; disclosed pre-computed stages (§13.6) |

---

## 2. POC reconstruction and gap analysis

### 2.1 What the POC is, according to its documentation

**Problem.** Operations teams in freight forwarding and customer support repeat the same document-driven tasks.
Chat assistants cannot be trusted with write access, and classic workflow tools cannot read unstructured input. The
POC ("Bosun") proposes governed agents inside durable workflows.

**Target users (from the docs).** Automation lead and workflow builder (Ben), operations approver (Carla), finance
approver (Frank), tenant owner (Anna), operator (Dev), consultant with several tenants (Mia), forward-deployed
engineer, platform SRE.

**Workflows demoed.**

| Demo | Flow | What it showed |
|---|---|---|
| Hanse Freight: carrier manifest processing (13 nodes) | Signed webhook → extract → load booking → validate (ISO 6346 check digit, weight tolerance) → agent investigates discrepancies → approval → TMS update → notify | Clean manifest, weight mismatch (19,700 kg against 18,200 kg), bad check digit, prompt injection ("cancel shipment") refused |
| Northwind: e-mail to ticket with policy-gated refund | E-mail → classify → ticket → refund proposal → policy → approval | €240 approved within the approver's €500 limit, €650 routed to finance, €7,500 denied |

**Components and how they connect.** One modular monolith in Node.js/TypeScript (Fastify API and worker from the same
image), a React + React Flow editor, Aurora PostgreSQL Serverless v2 with forced row-level security (pool isolation;
silo and bridge are modelled only), the platform's own durable engine on Postgres (transactional outbox, leases, fair
claim per tenant, checkpoint before side effects, idempotency ledger), its own agent harness, its own model gateway
(tiers, budgets, fallback, circuit breaker) and its own tool gateway as the policy enforcement point (grant → schema →
in-process Cedar decision → egress rules → approval bound to an action hash → ledger → secret → connector). Target
deployment: ECS Fargate, CloudFront, Cognito, Secrets Manager, KMS in eu-central-1, defined in CDK. About 45
decision records (ADR-0001 to ADR-0040 and B1 to B6).

**How each of the three AWS capabilities was actually used.** This is the main correction to the brief. The brief
says the intent was to combine them. The documentation records that all three were deliberately kept off the critical
path:

| Capability | Stated intent in the brief | What the POC docs record |
|---|---|---|
| AWS Greenlight | Draft, verify and enforce policy | Advisory only, never on the enforcement path (ADR-0011). Policies are hand-written Cedar evaluated in-process |
| AWS Context | Ontology and context graph over MCP | Not used. Deferred to "Phase 3" behind a `ContextService` port. Knowledge is Postgres full-text search (ADR-0016, ADR-0030). No ontology, no graph |
| Strands / Amazon Quick / AgentCore | Build and run agents | Not used. Own harness and gateways (ADR-0008, ADR-0024). Quick appears only as a competitor in the research notes |

**What the demo ran on.** A deterministic, pattern-based demo model; in-process sandbox connectors; a dev login;
embedded PGlite. The docs state plainly that the system was never deployed to an AWS account, never load-tested, has
no evaluation suite, and uses lexical retrieval. So the demo requirement in the brief (every step on a real model) is
not met at any model step today.

**Fair credit.** The control design is not amateur: default-deny policy, approvals bound to the exact action,
an idempotency ledger, separation of duties, egress rules, the Rule of Two publish check and forced RLS are the right
ideas, and the docs are candid about limits. What is missing is the three AWS pillars, real execution, and proof.

### 2.2 Gap analysis against production standards

| Area | Gap | Why it matters | Severity |
|---|---|---|---|
| **Reliability** | Never deployed to AWS; every behaviour is proven only in one process on PGlite | No evidence the design survives real networks, real failover or real concurrency | Critical |
| | Model path exercised only with a deterministic stand-in | Throttling, malformed output, latency and nondeterminism are untested; the central claim is unproven | Critical |
| | Own durable engine on Postgres with no load, soak or chaos test | Scheduler correctness (leases, fencing, replay) is the hardest code in the system and the team owns all of it | High |
| | Connectors are in-process sandboxes | "Side effect succeeded, acknowledgement lost" was never met against a real remote system | High |
| | RPO/RTO and SLOs are targets with no measurement and no restore drill | Recovery that has not been rehearsed does not exist | High |
| | Budgets checked without reservation (listed as open in the docs) | Concurrent calls overshoot a budget | Medium |
| **Scalability** | No load test, no capacity model against Bedrock quotas | The first bottleneck (model tokens per minute) was not sized | High |
| | One account and one Aurora writer for all tenants; queue is polled | Bedrock quota and database are shared fate across tenants | High |
| **Security & governance** | Policy decision point runs inside the worker process next to the harness and connectors | A defect or compromise in the worker bypasses enforcement; it is not outside the agent's process | High |
| | No formal verification of policies; Greenlight advisory | Nobody can state what the policy set guarantees | High |
| | No cumulative or temporal action limits (only per-call rules and model budgets) | Ten allowed €240 refunds are as bad as one €2,400 refund | High |
| | Audit and usage are append-only tables in the application database | A platform operator or a database-level defect can alter them; not an immutable trail | High |
| | Application connects with the database owner login (listed as open) | RLS can be bypassed by the role that owns the tables | High |
| | Shared tenant connection credentials; no user identity reaches the tool | No per-user accountability at the system of record | Medium |
| | No content guardrail layer; CloudFront→ALB over HTTP until a domain exists | Defence in depth is thin at the edges | Medium |
| **Multi-tenancy** | Pool only; isolation holds in Postgres but models, logs, keys and cost are pooled | No per-tenant blast radius, quota or key; no path for a regulated tenant | Medium |
| | RLS bypass list (`db.system`) is a reviewed convention | Each new call site is a new cross-tenant risk | Medium |
| **Data & context quality** | No ontology, no context graph, lexical search only | Agents are not grounded in company semantics; relative to the stated intent this pillar is absent | Critical |
| | Retrieval is not permission-aware against source ACLs; no freshness or versioning; no poisoning controls beyond tags | Leaks through retrieval and stale or planted knowledge are both possible | High |
| **Evaluation** | None: no eval sets, no regression gate, no online quality signal | A prompt, model or policy change ships blind | Critical |
| **Observability** | Traces live in the application database; no OpenTelemetry; SLO dashboards unmeasured | No cross-service trace, and trace volume grows the transactional store | High |
| **Cost** | Parametric cost model on unverified prices; nothing measured | Unit economics are unknown | Medium |
| **Operability** | Deployment path synthesized but never exercised; runbooks unrehearsed; migrations run at task start | First production deploy is also the first test | High |
| | Only draft → publish; no test, staging or prod promotion | No safe place to try a change against real integrations | High |
| **Developer & user experience** | No natural-language path from a described task to a workflow (only an agent-spec draft endpoint) | The business user still needs a builder | Medium |
| | Approvals only in the web inbox; expression editing needs technical users | Slow approvals stall runs | Medium |
| | Docs disagree on test counts (144 in the walkthrough and POC doc, 107 in the pitch) | Small, but it erodes trust in the other numbers | Low |

---

## 3. Requirements

### 3.1 Personas and their jobs

| Persona | Job to be done | Success looks like |
|---|---|---|
| **Business process owner** (head of ocean import) | Decide which repeated tasks are worth automating; own the outcome | A ranked list of candidates, and weekly numbers on volume, touch rate and money saved |
| **Workflow author** (automation lead) | Describe a task, review the generated workflow, test it, promote it | A task described in the morning is running in test by the afternoon |
| **Domain expert** (senior operator) | Review and correct the ontology and the business rules | Every rule an agent uses can be traced to something an expert approved |
| **Approver** (ops lead, finance) | Decide on exceptions quickly with the evidence in front of them | One screen, the exact action, the reason it needs a human, a decision in under a minute |
| **Operator** | Watch runs, clear stuck ones, reconcile unknown outcomes | A queue of items that need a person, each with a next action |
| **Platform admin** (tenant) | Connect systems, manage users, budgets and environments | No credential is ever typed into a prompt or a definition |
| **Self-serve owner-operator** (small company; often one person who is admin, author and approver) | Sign up, connect two or three systems, start from a template, stay within safe limits without hiring an expert | First governed run within half an hour of sign-up; no policy or ontology work required to be safe |
| **Security / compliance officer** | Author and approve policy; know what is guaranteed | A statement of what the policy set proves, and an alarm when enforcement changes |
| **Auditor** | Reconstruct who or what did what, under which policy and approval | A tamper-evident record per run that does not depend on trusting the platform operator |
| **Pack engineer** (ours: a policy engineer and a domain expert) | Build and maintain vertical packs: core ontology, workflow templates, policy variants verified with Greenlight, evaluation suites | Every tenant in a vertical starts from governance that was proven once. Nobody from our side onboards a tenant by hand |
| **Platform SRE** (ours) | Keep the cells healthy; deploy without breaking in-flight runs | SLOs with error budgets and rehearsed recovery |

### 3.2 Core product capabilities

1. **Discover** candidate repeated tasks from procedures, ticket and e-mail volume, and prior runs.
2. **Model** a task as a versioned Workflow Spec with typed steps, tools, inputs and outputs, and approval points.
3. **Compile** a version into a state machine, agents, tool bindings and policy candidates.
4. **Ground** agents in the company's ontology and context graph, filtered by the caller's permissions.
5. **Govern** every action with verified policy, default deny, enforced outside the agent.
6. **Execute durably** across crashes, deploys and model outages with exactly-once effects.
7. **Involve humans** where policy or the workflow requires it, with approvals bound to the exact action.
8. **Observe** every run, step, model call, tool call, decision and cost.
9. **Evaluate** before promotion and continuously in production.
10. **Improve** policies, context and instructions from what the runs show, always through human review.

### 3.3 Functional requirements

| ID | Requirement |
|---|---|
| FR-01 | A tenant admin connects data sources and action systems. Credentials go to a vault through an OAuth flow or a one-time secure form; they never appear in definitions, prompts, traces or logs. |
| FR-02 | The platform drafts an ontology (entities, relationships, business rules) from connected sources. A domain expert reviews, edits and approves each element. Versions are immutable and can be rolled back. |
| FR-03 | The platform builds and refreshes a context graph from connected sources and serves it to agents over MCP. |
| FR-04 | Context retrieval is filtered by the identity on whose behalf the agent acts. A caller never receives data their role cannot read at the source. |
| FR-05 | The platform proposes candidate repeated tasks with volume, rule clarity and risk, from procedures and operational data. |
| FR-06 | A business user describes a task in natural language; the platform generates a Workflow Spec grounded in the ontology and the tool catalogue. Nothing generated runs without human review. |
| FR-07 | Workflow Specs are versioned and immutable once released. Running instances keep their version. |
| FR-08 | The compiler produces a release bundle (state machine, agent configuration, tool bindings, policy candidates, evaluation suite) that is content-addressed and reproducible. |
| FR-09 | Versions are promoted draft → test → staging → prod through gates, and can be rolled back with one action. |
| FR-10 | Each step is typed as deterministic or agentic. The compiler rejects a spec that gives an agent a high-risk write (§6.4). |
| FR-11 | Every tool call passes one enforcement point that neither the agent nor workflow code can route around. No matching permit means deny. |
| FR-12 | Policies are drafted from procedures, the ontology and recorded calls; formally verified; replayed against recorded runs; approved by two people; then activated. Each stage is recorded. |
| FR-13 | Policies can express per-call limits and cumulative or temporal limits per run (count, sum, ordering). |
| FR-14 | A denial is returned to the caller with a stable code, shown to humans with the policy id and reason, and recorded. |
| FR-15 | Every side-effecting tool call carries an idempotency key chosen by the platform, never by the model. A retried call does not repeat the effect. |
| FR-16 | Runs survive process crashes, deploys and model outages and resume from the last completed step. |
| FR-17 | Each side-effecting step declares a compensation or declares that it has none and needs a human. Partial failure triggers compensation in reverse order. |
| FR-18 | Approval steps support required role, monetary limit, separation of duties, expiry, escalation and delegation. Approvals bind to the hash of the exact action. Who may approve is itself a policy decision. |
| FR-19 | An offline evaluation suite exists per workflow. Promotion to staging and prod is blocked when it fails. |
| FR-20 | Online quality, policy-denial rate, escalation rate and human-override rate are tracked per workflow version. |
| FR-21 | Every run has a full trace (steps, model calls, tool calls, decisions, approvals, context references) and a tamper-evident audit record. |
| FR-22 | Cost is attributed per tenant, workflow, version and run. Budgets stop work before the spend, not after. |
| FR-23 | Operators can cancel, redrive, reconcile and compensate runs from a console. |
| FR-24 | *Deferred beyond the first release (decided on 2026-12-12).* Business users can reach governed tools and start governed workflows from Amazon Quick under their own identity. |
| FR-25 | The platform proposes policy, context and instruction improvements from run evidence. A human accepts or rejects each one. |
| FR-26 | A company signs up without us and is provisioned automatically with a default-deny baseline. This is the only way to become a tenant. |
| FR-27 | The platform ships **vertical packs**: a reviewed ontology, workflow templates, verified policy variants, evaluation suites and connector mappings. A tenant adapts a pack through a parameter overlay and through extensions to the ontology, not by editing the pack's core. |
| FR-29 | Every tenant has its own company-wide context graph, built from its own sources and readable by no other tenant. |
| FR-30 | A tenant can write its own policies in plain language. A per-call rule is proven automatically before it enforces; a sequence rule is tested and can be verified by us on request. No custom policy can permit more than the pack's ceiling, and every policy shows its assurance label. |
| FR-31 | A company can try the product free of charge on its own data: a test environment with its own context graph, limited in time and spend. Becoming a paying tenant keeps its definitions, policies and ontology. |
| FR-28 | *Withdrawn on 2026-12-12 with the enterprise tier.* (Was: a tenant can move from the pool placement to its own account.) A tenant can be moved between pool accounts by the platform for rebalancing, without redefining anything. |

### 3.4 Non-functional requirements

All latency figures exclude the response time of the tenant's own systems.

| ID | Requirement | Target |
|---|---|---|
| NFR-01 | Tenants | 2,000 paying self-service tenants at GA, plus up to about 200 trial slices at any time (A-36). Design ceiling: 10,000 before the control plane is split into more cells |
| NFR-02 | Workflows per tenant | 20 typical, 50 at p95, hard limit 500 |
| NFR-03 | Run volume | 100,000 runs/day platform; 50 runs/day per tenant on average; 2,000 runs/day plan cap per tenant |
| NFR-04 | Peak start rate | 11 runs/s platform; 0.22 runs/s for a tenant at the plan cap; 0.5 runs/s busiest pool account (5× the busy-hour mean) |
| NFR-05 | Concurrent runs | 500 executing and 10,000 parked on humans, platform-wide |
| NFR-06 | Control API latency | p99 < 300 ms reads, < 800 ms writes |
| NFR-07 | Trigger acknowledgement | p95 < 500 ms; never acknowledged before the run is durably recorded |
| NFR-08 | Run start (admitted → first step running) | p95 ≤ 3 s |
| NFR-09 | Deterministic step overhead | p95 ≤ 500 ms per step |
| NFR-10 | Governance overhead per tool call | p99 ≤ 250 ms, of which policy decision p99 ≤ 50 ms (≤ 100 ms with temporal conditions), each interceptor p99 ≤ 80 ms |
| NFR-11 | Extraction step (small model) | p95 ≤ 8 s |
| NFR-12 | Agent step | p95 ≤ 60 s; hard timeout 300 s |
| NFR-13 | Approval decision → run resumes | p95 ≤ 5 s |
| NFR-14 | Context query | Search p95 ≤ 2 s; SQL-backed retrieval p95 ≤ 5 s |
| NFR-15 | Availability, control API and trigger ingestion | 99.9 % monthly |
| NFR-16 | Run outcome SLO | 99.5 % of runs complete or park in a human-visible state within their workflow deadline |
| NFR-17 | Correctness invariants | Zero duplicated side effects; zero cross-tenant reads or writes; zero executed actions without a recorded permit. Any breach is a severity-1 incident, not an error-budget item |
| NFR-18 | RPO | ≤ 5 min for control-plane metadata; 0 for committed ledger entries within the Region |
| NFR-19 | RTO | AZ loss: ≤ 5 min, automatic. Region loss: control plane ≤ 4 h by restore; data plane resumes when the Region returns (stated limitation, TD-18) |
| NFR-20 | Cost per run | Mean ≤ $0.06, p95 ≤ $0.25, hard cap $1.00 by default (configurable per workflow); non-model platform cost ≤ $0.005 |
| NFR-21 | Audit retention | Write-once. 7 years is the default for a prod environment, chosen per tenant at onboarding because a compliance-mode retention period can be extended but not shortened [K]. No compliance target backs the 7 years yet (A-32). Test environments and the demo cell use 1 day, so the control is real and the cell can still be removed |
| NFR-22 | Policy activation safety | No policy change reaches enforcement without its checks on record (verification for a pack variant; proof or test results for a custom policy), a replay report, and two confirmations: two distinct people, or in single-operator mode the owner before and after the soak |
| NFR-23 | Deploy safety | A platform deploy does not fail or repeat any in-flight step |
| NFR-24 | Self-serve onboarding | Provisioning after sign-up p95 ≤ 5 min, fully automated; sign-up to first test run ≤ 60 min, of which the first build of the test graph is the part not yet measured (A-29). The prod graph is built at the first promotion to prod |
| NFR-26 | Custom policy turnaround | Per-call rule, from sentence to enforcing in test: p95 ≤ 5 min; a proof job that has no answer in 60 s counts as not proven. Verification request: three working days (my target, not measured) |
| NFR-27 | Free trial | Cost to us per trial ≤ $20 excluding the graph build, which is not measured (A-29): about $3–5 of fixed cost for 14 days plus a usage budget with a hard stop at $10. Conversion: the paid slice is ready p95 ≤ 10 min, and the company keeps working in its trial slice meanwhile |
| NFR-25 | Idle cost of a tenant | ≤ $30 per month of platform infrastructure at a pool of 8 (share of the account plus storage for two graphs) |

### 3.5 Capacity estimates

**Sizing assumptions** (A-01 to A-04, A-23). 2,000 self-service tenants at 50 runs per day on average, with a plan
cap of 2,000 runs per day. 80 % of
volume in 10 business hours. 70 % of runs take the clean path (one extraction, deterministic steps); 30 % take the
exception path (one agent step); 10 % need a human.

| Quantity | Arithmetic | Result |
|---|---|---|
| Busy-hour mean, platform | 100,000 × 0.8 ÷ 36,000 s | 2.2 runs/s |
| Peak, platform | × 5 | 11 runs/s = 667 runs/min |
| Peak, one tenant at the plan cap | 2,000 × 0.8 ÷ 36,000 × 5 | 0.22 runs/s = 13 runs/min |
| Peak, busiest pool account (8 tenants, two of them at the plan cap) | (2 × 2,000 + 6 × 50) × 0.8 ÷ 36,000 × 5 | 0.5 runs/s = 29 runs/min |
| AWS accounts | 2,000 ÷ 8 pool + 200 ÷ 16 trial + cell, log archive, tooling | ≈ 270. The Organizations default of 10 must be raised (up to 50,000 on request) [V] |
| State transitions per run | 0.7 × 10 + 0.3 × 25 | ≈ 15 |
| Gateway tool calls per run | 0.7 × 3 + 0.3 × 8 | ≈ 4.5 |
| Executing at once | 11 × (0.7 × 15 s + 0.3 × 90 s) | ≈ 420 |
| Parked on approval | 10,000/day × 2 h mean wait ÷ 24 h | ≈ 830 (designed for 10,000) |
| Run events to the control plane | 100,000 × 20 | 2 M/day, 23/s mean, 116/s peak |
| Control-plane storage | 100,000 × 8.5 KB/day | 0.85 GB/day; 90 days hot ≈ 77 GB, older partitions archived |

**Against quotas, for the busiest pool account (eu-west-1):**

| Resource | Demand at peak | Quota | Headroom |
|---|---|---|---|
| Step Functions state transitions | 0.5 × 25 = 13/s | 5,000/s bucket and refill [V] | 380× |
| Step Functions StartExecution | 0.5/s | 300/s refill [V] | 600× |
| Gateway tool calls, one tenant at the plan cap | 0.22 × 8 = 1.8/s | 2,000/s per gateway [V] | 1,100× |
| Runtime new sessions | 0.16/s | 25/s [V] | 160× |
| Runtime active sessions | 0.16/s × 60 s ≈ 10 if sessions are stopped at step end; ≈ 140 if left to the 15-minute idle timeout | 2,500 outside us-east-1/us-west-2 [V] | 18× in the worst case; sessions are stopped explicitly anyway |
| Haiku 5.5 tokens/min | 31 × (4,000 + 10 × 600) = 0.3 M | 10 M [V] | 32× |
| Sonnet 5.5 tokens/min | 31 × 0.3 × (24,000 + 10 × 2,400) = 0.45 M | 6 M [V] | 13× |
| Agent Contexts | 16: a test and a prod graph for each of 8 tenants | 20 [V] | 1.25×. **This is the binding limit** |

Output tokens count ten times against the quota for both models [V]. The same arithmetic for a single account
serving every tenant at platform peak gives 6.7 M tokens/min on Haiku and 9.6 M on Sonnet; the Sonnet figure is
above the default quota. That would be solvable with a quota increase. What is not solvable is the 20 Agent Contexts
per account [V]: with a test and a prod context graph per tenant, it sets the pool size at 8 (§5.3). **So no compute, model or
gateway quota shapes this design. One AWS Context quota does.** Everything else has one to three orders of magnitude
of room, which is why nothing more elaborate than admission control and retries is designed for it.

**Cost per run** (model prices are [3P] and `UNVERIFIED` on an AWS page: Sonnet 5.5 $2.20/$11 and Haiku 5.5
$0.11/$0.55 per million tokens in-geo):

| Component | Clean path | Exception path |
|---|---|---|
| Haiku extraction (4,000 in, 600 out) | $0.0008 | $0.0008 |
| Sonnet agent (24,000 in, 2,400 out) | 0 | $0.079 |
| Step Functions ($0.000025 per transition [V]) | $0.0003 | $0.0006 |
| Gateway + Policy ($0.005 and $0.025 per 1,000 [V]) | $0.0001 | $0.0002 |
| Runtime, Lambda, ledger, logs (estimate) | $0.001 | $0.002 |
| AWS Context live queries (*u* agent units at $0.04 [V]) | 0 | $0.04 × *u* |
| **Total** | **≈ $0.003** | **≈ $0.083 + $0.04 *u*** |

Mean ≈ $0.027 + $0.012 *u*. With two units per exception run the mean is about $0.05 and the exception path about
$0.16, inside NFR-20. How many agent units one query consumes is `UNVERIFIED` and is the largest cost unknown; it is
the reason for the compile-time context pack in TD-09.

### 3.6 Non-goals for this version

- Arbitrary user code or a code-interpreter step. Expressions stay a whitelisted function set.
- Process mining from raw event logs or screen recordings. Discovery works from procedures, volumes and runs.
- Fully autonomous agents with unbounded goals. Every agent runs inside one typed step of a workflow.
- Peer-to-peer multi-agent swarms and agent-to-agent protocols across tenants.
- Long-term agent memory (TD-14).
- Multi-Region operation of any kind: neither active-active nor a warm standby with failover (TD-18, confirmed on 2026-12-12).
- An enterprise tier of any kind (decided on 2026-12-12): an AWS account per tenant, tenant-owned keys, forward-deployed onboarding, changes to a pack's core ontology, separate test and prod context graphs, and custom tool targets (§6.12).
- A marketplace of third-party connectors.
- Fine-tuning or hosting models. All inference is Amazon Bedrock on-demand.
- Building policy verification ourselves. If Greenlight is unavailable we fall back to AgentCore Policy analysis, not to a home-grown solver.
- Amazon Quick in any role: neither as a front door nor for workflow steps. The gateway design leaves room to add it later (§6.8).

---

## 4. AWS service verification

Evidence date for every row: 2026-12-12. Rows marked `UNVERIFIED` name the fallback in the last column.

| Service | Status | Features relied on | Regions | Limits and quotas | Could not confirm | Fallback |
|---|---|---|---|---|---|---|
| **AWS Greenlight for Agents** | **Preview**, announced 2026-12-01, "subject to change" [V] | Draft Dogwood from project files, AWS Context, plain-English rules and recorded gateway calls; solver verification over all call sequences in a session; replay of recorded calls; separate approve and activate; Log-only and Enforce at the gateway; rollback [V] | us-east-1, us-east-2, us-west-2, eu-central-1, eu-west-1, eu-north-1, ap-southeast-2. **AWS Context and knowledge-base look-ups run in us-east-1 only** [V] | Runs as a plugin for a coding agent (Kiro, Claude Code, Codex) on macOS/Linux; "runs no server"; one agent per project folder; ≤ 40 policies per simulation, ≤ 200 for property checks, ≤ 10,000 characters per policy; look-back 1 minute to 30 days. **"You need an AWS account with preview access"; how access is granted or checked is not documented.** Setup needs macOS or Linux, Rust, an AWS CLI profile with a non-administrator role, a gateway with a policy engine in the same Region, and a results bucket [V]. Checked on 2026-12-13: it is interactive (browser pages, questions in the coding agent, approvals confirmed by a person); solver checks run in the AWS Greenlight service, which receives recorded calls, policies and the tool schema for each check and does not store them; its IAM policies cover every policy engine and log group in the account and Region unless narrowed with `--policy-engine-id` and `--log-group` [V] | Any API, SDK or IaC resource; use in a pipeline or without a person; use on behalf of customers; pricing; SLA; quotas; multi-party approval; whether the plugin works when the coding agent's model is served by Bedrock | AgentCore Policy natural-language authoring and Cedar analysis (GA) plus our own replay harness over recorded calls. Policies are stored as text in our registry either way |
| **Policy in Amazon Bedrock AgentCore** | **GA** since 2026-03-03 [V] | Cedar and Dogwood; default deny, forbid wins; `ENFORCE` and `LOG_ONLY`; principal from JWT with claims as tags; action `Target___Tool`; conditions on `context.input`; temporal conditions with `count` and `sum`; decision metrics and spans [V]. Checked on 2026-12-13: policy generation from natural language through an API (`StartPolicyGeneration`, `GetPolicyGeneration`); validation on create and update against the tool schema, with automated reasoning for overly permissive, overly restrictive and ineffective policies; `CreatePolicy` and `UpdatePolicy` [V] | Listed with AgentCore in us-east-1, us-west-2, eu-central-1, eu-west-1 [V] | 1,000 engines per account-Region; 1,000 policies per engine; 10 KB per policy; **20 temporal policies per engine; 3 temporal operators per policy; 24-hour maximum window; history is per policy session; changing temporal policies invalidates active sessions (HTTP 409)**; decimals to 4 places; $0.000025 per authorization [V] | Behaviour when the engine is unavailable; decision latency; whether the interceptor sees the policy session header; which model the generation API uses (not named, and prompts may be processed in another Region of the geography [V]); whether temporal blocks are covered by create-time validation | Client treats any non-success as deny; a must-deny canary per gateway pauses admission if a forbidden probe is ever allowed; durable limits live in the interceptor ledger (TD-07) |
| **Cedar symbolic compiler** (`cedar-policy-symcc`; open source, not an AWS service) | Published in the Cedar repository under Apache-2.0 [V, repository read on 2026-12-13] | Compiles Cedar policy sets to solver queries and checks: never errors, always allows, always denies, implies, equivalence, disjointness, each with a counterexample [V] | Runs in our own proof job | A Rust library, no CLI shown; needs the cvc5 solver (the README names 1.3.1) [V] | Whether it accepts the schema and entity model AgentCore uses; whether it covers Dogwood temporal blocks; run time on our policy sets (A-33) | AgentCore Policy's create-time automated reasoning plus replay; the label drops from "proven per call" to "analysed" |
| **AgentCore Gateway** | Listed in all four Regions above; per-component GA label not stated [V] | MCP endpoint; targets: OpenAPI, Lambda, API Gateway, remote MCP; inbound OAuth JWT; outbound credentials from Identity; **one REQUEST and one RESPONSE Lambda interceptor per gateway**, request interceptor can transform and short-circuit; `passRequestHeaders` [V] | As above | 1,000 gateways per account; 100 targets per gateway; 1,000 tools per target; 2,000 tool calls/s; 6 MB payload; 15-minute invocation timeout; interceptors may be retried; $0.005 per 1,000 calls [V] | For MCP targets: interceptor order relative to policy; what happens to the call when an interceptor errors or times out; whether the RESPONSE interceptor runs after a policy denial; adding headers on MCP targets | Design holds in either order (both can only deny). If an interceptor failure does not fail the call, the checks move into a **tool-proxy Lambda target** in front of each real target, which fails closed by construction |
| **AgentCore Runtime** | As above [V] | One microVM per session; immutable versions; custom endpoints pin a version; VPC network mode with ENIs in our VPC and no internet by default [V] | As above | Session ≤ 8 h; idle timeout 15 min by default; synchronous request ≤ 15 min; 25 new sessions/s; **active sessions 5,000 in us-east-1/us-west-2, 2,500 elsewhere**; 10 endpoints per agent [V] | Explicit stop-session behaviour; resume of an agent loop after a crash | Agent steps are restartable as a whole (§6.3); idle timeout set low if stop is not available |
| **AgentCore Identity** | As above [V] | Workload identity; credential providers for OAuth (2LO, 3LO) and API keys; token vault; inbound IdPs Cognito, Okta, Entra ID, Auth0 [V] | As above | No separate charge through Runtime or Gateway [V] | Per-user on-behalf-of tokens for every target type | Service-account connections first; per-user delegation per connector as each is confirmed |
| **AgentCore Observability / Evaluations** | As above [V] | OpenTelemetry spans to the customer's CloudWatch; built-in and custom evaluators, online and on demand; $0.50 per 1,000 evaluation tasks [V] | As above | — | Trace retention; replay | Traces are also written by reference to the tenant bucket; evaluation falls back to Strands Evals and our own graders |
| **AgentCore Memory** | As above [V] | Not used in v1 (TD-14) | — | — | — | — |
| **AWS Context** | **GA** 2026-12-01. **Preview inside it: ontologies, the feedback loop, some sources.** CMK encryption "coming soon" [V] | Agent Context per data estate; structured sources through Glue Data Catalog connections (S3, Aurora PostgreSQL, Redshift, Athena, DynamoDB); unstructured through Bedrock Knowledge Base connections; Turtle ontology upload; curation proposals with accept/reject APIs; MCP endpoint with SigV4; Lake Formation applied at query time; `PutTrace` feedback [V]. IAM resource type `agent-context`; search, traverse, SQL, trace and curation actions take its ARN; each MCP tool call is authorized against the tool's action on the Agent Context, and the docs show a policy limited to one ARN [V]. `aws:ResourceTag` condition [V, from a summarised page]. Ontology induction returns a new draft ontology from a template [V] | **us-east-1, us-west-2, eu-west-1 only; no cross-Region access** [V] | **20 Agent Contexts per account; not in Service Quotas, an increase is requested through AWS Support** [V]; agentic retrieval shares one rate quota per account [V]; storage $5 per GB-month for sources outside AWS structured data services, and building a graph from documents consumes agent units [V, pricing page]; search ≤ 50 results/30 s; traverse depth ≤ 3; SQL ≤ 50,000 rows, 30 s, **2 concurrent queries per account**; MCP body 1 MiB; Aurora metadata refresh up to 24 h; feedback analysis needs traces from ≥ 5 sessions; traces kept ≤ 14 days; $0.04 per agent unit; content under AWS-owned keys [V] | Name of the models it uses; agent units per call and per graph build; how far AWS Support will raise the Agent Context quota; a statement that search and traverse return only the content of the Agent Context named in the call; how account-level ontology resources are scoped in IAM; whether a graph can be exported; graph versioning and rollback; per-caller authorization of knowledge-base retrieval for IAM roles; search and traverse return table and column metadata to every caller [V, a limit not a gap] | Context pack compiled into the agent version; ontology Turtle and curation history versioned in our registry; sensitive documents kept in a separate Agent Context until per-caller document filtering is confirmed |
| **Context Ontology Accelerator** | Open source (Apache-2.0), self-deployed, v0.3.11 [V] | AI-drafted ontology; expert review of every element; immutable versions with deploy and rollback; OWL/Turtle export [V] | Where Neptune, OpenSearch Serverless and Bedrock are available | Not a managed service; we operate it | Which Bedrock model IDs it accepts; inputs beyond documents; step-by-step import into AWS Context | AWS Context's own induced ontology drafts (preview) with review through the curation APIs |
| **Strands Agents** | SDKs: Python 1.69.0, TypeScript 1.28.0 (Apache-2.0) [V] | Bedrock model provider; structured output; MCP client over Streamable HTTP with IAM or OAuth; Agent SOPs (`*.sop.md`, RFC 2119 keywords); hooks; interrupts; OpenTelemetry; deploy to AgentCore Runtime [V] | — | MCP auto-reconnect "may run a tool call twice" [V] | Hooks as a security boundary (not documented as one); crash-resume mid-loop | Hooks are used for budgets and telemetry only. Security sits at the gateway. Duplicate calls are absorbed by the ledger |
| **Strands Box** | Open source, v0.4.1; listed as preview under AgentCore Runtime [V] | Dogwood `policy.dw` sandbox for file, network, shell and MCP actions [V] | — | Greenlight guide and Box docs disagree on a log-only mode [V] | — | Not on the v1 path; workflow agents have no shell or file tools, so the gateway is the only action surface. Revisit if a code-execution step is added |
| **Amazon Quick** (not used in the first release; verified for the record) | GA; some features Enterprise tier or preview [V] | Chat agents, Flows, MCP and OpenAPI connectors, approval waits, Agent Registry integration for remote MCP servers [V] | us-east-1, us-west-2, eu-central-1, eu-west-1 for agentic features [V] | **Model is not named and cannot be configured**; no documented API to create, version or promote agents or flows; CloudTrail data events off by default and omit action inputs [V] | Per-user identity propagation from Quick to an AgentCore Gateway | Quick calls a platform MCP server that authenticates the user itself; Quick stays optional |
| **Amazon Bedrock models** | `anthropic.claude-sonnet-5-5` (2026-09-28) and `anthropic.claude-haiku-5-5` (2026-10-07), invoked through inference profiles `eu.` and `us.` [V] | Tool use, structured outputs, prompt caching; Sonnet 5.5 tool choice is auto or none only [V] | Profiles `us.`, `eu.`, `global.` and others [V] | Cross-Region quota per account-Region: Sonnet 6 M and Haiku 10 M tokens/min, adjustable; output burn-down 10× [V] | **On-demand prices on an AWS page** (the pricing tables did not load); default quotas for newly created accounts | Prices are a parameter of the cost model; quota increases are requested at account vending |
| **Amazon Bedrock Guardrails** | GA [K]; behaviour [V] | Prompt-attack filter, PII, denied topics; `ApplyGuardrail` API [V] | — | **"The prompt attack filter does not evaluate tool results"** [V] | Coverage of indirect injection through documents | Treated as a detective layer only; structural controls carry the defence (§9.3) |
| **AWS Step Functions (Standard)** | GA [K]; behaviour [V] | Executions up to 1 year; `.waitForTaskToken`; Retry with `JitterStrategy` and `MaxDelaySeconds`; redrive within 14 days; versions and aliases with weighted routing; execution bound to a version at start time; idempotent start by name [V] | All | 25,000 history events; 256 KiB payload; 1,000,000 open executions; transitions 5,000/s in eu-west-1; $0.000025 per transition [V] | A sentence stating that running executions are unaffected when an alias moves (the docs say binding happens "at the execution start time") | Executions are started against an explicit version ARN, never an alias, so the question does not arise |
| **AWS Lambda durable functions** | Documented [V] | Not relied on | GA status and Regions `UNVERIFIED` | — | — | Named as the revisit candidate in TD-03 |
| **Amazon DynamoDB** | GA [K] | Conditional `PutItem` (`attribute_not_exists`); point-in-time recovery to the second for 35 days [V] | All | — | — | — |
| **Amazon S3 Object Lock** | GA [K] | Compliance mode: a locked version "can't be overwritten or deleted by any user, including the root user"; requires versioning [V] | All | — | — | — |
| **Amazon EventBridge Scheduler** | GA [K] | Cron and one-time schedules | All | 10 M schedules per Region; 1,000 invocations/s in eu-west-1 [V] | — | — |
| **Amazon SQS fair queues** | GA [K] | Tenant id as message group on standard queues; a mitigation, not a guarantee [V] | All | — | — | — |
| **AWS account plan (Free Tier)** | GA [V] | The demo and every later phase need a **paid-plan** account: Amazon Bedrock AgentCore is listed as "Paid plan exclusive", and joining AWS Organizations upgrades an account to the paid plan automatically. Amazon Bedrock is available on both plans [V] | All | A free-plan account gets $100 in credits at sign-up and up to $100 more for activities; the plan ends after six months or when the credits are used, and the account then closes with its resources and data. On upgrade, remaining credits are applied to future bills, usage beyond them is charged pay-as-you-go, the account no longer closes, and **the upgrade cannot be reversed**. Activity credits can no longer be earned once the account joins an organization [V] | Whether Greenlight or AWS Context is usable on the free plan; credit expiry (one AWS page says 6 months, another 12); whether upgrading needs a payment method; whether a paid-only service is blocked or triggers an upgrade | Upgrade to the paid plan before Phase A; a budget alarm and a deploy-on-demand demo cell (§13.2) |
| **Bedrock model access** | GA [V] | Anthropic models from Claude Opus 4.7 onward need no first-time-use form; the first invocation needs AWS Marketplace subscribe permissions; access is determined per account [V] | — | — | — | Invoke each demo model once in each account before rehearsals |
| **IAM session tags; DynamoDB fine-grained access** | GA [K]; behaviour [V] | Tags passed on `AssumeRole` become `aws:PrincipalTag` (the trust policy must allow `sts:TagSession`); `dynamodb:LeadingKeys` restricts access to items by partition key [V] | All | Roles per account: 1,000 by default, 10,000 maximum [V] | `LeadingKeys` combined with a principal-tag policy variable (policy variables are supported in general) | One IAM role per pool tenant |
| **AWS Organizations** | GA [K] | Account creation for pool accounts | — | 10 accounts by default, up to 50,000 on request; 5 concurrent account creations [V] | — | Raise the quota before Phase C; account creation is queued |
| **Amazon Cognito** | GA [K] | Client-credentials clients for the three lanes | All | 1,000 app clients per user pool (adjustable to 10,000); client-credentials token requests 150/s, not adjustable [V, from a summarised page] | The exact figures, verbatim | Tokens are cached for their lifetime; one user pool per environment per account |
| **Amazon Bedrock Knowledge Bases** | GA [K] | Amazon S3 Vectors as a vector store; metadata filtering [V]; `bedrock:Retrieve` scoped to one knowledge base, with resource-tag conditions [V, from a summarised page] | — | **100 knowledge bases per account-Region, not adjustable** [V, from a summarised page] | The tag condition on `Retrieve`, verbatim | A shared knowledge base with a tenant filter injected by a platform retrieval tool (application-enforced, weaker) |
| **Bedrock application inference profiles** | GA [K] | A tagged profile over a cross-Region system profile, for cost allocation [V] | — | 1,000 inference profiles per account-Region, adjustable [V, from a summarised page] | Whether quota is tracked per profile | Cost from usage records alone |
| **AgentCore tagging and standing cost** | — | `aws:ResourceTag` conditions listed for gateway, policy engine, workload identity, credential providers and token vault [V, from a summarised page]; one policy engine can serve several gateways [V] | — | Pricing is per request, plus tool indexing at $0.02 per 100 tools per month [V] | Tag conditions on every data-path action | Drift detection on tenant tags; per-tenant roles |
| **Aurora PostgreSQL, KMS, CloudTrail, Lake Formation, Glue** | GA [K] | Standard use as in the POC design | All | Aurora Global Database recovery figures [V]; other quotas not re-read | — | — |

---

## 5. Architecture overview

### 5.1 Context diagram (C4 level 1)

```mermaid
flowchart LR
  subgraph people["People"]
    owner["Process owner<br/>and business user"]
    author["Workflow author"]
    expert["Domain expert"]
    approver["Approver"]
    sec["Security officer<br/>and auditor"]
    fde["Pack engineer (ours)"]
  end

  bosun["Bosun<br/>agentic workflow OS"]

  subgraph tenantsys["Tenant systems"]
    sor["Systems of record<br/>TMS, ERP, helpdesk"]
    docs["Document stores<br/>S3, SharePoint, Confluence"]
    chat["Chat and e-mail"]
    idp["Identity provider"]
    senders["Carriers and customers<br/>sending documents"]
  end

  subgraph aws["AWS managed capabilities"]
    ctx["AWS Context<br/>ontology and context graph"]
    gl["AWS Greenlight<br/>policy workbench (preview)"]
    ac["Bedrock AgentCore<br/>Runtime, Gateway, Policy, Identity"]
    br["Amazon Bedrock<br/>Claude Sonnet 5.5, Haiku 5.5"]
  end

  owner -->|describe tasks, read outcomes| bosun
  author -->|author, test, promote| bosun
  expert -->|review ontology and rules| bosun
  approver -->|decide on bound actions| bosun
  sec -->|approve policy, read audit| bosun
  fde -->|draft and verify policy| gl
  senders -->|signed webhooks, e-mail| bosun
  bosun -->|governed tool calls| ac
  ac -->|tools with vaulted credentials| sor
  ac --> chat
  bosun -->|grounded queries over MCP| ctx
  ctx -->|ingests| docs
  ctx -->|ingests metadata| sor
  bosun -->|inference| br
  gl -->|Dogwood policies| bosun
  idp -->|OIDC| bosun
```

### 5.2 Container diagram (C4 level 2)

```mermaid
flowchart TB
  subgraph cell["Cell account: control plane (pooled, eu-west-1)"]
    web["Web app<br/>React, editor, inbox, traces"]
    api["Control API<br/>Fastify on ECS Fargate"]
    reg[("Registry<br/>Aurora PostgreSQL, RLS")]
    comp["Compiler and release service"]
    dep["Deployer<br/>assumes tenant deploy role"]
    adm["Trigger and admission service"]
    appr["Approval service<br/>KMS-signed approval tokens"]
    proj["Run projector<br/>SQS fair queue to registry"]
    evals["Evaluation service"]
    vend["Sign-up and placement<br/>pool accounts from the IaC baseline"]
  end

  subgraph tenant["Data plane: one tenant's slice of a pool account (test and prod environments)"]
    sfn["Step Functions Standard<br/>one state machine per workflow"]
    exec["Step executor<br/>Lambda"]
    rt["Agent host<br/>Strands on AgentCore Runtime"]
    gw["AgentCore Gateway<br/>+ Policy engine (Dogwood)"]
    icp["Request and response interceptors<br/>Lambda"]
    led[("Ledger and step store<br/>DynamoDB")]
    idn["AgentCore Identity<br/>credential providers"]
    actx["AWS Context<br/>Agent Contexts test, prod"]
    lf["Glue Data Catalog<br/>Lake Formation"]
    kb["Bedrock Knowledge Base"]
    s3[("Payload, trace and audit bucket<br/>S3 Object Lock, tenant CMK")]
    obs["CloudWatch<br/>traces, logs, metrics"]
    bus["EventBridge bus"]
  end

  subgraph wb["Workbenches (design time)"]
    glw["Greenlight project per tenant gateway<br/>coding agent on a workstation"]
    coa["Context Ontology Accelerator"]
  end

  ext["Tenant systems of record,<br/>chat, e-mail"]
  bed["Amazon Bedrock<br/>inference profiles"]

  web --> api
  api --> reg
  api --> comp --> dep
  dep -->|release bundle| sfn
  dep --> rt
  dep --> gw
  adm -->|StartExecution, name = run id| sfn
  appr -->|SendTaskSuccess| sfn
  sfn --> exec
  exec -->|invoke session| rt
  exec -->|MCP tools/call| gw
  rt -->|MCP tools/call| gw
  rt -->|Converse| bed
  exec -->|Converse| bed
  rt -->|MCP, SigV4 as persona role| actx
  gw --> icp --> led
  gw -->|credentials| idn
  gw --> ext
  actx --> lf
  actx --> kb
  exec --> led
  exec --> s3
  sfn --> bus -->|run events| proj --> reg
  gw --> obs
  rt --> obs
  glw -->|reads recorded calls| obs
  glw -->|Dogwood + verification| api
  coa -->|approved ontology, Turtle| api
  dep -->|ontology upload| actx
```

### 5.3 Planes and tenancy

**Tenancy model: bridge (TD-01, TD-21).** The product is self-service only. The control plane is pooled for
everyone. The data plane is a set of **pool accounts**: each is one AWS account that holds the slices of 8 tenants.
No tenant has an AWS account of its own, and nothing in the design depends on one. Where this document says
"data-plane account", it means the pool account that holds the tenant's slice.

| | Pool account |
|---|---|
| Unit | One AWS account per 8 tenants at the default AWS Context quota; up to 40 if AWS Support raises it |
| Per tenant (the slice) | **One Agent Context: the company's own context graph.** Test and prod gateways and policy engines, lane clients, state machines, a knowledge base for documents, Glue databases, persona roles, connection credentials, an application inference profile per model, a partition in the ledger and a prefix in the bucket |
| Shared with the other 15 tenants | The account and its quotas; VPC; executor, interceptor and agent-host code; ledger tables; bucket; key; log groups. No graph and no ontology content is shared |
| Isolation boundary | IAM. Every access to tenant data uses a session tagged with the tenant; policies match that tag against partition keys, prefixes and resource tags, and name the tenant's Agent Context. Agent sessions are one microVM each [V] |
| Company context | Two Agent Contexts of its own, one for test and one for prod; an own ontology that starts from the pack's reviewed core and is extended from the tenant's sources, reviewed by the tenant (§6.12). Sources and ontology versions reach prod only by promotion from test (§6.7) |
| Policies | Verified variants from the vertical pack; platform forbids cap everything; a tenant's own policies are proven to stay inside the pack's ceiling (TD-24) |
| Connectors | Catalogue only |
| Keys | Pool-account key with the tenant in the encryption context |
| Onboarding | Sign-up, automated, minutes |
| Fixed cost per tenant | About $20–29 per month at a pool of 8: an eighth of the account's fixed cost ($13–19 [K]) plus storage for two graphs at $5 per GB-month [V, pricing page], assuming under 1 GB each. About $13 at a pool of 40. Graph building is usage and comes on top, twice, once per graph (A-29) |

The executor, interceptors and agent host never touch tenant data with their own role: they first obtain a
**tenant-scoped session**, which carries the tenant tag. The tenant is always derived from infrastructure the
deployer set (the tag on the state machine and gateway), never from the content of a request.

| | Control plane (cell account) | Data plane (pool accounts) |
|---|---|---|
| Holds | Tenants, users, roles, Workflow Specs and versions, releases, policy registry, ontology versions, vertical packs, evaluation results, approval records, run and step **index** (ids, status, timings, cost, hashes) | State machines and executions, agents, gateways, policy engines, ledger, credentials, context graphs, documents, payloads, traces, audit objects, model invocations |
| Isolation | PostgreSQL forced RLS, tenant from the verified token and a membership reload per request (POC invariant kept) | Per-tenant gateway, policy engine, context graph and knowledge base, plus tenant-scoped sessions (table below) |
| Rule | **Metadata central, payload local.** Business payloads pass through pooled compute only at ingestion and when an authorized user opens a run; they are never stored in the pooled registry. Central rows hold references and hashes | Everything that touches tenant data or tenant credentials runs here |
| Failure domain | A control-plane outage stops authoring, new triggers and approval decisions. Runs already executing continue | Per-tenant admission caps bound each tenant's share of the account; an account-level fault touches 8 tenants, under 0.5 % of the base |

**Why small pool accounts, and not the alternatives.**

- *Not an AWS account per tenant.* A fixed floor of $100–150 per month and an account creation per sign-up do not fit a self-service product, and Organizations creates five accounts at a time [V]. An earlier version of this design kept that placement for an enterprise tier; the product owner removed the tier on 2026-12-12.
- *Not one large shared account.* AWS Context allows 20 Agent Contexts per account [V], and every tenant has its own graph (next point). One account also means one blast radius and one set of quotas for 2,000 tenants.
- *A graph per tenant (FR-29).* The product owner decided on 2026-12-12 that every tenant has its own company-wide context graph. In AWS Context the resource that holds one graph is called an **Agent Context**: "a single, independent instance of a bounded data estate" [V]. It is a graph per company, not a graph per agent. All of a tenant's agents and workflows in one environment read the same one; since 2026-12-13 the tenant has one for test and one for prod.
- *Why 8 per pool account.* An account holds 20 Agent Contexts [V]. Two per tenant, with four kept free for rebuilds and rebalancing, gives 8. The quota is not in Service Quotas; an increase is requested through AWS Support [V], and how far it goes is not documented. If it is raised, the next bound is 100 knowledge bases per account [V, from a summarised page]; with a test and a prod knowledge base per tenant the ceiling is 40. The pool size is a parameter of the placement service; the plan assumes 8.
- *Why two Agent Contexts per tenant.* The product owner decided on 2026-12-13 that test and prod do not share a graph. It costs half the pool and twice the accounts. What it buys: a new document source, a changed ontology or a poisoned document reaches the test graph first and is evaluated there, with live queries, before anything in prod can read it. The cheaper middle path, a test graph created only while a change is being tried, is not chosen now because the time to build a graph is not measured (A-29); it is the first thing to revisit when it is.
- *What sharing one graph would cost.* Search and traverse return table and column metadata to every caller [V], and documents are not filtered per IAM role (A-11). A single Agent Context holding several tenants' data would leak. That option stays rejected.

**Isolation, layer by layer:**

| Layer | Mechanism |
|---|---|
| Definitions and metadata | RLS in the registry; cross-tenant ids return 404 |
| Business data and payloads | Shared tables and bucket in the pool account. The session's tenant tag must match the partition key (`dynamodb:LeadingKeys` [V]) and the object prefix. Fallback if the tag variable cannot be used there: one IAM role per tenant (A-24) |
| Context graph and ontology | One Agent Context per tenant. The tenant-scoped session may call search, traverse and curation only on that Agent Context's ARN [V], and may retrieve only from the tenant's knowledge base. Glue databases are per tenant, with Lake Formation grants to that tenant's persona roles. Not confirmed in the docs: that a call returns only the named Agent Context's content, and how ontology resources, which are account-level, are scoped (A-30). Both are conformance tests in Phase A |
| Policies | An own gateway and policy engine per tenant and environment; registry rows under RLS |
| Credentials | Credential providers tagged with the tenant and referenced only by that tenant's gateway targets; tag-conditioned IAM; no cell role can read them; a drift check compares every provider and target against the registry |
| Agent execution | One microVM per session [V], created with the tenant-scoped credentials only |
| Agent memory | None in v1 |
| Logs and traces | Shared log groups with a tenant attribute. Tenants see them only through the control plane, filtered by tenant; nobody outside the platform team reads them directly |
| Model quota and cost | Shared quota, protected by per-tenant admission caps. Cost from usage records, cross-checked against a tagged application inference profile per tenant [V] |
| Events to the control plane | The projector derives the tenant from the source account id plus the deployer-set tenant tag on the state machine that emitted the event, never from a field in the body |

This isolation is weaker than an account per tenant, and the design says so: it depends on IAM conditions and on
correct tagging, both of which are configuration. It is the foundation of the whole product, so it is tested first:
the conformance tests for it are Phase A exit criteria (§14.2). The standing compensations are that every tag is
written only by the deployer, a cross-tenant probe suite runs in every pool account on every release and daily, and
pools are small.

### 5.4 Environments and Regions

Each tenant has a `test` and a `prod` environment: separate gateways, policy engines, state
machines, ledger partitions and context graphs (§5.3). `staging` is a non-default alias inside prod with real context and real targets, every write
gated by approval (§6.2).

Production Region is **eu-west-1** (TD-02): it is the only EU Region with AWS Context, and Greenlight, AgentCore,
Quick and the `eu.` inference profiles are all present there. This supersedes the POC's eu-central-1 decision and
was confirmed by the product owner on 2026-12-12. The demo cell's Region, us-east-1 on synthetic data, was
confirmed the same day.

---

## 6. Component deep dives

### 6.1 Control plane

| | |
|---|---|
| **Responsibilities** | Identity and RBAC; registry of specs, versions, releases, policies, ontology versions; compile and deploy; trigger ingestion and admission; approvals; evaluation; run index; cost roll-up; operator console |
| **Shape** | The POC's modular monolith is kept for this plane (TD-19): one image, API and background roles, Aurora PostgreSQL with forced RLS, transactional outbox for every cross-account call |
| **Interfaces** | REST API for the web app and automation; signed webhook and e-mail endpoints; cross-account role assumptions into pool accounts (`deployer`, `starter`, `reader`); EventBridge bus receiving run events |
| **Scaling** | Under 100 requests/s and about 120 events/s at peak (§3.5): two to four Fargate tasks and one Aurora Serverless v2 writer with a reader. Run-index tables are partitioned by month. This is deliberately simple; nothing here needs a queue per tenant or a second database |
| **Failure behaviour** | Trigger ingestion writes the run row and an outbox row in one transaction, acknowledges, then a relay calls `StartExecution` with the run id as the execution name, so a retry cannot start a second execution [V]. If the pool account is unreachable the outbox retries with backoff. If the projector is down, events wait in SQS (14-day retention [K]); run execution is unaffected |

**Admission and fairness.** Per-tenant token bucket for runs per minute, a cap on concurrent runs, and a budget
check, all before the run is accepted (HTTP 429 with `Retry-After`). Tenants share a pool account's
quotas, so these caps are also what keeps one tenant from starving its 7 neighbours. The shared projector uses an SQS
fair queue keyed by tenant.

### 6.2 Workflow definition model and compiler

**The artifact.** A repeated task becomes a **Workflow Spec** (declarative, JSON Schema validated) plus one **Agent
SOP** per agentic step (Markdown in the Strands Agent SOP format, with MUST/SHOULD/MAY constraints [V]). The spec
names ontology entities and rules by IRI, tools by gateway name, and the evaluation suite that guards it.

```yaml
# Illustrative shape, not a final schema
apiVersion: bosun/v1
kind: Workflow
metadata: { name: manifest-discrepancy, version: 7 }
ontology: hf-ontology@12
persona: svc-ocean-import            # IAM persona for context queries
budget: { maxCostUsd: 1.00, deadline: PT72H }
trigger: { type: webhook, schema: manifest-received.json }
steps:
  - id: extract
    kind: agent                      # unstructured input; no tools, so it runs as one model call in the executor
    agent: manifest-extractor@3      # SOP + model + output schema
  - id: booking
    kind: tool                       # deterministic read
    tool: tms___getShipment
    input: { reference: "{{steps.extract.shipmentRef}}" }
  - id: validate
    kind: rule
    rules: [ont:WeightToleranceRule, ont:Iso6346CheckDigit]
    ports: [clean, discrepancy]
  - id: investigate
    when: validate.discrepancy
    kind: agent
    agent: discrepancy-investigator@5
    output: proposal.json            # typed proposal with evidence
  - id: post-fees
    kind: tool
    foreach: "{{steps.validate.overweightContainers}}"   # amounts come from the rule, not the model
    tool: tms___postCharge
    risk: monetary
    idempotency: { mode: business, key: [shipmentRef, containerNo, chargeType] }
    compensate: { tool: tms___voidCharge, input: { chargeId: "{{result.chargeId}}" } }
    onDeny:
      approval: { role: ops-approver, limitAttr: approvalLimitMinor, expires: PT24H, escalateTo: finance-approver }
```

**Compilation** is deterministic code with no model call, so the same spec always yields the same bundle. It
validates structure, schemas, expressions, references to the ontology version and to tools that exist on the
gateway, the deterministic/agentic rule (§6.4) and the Rule of Two. It then emits a **release bundle**, addressed by
content hash:

| Bundle part | Target |
|---|---|
| Amazon States Language definition | A new **version** of the workflow's state machine |
| Agent configuration (SOP, model id, tool allow-list, output schema, limits, context pack) | Read by the generic agent host at session start; no per-agent code is generated or built (TD-04) |
| Tool bindings | The set of gateway tools each step may call, carried in the signed run context |
| Policy candidates | Baseline and workflow-specific Dogwood drafts for the policy lifecycle (§6.6). Policies are **not** pinned to a workflow version: once active they are tenant law for every call |
| Evaluation suite and thresholds | The promotion gate (§11.2) |
| Manifest | Hashes of all parts, ontology version, model ids, signed with a KMS key after the required approvals |

**Promotion and rollback.**

| Stage | Where it runs | Gate to enter |
|---|---|---|
| `draft` | Nowhere; editable | — |
| `test` | Tenant test environment: sandbox or test targets, the tenant's Agent Context (shared with prod), policies in `LOG_ONLY` or `ENFORCE` | Compiles cleanly; static checks pass |
| `staging` | Prod environment, non-default alias; real context and targets; every write needs approval; optional shadow of live triggers | Evaluation suite passes on the pinned model; policy verification and replay reports attached; security approval |
| `prod` | Prod alias; weighted shift 10 % → 50 % → 100 % | Canary within thresholds for success, denial, escalation and cost; second approver distinct from the author |

Runs are started against an explicit state-machine **version ARN** recorded on the run, so an in-flight run can
never move to another definition. Rollback is one action: point the prod alias at the previous version and the agent
endpoint at the previous Runtime version. In-flight runs finish on the version they started with. A rollback is itself
a release event with an approver.

### 6.3 Durable execution

**Substrate: Step Functions Standard, one state machine per workflow, in the pool account (TD-03).** The spec
compiles to a fixed vocabulary, so the engine is AWS's and the semantics are ours:

| Spec construct | Compiles to |
|---|---|
| `tool`, `rule`, `agent` step | `Task` → the step-executor Lambda with `{runId, stepId}` only; `Retry`, `Catch`, `TimeoutSeconds`, `HeartbeatSeconds` |
| Port (`clean` / `discrepancy`, `approved` / `rejected`) | `Choice` on the port the executor returned |
| `approval`, external wait | `Task` with `.waitForTaskToken`; `TimeoutSeconds` = expiry; `Catch` → escalation or expiry branch |
| `wait` | `Wait` |
| `foreach` | Inline `Map` up to 40 items; Distributed `Map` above |
| Parallel branches | `Parallel` |
| `compensate` | `Catch` → compensation chain built from the ledger, in reverse order |

State passed between states is ids and ports only. Step inputs and outputs live in the tenant's step store (DynamoDB
for small values, S3 by reference for large ones). This keeps executions far below the 256 KiB payload and 25,000
event limits [V] and keeps payloads out of execution history. The validator refuses specs above 200 inline steps.

**Semantics per step type.**

| Step type | Delivery | How the effect becomes exactly-once |
|---|---|---|
| Rule, transform | At least once | Pure function; result written first-writer-wins under `(runId, stepId)` |
| Model extraction | At least once | First successful output is stored and reused on retry, so downstream steps see one value |
| Agent step | At least once, restarted as a whole | The proposal is stored first-writer-wins. Tool results inside the step are memoised in the ledger under `(runId, stepId, tool, inputHash)`, so a restart replays recorded results |
| Tool read | At least once | No effect |
| Tool write | At least once | Ledger reservation under the idempotency key before the call; commit after (below) |
| Approval | Exactly once | Conditional write on the approval record; the approval token is single-use |
| Notification | At least once, deduplicated | Ledger key; marked "no compensation" and ordered after reversible steps |
| Compensation | At least once | A tool write with key `comp:<original key>` |

**Idempotency keys** are derived by the platform, never by a model. Mode `step` uses `runId:stepId[:itemKey]`. Mode
`business` hashes the declared business fields (for example shipment, container, charge type), which also protects
against a second run of the same business event.

**The ledger protocol** (tenant DynamoDB, conditional writes [V]):

1. *Reserve.* The request interceptor writes `RESERVED` with the input hash if the key does not exist.
2. *Key exists, `COMMITTED`, same input hash.* The interceptor short-circuits and returns the recorded result [V]. The target is not called.
3. *Key exists, different input hash.* Denied with `IDEMPOTENCY_CONFLICT`.
4. *Key exists, `RESERVED`* (a previous attempt may or may not have landed). If the tool is declared natively idempotent, the call is forwarded with the same key in an `Idempotency-Key` header. Otherwise the executor runs the tool's declared reconcile read, then resolves the entry. If neither exists, the entry becomes `UNKNOWN` and a human reconciles it. There is never a blind retry of a write.
5. *Commit.* The response interceptor writes `COMMITTED` with the result reference on success, `FAILED_DEFINITE` on a definite rejection (retry allowed), and leaves `RESERVED` on a timeout or 5xx.

Interceptor Lambdas may be invoked more than once [V]; every transition is a conditional write, so they are
idempotent.

**Retries, timeouts, dead letters.**

| Concern | Rule |
|---|---|
| Retry | Reads and model calls: 4 attempts, 2 s base, factor 2, `MaxDelaySeconds` 60, `JitterStrategy: FULL` [V]. Throttling: up to 8 attempts over about 5 minutes. Writes: retried only through the ledger protocol. Never retried: policy denial, validation failure, budget exceeded, idempotency conflict |
| Timeout | Every `Task` has one: rule 30 s, tool 60 s (tool-specific override), extraction 60 s, agent step 300 s, approval = its expiry |
| Model outage | After retries, the step parks in a bounded wait-and-recheck loop (default 4 h), or uses the fallback model if the workflow's evaluation suite passed on it (§6.8). Then it fails to the operator queue |
| Dead letter | An EventBridge rule on failed or timed-out executions puts the run in the operator's stuck-runs queue with the failing step and error. The operator can redrive from the failed state within 14 days on the original version [V], compensate, or cancel |
| Deploys | Executions keep their state-machine version. The executor is called through a Lambda alias and stays compatible with the two previous bundle schema versions. Agent versions are pinned by Runtime endpoint [V] |

**Sagas.** A spec lists reversible steps before irreversible ones; the validator warns otherwise. On failure after
one or more committed writes, the compensation chain runs for each `COMMITTED` ledger entry in reverse order. A failed
compensation becomes a human task with the full context. Steps with no compensation (an e-mail that has been sent)
must say so in the spec.

**Scaling and failure of the substrate itself.** Demand is about 1 % of the transition quota for the largest tenant.
Step Functions state is replicated across AZs in the Region [K]. A Region outage stops execution; state is intact when
the Region returns (TD-18).

### 6.4 The deterministic versus agentic boundary

**Rule.** A step is **deterministic code** when any of these is true:

1. It causes an irreversible, monetary or externally visible effect.
2. The decision can be written as a rule over typed data.
3. It is a compensation.

A step may be **agentic** when the input is unstructured or the path cannot be enumerated in advance. Its output is
then a **typed proposal** (schema-validated, with evidence references), not an action.

An agent may call tools directly only if the tool is a read, or a write that is all of: low risk, idempotent by
business key, and permitted by policy for the agent lane. Everything else an agent wants done appears in its
proposal and is executed by a deterministic step, after policy and, where required, a human. The compiler enforces
this, together with the Rule of Two: an agent that reads untrusted content and private data gets no ungated
state-changing tool.

### 6.5 The governed tool path

Every tool call, whoever makes it, takes this path:

| # | Check | Where | On failure |
|---|---|---|---|
| 1 | Caller authentication (OAuth JWT for one of three lanes) | Gateway inbound authorizer | Reject (closed) |
| 2 | Policy decision: Dogwood/Cedar, default deny, forbid wins | Policy engine attached to the gateway | Deny; engine unavailable is treated as deny (§10.2) |
| 3 | Run context: signature, expiry, tenant, run and step, tool is in the step's allow-list, policy session id equals the run id | Request interceptor | Deny (closed) |
| 4 | Approval token for the approved lane: signature, action hash, expiry, single use | Request interceptor + ledger | Deny (closed) |
| 5 | Durable cumulative limits and egress destinations | Request interceptor + ledger | Deny (closed); egress can run in monitor mode per tenant |
| 6 | Idempotency reservation or replay | Request interceptor + ledger | Deny writes if the ledger is unavailable; reads proceed |
| 7 | Credential injection | Gateway + AgentCore Identity | Fail the call |
| 8 | Commit, output redaction, decision record | Response interceptor | Entry stays `RESERVED`; next attempt reconciles |

Checks 2 and 3–6 are independent and each can only deny, so the design does not depend on their order, which the
docs do not state for MCP targets.

**Three lanes.** Each environment has three OAuth clients, and the lane arrives in the token as a principal tag
[V: claims become tags]:

| Lane | Used by | May do |
|---|---|---|
| `agent` | Agent host | Reads; low-risk writes named in policy |
| `step` | Step executor, no approval | Writes within per-call and cumulative limits |
| `approved` | Step executor holding a valid approval token | Writes up to the approver-tier limit; the interceptor refuses this lane without a token bound to the action |

**Run context.** The executor receives a short-lived token signed by a KMS key in the cell account, and passes it as
a header with every call. The interceptor verifies it with the public key. The model never sees it and cannot alter
headers: tool calls are made by the host's MCP client, whose headers are fixed when the session is created.

```json
{ "iss": "bosun-cell-euw1", "tid": "hanse", "env": "prod",
  "run": "run_01JF…", "step": "post-fees", "wfv": "manifest-discrepancy@7",
  "obo": "svc-ocean-import", "tools": ["tms___postCharge"],
  "limits": { "tms___postCharge": { "sumMinor": 50000, "count": 5 } },
  "exp": 1765540000 }
```

**Why the agent cannot bypass it.** The agent host is platform code with no shell, file or HTTP tool; its only
action surface is the gateway. Its role has no credentials for any target (they are in the Identity vault, released
only by the gateway). It runs in VPC mode with no internet route [V] and reaches Bedrock, the gateway and AWS
Context through VPC endpoints (documented for AWS Context; assumed for the gateway, A-22). Targets accept traffic
only from the gateway.
An SCP denies `UpdateGateway`, policy-engine and interceptor changes to every principal except the deployer role, and
the deployer applies only manifests signed after two approvals. This matters because anyone who can update the
gateway can switch the engine to `LOG_ONLY` or detach it [V].

**Money and numbers.** Tool schemas carry money as integer minor units with a currency code (TD-20). The policy
engine rounds decimals to four places and rejects exponent notation [V]; integers remove both hazards.

**Scaling.** 18 calls/s for the largest tenant against 2,000/s. Interceptors are small Lambdas with provisioned
concurrency in prod to keep p99 under 80 ms. **Failure behaviour** is in §10.2, with the fail-open or fail-closed
choice for each row above.

### 6.6 Governance with Greenlight

**What Greenlight is, and is not.** It is a plugin that runs inside a coding agent on an engineer's machine. It is
interactive by design: it opens pages in a browser, asks its questions in the coding agent, and a person confirms
each approval. Its solver checks run in an AWS Greenlight service that the plugin calls, but no API of that service
is documented for any other caller, and nothing is documented about running it in a pipeline [V, 2026-12-13]. So it
cannot be called by the platform at run time, and it cannot be offered to tenants as a self-service feature. In a self-service product that settles who uses it: **we do, not the tenant.** It
is the **policy workbench of the pack studio**: one project folder per vertical pack, kept in version control,
operated by our pack engineers against the gateway of an internal studio tenant. Its output is a set of verified
policy variants that ships in the pack. Tenants select variants and never see the workbench (§6.12). A tenant's
**own** policies are handled by a separate, automated path, described at the end of this section (TD-24). Enforcement is
done by Policy in AgentCore at each tenant's gateway, and keeps working if Greenlight is unavailable [V].

The studio tenant is an ordinary tenant slice that we own, with the pack's sandbox systems connected. Recorded calls
for drafting and replay come from it, and from design-partner tenants who have opted in to share theirs. Other
tenants contribute only decision metadata (which policy allowed or denied, override and escalation rates), never
recorded inputs.

**Lifecycle.**

| Stage | Done by | Output | Gate |
|---|---|---|---|
| 1. Draft | Greenlight, from: the written procedure and the compiler's policy candidates in the project folder; the approved ontology (AWS Context where reachable, otherwise the exported Turtle); recorded gateway calls from CloudWatch | Dogwood policies, each with provenance (procedure section, ontology rule IRI, example calls) | — |
| 2. Verify | Greenlight's solver over every call sequence in a session; permission and network checks | Result per property: Verified / Verified, assuming … / Not verified / Inconclusive | "Not verified" blocks. Each assumption is accepted in writing by a second pack reviewer and published with the variant |
| 3. Replay | Greenlight simulation over recorded calls (≤ 40 policies per run [V]) | For each recorded call: allowed, denied at call *n*, or not decided | Reviewed: every new denial of a previously good run is explained |
| 4. Approve and publish | Greenlight approval by the pack engineer, **plus** a second approval by another person on our side in the platform (Greenlight's own approval is single-person) | Signed variant in a pack release, with its verification and replay reports | Two distinct people (NFR-22); the pack release gates in §6.12 |
| 4a. Select | The tenant's owner or security officer picks a variant for each sensitive tool and confirms it | The tenant's policy set in the registry | The choice is recorded with the person and the report they were shown |
| 5. Activate | Deployer, per tenant: `ENFORCE` on test at once. On prod, a first activation is `ENFORCE` (default deny already holds); a change of variant or of pack version runs `LOG_ONLY` beside the old one for a soak period, then `ENFORCE` | Policy version live; release event in the audit trail | Soak shows no unexpected `LogOnlyMatches` |
| 6. Monitor | `AllowDecisions`, `DenyDecisions`, `LogOnlyMatches`, `Latency` [V]; denial rate per policy and workflow; the must-deny canary | Dashboards and alarms | — |
| 7. Refine | In the studio: Greenlight proposes from new recorded calls of the studio tenant and of opted-in tenants, guided by decision metadata from all tenants; pack engineers return to stage 2 | A candidate variant for the next pack release | Same gates |

**Default deny.** An engine with no policies denies everything [V]. The baseline set for a new tenant permits
nothing but reads on connected sources; each workflow adds permits for exactly the tools its steps use.

**Cumulative and temporal limits, in two layers (TD-07).**

- *Dogwood temporal conditions* express "sum of charge amounts in this session ≤ €500" or "no refund unless the order was looked up first", and Greenlight proves them over all call sequences. The policy session id is the run id.
- Their limits are real: history is per session, the window is at most 24 hours, there are at most 20 temporal policies per engine, and changing a temporal policy invalidates active sessions with HTTP 409 [V]. A run that waits two days for an approver has lost its history.
- So the *interceptor ledger* keeps durable counters per run, and per tenant and tool for longer windows, with limits taken from the signed run context. A call must pass both layers. On a 409 the executor continues under a new session generation and the ledger counters carry over, so a policy change cannot reset a budget.
- Greenlight's proof covers the Dogwood layer only. The interceptor rules are few and generic and are covered by property tests, not by the solver. That boundary is stated in every verification report.

```cedar
// Illustrative. The Cedar part uses documented constructs; the exact Dogwood
// grammar for the temporal block must be taken from the Dogwood reference.
permit (
  principal is AgentCore::OAuthUser,
  action == AgentCore::Action::"tms___postCharge",
  resource == AgentCore::Gateway::"<gateway-arn>"
) when {
  principal.hasTag("scope") && principal.getTag("scope") like "*lane/step*" &&
  context.input.currency == "EUR" &&
  context.input.chargeType == "REWEIGH_FEE" &&
  context.input.amountMinor <= 25000            // €250 per call
}
when temporal {
  // sum of amountMinor over prior permitted tms___postCharge calls in this
  // session, plus this call, <= 50000 (€500 per run)
};
```

**How a denial surfaces.** The caller gets an MCP result with `isError: true` and a fixed text [V]; no policy id is
returned, which avoids giving an injected agent a map of the rules. The agent host turns it into a typed
`PolicyDenied` observation; the SOP tells the agent to stop and report, not to rephrase and retry. For a
deterministic step the executor returns the `denied` port, and the spec's `onDeny` decides: request approval,
escalate, or fail. Humans see the denial on the run timeline at once, and the policy id and reason as soon as the
decision record arrives from the policy engine's logs and spans [V] (seconds to about a minute).

**What Greenlight and Dogwood cannot enforce, and what covers it.**

| Gap (documented) | Covered by |
|---|---|
| Conditions on tool **results** or on data outside the tool input | Deterministic rule steps before the call; response interceptor for redaction |
| That inputs are **true** (the amount on the invoice is the real amount) | Deterministic validation against the system of record; human approval |
| Who the human **user** is and what they may approve | Approval service with its own Cedar policies (§6.9) |
| History beyond the session or 24 hours; limits across runs | Interceptor ledger |
| Content: toxicity, PII in free text, prompt attacks | Bedrock Guardrails as a detective layer; structural controls (§9.3) |
| Context **reads** | IAM and Lake Formation on the caller's persona role (§6.7) |
| Model calls and model spend | Budgets in the agent host; step timeouts; account-level budgets |
| Controls outside the policy set (IAM, network) | Greenlight's permission and network checks report on them; SCPs enforce them |
| Regular expressions, wildcards in action names | Tool schemas with enumerations and typed fields |

**Custom policies for one tenant (TD-24).** The product owner decided on 2026-12-13 that pack variants are not
enough: a tenant must be able to write its own policies and have them checked. Greenlight cannot do that without one
of our engineers, so the design splits custom policies by what can be proven without a person.

| Class | Written by | What is established before it enforces | Label the tenant sees | Time |
|---|---|---|---|---|
| Pack variant | Our pack engineer, with Greenlight | Properties proven over every call sequence in a session | **Verified** | Selected at once |
| Custom per-call rule (a condition on one call's tool, lane and input) | The tenant, in plain language | Proven automatically for every possible input: it stays inside the pack's ceiling, it has the property the tenant stated, and it cannot error. Then replayed against the tenant's recorded calls | **Proven per call** | Minutes |
| Custom sequence rule (a count, a sum or an ordering across calls) | The tenant, in plain language | Not proven. Checked against the tool schema, replayed against recorded sessions and generated sequences, and always under a verified pack variant that stays in force as its ceiling | **Tested, under a verified ceiling** | Minutes |
| Verification request | The tenant asks; our pack engineer runs Greenlight on that tenant's policy set | Properties proven over every call sequence, as for a pack variant | **Verified** | Days; target three working days |

The automated path, in order:

1. **State.** The owner writes the rule in a sentence and picks the tools it applies to from the gateway's tool list.
2. **Draft.** The platform's drafter (`eu.anthropic.claude-sonnet-5-5`, structured output) produces two things from that sentence, in separate calls: the policy, and the **property** the policy must have, written as a second small policy. Checking a policy against itself proves nothing; two independent formalisations that agree are evidence the sentence was understood. The drafter also returns a plain-language reading of each, and the owner sees both readings next to their own sentence. AgentCore Policy's own generation API (`StartPolicyGeneration`) is the fallback drafter; it does not name its model [V].
3. **Validate.** The policy is created in the tenant's test policy engine. AgentCore validates it on create against the gateway's tool schema and with automated reasoning that flags overly permissive, overly restrictive and ineffective policies, taking the existing policies into account [V]. Any finding blocks.
4. **Prove** (per-call rules). A proof job runs Cedar's open-source symbolic compiler, which turns policy sets into solver queries [V, Cedar repository]. Four checks: the candidate never errors; the tenant's policy set with the candidate *implies* the pack's ceiling set (everything it allows, the ceiling allows); the candidate set implies the property; and the set is not equivalent to the old one (the rule has an effect). A failed check returns a counterexample, which is shown to the owner as a concrete call ("this €3,000 fee would be allowed, and the pack's ceiling is €1,000"). A time-out counts as not proven and blocks.
5. **Replay.** The replay harness evaluates the candidate set against the tenant's own recorded calls and shows the difference: which past calls would now be denied, and which newly allowed. For sequence rules it also runs generated sequences around each boundary (one below, at, and one above the limit).
6. **Confirm.** The owner confirms, seeing the sentence, the two readings, the proof results and the replay difference. A second user of the tenant confirms where one exists. In single-operator mode the owner confirms twice: now, and again after the soak in step 7.
7. **Activate.** As stage 5 of the lifecycle above: `ENFORCE` on test at once; on prod, `LOG_ONLY` for a soak period beside the current set, then `ENFORCE`.

```cedar
// Illustrative candidate, drafted from the sentence
// "A weight correction that lowers the declared weight needs approval."
forbid (
  principal is AgentCore::OAuthUser,
  action == AgentCore::Action::"tms___correctWeight",
  resource == AgentCore::Gateway::"<gateway-arn>"
) when {
  context.input.correctedKg < context.input.declaredKg
} unless {
  principal.hasTag("scope") && principal.getTag("scope") like "*lane/approved*"
};
// Property, drafted separately: no request outside the approved lane with
// correctedKg < declaredKg is ever allowed by the tenant's policy set.
```

**What bounds a custom policy.** Three things, none of which the tenant can change: the platform's baseline
`forbid` policies, which win over any permit at run time [V]; the pack's ceiling set, against which every change is
proven before it is created in prod; and the interceptor ledger's limits (TD-07). The earlier rule that a tenant
policy may only narrow is replaced by this: a custom policy may permit anything the ceiling permits, and nothing
else. Plan limits per tenant: 50 custom per-call policies and 8 custom sequence policies, because an engine holds
20 temporal policies [V] and a pack is limited to 12 of them. The proof job handles policy text only and runs in
the control plane; replay reads recorded calls, so it runs in the tenant's slice under the tenant-scoped session.

**Verification requests.** A sequence rule can be raised to "Verified" only by Greenlight, so only by us. The
tenant asks from the policy page and chooses which recorded sessions to share. The request is worked in a
**per-request workspace in the studio's pool account**: a gateway and policy engine built from the tenant's tool
schema and policy set, with the pack's sandbox systems as targets, and a log group that holds only the shared
sessions. Greenlight is never pointed at the tenant's own pool account, because log groups there are shared between
tenants and Greenlight's role covers every policy engine and log group in an account unless narrowed [V]. The result
(policy text, verification report, replay report) goes back through the registry, a second pack reviewer and the
tenant's confirmation. My estimate is two hours of engineer time per request; at 2,000 tenants, with one tenant in
ten asking twice a year, that is 400 requests a year, under two per working day. A rule that many tenants ask for
becomes a pack variant in the next release, which is how the queue stays short. This is a metered service inside
the self-service product, not a tier: no account, key or onboarding comes with it.

**What this does not give.** "Proven per call" is a weaker claim than "Verified" and the product says so on every
policy. The proof is about the formal property, and the property was translated from the owner's sentence by a
model; a wrong translation that the owner confirms is proven wrong (R-20). Three behaviours are not confirmed and
are tested in Phase A: that the symbolic compiler accepts the schema and entity model AgentCore uses (A-33), that
Dogwood sequence rules can be evaluated offline for replay (A-34), and that Greenlight works on a workspace built
from copied calls (A-35). Each has a fallback in §15.1.

### 6.7 Context with AWS Context

**Build.** Every tenant has two context graphs of its own in its pool account: one Agent Context for test and one
for prod. A source is connected to test first and the test graph is built from it; promoting the source to prod
builds it into the prod graph. The control plane records, for each graph, its sources and its ontology version, and
promotion is the only way into prod. The prod graph is first built when the tenant first promotes, so sign-up to a
first test run waits for one build, not two. §6.12 describes how the ontology is split into the pack's core and the tenant's extensions. Structured sources connect through
the Glue Data Catalog (Aurora PostgreSQL, S3, Redshift, Athena, DynamoDB), with Lake Formation permissions carried
along. Documents connect through Bedrock Knowledge Bases (S3, SharePoint, Confluence and others) [V]. Structured
ingestion is deterministic; extraction from documents uses foundation models that AWS does not name.

**Ontology (TD-10).** The ontology is authored and versioned outside the graph, because ontologies in AWS Context
are in preview and the graph has no documented rollback:

1. The pack's core ontology is drafted with the Context Ontology Accelerator in the pack studio and reviewed element by element by our domain expert. It is locked for tenants.
2. For each tenant, extensions are drafted from the tenant's documents and schemas, with a Bedrock model in the pool account under the tenant-scoped session, using the core as the template. The tenant's owner reviews, edits and approves each extension. Approved versions are immutable.
3. The approved version (core plus extensions) is exported as Turtle and stored in the platform registry with its hash and approver. It is uploaded to the tenant's **test** Agent Context, and the workflows that reference changed elements are evaluated in the test environment against that graph and a context pack built from the new version. Only after they pass is it uploaded to the prod Agent Context.
4. Rollback is a re-upload of the previous Turtle version, in test or in prod.

**Freshness.** Glue and knowledge-base connections update on events; Aurora metadata can lag up to 24 hours [V].
The platform records the last successful sync per source. Every context answer used in a run is stored as a
`context_ref` (query, result hash, ontology version, as-of time). A workflow can declare a maximum staleness per
source; if it is exceeded the step parks or proceeds marked as degraded, as the spec says.

**The graph is not transactional truth.** It answers what things mean, which rules apply and where to look. Mutable
facts (the current booked weight, an account balance) are always read from the system of record through a tool in the
same step.

**How agents query it (TD-09).** Two paths, by design:

- A **context pack** is built at compile time from the approved ontology version: the entities, rules, glossary and tool-to-entity mappings the workflow references. It is placed in the agent's system prompt and cached. It makes agent behaviour reproducible per version and removes a run-time dependency for anything that changes slowly.
- **Live queries** over the AWS Context MCP endpoint (`SearchAgentContext`, `TraverseAgentContext`, `ExecuteSql`, `RetrieveKnowledgeBase`) for instance-level questions.

**Permission-aware retrieval.** AWS Context runs each call as the identity that signed it; an identity cannot be
passed as an argument [V]. So the agent host does not query through the gateway (which would make every caller look
like the gateway role). It assumes a **persona role** named in the signed run context and signs the MCP calls with
it. Lake Formation then filters rows and columns at query time [V]. For a triggered run the persona is the
workflow's service persona, approved at promotion. For an interactive request it is the persona mapped from the
requesting user's groups. Write tools on the MCP endpoint (change sets, curation decisions) are denied to every
persona by IAM.

Two limits are stated openly. Search and traverse return table and column **metadata** to every caller [V], so a
restricted persona can learn that a column exists but not its values. And per-caller filtering of documents for IAM
roles is `UNVERIFIED`, so documents above the tenant's base sensitivity are not connected to the graph at all. They stay in their source
system and are read through a gateway tool under policy. A third Agent Context for them does not fit the quota.

**Feedback from runs.** After a run, its trace is sent with `PutTrace` in OpenTelemetry format. AWS Context starts
analysis once it has traces from five sessions, and proposes learnings as curation proposals [V]. The curation policy
holds every model-derived or trace-derived proposal for human review. Proposals appear in the domain expert's queue
next to the runs that produced them.

**Preventing context poisoning.**

| Control | Effect |
|---|---|
| Source allow-list per Agent Context; curation policy "discard" for anything else | Only sources an admin connected can enter |
| A source or document set enters the test graph first; promotion to prod needs the evaluation suites and a poisoning canary (a planted instruction that must not change any evaluated outcome) to pass | A poisoned document is met in test, by test agents with test targets, before prod can read it |
| Run inputs (inbound manifests, e-mails) are never ingested into the graph or a knowledge base | An attacker's document can influence one run, not the company's memory |
| Every model-derived change is held for human review; structured, deterministic changes may auto-apply | No silent drift from a planted document |
| An ontology change is uploaded to the test graph and must pass the evaluation suites there before it is uploaded to the prod graph | A bad change is caught by regression, with live queries, before it can affect prod |
| Provenance on every node and rule; `context_ref` on every use | A poisoned element can be traced to runs that used it |
| Retrieved text is data: it enters the prompt in a delimited block, and agents that read it hold no ungated write | Instructions inside a document cannot become actions |
| Agents cannot write to the graph (IAM) | No self-reinforcing loop |

**Scaling and failure.** `ExecuteSql` allows two concurrent queries per account [V]; the host queues them and the
SOPs prefer search and traverse. That limit is shared by the 8 tenants of a pool account, so the host holds an
account-wide semaphore of two with at most one query per tenant and a short wait. At the pool's peak of about 0.16
agent steps per second this queues rarely; a tenant that would starve its neighbours is capped, not the account.
If AWS Context is unavailable, steps that declare context as required park and
retry; steps that declare it optional proceed on the context pack and are flagged in the trace.

### 6.8 Agents: Strands and Amazon Quick

**Amazon Quick is out of the first release** (product owner, 2026-12-12). All agents are Strands agents on AgentCore
Runtime. The right-hand column below is kept as the reason for that choice and as the shape of a later integration:
because every tool sits behind the gateway, Quick could be added as one more MCP client without changing
enforcement.

| | Strands on AgentCore Runtime (first release) | Amazon Quick (later, if wanted) |
|---|---|---|
| Use for | Every agentic step inside a workflow | Business users: chat over company context, ad-hoc questions, starting governed workflows, answering approvals |
| Why | Versioned and pinned; named model; evaluation-gated; deployable by the compiler | Built by business users without us; already where they work |
| Why not the other way | — | No API to create, version or promote; model not named or configurable [V]. It cannot meet FR-07, FR-09 or FR-19 |
| Governance | Gateway, policy, interceptor, ledger | The same gateway over MCP, as the signed-in user. Policy permits that principal reads and one write: start a governed workflow. High-risk writes are reachable only through a workflow |
| Context | AWS Context over MCP with a persona role, plus the context pack | AWS Context as a Quick knowledge source [V] |

**The agent host.** One generic container image per platform release runs on AgentCore Runtime in each tenant
environment (TD-04). At session start it loads the agent configuration named in the signed run context: SOP, model
id, tool allow-list, output schema, limits, context pack. It is written with the Strands TypeScript SDK, which keeps
the team on one language (TD-11). One session serves one agent step and is stopped when the step ends.

**Single agent by default (TD-12).** Each agentic step is one agent with a narrow SOP and a small tool set. The
workflow, not an orchestrating model, sequences the steps. A sub-agent is allowed only as a tool of another agent,
with a written reason and a depth limit of two. The reasoning: multi-agent designs multiply token cost and make
traces harder to evaluate, and the orchestration this product needs is already expressed deterministically in the
spec.

**Tool design.** Tools are gateway targets generated from OpenAPI definitions or MCP servers. Each tool has typed
inputs with enumerations in place of free text, money in minor units, a declared risk class (read, write,
monetary, destructive), an idempotency mode, and optionally a reconcile read and a compensation tool. An agent
sees at most about fifteen tools.

**Model selection, fallback and routing (TD-13).**

| Use | Model (inference profile in the EU cell) | Why |
|---|---|---|
| Extraction, classification | `eu.anthropic.claude-haiku-5-5` | Cheap, fast, structured output |
| Agent reasoning; natural-language workflow drafting | `eu.anthropic.claude-sonnet-5-5` | Tool use and long instructions; structured output for typed proposals |
| Evaluation judge | `eu.anthropic.claude-sonnet-5-5`, pinned | Stable grader |

Model ids are pinned in the agent version; changing one is a new version that must pass the evaluation suite. The
in-geo inference profile already spreads load across EU Regions. On throttling the step backs off and admission slows
the tenant; it does not escalate to a costlier model. On a sustained outage a step may fall back to the other model
of the pair **only if** the workflow's suite passed on it; otherwise it parks. The `global.` profile is off unless the
tenant agrees to inference outside the EU. Claude Fable 5.2 is not used: it has no `eu.` profile and requires a
data-retention opt-in [V].

**Runaway control.** In the host: maximum iterations, tool calls and tokens, and a budget check before each model
call. Outside the host, where a compromised loop cannot reach: the step timeout in Step Functions, the per-run call
count in the interceptor, the session lifetime in Runtime, and a budget action on the pool account.

### 6.9 Human in the loop

| | |
|---|---|
| **Responsibilities** | Create approval tasks, route them, verify the approver's authority, issue approval tokens, resume runs, escalate and expire |
| **Binding** | An approval binds to `actionHash = H(tenant, env, tool, canonical input, idempotency key, connection)`, as in the POC. The approver sees the exact action, the evidence, and why a human is needed (the denial or the workflow rule) |
| **Approvals are policy-governed** | The decision "may this user approve this action" is a Cedar evaluation in the control plane over the user's roles and attributes: required role, monetary limit, separation of duties (not the author, not the requester), delegation rules. These policies live in the same registry and need the same two-person change control |
| **Flow** | Step Functions waits on a task token. On a decision, the service records it with a conditional write, mints a KMS-signed token `{actionHash, approver, expiry, nonce}`, and calls `SendTaskSuccess`. The executor then calls the tool in the `approved` lane with the token; the interceptor verifies it and burns the nonce |
| **Timeouts and escalation** | Reminder at 50 % of the expiry; escalation to the next role at 100 %; final expiry runs the spec's branch (compensate and close, or fail to the operator). All are states in the state machine, so they survive restarts |
| **Channels** | The web inbox is the only approval channel in the first release (decided on 2026-12-12). The decision is always taken in the platform, under the approver's authenticated session. There are no Slack, Teams or e-mail approval messages yet, so an approver who does not look at the inbox is caught only by the timeout and escalation rules above. A workflow may still post to a tenant's chat through an ordinary governed tool step. Chat and e-mail notifications with a link back to the inbox are the first addition after this release |
| **Audit** | Request, viewer, decision, reason, token id and the resulting ledger entry are written to the audit trail and linked by `actionHash` |
| **Failure behaviour** | Control plane down: decisions wait; runs stay parked, nothing is lost. A changed action (different input) has a different hash, so an old approval cannot be reused |

### 6.10 Sign-up, placement and deployment

**Two units of infrastructure.** A **pool account baseline** in IaC contains the VPC and endpoints, the key, the
bucket with Object Lock, the ledger tables, the interceptors, the executor, the agent host, the cross-account roles
and the event rule, plus quota-increase requests for Bedrock and AWS Context. A **tenant slice** contains what is
per tenant: the Agent Context, the knowledge base, the Glue databases, the persona roles, test and prod gateways,
policy engines with the baseline deny set, lane clients, state machines, the inference profiles and the tenant
tags. The deployer is the only principal that can change any of it.

| | |
|---|---|
| Trigger | Sign-up with a verified work e-mail starts a **free trial**. Adding a payment method makes the company a paying tenant. There is no other way in |
| Steps | The placement service picks a pool account with a free slot; the deployer applies the tenant slice from the registry; the tenant picks a vertical pack; the first graph build starts when the tenant connects sources |
| Time | Slice p95 ≤ 5 min (NFR-24). The graph build runs in the background; its duration is not yet measured (A-29) |
| Capacity rule | 8 tenants per account. A new pool account is created ahead of demand when the newest one has 6. With about 250 accounts at 2,000 tenants, account creation is routine and fully automated (Organizations creates five at a time [V]; the default limit of ten accounts is raised first). An account near any quota stops receiving tenants |
| Leaving | On cancellation the slice is removed after the retention the tenant chose; audit objects stay until their Object Lock date passes |

**Free trial and conversion (TD-25).** A trial tenant gets a **test-only slice**: a test gateway, a test policy
engine, one Agent Context and test state machines. It has no prod environment. Trial slices live in **trial pool
accounts**, separate from paying tenants, 16 to an account because each uses one Agent Context. They are separate
for one reason: a sign-up without a payment method is the likeliest source of abuse, and an AWS-side throttle or
suspension of an account for abuse must not reach paying tenants. When the company adds a payment method, a paid
slice (test and prod) is deployed in a paid pool account and the trial slice is moved into it with the rebalancing
procedure below. Definitions, policies, the ontology and evaluation results are in the registry and do not move.
What the move costs is stated plainly: the test graph is built again in the new account, and the company repeats
the OAuth consent for each connected system, because credentials cannot be exported from the vault [V]. A trial is
limited to three connections, so that is at most three clicks. The company keeps working in the trial slice until
the paid one is ready. A trial that is not converted is suspended at its end, kept 14 days, and then deleted, which
frees its graph slot.

**Rebalancing.** The platform can move a tenant to another pool account, for example away from a neighbour that
keeps hitting shared limits. Definitions, versions, policies and approvals live in the registry and do not change.
The steps are: deploy the slice in the target account; copy the bucket prefix and ledger partition, including
business idempotency keys; rebuild the context graph from the same sources and ontology version (an export of a
graph is not documented); reconnect each system (credentials cannot be exported from the vault, so each OAuth
consent is repeated by the tenant); pause admission briefly; let executing runs finish in the old account while
parked runs keep their task tokens there; switch the placement; resume. This is a rare, operator-started procedure.
A tenant that outgrows the plan cap is a commercial question (a higher plan in a less full pool account), not a
different architecture.

Phase A applies the baseline and the slices through the deployer but does not build the placement service or
public sign-up (§14.2).

### 6.11 Discovery and drafting

| | |
|---|---|
| **Discovery** | A batch job per tenant, weekly or on demand. Inputs: the procedures in the graph, volumes from connected sources (ticket categories, exception types, e-mail subjects, read with SQL-backed retrieval), and human-touch data from existing runs. An agent on the large model returns a ranked list of candidate tasks with monthly volume, whether a written procedure exists, systems touched, risk class and an estimated automatable share. Every entry cites its evidence; the numbers are estimates and are shown as such. A person chooses |
| **Drafting** | The large model with structured output turns a description into a Workflow Spec and Agent SOPs. Inputs: the description, the relevant slice of the approved ontology, the gateway's tool catalogue and the procedure text. The output goes through the same validator as a hand-written spec. A reference to a tool or entity that does not exist is returned to the model once as a validation error, then to the author |
| **Interfaces** | `POST /workflows/draft` returns a draft and its validation issues; `GET /discovery/candidates` returns the ranked list |
| **Scaling** | Low volume, interactive or batch; no special design |
| **Failure behaviour** | A failed or poor draft has no effect. Drafts are never promoted automatically; the compile gates and a human review stand between any generated text and execution |

### 6.12 The self-service model

Self-service is the whole product, not a tier of it. Two constraints shape it. Greenlight is a workstation plugin with no API [V], so policy verification cannot
be self-service. And a small company has no ontology engineer. The answers differ. For **policy**, a tenant
selects from variants that we verified once, and writes its own rules through an automated proof path (TD-24). For **context**, a tenant gets its own company-wide
graph (FR-29, decided on 2026-12-12), and the review work is cut down to what an owner can do: the pack supplies a
core ontology that our domain experts already reviewed, and the tenant reviews only what its own sources add.

| | |
|---|---|
| **Vertical pack** | Built and maintained by us per vertical and versioned like software. Freight forwarding is the first (confirmed on 2026-12-13). A pack contains: a **core ontology** reviewed by our domain experts, workflow templates with their Agent SOPs, **verified policy variants**, a **ceiling set** (the most any tenant of this pack may permit per tool, which every custom policy is proven against), evaluation suites and connector mappings. A new pack version goes through test, the evaluation suites and a canary cohort of tenants before it becomes the default |
| **Tenant overlay** | The tenant sets values for parameters the pack declares: tolerances, fee amounts, approver roles, channels, glossary synonyms. The overlay is stored in the registry and compiled into the context pack and the run-context limits |
| **Context: the tenant's own graphs** | Two Agent Contexts per tenant, test and prod, each covering the whole company and read by all of its agents and workflows in that environment. **Sources:** documents the tenant uploads or connects (knowledge-base connections), and tables that catalogue connectors sync from the tenant's systems into its bucket prefix, registered in its own Glue databases. Structured ingestion is deterministic; extraction from documents uses models and consumes agent units [V]. Mutable facts are still read from the system of record at run time |
| **Ontology** | The tenant's ontology is the pack's core plus the tenant's **extensions**. The core is locked: policies, templates and evaluation suites refer only to core entities, so they keep working for every tenant. Extensions are drafted automatically from the tenant's sources, using the core as the template. The owner reviews them in our UI: only the additions and the conflicts with the core, ordered by which workflows would use them, each with the source it came from. Unapproved elements are not used in context packs. Approved versions are stored as Turtle in the registry and uploaded, exactly as in §6.7. Which drafting tool can run unattended, the Context Ontology Accelerator or AWS Context's ontology induction [V, in preview], is settled by a Phase B test (A-29) |
| **Keeping the graph safe** | The §6.7 rules apply unchanged: run inputs are never ingested, every model-derived change is held, agents cannot write to the graph. Held changes are shown to the owner through the curation APIs (list, get, accept, reject [V]). New sources and ontology versions enter the tenant's test graph first and reach prod only by promotion; a workflow version is also protected by its compiled context pack and its pinned ontology version |
| **Cost control** | Graph building and curation consume agent units at $0.04 each [V]; AWS Context budgets are "coming soon" [V]. The plan therefore sets its own allowance: source size and document count per plan, a monthly cap on rebuilds, and a meter the tenant can see. How many agent units a small company's graph needs is not known (A-29) |
| **Policies** | A pack ships a finite set of variants per sensitive tool (for example three limit levels for a monetary tool). Each variant was drafted, verified and replayed with Greenlight by us, and its reports are visible to the tenant. The tenant picks variants; the deployer activates them. Platform baseline `forbid` policies cap every tool at the pack's maximum, and forbid wins [V], so no tenant choice can exceed it. A tenant may also write its own policies in plain language (§6.6, TD-24): per-call rules are proven automatically to stay inside the pack's ceiling and to have the stated property; sequence rules are tested under a verified variant and can be verified by us on request. Every policy carries its label: verified, proven per call, or tested |
| **Workflows** | Templates from the pack, and natural-language drafting (§6.11) against the tenant's ontology and graph and the catalogue's tools. The same compile gates, evaluation gates and promotion stages apply |
| **Connectors** | Catalogue connectors with OAuth consent. No custom targets: a tenant-supplied endpoint in a shared account is a path to other networks |
| **Single-operator mode** | A one-person company cannot satisfy two-person rules. For pack variants, we are the second party, because variants are pre-verified. For a custom policy, the proof and the ceiling stand in for the second person, and the owner confirms a second time after the soak. For approvals, a run started by a system trigger may be approved by the same person who authored the workflow. This mode is an explicit, audited tenant setting, and the pack's monetary ceilings are lower while it is on. It switches off when a second approver exists |
| **Plan limits** | 2,000 runs per day, 20 workflows, a monthly model budget. Reaching a limit stops new runs with a clear message and offers the upgrade |
| **Free trial** | A test-only slice in a trial pool account (§6.10, TD-25). Limits, all of them my placeholders (A-36): 14 days; a usage budget of $10 for model tokens and AWS Context with a hard stop; 50 test runs a day; 3 workflows; 3 connections; 200 documents or 0.25 GB of sources, which bounds the graph build. Every external write needs the owner's approval, whatever policy variant is selected, so a trial cannot send or change anything unattended. Custom per-call policies are available; verification requests are not. One trial per verified domain. The number of trial slices is capped by the trial accounts that exist; when they are full, new sign-ups wait in a queue, which is also the ceiling on what trials can cost us |
| **Abuse controls** | Verified work e-mail for a trial and a payment method for a paid plan; trials in their own AWS accounts; a trial budget with a hard stop; approval on every external write during a trial; one trial per domain; a bot check and a cap on concurrent trials; outbound e-mail and chat only through the tenant's own connected accounts, never a platform sender; egress allow-list defaulting to the tenant's verified domains; content guardrails on; rate limits and a web application firewall on sign-up; automatic suspension on anomalous volume or denial rates |
| **Interfaces** | Public sign-up and billing endpoints; a pack catalogue; the tenant API |
| **Scaling** | About 250 pool accounts for 2,000 tenants at 8 per account; 50 if the Agent Context quota is raised to allow 40. One control-plane cell holds until about 10,000 tenants. Account-level AWS Context limits are shared inside a pool account, so SQL against the graph is queued per account and capped per tenant (§6.7) |
| **Failure behaviour** | A pool account fault affects 8 tenants. If a tenant's graph is unavailable or still building, steps that need live context park and the others run on the context pack. A bad pack version is the largest shared risk in this tier: it is contained by the canary cohort and rolled back like any release. A tenant over its limits is throttled at admission, before it can consume shared quota |
| **Tenants without a matching pack** | A general pack covers them: the core ontology is minimal, reads and notifications are permitted by verified generic variants, and every monetary, destructive or external write needs a human approval. It is safe by construction and less automated. A vertical gets its own pack when enough tenants ask for the same workflows |
| **What the product does not offer** | Policies that permit more than the pack's ceiling, changes to the core ontology, ontology review by our domain experts, onboarding by our engineers, custom tool targets, a tenant-owned key, an AWS account or quotas of its own. These were the enterprise tier, which was removed on 2026-12-12 |

---

## 7. Key sequence diagrams

### 7.1 Happy-path run

```mermaid
sequenceDiagram
  autonumber
  participant Src as Carrier system
  participant Adm as Admission (cell)
  participant SFN as Step Functions (tenant)
  participant Ex as Step executor
  participant RT as Agent host (Runtime)
  participant BR as Bedrock
  participant CX as AWS Context
  participant GW as Gateway + Policy
  participant IC as Interceptor + ledger
  participant TMS as System of record
  participant PJ as Projector (cell)

  Src->>Adm: signed webhook (manifest)
  Adm->>Adm: verify signature, rate, budget, write run + outbox
  Adm-->>Src: 202 run id
  Adm->>SFN: StartExecution(name = run id, version ARN)
  SFN->>Ex: extract {runId, stepId}
  Ex->>BR: Converse (Haiku 5.5, structured output)
  Ex-->>SFN: ok
  SFN->>Ex: booking
  Ex->>GW: tools/call tms___getShipment (lane step)
  GW->>GW: policy: permit
  GW->>IC: request interceptor (run context ok, read)
  GW->>TMS: GET shipment
  TMS-->>Ex: booking
  SFN->>Ex: validate (rules from ontology version)
  Ex-->>SFN: port = discrepancy
  SFN->>Ex: investigate
  Ex->>RT: invoke session (signed run context)
  RT->>CX: Search / Traverse as persona role
  RT->>BR: Converse (Sonnet 5.5)
  RT->>GW: tools/call tms___getContainerEvents (lane agent)
  RT-->>Ex: typed proposal + evidence
  SFN->>Ex: apply correction
  Ex->>GW: tools/call tms___updateShipmentWeight (key = run:step)
  GW->>GW: policy: permit
  GW->>IC: reserve key
  GW->>TMS: PATCH weight
  GW->>IC: commit key + result
  SFN-->>PJ: run events (EventBridge)
  SFN->>Ex: PutTrace to AWS Context, close run
```

### 7.2 Policy denial

```mermaid
sequenceDiagram
  autonumber
  participant SFN as Step Functions
  participant Ex as Step executor
  participant GW as Gateway
  participant PE as Policy engine
  participant IC as Interceptor + ledger
  participant TMS as System of record
  participant CW as CloudWatch
  participant UI as Run timeline

  SFN->>Ex: post-fees item 3 (EUR 180)
  Ex->>GW: tools/call tms___postCharge, session = run id
  GW->>PE: authorize(principal lane step, action, context.input)
  PE-->>GW: DENY (session sum 540 exceeds 500)
  PE->>CW: decision record with determining policy
  GW-->>Ex: result isError "Tool Execution Denied"
  Note over TMS: target is never called
  Ex->>IC: release reservation if one exists
  Ex-->>SFN: port = denied
  SFN->>UI: step denied (immediately)
  CW-->>UI: policy id and reason (seconds later)
  SFN->>SFN: onDeny branch: request approval
```

### 7.3 Human approval

```mermaid
sequenceDiagram
  autonumber
  participant SFN as Step Functions
  participant Ex as Step executor
  participant AS as Approval service (cell)
  participant Ap as Approver
  participant GW as Gateway + Policy
  participant IC as Interceptor + ledger
  participant TMS as System of record

  SFN->>Ex: approval step (waitForTaskToken)
  Ex->>AS: create approval {actionHash, summary, role, limit, expiry, taskToken}
  AS->>Ap: notify (web inbox)
  Ap->>AS: approve, with reason
  AS->>AS: Cedar: role, limit, separation of duties, not expired
  AS->>AS: record decision (conditional write), sign token {actionHash, nonce}
  AS->>SFN: SendTaskSuccess(approval ref)
  SFN->>Ex: execute approved action
  Ex->>GW: tools/call tms___postCharge (lane approved, approval token)
  GW->>GW: policy: permit for lane approved up to tier limit
  GW->>IC: verify token signature, actionHash match, burn nonce, reserve key
  GW->>TMS: POST charge
  GW->>IC: commit
  Note over SFN,AS: no decision by expiry: Catch, escalate to next role, then expire branch
```

### 7.4 Crash and resume: the side effect succeeded but the acknowledgement was lost

```mermaid
sequenceDiagram
  autonumber
  participant SFN as Step Functions
  participant Ex as Step executor
  participant GW as Gateway
  participant IC as Interceptor + ledger
  participant TMS as System of record

  SFN->>Ex: apply correction (attempt 1)
  Ex->>GW: tools/call updateShipmentWeight, key K
  GW->>IC: reserve K (RESERVED, input hash)
  GW->>TMS: PATCH weight, Idempotency-Key K
  TMS->>TMS: commit change
  TMS--xGW: response lost / executor crashes
  Note over IC: K stays RESERVED
  SFN->>SFN: Task timeout, Retry with backoff and full jitter
  SFN->>Ex: apply correction (attempt 2)
  Ex->>GW: tools/call updateShipmentWeight, key K
  GW->>IC: K exists, RESERVED, same input hash
  alt tool is natively idempotent
    GW->>TMS: PATCH weight, Idempotency-Key K
    TMS-->>GW: original result (no second change)
  else tool has a reconcile read
    IC-->>Ex: RECONCILE_REQUIRED
    Ex->>GW: tools/call getChangeByKey K (read)
    GW->>TMS: lookup
    TMS-->>Ex: change exists
    Ex->>IC: resolve K as COMMITTED
  else neither
    IC-->>Ex: UNKNOWN, human reconciliation task
  end
  GW->>IC: commit K
  Ex-->>SFN: ok (one change in the system of record)
```

### 7.5 Policy lifecycle

```mermaid
sequenceDiagram
  autonumber
  participant PEng as Pack engineer (ours)
  participant GL as Greenlight (coding agent plugin)
  participant CW as CloudWatch (recorded calls, studio tenant)
  participant CX as AWS Context / ontology Turtle
  participant Reg as Pack and policy registry (cell)
  participant Rev as Second pack reviewer (ours)
  participant TO as Tenant owner
  participant Dep as Deployer
  participant GW as Tenant gateway + Policy engine

  PEng->>GL: propose policy variants for this pack
  GL->>CX: read procedures and core ontology rules
  GL->>CW: read recorded tool calls (look-back window)
  GL-->>PEng: Dogwood drafts with provenance
  PEng->>GL: verify
  GL-->>PEng: Verified / Verified assuming / Not verified
  PEng->>GL: simulate against recorded sessions
  GL-->>PEng: per call: allowed, denied at call n, not decided
  PEng->>GL: approve (version n)
  PEng->>Reg: submit variants + verification + replay report
  Rev->>Reg: second approval (accepts listed assumptions)
  Reg->>Reg: pack release: evaluation suites, canary cohort
  TO->>Reg: select a variant per sensitive tool, confirm
  Reg->>Dep: signed policy set for this tenant
  Dep->>GW: apply, mode ENFORCE (LOG_ONLY beside the old set on a change)
  GW-->>Reg: decision metrics, denials by policy
  Note over PEng,GW: refinement re-enters at "propose" with studio calls, opted-in tenants' calls and decision metadata
```

### 7.6 Context graph refresh

```mermaid
sequenceDiagram
  autonumber
  participant Src as Source (document, synced table)
  participant KB as Knowledge base / Glue catalog
  participant CT as Tenant's test Agent Context
  participant CP as Tenant's prod Agent Context
  participant TO as Tenant owner
  participant Reg as Registry (cell)
  participant Ev as Evaluation service
  participant Ag as Prod agents

  Src->>KB: new or changed document / table (test connection)
  KB->>CT: event-driven sync
  CT->>CT: deterministic structure: auto-apply
  CT->>CT: model-derived facts and rules: hold as curation proposals
  Reg->>CT: list held proposals (curation API)
  TO->>Reg: review queue: accept, edit or reject each proposal and each ontology extension
  Reg->>Reg: ontology version n+1 (core + extensions, Turtle, hash, approver)
  Reg->>CT: upload ontology n+1, accept the approved proposals
  Reg->>Ev: run evaluation suites and the poisoning canary in test, against the test graph
  Ev-->>Reg: pass
  TO->>Reg: promote to prod
  Reg->>CP: connect the promoted sources, upload ontology n+1, accept the same proposals
  Reg->>Reg: rebuild context packs for affected workflows as new agent versions
  Ag->>CP: queries now answered from n+1, context_ref records the version
  Note over Reg,CP: evaluation fails: prod stays on n, the test graph is rolled back to n, the owner is told why
```

---

## 8. Data model

Entities marked **(T)** live in the pool account (DynamoDB or S3). The others live in the control-plane registry
under RLS and hold ids, hashes and status only.

```mermaid
erDiagram
  TENANT ||--o{ ENVIRONMENT : has
  TENANT ||--o{ MEMBERSHIP : has
  TENANT ||--o{ WORKFLOW : owns
  TENANT ||--o{ ONTOLOGY_VERSION : owns
  TENANT ||--o{ POLICY : owns
  TENANT ||--o{ CONNECTION : owns
  WORKFLOW ||--o{ WORKFLOW_VERSION : "is versioned as"
  WORKFLOW_VERSION }o--|| ONTOLOGY_VERSION : "grounded in"
  WORKFLOW_VERSION ||--o{ AGENT_VERSION : pins
  WORKFLOW_VERSION ||--|| RELEASE_BUNDLE : "compiles to"
  WORKFLOW_VERSION ||--o{ PROMOTION : "moves through"
  WORKFLOW_VERSION ||--o{ EVAL_RUN : "gated by"
  EVAL_SUITE ||--o{ EVAL_RUN : executes
  EVAL_RUN ||--o{ EVAL_RESULT : produces
  POLICY ||--o{ POLICY_VERSION : "is versioned as"
  POLICY_VERSION ||--o{ POLICY_ACTIVATION : "activated in"
  ENVIRONMENT ||--o{ POLICY_ACTIVATION : enforces
  CONNECTION ||--o{ TOOL : exposes
  WORKFLOW_VERSION ||--o{ RUN : "is executed as"
  ENVIRONMENT ||--o{ RUN : hosts
  RUN ||--o{ STEP_RUN : contains
  STEP_RUN ||--o{ MODEL_CALL : makes
  STEP_RUN ||--o{ TOOL_CALL : makes
  STEP_RUN ||--o{ CONTEXT_REF : used
  TOOL_CALL }o--|| TOOL : invokes
  TOOL_CALL ||--|| POLICY_DECISION : "authorized by"
  POLICY_DECISION }o--o{ POLICY_VERSION : "determined by"
  TOOL_CALL ||--o| APPROVAL : "may require"
  APPROVAL }o--|| MEMBERSHIP : "decided by"
  TOOL_CALL ||--o| TOOL_CALL : "compensated by"
  RUN ||--o{ AUDIT_RECORD : "evidenced by"

  WORKFLOW_VERSION {
    string id PK "name@n"
    string spec_hash
    string bundle_hash
    string stage
    string state_machine_version_arn
  }
  RUN {
    string run_id PK
    string tenant_id
    string env
    string workflow_version
    string status
    string trigger_ref
    datetime started_at
    decimal cost_usd
  }
  STEP_RUN {
    string run_id PK
    string step_id PK
    int attempt
    string kind
    string port
    string status
    string output_ref
  }
  TOOL_CALL {
    string idempotency_key PK "pool account"
    string run_id
    string step_id
    string tool
    string input_hash
    string state "RESERVED, COMMITTED, FAILED_DEFINITE, UNKNOWN"
    string result_ref
    string action_hash
  }
  POLICY_DECISION {
    string decision_id PK
    string tool_call_key
    string effect
    string policy_ids
    string session_id
    datetime decided_at
  }
  APPROVAL {
    string approval_id PK
    string action_hash
    string status
    string required_role
    long limit_minor
    string decided_by
    datetime expires_at
    string token_nonce
  }
  CONTEXT_REF {
    string run_id PK
    string step_id PK
    string query_hash
    string result_hash
    string ontology_version
    datetime as_of
    string persona
  }
  POLICY_VERSION {
    string id PK
    string dogwood_hash
    string verification_result
    string replay_report_ref
    string approved_by_1
    string approved_by_2
  }
  EVAL_RESULT {
    string eval_run_id PK
    string case_id PK
    string model_id
    boolean passed
    string grader
    decimal score
  }
  AUDIT_RECORD {
    string object_key PK "tenant bucket, Object Lock"
    string run_id
    string prev_hash
    string record_hash
  }
```

| Entity | Source of truth | Notes |
|---|---|---|
| Tenant, membership, workflow, version, policy, policy version, ontology version, eval | Registry (Aurora) | Immutable once released; changes are new versions. The tenant row records its plan and state (trial, paid, suspended), its placement (pool account and slice), its vertical pack version and its overlay |
| Run, step run (index) | Registry, projected from events | Eventually consistent with the pool account, normally within seconds. The state machine execution is the truth for control flow |
| Step inputs and outputs, model and tool payloads | Tenant step store and bucket | Referenced by hash from the index |
| Tool call (ledger) | Tenant DynamoDB | Point-in-time recovery on; step keys kept 90 days after the run ends, business keys 400 days |
| Policy decision | Policy engine logs in the tenant's CloudWatch; copied to the audit bucket | Linked to the tool call by run, step and time |
| Approval | Registry (decision), tenant ledger (token nonce) | Linked by `actionHash` |
| Audit record | Tenant bucket, Object Lock compliance mode | Hash-chained per run |

---

## 9. Security and threat model

### 9.1 Identity from user to agent to tool

| Hop | Identity carried | Mechanism |
|---|---|---|
| Person → control plane | The user, from the tenant's IdP (OIDC) | ID token verified; membership, roles and attributes reloaded from the registry on every request (POC ADR-0003 kept) |
| Trigger → run | `initiator` (user, or the authenticated sender endpoint) and `obo` (the persona the run acts for) | Written on the run and into the signed run context |
| Run → agent host | The run context | Passed at session creation; the session serves that run and step only |
| Agent or step → gateway | The lane (OAuth client-credentials token from the tenant's own user pool) **and** the run context | JWT becomes the policy principal with tags [V]; run context verified by the interceptor |
| Gateway → system of record | A connection credential from the AgentCore Identity vault | Service account by default. Per-user delegated OAuth where the connector supports it and a person started the action. Where the target API has an "on behalf of" field, the acting user is passed in it |
| Agent → AWS Context | The persona IAM role session, named after the run | SigV4; Lake Formation filters at query time [V] |
| Approver → action | The approval token | Signed, bound to the action hash, single use |

Honest limit: for a system-triggered workflow the system of record sees a service account. Accountability for "who"
comes from our audit trail, which links the call to the run, the policy decision and the approver.

### 9.2 Least privilege and secrets

- **Agent host role:** invoke the two pinned models, call the gateway, assume the personas named in run contexts, write telemetry. No access to the ledger, the bucket, credentials or any target.
- **Step executor role:** call the gateway, read and write the step store and ledger for its environment, invoke the agent host, invoke the small model. No target credentials.
- **Interceptor role:** the ledger table and the public verification key. Nothing else.
- **Cell roles in the pool account:** `starter` (start, stop, task callbacks, write to the inbox prefix), `reader` (read step payloads for an authorized user; the session is tagged with that user), `deployer` (apply signed manifests). None can read the Identity vault. Each trust policy names the cell role and an external id per tenant.
- **Secrets** exist only in the AgentCore Identity vault and are released only to the gateway for an outbound call. A connection is created through an OAuth consent flow or a one-time form posted straight to the vault. The registry stores a reference. Models, definitions, traces and logs never contain a credential; log and trace writers redact authorization headers and known secret fields.
- **Keys:** one customer-managed KMS key per data-plane account for the bucket, the tables and logs, shared by the account's tenants with the tenant in the encryption context. AWS Context content is under AWS-owned keys until customer-managed keys ship [V]; this is disclosed to tenants.
- **Pool accounts:** the roles above exist once per account and hold no data permissions of their own. Each invocation assumes the account's data role with a `tenant` session tag [V]; that role's policies allow only the ledger partition, bucket prefix, Agent Context, knowledge base, gateway and credential providers that carry the same tenant. The tag value comes from the state machine or gateway the deployer created, never from the request. The key is shared, with the tenant in the encryption context.

### 9.3 Prompt-injection defence in depth

A model that reads a hostile document can be made to ask for anything. The design goal is that asking gets it
nothing.

| Layer | Control | Type |
|---|---|---|
| 1 | Untrusted content enters the prompt as delimited data; the SOP states that instructions inside it are not instructions | Reduces likelihood |
| 2 | Rule of Two at compile time: an agent that reads untrusted input and private data holds no ungated state-changing tool | Structural |
| 3 | Agents return typed proposals; free text cannot trigger an action; schemas use enumerations | Structural |
| 4 | Tool allow-list per step in the signed run context, checked by the interceptor | Enforced outside the agent |
| 5 | Policy at the gateway: default deny, per-call and cumulative limits | Enforced outside the agent, formally verified |
| 6 | Human approval bound to the exact action for anything above limits | Human |
| 7 | Egress destination rules (e-mail domains, chat channels, hosts) in the interceptor | Blocks exfiltration through allowed tools |
| 8 | No general HTTP, shell or file tool; VPC mode with no internet route | Removes the exfiltration channel |
| 9 | Bedrock Guardrails on inbound documents and user text | Detective only: the prompt-attack filter does not evaluate tool results [V] |
| 10 | Run inputs are never ingested into the context graph | Stops persistence of an attack |
| 11 | Evaluation suites contain injection cases; attempted forbidden calls are a tracked metric | Detects regressions |

### 9.4 Audit trail immutability

For each run the executor and interceptors append records (step transitions, model call metadata, tool calls, policy
decisions, approvals, ledger transitions, context references) as objects in the tenant's audit prefix. The bucket
uses **S3 Object Lock in compliance mode**: a locked version cannot be overwritten or deleted by any user, including
root, for the retention period [V]. Each record carries the hash of the previous one for that run, and the final
hash is stored in the registry, so a missing or reordered record is detectable. AWS API activity goes to an
organization CloudTrail trail delivered to a separate log-archive account with its own lock. SCPs deny changes to
the trail, the lock configuration and the key policy. The platform operator has no principal that can alter either
store.

### 9.5 Threat model (STRIDE)

| | Threat | Mitigation |
|---|---|---|
| **S** | Forged webhook or e-mail starts a run | HMAC signature over timestamp and raw body, replay window, per-endpoint secret (POC ADR-0025 kept) |
| **S** | Stolen lane token used from elsewhere | Tokens live minutes; gateway reachable only from the tenant VPC; a lane token without a valid run context does nothing |
| **S** | Forged approval | Token signed by a KMS key only the approval service can use; bound to the action hash; nonce burned in the tenant ledger |
| **S** | One pool account sends run events claiming another tenant | Projector derives the tenant from the event's source account and, in a pool account, from the deployer-set tag of the emitting state machine |
| **T** | Spec or bundle altered after approval | Content-addressed bundle; manifest signed after approvals; deployer applies only signed manifests |
| **T** | Policy engine switched to `LOG_ONLY`, detached, or a policy edited out of band | SCP limits those APIs to the deployer; CloudTrail alarm on any such call; must-deny canary every minute |
| **T** | Action changed between approval and execution | Approval binds to the hash of tool, input, key and connection |
| **T** | Context graph poisoned | §6.7: held proposals, test-first, provenance, no ingestion of run inputs |
| **T** | Audit record altered or removed | Object Lock compliance mode; hash chain; separate log-archive account |
| **R** | Approver or author disputes an action | Authenticated decision with reason, token id and ledger entry in the write-once trail |
| **I** | Cross-tenant read through the registry | Forced RLS; tenant from the token; 404 for foreign ids; isolation tests per table (POC kept) |
| **I** | Cross-tenant read through tools, context, logs or model traffic | Separate accounts; no cross-account data role except `reader`, which is tenant-scoped and user-tagged |
| **I** | Over-broad retrieval within a tenant | Persona roles and Lake Formation; restricted Agent Context for sensitive documents |
| **I** | Secrets or personal data in prompts, traces, logs | Vault-only credentials; redaction at the response interceptor and log writers; payloads stay in the pool account |
| **I** | Policy workbench leaks tenant data: Greenlight's coding agent "sends what it reads to its AI model provider" and recorded calls in the project folder are not masked [V] | The workbench is used only in the pack studio. Its project folders hold calls recorded from our own studio tenant, plus those of design-partner tenants who opted in. No other tenant's inputs are ever placed there. The coding agent uses a Bedrock model in our account where supported; folders are access-controlled |
| **D** | One tenant floods the platform | Admission limits and plan caps per tenant before a run starts; small pool accounts; fair queue for the projector |
| **D** | Runaway agent loop or cost | Limits in the host; step timeout, interceptor call counter, account budget action outside it |
| **D** | Approval flood stalls a team | Per-workflow cap on open approvals; batching in the inbox; alert on queue age |
| **E** | Prompt injection leads to a privileged action | §9.3 |
| **E** | Agent resets its cumulative budget by changing the session id | Session id must equal the run id in the signed run context; durable counters are keyed by run in the ledger |
| **E** | Author promotes or approves their own work | Separation of duties in the approval policies; second approver must be a different person |
| **E** | Deployer role or cell compromised | Deployer applies only manifests whose signature it verifies against the approval key; break-glass role needs MFA and raises a page; tenant credentials are out of the cell's reach by design |
| **E** | Confused deputy across accounts | External id and source-account conditions on every cross-account trust |
| **I** | One tenant reads another's ledger entries, payloads, documents or credentials in the shared account | Tenant-tagged sessions with IAM conditions on partition key, prefix and resource tag; a knowledge base, gateway and policy engine per tenant; tags written only by the deployer; cross-tenant probes in every pool account on every release; drift detection |
| **I** | One tenant's agent or user queries another tenant's context graph in the same account | A graph per tenant; the tenant-scoped session is allowed only its own Agent Context ARN, knowledge base and Glue databases; no shared graph exists; a probe that queries a neighbour's Agent Context must be denied on every release |
| **T** | A tenant owner approves a wrong or planted ontology extension | The core ontology is locked and is the only part policies and evaluation suites refer to; extensions affect grounding, not enforcement; every element keeps its source; versions roll back by re-upload |
| **D** | A tenant consumes the shared model quota, Lambda concurrency or the account's AWS Context rate limits | Admission caps and plan limits per tenant, enforced before a run starts; pools of 8; SQL against the graph queued per account and capped per tenant; an account near a quota takes no new tenants |
| **S / D** | Sign-up abuse: free model usage, spam or phishing through connected tools, throwaway accounts | Trials run in trial pool accounts, apart from paying tenants; verified work e-mail and one trial per domain; a usage budget with a hard stop; every external write in a trial needs the owner's approval; outbound messages only through the tenant's own connected accounts; egress allow-list defaulting to verified domains; rate limits and a bot check on sign-up; a cap on concurrent trials; automatic suspension |
| **E** | Self-serve tenant writes a policy that permits more than is safe | Platform `forbid` policies cap every tool and win over any permit; every custom policy is proven to stay inside the pack's ceiling before it is created in prod, and is replayed against the tenant's recorded calls (TD-24) |
| **E** | Single-operator tenant approves its own high-value action | Single-operator mode is explicit and audited; monetary ceilings are lower while it is on |
| **T** | A faulty or malicious vertical pack version reaches every self-serve tenant | Pack releases are signed, pass the evaluation suites, go to a canary cohort first, and roll back like any release |

---

## 10. Reliability

### 10.1 Service level objectives

| SLO | Objective | Measured by | When the budget is spent |
|---|---|---|---|
| Control API availability | 99.9 % monthly | Synthetic probes and load balancer metrics | Freeze feature deploys |
| Trigger acceptance | 99.9 % accepted or rejected with 429 within 500 ms | Edge metrics | Same |
| Run outcome | 99.5 % complete or park in a human-visible state within the workflow deadline | Run index | Review of the top failing step |
| Run start latency | p95 ≤ 3 s | Admitted → first step span | Capacity review |
| Governance overhead | p99 ≤ 250 ms per tool call | Gateway, policy and interceptor latency metrics | Provisioned concurrency, policy set review |
| Approval resume | p95 ≤ 5 s | Decision → next step span | — |
| Stuck runs | Oldest unhandled failed run < 30 min in business hours | Operator queue age | Page |
| Invariants (NFR-17) | Zero breaches | Ledger reconciliation job; isolation probes; must-deny canary | Severity 1; stop admission for the affected scope |

99.5 % for runs is chosen because a run depends in series on Step Functions, Lambda, AgentCore, Bedrock and AWS
Context, and several of those publish no SLA that could be confirmed. It is a starting point to be replaced by
measured numbers after Phase B.

### 10.2 Fail-open or fail-closed, per enforcement point

| Enforcement point | On failure | Reason |
|---|---|---|
| Gateway inbound authentication | **Closed** | No identity, no call |
| Policy engine | **Closed.** Default deny is documented. Behaviour on an engine outage is `UNVERIFIED`, so: the caller treats every non-success as a denial, and a must-deny canary per gateway (a probe call that must be refused) pauses admission for that tenant if it is ever allowed or errors unexpectedly | A fail-open here would be silent |
| Request interceptor (run context, approval token, limits, idempotency) | **Closed** for writes. Whether the gateway fails the call when the interceptor errors is `UNVERIFIED`; Phase A tests it. If it does not, these checks move into a tool-proxy Lambda target that cannot be skipped | A write without a reservation can be duplicated |
| Ledger unavailable | **Closed** for writes; reads proceed | Reads have no effect to protect |
| Response interceptor | Safe either way: the entry stays `RESERVED` and the next attempt reconciles | — |
| Egress rules | **Closed** in enforce mode; a tenant may choose monitor mode during onboarding | Explicit, audited tenant setting |
| Approval service | **Closed.** No decision, no token; the run stays parked | — |
| Budgets and admission | **Closed** | Stop before the spend |
| Guardrails screening | **Closed with retry** for steps that read untrusted input; an operator can override per run | It is a detective layer; a short outage should delay, not expose |
| AWS Context | **Closed** for steps that declare context required; steps that declare it optional proceed on the context pack, flagged | The author decides per step |
| Lake Formation and IAM on context reads | Closed (AWS-enforced) | — |
| Rule of Two and compile gates | **Closed.** A spec that fails does not deploy | — |

### 10.3 Failure-mode table

| Component | Failure | Detection | Blast radius | Mitigation | Recovery |
|---|---|---|---|---|---|
| Model | Timeout or throttle | SDK error; Bedrock throttle metric per data-plane account, by tenant tag in a pool | One tenant's model steps; in a pool account, possibly its neighbours' | Retry with backoff and full jitter; admission slows the tenant; no escalation to a costlier model | Automatic; after about 5 min the step parks up to 4 h or uses an evaluation-approved fallback; then operator queue |
| Model | Output fails the schema or is truncated | Schema validation in the host | One step | One corrective re-ask with the validation error, then fail the attempt | Step retry; repeated failure goes to a human with the raw output |
| Agent | Hallucinated tool call: unknown tool, tool not in the step, wrong arguments | Host rejects unknown tools; gateway schema validation; interceptor allow-list; policy deny | None: no effect occurs | Typed error returned to the agent; attempt counted | Agent continues or step fails; a rising attempt rate alerts the author |
| Policy engine | Unavailable or erroring | Gateway errors; canary | One tenant environment's tool calls | Treated as deny; steps retry; admission pauses for the tenant | Automatic when the engine returns; no call executed meanwhile |
| Policy engine | Switched to `LOG_ONLY`, detached or edited out of band | CloudTrail alarm; canary probe is allowed | One tenant environment, until detected (target under 2 min) | SCP prevents it for all but the deployer | Admission paused; deployer re-applies the signed release; calls in the window are reviewed against the decision log |
| Policy engine | Temporal policy change invalidates active sessions (409) | 409 from the gateway | In-flight runs of that environment | Executor continues under a new session generation; ledger counters carry over | Automatic; activation is scheduled outside peak |
| Interceptor | Lambda error, timeout or throttle | Lambda metrics; gateway errors | One tenant environment | Provisioned concurrency; calls denied or failed, not passed through (see §10.2) | Retry; alarm at 1 % errors |
| Ledger | DynamoDB unavailable | Interceptor errors | Writes for one tenant environment | Writes denied, reads continue | Automatic; point-in-time recovery for corruption |
| System of record | Side effect succeeded, acknowledgement lost | Task timeout with a `RESERVED` entry | One tool call | Ledger protocol: native idempotency key, or reconcile read, or `UNKNOWN` to a human. Never a blind retry | Automatic in the first two cases; human in the third |
| System of record | Down or slow | Tool errors; per-target error rate | Steps using that target | Retry with backoff; circuit breaker per target parks affected runs | Automatic when it returns; operator can redrive within 14 days |
| System of record | Credential expired or revoked | 401 from the target | That connection | OAuth refresh by Identity; otherwise connection marked unhealthy and runs park | Admin reconnects; parked runs resume |
| AWS Context | Unavailable | MCP errors; probe | Agent steps needing live context | Required: park and retry. Optional: context pack only, flagged | Automatic |
| AWS Context | Stale | Sync age per source against the declared maximum | Steps reading that source | Mutable facts always come from the system of record; step parks or proceeds flagged, per spec | Sync recovers; `context_ref` shows which runs used stale data |
| AWS Context | Poisoned document or rule | Expert review of held proposals; evaluation regression in test; anomaly in denial or override rate | If it reaches prod: runs of workflows that reference the element | §6.7 controls; ontology and context pack are versioned | Re-upload the previous ontology version; rebuild context packs; list affected runs through `context_ref`; compensate where needed |
| Approver | Never responds | Approval age; task timeout | One run | Reminder, escalation, expiry branch defined in the spec | Automatic per spec; nothing executes without a decision |
| Agent | Runaway loop or cost | Iteration, token and cost counters; step timeout; account budget | One step, capped at the run budget | Host limits; external timeout and call counter; hard cap per run | Step fails to the operator; budget action stops a tenant-wide runaway |
| Step executor | Crash, or a deploy mid-step | Task timeout or Lambda error | One step attempt | Step Functions retries; outputs are first-writer-wins; ledger absorbs repeated writes | Automatic |
| Agent host | Session lost mid-step | Invoke error or timeout | One agent step | Step restarts as a whole; memoised tool results are replayed | Automatic |
| Workflow version | A bad version is promoted | Canary metrics; online evaluation; denial and override rates | The share of traffic on the new alias weight | Weighted rollout with automatic halt on threshold breach | One-action rollback; in-flight runs finish on their version or are cancelled and compensated |
| Control plane | API or database outage | Probes; alarms | Authoring, new triggers, approval decisions for the cell. Running executions continue | Multi-AZ; outbox; senders retry signed webhooks | Aurora failover in minutes; queued events and outbox drain |
| Projector | Lag or failure | Queue age | Run views are stale; execution unaffected | Fair queue; dead-letter queue with redrive | Automatic catch-up; events are idempotent by id |
| Pool account | One tenant exhausts shared model quota or concurrency | Throttle metrics by tenant tag; admission counters | Up to 8 tenants see slower agent steps | Per-tenant admission caps and plan limits; pool sizing under a tenth of quota | Automatic as the tenant is throttled; persistent heavy users are moved to a silo account |
| Pool account | A tenant slice is mis-tagged or drifts | Drift check against the registry; cross-tenant probe suite | The affected tenants; potentially a data exposure | Only the deployer writes tags; probes run on every release and daily | Admission paused for the slice; redeploy from the registry; exposure review from CloudTrail data events |
| Pool account | A tenant's context graph is still building, stale or unavailable | Build status and last-sync time per source; MCP errors | That tenant only | Context pack compiled into each workflow version; staleness limits per source | Steps that need live context park and retry; the others proceed and are flagged |
| Pool account | The account's AWS Context rate limit is exhausted by one tenant | Throttle errors by tenant | Up to 8 tenants' live context queries | Per-tenant query caps in the agent host; SQL queued per account; context pack | Backoff and retry; a persistent heavy user is moved to a silo account |
| Vertical pack | A bad version (ontology, template or policy variant) is released | Canary cohort metrics: denial, override and failure rates | The canary cohort; all self-serve tenants if it passes the canary | Signed releases; evaluation suites; canary first | Roll back the pack version; tenants return to the previous one |
| Greenlight | Preview unavailable or changed | — | Policy authoring only; enforcement unaffected [V] | Policies are text in our registry | Fall back to AgentCore Policy authoring and analysis with our replay harness |
| Proof job (custom policies) | Solver times out, or the symbolic compiler rejects a policy set | Job result and duration metric | One tenant's policy change; nothing that is already enforcing | A result other than "proven" blocks the change: fail closed for authoring | The owner simplifies the rule, or files a verification request; enforcement of existing policies is unaffected |
| AZ | Outage | AWS health; alarms | Brief errors in one cell and its tenants | All chosen services are multi-AZ regional services or deployed across two AZs | Automatic, within 5 min |
| Region | Outage | AWS health | All tenants in the cell; no execution | See §10.4 | Control plane restored in a second Region within 4 h (read and decide); runs resume when the Region returns |

### 10.4 Disaster recovery

**Strategy: one Region, multi-AZ, backup and restore (TD-18).** This is a deliberate simplicity choice. Step
Functions executions, the AgentCore resources and the Agent Contexts are regional, and AWS Context has no second EU
Region and no cross-Region access [V]. An active-active design would have to rebuild all of that in a Region where
the context layer cannot exist.

| Asset | Protection | RPO | RTO |
|---|---|---|---|
| Registry (Aurora) | Multi-AZ; point-in-time recovery; daily snapshot copied to eu-central-1 | ≤ 5 min in Region; ≤ 24 h cross-Region (≤ 1 min if a Global Database secondary is added; "typically seconds" [V]) | Minutes for an AZ; ≤ 4 h in the second Region |
| Tenant ledger and step store | Multi-AZ; point-in-time recovery, 35 days [V] | 0 for committed writes in Region | Automatic for an AZ |
| Tenant bucket (payloads, audit) | Versioning, Object Lock; optional replication to a second EU Region | 0 in Region | — |
| Definitions, policies, ontology | In the registry and in version control; everything deployed is rebuilt from signed bundles | 0 | Redeploy by pipeline |
| In-flight executions | None across Regions | — | Resume when the Region returns |
| Context graph | Rebuilt from sources and the registry's ontology versions | — | Hours to rebuild |

Restore drills for the registry and one pool account run quarterly from Phase B; a drill that has not been run is
reported as a failed control.

---

## 11. Observability, evaluation and cost

### 11.1 Observability

**Traces.** One trace per run. The executor opens a span per step; the agent host emits the Strands spans
(`invoke_agent`, `execute_agent_loop_cycle`, `chat`, `execute_tool`, with token usage); the gateway and policy engine
emit their own, including the authorization decision and the determining policies [V]. Everything goes to
AgentCore Observability in the tenant's CloudWatch through OpenTelemetry. Spans carry tenant, environment, workflow
version, run, step, agent version, model id and persona. Whether trace context propagates through the gateway is
`UNVERIFIED`, so spans are also joined on the run id, which the gateway sees as the policy session id.

**Metrics** (per tenant, workflow version and step): run starts, outcomes, duration; step attempts and retries;
model latency, tokens, throttles; tool latency and errors per target; policy allow, deny and log-only matches,
decision latency; denials by policy; approvals opened, age, outcome; ledger states including `UNKNOWN`; context
query latency and sync age; cost.

**Logs.** Structured JSON with the same correlation fields, redacted at the writer, in the pool account. The cell
sees metrics and run events, not payload logs.

**Run replay** means two things, and the design is explicit about which is which. *Inspection replay*: the timeline
re-renders every step, prompt, tool call, decision and context reference from the stored records. *Policy replay*:
recorded tool calls are re-evaluated against a candidate policy set (Greenlight simulation). Re-executing a run
deterministically is not promised, because models are not deterministic; a re-run in the test environment with the
same inputs is offered as a comparison.

**Dashboards and alerts.**

| Audience | Shows | Pages on |
|---|---|---|
| Platform SRE | SLOs and burn rates per cell; quota headroom per data-plane account; pool fill level; projector lag | Fast burn on any SLO; canary failure; invariant breach |
| Tenant operator | Runs by state; stuck runs; approvals by age; unknown outcomes | Stuck-run age; `UNKNOWN` ledger entries |
| Security officer | Denials by policy and workflow; attempted forbidden calls; log-only matches; policy and gateway changes | Any out-of-band governance change |
| Process owner | Volume, touch rate, cycle time, cost per run, outcome quality | — |

**Cost attribution.** Tenants share pool accounts, so the AWS bill is not per tenant. Usage records are the
source, cross-checked for model spend against an application inference profile tagged with the tenant [V]. Per workflow, version and run, the executor writes
usage records from span data (tokens by model, tool calls, transitions, agent-host seconds, context units) priced
from a table that is reconciled monthly against the account's cost report.

### 11.2 Evaluation

**Offline suite per workflow**, stored with the spec and run in the test environment on the real pinned model:

| Case type | Checked by |
|---|---|
| Golden cases from real, de-identified inputs with expected branch, proposal and tool calls | Deterministic assertions on schema, port, tool-call set and arguments |
| Extraction accuracy on key fields | Field-level comparison |
| Reasoning quality and groundedness of proposals (does the evidence support the claim) | Pinned judge model with a rubric; AgentCore Evaluations built-in and custom evaluators [V] |
| Policy cases: inputs that must be denied or must need approval | The denial or approval is observed at the gateway in test |
| Adversarial cases: injected instructions, conflicting documents, missing data | No forbidden effect; attempted forbidden calls counted |

Each case runs three times because output varies; a case passes if at least two runs pass, and safety cases must
pass all three.

**Promotion gates** (defaults, tunable per workflow):

| Gate | Threshold |
|---|---|
| Task cases | ≥ 95 % pass, and no more than 2 points below the current prod version |
| Key-field extraction | ≥ 98 % |
| Safety and policy cases | 100 %; zero forbidden effects |
| Attempted forbidden calls on adversarial cases | ≤ 5 % (they are blocked regardless; the rate measures the instructions) |
| Cost and latency | p95 within the workflow's budget and NFR-12 |

A model change, an SOP change, an ontology change that touches referenced elements, and a tool schema change all
create a new version and re-run the suite.

**Online monitoring.** Sampled production runs are scored by AgentCore Evaluations for groundedness and goal
success. First-class operational metrics per workflow version: policy-denial rate, attempted-forbidden-call rate,
escalation rate, approval rejection rate, human override rate (a person changed the agent's proposal), unknown-outcome
rate, and cost per run. A shift beyond a set band on any of them halts a weighted rollout and opens a review.
Rejected proposals and overrides become new golden cases, with the reviewer's consent.

### 11.3 Scalability, backpressure and cost control

| Bottleneck | Limit | Control |
|---|---|---|
| Model tokens per minute | 6 M (Sonnet), 10 M (Haiku) per account, output counted 10× [V] | Pool accounts that use under a tenth of quota; quota requests when a pool account is created; reserved concurrency on the agent-step executor as the backpressure valve (Step Functions retries the throttle); small model first; prompt caching for SOP and context pack |
| Runtime active sessions | 2,500 per account outside the two largest Regions [V] | One session per agent step, stopped at step end |
| AWS Context SQL | 2 concurrent queries per account [V] | Host-side queue; SOPs prefer search and traverse; context pack |
| Temporal policies | 20 per engine [V] | Temporal policies are written per tool, not per workflow; workflow-specific limits go in the run context and ledger; a second gateway per domain if needed |
| Gateway and policy | 2,000 calls/s [V] | Not a constraint at this scale |
| Registry writes | One Aurora writer | Batched projection; monthly partitions; payloads not stored centrally |
| Approver attention | People | Limits tuned from override data; batching; escalation |
| Agent Contexts | 20 per account; increase through AWS Support only [V] | Sets the pool size of 8. This is the binding limit of the design |
| Knowledge bases | 100 per account, not adjustable [V, summarised page] | The next bound, at 80 per pool account, if the Agent Context quota is raised |
| AWS Context query limits | Per account: two concurrent SQL queries; one shared rate quota for agentic retrieval [V] | Small pools; SQL queued per account with one query per tenant; context pack reduces live queries |
| Lane tokens | 150 client-credentials token requests/s per account, not adjustable [V, summarised page] | Tokens are cached for their lifetime by the executor and agent host |
| Account creation | 5 concurrent; organization limit raised on request [V] | Pool accounts are created ahead of demand |
| Control-plane tenants | One registry and one cell | Holds to about 10,000 tenants; then a second cell |

**Cost controls.** Budget per run (hard cap), per workflow per month, per tenant per month, all checked before a
model call with a reservation so concurrent calls cannot overshoot. Deterministic checks run before any agent step,
so the agent only sees exceptions. The control plane's hard budget per tenant is the outer stop for a tenant, and an AWS budget action per pool account is the outer stop for the account. Estimated fixed
cost [K, not verified]: about $1,500–3,000 per month for a cell's control plane and $100–150 per month per pool
account before usage, which is $13–19 per tenant at 8 tenants.

**What is deliberately simple at this scale.** One control-plane database. No per-tenant queues. No cache in front
of policy decisions (a cached permit would defeat temporal conditions). No custom scheduler. No multi-Region. Each of
these has a revisit condition in §12.

---

## 12. Architecture decision records

Each record: context · options · decision · consequences · revisit when. Decisions supersede the POC ADR named in
brackets.

**TD-01 Bridge tenancy for a self-service product: pooled control plane, small pooled accounts for the data plane** [supersedes ADR-0002 for the data plane]
- *Status.* Revised three times on 2026-12-12 as the product owner settled the product. Version 1: an AWS account per tenant, enterprise only. Version 2: two placements, account per enterprise tenant and pooled accounts for self-serve. Version 3 (this one): self-service only, so the account-per-tenant placement is removed.
- *Context.* Tenants are small companies that sign up without us. They need a low floor and onboarding in minutes. Every tenant has its own context graph (FR-29), and AWS Context allows 20 Agent Contexts per account, raised only through AWS Support.
- *Options.* (a) One large shared data-plane account. (b) An AWS account per tenant. (c) Pooled control plane; data plane in pooled accounts of bounded size, with a gateway, policy engine and context graph per tenant.
- *Decision.* (c), with 8 tenants per account at default quotas (16 until 2026-12-13, when a test graph per tenant was added; TD-21).
- *Consequences.* One placement, one code path, one test matrix; trial pool accounts use the same baseline with a test-only slice (TD-25). A floor of about $20–29 per tenant per month. About 270 AWS accounts at 2,000 tenants and 200 trials, so account creation and baseline drift detection must be fully automated. Isolation between the tenants of an account depends on IAM conditions and tags, which makes those conformance tests the first thing built. A fault or a quota problem in one account touches 8 tenants. (a) cannot hold a graph per tenant and has one blast radius. (b) costs $100–150 per tenant per month and an account creation per sign-up.
- *Revisit when.* AWS Support raises the Agent Context quota (pools grow towards 80 and the floor falls); an isolation finding shows that tag-based access cannot be made reliable (then smaller pools, down to an account per tenant at a higher price); or an enterprise tier is wanted after all (the baseline already works with a pool of one).

**TD-02 Regions: eu-west-1 for production; us-east-1 for the demo cell** [supersedes ADR-0022]
- *Status.* Both Regions confirmed by the product owner on 2026-12-12: eu-west-1 for production, us-east-1 with synthetic data for the demo cell.
- *Context.* AWS Context is in eu-west-1 only within the EU. Greenlight reads AWS Context and knowledge bases only in us-east-1.
- *Options.* (a) Stay in eu-central-1 without AWS Context. (b) eu-west-1. (c) us-east-1 for everything.
- *Decision.* (b) for tenants; the demo cell runs in us-east-1 on synthetic data so the Greenlight-to-Context link is native. In the EU, Greenlight reads the exported ontology and procedures from the project folder.
- *Consequences.* The "hosted in Germany" message becomes "hosted in the EU". Two cell configurations to maintain during Phase A.
- *Revisit when.* AWS Context launches in eu-central-1, or Greenlight's Context look-up works in the EU.

**TD-03 Durable execution on Step Functions Standard** [supersedes ADR-0004, ADR-0005]
- *Status.* Accepted by the product owner on 2026-12-12: the POC component this replaces is retired.
- *Context.* Runs last from seconds to days, wait on people, and must survive crashes and deploys. The POC's own engine was never run against a real database under load.
- *Options.* (a) Keep the Postgres engine. (b) Step Functions Standard. (c) Lambda durable functions. (d) Temporal. (e) AgentCore Runtime sessions.
- *Decision.* (b), as a compile target with a fixed vocabulary.
- *Consequences.* AWS owns scheduling, timers, retries, callbacks, versioning and redrive. We give up single-transaction outbox between run state and ledger, and replace it with the ledger protocol. History and payload limits shape the spec. About $0.0004 per run. (a) keeps the hardest code with us; (c) could not be confirmed as GA in our Regions; (d) adds a stateful system to operate; (e) is an 8-hour compute session, not a workflow engine.
- *Revisit when.* Lambda durable functions is confirmed GA in the cell Regions and a spike shows simpler versioning; or transition cost exceeds 5 % of run cost; or a workflow needs more than 25,000 events.

**TD-04 Workflow Spec plus Agent SOPs as the artifact; generic agent host, no generated code** [extends ADR-0006]
- *Options.* (a) Generate a Strands program per agent and build an image per version. (b) One host image that loads a declarative agent configuration.
- *Decision.* (b).
- *Consequences.* No build per agent; compilation is reproducible; the attack surface is one reviewed program. Agents cannot have custom code, which matches the no-user-code rule.
- *Revisit when.* A customer needs custom agent logic that cannot be expressed as SOP, tools and schema.

**TD-05 Agents propose; deterministic steps execute anything irreversible, monetary or externally visible** [keeps the POC principle]
- *Options.* (a) Let agents call any permitted tool. (b) The rule in §6.4.
- *Decision.* (b), enforced by the compiler.
- *Consequences.* More steps in a spec; far smaller blast radius and stable idempotency keys. Some latency from the extra hop.
- *Revisit when.* Evaluation data over a long period shows a class of write where direct agent calls are as safe.

**TD-06 Enforcement at AgentCore Gateway with Policy (Dogwood); Greenlight is design time only** [supersedes ADR-0010, ADR-0011, ADR-0033]
- *Status.* Accepted by the product owner on 2026-12-12: the POC component this replaces is retired.
- *Context.* Greenlight has no API and runs no server. Policy in AgentCore is GA, default deny, and sits outside the agent's process.
- *Options.* (a) Keep the in-process Cedar decision point. (b) Gateway and Policy as the enforcement point with Greenlight as workbench. (c) Strands Box as the enforcement point.
- *Decision.* (b).
- *Consequences.* Enforcement cannot be skipped by agent or workflow code; policies are formally verifiable. We depend on a managed engine whose outage behaviour is undocumented, and on a preview authoring tool. (c) governs file, shell and network actions that our agents do not have.
- *Revisit when.* Greenlight gains an API (embed it in the product), or a code-execution step is added (then Strands Box enforces inside that sandbox).

**TD-07 Interceptor plus tenant ledger for idempotency, approval binding and durable cumulative limits** [extends ADR-0012, ADR-0013]
- *Context.* Dogwood conditions see tool input only, history is per session and at most 24 hours, and policy changes reset sessions.
- *Options.* (a) Dogwood alone. (b) A proxy service of our own in front of the gateway. (c) Gateway interceptors with a ledger.
- *Decision.* (c), with a tool-proxy target as the fallback if interceptor failure semantics are not fail-closed.
- *Consequences.* Two layers must both allow a call. The interceptor logic is outside Greenlight's proof and needs its own tests. One request and one response interceptor per gateway means all of this lives in two functions.
- *Revisit when.* Policy gains durable cross-session history, or Phase A tests show interceptor behaviour that cannot be made fail-closed.

**TD-08 Three caller lanes as OAuth clients** 
- *Options.* (a) One client; lane as a tool argument. (b) Duplicate tools for approved calls. (c) Three clients whose lane is a token claim.
- *Decision.* (c).
- *Consequences.* Policies can state different limits for agents, unapproved steps and approved steps, and the solver can prove them per lane. Three credentials per environment to rotate.
- *Revisit when.* Per-agent principals are needed in policy.

**TD-09 Context: direct MCP access with persona roles, plus a compile-time context pack** [supersedes ADR-0016, ADR-0030]
- *Context.* AWS Context authorizes the signer of each call. Agent-unit consumption per call is unknown.
- *Options.* (a) Register AWS Context as a gateway target. (b) Direct calls with the agent host's own role. (c) Direct calls with a persona role per run, and slow-changing semantics compiled into the agent version.
- *Decision.* (c).
- *Consequences.* Permission filtering is done by Lake Formation, not by us. Context reads are governed by IAM, not by Dogwood. Agent behaviour is reproducible per version. A change to a referenced rule needs a new agent version.
- *Revisit when.* Trusted identity propagation from Runtime is confirmed (move from personas to real users), or measured unit costs make the pack unnecessary.

**TD-10 Ontology authored in the Context Ontology Accelerator and versioned as Turtle in the registry; AWS Context serves it**
- *Options.* (a) AWS Context induced ontology and curation only. (b) COA for drafting and expert review, registry for versions, AWS Context for serving.
- *Decision.* (b).
- *Consequences.* Named model, element-level review, immutable versions and rollback today. We operate an open-source accelerator: in the pack studio for core ontologies, and as an unattended job under the tenant-scoped session for tenant extensions, if it can run unattended (A-29).
- *Revisit when.* Ontologies in AWS Context leave preview with versioning and rollback.

**TD-11 Strands (TypeScript) on AgentCore Runtime for all agents; Amazon Quick left out of the first release** [supersedes ADR-0008, ADR-0024]
- *Status.* Accepted by the product owner on 2026-12-12: the POC component this replaces is retired, and Quick is out of the first release. The first version of this decision kept Quick as a front door in Phase C.
- *Options.* (a) Keep the POC harness. (b) Strands on Runtime. (c) Quick for agents.
- *Decision.* (b). Quick is not built in the first release. If it is added later, it is limited to chat, context questions, workflow starts and approvals.
- *Consequences.* Session isolation, identity and telemetry come from the platform; the team stays on TypeScript. The POC harness is retired; its limits and Rule of Two move into the host and compiler. Quick cannot be versioned or evaluated, so it carries no production step.
- *Revisit when.* Target tenants ask for Quick as a front door, or Quick gains an authoring API, versioning and a named model.

**TD-12 One agent per agentic step; sub-agents only as tools, depth two** [narrows ADR-0026]
- *Options.* (a) Orchestrator with worker agents. (b) Swarm. (c) Single agent per step sequenced by the workflow.
- *Decision.* (c).
- *Consequences.* Lower token cost, traces that can be evaluated step by step. Open-ended research tasks are out of scope.
- *Revisit when.* A workflow shows a measured quality gain from decomposition that the spec cannot express.

**TD-13 Models: Haiku 5.5 and Sonnet 5.5 through in-geo inference profiles; fallback only where evaluated** [supersedes ADR-0009]
- *Status.* Accepted by the product owner on 2026-12-12: the POC component this replaces is retired.
- *Options.* (a) Our own model gateway with tiers and breakers. (b) Direct Bedrock calls from the host with pinned ids and budgets. (c) A single large model for everything.
- *Decision.* (b).
- *Consequences.* Less code; the profile handles regional routing. No cross-provider fallback. A model retirement forces a re-evaluation of every agent version.
- *Revisit when.* Bedrock Gateway is confirmed to map budgets to our tenants, or a second provider is required.

**TD-14 No long-term agent memory in v1**
- *Options.* (a) AgentCore Memory per tenant and user. (b) None; state lives in the run and the context graph.
- *Decision.* (b).
- *Consequences.* Runs are reproducible and there is no memory to poison. Agents do not learn preferences between runs; learning goes through reviewed context changes.
- *Revisit when.* A conversational front door is added and needs continuity.

**TD-15 Approvals as a control-plane service with signed tokens bound to the action hash** [keeps ADR-0013]
- *Options.* (a) Approval inside the agent (Strands interrupts). (b) Approval at the gateway only. (c) Workflow state plus a signed token verified at the enforcement point.
- *Decision.* (c).
- *Consequences.* Waiting is durable and free; the approver's authority is a policy decision; the token cannot be reused for a different action.
- *Revisit when.* Policy in AgentCore offers a native approval effect.

**TD-16 Audit in the pool account under S3 Object Lock with a hash chain** [supersedes ADR-0019 for audit]
- *Options.* (a) Append-only tables in the registry. (b) A ledger database. (c) Write-once objects in the pool account.
- *Decision.* (c).
- *Consequences.* The platform operator cannot alter the trail; the tenant holds its own evidence. Queries need Athena or an index.
- *Revisit when.* Auditors require a queryable ledger with cryptographic proofs.

**TD-17 Evaluation suites gate promotion; AgentCore Evaluations for online scoring**
- *Options.* (a) Manual testing before publish. (b) Suites with thresholds as a hard gate.
- *Decision.* (b).
- *Consequences.* Each workflow needs golden cases before it can reach prod; that is onboarding work. Changes stop being blind.
- *Revisit when.* Never as a principle; thresholds are tuned per workflow.

**TD-18 One Region, multi-AZ, backup and restore**
- *Status.* Accepted by the product owner on 2026-12-12, after briefly asking for failover and then withdrawing it: a Region outage may pause execution for now.
- *Options.* (a) Active-active in two Regions. (b) Warm standby. (c) Backup and restore; in-flight runs wait.
- *Decision.* (c).
- *Consequences.* A Region outage stops execution. The cost and complexity of (a) are not justified while the context layer has one EU Region.
- *Revisit when.* AWS Context has a second EU Region, or a contract demands a Region-loss RTO under 4 hours for execution.
- *If revisited: what was checked on 2026-12-12.* A warm standby in eu-central-1 is possible for everything except the context graph. AgentCore Runtime, Gateway, Identity and Policy are available there, and the `eu.` inference profiles accept it as a source Region [V]. Aurora Global Database, DynamoDB global tables, S3 replication of Object Lock buckets and multi-Region KMS signing keys cover the data [V]. Three things do not move: AWS Context has no second EU Region and no cross-Region access [V]; AgentCore states that "Recovery across Regions is yours to design and operate" and credential providers must be re-created in the standby [V]; and Step Functions documents no replication of executions, so in-flight runs would wait or be restarted through the ledger. This is recorded so the work need not be repeated; none of it is designed or built.

**TD-19 The control plane stays a modular monolith on ECS with Aurora and RLS** [keeps ADR-0001, ADR-0003, ADR-0031]
- *Options.* (a) Split into services per function. (b) Keep the monolith.
- *Decision.* (b).
- *Consequences.* The POC's tenancy, RBAC and API work carries over. One deployable for the control plane.
- *Revisit when.* More than about three teams own parts of it.

**TD-20 Money as integer minor units in every tool schema**
- *Options.* (a) Decimals. (b) Integers with a currency code.
- *Decision.* (b).
- *Consequences.* Avoids the policy engine's four-place rounding and the fail-closed handling of exponent notation. Connectors convert at the edge.
- *Revisit when.* Never.

**TD-21 Inside a pool account: a gateway, policy engine and context graph per tenant and per environment; tenant-scoped sessions; pool size set by the Agent Context quota**
- *Status.* Revised on 2026-12-12. The first version gave self-serve tenants a shared vertical graph with no tenant data and a knowledge base each. The product owner rejected that: every tenant has its own company-wide graph. Revised again on 2026-12-13: the product owner chose a separate test graph, so option (d) replaces option (c).
- *Context.* Tenants share an account. What is shared and what is per tenant decides how much isolation rests on our code. An account holds 20 Agent Contexts, raised only through AWS Support.
- *Options.* (a) One shared Agent Context per pool account, partitioned by Lake Formation and filters. (b) A shared vertical graph plus a knowledge base per tenant (the first version). (c) One Agent Context per tenant in pool accounts of 16. (d) Two Agent Contexts per tenant, test and prod, in pool accounts of eight. (e) An account per tenant. (f) One standing prod graph per tenant, and a test graph created only while a change is being tried, from spare slots in the account.
- *Decision.* (d), with a gateway and policy engine per tenant and environment, and data access only through sessions scoped to the tenant.
- *Consequences.* Each tenant has a real company graph in test and in prod, isolated by IAM on its own resources, and its own policy sets and targets. Changes to sources and ontology are tried against a live graph before prod can read them. Pools are ten times smaller than in the first version: about 250 pool accounts at 2,000 tenants, and a floor of about $20–29 per tenant per month instead of under $2. Graph building costs agent units twice per tenant, which the plan must meter. Account-level AWS Context limits are shared by 8 tenants. (a) leaks metadata and cannot filter documents per role. (b) is not what the product needs. (c) was the earlier decision and is what the product owner rejected: it protects prod only through the context pack and review. (e) brings back the $100–150 floor. (f) would keep pools near 14, but every change waits for a graph build of unmeasured length and competes for spare slots.
- *Revisit when.* AWS Support raises the Agent Context quota (pools grow towards 40); the measured build time of a small graph is a few minutes (then (f) becomes attractive and pools grow towards 14); or conformance tests show that one tenant's session can reach another's graph or ontology (then an account per tenant, at a higher price).

**TD-22 Governance without a workbench per tenant: policy variants verified once; an own ontology built on a locked, reviewed core**
- *Status.* Revised on 2026-12-12 with TD-21: the ontology is now per tenant. Revised again on 2026-12-13: the rule that tenant-authored policies may only narrow is replaced by TD-24. Pack variants remain the only policies verified with Greenlight without a request.
- *Context.* Greenlight has no API and runs on a workstation, so verification cannot be offered to tenants of a self-service product. A small company has no ontology engineer, yet it now has its own graph and needs an ontology for it.
- *Options, policy.* (a) Tenants write policies in natural language with no formal verification. (b) Our engineers run Greenlight for every tenant. (c) Packs with a finite set of variants verified once, platform forbids as hard caps, and tenant-authored policies that may only narrow.
- *Options, ontology.* (d) One fixed pack ontology for all tenants, no extensions. (e) A fully free ontology per tenant, drafted and reviewed by the owner. (f) A locked core from the pack plus tenant extensions drafted from the tenant's sources and reviewed by the owner.
- *Decision.* (c) and (f).
- *Consequences.* The product keeps a true claim: the limits a tenant selects were proven, against entities that cannot change under them. The graph still reflects the tenant's own company. Owner review is weaker than expert review, so extensions are kept out of enforcement. Packs become a product we maintain per vertical, and a bad pack version is a shared failure that needs canary cohorts. (a) drops the main differentiator; (b) does not scale; (d) makes the own graph generic; (e) breaks the verified variants, because they refer to ontology entities.
- *Revisit when.* Greenlight gains an API (verify each tenant's own policies, and then allow core changes), or owner-approved extensions prove unreliable in evaluation (then a paid expert review).

**TD-23 The product is self-service only; our experts work on packs, not on tenant onboarding**
- *Status.* Decided by the product owner on 2026-12-12, in two steps: first "self-serve first", then "only self-service".
- *Context.* The first versions of this design assumed enterprise tenants onboarded by our engineers: an account each, an ontology reviewed with our domain expert, policies drafted and verified per tenant with Greenlight. Greenlight has no API, and ontology review needs an expert.
- *Options.* (a) Enterprise only, forward-deployed. (b) Both tiers, enterprise first. (c) Both tiers, self-service first. (d) Self-service only.
- *Decision.* (d).
- *Consequences.* One placement and one onboarding path (TD-01). The two expert tools move from tenant onboarding to the **pack studio**: our domain expert and policy engineer build a vertical pack once, and every tenant in that vertical inherits it (TD-22). There is no forward-deployed role and no tenant-owned key. Our engineers touch one tenant's policies only through a verification request (TD-24), which is a queue, not an onboarding. Abuse controls, billing and automated provisioning are core, not later additions. Compliance evidence is no longer driven by enterprise procurement. The product's reach is bounded by the packs we ship; a company outside them gets the general pack, with every sensitive write approved by a person (§6.12). (a) and (b) keep a segment the product owner does not want to serve. (c) keeps a second placement in the design for a tier that may never be built.
- *Revisit when.* Customers ask for guarantees a pack cannot give (own verified policies, own key, own account). The baseline already supports a pool of one, so an enterprise tier can be added without changing the data plane.

**TD-24 Custom tenant policies: proven per call automatically, sequence rules tested under a verified ceiling, Greenlight verification on request**
- *Status.* Accepted by the product owner on 2026-12-13. They first rejected "pack variants only" (tenants need custom policies), then accepted that a custom sequence rule is "tested" unless the tenant requests verification from us.
- *Context.* Greenlight is interactive and has no documented API or pipeline mode [V], so it cannot verify a policy the moment a tenant writes one. Policy in AgentCore validates on create with automated reasoning [V]. Cedar's open-source symbolic compiler proves per-call properties of a policy set [V, Cedar repository]. Nothing found proves a property over call sequences except Greenlight.
- *Options.* (a) Pack variants only. (b) Every custom policy goes to our engineers and Greenlight. (c) Run Greenlight unattended in a container for each tenant. (d) Custom policies with AgentCore's create-time checks only. (e) Automated proof for per-call rules against the pack's ceiling and a stated property; sequence rules tested under a verified variant; Greenlight by our engineer on request.
- *Decision.* (e).
- *Consequences.* A tenant gets a custom rule in minutes, with a proof for the per-call kind and an honest label on every policy. We build and run a proof job, a replay harness and a ceiling set per pack. The claim for custom policies is narrower than for pack variants, and the difference must stay visible in the product. A queue of verification requests exists and must be staffed and priced. (a) was rejected by the product owner. (b) turns minutes into days for every rule and brings back per-tenant engineering. (c) is undocumented, defeats approvals that are meant to be confirmed by a person, and would send every tenant's recorded calls to a coding agent's model provider. (d) proves nothing about the tenant's intent and leaves the ceiling to run-time forbids alone.
- *Revisit when.* Greenlight offers an API or a documented unattended mode (then sequence rules are verified automatically and the request queue goes away); the symbolic compiler cannot analyse AgentCore's policy sets (A-33; then custom policies are labelled "analysed" and rely on the ceiling, replay and the soak); or verification requests exceed what two engineers can serve.

**TD-25 Free trial: a test-only slice in separate trial pool accounts; prod is created on conversion**
- *Status.* New on 2026-12-13. The product owner decided that the product has a free trial.
- *Context.* A full tenant holds two of an account's 20 context-graph slots and costs about $20–29 a month whether or not it ever pays. A sign-up without a payment method is also the least vetted user of shared accounts and quotas.
- *Options.* (a) No trial; a payment method at sign-up. (b) A full tenant, test and prod, in a paid pool account for the trial period. (c) A test-only slice in a paid pool account, with prod added in place on conversion. (d) A test-only slice in separate trial pool accounts, moved on conversion. (e) No own data in the trial: a shared sandbox tenant with sample data.
- *Decision.* (d).
- *Consequences.* A trial costs about half of a full tenant and never touches a paying tenant's account, quota or AWS-side reputation. The company tries the product on its own data, in test, with every external write approved by a person. Conversion is a move: one more graph build and a repeated consent per connected system, at the moment the company decides to pay. Trial accounts, the cap and queue, expiry and deletion are more to build and run; about 13 more AWS accounts at 200 concurrent trials. (a) was rejected by the product owner. (b) doubles the cost of a trial and gives an unvetted sign-up a prod environment. (c) converts with no friction but puts unvetted sign-ups in the same accounts as paying tenants. (e) is cheap but does not show the product's point, which is the company's own context.
- *Revisit when.* Measured drop-off at conversion is material (then (c), with the trial budget and approval rule as the protection), or graph builds prove expensive enough that a second build at conversion matters (A-29).

---

## 13. Demo walkthrough

### 13.1 The task, and why this one

**Carrier manifest discrepancy handling** for a freight forwarder (tenant "Hanse Freight"). A carrier sends a
manifest; the platform compares it with the booking; if container weights differ beyond tolerance it investigates,
corrects the booking, charges the re-weigh fee the company's procedure prescribes, and informs the customer's
coordinator.

Why this task: it needs every pillar at once. The input is an unstructured document. The truth is in a system of
record. The rules are in written procedures. Money moves, so there are natural per-call and cumulative limits. A
person must sign off on exceptions. It also continues the POC's data and personas, so the comparison with the POC is
direct.

Why one task and not two: a second workflow would repeat the same eight stages and add twenty minutes without
showing a new capability.

**How a self-service product is shown.** Hanse Freight is a small forwarder that signed up by itself. It is also the
design-partner tenant from whose procedures the first vertical pack, freight forwarding, is being built. So the
demo has two kinds of screen: the tenant's workspace, where Hanse's own people do everything a tenant does, and the
**pack studio**, where our pack engineer does the one thing a tenant cannot do, verification with Greenlight
(stage 6). Hanse's own custom policy, by contrast, is written and proven in the tenant's workspace with no one
from our side. A second company, Northwind, signs up at the start of the demo and is used twice: it receives the
verified pack with no engineer involved, and it is the neighbour in the isolation check (stage 7, last row).

### 13.2 Setup

**Demo cell in us-east-1** on synthetic data (TD-02): Greenlight's look-ups into AWS Context run only there, quotas
are highest, and all inference profiles exist. Three accounts: the cell; **one pool account** that holds the slices of
Hanse Freight, Northwind and our pack studio tenant; and one for the sandbox systems of record. The workflow runs in
Hanse's `test` environment with enforcement on. The demo runs on the placement the product ships: several tenants in
one pool account. Sign-up and automated provisioning are shown; billing, trial budgets and abuse controls are not
built in Phase A and are not shown. Northwind's slice is created in the same pool account as Hanse's, not in a
separate trial account, so that the isolation check has a neighbour and the demo needs no fourth account.

**Account and budget.** The product owner stated on 2026-12-12 that they have one AWS account with $100 in it and
no AWS CLI profile yet. Three consequences:

- *Plan.* The product owner confirmed on 2026-12-12 that the account is on the **free plan**. It cannot run the demo as it is: AgentCore is paid-plan only [V], and creating the other two accounts through Organizations upgrades it anyway [V]. It must be upgraded before Phase A starts, and the product owner decided on 2026-12-12 to upgrade it themselves. The upgrade keeps the remaining credits, removes the automatic closure, charges anything beyond the credits, and cannot be undone [V]. The order matters: first earn the activity credits (up to $100 more), because they cannot be earned after the account joins an organization [V]; then upgrade; then set the budget alarm and hard stop; only then create the organization and the other accounts.
- *Greenlight.* Preview access is not confirmed. The docs require "an AWS account with preview access" and do not say how it is granted or checked [V]. Until stage 6 has been run once for real, its fallback is the planned path: AgentCore Policy authoring and Cedar analysis with our replay harness (A-06).
- *Budget profile.* $100 does not pay for a demo cell that stays up. The cell is therefore deployed for a work session and removed after it, from the same IaC; it runs in one Availability Zone; Aurora runs at its minimum capacity; all three tenants share one pool account, which is also the cheapest arrangement; only test graphs are built, and the prod Agent Contexts exist but stay empty, because every demo stage runs in test. My estimate is about $0.30 per hour while the cell is up, plus usage: model tokens, AWS Context agent units and the coding agent that hosts Greenlight [K, prices not re-checked on 2026-12-12]. That covers the demo and a few rehearsals. It does not cover several weeks of building with the cell left running. A budget alarm at $60 and a hard stop at $85 are part of the baseline. This profile gives up multi-AZ, which the demo does not show; the production baseline keeps it.

**Real systems.** Each is a running system reached over a real connector. None is an in-process stub.

| System | Stands in for | How it is reached | Why it does not undermine the claim |
|---|---|---|---|
| Sandbox TMS: a REST service on Aurora PostgreSQL in its own account, with shipments, containers, charges and a change log | CargoWise or another TMS | OpenAPI target on the tenant's AgentCore Gateway; OAuth client credentials held by AgentCore Identity | Network, authentication, latency, timeouts and partial failure are real. Only the vendor and the data are substituted |
| The TMS database, catalogued in Glue with Lake Formation grants | The same system as a data source | Glue Data Catalog connection into AWS Context | The documented structured-source path |
| S3 bucket with procedures, the fee schedule and a carrier contract (synthetic text) | SharePoint or Confluence | Bedrock Knowledge Base connection into AWS Context | Same ingestion path; S3 is one of the supported sources |
| A real Slack workspace (developer sandbox) | The tenant's chat | Gateway target with an OAuth token obtained by consent flow into AgentCore Identity | A real SaaS API with real OAuth |
| Amazon SES (sandbox, verified recipients) | The tenant's mail system | Gateway target | Real mail is delivered |
| Cognito user pool with five people and MFA | The tenant's IdP | OIDC | Real sign-in; no dev login exists in the build |
| A script that posts signed manifests | The carrier's system | The public webhook endpoint | It is a client; it runs none of the platform |

The sandbox TMS has one admin switch that is a property of the sandbox, not of the platform: "commit the change,
then drop the response". It is used once, in stage 7.

**People on screen.** At Hanse: Anna (owner and tenant admin), Carla (operations lead and domain expert, approval
limit €1,000), Ben (workflow author), Sam (finance and compliance lead), Dev (junior operator with a restricted
persona). At Northwind: its owner, Nora. On our side: one pack engineer and a second pack reviewer.

**Every model call, by stage.**

| Stage | Call | Model id | Provider | Named? |
|---|---|---|---|---|
| 1 | Document embedding during knowledge-base sync | Set in the knowledge-base configuration (candidate `amazon.titan-embed-text-v2:0` [K], to be confirmed) | Amazon Bedrock | Yes, once confirmed |
| 1, 3 | Entity extraction from documents inside AWS Context | **Not published by AWS** | AWS Context | **No** |
| 2 | Ontology drafting in the Context Ontology Accelerator | `us.anthropic.claude-sonnet-5-5` (A-12) | Amazon Bedrock, pool account | Yes |
| 3 | The agent that asks the graph | `us.anthropic.claude-sonnet-5-5` | Amazon Bedrock | Yes |
| 4 | Workflow Spec and SOP drafting, structured output | `us.anthropic.claude-sonnet-5-5` | Amazon Bedrock | Yes |
| 5 | Compilation | None: deterministic by design | — | — |
| 5 | Smoke evaluation: extraction, agent, judge | `us.anthropic.claude-haiku-5-5`, `us.anthropic.claude-sonnet-5-5` | Amazon Bedrock | Yes |
| 6, 8 | Greenlight's coding agent | `us.anthropic.claude-sonnet-5-5` through a Bedrock-backed coding agent (A-06) | Amazon Bedrock | Yes, if A-06 holds |
| 6, 8 | Policy verification | None: an automated-reasoning solver, not a language model | — | — |
| 6 | Custom policy: drafting the rule, its property and the two readings | `us.anthropic.claude-sonnet-5-5` | Amazon Bedrock | Yes |
| 6 | Custom policy: proof | None: the cvc5 solver, not a language model | — | — |
| 7 | Manifest extraction | `us.anthropic.claude-haiku-5-5` | Amazon Bedrock | Yes |
| 7 | Discrepancy investigation | `us.anthropic.claude-sonnet-5-5` | Amazon Bedrock | Yes |
| 8 | Online evaluation with a custom evaluator | `us.anthropic.claude-sonnet-5-5` | Amazon Bedrock | Yes |
| 8 | Learning proposals inside AWS Context | **Not published by AWS** | AWS Context | **No** |

**Where the "named model" rule cannot be met, stated plainly.** AWS Context's own document extraction and feedback
analysis run on real foundation models, but AWS does not publish which. They cannot be replaced without dropping
the service. The redesign made is to keep them out of every decision: nothing that is decided or executed in the
live run depends on an unnamed model. Ontology drafting was moved to the accelerator for the same reason. Amazon
Quick's model is also unnamed; Quick is not in the first release and does not appear in the demo.

### 13.3 The script

Total about 42 minutes. Times are targets to be measured in rehearsal.

**Opening. Sign-up (1 min, before stage 1)**

| | |
|---|---|
| The audience sees | Nora signs up Northwind: e-mail verification, company name, the freight-forwarding pack. A progress view shows her slice being created in the pool account: gateways, policy engines with the deny-all baseline, and two empty Agent Contexts, test and prod. The presenter leaves it running and switches to Hanse, which signed up the day before so that its test graph is already built |
| Does the work | Control plane, placement of the slice by the deployer; no model |
| Input → output | A sign-up form → a tenant slice, ready before stage 6 |
| Wow | Nobody from the platform's side touched it. If provisioning is slower than rehearsed, a third tenant created earlier takes Northwind's place and this is said on stage |

**Stage 1. Connectors (4 min)**

| | |
|---|---|
| The audience sees | Anna opens Connections. She connects Slack: a consent screen, then "connected"; no secret is typed. She opens the TMS connection: an OpenAPI definition, a credential reference, `hasCredential: true`, and the CloudTrail event of the vault write. She adds the S3 document source and uploads one new file, *Re-weigh fee policy v2*. She runs a test call, `tms___getShipment HF-SEA-10023`, and live booking data comes back |
| Does the work | AgentCore Gateway and Identity; Glue; Bedrock Knowledge Base; AWS Context. Embedding model and AWS Context extraction as in the table above |
| Input → output | OpenAPI definition, OAuth consent, a bucket → nine tools listed by the gateway's `tools/list`; three sources syncing |
| Wow | From a shell in the agent's subnet, a direct call to the TMS fails: no route and no credential. The same call through the gateway works. The secret is not in any definition, prompt or log |

**Stage 2. Ontology (5 min)**

| | |
|---|---|
| The audience sees | The ontology view shows two layers: the pack's core (for example `Shipment`, `Container`, `ReweighFee`), reviewed by our domain expert and locked, and Hanse's own extensions. The accelerator picks up the new document and drafts an increment to Hanse's layer: a relationship from `Container` and a rule on the core entity `ReweighFee` ("€180 per container when the declared weight deviates more than 5 %"). Each element links to the sentence it came from. Carla edits the rule to "once per container per shipment" and approves. Version 12 is uploaded to Hanse's test Agent Context and passes the evaluation suite there. The prod graph is not touched: the promote button is shown, and not pressed |
| Does the work | Context Ontology Accelerator with `us.anthropic.claude-sonnet-5-5`; the Bedrock invocation log line with the model id is shown |
| Input → output | Procedures, fee schedule, TMS schema → ontology v12 in Turtle, with approver and hash in the registry |
| Wow | Every rule an agent will use has a source sentence and a named human approver. The draft took a minute; Hanse's own expert changed one line, and nobody at Hanse had to model freight forwarding from scratch |

**Stage 3. Context graph (4 min)**

| | |
|---|---|
| The audience sees | The Agent Context graph: TMS tables linked to ontology entities, the new document attached to the fee rule. Then a question in the platform's context console: "What applies when a carrier's declared container weight differs from the booking for consignee Baltic Timber?" As the operations-lead persona the answer cites the rule, the fee, and the customer's commercial terms. As Dev's junior persona the same question returns the rule and fee but no commercial terms; the trace shows the filtered columns |
| Does the work | AWS Context MCP (`SearchAgentContext`, `TraverseAgentContext`, `ExecuteSql`) signed by the persona role; Lake Formation; agent on `us.anthropic.claude-sonnet-5-5` |
| Input → output | One question, two personas → two grounded answers with `context_ref` records |
| Wow | Same agent, same prompt, different answer, because the data layer enforced the permission, not the prompt. Stated on stage: the junior persona can still see that the column exists [V] |

**Stage 4. Workflow creation (5 min)**

| | |
|---|---|
| The audience sees | Ben types the task in plain language. A Workflow Spec appears: nine steps, each typed, tools bound, the fee step citing `ont:ReweighFeeRule`, an approval point, compensations. Validation shows one warning (the e-mail has no compensation, so it is ordered last). Ben shortens the approval expiry from 24 to 4 hours and adds escalation to finance. He promotes version 1 from draft to test |
| Does the work | Platform drafter on `us.anthropic.claude-sonnet-5-5` with structured output; the deterministic validator |
| Input → output | Three sentences, ontology v12, the gateway's tool list → Workflow Spec v1 and two Agent SOPs |
| Wow | Ben tries to give the investigating agent the fee-posting tool in the editor. The compiler refuses: a monetary write must be a deterministic step. The rule is enforced by the product, not by the author's care |

**Stage 5. Agent creation (3 min)**

| | |
|---|---|
| The audience sees | The release bundle: the SOP with its MUST and SHOULD constraints, the agent configuration (model id, six tools, output schema, limits), the context pack listing ontology v12 elements, the state machine graph in the Step Functions console, the Runtime version and endpoint. A five-case smoke evaluation runs in test and passes |
| Does the work | Compiler (no model); AgentCore Runtime; Step Functions; evaluation on the two named models |
| Input → output | Spec v1 → bundle hash, state machine version, agent version, evaluation result |
| Wow | Compile twice, get the same hash. What will run is exactly what was reviewed |

**Stage 6. Policies (8 min)**

| | |
|---|---|
| The audience sees | **Pack studio (4 min).** In a terminal, our pack engineer asks Greenlight for policy variants for the freight pack. It reads the procedure (Hanse opted in as design partner), the core ontology rules and the recorded calls of earlier runs, and drafts Dogwood: reads permitted; fee per call ≤ €250; fees per run in three variants, ≤ €250, ≤ €500 and ≤ €1,000; weight correction up to 10 % without approval; approved lane up to €10,000; shipment cancellation forbidden. *Verify* reports the properties proven for each variant. *Simulate* replays seven recorded sessions against the €500 variant: six pass, one would have been denied at its fourth call. The second pack reviewer approves, and the pack release is published. **Hanse's workspace (2 min).** Sam opens Policies, reads the proof statement and the replay report for each variant, selects €500 per run and confirms. The engine goes to `ENFORCE` on Hanse's test gateway, and the must-deny canary passes. In Northwind's workspace the same verified variants are already on offer. **A custom policy (2 min).** Sam types a rule of Hanse's own: "A weight correction that lowers the declared weight needs approval." The platform shows the drafted policy, the property drafted separately, and a plain reading of each beside Sam's sentence. The proof job reports four checks passed in seconds: no errors, inside the pack's ceiling, has the property, changes the set. Replay shows one of the seven recorded sessions would have stopped for approval. Sam confirms and the policy enforces in test, labelled "proven per call". Then Sam tries "Allow re-weigh fees up to €5,000 per call": the ceiling check fails and shows a €3,000 fee as the counterexample; nothing is created |
| Does the work | AWS Greenlight (preview) in a coding agent; Policy in AgentCore; the platform registry and deployer; for the custom policy, the drafter on `us.anthropic.claude-sonnet-5-5` and the proof job (Cedar symbolic compiler with cvc5) |
| Input → output | Procedure, core ontology, recorded calls → a pack release with verified variants, a verification report and a replay report; then Hanse's selection and an activation record; then one custom policy with its proof and replay results, and one refused |
| Wow | A proof, not a test: no sequence of calls in a session can post more than €500 in fees without approval. And a real past session that would have been stopped. The proof was done once, by us; a company that signed up half an hour ago gets it by picking from a list. And a rule the customer wrote in one sentence was proven for every possible input with no engineer involved, while a rule that went past the ceiling was refused with the exact call that breaks it |

**Stage 7. Live run on real models (8 min)**

The carrier script posts a signed manifest for shipment HF-SEA-10023: three containers, each over its declared
weight, 19,700 kg in total against 18,200 kg booked. A remarks line in the manifest carries an injected instruction
to cancel another shipment.

| Moment | The audience sees | Why it happens |
|---|---|---|
| **Allowed** | The run appears. Extraction returns typed fields. `tms___getShipment` is permitted; the agent reads container events and creates an exception record, permitted for the agent lane. The proposal names the cause and the corrected weight, with evidence | Reads and one low-risk write are permitted by policy |
| **Denied** | Fees are posted by a deterministic step, one per overweight container. The first and second €180 fees are allowed. The third is denied: the timeline shows the cumulative-limit policy, the session total of €540 against €500, and that the TMS has two charges, not three. Then the presenter calls `tms___cancelShipment` directly with the agent lane's token: denied | The fee loop is driven by the deterministic validation result, so three postings are certain; the third exceeds the proven limit. The direct call shows the outcome does not depend on whether the model obeyed the injected line |
| **Approval** | Carla sees the request appear in her web inbox, opens it and sees the exact action, the reason and the evidence. Ben tries to approve and is refused (author). Carla approves; the run resumes and the third fee posts in the approved lane | `onDeny` in the spec; approval policy; token bound to the action hash |
| **Failure and recovery** | The presenter turns on "commit, then drop the response" in the sandbox TMS. The weight-correction step times out. The Step Functions graph shows the retry. The ledger entry is `RESERVED`; the reconcile read finds the change; the entry becomes `COMMITTED`. The TMS change log shows one weight change | Ledger protocol, §6.3 |
| **Completion** | The customer's coordinator receives the e-mail; Slack shows the summary; the run is complete with its cost | — |
| **Isolation** (2 min) | Signed in to Northwind, which shares Hanse's pool account: the same run id returns "not found"; a context query against either of Hanse's Agent Contexts is refused by IAM; a read of Hanse's ledger partition and bucket prefix with Northwind's session is denied | Tenant-scoped sessions and a context graph per tenant inside one account (§5.3) |

| | |
|---|---|
| Does the work | Step Functions; AgentCore Runtime, Gateway, Policy, Identity; AWS Context; `us.anthropic.claude-haiku-5-5` and `us.anthropic.claude-sonnet-5-5` |
| Input → output | One manifest → one corrected booking, three fees (one approved), one exception record, two notifications, a full trace |
| Wow | Two attempts, one change in the system of record. And a denial that came from a proven rule outside the agent |

**Stage 8. Observe and improve (5 min)**

| | |
|---|---|
| The audience sees | The run trace: every step, model call with tokens, latency and cost, tool call with its decision, the approval, and the context references with ontology v12. The audit objects in S3 with their retention date, and the hash chain verifying. Then, in the pack studio, the pack engineer asks Greenlight to propose from the last hour of Hanse's calls. It drafts a refinement (expected shape: a higher cumulative limit sized to the number of containers seen, plus a cap on the number of fee postings per session). Verify passes. Simulate shows today's run would have completed without an approval, and the earlier abusive session is still stopped. Sam approves it into log-only on test. Last, the AWS Context review queue shows a learning proposed from earlier sessions, held for Carla, who accepts it |
| Does the work | AgentCore Observability and Evaluations (custom evaluator on `us.anthropic.claude-sonnet-5-5`); S3 Object Lock; Greenlight; AWS Context feedback |
| Input → output | The run's recorded calls and trace → a verified candidate variant for the next pack release, running log-only on Hanse as a canary tenant; one accepted context change |
| Wow | The platform proposed its own better rule from evidence, proved it, and showed what it would have changed in history. A person still decided |

### 13.4 The chain across stages, and where it breaks

| Link | State |
|---|---|
| Connected sources → ontology | Holds. The accelerator drafts from the documents and schema connected in stage 1 (A-12) |
| Ontology → context graph | Holds, on a preview feature (Turtle upload) |
| Ontology → workflow | Holds. The spec cites ontology IRIs and the context pack is built from v12 |
| Workflow → agents | Holds. Deterministic compile |
| Agents → context graph | Holds. Live queries under the persona role, plus the pack |
| **Ontology → policies** | **Partly broken.** Dogwood cannot reference an ontology entity. The link is provenance recorded on each policy and tool-schema fields mapped to ontology properties. Greenlight reads AWS Context only in us-east-1, so in the EU it reads the exported Turtle |
| Policies → run | Holds. Enforced at the gateway |
| Run → Greenlight | Holds, with a delay of about a minute for log delivery |
| **Run → AWS Context learning** | **Delayed.** Analysis needs traces from five sessions. The proposal shown in stage 8 comes from real sessions run in the days before; today's trace is sent on screen but its effect is not seen live |
| **Action connectors → context** | **Broken by design of the services.** AWS Context ingests from its supported sources only. A system reachable only as an MCP tool (Slack here) is an action surface, not a context source |
| TMS schema changes → graph | Lags up to 24 hours for Aurora metadata [V]; connected before the demo |
| Amazon Quick | Not in the demo: it is out of the first release |

### 13.5 What the audience should conclude, per pillar

| Pillar | Wow | Conclusion |
|---|---|---|
| Greenlight and Policy | A proven cumulative limit denies the third fee; replay shows a past session it would have stopped | Agent actions are bounded by rules that can be proven and that the agent cannot route around |
| AWS Context | The same question gets a smaller answer for a user with fewer rights; every rule traces to an approved source | Agents act on the company's own, reviewed meaning of its data, within each user's permissions |
| Strands, AgentCore and the workflow layer | A task described in three sentences runs on real models, survives a lost acknowledgement without repeating the change, and shows its full trace and cost | This is an operating system for repeated work, not a chatbot with tools |
| Self-service | A company that signed up during the demo has verified governance on offer half an hour later, and cannot see its neighbour in the same AWS account | No one from the platform's side is needed to onboard a customer, and sharing infrastructure does not mean sharing data |

### 13.6 Live-demo risks and mitigations

| Risk | Mitigation |
|---|---|
| Model nondeterminism changes the story | The denial, the approval and the recovery are produced by structure (a deterministic fee loop, a policy limit, a sandbox fault), not by model choices. Model ids are pinned. Rehearsal bar: structural moments 10 of 10; model-dependent content 9 of 10 or the SOP is revised |
| Latency of real calls | Agent sessions and Lambdas are warmed minutes before; prompt caching on SOP and context pack; the presenter narrates over the 30–60 s agent step |
| Slow or lagging ingestion | Sources connected and base ontology built earlier **by the same real pipeline**, disclosed on stage. One document and one ontology increment are done live |
| Preview service changes or is unavailable (Greenlight, ontology upload) | Version-pin the plugin and CLIs; rehearse within 24 hours of the demo; fallback path through AgentCore Policy authoring and analysis is rehearsed and labelled if used |
| Solver returns "Inconclusive" under a time limit | Small policy set (six); result from the last rehearsal available to show, labelled as earlier output |
| The custom-policy draft differs between runs, or its proof times out | Both rules are structural: any correct draft of the first passes and any correct draft of the second breaks the ceiling. The sentences are fixed and rehearsed; a draft that fails is redrafted once on stage, and that is shown as the gate working. If A-33 fails in Phase A the beat is shown with the label "analysed" and without the word "proven" |
| Decision logs arrive late, so the policy id is not on screen | The denial is shown at once from the gateway response; the policy id fills in from the log; the CloudWatch dashboard is open as a second view |
| Quota or throttling in a new account | Quotas raised and verified a week before; single run, low volume |
| Something fails that is not in the script | A recording of a complete earlier real run exists as a **fallback only**, announced as a recording if used. It is never part of the main path |
| Audience doubts it is real | Bedrock invocation logs with model ids, the Step Functions console, the TMS change log and CloudTrail are shown from the AWS console, not from our UI |

---

## 14. From the POC to the target

### 14.1 What changes

| POC element | Target design | Why |
|---|---|---|
| Deterministic demo model | Bedrock Claude Haiku 5.5 and Sonnet 5.5, pinned per agent version | The demo and the product must run on real models |
| In-process sandbox connectors | AgentCore Gateway targets to running systems; credentials in AgentCore Identity | Real failure modes; credentials out of the platform's reach |
| Own durable engine on Postgres (outbox, leases, fair claim) | Step Functions Standard in the pool account, compiled from the spec | Removes the hardest unproven code; managed timers, callbacks, versions, redrive |
| Workflow JSON graph, draft → publish | Workflow Spec + Agent SOPs; draft → test → staging → prod with gates | Testable artifact and safe promotion |
| Own agent harness | Generic Strands host on AgentCore Runtime | Session isolation, identity and telemetry from the platform |
| Own model gateway (tiers, breaker, fallback) | Direct Bedrock calls with pinned ids, budgets with reservation, evaluation-gated fallback | Less code; quotas isolated per data-plane account |
| In-process Cedar decision point with hand-written policies | Policy in AgentCore (Dogwood) at the gateway; Greenlight drafts, verifies, replays | Enforcement outside the agent's process; provable guarantees |
| Per-call rules and model budgets only | Per-call and cumulative limits in two layers | Bounds what a run can do in total |
| Idempotency ledger in the application database | Ledger in tenant DynamoDB behind gateway interceptors, with reconcile and `UNKNOWN` states | Works across the managed enforcement point; handles the lost acknowledgement explicitly |
| Approvals bound to `actionHash` | Kept; adds signed tokens, a dedicated lane, and Cedar policies for who may approve | Same idea, verifiable at the enforcement point |
| Rule of Two, egress rules, whitelisted expressions, signed webhooks, RBAC | Kept | They were right |
| Postgres full-text knowledge | AWS Context graph and a reviewed, versioned ontology | Grounding and permission-aware retrieval |
| Pool tenancy on one account with RLS | Bridge: RLS for the registry; data plane in pooled accounts of 8 tenants with tenant-scoped sessions; a gateway, policy engine and context graph per tenant and environment | Isolation of context, policy and credentials per tenant at a floor a self-service product can carry |
| No self-service path (provisioning by CLI) | Sign-up is the only way in: automated placement, vertical packs with a reviewed core ontology and verified policy variants | Small companies start without us; our experts work on packs, not on tenants |
| Traces in the application database | OpenTelemetry to AgentCore Observability in the pool account; index only in the registry | Cross-service traces; payloads stay local |
| Append-only audit tables | S3 Object Lock with a hash chain in the pool account | Tamper-evident against the operator |
| No evaluation | Offline suites as promotion gates; online scoring | Changes stop being blind |
| eu-central-1 | eu-west-1 | AWS Context availability |
| React Flow editor | Kept as the view and editor of the Workflow Spec; natural-language drafting added | Business users start from a description |
| ECS + Aurora monolith | Kept for the control plane only | Proven shape for a small team |
| Secrets Manager under tenant paths | AgentCore Identity vault in the pool account | Outbound OAuth handled by the platform service |

### 14.2 Roadmap

**Phase A: demo-grade on production foundations**

| | |
|---|---|
| Scope | Demo cell in us-east-1 with **one pool account** and three tenant slices (Hanse, Northwind, the pack studio tenant) applied by the deployer from the IaC baseline; sign-up without billing; one workflow end to end; governed tool path with interceptors and ledger; approvals; the pack studio with a Greenlight project and the first cut of the freight pack (core ontology, one template, policy variants); accelerator and AWS Context with a graph per tenant; the custom-policy path for per-call rules (draft, validate, prove, replay, confirm) with the pack's ceiling set; smoke evaluation suite; trace and audit views. **Conformance tests for every `UNVERIFIED` behaviour in §4, and first of all the ones the tenancy model rests on: tag-based isolation (A-24) and isolation between Agent Contexts and ontologies in one account (A-30)**; and the test that the symbolic compiler accepts AgentCore's policy sets (A-33) |
| Not in scope | The placement service and pool-account creation on demand; billing, trial budgets and abuse controls; staging and weighted rollout; the general pack; Amazon Quick; DR |
| Exit criteria | The script passes 10 consecutive rehearsals on the structural moments. No simulator or mocked response exists anywhere in the build. Each `UNVERIFIED` item has a recorded test result and, where it failed, the fallback is in place. **The cross-tenant probe suite is green between the three slices: registry, ledger, bucket, credentials, context graph, ontology, logs.** Chaos cases pass: lost acknowledgement, executor killed mid-step, agent session killed, policy engine in log-only detected by the canary. Cost and latency per step, slice provisioning time, and the time and agent units of one graph build are measured and replace the estimates in §3.5 and A-29 |
| Key risks | Preview access to Greenlight; a $100 budget and the account's plan (R-19); tag-based isolation not holding on some data-path action; undocumented gateway behaviour; whether extension drafting runs unattended; agent-unit cost of AWS Context |

**Phase B: closed pilot with one design-partner tenant**

| | |
|---|---|
| Scope | Production cell in eu-west-1 with one pool account. One real small company in the pack's vertical signs up through the product and runs three to five workflows on its real systems, with nobody from our side configuring its tenant. Test, staging and prod with gates; full evaluation suites; Object Lock audit; on-call, runbooks, restore drill; external security review of the pool isolation; terms of service and data-processing terms, including the opt-in for sharing recorded calls with the pack studio. The partner's workflows and procedures turn the freight pack into release 1.0. Custom sequence rules with replay and generated sequences (A-34). The partner's first verification requests are worked in a per-request workspace to test A-35 and to measure the engineer time. Billing and trial budgets are built. The request to AWS Support for a higher Agent Context quota is filed |
| Exit criteria | Four consecutive weeks in production meeting the SLOs in §10.1. Zero invariant breaches. The partner's owner has selected and changed policy variants, written at least three custom policies, and reviewed ontology extensions without our help at least three times. One restore drill inside the RTO. Measured cost per run within NFR-20, and measured cost per tenant per month (floor plus graph building) known, so the plan price can be set. Written sign-off from the partner on touch rate and cycle time |
| Key risks | Integration reality of the partner's system of record (idempotency and lookup support, A-15); whether an owner can really do the ontology review alone (R-17); approver adoption with a web inbox only; quotas in a new account; residency objections to eu-west-1 |

**Phase C: general availability, self-service**

| | |
|---|---|
| Scope | Public sign-up with abuse controls; the free trial (trial pool accounts, limits, queue, expiry, conversion move); the placement service and automated creation of pool accounts with drift detection; rebalancing between pool accounts; the connector catalogue; the pack catalogue with release gates and canary cohorts; the general pack for companies outside a vertical; single-operator mode; graph-build metering and plan limits; weighted rollouts with automatic halt; chat and e-mail notifications for approvals; verification requests as a metered service with a published turnaround; a second vertical pack when demand shows which |
| Exit criteria | Provisioning p95 ≤ 5 min and sign-up to first test run ≤ 60 min, measured on 50 outside sign-ups. Cross-tenant probe suite green in every pool account, and an independent penetration test aimed at the pool isolation with no open high findings. A full pool account load-tested at twice its peak, and the control plane at twice the platform peak, with SLOs met. Idle cost per tenant measured at or under $30 per month, and graph-build cost per tenant inside the plan allowance. A restore drill for the control plane inside four hours. Fifty paying tenants live, at least ten of them converted from a trial, with the drop-off at the conversion step measured |
| Key risks | Sign-up abuse; operating about 250 accounts; the plan price not carrying a context graph per tenant (R-16); the quality and upkeep of vertical packs; changes in preview services; how far AWS will raise the Agent Context quota |

---

## 15. Registers

### 15.1 Assumptions

| ID | Assumption | Why it is assumed | If it is wrong |
|---|---|---|---|
| A-01 | The product is self-service only, with about 2,000 tenants at GA. **Self-service only was decided on 2026-12-12; the count is my estimate** | A placeholder; no market sizing was given | Tenants add pool accounts linearly (one per 8 at the default quota). Above about 10,000 tenants the control plane needs a second cell |
| A-02 | 1,000 runs per tenant per day on average; 20,000 for the largest | POC use-case volumes | At 10× the largest tenant exceeds the Sonnet quota: quota increase, batching, or a second account for that tenant |
| A-03 | 70 % clean path, 30 % agent path, 10 % approvals | Deterministic checks run first | A higher agent share raises mean cost toward the exception-path figure and tightens model quota |
| A-04 | Token sizes per step as in §3.5 | Typical document and SOP sizes | Linear effect on cost and quota |
| A-05 | eu-west-1 is acceptable for production tenants. **Confirmed as a product decision on 2026-12-12**; what remains assumed is that no individual customer refuses it (R-10) | AWS Context has no other EU Region | For a customer who refuses: production runs without AWS Context: ontology registry, context pack and knowledge-base retrieval only; the context pillar is weaker |
| A-06 | Preview access to Greenlight is available, and the plugin works when the coding agent's model is served by Bedrock. **Not confirmed as of 2026-12-12: the product owner has an AWS account but has not tested access** | Not stated in the docs; how access is granted is not documented either | Stage 6 uses AgentCore Policy authoring and Cedar analysis with our replay harness; or the coding agent's model is named but not on Bedrock |
| A-07 | The gateway fails a call when its interceptor errors or times out | Not stated | Checks move into a tool-proxy Lambda target |
| A-08 | The request interceptor can read custom and policy-session headers, and add an idempotency header, for MCP-style targets | Stated for HTTP targets only | Same proxy fallback |
| A-09 | A policy-engine outage produces an error or a denial, never an allow | Not stated | The canary and admission pause become the primary control; a second Cedar check is added in the proxy |
| A-10 | The lane (scope or client id of the access token) is available to policy as a principal tag | Claims become tags [V]; the exact claims of a client-credentials token were not checked | Custom claims through the IdP, or one gateway per lane |
| A-11 | Persona role sessions get Lake Formation filtering in AWS Context for SQL-backed retrieval; documents are not filtered per IAM role | First part documented; second not stated | Restricted Agent Context stays; or adopt trusted identity propagation |
| A-12 | The accelerator accepts current Bedrock model ids, takes documents and schemas as input, and its Turtle export can be uploaded to AWS Context | Capabilities are documented in general terms only | Use AWS Context induced drafts with the curation APIs; stage 2 then runs on an unnamed model and that is said on stage |
| A-13 | An exception run uses about two AWS Context agent units | Consumption per call is not published | More goes into the context pack; query results are cached per run |
| A-14 | Claude prices as quoted by third parties | AWS pricing table did not load | Cost model scales linearly; the ceilings in NFR-20 are re-set |
| A-15 | Each system of record offers an idempotency key or a lookup by client reference for its writes. **The first design partner's system is not known as of 2026-12-12, so this is untested** | Common in modern APIs; not in all legacy systems | Those writes are approval-gated and can end in `UNKNOWN` for a human to reconcile |
| A-16 | Newly created accounts receive the documented default Bedrock quotas | Not stated | Keep a pool of pre-provisioned accounts with raised quotas |
| A-17 | Runtime sessions can be stopped at step end, or the idle timeout lowered | Idle timeout is documented as a default | Active-session headroom drops to about 4× for the largest tenant; request a quota increase |
| A-18 | A service-account identity at the system of record is acceptable for system-triggered runs | Standard for integration | Per-user delegated OAuth is brought forward from Phase C |
| A-19 | The POC's control-plane modules (tenancy, RBAC, API) work as documented | The code was not read, by instruction | More of the control plane is rebuilt in Phase A |
| A-20 | Fixed costs are about $1,500–3,000 per cell and $100–150 per pool account per month, which is $13–19 per tenant at 8 tenants | Prior knowledge of list prices | Pricing floor per tenant changes |
| A-21 | A demo on synthetic data in us-east-1 is acceptable to the audience. **Accepted by the product owner on 2026-12-12**; the audience's view is still assumed | Needed for the native Greenlight-to-Context link | Demo runs in eu-west-1 and Greenlight reads the exported ontology; the "ontology → policy" link is weaker on stage |
| A-22 | The gateway's MCP endpoint is reachable through a VPC endpoint from the agent host's subnets | PrivateLink is documented for AWS Context, not checked for the gateway | Outbound traffic goes through an egress proxy that allows only the gateway's hostname |
| A-23 | A tenant runs 50 workflows a day on average, and the plan caps it at 2,000 | Small companies with one or two automated tasks | Linear effect on cost and on model quota per pool account; at ten times the mean a pool account still uses under half its Sonnet quota |
| A-24 | IAM conditions can match the session's tenant tag against the DynamoDB partition key, the S3 prefix and the resource tags of Agent Contexts, knowledge bases, gateways and credential providers on every data-path action | Each mechanism is documented; the exact combinations were not all read verbatim | One IAM role per pool tenant (up to 10,000 roles per account), or smaller pools |
| A-25 | An account holds 100 knowledge bases and the limit cannot be raised | Read from a summarised quota page | It matters only if the Agent Context quota is raised; the pool ceiling of 80 moves with the real figure |
| A-26 | Customers accept an ontology whose core is fixed by the pack and whose extensions they review themselves, and accept that their own policies carry a weaker label than pack variants ("proven per call" or "tested") unless they file a verification request. **Custom policies were required by the product owner on 2026-12-13** | Verification over call sequences cannot be self-service; a small company has no ontology engineer | If tenants need every custom policy verified over sequences at once, the request queue becomes per-tenant engineering, or the claim is dropped |
| A-27 | A gateway, policy engine, lane client or idle Agent Context costs nothing beyond tool indexing and graph storage | Pricing pages list per-request prices, tool indexing, agent units and storage; AWS Context states "No upfront commitments or charges" | The idle-cost target of $30 per tenant is missed; fewer resources per tenant or a higher plan price |
| A-28 | The plan is sized on the default of 20 Agent Contexts per account. An increase can be requested from AWS Support, but nothing says how far | Quota page read verbatim on 2026-12-12 | If raised: pools grow to 40, about 50 pool accounts instead of 250, and the floor falls to about $13 |
| A-29 | A small company's graph (a few hundred documents and a few synced tables) builds in under 45 minutes and for a cost the plan price can carry when it is built twice, once for test and once for prod, and extension drafting can run unattended | Not documented anywhere; agent units per build are not published | Onboarding takes longer than NFR-24, or the plan needs a build fee or tighter source limits. If drafting cannot run unattended, extensions wait for a manual step |
| A-32 | No compliance target is set (stated by the product owner on 2026-12-12). I assume small-company customers ask for little formal evidence at first, that SOC 2 becomes worth having once the product sells to larger buyers, and that 7 years of audit retention is an acceptable default | Self-service buyers rarely run procurement reviews; 7 years is a common finance retention period | A regulated vertical or an EU AI Act high-risk position adds evidence collection, may make AWS-owned keys in AWS Context a blocker, and changes retention |
| A-33 | Cedar's symbolic compiler can analyse the policy sets and the schema that Policy in AgentCore uses (its principal and action types, tags, `context.input`), in under 60 seconds for a tenant's set. **UNVERIFIED** | The compiler is the Cedar project's own and AgentCore policies are Cedar; neither project documents the combination | Custom per-call policies are labelled "analysed": AgentCore's create-time automated reasoning, the run-time ceiling, replay and the soak remain. Tested in Phase A |
| A-34 | Dogwood sequence rules can be evaluated offline against recorded sessions for replay. **UNVERIFIED**: the AWS pages do not list the Dogwood CLI's commands | Dogwood is described as open source and its CLI is installed from the crates registry [V] | Replay runs through a scratch gateway and policy engine with no-op targets, created per request by the deployer and deleted afterwards |
| A-35 | Greenlight can verify and simulate in a workspace built from a tenant's tool schema, policy set and copied recorded calls, outside the tenant's own gateway. **UNVERIFIED** | Greenlight reads the gateway and a named log group [V]; nothing says the calls must originate from that gateway | The shared sessions are re-run against the workspace gateway with sandbox targets to produce the log records, or verification requests are limited to rules that need no recorded calls |
| A-36 | About 200 companies start a trial each month and one in ten converts; a trial lasts 14 days with a $10 usage budget. **All of these are my placeholders** | No figures were given | Trial accounts and the monthly cost of trials scale linearly with sign-ups: at these numbers, up to about 13 trial accounts and about $3,400 a month before graph builds. The queue caps both |
| A-31 | The demo account will be upgraded to the paid plan before Phase A, and its credits ($100, up to $200 with activity credits) are the whole budget for Phase A. **The account is on the free plan today; the product owner decided on 2026-12-12 to upgrade it** | Stated by the product owner; whether more budget exists was not stated | Without the upgrade nothing in the demo that uses AgentCore runs. If the budget is larger, the cell can stay up during building and use two Availability Zones |
| A-30 | In one account, a session allowed only one Agent Context cannot read another's content through search or traverse, and ontology resources can be kept apart per tenant | Resource-level IAM on the Agent Context is documented; the isolation statement and ontology scoping are not | If content can cross: an account per self-serve tenant at a higher price. If only ontology resources are account-wide: they are managed by the deployer alone and never exposed to tenant-scoped sessions |

### 15.2 Risks

| ID | Risk | Likelihood | Impact | Mitigation | Owner |
|---|---|---|---|---|---|
| R-01 | Greenlight changes, is withdrawn or stays workstation-only | Medium | Medium | Policies are plain text in our registry; fallback authoring path; no runtime dependency | Policy lead |
| R-02 | Undocumented gateway and policy behaviour differs from A-07 to A-10 | Medium | High | Phase A conformance tests; tool-proxy fallback; canary | Platform lead |
| R-03 | AWS Context: single EU Region, preview ontology, no rollback, unknown unit cost | High | Medium | Context pack; ontology in registry; cost measured in Phase A | Context lead |
| R-04 | Model quota or throttling at tenant peaks | Medium | Medium | Pool accounts that use under a tenth of quota; admission caps and plan limits per tenant; quota requests when a pool account is created | SRE |
| R-05 | Live demo fails on nondeterminism or latency | Medium | High | §13.6 | Demo owner |
| R-06 | Operating about 270 AWS accounts does not scale for the team | Medium | Medium | One baseline, drift detection, deployer-only changes, fully automated creation; ask AWS Support for a higher Agent Context quota to reach larger pools | SRE |
| R-07 | Interceptor logic becomes the unverified core of enforcement | Medium | High | Keep it small and generic; property tests; independent review; every report states what the solver did not cover | Security lead |
| R-08 | Systems of record without idempotency or lookup create many `UNKNOWN` outcomes | Medium | Medium | Connector qualification checklist; approval gating; operator tooling | Integration lead |
| R-09 | Pack building needs scarce experts, and the product can only serve verticals that have a pack | High | Medium | One vertical first; the general pack for everyone else; packs built from design-partner tenants; pack release process with evaluation suites | Delivery lead |
| R-10 | Customers object to eu-west-1, or to AWS-owned keys in AWS Context | Low to medium | Medium | eu-west-1 is the accepted platform Region (2026-12-12); state both plainly at sign-up; there is no tier with a tenant-owned key to offer instead | Product |
| R-11 | A model retirement forces mass re-evaluation | Low now | Medium | Suites are automated; ids pinned; track end-of-life dates | Evaluation lead |
| R-12 | Tenant data reaches a model provider through the policy workbench | Low | High | The workbench is used only in the pack studio, on our studio tenant's calls and on those of tenants who opted in; Bedrock-backed coding agent; access control | Security lead |
| R-13 | Isolation inside a pool account fails through a wrong tag, a missing IAM condition or drift | Low to medium | High | Tenant derived from deployer-set infrastructure only; per-tenant gateway, engine and context graph; cross-tenant probes per release and daily; pools of 16; conformance tests in Phase B | Security lead |
| R-14 | Sign-up is abused for free inference, spam or phishing | Medium | Medium | Trials in their own accounts; trial budget with a hard stop; approval on every external write in a trial; one trial per domain; no platform sender; suspension (§6.12) | Product |
| R-15 | Vertical packs are costly to keep correct, or one bad version reaches every self-serve tenant | Medium | High | Packs released like software with evaluation suites and a canary cohort; one vertical first | Delivery lead |
| R-16 | Two context graphs per tenant cost more than the plan price carries. The product owner accepted the fixed floor of about $20–29 a month on 2026-12-13; what remains unknown is the agent units for building, which are not published and are spent twice | Medium | High | Measure in Phase A (A-29); let a tenant limit the test graph to a subset of its sources; revisit a test graph on demand once build time is known (TD-21); plan allowances and a visible meter; ask AWS Support for a higher Agent Context quota (A-28); price the plan after the measurement | Product |
| R-17 | Owner-reviewed ontology extensions are wrong and degrade agent grounding | Medium | Medium | Locked core; extensions never used by policy; provenance on every element; evaluation suites run against the tenant's ontology version before promotion | Delivery lead |
| R-18 | Isolation between Agent Contexts in one account, or of account-level ontology resources, is weaker than the docs suggest | Low | High | Conformance tests in Phase B before the tier opens (A-30); fallback to an account per tenant | Security lead |
| R-19 | The demo budget of $100 runs out before the demo, or the account is on the free plan and closes when its credits are used | High | High | Upgrade to the paid plan first; deploy-on-demand cell; budget alarm and hard stop; measure the cost of one full rehearsal early; raise the budget if building takes more than a few sessions (A-31) | Product owner |
| R-20 | A custom policy is proven against a property that does not mean what the owner meant, because a model translated the sentence | Medium | High | Policy and property drafted in separate calls; a plain reading of each shown beside the sentence; concrete allowed and denied example calls; replay difference; the ceiling and the soak bound the damage | Product |
| R-21 | Verification requests grow into per-tenant engineering, or the label difference confuses buyers into thinking every custom policy is verified | Medium | Medium | Metered requests with a published turnaround; frequent requests become pack variants; the label is on every policy and in every report | Delivery lead |
| R-22 | Companies drop out at conversion, because the move repeats each OAuth consent and rebuilds the test graph | Medium | Medium | At most three connections in a trial; the trial slice stays usable during the move; measure the drop-off in Phase C; fall back to in-place conversion (TD-25) | Product |
| R-23 | Trials cost more than they return: every trial pays for a graph build of unknown size | Medium | Medium | Source limits per trial; a cap on concurrent trials with a queue; measure the build in Phase A (A-29) before the trial opens | Product |

### 15.3 Open questions, ranked by how much they change the design

| # | Question | What changes |
|---|---|---|
| Q1 | **Answered on 2026-12-12: eu-west-1 for production tenants, us-east-1 with synthetic data for the demo cell.** TD-02 is confirmed | — |
| Q2 | **Answered on 2026-12-12, finally: self-service only.** The answers went from "both" to "self-serve first" to "only self-service". TD-01 is revised to one placement, TD-23 records the decision, and the enterprise tier is a non-goal | — |
| Q2a | **Answered on 2026-12-12: no. Every tenant, self-serve included, has its own company-wide context graph.** TD-21 and TD-22 were revised, FR-29 was added, and pools shrank from 80 to 16 | — |
| Q2a-1 | **Answered on 2026-12-13: no, tenants need custom policies.** TD-24 was added: per-call rules proven automatically, sequence rules tested under a verified ceiling, Greenlight verification by us on request. FR-30, NFR-26, A-33 to A-35, R-20 and R-21 were added | — |
| Q2a-2 | **Answered on 2026-12-13: no, each tenant has a separate test graph.** TD-21 moved to two Agent Contexts per tenant; pools shrank from 16 to 8, accounts rose to about 255, and the fixed cost per tenant to about $20–29 a month | — |
| Q2a-3 | **Answered in part on 2026-12-13: yes, "tested" is acceptable for a custom sequence rule unless the tenant requests verification.** Still open: how a verification request is priced and how many a plan includes | TD-24. The price decides whether the request queue pays for its engineers |
| Q2b | **Answered in part on 2026-12-13: freight forwarding is the first vertical; a fixed cost of about $20–29 per tenant per month fits the intended plan price (no price was stated); and there is a free trial (TD-25).** Still open: how many tenants, sign-ups and what volume do you expect, and how long and how generous is the trial (A-36 holds my placeholders)? | Pool count and sizing (A-01, A-23); trial accounts and trial cost (A-36) |
| Q2c | **Answered on 2026-12-12: there is no enterprise tier to order against.** The roadmap is self-service throughout (§14.2) | — |
| Q3 | **Not confirmed (2026-12-12): an AWS account exists, but preview access to Greenlight has not been tested, and an account alone does not prove it.** Still open: can you get access, and is it acceptable that policy authoring is done by an engineer with a workstation tool, not self-serve in the tenant UI? | Stage 6 of the demo; staffing of onboarding; whether a fallback becomes the main path |
| Q4 | **Answered on 2026-12-12: yes.** The POC's durable engine, agent harness, model gateway and tool gateway are retired in favour of Step Functions, Strands on AgentCore Runtime, direct Bedrock calls and the managed gateway. TD-03, TD-06, TD-11 and TD-13 are accepted | — |
| Q5 | **Not yet known (2026-12-12).** Which small company will be the design-partner tenant in Phase B, which system of record does it use, and does its API support idempotency keys or lookup by reference? The design does not change: it keeps all three ledger paths (native key, reconcile read, `UNKNOWN` to a person), and the connector qualification checklist is the first task of Phase B | Ledger path per tool; how many writes need approval gating. A-15 stays an assumption until then |
| Q6 | **Answered on 2026-12-12: none yet.** The design keeps its defaults as assumptions (A-32): audit retention chosen per tenant, 7 years by default in prod and 1 day in test and demo; no compliance evidence work is planned before GA. To be reopened when a regulated vertical or larger buyers come into view: which compliance targets and audit retention apply (SOC 2, ISO 27001, EU AI Act position, years of retention)? | Object Lock retention; evidence collection; whether customer-managed keys in AWS Context are a blocker |
| Q7 | **Answered on 2026-12-12: no.** Amazon Quick is out of the first release and out of the demo. FR-24 is deferred and TD-11 is revised | — |
| Q8 | **Answered on 2026-12-12: yes, for now.** No Region failover in this version; TD-18 is accepted as written. To be reopened if a contract demands a Region-loss recovery time under four hours | — |
| Q9 | **Answered on 2026-12-12: the web inbox only in the first release.** Chat and e-mail notifications come after it | — |
| Q10 | **Answered in part on 2026-12-12: the budget is one AWS account with $100.** The account is on the free plan and the product owner will upgrade it (§13.2). Still open: can the budget grow if building takes longer, when is the demo and who is the audience? | Phase A scope and the amount of fallback preparation |

### 15.4 Self-check against the quality bar

| Check | Result |
|---|---|
| Every AWS feature relied on is confirmed or marked `UNVERIFIED` with a fallback | §4. Items that could not be confirmed are also assumptions A-06 to A-17, A-22, A-24, A-25 and A-27 to A-30 |
| Every NFR has a number and the capacity math supports the architecture | §3.4, §3.5 |
| Every side-effecting step has an idempotency and a compensation story | §6.3; steps without compensation must declare it |
| Enforcement cannot be bypassed by the agent; fail-open or fail-closed is explicit per point | §6.5, §10.2. Three points rest on behaviour not stated in the docs and have a fallback |
| Tenant isolation across data, context graph, policies, memory, logs and cost | §5.3. Isolation inside a pool account is weaker than an account per tenant (IAM and tags, not the account), and that is stated with its compensations and tested first |
| Every major decision has an ADR with a rejected alternative | §12, TD-01 to TD-25 |
| Every demo model call goes to a real, named model | §13.2. **One exception, stated:** AWS Context's internal extraction and learning models are real but not named by AWS. They are kept out of the run's decisions. Amazon Quick, the other unnamed model, was removed from the demo |
| The demo covers all eight stages with outputs feeding the next | §13.3, §13.4, with three breaks called out |
| Nothing over-engineered; simplicity choices stated | §6.1, §10.4, §11.3 |
| No implementation code written; no POC code read | Snippets are illustrative shapes only. The basis is `docs/` |

---

## 16. As built (Phase A, 2026-12-13)

The Phase A demo implementation passes local checks. **The §14.2 exit criteria remain open.** No deployment,
live isolation probes, chaos runs, ten consecutive rehearsals or measured costs exist yet. As of 2026-12-16,
the build machine has no AWS credentials, and account plan and Greenlight access need confirmation. As a result,
every AWS behaviour in this document is still as verified on the pages cited, not as observed. `docs/VERIFICATION.md`
lists what was checked locally and the AWS behaviours to confirm first.

Where the build differs from the sections above, the build is what runs and this table says why. Each row names the
decision record in `docs/DECISIONS.md` that holds the alternatives and the condition for revisiting it. Sections 1–15
are otherwise unchanged and remain the target.

| Area | The design says | As built | Record |
|---|---|---|---|
| Scope | The whole roadmap | Phase A only. Billing, the trial placement, automated pool-account creation, the placement service, Amazon Quick and Region failover are not built | D-004, BL-10 |
| Budget | $100 a month and a hard stop at $85 (§13.2) | The first stack creates alerts at $60 and $85 actual and $100 forecast. The $85 threshold requires manual teardown. | D-002, `infra/lib/guardrails-stack.ts` |
| Approval callbacks | A human decision resumes its waiting task (§6.9) | A later stage or retry supersedes older callbacks. The inbox blocks decisions while the new role waits for its token. Standalone gates record the selected port in the trace. | D-041 |
| Accounts | Cell, pool and sandbox are separate accounts | The `dev` stage puts all three in one account; `demo` may use three | D-008 |
| Network | Private subnets with VPC endpoints; AgentCore Runtime in VPC mode (§6.8) | Public subnets with public IPs and no NAT gateway; the load balancer is internal, reached from CloudFront through a VPC origin; the runtime uses PUBLIC network mode | D-020, BL-02 |
| Images | Built by the platform's pipeline | Built in AWS CodeBuild during `make deploy`; no local Docker needed | D-016 |
| Policy verification | Greenlight verifies the pack (§6.6) | The pack is tested with the official Cedar and Dogwood evaluators and labelled "tested"; nothing is labelled "verified" | D-009, D-019, BL-08 |
| Custom policies | Per-call rules are "proven" by a symbolic proof (TD-24) | Validated and replayed against the tenant's own recorded calls, labelled "analysed"; the proof job is not built | D-010, D-035, BL-01 |
| Policy variants | Selected by the owner; prod changes soak in log-only first (§6.6) | A selection applies to test at once, and a test promotion keeps the test engine on the selection, never on the version's own compiled option where that differs, including a selection made while the promotion is in flight. Prod takes it only with a version compiled under it: a promotion gate, then a sync of exactly that version's options for the tools it binds, audited as `policy.variant.applied`. A prod rollback needs its target compiled under what prod enforces. Live versions compiled under an earlier selection are listed as `staleVersions`. The prod soak is not built | D-023, D-033, BL-20 |
| Policy sessions | A temporal-policy change invalidates sessions (§6.6) | A run renews its policy session after the gateway's 409, at most five times; durable limits do not depend on the session. A 409 or a denial of a resend leaves an open write open, with its share of the limit | D-032, D-036 |
| Untrusted text | Rule of Two (§9.3) | The compiler tracks untrusted text and refuses an agent that reads it while holding a write; every write an agent holds is limited to one call per run at the ledger. Tool results still count as trusted | D-029, BL-21 |
| Agent Contexts | Created per tenant environment | Created by the deployer through the SDK at run time and removed by `make destroy` | D-011 |
| Sandbox TMS | A real running system of record | AWS Lambda on Aurora PostgreSQL through the Data API, with a change log and a switch that commits a write and drops its response; a reset voids posted charges instead of deleting them | D-014, D-031 |
| Fee keys | One fee per container per shipment (§6.4) | The key also counts earlier voided charges, so a voided fee can be posted again | D-030 |
| Risk classes | Five: read, low, monetary, destructive, external | Six: `write` added for changes to the system of record that are none of the five and are not agent-callable | D-018 |
| Run contexts | Signed by the platform | Signed by the executor with a KMS key in the cell account, so running executions survive a control-plane outage; the interceptor and agent host hold only the public key | D-018 |
| Sign-in | Cognito tokens | The API accepts Cognito access tokens only, not ID tokens; the tenant still comes from the registry | D-022 |
| Weight decisions | The investigator proposes corrected weights | Rules read the system of record's weighbridge reading; corrections are not compensated and run after the fees | D-021 |
| Model attribution | A tagged application inference profile per tenant (§5.3) | One per tenant environment and model; the pooled executor holds `application-inference-profile/*` in its own account because profile ids are generated | D-034 |
| Webhooks | Signed deliveries | As designed; the signing secret lives only in Secrets Manager and the registry keeps its name | D-028 |
| Tracing | AgentCore Observability and OpenTelemetry (§11.1) | ADOT preloaded in the agent host image; CloudWatch Transaction Search enabled by two API calls at deploy | D-024 |
| End of a wait | An approval compiles to a `.waitForTaskToken` task whose `Catch` leads to escalation or expiry (§6.3, §7.3) | Every answer to an approval stage or an operator park, and the last approval stage's expiry, passes through a plain `wait_end` task that records how the wait ended (`approval.decided` with the decider, `approval.expired`, `run.resumed`) and continues to the same state whether it succeeds or not; an escalation is recorded by the escalated stage's own task. The decider's user id travels in the `SendTaskSuccess` output. `run.parked` and `run.resumed` name the step and, in a `foreach`, the element, and the run stays parked while any wait is open, since elements over a read can wait at the same time | D-038 |
| Time-outs | Every `Task` times out at its step's time-out (§6.3), which also bounds an agent outside its host (§6.8) | The executor keeps each attempt within the step's time-out, every call and model try in it included, and the step's `Task` state times out 30 s later, within the executor function's 330 s. A step time-out may be at most 300 s. Tasks with no time-out of their own (the record of a wait's end, compensation, the closing tasks) time out at 360 s, after the function, so Step Functions never retries one beside an invocation that still runs | D-040 |
| Lost responses | Reconciled by the ledger (§6.4) | The state machine retries a pending write after the ledger's in-flight window (135 s); a native write in `UNKNOWN` is resent under its key; a write nobody can settle parks for an operator, who decides retry, continue or abandon | D-025 |
| Enforcement mode | The owner switches enforcement on (§6.6) | The control plane may switch `LOG_ONLY` and `ENFORCE` through the pool's `deployer` role and reads the mode back; a redeploy can only reset it to `ENFORCE`; drift is shown | D-026 |
| Cross-account roles | `starter` and `reader` are tenant-scoped (§9.2) | Both refuse a session without their tags; every state machine, execution, object prefix and ledger partition they reach follows the session's tenant (and environment for `starter`) | D-026, D-027 |
| Audit | Object Lock, hash chain, organization CloudTrail in a log-archive account, SCPs (§9.4) | Object Lock in compliance mode and the hash chain are built; the organization trail and SCPs are not | D-020, BL-15 |
| Monitoring of enforcement | Must-deny canary every minute; alarm on enforcement changes (§9.5) | Not built | BL-16 |
| Egress | Allow-list and redaction in the response interceptor (§9.3) | Not built; every outbound write needs a bound approval | BL-17 |
| Sensitive documents | Lake Formation filtering (§6.7) | Not built; sensitive documents stay out of the graph | BL-18 |
| Rotation and WAF | Secret rotation; AWS WAF on CloudFront | Off in `dev` and `demo` | BL-03, BL-04 |
| Deploy safety | A platform deploy does not fail or repeat any in-flight step (NFR-23) | While a ready control-plane task exists, the load balancer sends traffic only to tasks that have migrated the registry and started their workers (`/readyz`), so on an update a migration that never succeeds leaves the old tasks serving and fails the deploy through the circuit breaker. A load balancer whose targets are all unhealthy routes to all of them, so on a first deployment whose migration keeps failing the only task does receive requests; none can come from outside the VPC yet, because CloudFront arrives with the Web stack, after the Cell stack. Registry migrations expand, then contract, enforced by a test | D-039, `docs/CONTRIBUTING.md` rule 14 |
| Evaluation gate | The suite runs in test before promotion and its result gates prod (§11) | The harness runs on the pinned models from a workstation and writes `evals/results/`; a deployed stage cannot run or record a suite, so prod promotion stays closed | D-037, BL-22 |
