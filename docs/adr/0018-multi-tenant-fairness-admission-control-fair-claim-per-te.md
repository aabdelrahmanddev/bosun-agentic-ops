# ADR-0018: Multi-tenant fairness: admission control, fair claim, per-tenant limits

- **Status:** Accepted (2026-12-07)
- **Horizon:** Long-term: SQS fair queues, shuffle-sharded cells, plan-weighted shares.

## Context
One tenant's burst (a carrier re-sending 10,000 manifests) must not delay others.

## Decision
Admission: per-tenant runs-per-minute and concurrent-run caps (429 + `Retry-After`). Scheduling: workers claim at most
one item per tenant per claim round. Downstream: per-tenant token bucket for connector calls. Models: per-tenant budget,
per-model breakers.

## Alternatives considered
Global FIFO (noisy neighbour); per-tenant queues (operationally heavy at many tenants).

## Consequences
+ Tested noisy-neighbour isolation.
− Fairness is per claim round, not weighted by plan (Phase 2: weighted fair share).

## Requirements
- one tenant cannot starve others
- limits by plan

## Risks
- limits mis-sized per plan
- fairness not guaranteed for database-heavy single tenants

## Reconsider when
- weighted fairness by plan
- SQS fair queues and cells
