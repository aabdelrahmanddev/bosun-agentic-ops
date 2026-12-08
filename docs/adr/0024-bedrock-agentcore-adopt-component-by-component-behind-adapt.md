# ADR-0024: Bedrock AgentCore: adopt component by component behind adapters

- **Status:** Accepted (2026-12-07)
- **Horizon:** Re-evaluate per component each quarter.

## Context
AgentCore offers Runtime, Gateway, Identity, Memory, Observability, Policy and more; per-component status and
eu-central-1 availability were not stated on the pages read.

## Decision
No AgentCore dependency in the MVP. Candidate adoptions: Runtime for sandboxed code-executing agents; Gateway to expose
tenant tools via MCP (with our PEP in front); Identity/Credential Broker for 3LO OAuth. Each needs status + Region
confirmation and a tenant-isolation design (e.g. session-per-tenant, per-tenant Gateway targets).

## Alternatives considered
Build on AgentCore end to end now (preview components, harder tenant attribution).

## Consequences
+ Optionality without lock-in.
− We build capabilities AgentCore may provide later.

## Requirements
- use managed infrastructure where it adds value
- keep ownership of definitions, state, policy and attribution

## Risks
- adapter work per component
- per-component status and Region availability unclear

## Reconsider when
- a component is GA in eu-central-1 with pricing and a tenant model compatible with pooled SaaS
