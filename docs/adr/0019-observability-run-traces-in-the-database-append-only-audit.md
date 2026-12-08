# ADR-0019: Observability: run traces in the database, append-only audit, CloudWatch for infrastructure

- **Status:** Accepted (2026-12-07)
- **Horizon:** Long-term: OpenTelemetry export (ADOT) to CloudWatch/X-Ray or Datadog; audit export to S3 + Athena.

## Context
Operators and auditors need to reconstruct any run; engineers need metrics and logs.

## Decision
Node runs, agent steps (model calls, tool calls, decisions), approvals and ledger entries are stored per run and shown
in the UI. Audit and usage are append-only. Infrastructure: structured JSON logs with correlation ids (redacted),
CloudWatch alarms (5xx, p99, unhealthy targets, Aurora CPU/ACU, worker CPU) and a dashboard in the stack.

## Alternatives considered
Traces only in an APM tool (not tenant-visible, retention limits).

## Consequences
+ Tenant-visible explainability; one query language for investigations.
− Run payloads grow the database: retention and archiving to S3 needed (Phase 2).

## Requirements
- tenant-visible run history and traces
- immutable audit
- infrastructure metrics and alarms

## Risks
- trace volume grows the database
- no distributed tracing across services yet

## Reconsider when
- trace volume or retention requires moving traces to S3 or an OpenTelemetry backend
