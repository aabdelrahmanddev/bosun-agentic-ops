# Working in this repository

Rules for anyone, person or agent, who changes code here. `SYSTEM_DESIGN.md` is the source of truth for what to
build; `docs/IMPLEMENTATION_PLAN.md` says in what order; `docs/reference/aws-interfaces.md` holds the AWS interface
facts that were checked. Record any choice the design does not settle in `docs/DECISIONS.md`.

## Commands

| Command | What it does |
|---|---|
| `npx tsc -p <workspace>/tsconfig.json` | Strict type check of one workspace |
| `npx biome check <path>` / `npx biome check --write <path>` | Lint and format check / fix |
| `npx vitest run --project @bosun/<name>` | Tests of one workspace |
| `make verify` | Lint, types, tests, build and `cdk synth` for everything |

## Rules

1. **Boundaries.** Import another workspace only through its package name (`@bosun/contracts`), never by relative
   path. `libs/contracts` holds every type shared by two packages. `libs/core` has no I/O: no AWS SDK, no `fs`, no
   network, no `process.env`, no wall-clock reads. I/O comes in as a port (an interface) passed by the caller.
2. **Types.** TypeScript strict, no `any`, no non-null assertions, no type casts to silence the compiler. Parse
   every external input with Zod at the boundary: HTTP bodies, Lambda events, environment variables, model output,
   tool results. Import TypeScript files with their `.ts` extension. Use `import type` for types.
3. **Errors.** Throw `PlatformError` (from `@bosun/contracts`) with a stable code. On a decision path (policy,
   approval, interceptor, tenant resolution) any unexpected error is a deny.
4. **External calls.** Every call that leaves the process has a timeout and an `AbortSignal`. Retries use the
   backoff-with-jitter helper in `@bosun/core` and only wrap calls that are idempotent.
5. **Side effects.** Every side-effecting call carries an idempotency key that the platform derived, never one a
   model chose. A test proves that a retry does not repeat the effect.
6. **Tenancy.** The tenant comes from infrastructure the deployer set or from a verified token, never from a
   request body or a model. New tenant-owned data gets an isolation test.
7. **Secrets and personal data.** No secret in code, config, logs, traces or test fixtures. Log with the structured
   logger, with `runId` and `traceId` on every line; never log a tool payload or a prompt at info level.
8. **Models.** No model id outside the stage config. Unit tests may replace the model port with a stub. The demo,
   the end-to-end test and the evaluation run never do, and no stub is importable from non-test code.
9. **Money.** Integer minor units and a currency code. Never a float.
10. **Tests.** Vitest, files named `*.test.ts` in `test/`. Tests that need AWS are named `*.integration.test.ts`
    and skip unless `BOSUN_INTEGRATION=1`; the end-to-end test (`demo/test/e2e.test.ts`) skips unless
    `BOSUN_E2E=1`. Say in the skip message what is needed.
11. **Comments and names.** Comments explain why. No dead code. No `TODO` without an item in `docs/BACKLOG.md`.
12. **Dependencies.** Do not add one without a reason recorded in `docs/DECISIONS.md`. `package-lock.json` is
    changed only by `npm install`.
13. **Infrastructure.** Everything in CDK. Least privilege: no `*` action or resource in a role we write, unless
    AWS requires it, with a comment saying why. Every resource is tagged through the app-level tags.
14. **Registry migrations expand, then contract.** A migration may add what the new image needs, but may not drop,
    rename or retype anything the previous image reads. That image keeps serving during a rolling deploy, and runs
    again after an image rollback. The contract step ships in a later release, once no deployed image reads the
    old shape, and carries a line `-- contract: <release that stopped reading the old shape>; <why it is safe>`.
    `services/control-plane/test/migration-rules.test.ts` refuses DROP COLUMN, DROP TABLE, RENAME COLUMN,
    RENAME TO and ALTER COLUMN … TYPE without it. Never edit a migration a stage has applied: its checksum is
    checked at start-up.
