# ADR-B6 (boundary): The boundary questions, answered

- **Status:** Accepted (2026-12-08)
- **Horizon:** holds for MVP and long-term; specific services may move behind adapters, the ownership rules do not.

The brief asks eight explicit questions about service responsibility boundaries.

**1. Why is a capability owned by our application or by an AWS managed service?** We own anything that carries *our
tenants' semantics*: tenancy, memberships, definitions and versions, run state, business-action policy, approvals,
budgets and attribution, audit of business actions. AWS owns infrastructure whose semantics are generic and whose
operation is hard to do well: compute, storage, encryption, secrets, identity federation, models, network. The test:
if the capability must know *which tenant, which agent version, which approval and which run*, it is ours (03 §13.1).

**2. Why should the workflow engine not own agent configuration?** Agents are used interactively, inside workflows
and by other agents; their definitions have their own lifecycle (draft, test, publish, deprecate) and permissions. If
the engine owned them, every agent change would be a workflow change and interactive agents would depend on the
engine. The engine stores only a *pin* (agent id + version) in the workflow's plan (ADR-0006, ADR-0026).

**3. Why should the agent runtime not own durable business workflow state?** Agent runtimes are optimised for
reasoning sessions; their state is conversational and their failure model is "retry the session". Business processes
need checkpoints before side effects, idempotency, timers lasting days, approvals and an auditable history independent
of any model. The agent returns a result to a node; the engine owns what happens next (ADR-0004, ADR-0008).

**4. Why should Greenlight not replace the entire authorization architecture?** It is in preview; it enforces only at
AgentCore Gateway or Strands Box, so it cannot see our tool gateway, workflow connector calls or approvals; its pricing
and policy language are not stated. Authentication, RBAC/ABAC, tenant isolation, approvals and the ledger are
different mechanisms that it does not provide. It is useful as an advisory analyser of our rules (ADR-0011).

**5. Why should AgentCore not automatically become the source of truth for agent definitions?** Tenant agent
definitions are product data: versioned, workspace-scoped, permissioned, referenced by workflows, exported and deleted
with the tenant. AgentCore hosts and connects agents; making it the registry would bind our product model, tenancy and
lifecycle to one service's API and Regions. AgentCore receives what it needs from our published versions (ADR-0024, B3).

**6. Why should AWS Context not automatically become the source of truth for every kind of memory and application
data?** Workflow state, application entities, documents, conversation history and agent memory have different
consistency, retention and deletion requirements (03 §17). AWS Context builds a *derived* business-context graph from
sources; the sources stay authoritative. It is also not in eu-central-1 and its multi-tenant model is not documented
(ADR-0030).

**7. What are the consequences of coupling the platform to a specific AWS service?** Region availability becomes our
feature availability (AWS Context, Assurance today); preview changes become our incidents; pricing changes become our
margin; the service's principal model (IAM users, AWS accounts) leaks into our tenant model (Bedrock Gateway budgets);
exit requires data migration. Coupling is acceptable for commodity infrastructure with stable APIs (S3, Aurora
PostgreSQL, KMS) and avoided for product semantics.

**8. Which abstractions protect us from lock-in?** Ports with adapters (in `packages/core` and `packages/api/src/services`): `ModelProvider` (Bedrock, others), `ToolGateway`
connectors (custom, MCP, AgentCore Gateway targets), `SecretStore` (Secrets Manager, local, broker), `ObjectStore`
(S3), `ContextService` (FTS, vectors, AWS Context), the policy engine (Cedar text portable to Verified Permissions or
AgentCore Policy), the workflow engine interface (`startRun`/`processRun`, `ExecutionPlan` as compile target), and the
agent harness interface (`runAgent(request, ports)`). Data stays in PostgreSQL and S3 with documented schemas;
definitions export as JSON.
