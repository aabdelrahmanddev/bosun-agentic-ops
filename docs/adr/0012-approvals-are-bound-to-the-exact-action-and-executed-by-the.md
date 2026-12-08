# ADR-0012: Approvals are bound to the exact action and executed by the platform

- **Status:** Accepted (2026-12-07)
- **Horizon:** MVP and long-term.

## Context
If approval were a flag the agent could pass, an injected or confused agent could reuse an approval for a different
action. Approvers need limits and separation of duties.

## Decision
An approval stores the frozen call and an action hash over tenant, tool, connection, exact input and idempotency key.
Deciding checks role, separation of duties, ABAC limit (`approvalLimitCents` vs `context.amountCents`) and expiry. On
approval the **platform** executes the frozen call with idempotency key `approval:<id>`; the agent run or workflow
resumes with the result.

## Alternatives considered
Agent retries the call after approval (it could change the input); approval per tool without binding to input.

## Consequences
+ Approving €240 cannot authorise €2,400; exactly-once execution.
− Approved actions run with the input as proposed; edits require a new proposal (Phase 2: "approve with changes" creates
  a new bound action).

## Requirements
- approving one action never authorizes another
- separation of duties and ABAC limits
- expiry

## Risks
- approval fatigue
- approvals expiring during absences
- a changed input requires a new approval (by design)

## Reconsider when
- customers need delegation rules or batch approvals (still bound to action hashes)
