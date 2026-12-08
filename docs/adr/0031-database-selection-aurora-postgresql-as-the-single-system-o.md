# ADR-0031: Database selection: Aurora PostgreSQL as the single system of record

- **Status:** Accepted (2026-12-08)
- **Horizon:** MVP: Aurora PostgreSQL Serverless v2 (PGlite locally). Long-term: same engine per cell; dedicated clusters for bridge/silo tenants; DynamoDB or ElastiCache only for specific hot paths if measured.

## Context
The platform needs transactions across run state, outbox, ledger, audit and usage; tenant isolation in a pooled database; JSON definitions; ad-hoc queries for audit and billing.

## Requirements
- multi-row transactions
- database-enforced tenant isolation
- JSON documents with relational integrity
- SQL analytics on audit and usage

## Options considered
- Aurora PostgreSQL (chosen)
- DynamoDB
- RDS PostgreSQL with fixed instances
- document databases

## Decision
Aurora PostgreSQL Serverless v2 with forced RLS on every tenant table. Indexing leads with `tenant_id`; time-ordered tables are partitioned in Phase 2.

## Consequences
+ transactional outbox and ledger
+ RLS isolation
+ JSONB + SQL
− single writer per cluster
− cost floor per cell

## Risks
- write throughput limits before cells are in place

## Reconsider when
- write throughput or storage per cell approaches limits after partitioning (cells, bridge tier)
- a hot path (rate counters, idempotency at very high volume) justifies DynamoDB or ElastiCache
