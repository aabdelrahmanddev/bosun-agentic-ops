# ADR-0006: Workflows are versioned JSON graphs compiled into pinned execution plans

- **Status:** Accepted (2026-12-07)
- **Horizon:** MVP and long-term (add environment promotion dev → prod in Phase 2).

## Context
Business users edit workflows visually; production must run a known, immutable definition, including the versions of
agents and sub-workflows it calls.

## Decision
Draft definitions are editable; publish validates (structure, schemas, expressions, limits, references), compiles a
plan, pins referenced agent and workflow versions, stores definition + plan + hash as an immutable version. Runs
reference the version. Rollback publishes an old definition as a new version. Loops are structured nodes, never graph
cycles.

## Alternatives considered
Execute the latest draft (non-reproducible); allow arbitrary cycles (hard to reason about termination).

## Consequences
+ Reproducible runs, safe edits, clear audit ("which version did this?").
− Publishing a new agent version does not change workflows until they are republished (intentional; surfaced in UI).

## Requirements
- execution independent of the editor
- reproducible runs; edits never affect running instances
- validation before publish

## Risks
- plan schema changes must keep old versions executable (`schemaVersion`)
- pinned child versions drift from the latest

## Reconsider when
- customers need in-flight migration of long-waiting runs
- a standard format (e.g. BPMN) becomes a buying requirement
