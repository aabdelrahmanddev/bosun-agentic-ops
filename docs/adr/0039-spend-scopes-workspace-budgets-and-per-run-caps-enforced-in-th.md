# ADR-0039: Spend scopes: workspace budgets and per-run caps, enforced in the model gateway

- **Status:** Accepted (2026-12-08)
- **Horizon:** MVP: tenant monthly budget (plan, ADR-0035) plus tenant-set workspace monthly budget and per-run cap, all checked before each model call. Long-term: per-user and per-agent monthly budgets, soft thresholds with notifications, and caps that include sub-runs.

## Context
Coder's fifth requirement, "control the spend", asks for budgets per person, team and task with hard stops. AI gateways
such as LiteLLM and TrueFoundry enforce budgets per key, team and user. Our tenant budget stops a tenant overspending
its plan. It does not stop one department using the whole tenant budget, or one looping run spending far more than any
run should.

## Requirements
- a team (workspace) can be capped below the tenant budget
- a single run can be capped, so one bad input cannot burn a month's budget
- caps are hard stops before the provider call, with a clear error (`BUDGET_EXCEEDED`, the scope in the message)
- tenant administrators set them; plan limits stay provider-controlled

## Options considered
- alerts only: no hard stop
- separate budget service: another component on the hot path
- **scoped budgets as an optional dependency of the model gateway, computed from the existing usage meter (chosen)**

## Decision
`ModelGateway` takes an optional `scopedBudgets(request)` that returns the remaining budget for each scope that applies
to the request's attribution. The workspace scope is the workspace's monthly budget minus this month's model spend in
that workspace. The run scope is the tenant's per-run cap minus the run's accumulated model cost. Any scope at or below
zero refuses the call before a provider is contacted, after the tenant budget check. Workspace budgets live on
`workspaces` (`workspace:manage`). The run cap lives in `governance_settings` (`policy:manage`). `tenant_limits` stays
read-only for tenant sessions.

## Consequences
+ teams and runs get hard stops with no new infrastructure: the numbers come from `usage_events` and `workflow_runs.cost_usd`
+ the error names the scope, so the run view shows which budget stopped it
− up to two extra queries per model call when a scope is set (not measured yet; cache per run if it shows in latency)
− the run cap applies to the workflow run that made the call; sub-workflow runs are capped separately and interactive agent runs have no run cap yet

## Risks
- a cap too tight for normal runs halts business processes; mitigation: the review shows budget burn per workspace; Phase 2 soft thresholds

## Reconsider when
- customers need per-user budgets (attribution already records `user_id`)
- model spend per run becomes predictable enough for per-workflow defaults
