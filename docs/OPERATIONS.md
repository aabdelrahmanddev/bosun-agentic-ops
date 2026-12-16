# Operations

How to deploy, roll back, watch and tear down a Bosun stage, and what it costs. Everything here runs from the
repository root. Commands that touch AWS need credentials for the stage's account (`docs/ENVIRONMENT.md`).

Last updated: 2026-12-14. Nothing in this document has been run against AWS yet (`docs/BLOCKED.md`, B-01).

## Stages

| Stage | Accounts | Purpose | Shape |
|---|---|---|---|
| `dev` | one account for cell, pool and sandbox (D-008) | Build, integration and end-to-end tests | Databases pause when idle |
| `demo` | cell, pool and sandbox may be separate accounts | The live demo | Databases never pause; deploy for a session, destroy after |

Both stages run in us-east-1 with the same nine stacks:

| Order | Stack | Account | Holds |
|---|---|---|---|
| 1 | `Bosun-<stage>-Guardrails` | each | The monthly budget and its alerts, before anything can cost money |
| 2 | `Bosun-<stage>-Build` | cell | CodeBuild project and ECR repositories for the two images (D-016) |
| 3 | `Bosun-<stage>-Cell` | cell | VPC, control plane on Fargate, registry (Aurora PostgreSQL), Cognito, queues, alarms, dashboard |
| 4 | `Bosun-<stage>-Web` | cell | CloudFront and the web app bucket |
| 5 | `Bosun-<stage>-Pool` | pool | Executor, ledgers, step stores, data and audit bucket (Object Lock), run event bus, Guardrail |
| 6 | `Bosun-<stage>-Sandbox` | sandbox | Sandbox TMS (Lambda, Aurora with the Data API) and its identity provider |
| 7–9 | `Bosun-<stage>-Tenant-<hanse, northwind, studio>` | pool | Per tenant environment: gateway, policy engine, interceptors, agent runtime, lane clients |

## Deploy

```bash
make doctor STAGE=dev
```

```bash
make deploy STAGE=dev
```

`make doctor` checks the toolchain, the identity, one read per required service, and access to each pinned model
with one real, minimal invocation, and prints the results. Fix every `FAIL` before deploying. It writes no file:
`npx tsx scripts/doctor.ts --stage dev --markdown` prints the same table in Markdown, to paste into
`docs/ENVIRONMENT.md`.

`make deploy` needs `BOSUN_OWNER_EMAIL` (alarm and budget address). Optional: `BOSUN_ACCOUNT_CELL`,
`BOSUN_ACCOUNT_POOL`, `BOSUN_ACCOUNT_SANDBOX` and matching `BOSUN_PROFILE_*` for a multi-account stage,
`BOSUN_MAIL_FROM` (a verified SES identity; without it the `mail` gateway target is not created). It refuses a
placeholder account, a missing owner address, credentials of another account, and an account without a CDK
bootstrap. Each account needs `npx cdk bootstrap aws://<account>/us-east-1` once.

Every step is idempotent. A deploy that stopped can be run again, or continued from a step:

```bash
make deploy STAGE=dev FROM=tenants
```

`FROM` is passed to the script as `--from`, so this is the same as
`npx tsx scripts/deploy.ts --stage dev --from tenants`. Do not write `make deploy --from tenants`: `make` takes
`--from` as an option of its own, refuses it and runs nothing.

Steps: `guardrails`, `build`, `images`, `cell`, `web`, `pool`, `sandbox`, `tenants`, `migrations`. Images are tagged
with the hash of their source and built once per hash. The control plane applies its own registry migrations
at start-up under an advisory lock; the sandbox migrations and seed run through the Data API.

The load balancer sends traffic only to a control-plane task that has migrated the registry and started its
workers (`/readyz`), as long as one such task exists. When none is ready, as on a first deployment whose migration
keeps failing, it sends requests to the unready task anyway once that task has failed its health checks (it fails
open). On a first deployment nothing outside the VPC reaches the load balancer yet: CloudFront, the only way in,
comes with the Web stack, which is deployed after the Cell stack. ECS replaces the unhealthy task; after three
replacements the deployment circuit breaker marks the deployment failed and starts no more tasks, since a first
deployment has no earlier one to roll back to (D-039).

After a deploy, seed the demo data:

```bash
make seed STAGE=dev
```

## Roll back

