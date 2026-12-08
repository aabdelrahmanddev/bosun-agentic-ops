---
name: fastify-api
description: Add, change or review HTTP endpoints in the Fastify 5 API (packages/api/src/http/server.ts) — routing, Zod validation, authentication and RBAC, tenant scoping, error mapping, webhooks with raw-body HMAC, health checks, CORS/security headers, rate limiting, and testing with app.inject. Use for any new or modified /api or /hooks route, request/response shape, auth or error-handling change, or API review.
---

# Fastify API

All routes live in `buildServer(p)` in `packages/api/src/http/server.ts` (~70 routes). Business logic lives in
`packages/api/src/services/*`; routes stay thin: authenticate → parse → authorize → call service → shape response.
API reference: `docs/API.md` — update it with every route change and check with
`bash ${CLAUDE_SKILL_DIR}/scripts/api-doc-coverage.sh` (lists routes the doc doesn't mention).

## Adding a route
```ts
app.post('/api/things/:id/archive', async (req) => {
  const me = await auth(req);                          // verified token → principal reloaded from DB (ADR-0003)
  assertCan(me, 'things:write');                       // RBAC from @platform/core; UI checks are hints only
  const body = parse(z.object({ reason: z.string().max(500) }).strict(), req.body);
  return camelAll(await p.things.archive(me, id(req), body));   // id() → 404 for non-UUIDs
});
```
- Tenant comes from `me.tenantId`, never from params/body/query. Services run tenant queries in `db.tenant`.
- Foreign or missing resources → `PlatformError('NOT_FOUND')` (404, never 403 — don't confirm existence).
- Validate with the local `parse()` helper (Zod `safeParse` → `VALIDATION_FAILED` 400 with field paths). Use
  `.strict()` on bodies that feed policies or tool inputs so unknown fields can't slip through.
- Errors: throw `PlatformError`; the global `setErrorHandler` maps code → status, sets `retry-after`, and logs 5xx.
  Don't `reply.status(...).send({error})` by hand. Non-`PlatformError` 5xx return `{code:'INTERNAL', message:'internal
  error'}`; the detail is only logged.
- Member/role routes (enforced in `TenantService.updateMember`): the caller must be able to grant the target's
  *current* role, ≥ 1 active owner stays, no self-edits. Keep these when adding member routes.
- Mutations that create engine work call `kick()`; it runs only when `buildServer(p, { runsWorker })` is true
  (`ROLE=all`), so API-only tasks never run engine steps (ADR-0028).
- Health: `/healthz` is shallow liveness (ALB + container checks); `/readyz` checks the DB. Webhooks need JSON and
  reject a replayed signature with 409.
- Tests: add cases to the matching `packages/api/test/*.test.ts` via `ctx.as(tenant, user, method, url, body)`;
  include an unauthorized role, a cross-tenant attempt (→ 404, in `isolation.test.ts`), and invalid input (→ 400).

## Webhooks (`/hooks/*`)
Raw body is kept **only** by the JSON content-type parser (`req.rawBody`); other content types leave it undefined,
so `/hooks/*` must reject non-JSON (or capture raw bytes for every type) — otherwise the signature covers an empty
body (confirmed 2026-12-08). Add a delivery-id nonce for replay protection inside the window. The scheme:
HMAC-SHA256 of `"<timestamp>.<raw body>"`, 5-minute window, `timingSafeEqual`, endpoint token resolves the tenant
(system query that excludes suspended tenants). Respond fast; do the work via the engine (ADR-0025).

## Production hardening checklist (review against it)
- **Health:** liveness must be shallow. A `/healthz` that queries the DB, used by both the ALB target group and the
  ECS container health check, turns a brief DB blip into the whole fleet being marked unhealthy and replaced.
  Pattern: `/healthz` (process up) for ECS/ALB, `/readyz` (DB reachable) for diagnostics and deploy gates.
- **CORS:** `origin: true` reflects any origin — set `CORS_ORIGIN` explicitly outside local dev.
- **Security headers:** CloudFront response-headers policy or `@fastify/helmet` (CSP, HSTS, frame-ancestors).
- **Rate limiting / abuse:** per-tenant admission control exists for runs (ADR-0018); public endpoints (login,
  webhooks, `/api/meta`) need edge limits (WAF rate rules) or `@fastify/rate-limit`.
- `bodyLimit` is 2 MiB globally; raise per route (`{ bodyLimit }`) only where needed (document upload).
- `trustProxy` must be set behind ALB/CloudFront if you use `req.ip` or protocol.
- Graceful shutdown: `await app.close()` before closing the DB pool (see `node-typescript`).

## Gotchas
- Fastify 5 requires full JSON schemas for `schema:` validation; this codebase validates with Zod in handlers
  instead. If you introduce a Zod type provider (`@fastify/type-provider-zod`), do it for the whole server, not a
  mix — and add response schemas to get fast serialization and prevent leaking extra fields.
- Async handlers must `return` the payload (or `reply`); returning `undefined` sends an empty 200.
- `app.inject` doesn't hit the network — good for tests, but CORS/proxy/TLS behaviour needs an integration check.
- Splitting `server.ts`: use route plugins (`app.register(thingsRoutes, { prefix: '/api/things' })`) that receive
  `p`; decorators/hooks registered inside a plugin are encapsulated unless wrapped with `fastify-plugin`.
