# Bosun — governed agentic operations platform

> *A ship's bosun directs the crew's work under the captain's orders.* Here AI agents do the work, and deterministic
> controls give the orders.

An enterprise, multi-tenant **AI agent and workflow automation platform** on AWS, with freight forwarding as the
primary vertical. AI agents read manifests, emails and SOPs and *propose* actions; deterministic controls (Cedar
policies, human approvals bound to the exact action, an idempotency ledger) *decide and execute* them.

- **Backend:** Node.js 24 / TypeScript, Fastify, PostgreSQL with row-level security (PGlite locally, Aurora on AWS),
  own durable workflow engine, agent harness, model gateway (Amazon Bedrock), tool gateway with Cedar.
- **Frontend:** React 19 + React Flow (visual workflow editor, agent builder, runs, approvals, governance).
- **Infrastructure:** AWS CDK: CloudFront, ALB, ECS Fargate (API + worker, ARM64), Aurora PostgreSQL Serverless v2,
  S3, KMS, Secrets Manager, Cognito, CloudWatch.
- **Demos:** freight manifest verification with an investigating agent, and email-to-ticket with a policy-gated refund.
- **Governance layer:** tenant egress rules on every run-time destination, a Rule of Two check when agents are
  published, budgets per tenant, workspace and run, and a review report: the "AI operating layer" controls compared in
  [docs/research/ai-operating-layer.md](docs/research/ai-operating-layer.md).
- **Tests:** 144 automated tests (unit, integration, API, workflow, agent runtime, tenant isolation, authorization,
  OIDC, failure, concurrency, governance controls, migrations, CDK assertions).

**Start here:** [docs/walkthrough.html](docs/walkthrough.html), a one-page tour of the architecture, the proof of concept
and the code (open it locally in a browser).

![Platform architecture on AWS](docs/diagrams/01-platform-architecture.svg)

Thirteen AWS-style architecture diagrams (official AWS Architecture Icons, AWS group conventions, numbered flows) are in
[docs/diagrams/](docs/diagrams/README.md): platform, accounts and network, deployment pipeline, tenant isolation,
identity and authorization, observability, control vs application plane, agent execution, workflow execution,
integration execution, data and context flow, ownership boundaries, and the local demo setup.

Logical view:

```mermaid
flowchart LR
  U[Users] --> CF[CloudFront] --> ALB --> API[API service]
  X[Carrier / mail] -->|signed webhook| CF
  API -->|run + work item, 1 tx| DB[(Aurora PostgreSQL + RLS)]
  W[Worker service] --> DB
  W --> H[Agent harness] --> MG[Model gateway] --> BR[Bedrock]
  H --> TG[Tool gateway: Cedar PDP · approvals · ledger]
  W --> TG --> SYS[TMS · email · CRM · billing]
  TG --> SM[(Secrets Manager)]
```

## Quick start (no AWS, no Docker)

```bash
npm install
```

```bash
npm run demo
```

`npm run demo` builds the web app and starts a fresh, seeded instance on http://localhost:8080, fully offline.
`npm run demo:aws` runs the same app with Secrets Manager and S3 calls going to a local AWS emulator (moto server).
**[docs/DEMO.md](docs/DEMO.md)** explains how everything runs locally and contains the 5-minute presentation script.

Both use cases through the HTTP API, one step per Enter, in a second terminal while the demo runs:

```bash
npm run demo:api
```

Open http://localhost:8080 and pick a demo identity:

- **Ben Ito** (automation lead): Workflows → *Freight manifest processing* → ▶ Test run → *Weight discrepancy*.
- **Carla Rossi** (approver): Approvals → approve → the run corrects the booking and notifies the customer.
- **Northwind / Rita and Frank**: refund approvals with per-person limits.
- **Demo tools**: inject faults (models down, policy store down, secret store down), inspect sandbox systems.
- **Agents → New agent → Draft with AI**: describe the job; the platform validates the proposed configuration.
- **Workflow editor → select a node → Test step**: run one node on sample data (connector nodes are a dry run).

```bash
npm test
```

With PostgreSQL and separate API/worker processes:

