# Research notes: Langdock, n8n, Bedrock AgentCore, and engineering literature (2026-12-07)

Tags: **[D]** documented in official docs · **[M]** marketing page claim · **[K]** prior knowledge of public material, not re-fetched on 2026-12-07 (verify before quoting) · **NS** not stated.

## Langdock (langdock.com, docs.langdock.com)

**Organisation.** Workspace is the top-level container; system roles Member / Editor / Admin plus up to 5 custom roles; per-user extra permissions; groups with group-scoped roles; SAML 2.0 SSO (Entra ID, Google, Okta) and SCIM (Entra ID, Okta); IP allowlists, session management; user-management API [D].

**Agent abstraction** [D, /using-langdock/agents/configuration]: icon, name, description, instructions (≤50k chars), input type (prompt or form), conversation starters, knowledge (files, library folders, synced folders), integrations/actions, skills, **sub-agents**, **workflows as tools** ("Always allow" or "Needs approval"), file templates, web access, model + reasoning selectors, temperature, **behaviour on limit hit (fallback model or block)**, schedules, Langfuse tracing. Natural-language **Agent Builder** chat configures an agent from a description. **Draft → publish** model: edits are drafts until published; version history; **Agent Evals** test a draft before publish. Sharing: private by default; users/groups/workspace; "allowed usage" (direct / only as sub-agent); admin-managed sharing with review.

**Knowledge** [D]: library folders and knowledge bases; folder sync from SharePoint, Google Drive, OneDrive, Confluence (daily sync, ≤5,000 files/folder); **permissions checked per user against the source in real time**; Purview sensitivity labels; sync breaks if the connecting user is removed.

**Integrations** [D]: OAuth (delegated, per user by default), API key, service account; connections personal by default, API-key/service-account connections shareable; admins control access per integration and per action; custom integrations via an Integrations API and builder agents that write JavaScript actions; **MCP client** (tools auto-discovered, confirmation flows) and a **Langdock Agent MCP Server**; **A2A** supported. Marketing: "more than 50 workplace tools", "over 700 actions" [M].

**Workflows** [D]: nodes Agent, Action, Web Search, File Search, HTTP Request, Condition, Loop, Code (JS/Python), Guardrails, Delay (1 s–24 h), Notification, Image Generation, Output; triggers Integration, Scheduled, Manual, Form, Webhook (202 async, header/query secret); visual builder + conversational builder; **User input node pauses for approve/reject/form**; "human in the loop" flag on Action nodes; run history with per-node inputs/outputs/cost; draft/published versions via API; **costs in AI credits with per-workflow monthly cap, per-run cap and max runs per hour**, workspace spend cap; admins can restrict node types (Code, HTTP, web search).

**Models** [D/M]: OpenAI, Anthropic, Google, Mistral, Meta, DeepSeek; model per chat/agent/workflow node; Auto mode routes by complexity; BYOK incl. AWS Bedrock and OpenAI-compatible endpoints; fallback models. Hosted on Azure EU [M].

**Governance** [D]: audit logs API (90-day retention; actor, action, entity, IP, before/after); governance view to approve/flag/disable agents; usage analytics and exports; per-user/group/agent/workspace cost limits; billing API. ISO 27001 / SOC 2 Type II claims [M]. Deployment: multi-tenant SaaS (Azure EU), single-tenant managed, BYO cloud, on-prem Helm (seat thresholds differ across pages) [M].

**API** [D]: Agents API (chat completions in Vercel AI SDK message format, CRUD, publish), provider-compatible Completion API (OpenAI, Anthropic, Google, Mistral), Model Gateway for OpenAI/Anthropic SDKs, plus Workflow, Integrations, Knowledge, Usage, Audit, Governance APIs.

**Lessons for our platform:** (1) draft/publish with versions is table stakes; (2) workflows-as-agent-tools with an approval flag, and agents-as-workflow-nodes; (3) per-user delegated OAuth vs shared service connections must be explicit; (4) spend caps at several scopes, with fallback-or-block behaviour; (5) admin control over which node types and actions builders may use; (6) source-permission-aware retrieval.

## n8n (docs.n8n.io)

