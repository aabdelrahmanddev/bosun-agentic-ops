# API reference

Base URL: the deployment origin (local `http://localhost:8080`; AWS: the CloudFront URL). JSON in and out.
Source of truth: `packages/api/src/http/server.ts` (route + zod request schema per endpoint).

## Conventions

**Authentication.** `Authorization: Bearer <token>`.
- `AUTH_MODE=oidc` (AWS): the IdP **ID token** (Cognito or customer IdP). Organization selection with
  `x-tenant-id: <tenant uuid>`; without it the user's first organization is used. Membership is re-checked on every
  request.
- `AUTH_MODE=dev` (local only, refused when `NODE_ENV=production`): a platform token from `POST /api/auth/dev-login`.

**Errors.** `{"error": {"code": "...", "message": "...", "details": {...}}}`

| HTTP | code | When |
|---|---|---|
| 400 | `BAD_REQUEST` | malformed request |
| 401 | `UNAUTHENTICATED` | missing/invalid token or webhook signature |
| 403 | `FORBIDDEN` | authenticated but not permitted (RBAC, SoD, ABAC limit) |
| 403 | `POLICY_DENIED` / `EGRESS_DENIED` | a policy refused the action (also: agent publish refused by the Rule of Two in *enforce* mode); a run-time destination is not allowed by the tenant's egress rules (run error code) |
| 404 | `NOT_FOUND` | does not exist **or belongs to another tenant** (no existence oracle) |
| 402 | `BUDGET_EXCEEDED` | a model budget is exhausted: tenant monthly, workspace monthly, or the per-run cap (the scope is in the message) |
| 409 | `CONFLICT` / `RECURSION_LIMIT` | state conflict (e.g. expired invitation, idempotency key reuse); sub-workflow/agent recursion limit |
| 422 | `VALIDATION_FAILED` | schema/definition validation; `details.issues[]` for workflows |
| 429 | `QUOTA_EXCEEDED` | tenant rate/concurrency limit; `Retry-After` header |
| 501 | `NOT_CONFIGURED` | feature not configured in this deployment (e.g. OIDC issuer missing) |
| 502 / 503 / 504 | `TOOL_FAILED` / `MODEL_UNAVAILABLE`, `CONTEXT_UNAVAILABLE` / `TIMEOUT` | dependency failure or outage |

**Permissions** (column *Perm*): see `ROLE_PERMISSIONS` in `packages/core/src/tenancy.ts`. Workspace-scoped resources
check the permission in the resource's workspace.

---

