# ADR-0014: Tenant credentials in Secrets Manager under tenant paths; never in definitions, prompts or logs

- **Status:** Accepted (2026-12-07)
- **Horizon:** Long-term: STS session tags (ABAC) so a task can only read the current tenant's secrets; IAM Credential Broker / AgentCore Identity for OAuth tokens.

## Context
Connections hold customer TMS/CRM/email credentials. Brief: no permanent credentials in prompts, workflow definitions,
logs or model context.

## Decision
Definitions reference connections by name. Credentials are written once to the secret store (`<prefix>/tenants/<id>/…`,
tagged `TenantId`, CMK-encrypted) and read only by the tool gateway at execution time. The store checks the tenant path;
IAM limits task roles to tagged secrets under the tenants prefix. Log redaction removes authorization and signature
headers. Dev uses AES-256-GCM in Postgres.

## Alternatives considered
Credentials in the connection row (encrypted): fine for dev, weaker IAM story; Parameter Store (fewer rotation
features).

## Consequences
+ Models and builders never see credentials; per-tenant audit of secret access via CloudTrail.
− Per-secret cost and API latency (cached for 5 minutes in-process).

## Requirements
- credentials isolated per tenant
- rotation and audit
- never in prompts, definitions, traces or logs

## Risks
- a code defect requesting another tenant's secret (mitigated by path check + tag condition; STS session tags in Phase 2)
- API rate limits and per-secret cost at scale

## Reconsider when
- IAM Credential Broker or AgentCore Identity GA for delegated OAuth
- per-tenant KMS keys required (bridge/silo, BYOK)
