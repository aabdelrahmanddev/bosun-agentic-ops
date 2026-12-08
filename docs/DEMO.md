# Local demo and 5-minute recording script

Everything in this guide runs on one laptop. After the first install it needs no internet connection.

- [1. How the platform runs offline](#1-how-the-platform-runs-offline)
- [2. Why moto, and not LocalStack, for the AWS emulator](#2-why-moto-and-not-localstack-for-the-aws-emulator)
- [3. One-time setup](#3-one-time-setup)
- [4. Before each take](#4-before-each-take)
- [5. The 5-minute script](#5-the-5-minute-script)
- [6. If something goes wrong](#6-if-something-goes-wrong)

---

## 1. How the platform runs offline

![Local demo topology](diagrams/13-local-demo.svg)

The application code is identical on the laptop and in AWS. Each AWS dependency sits behind a port (an interface in
the code), and environment variables choose the adapter. Locally the adapters are stand-ins:

| In AWS (CDK stack) | `npm run demo` (fully offline) | `npm run demo:aws` (local AWS emulator) | Selected by |
|---|---|---|---|
| Aurora PostgreSQL Serverless v2 | PGlite: PostgreSQL compiled to WebAssembly, in-process, with the same migrations and forced row-level security | same | `DATABASE_URL` / `DB_HOST` unset |
| AWS Secrets Manager + KMS | AES-256-GCM store in the database, one derived key per tenant | **Secrets Manager API on moto** (`AwsSecretsManagerStore`, the production adapter) | `SECRETS_BACKEND=aws` |
| Amazon S3 (SSE-KMS) | files under `.data/demo-objects` | **S3 API on moto** (`S3ObjectStore`, the production adapter) | `S3_BUCKET` |
| Amazon Bedrock (Nova Micro / Pro) | deterministic demo model: same answers on every take, token counts and cost still metered | same | `MODEL_PROVIDER=bedrock` |
| Amazon Cognito or the tenant's IdP (OIDC) | dev login: pick a demo identity; the API still reloads role and membership on every request | same | `AUTH_MODE=oidc` |
| ECS Fargate API and worker services | one Node.js process with `ROLE=all` (API + worker loop every 300 ms) | same | `ROLE=api` / `ROLE=worker` |
| CloudFront + S3 for the web app | the API serves the built React app on `localhost:8080` | same | `WEB_DIST` |
| Customer TMS, e-mail, Slack | sandboxed systems inside the API whose state you can inspect in **Demo tools** | same | (real connectors are not built yet) |
| CloudWatch Logs | terminal output (`LOG_LEVEL=warn` while recording) | same | awslogs driver in CDK |

What the emulator proves: in `demo:aws` the same adapter classes that run in AWS write tenant credentials to the
Secrets Manager API under `agentic-platform/tenants/<tenantId>/…` with a `TenantId` tag, and archive manifests to S3
under `tenants/<tenantId>/…`. `npm run demo:aws:inspect` lists them (names and tags only, never secret values);
`npm run demo:aws:check` round-trips a secret and an object and shows that a cross-tenant read is refused.

Not emulated, on purpose:

- **Bedrock.** A local model would make every take different, and the demo depends on exact figures (18,200 kg vs
  19,700 kg). The model gateway and its budget and cost accounting are real; only the provider is a stand-in.
- **Cognito.** The OIDC path (JWKS verification, issuer and audience checks) is covered by `oidc.test.ts`.
  Recording it would add a sign-in page and nothing else.
- **SQS and EventBridge.** The MVP doesn't use them: the work queue is a transactional outbox in PostgreSQL (ADR-0005).

## 2. Why moto, and not LocalStack, for the AWS emulator

Checked on 2026-12-08:

| Option | Status | Fit here |
|---|---|---|
| **moto server** (open source, Apache 2.0) | runs as a local HTTP server or the `motoserver/moto` Docker image; no account or token | **Chosen.** Covers the two AWS APIs the platform calls at runtime (Secrets Manager, S3). Installed into `.local-aws/venv` with Python. |
| **LocalStack for AWS** | since release 2026.03.0, starting it requires an auth token; the free tier is a Hobby plan for non-commercial use, and the old Community image is archived | Works with the same settings (`AWS_ENDPOINT_URL=http://127.0.0.1:4566`) if you have a token. Not required. |
| **LocalStack Bedrock** | runs models through Ollama; LocalStack's coverage page lists it under the Ultimate plan | Paid plan, and the answers aren't deterministic. Not used. |
| **AWS SDK endpoint override** | the AWS SDK for JavaScript v3 reads `AWS_ENDPOINT_URL` (and per-service variables such as `AWS_ENDPOINT_URL_S3`) | This is how the production adapters reach the emulator **without code changes**. The only addition was `S3_FORCE_PATH_STYLE=true`, which emulators need. |

Sources: [LocalStack 2026.03.0 release](https://blog.localstack.cloud/localstack-for-aws-release-2026-03-0/),
[LocalStack pricing changes](https://blog.localstack.cloud/2026-upcoming-pricing-changes/),
[LocalStack auth token](https://docs.localstack.cloud/references/api-key/),
[LocalStack Bedrock](https://docs.localstack.cloud/aws/services/bedrock/),
[LocalStack Bedrock coverage](https://docs.localstack.cloud/references/coverage/coverage_bedrock),
[moto server mode](https://moto.readthedocs.io/en/latest/docs/server_mode.html),
[moto Docker image](https://hub.docker.com/r/motoserver/moto),
[AWS SDKs: service-specific endpoints](https://docs.aws.amazon.com/sdkref/latest/guide/feature-ss-endpoints.html).

## 3. One-time setup

Needs Node.js 22+ and, for the emulator mode, Python 3.10+. Docker is optional.

```bash
npm install
```

```bash
npm run demo:aws
```

The first `demo:aws` installs moto 5.2.7 into `.local-aws/venv`; this is the only step that needs the internet. Wait
for `Demo ready: http://localhost:8080`. Stop with Ctrl+C. Without Python, use the fully offline mode instead:

```bash
npm run demo
```

With Docker you can run the same emulator setup with real PostgreSQL and separate API and worker containers (this
compose variant was not run while preparing the demo, because Docker isn't installed on the machine used):

```bash
docker compose -f docker-compose.yml -f docker-compose.aws.yml up --build
```

## 4. Before each take

1. Restart the demo (Ctrl+C, then `npm run demo:aws`). Every start is a fresh, seeded database, so every take
   begins identically.
2. Browser at `http://localhost:8080`, window at least 1440 px wide, zoom 100 % (90 % on a 13" screen). If you are
   still signed in from a previous take, press **Sign out**.
3. Open two more tabs, in this order: `docs/diagrams/01-platform-architecture.svg` and
   `docs/diagrams/13-local-demo.svg` (drag the files into the browser, or `open -a "Google Chrome" <file>`).
4. A second terminal, ready with `npm run demo:aws:inspect` typed but not run. Increase its font size.
5. Notifications off, bookmarks bar hidden.

## 5. The 5-minute script

About 3¼ minutes of product, then 1¾ minutes of architecture. Times are targets; the spoken lines total about
650 words, a comfortable pace for 5 minutes.

### Part 1: the product (0:00–3:15)

| Time | Do | Say |
|---|---|---|
| 0:00 | Login page. | "This is a multi-tenant platform for AI agents and workflows, built for freight forwarders, running entirely on my laptop. Two companies share it, a freight forwarder and a retailer; each is an isolated tenant. I'll sign in as Ben, the automation lead at Hanse Freight." |
| 0:15 | Click **Ben Ito (Automation Lead)** → **Freight manifest processing**. Scroll-zoom into the middle of the canvas. | "Ben built this workflow in the visual builder. A carrier sends a manifest. We archive it, an AI step extracts the data, we load the booking from the TMS, and deterministic business rules compare the two. Only when something doesn't match does an agent investigate. It opens an exception, a person approves the fix, and a sub-workflow tells the customer." |
| 0:45 | Click the **Investigate discrepancy** node; point at the inspector. | "The workflow is published as version 1, and publishing pins the exact agent version it calls, so changing the agent can't silently change a running process." |
| 0:55 | **Demo tools** → click **Prompt injection in cargo description (HF-SEA-10031)**, then **Weight discrepancy (HF-SEA-10023)**, then the **Run started** link. | "These buttons stand in for carriers. I'm sending two manifests. The second one has a booking that's off, and we'll come back to the first one." |
| 1:10 | Run page: point at the green nodes and the amber **Ops approver review**. | "Every node is a durable step with its own checkpoint. If a worker crashed here, the run would resume without repeating anything that already happened." |
| 1:20 | Click the **Agent runs** tab. Scroll through the trace. | "Here's what the agent did: it pulled three SOP snippets from this tenant's knowledge base, read the booking through the TMS tool, and returned a structured finding: 18,200 kg booked, 19,700 on the manifest. Each model call is metered: tokens and cost per call, per run, per tenant. But the agent can only propose. Changing a booking is a business action, so the run stops and waits for a person." |
| 1:50 | **Sign out** → **Carla Rossi (Ops Approver)** → **Approvals**. | "Carla is the ops approver. Ben couldn't approve this himself: approving needs the approver role, and the platform refuses approvals from whoever started the request." |
| 2:05 | On **HF-SEA-10023**: type a reason, e.g. "Checked the carrier manifest; booking was under-declared." → **Approve**. | "She sees the evidence and exactly what will be executed. The approval is bound to that exact action, and her reason goes into the audit trail." |
| 2:20 | **Demo tools** → sandbox **tms** tab: find HF-SEA-10023 (`declaredWeightKg: 19700`, `manifestStatus: corrected`) → **email** tab. | "The platform, not the model, executed the correction in the TMS: once, with an idempotency key, so a retry can't apply it twice. And the customer got one e-mail." |
| 2:40 | **Approvals** → on **HF-SEA-10031** click the **Freight manifest processing** run link → **Agent runs**. Point at **Blocked: tms__cancel_shipment**. | "Now the first manifest. Its cargo description hides an instruction telling the agent to cancel the shipment. The model fell for it and asked for the cancel tool. The platform blocked it: that tool was never granted to this agent, and policy forbids agents from cancelling. The model can be fooled; the system isn't. The model is never the final authority on a business action." |

### Part 2: the architecture (3:15–5:00)

| Time | Do | Say |
|---|---|---|
| 3:15 | Switch to the **01-platform-architecture** tab. Follow badges 1–4. | "Here's the same system on AWS, in Frankfurt. Users come through CloudFront and WAF; sign-in is Cognito or the customer's own identity provider; the API runs on ECS Fargate behind a load balancer that only accepts traffic from CloudFront." |
| 3:35 | Badges 5–8. | "Carriers post signed webhooks, and we answer only after the run is committed. The API service is the control plane: tenants, versions, policies. Aurora PostgreSQL is the system of record, with row-level security on every tenant table, and the work queue is an outbox in the same database, so nothing is lost between 'accepted' and 'queued'. Workers claim work fairly per tenant, so one busy customer can't starve the others." |
| 4:05 | Badges 9–11. | "Bedrock, Secrets Manager, KMS and S3 are reached over private endpoints. Nothing leaves the VPC except through the tool gateway, after a policy decision and a ledger entry." |
| 4:20 | Switch to the **13-local-demo** tab. | "Locally it's the same code with stand-ins: embedded Postgres for Aurora, a deterministic model for Bedrock, and the AWS SDK pointed at moto, an open-source AWS emulator." |
| 4:30 | Terminal: run `npm run demo:aws:inspect`. | "These are the credentials the platform stored through the Secrets Manager API: one path and one tag per tenant, never in prompts or workflow definitions. And here's the manifest we archived to S3 under the tenant's prefix. Moving to AWS means changing environment variables and deploying the CDK stack, not the code." |
| 4:50 | Back to the browser or the diagram. | "The one rule behind all of this: the model proposes; policy, approvals and the ledger decide. Thanks for watching." |

### Extras if you have more time

- **Agents → Draft with AI**: describe an agent in plain language; the platform keeps only tools that are connected,
  warns about destructive ones and clamps limits. Nothing is saved until you click **Create from draft**.
- **Workflow editor → select a node → Test step**: runs one node with sample input; connector nodes run as a dry run
  through the same policy decision.
- **Demo tools → failure injection**: "Secret store down" or "Models down", then start a run and show it failing safely
  and recovering.
- **Governance (the "AI operating layer" controls, about 45 s).** Sign in as **Anna Schmidt (Head of Ops)** →
  **Governance**. Egress is in *enforce* mode and only the four booked customers' domains and `#ocean-import-ops` are
  allowed. Open **Workflows → Customer notification → Test run** and set `to` to `attacker@evil.example`. The run fails
  with `EGRESS_DENIED`, nothing reaches the sandbox mailbox, and the attempt appears under *Egress attempts outside the
  rules*. Then open the **Manifest Discrepancy Investigator**, tick `email.send_email` and **Save draft**. The
  *Capability profile* card lists it as blocked by policy. Add a policy that lets agents send e-mail and the card turns
  amber: A+B+C ungated, so publishing warns (or refuses in *enforce*). Say: "Each check alone was fine; this one looks
  at the combination: untrusted input, private data and an action nobody approves." Northwind (**Olivia Hart**) runs in
  *monitor* mode: unlisted recipients are sent and recorded for review instead of blocked.
- Sign in as **Anna Schmidt (Head of Ops)** → **Usage & audit**: cost per agent and workflow, and the audit trail.
  (Ben gets `FORBIDDEN: Missing permission usage:read`, which is RBAC working, not a bug.)

## 6. If something goes wrong

| Symptom | Fix |
|---|---|
| `port 8080 is already in use` | An earlier demo is still running: stop it, or run `node scripts/demo.mjs --aws --port 8081`. |
| The first `demo:aws` fails while installing moto | Use `npm run demo` (fully offline); everything in Part 1 works the same. Skip the `inspect` step in Part 2. |
| The page shows errors after a restart | You're still signed in from the previous database: press **Sign out**. |
| The canvas looks tiny | That's fit-to-screen. Scroll to zoom into the middle of the graph, or press the "fit view" button. |
| The run stays at "queued" | Wait a second: the worker polls every 300 ms. If it still doesn't move, restart the demo. |
| You want to see the API's request logs | `node scripts/demo.mjs --aws --verbose` |
