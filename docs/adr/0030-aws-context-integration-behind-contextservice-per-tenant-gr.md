# ADR-0030: AWS Context integration: behind ContextService, per-tenant graph, not in the MVP

- **Status:** Accepted (2026-12-08)
- **Horizon:** MVP: Aurora full-text knowledge. Phase 2: pgvector or Bedrock Knowledge Bases. Phase 3: AWS Context graph per tenant in a supported Region.

## Context
AWS Context is GA (Dec 1, 2026) in us-east-1, us-west-2 and eu-west-1, not eu-central-1; the public material does not describe an ISV multi-tenant model; customer-managed keys are "coming soon".

## Requirements
- tenant authorization on every retrieval
- EU data residency (Frankfurt by default)
- swappable retrieval store

## Options considered
- adopt AWS Context now in eu-west-1 for all tenants
- never adopt it
- adopt per tenant when Region and tenant model fit (chosen)

## Decision
Retrieval stays behind `ContextService.retrieve(tenantId, workspaceId, query, topK, tags)`. AWS Context is added as an adapter with **one graph per tenant** for enterprise/silo tenants whose data may live in a supported Region. It is never the source of truth for application data, workflow state or agent memory (see B6).

## Consequences
+ no production dependency on a service outside our Region
+ business-context graph available later without changing agents
− richer context capabilities deferred

## Risks
- per-tenant graph costs and limits unknown

## Reconsider when
- AWS Context is available in eu-central-1, documents a multi-tenant/ISV model, and supports customer-managed keys
