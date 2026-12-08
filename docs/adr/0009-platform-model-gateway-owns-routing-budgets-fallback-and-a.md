# ADR-0009: Platform model gateway owns routing, budgets, fallback and attribution

- **Status:** Accepted (2026-12-07)
- **Horizon:** Long-term: Bedrock Gateway as a provider behind this gateway when GA; prompt caching and batch inference where models support them.

## Context
Tenants have budgets and allowed models; providers throttle and fail; costs must be attributed per run.

## Decision
Every model call goes through `ModelGateway`: tier routing within the tenant's allowed models, budget check before the
call, fallback to the next model on retryable errors, per-model circuit breaker (3 failures, 30 s), usage and cost
recorded with tenant/workspace/user/agent/workflow/run.

## Alternatives considered
Call Bedrock directly from the harness (no budgets, no fallback); Bedrock Gateway (gated preview; budget principals are
AWS identities, not our tenants).

## Consequences
+ Cost control and resilience in one place; provider-agnostic.
− Price tables must be maintained (catalog config).

## Requirements
- per-tenant budgets and cost attribution
- fallback across models and providers
- provider neutrality for the harness

## Risks
- re-implementing provider features (prompt caching, batch)
- the gateway as a bottleneck or single point of failure in-process
- price tables drifting from provider prices

## Reconsider when
- Bedrock Gateway is GA in our Regions and its principals can be mapped to tenants without losing our attribution
