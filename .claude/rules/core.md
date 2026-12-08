---
paths:
  - "packages/core/**"
---
# packages/core
- Pure domain logic: no `fs`, network, AWS SDK, `pg`/PGlite, `process.env` or wall-clock reads. Inject them as ports
  (interfaces in the module's `types.ts`) and pass `now` functions, as `ToolGateway` does.
- Export public API through `src/index.ts`.
- Security-relevant code here (policy.ts, tools/gateway.ts, tools/egress.ts, agent/capabilities.ts) fails closed:
  any thrown error on a decision path becomes a deny with a reason.
