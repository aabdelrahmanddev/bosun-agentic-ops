---
name: recurring-isolation-patterns
description: Recurring security weak spots seen in agents-c reviews (FK vs RLS, superuser test DB, workspace scoping, raw error leakage, check-then-act ledger) and how to probe them
metadata:
  type: project
---

Patterns found in the 2026-12-08 full review. Re-check each one in later reviews; they come from how the code is structured, so they tend to come back.

1. **Single-column FKs between tenant tables.** FK checks ignore RLS, so a tenant can link its rows to another tenant's ids (workspace_members, knowledge_docs.workspace_id, connections.workspace_id all accepted a foreign workspace id). Some services check client-supplied ids under `db.tenant` first (agents/workflows create, invite) and others don't (addWorkspaceRole, context.create, connections). For every new insert that takes an id from the client: is that id checked under RLS? Is the FK composite `(tenant_id, id)`?
2. **The test DB is a superuser.** PGlite and the compose DB connect as `postgres` (rolsuper and rolbypassrls). That is the only reason `db.system()` sees rows despite FORCE RLS. Tests cannot catch system-role or FORCE problems. The Aurora master user is not a superuser. Treat "system() bypasses RLS because it is the owner" as false.
3. **Workspaces are not a read boundary.** `assertCan(p, perm)` with no workspace uses only the org role. People invited to a workspace get org role `viewer`, which includes org-wide READ. Connection `workspace_id` is never enforced when a tool is resolved.
4. **Raw errors reach clients.** `toErrorInfo` passes non-PlatformError messages (pg errors, constraint names) into the 500 response body.
5. **The ledger checks, then acts.** The idempotency ledger is written after the connector runs. Concurrent invokes of the same approved call can both execute (approval decide plus the agent-resume handler).
6. **Control checks only at publish.** Rule of Two runs only at publish. Draft runs and unpinned sub-agents get around it.

**Why:** these explain most findings at every severity level, and the project's skills (tenant-isolation, postgres, tool-gateway) did not mention them as of 2026-12-08.

**How to apply:** check new routes and migrations against 1-6. To confirm behaviour without editing the repo, write a `.mts` script in the scratchpad that imports `/Users/ibra/projects/agents-c/packages/api/test/helpers.ts` `setup()` and uses `c.as(...)` / `c.app.inject`, then run it with `./node_modules/.bin/tsx` from the repo root. Use `.mts` because top-level await fails under cjs.
