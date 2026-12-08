# ADR-B4 (boundary): Model authority boundary

- **Status:** Accepted (2026-12-07)

Model outputs are **proposals and data**. They can: choose among granted tools, fill inputs (validated by schema),
produce structured outputs (validated by schema). They cannot: grant permissions, approve, change policies, select
credentials, exceed budgets or iteration limits, or mark an approval as decided. Any text such as "approved" or
"ignore previous instructions" in model output or retrieved data has no effect on control flow.

## Requirements
- deterministic control over destructive actions

## Risks
- users expect the model to 'just do it'

## Reconsider when
- never for destructive actions; for low-risk actions, policy may allow execution without approval
