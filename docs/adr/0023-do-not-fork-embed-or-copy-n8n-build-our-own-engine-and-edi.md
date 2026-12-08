# ADR-0023: Do not fork, embed or copy n8n; build our own engine and editor

- **Status:** Accepted (2026-12-07)
- **Horizon:** MVP and long-term.

## Context
n8n's Sustainable Use License restricts offering it to third parties as a hosted service without a commercial licence
[K]; the brief says not to recreate n8n.

## Decision
Use n8n only as product inspiration (node taxonomy, queue-of-ids, editor ergonomics). No code, node definitions, UI
assets or workflow format are copied. React Flow (MIT) is used for the canvas.

## Alternatives considered
Embed n8n under a commercial licence (cost, coupling, no per-step durability).

## Consequences
+ Clean IP; engine designed for durability and governance.
− Connector breadth must be built (connector SDK).

## Requirements
- licence freedom for a commercial multi-tenant SaaS
- durable, approval-bound execution

## Risks
- cost of building an editor and engine
- fewer connectors than n8n

## Reconsider when
- n8n's commercial terms allow our use and its execution model meets our durability requirements (unlikely)
