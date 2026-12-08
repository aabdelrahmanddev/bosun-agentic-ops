# Architecture decision records

Format: status, horizon (MVP decision vs long-term direction), context, requirements, options considered / alternatives, decision, consequences (+ advantages, − disadvantages), risks, reconsider when (future reconsideration criteria). Boundary ADRs (B-series) define who owns what across the platform, AWS services and external frameworks.

| ADR | Title | Status |
|---|---|---|
| [0001](0001-modular-monolith-in-node-js-typescript-with-separate-api-and.md) | Modular monolith in Node.js/TypeScript with separate API and worker process roles | Accepted |
| [0002](0002-pool-isolation-with-postgresql-row-level-security-by-default.md) | Pool isolation with PostgreSQL row-level security by default; silo tier for regulated tenants | Accepted |
| [0003](0003-tenant-context-token-selects-the-tenant-principal-is-reloa.md) | Tenant context: token selects the tenant, principal is reloaded from the database on every request | Accepted |
| [0004](0004-own-durable-workflow-engine-on-postgresql-instead-of-step-fu.md) | Own durable workflow engine on PostgreSQL instead of Step Functions, Temporal or n8n | Accepted |
| [0005](0005-transactional-outbox-in-postgresql-for-the-work-queue-sqs-l.md) | Transactional outbox in PostgreSQL for the work queue; SQS later | Accepted |
| [0006](0006-workflows-are-versioned-json-graphs-compiled-into-pinned-exe.md) | Workflows are versioned JSON graphs compiled into pinned execution plans | Accepted |
| [0007](0007-expression-language-with-whitelisted-functions-no-user-code.md) | Expression language with whitelisted functions; no user code execution in the MVP | Accepted |
| [0008](0008-platform-owned-agent-harness-behind-ports-not-a-managed-age.md) | Platform-owned agent harness behind ports, not a managed agent runtime | Accepted |
| [0009](0009-platform-model-gateway-owns-routing-budgets-fallback-and-a.md) | Platform model gateway owns routing, budgets, fallback and attribution | Accepted |
| [0010](0010-cedar-policy-decision-point-with-the-tool-gateway-as-policy.md) | Cedar policy decision point with the tool gateway as policy enforcement point; fail closed | Accepted |
| [0011](0011-greenlight-is-advisory-never-on-the-enforcement-path-for-n.md) | Greenlight is advisory, never on the enforcement path (for now) | Accepted |
| [0012](0012-approvals-are-bound-to-the-exact-action-and-executed-by-the.md) | Approvals are bound to the exact action and executed by the platform | Accepted |
| [0013](0013-idempotency-keys-and-a-side-effect-ledger-for-exactly-once-b.md) | Idempotency keys and a side-effect ledger for exactly-once business effects | Accepted |
| [0014](0014-tenant-credentials-in-secrets-manager-under-tenant-paths-ne.md) | Tenant credentials in Secrets Manager under tenant paths; never in definitions, prompts or logs | Accepted |
| [0015](0015-authentication-via-oidc-cognito-or-customer-idp-dev-login.md) | Authentication via OIDC (Cognito or customer IdP); dev login only locally | Accepted |
| [0016](0016-knowledge-retrieval-behind-a-port-postgres-full-text-now-v.md) | Knowledge retrieval behind a port: Postgres full-text now, vectors or AWS Context later | Accepted |
| [0017](0017-prompt-injection-containment-by-construction-not-by-detecti.md) | Prompt-injection containment by construction, not by detection | Accepted |
| [0018](0018-multi-tenant-fairness-admission-control-fair-claim-per-te.md) | Multi-tenant fairness: admission control, fair claim, per-tenant limits | Accepted |
| [0019](0019-observability-run-traces-in-the-database-append-only-audit.md) | Observability: run traces in the database, append-only audit, CloudWatch for infrastructure | Accepted |
| [0020](0020-react-react-flow-web-app-permissions-are-ui-hints-the-ap.md) | React + React Flow web app; permissions are UI hints, the API enforces | Accepted |
| [0021](0021-aws-runtime-ecs-fargate-aurora-serverless-v2-cloudfront.md) | AWS runtime: ECS Fargate + Aurora Serverless v2 + CloudFront, defined in CDK | Accepted |
| [0022](0022-primary-region-eu-central-1-frankfurt.md) | Primary Region eu-central-1 (Frankfurt) | Accepted |
| [0023](0023-do-not-fork-embed-or-copy-n8n-build-our-own-engine-and-edi.md) | Do not fork, embed or copy n8n; build our own engine and editor | Accepted |
| [0024](0024-bedrock-agentcore-adopt-component-by-component-behind-adapt.md) | Bedrock AgentCore: adopt component by component behind adapters | Accepted |
| [0025](0025-inbound-webhooks-unguessable-endpoint-token-hmac-signatur.md) | Inbound webhooks: unguessable endpoint token + HMAC signature with timestamp | Accepted |
| [0026](0026-composition-agents-as-workflow-nodes-workflows-as-agent-to.md) | Composition: agents as workflow nodes, workflows as agent tools, sub-agents, with recursion limits | Accepted |
| [0027](0027-iam-for-agents-platform-principals-for-tenant-agents-aws-ide.md) | IAM for agents: platform principals for tenant agents, AWS identities for workloads | Accepted |
| [0028](0028-control-plane-and-application-plane-separated-by-module-and.md) | Control plane vs application (data) plane, separated by module and process role | Accepted |
| [0029](0029-aws-step-functions-vs-temporal-neither-on-the-tenant-path-fo.md) | AWS Step Functions vs Temporal: neither on the tenant execution path for the MVP | Accepted |
| [0030](0030-aws-context-integration-behind-contextservice-per-tenant-gr.md) | AWS Context integration: behind ContextService, per-tenant graph, not in the MVP | Accepted |
| [0031](0031-database-selection-aurora-postgresql-as-the-single-system-o.md) | Database selection: Aurora PostgreSQL as the single system of record | Accepted |
| [0032](0032-event-driven-architecture-outbox-first-eventbridge-and-sqs.md) | Event-driven architecture: outbox first; EventBridge and SQS when they add value | Accepted |
| [0033](0033-integration-and-connector-architecture-registry-separate-fr.md) | Integration and connector architecture: registry separate from execution, one gateway | Accepted |
| [0034](0034-visual-workflow-builder-react-flow-canvas-catalog-driven-fo.md) | Visual workflow builder: React Flow canvas, catalog-driven forms, server-side validation | Accepted |
| [0035](0035-cost-optimization-budgets-first-small-models-by-default-ce.md) | Cost optimization: budgets first, small models by default, cells sized for density | Accepted |
| [0036](0036-egress-containment-tenant-rules-for-run-time-destinations-in.md) | Egress containment: tenant rules for run-time destinations, enforced in the tool gateway | Accepted |
| [0037](0037-rule-of-two-capability-profile-checked-when-an-agent-is-publi.md) | Rule of Two capability profile, checked when an agent is published | Accepted |
| [0038](0038-external-agents-use-tenant-tools-only-through-the-governed-too.md) | External agents use tenant tools only through the governed tool gateway (MCP server endpoint) | Proposed (Phase 2) |
| [0039](0039-spend-scopes-workspace-budgets-and-per-run-caps-enforced-in-th.md) | Spend scopes: workspace budgets and per-run caps, enforced in the model gateway | Accepted |
| [0040](0040-governance-review-loop-from-the-ledger-audit-trail-and-usage.md) | Governance review loop from the ledger, audit trail and usage meter | Accepted |

