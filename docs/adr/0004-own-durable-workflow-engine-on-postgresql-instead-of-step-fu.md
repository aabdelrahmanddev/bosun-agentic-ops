# ADR-0004: Own durable workflow engine on PostgreSQL instead of Step Functions, Temporal or n8n

- **Status:** Accepted (2026-12-07)
- **Horizon:** MVP: as described. Long-term: SQS for work items, optional Temporal-backed engine for very long or high-volume tenants.

## Context
Tenant-authored workflows must survive crashes and deploys, wait days for humans, retry with backoff, call
sub-workflows, and never duplicate side effects. The UI must render live run state. Per-tenant fairness and quotas are
required.

## Decision
Runs, node states, attempts and timers live in Postgres. A work item (run id only) is enqueued in the same transaction
as the state change. Workers claim with leases and fairness across tenants, checkpoint `running` before side effects,
and pass deterministic idempotency keys (`runId:nodeId`) to the tool gateway's ledger. Timers and retries are future
work items. The engine is behind `startRun/processRun/cancel` so it can be replaced per cell.

## Alternatives considered
**Step Functions**: excellent durability, but each tenant workflow becomes an AWS state machine (account quotas, IAM,
per-transition pricing, no tenant fairness, UI must reconcile two sources of truth). **Temporal**: strong semantics
(deterministic replay) but a second stateful cluster and workflow-as-code that business users cannot author directly.
**n8n**: licence prevents offering it to third parties as a service; no per-step durable checkpoints documented.

## Consequences
+ Single source of truth, transactional outbox, tenant fairness in SQL, simple operations.
− We own correctness of a scheduler (mitigated by a pure, unit-tested scheduler in core and failure tests).
− Postgres becomes the throughput ceiling (move queue to SQS in Phase 2; cells in Phase 3).

## Requirements
- durable runs that survive crashes and deploys and wait for days
- exactly-once business effects
- per-tenant fairness and quotas
- run state the product UI can render

## Risks
- concurrency bugs in our own scheduler (mitigated by pure scheduler, crash and concurrency tests)
- Postgres becomes the throughput ceiling
- feature creep turns the engine into a general-purpose orchestrator

## Reconsider when
- claim latency SLO breached at target volume after SQS wake-ups and partitioning
- customers need code-defined workflows with deterministic replay
- Temporal Cloud or Step Functions offers EU hosting and a tenant model that preserves fairness and our run history
