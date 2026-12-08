# ADR-0016: Knowledge retrieval behind a port: Postgres full-text now, vectors or AWS Context later

- **Status:** Accepted (2026-12-07)
- **Horizon:** Phase 2: pgvector embeddings (Bedrock embeddings) in the same tables; Phase 3: per-tenant AWS Context graph where available.

## Context
Agents need SOP snippets; RLS-scoped retrieval is mandatory; AWS Context is GA but not in eu-central-1 and does not
state a multi-tenant model.

## Decision
`ContextService.retrieve(tenant, workspace, query, topK, tags)` with Postgres `tsvector` search under RLS. Agents
declare knowledge as *required* (failure stops the agent) or *best effort* (continue, mark degraded).

## Alternatives considered
OpenSearch Serverless (another service, per-tenant index design); Bedrock Knowledge Bases (per-tenant KB or metadata
filtering; Phase 2 candidate); AWS Context (Region, multi-tenant model).

## Consequences
+ Zero extra infrastructure, isolation inherited from RLS.
− Lexical, not semantic, retrieval.

## Requirements
- tenant and workspace filtering on every retrieval
- start simple, swap the store later

## Risks
- lexical search quality insufficient for multilingual documents
- mirroring source-system ACLs is complex

## Reconsider when
- retrieval quality metrics fall below target
- AWS Context is available in our Region with a tenant model
