# ADR-0025: Inbound webhooks: unguessable endpoint token + HMAC signature with timestamp

- **Status:** Accepted (2026-12-07)
- **Horizon:** Long-term: per-sender IP allowlists, SES inbound with DKIM/SPF verification for email.

## Context
Carrier and customer systems post documents to the platform; spoofed or replayed requests would start real runs.

## Decision
Each published workflow with a webhook/email trigger gets an endpoint token and a signing secret (stored in the secret
store, shown once, rotatable). Requests must carry `x-timestamp` and `x-signature = HMAC-SHA256(secret,
"<timestamp>.<raw body>")`; raw bytes are preserved; constant-time compare; 300 s replay window; 202 async.

## Alternatives considered
Token-only URLs (leak = compromise); mTLS (heavy for many small senders).

## Consequences
+ Spoofing and replay resistance with simple sender implementation.
− Senders must implement signing (provide snippets); nonce store for strict replay protection is Phase 2.

## Requirements
- authenticate senders without user accounts
- replay protection

## Risks
- leaked signing secret at the sender (rotation endpoint)
- clock skew
- senders that cannot sign (provider-specific adapters)

## Reconsider when
- enterprise customers require mTLS or provider-native signature schemes
