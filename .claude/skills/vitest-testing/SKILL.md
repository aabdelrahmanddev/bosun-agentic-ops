---
name: vitest-testing
description: Write or fix tests in this repo with Vitest 5 — unit tests in packages/core, API/integration/e2e tests via the in-memory platform harness (PGlite, seeded tenants, TestClock, app.inject), CDK assertion tests, and what each kind should cover. Use when adding tests for a feature or bug, a test is flaky or slow, or the user asks for test coverage.
---

# Testing with Vitest

Config: root `vitest.config.ts` — `packages/*/test/**/*.test.ts`, node env, `pool: 'forks'`, 30 s test /
60 s hook timeouts (PGlite WASM start-up).

| Kind | Where | Harness |
|---|---|---|
| Domain unit | `packages/core/test/*.test.ts` | plain functions; fake ports (in-memory `decide`, `resolve`, `audit`) |
| API / integration / e2e | `packages/api/test/*.test.ts` | `setup()` from `helpers.ts` |
| Infra | `packages/infra/test/platform-stack.test.ts` | `Template.fromStack` + `Match` |

## The API harness (`helpers.ts`)
`const c = await setup()` gives a fresh in-memory platform with two seeded tenants (`hanse`, `northwind`) and users,
`c.as(tenant, user, method, url, body)` (fresh token each call), `c.hook(endpoint, payload, opts)` (signed webhook),
`c.drain()` (run the worker until idle), `c.clock` (`TestClock` — advance time instead of sleeping),
`c.sandbox(tenant, conn)` (inspect what connectors "did"), `c.principal(...)`.
Call `setup()` in `beforeAll` per file (PGlite start-up is expensive) and make tests independent of order.

## What to cover for a feature
- Happy path through the API (status + body shape) and its side effects (sandbox snapshot, ledger, audit rows).
- Authorization: a role without the permission → 403; another tenant → 404 (`isolation.test.ts`).
- Validation → 400 with the field path in the message.
- Failure paths: dependency down (models, policy store, secret store — fault injection exists in `failures.test.ts`)
  → fail closed / retryable as designed.
- Durability: work survives a "restart" (new engine/worker over the same DB), retries don't duplicate side effects.

## Rules
- Deterministic: no real network, no real time (`TestClock`), demo model for LLM steps, sandbox connectors.
- Assert behaviour, not implementation details; one reason to fail per test where practical.
- Never loosen an assertion or add `.skip` to get green — fix the cause or report why the test is wrong.
- When the test count changes, update README ("124 automated tests") and `docs/04-proof-of-concept.md`.

## Gotchas
- Forgetting `await c.drain()` → the run is still `queued` when you assert.
- Tokens expire after 12 h of `TestClock` time — `c.as` issues a fresh one per call for that reason.
- PGlite is single-connection: true concurrency/race tests (`engine-concurrency.test.ts`) model interleavings;
  verify real lock behaviour against Postgres (docker compose) when changing claim/lease SQL.
- Run one file fast: `npx vitest run packages/api/test/authz.test.ts -t "name"`.