**Execution architecture** [D, /hosting/scaling/queue-mode]: main process receives triggers/webhooks and creates executions; **Redis queue (Bull) carries only the execution ID**; workers load the workflow from the DB, run it, write results to the DB; optional webhook processors; worker `--concurrency` default 10; multi-main HA (enterprise) with a leader for timers/pollers/pruning; binary data in DB or S3.
**Not documented** on the pages read: mid-workflow resume after a worker crash; retry semantics after crash. [K] In practice a crashed execution is marked crashed/failed and must be retried; n8n is not a durable-execution engine with per-step checkpoints in the Temporal sense.

**Workflow model** [K, public workflow exports]: JSON with `nodes[]` (`id`, `name`, `type`, `typeVersion`, `position`, `parameters`, `credentials`) and `connections` **keyed by source node name** → `{ main: [[{ node, type, index }]] }` per output index; items (arrays of `{json, binary}`) flow between nodes; expressions `{{ $json.x }}`, `$('Node').item.json`. Export includes credential names/IDs [D].

**Flow logic** [D]: IF/Switch, Merge, Loop Over Items, Wait (fixed duration or until webhook; resumes "where the workflow left off"), sub-workflows via Execute Workflow + "When Executed by Another Workflow" trigger with typed inputs and caller allow-list; error workflows (Error Trigger), Stop And Error node; per-node retry/continue-on-fail [K].

**Executions** [D]: manual vs production executions; publish a version to production; debug by loading past execution data into the editor; execution data redaction. Data pinning and partial execution [K].

**AI** [D/K]: AI Agent node with tools, memory, vector stores, MCP client and MCP server trigger; evaluations.

**Credentials** [D]: encrypted in DB; external secret stores (AWS Secrets Manager, Vault, Azure KV, GCP, 1Password, Infisical), resolved only in credential fields; project-scoped vaults.

**Versioning / environments** [D]: Git-based environments (push/pull), new Environments feature in preview; credentials can't differ per instance without external secrets.

**Custom nodes** [D]: declarative (JSON `routing`, REST only, no triggers) vs programmatic (`execute()`), mixable in one package.

**Licence** [K]: the Sustainable Use License (fair-code) permits internal business use; **offering n8n to third parties as a hosted service or embedding it in a commercial product needs a separate commercial/Embed licence**. The docs URL returned "Page Not Found" on 2026-12-07; confirm against n8n's LICENSE.md before relying on it. Consequence: we take n8n's *product ideas*, not its code.

**Lessons:** (1) keep the queue payload to IDs and keep state in the DB; (2) connections-by-output-port graph model works well for the editor; (3) item-list semantics are powerful but confusing for business users, so we use one JSON object per node output with explicit map/loop nodes; (4) n8n's lack of per-step durable checkpoints is the main gap for long-running, approval-heavy enterprise processes; (5) error workflows and node-level retry are expected.

## Amazon Bedrock AgentCore (docs, 2026-12-07)

- 22 Regions incl. GovCloud (US-West); "feature availability varies by Region" [D, FAQ].
- **Runtime**: each session in its own Firecracker microVM, memory sanitised and VM terminated at session end; sessions up to 8 h (Instances up to 14 days); idle timeout 15 min default; up to 8 vCPU / 32 GB; MCP, A2A, WebSocket streaming; framework-agnostic (LangGraph, Strands, CrewAI, ADK, OpenAI Agents SDK). V2 sessions are pinned to the creating user; V1 relies on the client backend for session-to-user mapping. Pricing per vCPU-hour and GB-hour, billed per second, active CPU only.
- **Gateway**: APIs/Lambdas → MCP tools; connects MCP servers; IAM/OAuth 2.1/API-key auth; per-user limits; $0.005 per 1,000 invocations. **Policy is enforced at Gateway.**
- **Policy**: Cedar (or "Dogwood") policies, deny-by-default, natural-language authoring, **temporal policies over session history** (step ordering, cumulative budgets), decisions logged to CloudWatch; $0.000025 per authorization request.
- **Identity**: agent identity, inbound/outbound auth, token vault (2LO/3LO), works with Cognito, Okta, Entra ID, Auth0.
- **Memory**: short-term and long-term with namespaces (per user/project).
- **Observability**: OpenTelemetry, CloudWatch-based; tenant attribute can be passed on invoke.
- **Evaluations**: built-in and custom evaluators.
- **Registry (AWS Agent Registry)**: catalogue of MCP servers, agents, skills with approval workflow and MCP endpoint; entitlement-based discovery in preview.
- **Harness**: managed agent loop via a single API call (Bedrock, OpenAI, Gemini, OpenAI-compatible providers).
- **Connections**: public preview; shared credentials only, no per-user OAuth, no VPC endpoints.
- Per-component GA/preview labels are **not stated** on the pages read (except the previews above). AgentCore itself reached GA in October 2025 [K].
- **IAM Credential Broker** (public preview, Nov 29 2026, no charge in preview, all commercial Regions): obtains, refreshes and vaults OAuth tokens and API keys (client credentials, auth code/3LO, token exchange/OBO) for agents on non-AgentCore compute; secrets in Secrets Manager; cached tokens ≤1 h; docs say keep using AgentCore Identity for AgentCore agents.

