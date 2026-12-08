# ADR-0032: Event-driven architecture: outbox first; EventBridge and SQS when they add value

- **Status:** Accepted (2026-12-08)
- **Horizon:** MVP: Postgres outbox (`work_items`) and synchronous admission. Phase 2: SQS wake-ups, EventBridge domain events, EventBridge Scheduler for cron triggers. Phase 3: tenant-facing event subscriptions.

## Context
Inbound events (webhooks, e-mail, schedules) must never be lost and must be admitted per tenant. Internal events (run completed, approval decided) drive resumption.

## Requirements
- no dual writes between database and broker
- at-least-once delivery with idempotent handling
- per-tenant admission before work is accepted

## Options considered
- broker-first (SQS/EventBridge for everything now)
- outbox in Postgres (chosen for MVP)
- Kafka/MSK

## Decision
All state changes and their follow-up work items are written in one transaction. Inbound events are acknowledged (202) only after that commit. Brokers are introduced as *signals* (SQS) and *integration events* (EventBridge) published from the outbox, never as the source of truth.

## Consequences
+ no lost or phantom runs
+ simple local development
− polling until SQS wake-ups exist

## Risks
- event fan-out to many consumers would overload the outbox (EventBridge in Phase 2)

## Reconsider when
- throughput or consumer count requires a broker
- customers subscribe to platform events
