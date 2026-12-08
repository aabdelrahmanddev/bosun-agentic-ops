# ADR-B5 (boundary): Customer systems boundary

- **Status:** Accepted (2026-12-07)

Connectors are the only code that talks to customer systems (TMS, CRM, email, billing). They declare action schemas,
risk class (read/write/destructive) and idempotency support; they receive credentials only at call time; they are
rate-limited per tenant; their responses are untrusted data. Customer systems remain the source of truth for their
records; the platform stores references and the ledger of what it did.

## Requirements
- customer systems stay systems of record

## Risks
- customers expect the platform to hold business data

## Reconsider when
- a customer asks the platform to be the system of record for a data kind (new product decision)
