# 06 · Interview preparation

How to present this work, defend the decisions, and handle the hard questions. Facts about Zauber are company claims
unless stated otherwise ([research notes](research/sources-zauber.md)); do not present them as verified.

---

## 1. The 60-second pitch

> I designed and built a multi-tenant agent and workflow platform for freight operations on AWS. The core idea is
> **AI proposes, deterministic controls dispose**: agents read manifests, emails and SOPs and propose actions, but every
> side effect goes through one tool gateway where a Cedar policy and, when required, a human approval bound to the exact
> action decide. Workflows are durable: state is in Postgres, every side effect carries an idempotency key and a ledger
> makes effects exactly-once across crashes. Tenants are isolated by row-level security and six other layers. It runs
> on ECS Fargate, Aurora Serverless v2 and Bedrock in Frankfurt, and nothing on the critical path depends on a preview
> service. The proof of concept has two end-to-end demos (manifest verification with an investigating agent and an
> email-to-ticket refund flow) and 107 automated tests including isolation, authorization and failure tests.

## 2. Five-minute architecture walkthrough (draw while talking)

1. **Planes** (draw four boxes): control plane (tenants, definitions, policies), workflow plane (durable engine),
   agent plane (harness + model gateway), data plane (Aurora RLS, S3, Secrets Manager); governance cuts across.
2. **One request path**: carrier posts a manifest → signed webhook → run + work item in one transaction → worker
   claims fairly → extraction → TMS read → rules → agent investigates → exception → approval → correction → child run
   notifies the customer.
3. **The gateway** (circle it): agent or workflow → tool gateway → tenant check → tool grant → schema → Cedar →
   approval (action hash) → ledger → secret → connector. "There is no other path to a side effect."
4. **Isolation**: RLS with `SET LOCAL ROLE` + `app.tenant_id`, default-deny when unset; secret paths; S3 prefixes;
   fair queue; per-tenant budgets.
5. **AWS**: CloudFront → ALB (origin secret) → Fargate API/worker → Aurora; Bedrock; Cognito; preview services as
   adapters (Greenlight advisory, Bedrock Gateway as future provider, AWS Context per tenant later).

### 2.1 Which diagram answers which question

The diagrams in [diagrams/](diagrams/README.md) are drawn in the AWS reference-architecture style (official
icons, account/Region/VPC/subnet groups, numbered flow badges). PNG versions at 2× are there for slides.

| When they ask… | Show | Point at |
|---|---|---|
| "Walk me through the architecture" | [01 platform](diagrams/01-platform-architecture.svg) | the 11 numbered steps; planes inside the ECS services |
| "Control plane vs data plane?" | [07 planes](diagrams/07-control-and-application-plane.svg) | the contract arrows: versions down, run state/usage/audit up |
| "How are tenants isolated?" | [04 isolation](diagrams/04-tenant-isolation.svg) | pool/bridge/silo and the seven layers |
| "Who can do what, and where is it checked?" | [05 identity](diagrams/05-identity-and-authorization.svg) | the four checkpoints; the model is never one of them |
| "How does an agent run?" | [08 agent](diagrams/08-agent-execution.svg) | harness loop, model gateway, tool gateway; AgentCore badges |
| "How does a workflow survive crashes?" | [09 workflow](diagrams/09-workflow-execution.svg) | outbox, fair claim, checkpoint before each side effect |
| "How do integrations work?" | [10 integration](diagrams/10-integration-execution.svg) | the ten-step tool gateway pipeline (step 4: tenant egress rules) |
| "Where is memory? Is AWS Context the source of truth?" | [11 data and context](diagrams/11-data-and-context-flow.svg) | six data kinds, each with its own source of truth |
| "Why do you own X and AWS owns Y?" | [12 ownership](diagrams/12-ownership-boundaries.svg) | owns / never owns / replaced by |
| "Accounts, network, DR?" | [02 accounts](diagrams/02-accounts-and-network.svg) | OUs, two AZs, silo tenant accounts |
| "How do you deploy safely?" | [03 pipeline](diagrams/03-deployment-pipeline.svg) | waves, approval before prod |
| "How do you operate it?" | [06 observability](diagrams/06-observability.svg) | fields on every record; tenant vs operator views |
| "How does this run on your laptop?" | [13 local demo](diagrams/13-local-demo.svg) | each stand-in, its AWS service, the env var that swaps them |

