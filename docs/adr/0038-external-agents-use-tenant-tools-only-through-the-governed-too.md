# ADR-0038: External agents use tenant tools only through the governed tool gateway (MCP server endpoint)

- **Status:** Proposed (2026-12-08), design only; moved from Phase 4 to Phase 2
- **Horizon:** MVP: not built. Phase 2: a per-tenant MCP server endpoint that exposes selected tenant tools to registered external agents, with the full tool-gateway pipeline. Later: A2A, and AgentCore Gateway as transport where useful (ADR-0024).

## Context
Coder's central point is "govern the environment, not the tool": enterprises will use many agents, most of which we will
not host (coding assistants, vendor copilots, a customer's own agents). Today such an agent reaches a customer system by
holding its own API key. Our policies, approvals, egress rules, ledger and audit then never see the call. MCP has become
the common way agents call tools, and the 2026-07-28 revision makes it stateless (no initialize handshake;
`server/discover`; protocol version and routing headers per request). That fits our stateless API tasks.

## Requirements
- an external agent can call only the tools a tenant administrator exposed to it
- every call passes the same pipeline as our own agents: tenant match, grant, schema, Cedar, egress, approval, ledger, credentials, audit, usage
- the external agent never receives connector credentials
- the calling identity is attributable to a registered agent and, where known, the human behind it

## Options considered
- tell customers to give external agents their own SaaS keys (status quo): ungoverned
- route external agents through AgentCore Gateway alone: it can authorise per tool, but it knows nothing of our tenants, approvals, ledger or business policy (B1, ADR-0024)
- **expose tenant tools as an MCP server whose handler is the existing tool gateway (chosen)**

## Decision
Add an `external` agent kind to the registry: no instructions or model, only a name, an owner, a tool allow-list and an
OAuth client registration. Its calls arrive at `/mcp/<tenant endpoint>` with an access token issued to that client
(OAuth 2.1 client credentials, or token exchange per RFC 8693 when acting for a user). The MCP `tools/list` handler
returns the allow-listed tools with their JSON Schemas. `tools/call` maps to `ToolGateway.invoke` with principal
`{type: 'Agent', id: <external agent id>, attrs: {external: true, onBehalfOfUserId}}`. A call that needs approval returns
an MCP result telling the client the action is pending, with the approval id. Nothing executes until a person decides.
The Rule of Two profile (ADR-0037) treats every external agent as holding [A] and [B]. Its [C] tools are therefore
gated by default unless an administrator overrides.

## Consequences
+ one control point for hosted and external agents: the same policies, egress rules, approvals and audit
+ customers can adopt any agent without handing it standing credentials
− we take on protocol compatibility work as MCP evolves (version headers per request make this manageable)
− approval round-trips are slower for agents that expect synchronous tools

## Risks
- client registration sprawl; mitigation: external agents appear in the review report like hosted ones, with unused grants flagged
- MCP clients that ignore pending results and retry; mitigation: idempotency keys from `_meta` or derived from the request, ledger dedupe

## Reconsider when
- AgentCore Gateway (or a successor) can call out to an external policy decision point per request with our context; then it can be the transport in front of our PEP
- A2A becomes the dominant inter-agent protocol among customers