| What | How | Notes |
|---|---|---|
| Control plane image | Automatic: the ECS deployment circuit breaker rolls back a deployment whose new tasks never pass the load balancer's `/readyz` check (ready once the registry is migrated and the workers run) or fail the container's `/health`. By hand: check out the previous commit and run `make deploy STAGE=<stage> FROM=images` | Images are content-addressed, so the previous digest is rebuilt only if it was deleted |
| Registry schema | Not rolled back: migrations are forward-only and expand-then-contract (`docs/CONTRIBUTING.md`, rule 14), so roll back the image and leave the schema. A migration that never succeeds keeps the new task's `/readyz` at 503, so the circuit breaker restores the previous tasks and `make deploy` fails; on a first deployment, which has no previous tasks, it stops starting new ones (D-039). Correct that migration file itself, or replace it with another file under the same four-digit number, and deploy again. A new migration after it would never run: the runner applies the files in order and stops at the first failure. Editing the failed file is safe because it was never recorded: each file runs in one transaction with its `schema_migrations` row, keyed by that number, so a failure leaves no row and no checksum (`services/control-plane/src/db/migrate.ts`) | Never edit a migration a stage has applied: its recorded checksum is compared at every start, and a changed file keeps every new task of that stage from getting ready. A file that failed on one stage may have been applied on another, so check every stage before correcting it. Once a `-- contract:` migration has run, images older than the release it names can no longer be rolled back to |
| Workflow version | In the app (Describe) or `POST /api/workflows/:name/rollback` with the environment: the version that was live before the current one becomes live again | Running executions finish on the version they started with |
| A policy that blocks wrongly | Govern: select the previous variant, or switch the tenant environment to log-only | Log-only records decisions without enforcing: use it minutes, not days |
| Infrastructure | `git revert` the change, then `make deploy` | CloudFormation rolls a failed stack update back by itself |
| Agent host image | As the control plane image | The runtime keeps serving the old version until the new one is ready |

## Tear down

```bash
make destroy STAGE=dev
```

It asks for the stage and account to be typed (or `--yes`). It removes, in order: the resources created at run
time (state machines, Agent Contexts and policies made by the control plane; webhook signing secrets; the demo's
user and webhook secrets), found only by the stage's name prefix and both the `project` and `env` tags, and
skipping any secret a stack owns; the stacks in reverse order, after emptying their buckets; and leftovers
(SSM parameters, log groups, buckets named after the stage). It never touches the CDK bootstrap stack.

The data and audit bucket uses S3 Object Lock in compliance mode with one day of retention in `dev` and `demo`.
Nobody can delete a locked object version early, so the first `make destroy` gives that bucket an expiry rule and
reports it as scheduled. Run `make destroy` again the next day to remove the empty bucket. It costs a few cents a
day while it waits.

## Alarms and first steps

All alarms go to the SNS topic of their stack, subscribed to `BOSUN_OWNER_EMAIL` (confirm the subscription e-mail
after the first deploy). Budget alerts are also sent straight to that address.

| Alarm | Means | First steps |
|---|---|---|
| `bosun-<stage>-monthly` budget at 60 % / 85 % actual, 100 % forecast | Spend is on course to pass $100 this month | At 85 %: `make destroy` for any stage not in use. Check Cost Explorer by the `project=workflow-os` tag |
| `cell-api-5xx-rate` | More than 1 % of API requests fail | Logs `/bosun/<stage>/control-plane`, filter `level = "error"`; check the registry's connections and capacity (`/readyz` only says a task finished starting, so it stays 200 during a registry outage, on purpose) |
| `cell-api-p99-latency` | p99 above 2 s | Registry capacity widget; a paused registry wakes in 15–30 s in `dev` |
| `cell-tasks-unhealthy`, `cell-tasks-none-healthy` | The control plane is failing health checks or down | ECS service events; the last deployment; roll back the image |
| `cell-run-event-queue-age` | The projector is behind: run views are stale | Control-plane logs for projector errors; the runs themselves are not affected |
| `cell-approval-queue-age` | Approval requests are not opened | Control-plane logs; runs stay parked, their approval timeouts still apply |
| `cell-run-event-dead-letters`, `cell-approval-dead-letters` | A message could not be processed after retries | Read the message in the DLQ, fix the cause, redrive with `aws sqs start-message-move-task` |
| `cell-registry-capacity` | Registry above 90 % of its maximum capacity | Raise `maxAcu` in `infra/lib/config.ts` and deploy |
| `cell-service-memory` | Control plane above 85 % memory | Look for a leak in the last change; raise `memoryMiB` as a stopgap |
| `pool-executor-errors-<env>` | A workflow step handler failed | Logs `/bosun/<stage>/executor` by `runId`; the execution's history in Step Functions |
| `pool-ledger-throttles-<env>` | Ledger requests are throttled: writes through the gateway are denied (fail closed) | DynamoDB is on demand; a sudden burst is the likely cause. Find the run that loops |
| `pool-interceptor-error-rate-<tenant>-<env>` | More than 1 % of interceptor invocations fail: that tenant's tool calls are denied | Logs `/bosun/<stage>/interceptor` by `runId`; a signature or key error points at a key rotation or a bad deploy |
| `pool-call-recording-failures` | More than ten call or answer records in 15 minutes were not written (D-035). One tool call writes up to three (the call from each interceptor, and the answer), so four slow calls can fire it. Replays of custom rules use fewer of the tenants' own calls | Logs `/bosun/<stage>/interceptor`, field `metric` = `CallRecordingFailed`, by `reason` (`error`, `timeout`, `no_time`); the data bucket's S3 metrics. Calls are not affected |

