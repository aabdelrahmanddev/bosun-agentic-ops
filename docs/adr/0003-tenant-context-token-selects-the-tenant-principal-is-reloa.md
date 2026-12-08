# ADR-0003: Tenant context: token selects the tenant, principal is reloaded from the database on every request

- **Status:** Accepted (2026-12-07)
- **Horizon:** MVP and long-term.

## Context
Users can belong to several organizations (consultants, group companies). Embedding roles in long-lived tokens makes
suspensions and role changes lag by the token lifetime.

## Decision
The token (platform JWT in dev, IdP ID token in production) identifies the user; the tenant comes from the token (dev)
or `x-tenant-id` (OIDC). On each request the API loads the active membership, workspace roles and ABAC attributes from
the database. Resources of other tenants return 404, not 403.

## Alternatives considered
Roles in token claims (stale until expiry); separate token per tenant from the IdP (IdP must understand our tenants).

## Consequences
+ Suspension/role change is immediate (tested).
+ One identity across tenants without IdP changes.
− One indexed lookup per request (cacheable for seconds in Phase 2).

## Requirements
- one person can work for several companies
- revocation and role changes take effect immediately
- a client cannot pick a tenant it has no membership in

## Risks
- membership lookup per request adds database load and latency
- clients sending the wrong tenant header

## Reconsider when
- membership lookups become a measurable share of database load (add a short-TTL cache invalidated by membership events)
- customer IdPs issue signed tenant claims we can trust