## 3. Ten-minute demo script

For a recorded **5-minute** version (product flow plus a quick architecture walkthrough, rehearsed against the local
AWS emulator), use [DEMO.md](DEMO.md#5-the-5-minute-script).

| Minute | Do | Say |
|---|---|---|
| 0–1 | Login page: two organizations, a consultant in both | "Users are global, access is per membership; the token only *selects* a tenant." |
| 1–3 | Ben → manifest workflow in the editor; open the agent node and the rules node | "Draft vs published; publish pins agent and sub-workflow versions." |
| 3–5 | Test run HF-SEA-10023; watch nodes; open run detail | "Each node attempt is a row; the agent trace shows SOP snippets, the TMS read, tokens and cost." |
| 5–6 | Carla → Approvals → approve | "Separation of duties: whoever started the run cannot approve its steps; approvals expire into an escalation path." |
| 6–7 | Run completes; child run; Demo tools → sandbox shows one correction and one email | "Exactly once, also after a crash; there's a test that kills the worker mid-node." |
| 7–8 | Run HF-SEA-10031 (injection) | "The model may be fooled; the system isn't: no cancel tool, and policy forbids agents from cancelling." |
| 8–9 | Northwind refund: Rita (limit €500) vs Frank | "Approval limits are attributes; the platform executes the frozen refund, not the model." |
| 9–10 | Policies page: simulate; Usage page | "Tenants author Cedar; costs are attributed per agent and workflow; budgets stop calls before they happen." |

If there is time, three short additions (each about a minute):

| Do | Say |
|---|---|
| Agents → describe "check carrier manifests against the TMS and flag mismatches" → **Draft with AI** | "The model drafts a spec; the platform drops tools that aren't connected, warns about destructive ones and clamps limits to the plan. Nothing is saved until a person creates it, and publishing is still a separate permission." |
| Workflow editor → select the extract node → **Test step** | "One node with sample input. A connector node runs as a dry run through the same policy decision, so there's no side effect and no approval is created." |
| Agent editor → **Deprecate** | "New interactive runs and new references are blocked; runs of already published workflows keep the pinned version until those workflows are republished." |

Backup if the UI misbehaves: `npm test` output and the e2e test files tell the same story.

## 4. Deep-dive questions and answers

### Multi-tenancy

**Q: Why pool with RLS instead of a database per tenant?**
Onboarding and migrations stay O(1); RLS makes isolation a database property rather than a coding convention. Silo
(same stack, own account) is the regulated tier. The cost is noisy-neighbour risk, handled with quotas, fair claim
and cells.

**Q: How do you prevent the app from forgetting to set the tenant?**
Tenant queries go through `db.tenant()`, which sets `SET LOCAL ROLE app_user` and `app.tenant_id` in the same
transaction; with no tenant set, policies match nothing. Bypass is `db.system()`, used at a short, enumerated list of
call sites (design doc §16). A test checks every tenant table for cross-tenant reads/writes.

**Q: Connection pooling and RLS: session leakage?**
Only transaction-local settings (`SET LOCAL`, `set_config(..., true)`), so returning a connection to the pool can't
leak tenant context. If we add RDS Proxy, its connection-pinning behaviour for `SET`-style statements must be checked
in the RDS Proxy docs and measured before adopting it.

**Q: A consultant is in two tenants. How is cross-tenant leakage avoided in the UI and API?**
The token is the identity; the tenant is a selector re-validated against memberships on every request; resources of
other tenants are 404. Tested with header spoofing.

### Durability and correctness

**Q: What happens if a worker dies after calling the TMS but before saving the result?**
The node was checkpointed `running`; the lease expires; another worker re-runs the node with the same idempotency key;
the ledger returns the stored result. If the crash happened after the TMS call but before the ledger write, safety
depends on the connector passing the key downstream: connectors declare idempotency support; for those that can't,
we reconcile (Phase 2). That's the honest boundary of exactly-once.

**Q: Two workers processing the same run?**
The claim locks the run rows with `FOR UPDATE SKIP LOCKED` and re-checks sibling leases, so one live lease per run; a
heartbeat renews leases during long agent steps. I found and fixed this race during the build and added a test.

**Q: Why not Step Functions?**
Each tenant's workflow would become an AWS state machine: account quotas, IAM per workflow, per-transition cost, no
tenant fairness, and two sources of truth for the UI. I'd use Step Functions for *platform* pipelines (tenant
onboarding, exports), not for tenant-authored graphs. The engine is behind an interface, so a cell could run on Temporal
later.

