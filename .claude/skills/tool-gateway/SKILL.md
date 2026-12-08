---
name: tool-gateway
description: How to add or change a connector, connector action, Cedar policy rule, approval behaviour, egress rule or agent tool grant in this platform, keeping the governed tool path intact (policy decision, egress, bound approvals, idempotency ledger, audit, fail closed). Use when touching packages/core/src/tools, packages/core/src/policy.ts, packages/api/src/connectors, services/tools.ts, services/approvals.ts, agent capabilities / Rule of Two, or when an agent or workflow needs a new external action.
---

# Tool gateway (policy enforcement point)

The model proposes; `ToolGateway.invoke` (`packages/core/src/tools/gateway.ts`) decides and executes. ADRs: 0010
(Cedar PDP, fail closed), 0012 (bound approvals), 0013 (idempotency ledger), 0014 (secrets), 0017 (prompt injection
by construction), 0033 (connector registry), 0036 (egress), 0037 (Rule of Two), 0038 (external agents via MCP).

## Pipeline order (keep it)
tenant match → resolve tool → agent grant (`allowedTools`) → input JSON-schema → Cedar decision (errors = deny) →
egress check (approval can't override) → approval (bound to `actionHash`) → ledger lookup by idempotency key →
read credentials → execute connector → record ledger + audit. `preview()` mirrors the checks and stops before
approval/ledger/credentials/side effects — keep the two in sync when you add a step.

## Adding a connector action
1. `packages/api/src/connectors/catalog.ts`: add the action with `id`, `description` (the model reads it — say what
   it does and returns), `risk` (`ActionRisk` = `read` | `write` | `destructive`; drives default policy and retries), and a
   strict `inputSchema` (required fields, no `additionalProperties` surprises).
2. Sandbox behaviour in `connectors/sandbox.ts` (deterministic; tests snapshot it).
3. If it has a run-time destination (email recipient, URL, phone), make sure `egressTarget` extracts it so tenant
   egress rules apply.
4. Default policies in `packages/core/src/policy.ts` — new risk classes need explicit permit/require-approval rules;
   no rule = deny.
5. Rule of Two: if the action changes state or communicates externally, check `agent/capabilities.ts` classifies it so
   publishing an agent that also reads untrusted input + sensitive data is flagged.
6. Tests: allowed, denied by policy, approval required → approve → executes exactly once, replay with same
   idempotency key doesn't re-execute, egress refused, policy store down → denied (fail closed).

## Gotchas
- Never pass credentials or secret refs to the model or into traces; the gateway reads them after authorization.
- Approval must execute the *stored* call, not a re-generated one — changing input after approval must invalidate it
  (that's what `actionHash` is for). Two identical calls from two runs are two approvals.
- Idempotency key must be stable across retries of the same step (derive from run + node + attempt-independent data).
- Errors from the connector: mark `retryable` honestly; non-idempotent actions must not be auto-retried without the
  ledger.
- Cedar skips policies that error during evaluation → write forbid/approval rules so an evaluation error cannot turn
  into a permit (see comment at top of `policy.ts`).
- UI permission checks are hints; every check must exist server-side.
