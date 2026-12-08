# ADR-0008: Platform-owned agent harness behind ports, not a managed agent runtime

- **Status:** Accepted (2026-12-07)
- **Horizon:** Long-term: allow a Strands/LangGraph implementation behind the same port, and host code-heavy agents in AgentCore Runtime.

## Context
Agents must use only granted tools, route every side effect through our policy gateway, attribute cost per tenant,
persist inspectable traces, and run inside durable workflow steps.

## Decision
`runAgent` is a bounded loop in core with ports for model, tools, context and approvals. It enforces the tool
allow-list, treats retrieved and trigger data as untrusted data, validates the final output against a JSON schema, and
stops at iteration/budget limits. Hosted in the API (interactive tests) or the worker (workflow nodes).

## Alternatives considered
Bedrock Agents / AgentCore harness (less control over the gateway path and tenant attribution today); LangGraph or
Strands as the core loop (viable inside the port, adds a dependency we don't need for bounded loops).

## Consequences
+ Governance is structural: there is no code path from a model to a side effect except the gateway.
+ Deterministic tests with the demo model.
− We maintain the loop; framework features (memory, planners) must be added deliberately.

## Requirements
- budgets, tool allow-lists and untrusted-data handling under our control
- several model providers
- no coupling of tenant agent definitions to one framework

## Risks
- frameworks add features faster (planning, memory, multimodal)
- maintenance of our own loop

## Reconsider when
- a framework or AgentCore offers hooks that keep our PEP and budgets authoritative and a tenant model we can map
- the feature gap costs more than an adapter
