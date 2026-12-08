# ADR-0007: Expression language with whitelisted functions; no user code execution in the MVP

- **Status:** Accepted (2026-12-07)
- **Horizon:** Long-term: sandboxed Code node via Firecracker-isolated execution (e.g. AgentCore Code Interpreter or Lambda in a dedicated account), with egress control.

## Context
Builders need to map data between nodes (`{{nodes.extract.shipmentRef}}`). Arbitrary JavaScript in a multi-tenant
process is a sandbox-escape risk.

## Decision
A small parser evaluates path lookups and a whitelisted function set (sum, pluck, coalesce, …) against the run scope;
no `eval`, no prototype access. A Code node is out of scope until it can run in an isolated sandbox.

## Alternatives considered
`vm2`/`isolated-vm` in-process (history of escapes; operational complexity); Lambda per expression (latency, cost).

## Consequences
+ Safe by construction, deterministic, validated at publish.
− Less expressive; complex transforms need a connector or a future sandboxed Code node.

## Requirements
- business users compute values without writing code
- no arbitrary code execution in a shared runtime

## Risks
- users reach the limits of the expression language
- pressure to add a general code node
- parser defects

## Reconsider when
- repeated customer demand for custom code: add a sandboxed code node in an isolated runtime (Lambda or microVM) with egress limits and per-tenant quotas
