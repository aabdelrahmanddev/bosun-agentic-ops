# Bosun (workflow operating system for governed AI agents): working notes for Claude

Self-service platform that automates a company's repeated tasks with governed AI agents on AWS. Core idea:
**agents propose, deterministic controls decide and execute**. Enforcement is outside the agent, at AgentCore
Gateway with Policy in AgentCore; a gateway interceptor with a ledger owns idempotency, approval tokens and durable
limits. The design is `SYSTEM_DESIGN.md`; decisions taken while building are in `docs/DECISIONS.md`. The earlier
proof of concept is at git tag `poc-final`.

## Layout
- `libs/contracts`: every shared schema and type. `libs/core`: pure logic, no I/O. `libs/policy-kit`: Cedar and
  Dogwood evaluation.
- `services/control-plane`: Fastify API, registry on Postgres with row-level security, compiler, deployer,
  approvals, run projector. `services/executor`: Step Functions step handlers. `services/interceptor`: gateway
  interceptors and ledger. `services/sandbox-tms`: the demo's system of record.
- `agents/host`: generic Strands agent host for AgentCore Runtime; `agents/sops`: Agent SOPs.
- `policies/`: the freight pack (Cedar and Dogwood) with allow and deny tests. `workflows/`: Workflow Specs.
  `context/`: ontology and source configuration. `evals/`: evaluation sets and harness.
- `infra/`: AWS CDK. `web/`: React app. `demo/`: seed, runner, architecture page. `scripts/`: tooling.

## Commands (from the repository root)
- `make verify`: lint, types, tests, build, `cdk synth`. Needs no AWS.
- `npx vitest run --project @bosun/<name>`: tests of one workspace. `npx tsc -p <workspace>/tsconfig.json`.
- `make deploy STAGE=dev`, `make destroy STAGE=dev`, `make demo`: need AWS credentials; ask first.

## Invariants (change one only with an entry in `docs/DECISIONS.md`)
- Every tool call goes through the gateway. No component holds a credential for a tenant system.
- Any error on a decision path is a deny. Each enforcement point's fail-closed choice is in the design, §10.2.
- Approvals bind to the action hash. Changing what is hashed is a security change.
- Every side-effecting call has a platform-derived idempotency key and a ledger entry; never retry a write blind.
- Tenant identity comes from deployer-set infrastructure or a verified token, never from a body or a model.
- `libs/core` stays free of I/O. No model stub is importable from non-test code.
- Money is integer minor units. Model ids live only in `infra/lib/config.ts`.

Rules for changes: `docs/CONTRIBUTING.md`. Status claims about AWS services carry their evidence and a date.
