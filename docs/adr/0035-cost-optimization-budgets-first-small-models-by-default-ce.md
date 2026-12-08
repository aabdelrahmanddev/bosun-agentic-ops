# ADR-0035: Cost optimization: budgets first, small models by default, cells sized for density

- **Status:** Accepted (2026-12-08)
- **Horizon:** MVP: per-tenant monthly model budget checked before each call, small-model default, deterministic steps before AI steps, ARM64, Serverless v2 minimums per stage. Long-term: prompt caching and batch inference, Fargate Spot for workers, per-tenant pricing tiers and showback.

## Context
Model tokens dominate variable cost per run; Aurora and NAT/endpoints dominate fixed cost per cell (05 §8).

## Requirements
- a tenant cannot overspend
- cost attributable per tenant, workspace, agent, workflow and run
- healthy unit economics at pilot scale

## Options considered
- post-hoc billing only
- hard budgets + attribution (chosen)
- per-tenant infrastructure for everyone

## Decision
Budgets are enforced before model calls; usage is metered in the same transaction as the step; workflows put deterministic checks first so the agent only runs on exceptions; cells are sized to keep Aurora in an efficient ACU band.

## Consequences
+ predictable spend for customers and for us
+ data for pricing decisions
− a budget stop can halt a business process (visible as BUDGET_EXCEEDED; plans set sensible defaults)

## Risks
- price table drift from provider prices

## Reconsider when
- usage data shows a different dominant cost driver
- customers ask for committed-use pricing
