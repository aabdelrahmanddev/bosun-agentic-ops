# ADR-B1 (boundary): Platform vs AWS managed services: who decides business-action permission

- **Status:** Accepted (2026-12-07)

AWS services provide infrastructure, models, identity and optional analysis. **Whether a tenant's business action may
happen is decided by platform-owned, deterministic components**: RBAC, the tool gateway (PEP), Cedar rules stored in our
database, and human approvals. Managed services may enforce *in addition* (e.g. IAM on secrets) but never replace
these decisions. Preview services (Greenlight, Bedrock Gateway, IAM agent identity, Continuum) are advisory or behind
adapters until they meet the adoption criteria.

## Requirements
- a model or advisory service is never the final authority on a business action

## Risks
- AWS services may later offer enforcement that duplicates ours

## Reconsider when
- an AWS service can enforce at our PEP with tenant semantics, fail-closed behaviour and our audit