## Health and metadata

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/healthz` | none | liveness, shallow (no DB call): `{ok: true}`. Load balancer and container health checks use it. A worker-only process (`ROLE=worker`) serves it on `127.0.0.1:$PORT`, healthy while claim queries keep completing |
| GET | `/readyz` | none | readiness: runs `select 1` against the database, `200 {ok: true, db}` or `503` |
| GET | `/api/meta` | none | `{authMode, modelProvider, models[], version, oidc?: {authorizeUrl, tokenUrl, clientId, scopes}}` (public PKCE parameters only) |

## Session and organizations

| Method | Path | Perm | Body | Response |
|---|---|---|---|---|
| POST | `/api/auth/dev-login` | dev only | `{email, tenantId?}` | `{token, userId, tenantId, organizations}` |
| GET | `/api/auth/dev-users` | dev only | — | demo identities |
| POST | `/api/signup` | dev only | `{organizationName, slug, email, displayName, plan?}` | provisions a tenant (AWS: use the `provision` CLI) |
| POST | `/api/invitations/accept` | token in body | `{token, displayName}` | membership + session token |
| GET | `/api/me` | any member | — | `{principal, permissions[], workspacePermissions{}, organizations[], tenant, workspaces[]}` |
| POST | `/api/auth/switch-tenant` | member of target | `{tenantId}` | dev: `{token, tenantId}`; OIDC: `{token: null, tenantId}` (send `x-tenant-id`) |
| GET | `/api/members` | `member:read` | — | members + pending invitations |
| POST | `/api/members/invite` | `member:invite` + cannot grant more than you hold | `{email, role, workspaceId?}` | `{id, email, role, expiresAt, token, acceptUrl}` (token shown once, valid 7 days) |
| PATCH | `/api/members/:userId` | `member:manage` | `{role?, status?: active|suspended, attributes?}` | updated membership (e.g. `attributes.approvalLimitCents`) |
| POST | `/api/workspaces` | `workspace:manage` | `{name}` | workspace |
| POST | `/api/workspaces/:id/members` | `workspace:manage` | `{userId, role}` | workspace role binding |

## Catalog

| Method | Path | Description |
|---|---|---|
| GET | `/api/catalog/nodes` | node types: `type, category, name, description, ports, configSchema` (tenant-disabled types flagged) |
| GET | `/api/catalog/connectors` | connectors and actions: `inputSchema`, `risk` (read/write/destructive) |

## Agents

| Method | Path | Perm | Body / query | Notes |
|---|---|---|---|---|
| GET | `/api/agents?workspaceId=` | `agent:read` | — | list |
| POST | `/api/agents` | `agent:write` (workspace) | `{workspaceId, spec}` | spec: `{name, description, instructions, model: {tier: small|large, modelId?, temperature}, tools["<connection>.<action>"], workflowTools[], subAgents[], knowledge: {enabled, topK, required, tags[]}, memory: {mode}, outputSchema?, limits: {maxIterations, maxToolCalls, maxTokens, timeoutMs}}` |
| POST | `/api/agents/draft` | `agent:write` (workspace) | `{workspaceId, description}` | the model drafts an agent spec from a plain-language description; returns a draft for review, nothing is published |
| GET | `/api/agents/:id` | `agent:read` | — | draft + versions |
| PUT | `/api/agents/:id` | `agent:write` | `{spec}` | updates the draft |
| POST | `/api/agents/:id/publish` | `agent:publish` | `{changelog?}` | validates tools/workflow tools/sub-agents → new immutable version; response includes `capabilities` (Rule of Two profile); `403 POLICY_DENIED` when the tenant enforces the Rule of Two and the profile fails |
| POST | `/api/agents/:id/deprecate` | `agent:publish` | — | marks the agent deprecated: no new runs; running ones finish on their pinned version |
| GET | `/api/agents/:id/capabilities` | `agent:read` | — | `{capabilityPolicy, draft, published}`: profiles with `privateData`, `stateChange`, `ungated[]`, `gated[]`, `blocked[]`, `ruleOfTwo`, `summary` |
| POST | `/api/agents/:id/rollback` | `agent:publish` | `{version}` | republishes that version's spec as a new version |
| POST | `/api/agents/:id/run` | `agent:run` | `{input, draft?, version?}` | interactive run (test console); same gateways and policies. With `draft: true`, refused (`403 POLICY_DENIED`) when the tenant enforces the Rule of Two and the draft fails it, as on publish |
| GET | `/api/agents/:id/runs`, `/api/agent-runs`, `/api/agent-runs/:id` | `agent:read` | — | runs with steps (model calls, tool calls, decisions), usage |

## Workflows

| Method | Path | Perm | Body | Notes |
|---|---|---|---|---|
| GET | `/api/workflows?workspaceId=` | `workflow:read` | — | list with status, published version, trigger |
| POST | `/api/workflows` | `workflow:write` | `{workspaceId, name, description?, definition?, callableByAgents?}` | |
| GET | `/api/workflows/:id` | `workflow:read` | — | draft definition, versions, endpoints (URL only) |
| PUT | `/api/workflows/:id` | `workflow:write` | `{name?, description?, definition?, callableByAgents?}` | returns draft + validation issues |
| POST | `/api/workflows/:id/validate` | `workflow:read` | `{definition?}` | `{ok, issues[{nodeId?, severity, message}]}` |
| POST | `/api/workflows/:id/publish` | `workflow:publish` | `{changelog?}` | `{workflowId, versionId, version, warnings, endpoint?: {kind, url, token, signingSecret}}`: secret only on first creation |
| POST | `/api/workflows/:id/rollback` | `workflow:publish` | `{version}` | new version from an old definition |
| GET | `/api/workflows/:id/versions/:version` | `workflow:read` | — | immutable definition + compiled plan |
| POST | `/api/workflows/:id/nodes/:nodeId/test` | `workflow:run` | `{trigger?, nodes?: {<nodeId>: output}}` | executes one node of the draft with sample upstream data (test step) |
| POST | `/api/workflows/:id/test` | `workflow:run` | `{payload}` | runs the **draft** (`isTest`): write and destructive tool calls need approval (platform baseline rule) |
| POST | `/api/workflows/:id/run` | `workflow:run` | `{payload}` | runs the published version asynchronously: `{runId, status}` |
| POST | `/api/workflows/:id/endpoints/:kind/rotate` | `workflow:publish` | — | `kind` = `webhook` or `email`; new token + signing secret (shown once) |

Workflow definition shape:

```json
{
  "schemaVersion": 1,
  "variables": { "opsChannel": "#ocean-import-ops" },
  "nodes": [
    { "id": "receive", "type": "trigger.webhook", "name": "Manifest received", "config": {}, "position": { "x": 0, "y": 0 } },
    { "id": "booking", "type": "integration.action", "name": "Load booking",
      "config": { "connection": "tms", "action": "get_shipment", "input": { "reference": "{{nodes.extract.shipmentRef}}" } },
      "retry": { "maxAttempts": 3, "backoffMs": 1000 }, "onError": "fail" }
  ],
  "edges": [ { "id": "e1", "source": "receive", "target": "booking" } ]
}
```
Edges from multi-port nodes carry `sourcePort` (e.g. `valid`/`invalid`, `true`/`false`, `approved`/`rejected`, `error`).

## Runs

| Method | Path | Perm | Notes |
|---|---|---|---|
| GET | `/api/runs?workflowId=&status=&limit=` | `run:read` | newest first |
| GET | `/api/runs/:id` | `run:read` | `{run fields, definition, nodeStates, nodeRuns[], agentRuns[], approvals[], toolInvocations[], children[]}` |
| POST | `/api/runs/:id/cancel` | `run:cancel` | expires pending approvals, removes queued work |
| POST | `/api/runs/:id/rerun` | `workflow:run` | new run with the same version and payload |

## Approvals

| Method | Path | Perm | Body | Notes |
|---|---|---|---|---|
| GET | `/api/approvals?status=pending` | `approval:read` | — | |
| GET | `/api/approvals/:id` | `approval:read` | — | includes frozen action, context, run link |
| POST | `/api/approvals/:id/decision` | `approval:decide` + required role + SoD + ABAC limit + not expired | `{decision: approved|rejected, reason?}` | policy-gate approvals execute the frozen action once, then resume the run |

## Connections and policies

| Method | Path | Perm | Body | Notes |
|---|---|---|---|---|
| GET | `/api/connections` | `connection:read` | — | never returns credentials (`hasCredential` flag only) |
| POST | `/api/connections` | `connection:manage` | `{connectorId, name, credential?: {k: v}, config?, workspaceId?}` | credential goes to the secret store |
| GET | `/api/policies` | `policy:read` | — | `{platform[] (baseline, not removable), tenant[]}` |
| POST | `/api/policies` | `policy:manage` | `{name, description?, effect: allow|require_approval|deny, cedar? , template?}` | Cedar syntax and effect checked (`forbid` for deny, `permit` otherwise) |
| PATCH | `/api/policies/:id` | `policy:manage` | `{enabled}` | |
| POST | `/api/policies/simulate` | `policy:read` | `{principalType: User|Agent|WorkflowRun, principalId?, toolRef, input}` | returns the decision with matched rules |

Example tenant rule (refunds above €100 need approval):

```cedar
permit(principal, action == Action::"billing.issue_refund", resource)
when { context.input has amountCents && context.input.amountCents > 10000 };
```

## Governance controls (ADR-0036 … ADR-0040)

| Method | Path | Perm | Body | Notes |
|---|---|---|---|---|
| GET | `/api/governance` | `policy:read` | — | `{settings: {egressMode: enforce|monitor, capabilityPolicy: off|warn|enforce, maxRunCostUsd}, egressRules[]}` |
| PATCH | `/api/governance/settings` | `policy:manage` | `{egressMode?, capabilityPolicy?, maxRunCostUsd?: number|null}` | audited `governance.settings_changed` with before/after |
| POST | `/api/governance/egress` | `policy:manage` | `{channel: email|chat|http, pattern, note?}` | email: `example.com`, `*.example.com`, `ops@example.com`; chat: `#channel`, `#ops-*`; http: `api.example.com`, `*.example.com`, `host:port`; `*` admits all (explicit opt-out); 409 on duplicates |
| DELETE | `/api/governance/egress/:id` | `policy:manage` | — | audited |
| GET | `/api/governance/review` | `audit:read` | — | last 30 days: `{settings, agents[] (granted, used, unused, refusals, costUsd, runs, capabilities), egress[] (denied / unlisted by destination), workspaces[] (spentUsd, budgetUsd), recommendations[]}` |
| PATCH | `/api/workspaces/:id/budget` | `workspace:manage` | `{monthlyModelBudgetUsd: number|null}` | team budget inside the tenant's plan budget |

