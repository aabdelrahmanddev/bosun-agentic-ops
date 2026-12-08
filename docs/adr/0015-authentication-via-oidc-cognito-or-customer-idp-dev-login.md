# ADR-0015: Authentication via OIDC (Cognito or customer IdP); dev login only locally

- **Status:** Accepted (2026-12-07)
- **Horizon:** Long-term: SAML/OIDC federation per tenant, SCIM provisioning, refresh tokens in the SPA.

## Context
Enterprise customers expect SSO and MFA; the POC needs frictionless demos.

## Decision
`AUTH_MODE=oidc` verifies IdP ID tokens (JWKS, issuer, audience, `token_use=id`, `email_verified`) and maps the email to
a platform user. The SPA uses authorization code + PKCE as a public client. `AUTH_MODE=dev` (pick a demo identity) is
refused when `NODE_ENV=production`, and the CDK stack always sets `oidc`.

## Alternatives considered
Platform-managed passwords (security liability); access tokens (Cognito access tokens carry no email).

## Consequences
+ Standard enterprise integration; no passwords in the platform.
− Email is the join key: IdP must verify emails (enforced); federation per tenant is Phase 2.

## Requirements
- enterprise SSO and MFA
- no passwords stored by the platform

## Risks
- IdP misconfiguration
- token audience/issuer confusion (tested)
- Cognito quotas

## Reconsider when
- SAML-only customers (federate through Cognito)
- SCIM provisioning becomes a requirement (Phase 2)