## Boundary ADRs

| ADR | Boundary |
|---|---|
| [B1](B1-platform-vs-aws-managed-services-who-decides-business-actio.md) | Platform vs AWS managed services: who decides business-action permission |
| [B2](B2-platform-vs-external-agent-frameworks.md) | Platform vs external agent frameworks |
| [B3](B3-sources-of-truth.md) | Sources of truth |
| [B4](B4-model-authority-boundary.md) | Model authority boundary |
| [B5](B5-customer-systems-boundary.md) | Customer systems boundary |
| [B6](B6-boundary-questions-answered.md) | The eight boundary questions from the brief, answered one by one |

## Coverage of the topics the brief requires

| Required topic | ADRs |
|---|---|
| Multi-tenant architecture: pool, bridge or silo | [0002](0002-pool-isolation-with-postgresql-row-level-security-by-default.md), [0018](0018-multi-tenant-fairness-admission-control-fair-claim-per-te.md) |
| Control plane versus data plane | [0028](0028-control-plane-and-application-plane-separated-by-module-and.md), [0001](0001-modular-monolith-in-node-js-typescript-with-separate-api-and.md) |
| Agent runtime strategy | [0008](0008-platform-owned-agent-harness-behind-ports-not-a-managed-age.md), [0024](0024-bedrock-agentcore-adopt-component-by-component-behind-adapt.md) |
| Agent harness versus agent framework | [0008](0008-platform-owned-agent-harness-behind-ports-not-a-managed-age.md), [B2](B2-platform-vs-external-agent-frameworks.md) |
| Workflow engine selection | [0004](0004-own-durable-workflow-engine-on-postgresql-instead-of-step-fu.md), [0023](0023-do-not-fork-embed-or-copy-n8n-build-our-own-engine-and-edi.md) |
| AWS Step Functions versus Temporal | [0029](0029-aws-step-functions-vs-temporal-neither-on-the-tenant-path-fo.md) |
| AgentCore adoption | [0024](0024-bedrock-agentcore-adopt-component-by-component-behind-adapt.md) |
| AWS Context integration | [0030](0030-aws-context-integration-behind-contextservice-per-tenant-gr.md), [0016](0016-knowledge-retrieval-behind-a-port-postgres-full-text-now-v.md) |
| AWS Greenlight integration | [0011](0011-greenlight-is-advisory-never-on-the-enforcement-path-for-n.md) |
| IAM for agents | [0027](0027-iam-for-agents-platform-principals-for-tenant-agents-aws-ide.md), [0010](0010-cedar-policy-decision-point-with-the-tool-gateway-as-policy.md), [0037](0037-rule-of-two-capability-profile-checked-when-an-agent-is-publi.md) |
| Model gateway | [0009](0009-platform-model-gateway-owns-routing-budgets-fallback-and-a.md), [0039](0039-spend-scopes-workspace-budgets-and-per-run-caps-enforced-in-th.md) |
| Database selection | [0031](0031-database-selection-aurora-postgresql-as-the-single-system-o.md) |
| Event-driven architecture | [0032](0032-event-driven-architecture-outbox-first-eventbridge-and-sqs.md), [0005](0005-transactional-outbox-in-postgresql-for-the-work-queue-sqs-l.md) |
| Integration and connector architecture | [0033](0033-integration-and-connector-architecture-registry-separate-fr.md), [0025](0025-inbound-webhooks-unguessable-endpoint-token-hmac-signatur.md), [0036](0036-egress-containment-tenant-rules-for-run-time-destinations-in.md), [0038](0038-external-agents-use-tenant-tools-only-through-the-governed-too.md) |
| Workflow definition format | [0006](0006-workflows-are-versioned-json-graphs-compiled-into-pinned-exe.md), [0007](0007-expression-language-with-whitelisted-functions-no-user-code.md) |
| Visual workflow builder design | [0034](0034-visual-workflow-builder-react-flow-canvas-catalog-driven-fo.md), [0020](0020-react-react-flow-web-app-permissions-are-ui-hints-the-ap.md) |
| Tenant isolation | [0002](0002-pool-isolation-with-postgresql-row-level-security-by-default.md), [0003](0003-tenant-context-token-selects-the-tenant-principal-is-reloa.md), [0018](0018-multi-tenant-fairness-admission-control-fair-claim-per-te.md) |
| Secrets and credential management | [0014](0014-tenant-credentials-in-secrets-manager-under-tenant-paths-ne.md) |
| Observability | [0019](0019-observability-run-traces-in-the-database-append-only-audit.md), [0040](0040-governance-review-loop-from-the-ledger-audit-trail-and-usage.md) |
| Cost optimization | [0035](0035-cost-optimization-budgets-first-small-models-by-default-ce.md), [0009](0009-platform-model-gateway-owns-routing-budgets-fallback-and-a.md), [0039](0039-spend-scopes-workspace-budgets-and-per-run-caps-enforced-in-th.md) |

ADR-0036 to ADR-0040 come from comparing the design with Coder's "AI operating layer" and related work
([research/ai-operating-layer.md](../research/ai-operating-layer.md)).

The brief's boundary questions are answered in [B6](B6-boundary-questions-answered.md); B1–B5 hold the detailed ownership rules.
MVP versus long-term: every ADR states both in its **Horizon** line.
