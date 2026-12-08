# ADR-0005: Transactional outbox in PostgreSQL for the work queue; SQS later

- **Status:** Accepted (2026-12-07)
- **Horizon:** Long-term: an outbox relay publishes to SQS (fair queues keyed by tenant) and EventBridge; message shapes unchanged.

## Context
Writing run state to a database and a message to a queue in two systems risks lost or phantom runs.

## Decision
`work_items` rows are inserted in the same transaction as run state. Workers poll and claim with a compare-and-set
lease (`lease_owner`, `lease_until`), choosing at most one item per tenant per round (`DISTINCT ON (tenant_id)`) for
fairness. The claim locks the affected `workflow_runs` rows (`FOR UPDATE … SKIP LOCKED`) and re-checks sibling leases,
so a run is never advanced by two workers at once; a heartbeat renews the lease during long steps. Messages carry
identifiers only.

## Alternatives considered
SQS with a separate outbox relay (more moving parts for the MVP's throughput); Redis/Bull (another stateful system, the
n8n design).

## Consequences
+ No dual-write problem; simple to reason about and test.
− Polling latency (500 ms–1 s) and DB load; acceptable at MVP volumes.

## Requirements
- no lost runs and no dual writes
- fair claim across tenants

## Risks
- polling load on the database
- table bloat and vacuum pressure under churn
- claim query cost grows with the backlog

## Reconsider when
- oldest-due-item age above 60 s sustained
- backlog sizes where the claim query dominates database time (move wake-ups to SQS fair queues)
