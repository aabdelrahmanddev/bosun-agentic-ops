# The "AI operating layer": Coder's paper, similar work, and what it changed here

Researched 2026-12-08. The trigger was Coder's page [*The AI operating layer*](https://coder.com/ai-operating-layer).
This note summarises it and related work from other companies and researchers, compares all of it with this platform,
and lists what changed in the design, the ADRs and the POC. Where a source makes a claim that we could not check
(benchmarks, customer numbers), we leave it out.

## 1. What Coder argues

Coder sells self-hosted development environments. The page says enterprises adopting coding agents do not need another
agent. They need a layer *under* all agents that governs them, whichever agent a team picks: in Coder's words, govern
"the environment, not the tool". The page names five requirements for that layer:

| # | Requirement (Coder's wording, shortened) | What it means in practice |
|---|---|---|
| 1 | **Contain the data** | Agents run where egress is denied by default. Outbound domains, methods and networks are allow-listed. |
| 2 | **Scope the access** | Each agent task gets only the credentials and permissions that task needs, not the developer's standing access. |
| 3 | **Govern the models** | One approved model catalogue. Requests route through a gateway that applies policy, so teams do not each hold provider keys. |
| 4 | **Audit everything** | Every prompt, tool call and outbound request is attributable to a person *and* a task. |
| 5 | **Control the spend** | Budgets per person, team and task, with hard stops instead of after-the-fact reports. |