A write whose outcome the ledger cannot establish is not an alarm: the run parks and opens an operator request
(Run → "Parked for an operator", or "Review and decide" on the run's log). An owner or operator checks the target
system, then chooses retry (resend under the same idempotency key), continue (the write happened) or abandon (the run
fails and compensates), with a reason that goes into the audit trail. Never retry such a write by hand.

## Cost

Evidence: us-east-1 prices read on the AWS pricing pages on 2026-12-13. Several came from the pages' worked
examples because the rate tables did not render; the Secrets Manager rate ($0.40 a secret a month) and the
CloudWatch dashboard rate are from those pages' examples and free tier notes, not their tables. Resource counts
from `cdk synth` of each stage. 730 hours a month.

Fixed cost while a stage is deployed and idle:

| Item | Count | Price | Per month |
|---|---|---|---|
| Application Load Balancer | 1 | $0.0225 an hour plus LCUs | $16.50 |
| Fargate task, 0.25 vCPU and 1 GiB, ARM | 1 | $0.03238 a vCPU-hour, $0.00356 a GB-hour | $8.50 |
| Public IPv4 address of the task | 1 | $0.005 an hour | $3.65 |
| Secrets Manager secrets | 23 | $0.40 a secret | $9.20 |
| KMS customer managed keys | 5 | $1 a key | $5.00 |
| CloudWatch alarms (47 alarm metrics: a metric-math alarm counts each metric) | 21 alarms | $0.10 an alarm metric | $4.70 |
| CloudWatch custom metric from a log metric filter | 1 | $0.30 a metric | $0.30 |
| CloudWatch dashboard | 1 | inside the free tier of three | $0 |
| Aurora storage, two clusters | 2 | $0.10 a GB-month | under $1 |
| AgentCore runtimes, gateways, policy engines while idle | 6 each | billed per use only | $0 |
| **`dev`, databases paused** | | | **about $49** |
| Aurora capacity in `demo` (0.5 ACU minimum each, never pauses) | 2 × 0.5 ACU | $0.12 an ACU-hour | $88 more if left up a month |

`demo` costs about $0.19 an hour while deployed. Deploy it for a rehearsal or the demo, destroy it afterwards.
`dev` left up for a month costs about half the $100 budget before any run. The 23 secrets are the largest item
after the load balancer: 18 of them are the lane clients of three tenants (three lanes, two environments). Each
webhook endpoint adds one secret (D-028), and the demo tooling adds one per demo user and one for its copy of the
webhook secret; with the demo's 5 users and one endpoint, that is 7 more, about $2.80 a month while they exist.

Per use, from the same pages: AgentCore Gateway $0.005 per 1,000 tool calls, AgentCore Policy $0.000025 per
authorization request, AgentCore Runtime $0.1276 a vCPU-hour and $0.0169 a GB-hour of active consumption,
Step Functions $0.025 per 1,000 state transitions after 4,000 free a month, Cognito machine-to-machine $0.00225
per token request (no free tier), KMS signing $0.15 per 10,000 requests. All of these are fractions of a cent for
one demo run. Model tokens dominate the cost of a run; the Bedrock pricing page did not render the Claude 5.5
rates, so the cost of one run is measured from the run's token counts and recorded in `docs/VERIFICATION.md`.
Until a run has been measured, budget $0.10 per run.

Not counted above and not published by AWS: AWS Context graph building (agent units per build).

## Routine work

- **After each deploy:** `make doctor`, then the dashboard `bosun-<stage>-cell`.
- **Weekly while a stage is up:** the budget; the dead-letter queues; runs parked for an operator.
- **Audit:** Learn → a run → "Audit trail" re-computes the hash chain over the run's audit objects and compares the
  last hash with the one the registry stored when the run ended.
- **Not automated yet:** secret rotation (BL-03), private networking (BL-02), WAF (BL-04).