```bash
docker compose up --build
```

## Deliverables

| # | Deliverable | Document |
|---|---|---|
| D1 | Business and product research (Zauber, Langdock, n8n, competitors, personas, requirements, journeys) | [docs/01-business-and-product-research.md](docs/01-business-and-product-research.md) |
| D2 | AWS architecture research (re:Invent 2026, maturity/Region matrix as of 2026-12-07, Well-Architected, SaaS Lens, service selection) | [docs/02-aws-architecture-research.md](docs/02-aws-architecture-research.md) |
| D3 | System design (12 AWS architecture diagrams, component catalogue, planes, multi-tenancy incl. context propagation, noisy neighbours and lifecycle, workflow engine comparison and capability matrix, node catalogue, agent builder and lifecycle, integrations, 16 sequence diagrams, ER diagram, API, event contracts, ownership matrix with reasoning, failure boundaries per dependency, deployment, context and memory, security, reliability, scalability, observability, cost, governance controls) | [docs/03-system-design.md](docs/03-system-design.md) |
| D4 | Working proof of concept (how to run, demos, feature checklist, test results, limitations) | [docs/04-proof-of-concept.md](docs/04-proof-of-concept.md) |
| D5 | Engineering documentation (40 ADRs + 6 boundary ADRs mapped to the brief's 20 required topics, responsibility matrix, trade-offs, security review, operations, roadmap Phases 1–4 with ownership evolution and exit criteria, cost analysis) | [docs/05-engineering-documentation.md](docs/05-engineering-documentation.md), [docs/adr/](docs/adr/README.md) |
| D6 | Interview preparation | [docs/06-interview-preparation.md](docs/06-interview-preparation.md) |
| — | API reference · Deployment guide · Research notes with sources | [docs/API.md](docs/API.md) · [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) · [docs/research/](docs/research/) |
| — | "AI operating layer" comparison (Coder, Meta's Rule of Two, MCP and AI gateways) and what it changed | [docs/research/ai-operating-layer.md](docs/research/ai-operating-layer.md) |

## Repository layout

```
packages/core    pure domain logic (tenancy, Cedar PDP, workflow compiler/scheduler, agent harness, gateways)
packages/api     API + worker (Fastify, Postgres/RLS, durable engine, connectors, Bedrock, CLIs: migrate/seed/provision)
packages/web     React + React Flow SPA
packages/infra   AWS CDK app + assertion tests
db/migrations    SQL schema and row-level security
docs/            deliverables, ADRs, API, deployment, research, AWS architecture diagrams (docs/diagrams)
```

## Commands

| Command | What it does |
|---|---|
| `npm run demo` | build the web app, start a fresh seeded instance on :8080, fully offline ([docs/DEMO.md](docs/DEMO.md)) |
| `npm run demo:aws` | same, with Secrets Manager and S3 on a local AWS emulator (moto, installed on first run) |
| `npm run demo:aws:inspect` | list what the platform stored in the emulated Secrets Manager and S3 (names and tags only) |
| `npm run dev:api` | API + worker + seeded demo tenants on :8080 (serves the built web app; watches for changes) |
| `npm run dev:web` | Vite dev server on :5173 (proxies to :8080) |
| `npm test` | all tests (Vitest) |
| `npm run typecheck` | TypeScript across all packages |
| `npm run build` | API bundle (esbuild) and web build (Vite) |
| `npm run synth` | `cdk synth` for the infrastructure |
| `npm run db:migrate` / `npm run db:seed` | migrations / demo seed against `DATABASE_URL` |

Configuration: [.env.example](.env.example).

## Honest status

Built and tested locally (PGlite and the deterministic demo model); `cdk synth` and CDK assertion tests pass; the UI
flow for demo 1 was exercised in a browser. **Not yet deployed to a real AWS account, not load-tested, connectors are
sandboxes.** Full list: [docs/04-proof-of-concept.md §8](docs/04-proof-of-concept.md#8-limitations-honest-list).
AWS service maturity and pricing statements are labelled by evidence (verified on an AWS page, prior knowledge, or not
stated) as of 2026-12-07.
