---
name: workflow-node
description: Checklist for adding or changing a workflow node type (trigger, logic, ai, integration, human, flow, data) across the catalog, validator/compiler, durable engine handler, test-step support and the React Flow editor. Use when the user wants a new node, a new node config option, or changes node execution semantics (retries, timeouts, ports, waiting/resume).
---

# Workflow node types

Design: ADR-0004 (own durable engine on Postgres), 0006 (versioned JSON graphs → pinned plans), 0007 (whitelisted
expressions), 0026 (composition, recursion limits), 0034 (catalog-driven editor).

## Touch points (in order)
1. `packages/core/src/workflow/catalog.ts` — entry with `type` (`category.name`), Zod config schema, output ports,
   side-effect flag (drives default retries/idempotency), `defaultTimeoutMs`, editor `fields` (`FieldSpec`).
2. `packages/core/src/workflow/validate.ts` / `compile.ts` — only if the node needs graph-level rules (ports,
   required upstream, loops) or compile-time resolution.
   Triggers (`trigger.*`) set `isTrigger` and are consumed by `compile.ts` (the plan's `triggerId`/`triggerType`);
   they need **no** engine handler — they start runs via the API, webhooks or schedules.
3. `packages/api/src/services/engine.ts` — handler in `handlers` (`'type': async (c) => …`). Return `succeeded`
   with a port, `waiting` for human/time/external resume, or throw `PlatformError`. Side effects only via the tool
   gateway. If it is safe to run in the editor's "Test step", add it to the `executable` set.
4. `packages/web/src/editor/model.ts` (summary/labels switch) and `WorkflowEditor.tsx` (default config on create)
   if the generic form from `fields` isn't enough.
5. Tests: `packages/core/test/workflow.test.ts` (validate/compile), an engine test in `packages/api/test/`
   (happy path, failure/retry, resume after restart if it waits).

## Gotchas
- Running instances are pinned to a compiled plan version: changing a node's config schema must stay backward
  compatible with already-published versions, or migrate via a new version.
- Handlers must be **replay-safe**: the worker can crash after the effect and before the state write; anything
  external goes through the ledger with a stable idempotency key.
- User-supplied regexes (`logic.validate` rules in `workflow/rules.ts`) run on the shared worker: catastrophic
  backtracking blocks the event loop for every tenant and timeouts can't interrupt sync code — cap pattern/input
  length or use a linear-time engine (RE2) for new pattern features.
- Expressions: add functions only to the `FUNCTIONS` whitelist in `workflow/expressions.ts`; no `eval`, no user JS.
- Waiting nodes persist state in `node_runs` with `status = 'waiting'` and resume via the outbox — don't hold a
  worker lease while waiting.
- Per-tenant `disabled_node_types` and budgets are checked by the engine — new expensive nodes (AI) must consume
  budget through the model gateway.