It describes adoption as a loop, **Discover → Onboard → Govern → Review**: find out what agents are already in use, bring
them onto the governed environment, apply the controls, then review usage and tighten. Coder's own products for this are
**Agent Firewall**, previously named Agent Boundaries: process-level egress control with domain, HTTP-verb and subnet
allow-lists ([launch post](https://coder.com/blog/launch-dec-2025-agent-boundaries),
[docs](https://coder.com/docs/ai-coder/agent-firewall)). The other is an **AI Gateway**, previously named AI Bridge,
for model access and attribution.

## 2. Similar work and how it relates

| Source | Core idea | Relevance here |
|---|---|---|
| Simon Willison, [*The lethal trifecta*](https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/) (Jun 2025) | Data theft is possible when one agent combines private data, untrusted content and the ability to communicate externally. Remove one leg. | Names the risk our egress rules close: the "communicate externally" leg. |
| Meta, [*Agents Rule of Two*](https://ai.meta.com/blog/practical-ai-agent-security/) (Oct 2025) | An agent session should have at most two of: [A] untrustworthy input, [B] sensitive data or systems, [C] state change or external communication. With all three, a human approves. | Became a publish-time check on every agent version (ADR-0037). |
| Willison on [new prompt-injection papers](https://simonwillison.net/2025/Nov/2/new-prompt-injection-papers/) (Nov 2025) | Reports research where adaptive attacks get past published guardrails; detection alone does not hold. | Confirms ADR-0017: contain by construction, do not rely on detection. |
| Martin Fowler's site, [*Agentic AI and security*](https://martinfowler.com/articles/agentic-ai-security.html) | Practical controls: least privilege, sandboxing, human review of consequential steps, splitting tasks so no single agent holds the trifecta. | Same direction as our split between deterministic workflow steps and agent steps. |
| MCP gateways: [Docker MCP Gateway](https://www.docker.com/products/mcp-enterprise-gateway/), [Runlayer](https://techcrunch.com/2025/11/17/mcp-ai-agent-security-startup-runlayer-launches-with-8-unicorns-11m-from-khoslas-keith-rabois-and-felicis), [MintMCP](https://www.mintmcp.com/mcp-gateway) (since renamed Mintive), [Snowflake's enterprise MCP gateway write-up](https://www.snowflake.com/en/blog/engineering/enterprise-mcp-gateway-ai-agent-governance/) | One governed entry point for agents' tool calls: identity, per-tool policy, audit, credential injection. | Our tool gateway is already this enforcement point for our own agents; ADR-0038 opens it to external agents over MCP. |
| [MCP specification 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/changelog.md) ([announcement](https://blog.modelcontextprotocol.io/posts/2026-07-28/)) | The protocol becomes stateless: no initialize handshake, `server/discover`, protocol version per request, routing headers (`Mcp-Method`, `Mcp-Name`). | Stateless requests fit our stateless API tasks behind a load balancer; per-request headers let the gateway route and rate-limit by tool without parsing bodies. |
| Just-in-time agent authorization: [IETF AAuth draft](https://datatracker.ietf.org/doc/html/draft-rosenberg-oauth-aauth-02), [Arcade](https://dev.to/arcade/how-to-manage-multi-user-ai-agent-authentication-and-authorization-in-2026-oauth-21-oidc-and-2943), [Composio](https://composio.dev/blog/just-in-time-access-ai-agents) | Agents get short-lived, task-scoped credentials (OAuth token exchange, RFC 8693) instead of standing keys. | Our credentials are fetched per call but are per-connection API keys. Per-task tokens stay on the roadmap (Phase 3 credential broker). |
| AI gateways: [LiteLLM](https://www.litellm.ai/), [TrueFoundry on budgets and quotas](https://www.truefoundry.com/blog/ai-gateway-budgets-quotas) | Model allow-lists and budgets per key, team and user, enforced in the gateway. | We had tenant budgets and a tenant model allow-list. Workspace (team) and per-run budgets are new (ADR-0039). |
| Agent sandboxes: [E2B internet access](https://e2b.dev/docs/network/internet-access), [Daytona network limits](https://www.daytona.io/docs/en/network-limits) | Sandboxed code-running agents with outbound allow and deny lists. E2B allows outbound traffic by default and lets you restrict it. | Matters once we host code-executing agents (Phase 3, ADR-0024). Today our agents run no code and reach the outside only through the tool gateway. |

## 3. Comparison with this platform

Coder governs *developers' coding agents* on machines it provisions. This platform governs *business agents and
workflows* that a tenant builds and that run on our infrastructure. The threats are the same: injected instructions,
excessive agency, data leaving, runaway cost. The enforcement point differs. Coder controls the process and network of a
workspace. We control the one gateway every tool call passes through (ADR-0010, ADR-0033). Our agents cannot open a
socket. Tool calls through the gateway are their only reach into other systems.

| Requirement | Before this change | Gap | Change |
|---|---|---|---|
| Contain the data | HTTP connector limited to the hosts in its connection config. Untrusted input fenced in prompts (ADR-0017). | **E-mail recipients, chat channels and HTTP hosts chosen at run time were unrestricted.** An injected manifest could route a customer message, or agent output with private data, to any address. | Tenant **egress rules** checked in the tool gateway after the policy decision and before approval, credentials and execution. Enforce or monitor per tenant. **Built** (ADR-0036). |
| Scope the access | Tool allow-list per agent version; Cedar default deny for agent writes; approvals bound to the exact action; credentials fetched per call. | Every grant was checked on its own. Nothing checked the *combination* (the trifecta), and nothing reported grants that were never used. | **Rule of Two capability profile** computed at publish (warn or enforce); unused and blocked grants in the review. **Built** (ADR-0037, ADR-0040). Per-task tokens: roadmap. |
| Govern the models | Platform model gateway with a per-tenant allow-list, tiers, fallback and circuit breaker; Bedrock in-Region. | No routing by data classification (for example, a regulated workspace limited to one model family). | Documented as a Phase 2 item on the existing allow-list mechanism. **Not built.** |
| Audit everything | Append-only audit; tool ledger; usage attributed to tenant, workspace, user, agent, workflow and run; on-behalf-of user on agent principals. | Data was complete but nobody was prompted to look at it. | **Review report**: per agent, what was granted, used, refused and spent; unlisted egress attempts; budget burn. **Built** (ADR-0040). |
| Control the spend | Tenant monthly budget checked before every model call; per-agent iteration, token and time limits. | No team (workspace) budget; no hard cap on one run. | **Workspace monthly budget** and **per-run cap** in the model gateway, refused before the provider call. **Built** (ADR-0039). |
| Environment, not the tool | Only our own harness runs agents. External agents were a Phase 4 item. | Customers already use agents we do not host (coding assistants, vendor copilots). Today those agents call customer systems around our controls. | **External agents through the governed tool gateway over MCP**, moved to Phase 2. **Design only** (ADR-0038). |
| Discover → Onboard → Govern → Review | Policies and approvals (govern). | No discover or review step. | Egress **monitor mode** is the discover step; the **review report** is the review step. |

### What we deliberately do not copy

- **Process or network sandboxes as the main control.** Coder needs them because its agents run arbitrary code on a
  developer machine. Ours run no code. Application-level egress checks can see the recipient, channel or host of each
  call, which a network firewall cannot. Network controls stay as defence in depth: NAT, security groups and, in
  Phase 2, AWS Network Firewall domain lists. They become the main control only if we host code-executing agents
  (Phase 3, through AgentCore Runtime).
- **Detection-first guardrails.** The research above shows adaptive attacks get through them. We keep containment by
  construction (ADR-0017) and use detection only as a signal.
- **A separate gateway product per concern.** Model governance, tool governance, egress and spend live in the same two
  platform gateways (model and tool) we already own, so one audit trail and one attribution model cover them.

## 4. What changed in this repository

| Area | Change |
|---|---|
| Schema | `db/migrations/0003_governance.sql`: `governance_settings` and `egress_rules` (forced RLS); `workspaces.monthly_model_budget_usd`. Existing tenants start in egress *monitor* mode; new tenants start in *enforce* mode. |
| Core | `tools/egress.ts`: destination extraction and matching. Tool gateway gains an egress step that fails closed and runs before any approval is requested. `agent/capabilities.ts`: Rule of Two assessment. Model gateway gains `scopedBudgets`. New error code `EGRESS_DENIED`. |
| API | `services/controls.ts`; routes `/api/governance`, `/api/governance/settings`, `/api/governance/egress`, `/api/governance/review`, `/api/agents/:id/capabilities`, `/api/workspaces/:id/budget`. Agent publish runs the Rule of Two check. |
| Connectors | `send_email`, `post_message` and `http.request` declare their run-time destination fields. |
| Seed | Hanse runs egress in *enforce* mode: its four customer domains and `#ocean-import-ops`. Northwind runs in *monitor* mode with `example.com`. |
| Web | New **Governance** page: settings, egress rules, review, workspace budgets. The agent editor shows the capability profile. |
| Tests | `core/test/governance.test.ts` (8) and `api/test/governance-controls.test.ts` (9); RLS isolation list extended. |
| Docs | ADR-0036 to ADR-0040; [system design §23](../03-system-design.md#23-governance-controls-the-ai-operating-layer); diagram 10 (the tool gateway pipeline now has ten steps); roadmap; interview Q&A. |

## 5. Open questions we could not settle from public sources

- Coder's page gives no implementation details for attributing each request to a task in its AI Gateway beyond the
  product description. We have not compared mechanisms.
- The MCP gateway vendors publish features, not benchmarks. We make no latency claim for an MCP front end on our
  gateway until we measure one (ADR-0038).
- Meta's Rule of Two is a heuristic its authors present as such. Our check reports a definition's *potential*
  capabilities, using policy evaluated with empty input, so conditional rules (for example "refunds above EUR 100 need
  approval") count as ungated. That errs towards warning.