**Q: Why not Temporal?**
Great semantics, but a second stateful system to operate and workflow-as-code; our users author graphs. Our engine
gets the critical property (durable state + idempotent effects) with the database we already run.

**Q: Postgres as a queue: doesn't it fall over?**
At MVP scale it's simpler and transactional (no dual write). The message shape is IDs only, so moving to SQS fair
queues via an outbox relay is planned for Phase 2 with a clear trigger (DB CPU from polling, queue latency SLO).

### AI governance

**Q: How do you stop prompt injection?**
I don't rely on detecting it. Untrusted text is data; the agent only has tools its published spec grants; every call
is authorised by Cedar with default deny; destructive actions need human approval; outputs are schema-validated.
Worst case, an injected agent can only attempt a *permitted* action, and destructive ones still wait for a human.

**Q: Isn't a human approval just a rubber stamp?**
It's bound to the exact action (hash of tool, connection, input, idempotency key), shows evidence (agent rationale,
run context), enforces SoD and per-person limits, and expires into an escalation path. And policies keep low-risk
actions automatic, so approvers see only what matters.

**Q: Why Cedar?**
Principal/action/resource fits tool calls; it's analysable; it's what Verified Permissions and AgentCore Policy use, so
rules are portable. I evaluate in-process for latency and fail-closed control. Approval rules live in a separate set
so they can never grant access.

**Q: Where does Greenlight fit?**
It's in preview (Dec 1 2026) and enforces only at AgentCore Gateway or Strands Box, so it can't enforce our gateway or
workflow connector calls. I'd use it as an advisory analyser of our exported rules, and revisit at GA.

**Q: How does this compare to Coder's "AI operating layer" idea?**
Same thesis, different enforcement point. Coder governs coding agents through the environment they run in: egress
firewall, model gateway, attribution, budgets. Our agents run no code and can reach other systems only through the
tool gateway, so that gateway is our environment. The comparison found real gaps, and I closed four of them in the POC
([research](research/ai-operating-layer.md)):
- *contain the data*: e-mail recipients and chat channels were unrestricted, so I added tenant egress rules in the PEP
  (ADR-0036);
- *scope the access*: nothing checked the combination of grants, so publish now runs Meta's Rule of Two (ADR-0037);
- *control the spend*: workspace and per-run budgets (ADR-0039);
- *review*: a report of granted vs used, refusals and egress attempts (ADR-0040).

The fifth gap, external agents, is design only. They would reach tenant tools through the same gateway over MCP
(ADR-0038, moved to Phase 2).

**Q: Show me the lethal trifecta in your demo.**
The manifest investigator reads untrusted manifests (A) and the TMS (B). If a builder adds `email.send_email` and a
policy allows it, the agent editor shows A+B+C ungated, and publish warns or refuses, depending on the tenant setting.
Even if it were published, egress rules stop mail to any domain that is not a booked customer. The approver never even
sees such a call.

**Q: Why not just a network firewall for egress?**
It sees a TLS connection to the mail provider, not the recipient. The PEP sees the action and its input, so it can
allow `logistics@bergmann.example` and refuse `attacker@evil.example`. Network controls (NAT, security groups,
Network Firewall domain lists in Phase 2) stay as defence in depth.

**Q: How would you evaluate agent quality?**
Golden sets per agent version (e.g. labelled manifests), scored on structured output fields; run on publish as a gate;
shadow runs of a new version against production inputs without side effects (tool gateway in dry-run mode). It's in
the Phase 2 roadmap, not in the POC.

