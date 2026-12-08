# ADR-0029: AWS Step Functions vs Temporal: neither on the tenant execution path for the MVP

- **Status:** Accepted (2026-12-08)
- **Horizon:** MVP: own engine (ADR-0004). Phase 2: Step Functions for platform pipelines (provisioning, export, deletion). Long-term: Temporal re-evaluated as an engine implementation per cell.

## Context
The brief asks for an explicit comparison. Both are mature durable-execution systems with different models: Step Functions executes state machines defined in Amazon States Language, fully managed; Temporal executes workflow code with deterministic replay on a cluster (self-hosted or Temporal Cloud).

## Requirements
- tenant-authored visual workflows
- per-tenant fairness, quotas and policy-bound approvals
- one source of truth for run state shown in the product

## Options considered
- Step Functions Standard: one state machine per published tenant workflow version
- Step Functions as an interpreter state machine running our plan
- Temporal: one interpreter workflow executing our plan
- own engine (chosen)

## Decision
Neither is on the tenant path in the MVP. Step Functions is used for *platform* processes we author ourselves (tenant provisioning, export, deletion) from Phase 2. Temporal is the preferred replacement engine if our engine stops meeting its SLOs, implemented as an interpreter of the same `ExecutionPlan`.

## Consequences
+ no second stateful system now
+ compile target and seam preserved (`ExecutionPlan`)
+ Step Functions used where its strengths fit (AWS-native pipelines we own)
− we forgo managed visual history and replay for tenant runs

## Risks
- engine maintenance cost underestimated

## Reconsider when
- run volume or complexity outgrows Postgres after SQS and partitioning
- Temporal Cloud EU hosting and DPA are acceptable to customers
