# Bosun

A workflow operating system for governed AI agents on AWS. A company describes a task it repeats; Bosun turns it into
a versioned workflow, grounds it in the company's own context graph, compiles it into a durable state machine with
agents and tools, and runs it under policies that the agents cannot bypass.

The core idea: **agents propose, deterministic controls decide and execute.** Every tool call leaves the agent through
Amazon Bedrock AgentCore Gateway, where Policy in AgentCore (Cedar and Dogwood) decides it, and a gateway interceptor
with a ledger owns idempotency, approval tokens and limits that last across sessions.

[![Bosun workflow editor showing how a weight discrepancy triggers an investigation, fee review and booking correction](docs/images/manifest-workflow.png)](docs/images/manifest-workflow.png?raw=true)

*In this [freight workflow](workflows/manifest-discrepancy/README.md), an agent investigates weight discrepancies.
If policy blocks a fee or booking correction, the workflow asks a person to approve it. The screenshot uses preview data.*

> **Status (2026-12-16).** The Phase A implementation passes local checks. **Deployment and live validation are
> pending.** 2,238 Vitest cases and 12 architecture checks passed. The two Bedrock tests and demo E2E skipped.
> No AWS profile is configured. The account plan, service access and model calls remain unconfirmed. See
> [docs/BLOCKED.md](docs/BLOCKED.md) for the three steps that unblock it and [docs/VERIFICATION.md](docs/VERIFICATION.md)
> for exactly what has and has not been verified.

## Five-minute quickstart

Requirements: Node.js 24, npm 11. Docker is optional (images build in AWS CodeBuild).

```bash
make bootstrap
```

```bash
make verify
```

`make verify` runs lint, strict type checks, every unit, contract and policy test, the bundles and `cdk synth` with
cdk-nag. It needs no AWS account.

To look at the product without AWS, serve the web app against fixture data:

```bash
make preview
```

The architecture page works offline: open `demo/architecture/index.html` in a browser.

To deploy (needs credentials for the stage's account, see [docs/OPERATIONS.md](docs/OPERATIONS.md)):

```bash
make doctor STAGE=dev
```

```bash
make deploy STAGE=dev
```

```bash
make destroy STAGE=dev
```

## AWS architecture

[![Bosun on AWS with the control plane in the cell account, tenant workflows in the pool account and a sandbox for company systems](docs/images/aws-overview.png)](docs/images/aws-overview.png?raw=true)

[Open the full-size diagram](docs/images/aws-overview.png?raw=true) · [Read the system design](SYSTEM_DESIGN.md) ·
[Explore all five architecture views](demo/architecture/README.md)

<details>
<summary>Trace a workflow from the web app to a tool call</summary>

```mermaid
flowchart LR
  user[Business user] --> web[Web app<br/>CloudFront + S3]
  web --> cp[Control plane<br/>Fastify on Fargate<br/>Aurora PostgreSQL, RLS]
  cp -->|compiles and deploys| sfn[Step Functions<br/>one state machine per workflow version]
  sfn --> exec[Executor<br/>Lambda]
  exec -->|agent steps| host[Agent host<br/>Strands on AgentCore Runtime]
  exec -->|tool steps| gw[AgentCore Gateway<br/>Policy: Cedar + Dogwood]
  host -->|every tool call| gw
  gw --> icpt[Interceptors + ledger<br/>Lambda, DynamoDB]
  icpt --> tms[(Company systems<br/>sandbox TMS, Slack, mail)]
  host -->|MCP| ctx[AWS Context<br/>tenant context graph]
  exec -->|models| br[Amazon Bedrock<br/>Claude Sonnet 5.5, Haiku 5.5]
  host --> br
  sfn -. approvals .-> cp
```

</details>

- **Control plane** (cell account): registry, compiler, deployer, approvals inbox, run projector.
- **Data plane** (pool account, eight tenants per account): one gateway, policy engine, interceptor pair, agent
  runtime and context graph per tenant environment (`test`, `prod`).
- **Durable execution**: Step Functions Standard compiled from the workflow spec; every side-effecting call carries a
  platform-derived idempotency key and a ledger entry, so a crash or a lost response never repeats an effect.
- **Models**: pinned in `infra/lib/config.ts` only; each model is the other's fallback.

See [implementation decisions](docs/DECISIONS.md) for the trade-offs behind this design.

## Repository map

| Path | What it holds |
|---|---|
| `libs/contracts` | Every shared schema and type (Zod) |
| `libs/core` | Pure logic, no I/O: workflow compiler, ledger protocol, rules, prompts, cost |
| `libs/policy-kit` | Cedar and Dogwood evaluation |
| `services/control-plane` | Fastify API, registry with row-level security, deployer, approvals, projector |
| `services/executor` | Step Functions step handler |
| `services/interceptor` | Gateway request and response interceptors, idempotency ledger |
| `services/sandbox-tms` | The demo's system of record (a real running service, seeded) |
| `agents/host` | Generic Strands agent host for AgentCore Runtime |
| `agents/sops` | Agent SOPs |
| `policies/` | The freight policy pack (Cedar and Dogwood) with allow and deny tests |
| `workflows/` | Workflow specs (the reference workflow: manifest discrepancy) |
| `context/` | Ontology and context source configuration |
| `evals/` | Evaluation sets and harness |
| `infra/` | AWS CDK app: nine stacks per stage |
| `web/` | React app; design tokens in `web/DESIGN.md` |
| `demo/` | Seed, demo runner, architecture page |
| `scripts/` | Deploy, destroy, doctor, secret scan |
| `docs/` | Operations, security, demo runbook, verification, decisions, backlog |

## Documents

[Operations](docs/OPERATIONS.md) · [Security](docs/SECURITY.md) · [Demo runbook](docs/DEMO_RUNBOOK.md) ·
[Verification](docs/VERIFICATION.md) · [Environment](docs/ENVIRONMENT.md) · [Decisions](docs/DECISIONS.md) ·
[Implementation plan](docs/IMPLEMENTATION_PLAN.md) · [Backlog](docs/BACKLOG.md) · [Blocked](docs/BLOCKED.md) ·
[Migration from the POC](docs/MIGRATION_FROM_POC.md) · [Handoff](docs/HANDOFF.md) · [Contributing](docs/CONTRIBUTING.md)

The earlier proof of concept is preserved at git tag `poc-final` and branch `archive/poc`.
