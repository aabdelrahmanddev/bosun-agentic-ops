# ADR-B3 (boundary): Sources of truth

- **Status:** Accepted (2026-12-07)

| Data | Source of truth | Copies allowed |
|---|---|---|
| Tenants, members, roles, limits | Aurora | IdP holds credentials only |
| Agent/workflow definitions and versions | Aurora | exports, caches |
| Policies | Aurora (Cedar text) | evaluation copies in AVP/AgentCore Policy/Greenlight (Phase 3), never edited there |
| Run state | Aurora | metrics, logs |
| Credentials | Secrets Manager | 5-minute in-process cache |
| Documents | S3 | none |
| Audit/usage | Aurora (append-only) | S3/Athena export |

## Requirements
- exactly one source of truth per kind of data

## Risks
- managed services keep shadow copies (memory, context graphs)

## Reconsider when
- a managed store can be the source of truth for a data kind with our tenancy and export guarantees