### AWS

**Q: Why Fargate and not Lambda?**
Workers are long-lived pollers with leases and DB pools; agent steps can exceed Lambda-friendly durations; connection
churn to Aurora would hurt. Lambda fits edge glue (e.g. SES inbound processing).

**Q: Why eu-central-1 when AWS Context and Assurance aren't there?**
Customers are German forwarders and Zauber states EU hosting [Claim]. Neither service is on the critical path; both
are behind ports. If a customer accepts Ireland, an eu-west-1 cell can use AWS Context per tenant.

**Q: How would you use Bedrock AgentCore?**
Component by component: Runtime for sandboxed code/browser agents; Gateway to expose tenant tools over MCP with our PEP
in front; Identity / IAM Credential Broker for delegated OAuth. I didn't confirm per-component status for
eu-central-1, so it's not on the MVP path.

**Q: Bedrock Gateway does budgets. Why build your own?**
Its budget principals are AWS identities and groups, not our tenants, and it's gated preview. It becomes a provider
behind our gateway.

### Scale and operations

**Q: What breaks first at 10× load?**
Probably Postgres polling and write volume from node runs and usage events. Mitigations in order: SQS work queue,
batching usage writes, partitioning run tables by time, read replicas for the UI, then cells. I'd measure before
choosing: work items/s per task and ACU per 1,000 runs are the first capacity numbers to collect.

**Q: How do you handle a noisy tenant?**
Admission limits (429 + Retry-After), fair claim (one item per tenant per round), per-tenant connector rate limits,
per-tenant model budget. Tested: one tenant at its limit doesn't block another.

**Q: Your SLOs?**
99.9 % API availability per cell, webhook ack p99 < 500 ms, run start p95 < 5 s, zero lost accepted runs, zero
duplicate side effects. These are design targets; not load-tested yet.

### Product and Zauber

**Q: How does this help a company like Zauber?**
Zauber sells pre-configured vertical agents with a forward-deployed team [Claim]. A platform like this turns each
deployment into templates + per-tenant configuration with governance built in, so the team scales across customers,
and customers' automation leads can safely extend agents without breaking controls.

**Q: Zauber uses MongoDB [Claim, job post]. Would you migrate?**
Not for its own sake. The parts that need Postgres semantics are RLS isolation, the outbox and the ledger. With
MongoDB you'd enforce tenancy in a data-access layer plus field-level checks, use transactions for outbox + state,
and unique indexes for the ledger. I'd prototype the durable engine on both and decide by isolation guarantees and
operational familiarity.

### Why each major component exists

| Component | Exists because | Without it | Not chosen instead |
|---|---|---|---|
| Control plane (tenants, memberships, definitions, versions, limits) | product semantics need one source of truth | configuration spread across AWS services | AgentCore or Step Functions as registries (B3, B6) |
| Durable workflow engine | processes run for days, with approvals, timers and checkpoints before side effects | lost or duplicated runs | Step Functions, Temporal, n8n (ADR-0004, 0029, 0023) |
| Agent harness | a bounded reasoning loop that only sees our ports | agents calling APIs directly | managed runtime as the owner (ADR-0008) |
| Model gateway | budgets, routing, fallback and attribution per tenant | runaway cost, no per-tenant numbers | Bedrock Gateway alone (AWS principals, not tenants) |
| Tool gateway (PEP) | the one path to side effects | the model decides | checks inside each connector |
| Cedar PDP | deterministic, tenant-authored, testable rules | hard-coded rules or model judgement | Greenlight (preview, enforces elsewhere) |
| Approvals bound to an action hash | human authority over exactly what will run | approval of one thing reused for another | free-form approval steps |
| Side-effect ledger | exactly-once business effects across crashes | duplicate corrections or refunds | trusting every external API to be idempotent |
| Connector registry + tenant connections | schemas, risk flags and credentials per tenant | secrets in definitions | per-tenant code |
| `ContextService` | tenant-scoped retrieval behind a port | each agent reaching into stores | AWS Context as the only store |
| Admission + fair claim | noisy neighbours | one tenant starves all | FIFO queue |
| Audit + usage | accountability and billing | "the agent did it" | logs only |
| Builder (React Flow) | business users author workflows | only engineers can automate | n8n editor code (licence) |

