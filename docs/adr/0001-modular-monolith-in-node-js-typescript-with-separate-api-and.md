# ADR-0001: Modular monolith in Node.js/TypeScript with separate API and worker process roles

- **Status:** Accepted (2026-12-07)
- **Horizon:** MVP: as described. Long-term: extract the agent plane or connector execution into separate services when their scaling or isolation needs diverge (e.g. sandboxed code execution).

## Context
The brief requires Node.js and TypeScript. The team is small, the domain model (tenants, definitions, runs,
approvals, ledger) is highly relational and shared by every plane, and the outbox/ledger patterns need single-database
transactions.

## Decision
One codebase in npm workspaces: `@platform/core` (pure domain: tenancy, policy, workflow model/compiler/scheduler,
agent harness, gateways; no I/O), `@platform/api` (persistence, HTTP, engine, connectors), `@platform/web`,
`@platform/infra`. One container image runs as `ROLE=api`, `ROLE=worker` or `ROLE=all` (local). API and worker are
separate ECS services that scale independently.

## Alternatives considered
Micro-services per plane from day one (network hops on every tool call, distributed transactions for outbox/ledger,
more to operate); serverless functions per node type (cold starts, connection churn to Postgres, harder local dev).

## Consequences
+ Fast iteration, transactional integrity, simple local setup (embedded PGlite).
+ Core logic is testable without infrastructure (`packages/core/test`).
− One deployable: a bad deploy affects both roles (mitigated by ECS circuit breaker and rollback).
− Must keep module boundaries disciplined (ports in core, adapters in api).

## Requirements
- one team ships all planes; API and workers scale independently
- transactions across planes (outbox, ledger, audit in one commit)
- fast local development without a service mesh

## Risks
- module boundaries erode over time (mitigated by package boundaries: `core` has no I/O)
- one release train for every plane
- a defect in one module can crash a process role shared with other modules

## Reconsider when
- more than ~3 teams own separate planes
- a plane needs a different runtime (GPU, code sandbox, different language)
- a plane's scaling or release cadence dominates the others
