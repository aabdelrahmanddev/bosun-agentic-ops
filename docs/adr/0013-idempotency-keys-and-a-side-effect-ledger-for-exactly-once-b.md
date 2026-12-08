# ADR-0013: Idempotency keys and a side-effect ledger for exactly-once business effects

- **Status:** Accepted (2026-12-07)
- **Horizon:** Long-term: reconciliation jobs for connectors without idempotency support.

## Context
Workers crash, leases expire, providers time out: at-least-once execution is unavoidable.

## Decision
Every side-effecting call carries a deterministic idempotency key (`runId:nodeId`, `agent:<run>:<iter>:<idx>`,
`approval:<id>`). `tool_invocations` is unique on (tenant, key) and stores the input hash and result; a replay returns
the stored result, a key reused with different input is a conflict. Connectors pass the key to systems that support it
(Stripe-style).

## Alternatives considered
Best-effort deduplication by time window; relying on downstream idempotency only.

## Consequences
+ Exactly-once *effects* with at-least-once execution (tested with a simulated crash).
− A side effect that succeeded downstream but whose response was lost is only safe if the downstream system honours the
  key; connector authors must declare this.

## Requirements
- exactly-once business effects across crashes and retries

## Risks
- external systems without idempotency support leave a window between call and ledger write
- ledger growth

## Reconsider when
- connectors support native idempotency keys (pass ours through)
- ledger size requires partitioning and retention