Sources: https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/what-is-bedrock-agentcore.html , https://aws.amazon.com/bedrock/agentcore/pricing/ , https://aws.amazon.com/bedrock/agentcore/faqs/ , https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/policy.md , .../registry.md , .../agents-tools-runtime.md , .../runtime-sessions.md , https://aws.amazon.com/about-aws/whats-new/2026/11/aws-iam-credential-broker-preview/ , https://docs.aws.amazon.com/IAM/latest/UserGuide/credential-broker.html

## Engineering literature used [K — titles from prior knowledge; re-verify URLs before external citation]

- Anthropic, *Building effective agents* (Dec 2024): workflows vs agents; prefer the simplest pattern; augmented LLM; evaluator-optimizer; orchestrator-workers.
- Anthropic, *Model Context Protocol* (Nov 2024) and *Writing effective tools for agents* (2025); *Effective context engineering for AI agents* (2025); *How we built our multi-agent research system* (Jun 2025) — token cost of multi-agent (~15× chat), durable checkpoints, rainbow deployments for long-running agents.
- OpenAI, *A practical guide to building agents* (2025) and Agents SDK: guardrails run in parallel, tracing, handoffs; human intervention for high-risk actions.
- Google, Agent Development Kit (Apr 2025), Vertex AI Agent Engine, **Agent2Agent (A2A)** protocol (Apr 2025, later Linux Foundation).
- Microsoft, AutoGen → Microsoft Agent Framework (Oct 2025) merging AutoGen and Semantic Kernel; Copilot Studio (low-code agents with Power Platform governance).
- Uber Engineering: **Cadence** (the durable workflow engine whose authors later built Temporal); *GenAI Gateway* (central LLM gateway with PII redaction, cost attribution); *Genie* on-call copilot; LangGraph-based developer agents presented at LangChain Interrupt 2025.
- Netflix, *Maestro* workflow orchestrator (open-sourced 2024) and earlier *Conductor*: workflow-as-data at scale, versioned definitions, foreach/subworkflow primitives.
- Airbnb, *Automation Platform v2* (2024): LLM steps inside a deterministic workflow platform, guardrails, CoT tool routing.
- LinkedIn, GenAI application tech stack and Hiring Assistant posts (2024–2025): central prompt/model infra, agent platform built on messaging + durable state.
- Stripe, *Designing robust and predictable APIs with idempotency* (2017): idempotency keys, atomic phases, recovery points.
- AWS Builders' Library: *Timeouts, retries and backoff with jitter*; *Making retries safe with idempotent APIs*; *Fairness in multi-tenant systems*; *Workload isolation using shuffle-sharding*.
- AWS SaaS Lens / SaaS Factory: silo, pool, bridge; tenant context in JWT; RLS for pooled Postgres; tenant-scoped IAM via session tags (ABAC); cell-based architecture whitepaper (2023).
- Amazon SQS fair queues (2025) for noisy-neighbour mitigation in multi-tenant standard queues via message group IDs [K].

## Session 2 web checks (2026-12-08)

Web search result summaries (pages not read in full; vendor pages are vendor claims). Used for **[S]** labels in
[01](../01-business-and-product-research.md).

