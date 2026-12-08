# Local demo and 5-minute recording script

Everything in this guide runs on one laptop. After the first install it needs no internet connection.

- [1. How the platform runs offline](#1-how-the-platform-runs-offline)
- [2. Why moto, and not LocalStack, for the AWS emulator](#2-why-moto-and-not-localstack-for-the-aws-emulator)
- [3. One-time setup](#3-one-time-setup)
- [4. Before each take](#4-before-each-take)
- [5. The 5-minute script](#5-the-5-minute-script)
- [6. If something goes wrong](#6-if-something-goes-wrong)
- [7. Alternative: the same story through the UI](#7-alternative-the-same-story-through-the-ui)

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

1. Terminal 1: restart the instance (Ctrl+C, then `npm run demo`, or `npm run demo:aws` to show the emulator). Every
   start is a fresh, seeded database, so every take begins identically. Wait for `listening on :8080`.
2. Terminal 2, large font (at least 18 pt), about 110 columns wide, with `npm run demo:api` typed but not run. It
   waits for the server, then pauses before each step: **press Enter to advance**. Rehearse with
   `npm run demo:api -- --auto` (runs all 11 steps in about 5 seconds; restart terminal 1 afterwards).
3. Browser tab: `docs/walkthrough.html` (open the file directly), scrolled to the top. Its section links are the
   architecture stops in Part 2.
4. Optional third tab: `http://localhost:8080` signed in as Anna, in case someone asks to see the UI.
5. Notifications off, bookmarks bar hidden.

## 5. The 5-minute script

Everything in Part 1 goes through the public HTTP API, as a carrier, a mailbox and two human approvers would use it:
signed webhooks, bearer tokens, JSON. The terminal shows each request (method and path) and the fields that matter.
About 3¼ minutes of capability, then 1¾ minutes of system design.

### Part 1: both use cases through the API (0:00–3:15)

| Time | Step (Enter) | What the terminal shows | Say |
|---|---|---|---|
| 0:00 | start | `Bosun API demo · auth dev · model demo · readyz 200` | "Bosun is a multi-tenant platform where AI agents automate operations work. The rule is simple: agents propose, deterministic controls decide and execute. Everything you'll see goes through the HTTP API, with two companies isolated on one instance." |
| 0:12 | **1** Issue endpoint | rotate → endpoint URL, `whsec_…` shown once | "Hanse is a freight forwarder. Its owner issues a webhook endpoint for a carrier. The signing secret is shown once; the platform keeps it only in the secret store, under the tenant's path." |
| 0:25 | **2** Carrier posts | `202 {runId}`, replay `409`, forged `401` | "The carrier posts a manifest, signed with HMAC over the timestamp and raw body. We answer 202 only after the run is committed. The same delivery again is a replay: 409. A forged signature: 401." |
| 0:45 | **3** Durable run | node line, `waiting`, 19,700 kg, agent recommendation, SOPs, `tms.get_shipment` | "The workflow extracted the manifest, compared it with the booking and found 19,700 kilos against 18,200 booked. An agent investigated: it read three of this tenant's SOPs, looked up the booking through a read-only tool, and recommends updating it. Each node is a checkpoint, and the versions are pinned. The booking itself is untouched: the run is parked for a human." |
| 1:15 | **4** Prompt injection | `agent tried: tms__cancel_shipment → blocked`, shipment still `booked` | "This manifest hides an instruction in the cargo description: cancel the shipment. The agent fell for it; it doesn't matter. Cancel isn't a tool this agent was granted, so the call never exists. Containment by construction, not detection." |
| 1:35 | **5** Approval | viewer `403`, approver `approved` | "A viewer can't approve. Carla, the ops approver, can, with a reason. She approves exactly the action shown; the approval is bound to a hash of it." |
| 1:50 | **6** Executed once | TMS 19,700 kg `corrected`, e-mail to customer, decide again `409`, run cost | "The platform, not the model, applied the correction and notified the customer through a reusable sub-workflow. Deciding again is a conflict: the idempotency ledger guarantees once. And we know what the run cost." |
| 2:05 | **7** E-mail arrives | node line, `refund_request`, extracted order and amount | "Second tenant: Northwind, a retailer. A customer e-mails support asking for a 240-euro refund. The workflow classifies it, extracts the order and amount, and hands it to a triage agent." |
| 2:20 | **8** Policy gate | `policy_gate / Agent`, `billing.issue_refund {…24000}`, two policy reasons | "The agent proposed the refund. Cedar policy said: needs approval, for two reasons you can read here. The approval holds the exact call: change the amount or the customer and it's void." |
| 2:35 | **9** ABAC approve | `executed`, refund 240 EUR, ticket, reply | "Rita, the team lead, may approve up to 500 euros: that's an attribute, not a role. She approves; the refund is issued once, a ticket opened, the customer answered." |
| 2:50 | **10** 7,500 EUR | `billing.issue_refund → deny`, refunds still 1, pending 0 | "A 7,500-euro refund is denied outright by policy. No approval is even offered: some actions aren't delegable." |
| 3:00 | **11** Isolation, cost | cross-tenant `404`, header switch `403`, usage and budget | "Northwind's token can't see Hanse's run: 404, enforced by row-level security in Postgres, not by application code. Switching tenant by header is refused. And every model and tool call is metered against budgets." |

### Part 2: the system design (3:15–5:00)

Switch to the browser tab with `docs/walkthrough.html`. Use its section links.

| Time | Show | Say |
|---|---|---|
| 3:15 | Top of the page: the route map | "This is the one path every side effect takes. Agents, workflows and external agents all ask the tool gateway. Policy, egress rules, the bound approval and the ledger reservation can each stop the call. None of them is a model, and if any of them is unavailable, nothing is sent." |
| 3:40 | **Architecture** | "On AWS it's one modular monolith in two ECS Fargate services, an API and a worker, scaled separately. Aurora PostgreSQL is the single system of record: tenant data, workflow state, the work queue as a transactional outbox, the ledger and the audit trail. Bedrock for models, in EU Regions only." |
| 4:05 | **Tenancy** | "Isolation is in the database. Every tenant query runs as a restricted role with the tenant id set; row-level security filters every row. The few cross-tenant paths, like claiming queue work, run as a separate system role and are listed one by one in the design." |
| 4:25 | **Workflow engine** | "We built a small durable engine on Postgres instead of Step Functions or Temporal: fair claiming per tenant, leases with fencing, a checkpoint before every side effect. That's why a crashed worker resumes without repeating anything." |
| 4:45 | **Status** | "It's tested, 144 automated tests including cross-tenant ones, and synthesizes to CloudFormation, but it isn't deployed or load-tested yet; those are the next steps. The one idea to remember: the model proposes; policy, approvals and the ledger decide." |

If the time is short, drop step 10 and the Tenancy stop; each saves about 15 seconds.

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
| `demo failed: … 404` or a step finds nothing | The instance isn't fresh (an earlier take used it): restart terminal 1, then run `npm run demo:api` again. |
| You need another port | `node scripts/demo.mjs --port 8081` and `npm run demo:api -- --base http://localhost:8081`. |
| You want only one use case | `npm run demo:api -- --only manifest` or `--only email`. |
| `port 8080 is already in use` | An earlier demo is still running: stop it, or run `node scripts/demo.mjs --aws --port 8081`. |
| The first `demo:aws` fails while installing moto | Use `npm run demo` (fully offline); everything in the script works the same. |
| The page shows errors after a restart | You're still signed in from the previous database: press **Sign out**. |
| The canvas looks tiny | That's fit-to-screen. Scroll to zoom into the middle of the graph, or press the "fit view" button. |
| The run stays at "queued" | Wait a second: the worker polls every 300 ms. If it still doesn't move, restart the demo. |
| You want to see the API's request logs | `node scripts/demo.mjs --aws --verbose` |

## 7. Alternative: the same story through the UI

The previous recording script clicked through the web app instead of the API. It still works with `npm run demo:aws`
(sign out between identities; the diagrams are in `docs/diagrams/`).

### UI part 1: the product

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

### UI part 2: the architecture

| Time | Do | Say |
|---|---|---|
| 3:15 | Switch to the **01-platform-architecture** tab. Follow badges 1–4. | "Here's the same system on AWS, in Frankfurt. Users come through CloudFront and WAF; sign-in is Cognito or the customer's own identity provider; the API runs on ECS Fargate behind a load balancer that only accepts traffic from CloudFront." |
| 3:35 | Badges 5–8. | "Carriers post signed webhooks, and we answer only after the run is committed. The API service is the control plane: tenants, versions, policies. Aurora PostgreSQL is the system of record, with row-level security on every tenant table, and the work queue is an outbox in the same database, so nothing is lost between 'accepted' and 'queued'. Workers claim work fairly per tenant, so one busy customer can't starve the others." |
| 4:05 | Badges 9–11. | "Bedrock, Secrets Manager, KMS and S3 are reached over private endpoints. Nothing leaves the VPC except through the tool gateway, after a policy decision and a ledger entry." |
| 4:20 | Switch to the **13-local-demo** tab. | "Locally it's the same code with stand-ins: embedded Postgres for Aurora, a deterministic model for Bedrock, and the AWS SDK pointed at moto, an open-source AWS emulator." |
| 4:30 | Terminal: run `npm run demo:aws:inspect`. | "These are the credentials the platform stored through the Secrets Manager API: one path and one tag per tenant, never in prompts or workflow definitions. And here's the manifest we archived to S3 under the tenant's prefix. Moving to AWS means changing environment variables and deploying the CDK stack, not the code." |
| 4:50 | Back to the browser or the diagram. | "The one rule behind all of this: the model proposes; policy, approvals and the ledger decide. Thanks for watching." |
