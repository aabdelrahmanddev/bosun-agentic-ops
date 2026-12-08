# ADR-0010: Cedar policy decision point with the tool gateway as policy enforcement point; fail closed

- **Status:** Accepted (2026-12-07)
- **Horizon:** MVP and long-term.

## Context
"A model should never be the final authority on whether a potentially destructive business action is permitted."
Tenants need to express rules like "refunds over €100 need approval" without code.

## Decision
Every tool call is authorised by Cedar: access set (permit/forbid, default deny) and a separate approval set (a match
means human approval required, it can never grant access). Platform baseline rules (tenant boundary; agents need
approval for destructive actions) cannot be removed. Any evaluation error in a restrictive rule, or an unavailable
policy store, yields deny. Rules live in Postgres; tenants author and simulate them in the UI.

## Alternatives considered
Hand-written if/else checks (not tenant-configurable); OPA/Rego (less natural for principal/action/resource, not the
AWS direction); Amazon Verified Permissions per call (network hop; same Cedar, so a later option); Greenlight (preview).

## Consequences
+ Deterministic, auditable decisions with matched rule ids in every audit record.
+ Portable to Verified Permissions or AgentCore Policy (same language).
− Builders must learn simple Cedar (templates + simulator help).

## Requirements
- deterministic, testable decisions
- tenant-authored rules
- no network dependency on every tool call
- deny on any error

## Risks
- tenants author wrong policies (mitigated by simulator and baseline rules they cannot remove)
- Cedar engine upgrades
- policy cache staleness

## Reconsider when
- Amazon Verified Permissions or AgentCore Policy matches latency and audit needs and simplifies operations
- several services need one central PDP