| Topic | What the results confirm | URLs |
|---|---|---|
| Uber GenAI Gateway | Uber Engineering post *Navigating the LLM Landscape: Uber's Innovation with GenAI Gateway* (Jul 11, 2024): Go service, OpenAI-compatible API over external vendors and in-house models, PII redactor, auth/caching/observability; InfoQ coverage Sep 2024 | https://www.uber.com/blog/genai-gateway/ · https://www.infoq.com/news/2024/09/uber-genai-gateway-llm-openai |
| Airbnb Automation Platform v2 | LLM application layer (context, prompt assembly, inference, tool execution) inside a workflow platform; chain-of-thought tool loop; guardrails (secondary summaries of the Airbnb post) | https://medium.com/airbnb-engineering/automation-platform-v2-improving-conversational-ai-at-airbnb-d86c9386e0cb · https://www.zenml.io/llmops-database/evolving-a-conversational-ai-platform-for-production-llm-applications |
| LinkedIn agent platform | Hiring Assistant: supervisor + sub-agents, plan-and-execute, message-driven agent lifecycle platform; skill registry, prompt management, inference abstraction; MCP and A2A (LinkedIn post + secondary summaries of talks) | https://news.linkedin.com/2025/linkedin-s-ai-stack--expanding-to-build-tomorrow-s-agents · https://infoq.com/presentations/LinkedIn-agent-hiring-assistant · https://qconlondon.com/presentation/apr2025/lessons-learned-building-linkedins-first-agent-hiring-assistant |
| Netflix Maestro | open-sourced Jul 23, 2024 under Apache-2.0; horizontally scalable orchestrator for data/ML workflows; uses the Conductor library for the workflow state machine | https://github.com/Netflix/maestro · https://thenewstack.io/netflix-open-sources-maestro-a-next-gen-data-workflow-engine/ |
| Google Agent Engine | Sessions (conversation history) vs Memory Bank (long-term memories per user id); ADK integration; memory-poisoning warning | https://docs.cloud.google.com/agent-builder/agent-engine/memory-bank/overview · https://cloud.google.com/blog/products/ai-machine-learning/vertex-ai-memory-bank-in-public-preview |
| Microsoft Agent Framework | successor combining AutoGen and Semantic Kernel (Oct 1, 2025); workflow checkpoints at the end of each superstep; in-memory, file and Cosmos DB storage | https://learn.microsoft.com/agent-framework/overview/agent-framework-overview · https://learn.microsoft.com/agent-framework/workflows/checkpoints · https://devblogs.microsoft.com/foundry/introducing-microsoft-agent-framework-the-open-source-engine-for-agentic-ai-apps/ |
| OpenAI AgentKit | Agent Builder (visual canvas), Connector Registry (admin governance of data sources), Guardrails (open source); page carries an update dated Jun 3, 2026 that Agent Builder and Evals are being wound down (localized page: unavailable from Nov 30, 2026); single source, not cross-checked | https://openai.com/index/introducing-agentkit/ · https://venturebeat.com/orchestration/openai-unveils-agentkit-that-lets-developers-drag-and-drop-to-build-ai |
| LangGraph | checkpointers persist thread state; interrupts require a checkpointer and thread id; durable execution requires deterministic, idempotent nodes with side effects in tasks; durability modes | https://docs.langchain.com/oss/python/langgraph/durable-execution · https://docs.langchain.com/oss/python/langgraph/interrupts · https://docs.langchain.com/oss/python/langgraph/checkpointers |
| CrewAI Flows | structured/unstructured flow state; `@persist` for pause, resume and recovery; flows orchestrate crews | https://docs.crewai.com/en/guides/flows/mastering-flow-state · https://docs.crewai.com/v1.15.33/en/concepts/flows |
| Dify | multi-workspace design; plugin daemon isolating plugins; tenant id on data; code sandbox behind an egress proxy (release notes); engine implementation differs across versions (secondary sources) | https://dify.ai/blog/dify-plugin-system-design-and-implementation · https://github.com/langgenius/dify/releases |
| Sierra | Agent OS with supervisor agents; Agent SDK with composable skills, can bypass the LLM for determinism (vendor pages) | https://sierra.ai/blog/enterprise-grade-agents · https://sierra.ai/product/agent-sdk |
| Decagon | Agent Operating Procedures: natural-language procedures backed by code, entry conditions, tools, nodes; Git-based versioning (vendor pages) | https://decagon.ai/blog/from-sops-to-agent-operating-procedures · https://decagon.ai/blog/why-we-built-aop |