### Service responsibility boundaries

**Q: Why does your application own some capabilities and AWS others?**
If a capability must know *which tenant, which agent version, which approval and which run*, it's ours: tenancy,
definitions, run state, business-action policy, approvals, budgets, audit. Generic infrastructure is AWS: compute,
storage, keys, secrets, identity federation, models. The full answers to the eight boundary questions are in
[B6](adr/B6-boundary-questions-answered.md); [diagram 12](diagrams/12-ownership-boundaries.svg) shows it.

**Q: Why shouldn't AgentCore be the source of truth for agents?**
Agent definitions are product data: versioned, workspace-scoped, permissioned, referenced by workflows, exported and
deleted with the tenant. AgentCore hosts and connects agents; it gets what it needs from our published versions.

**Q: Why shouldn't AWS Context hold all memory and application data?**
Run state, entities, documents, conversations and agent memory have different consistency, retention and deletion
rules. AWS Context builds a derived graph; the sources stay authoritative. It also isn't in eu-central-1 today.

**Q: What protects you from lock-in?**
Ports: `ModelProvider`, the tool gateway's connector interface, `SecretStore`, `ObjectStore`, `ContextService`, Cedar
policy text, `ExecutionPlan` as the engine's compile target, and `runAgent(request, ports)`. Data stays in PostgreSQL and
S3; definitions export as JSON.

### Cost

**Q: Where does the money go, and how do you keep it down?**
Variable cost is mostly model tokens; fixed cost per cell is mostly Aurora and networking (D5 §8). Levers: small model
by default, deterministic checks before the agent so it only runs on exceptions, budgets checked *before* each call,
ARM64 Fargate, Serverless v2 minimums per stage, later prompt caching, batch inference and Spot for workers
([ADR-0035](adr/0035-cost-optimization-budgets-first-small-models-by-default-ce.md)).

**Q: Can a tenant run up a huge bill?**
No: the model gateway refuses calls over the monthly budget (BUDGET_EXCEEDED), and admission and iteration limits cap
volume. Usage is attributed per tenant, workspace, agent, workflow and run.

### Alternative designs

| Alternative | When it would win | Why not now |
|---|---|---|
| All-in managed: AgentCore Runtime + Step Functions + Verified Permissions | a team with no appetite for owning an engine; workloads that fit state machines | tenant-authored graphs would need a state machine each or an interpreter anyway; two sources of truth; preview components |
| Temporal as the engine | very high run volume, complex long-running logic | a second stateful system on day one ([ADR-0029](adr/0029-aws-step-functions-vs-temporal-neither-on-the-tenant-path-fo.md)) |
| Silo for every tenant | few, large, regulated customers | onboarding and fixed cost per tenant; kept as a tier |
| Event-sourced core (Kafka/MSK) | many consumers of platform events | operational weight; the outbox gives the same guarantees at this scale |
| Microservices from the start | many teams | one team; module boundaries first ([ADR-0001](adr/0001-modular-monolith-in-node-js-typescript-with-separate-api-and.md)) |
| Lambda for everything | spiky, short steps | long-lived workers with leases and DB pools |

## 5. Defending against common pushback

