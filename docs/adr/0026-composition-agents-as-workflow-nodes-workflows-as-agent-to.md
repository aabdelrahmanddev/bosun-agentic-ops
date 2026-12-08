# ADR-0026: Composition: agents as workflow nodes, workflows as agent tools, sub-agents, with recursion limits

- **Status:** Accepted (2026-12-07)
- **Horizon:** MVP and long-term.

## Context
Builders want deterministic workflows that call agents, and agents that can trigger approved deterministic procedures.

## Decision
`ai.agent` node runs a pinned agent version; workflows marked *callable by agents* appear as tools (inputs validated by
schema); sub-agents are allowed. Runs carry `depth` and `call_chain`; a call that exceeds `MAX_RUN_DEPTH` or revisits a
workflow in the chain fails with `RECURSION_LIMIT`.

## Alternatives considered
Only one direction of composition (less expressive); unlimited recursion (cost and loop risk).

## Consequences
+ Deterministic procedures reusable by agents with policy still applied inside.
− Cost of nested runs: attributed to the root run's correlation id.

## Requirements
- agents in workflows, workflows as agent tools, sub-agents
- no runaway recursion or cost

## Risks
- call graphs are hard to debug
- cost amplification through delegation

## Reconsider when
- multi-agent collaboration needs exceed depth limits (Phase 3 design)
