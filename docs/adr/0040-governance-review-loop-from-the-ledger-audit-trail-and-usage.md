# ADR-0040: Governance review loop from the ledger, audit trail and usage meter

- **Status:** Accepted (2026-12-08)
- **Horizon:** MVP: on-demand review report (30-day window) in the API and the web Governance page. Long-term: scheduled review with sign-off recorded per period, export for compliance evidence, recommendations applied with one click.

## Context
Coder describes adoption as a loop: discover → onboard → govern → review. We had the "govern" step: policies, approvals,
budgets. The data for "review" existed too: the tool ledger, the append-only audit trail and the usage meter. But no
place turned it into decisions. Least privilege decays when grants are never revisited.

## Requirements
- per agent: granted versus actually used tools, refused calls, cost, runs, Rule of Two profile
- egress attempts outside the rules, by destination
- workspace spend against budget
- concrete recommendations, each pointing to the control that addresses it
- no new data collection: only what is already recorded

## Options considered
- export to a BI tool and let customers build reports: slow to value, every customer repeats the work
- **a review endpoint computed from existing tables (chosen)**

## Decision
`GET /api/governance/review` (permission `audit:read`) computes the report from `tool_invocations`, `audit_events`,
`usage_events`, `agent_runs` and `workspaces` for the last 30 days, under the tenant's RLS context. It recommends:
remove unused grants (only for agents that ran), gate or split agents that fail the Rule of Two, look into repeated
refusals (often injected input or bad instructions), add a rule or keep blocking each unlisted destination seen in
monitor mode, and watch workspaces past 80 % of budget. The web *Governance* page shows the report next to the controls
it refers to.

## Consequences
+ closes the loop with no new pipeline; the report is as trustworthy as the ledger and audit it reads
+ monitor mode plus the report gives a safe path from discover to enforce
− computed on request: fine at POC and pilot volume; Phase 2 moves aggregates to the audit export (S3 + Athena) for large tenants

## Risks
- "unused" is a 30-day observation, not proof a grant is unnecessary (seasonal processes); the report recommends, it never removes

## Reconsider when
- regulated customers need periodic attestations: then add sign-off records and export