| Challenge | Response |
|---|---|
| "You built your own workflow engine? That's risky." | Yes, and scoped: a pure, unit-tested scheduler + Postgres state + an idempotency ledger, with crash and concurrency tests. The interface allows swapping. The alternative would put tenant-authored graphs in Step Functions or a Temporal cluster with worse fairness and two sources of truth. |
| "RLS is slow." | It adds a predicate on indexed `tenant_id` columns; measure with real plans. The security benefit (bugs can't leak) is worth it; silo exists for extreme tenants. |
| "Why not just use n8n?" | Licence for offering it as a service, and no documented per-step durability. We took product lessons (IDs-only queue, port-based graphs), not code. |
| "LLM costs will kill margins." | Small-model routing by default, budgets enforced before calls, per-run attribution; at the reference prices a manifest run on the small tier costs fractions of a cent (to be validated with real token counts). |
| "Approvals slow operations down." | Policies keep routine actions automatic; approvals only for risky or high-value actions; approvals are a queue with evidence, not an email thread. |

## 6. Known weaknesses (say them before they're found)

- Not deployed to a real AWS account in this exercise; no load tests.
- Connectors are sandboxes; real CargoWise/M365 integration and their idempotency behaviour are open.
- Lexical retrieval; no evaluation pipeline yet.
- SPA uses the ID token without refresh; a backend-for-frontend with cookies is planned.
- One task role can read all tenant secrets under the prefix (code checks tenant path; IAM requires the tag); ABAC via
  STS session tags is the next step.
- Schedule triggers are validated and stored but not fired yet (Phase 2: EventBridge Scheduler); tenant suspension is
  enforced everywhere but set by an operator in the database, not from an admin console.
- Per-statement timeouts and a least-privilege DB login role are Phase 2.
- Multi-connection Postgres behaviour of the claim/migration locks is reasoned and PGlite-tested, not tested against a
  real multi-connection Postgres in CI yet.
- The Rule of Two profile assesses what a definition *could* do, with policies evaluated on empty input. It errs
  towards warning and does not track which legs a run actually touched (taint tracking is later). Egress rules cover
  where data is sent, not what a message body says.

## 7. How the architecture evolves over 2–3 years

The abstractions stay; what sits behind them changes (D5 §6.2).

| When | Customers | What changes | What stays |
|---|---|---|---|
| Months 0–6 (Phase 1) | pilot forwarders, one cell in Frankfurt | real connectors (TMS, e-mail, M365), SLO measurement, first production tenants | everything in this repository |
| Months 6–15 (Phase 2) | tens to low hundreds of tenants; first enterprise security reviews | SSO federation + SCIM, SQS wake-ups and EventBridge events, schedule triggers, audit export, vector retrieval, evaluation suites as a publish gate, cost showback; exit gated on a k6 load test | engine, gateways, policy model |
| Months 15–24 (Phase 3) | hundreds to thousands of tenants; regulated customers | cells + tenant router, silo accounts by automation, AgentCore Runtime for sandboxed agents, IAM agent identity for workloads (when GA), AWS Context per tenant where Region allows, routing on evaluation data | tenant model, definitions, ports |
| Months 24–36 (Phase 4) | international customers, partners | further Regions, connector and agent marketplace, A2A behind the tool gateway, reusable skills, advisory automated reasoning on policies | the rule that a model is never the final authority |

Signals that would change the plan: Greenlight GA with enforcement we can call from our PEP; AWS Context in
eu-central-1 with a documented multi-tenant model; Postgres write limits reached before cells are ready.

## 8. Questions to ask

1. How do customers' automation leads (vs your deployments team) change agents today, and what goes wrong?
2. How do you integrate with CargoWise in practice (eAdaptor, API, UI automation), and how do you handle idempotency?
3. How do you evaluate agent quality before and after a change?
4. Where do human hand-backs happen most, and what would let you remove them safely?
5. What are customers' security reviews asking for most (SOC 2, ISO 27001, data residency, model providers)?
6. What's the biggest operational pain today: model cost, latency, connector reliability, or onboarding time?

## 9. Whiteboard cheat sheet

```
Carrier ─(HMAC)→ /hooks/:token → [run + work_item, 1 tx] → Worker (lease, fair claim)
   → extract (AI) → TMS read → rules ─valid→ verified
                                 └invalid→ Agent ──tool call──> Tool gateway
                                                     tenant? granted? schema? Cedar? approval(hash)? ledger(key)? secret → TMS
                                 → exception → approval (role, SoD, limit, expiry) → correct → child run: notify
```

## 10. Glossary

PDP/PEP (policy decision/enforcement point) · RLS (row-level security) · SoD (separation of duties) · ABAC (attribute-
based access control) · outbox (state change and message in one transaction) · ledger (record of executed side effects
keyed by idempotency key) · cell (independent copy of the stack serving a subset of tenants) · ISO 6346 (container
numbering with a check digit) · HBL/MBL (house/master bill of lading).
