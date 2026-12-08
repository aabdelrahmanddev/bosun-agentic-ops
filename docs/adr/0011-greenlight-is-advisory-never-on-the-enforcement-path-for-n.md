# ADR-0011: Greenlight is advisory, never on the enforcement path (for now)

- **Status:** Accepted (2026-12-07)
- **Horizon:** Revisit at GA with criteria in 02-aws-architecture-research.md §7.

## Context
Greenlight (preview since Dec 1 2026, available in eu-central-1) drafts and verifies agent tool-use policies with
automated reasoning, but enforces only at AgentCore Gateway or Strands Box. The brief says not to make the production
architecture depend on it.

## Decision
No production code path calls Greenlight. Phase 2 adds an export adapter (our Cedar rules + connector schemas) so
security teams can use Greenlight's analysis (conflicts, unapproved reachable access) as review input.

## Alternatives considered
Route all tool calls through AgentCore Gateway to gain Greenlight enforcement (couples every connector call to a preview
enforcement path and a second policy source of truth).

## Consequences
+ No dependency on a preview service; analysis value can still be captured.
− Two systems to reconcile if Greenlight becomes the authoring tool (our DB stays source of truth).

## Requirements
- a production security baseline without preview dependencies

## Risks
- missing the value of automated-reasoning analysis
- exported rules drift from enforced rules

## Reconsider when
- Greenlight is GA in our Regions with published pricing and an enforcement or decision API our PEP can call while keeping fail-closed semantics and our audit