Egress rules apply to actions with a run-time destination (`email.send_email` `to`/`cc`, `slack.post_message`
`channel`, `http.request` host). In *enforce* mode an unlisted destination fails the call with `EGRESS_DENIED` before
any approval, credential or external call; in *monitor* mode the call proceeds and `egress.unlisted` is audited.

## Knowledge, documents, usage, audit

| Method | Path | Perm | Notes |
|---|---|---|---|
| GET/POST | `/api/knowledge` | `knowledge:read` / `knowledge:write` | `{title, body, tags?, workspaceId?}` |
| GET | `/api/documents` | `document:read` | metadata |
| GET | `/api/documents/:id/content` | `document:read` | streams the object (tenant prefix enforced) |
| GET | `/api/usage` | `usage:read` | current month: `{month, totals, byModel[], byAgent[], byWorkflow[], byDay[], limits}` |
| GET | `/api/audit?limit=` | `audit:read` | newest first, max 1,000 |

## Inbound endpoints (no bearer token)

| Method | Path | Headers | Body | Response |
|---|---|---|---|---|
| POST | `/hooks/:token` | `x-timestamp` (unix s), `x-signature` | any JSON object → `trigger.*` | `202 {runId}` |
| POST | `/hooks/email/:token` | same | `{from, to, subject, text}` | `202 {runId}` |

Signature: `x-signature = "sha256=" + hex(HMAC_SHA256(signingSecret, "<x-timestamp>.<raw request body>"))`, timestamp within
±300 s. The body must be `application/json` (other content types: `400`/`415`). A delivery whose signature was
already accepted in the last hour is a replay: `409 CONFLICT "duplicate delivery"`; senders retrying after a timeout
must re-sign with a new timestamp. Payloads are stored with known secret fields redacted. Node.js sender:

```js
import { createHmac } from 'node:crypto';
const body = JSON.stringify(payload);
const ts = Math.floor(Date.now() / 1000);
const sig = 'sha256=' + createHmac('sha256', signingSecret).update(`${ts}.${body}`).digest('hex');
await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-timestamp': String(ts), 'x-signature': sig }, body });
```

## Dev-only (registered only when `AUTH_MODE=dev`)

| Method | Path | Description |
|---|---|---|
| POST | `/api/dev/faults` | owner/admin: `{modelsDown?, policyStoreDown?, contextDown?, connectorFault?: {connector, action, count}}` |
| GET | `/api/dev/samples` | sample payloads for the demo workflows |
| GET | `/api/dev/sandbox` | state of the tenant's sandbox systems (shipments, exceptions, emails, refunds, tickets) |
