# Demo runbook (draft)

How to prepare, run, reset and recover the live demo of `SYSTEM_DESIGN.md` §13. Every model call in the demo goes
to a real, named Bedrock model through the deployed platform. There is no recorded output in the main path.

Status: draft, written before the first deployment (no AWS credentials existed yet, `docs/BLOCKED.md` B-01). The
commands and the terminal runner are built and unit-tested. The timings, the setup time and the expected outputs
below come from the script, not from a measured run. Replace them with measured values after the first rehearsal.
Fill `docs/VERIFICATION.md` from the evidence files the runner writes.

Open these before the demo:

- **The architecture page**: `demo/architecture/index.html`. Open it in a browser from the repository; it needs
  no server. Start the demo with it.
- **The web app**: the `WebOrigin` output of the `Bosun-<stage>-Web` stack. `make deploy` prints it at the end.

## 1. Prerequisites

| What | State on 2026-12-13 | What to do |
|---|---|---|
| AWS plan | The account is on the free plan (`docs/BLOCKED.md` B-02). AgentCore needs the paid plan | Earn the remaining activity credits first, then upgrade in the Billing console. The upgrade cannot be undone |
| Accounts | One account. `dev` puts the cell, pool and sandbox in it. `demo` can use three accounts | For one account, nothing to do. For three, set `BOSUN_ACCOUNT_CELL`, `BOSUN_ACCOUNT_POOL`, `BOSUN_ACCOUNT_SANDBOX` and one `BOSUN_PROFILE_*` per account |
| Credentials | None on the build machine (B-01) | `aws configure sso --profile bosun-dev`, then `aws sts get-caller-identity --profile bosun-dev`. Use IAM Identity Center, not long-lived keys |
| Owner e-mail | Needed by `make deploy`, `make seed` and `make demo`: it tags what they create and receives alarms | `export BOSUN_OWNER_EMAIL=<your address>`. Confirm the SNS subscription e-mail after the first deploy |
| Budget alarm | Created first by every deploy (`Bosun-<stage>-Guardrails`): alerts at 60 % and 85 % of $100 actual, and 100 % forecast | Nothing to do. At 85 %, run `make destroy` for every stage you are not using |
| Model access | Not confirmed in the account | `make doctor STAGE=demo` invokes each pinned model once. Fix every `FAIL` |
| Greenlight preview access | Not confirmed (B-03, assumption A-06). AWS does not document how access is granted | See section 4. Until it works, stage 6 shows the pack as "tested", not "verified" |
| SES | Sandbox mode: mail goes only to verified addresses and to the SES mailbox simulator | Verify the sender and `export BOSUN_MAIL_FROM=<it>` before `make deploy`. The seeded coordinator is `success@simulator.amazonses.com`, so no recipient needs verifying |
| Slack | The `slack` target exists only once Hanse's bot token is stored | Create a Slack app with `chat:write`, store `{"token":"xoxb-…"}` in the secret `make deploy` names, and deploy again. Without Slack or mail, stage 1 stops and says which is missing |
| Authenticator app | Needed by the presenter to sign in: every user has TOTP MFA | Any RFC 6238 app (time-based, 6 digits, 30 seconds) |
| Tools | Node 24, AWS CLI v2, `zip`, `git` | `make doctor` checks them |

Credentials the demo commands need, all from the operator's own profile:

| Command | AWS APIs it calls |
|---|---|
| `make seed` | Cognito: `AdminGetUser`, `AdminCreateUser`, `AdminSetUserPassword`, `AdminSetUserMFAPreference`, `AdminInitiateAuth`, `AssociateSoftwareToken`, `VerifySoftwareToken`, `AdminRespondToAuthChallenge`. Secrets Manager: `GetSecretValue`, `CreateSecret`, `PutSecretValue`, `TagResource`. S3: `HeadObject`, `PutObject`. ECS (AWS CLI): `RunTask`, `DescribeTasks`, with `iam:PassRole` for the task's roles. CloudFormation: `DescribeStacks`. STS: `GetCallerIdentity` |
| `make demo` | Cognito: `AdminInitiateAuth`, `AdminRespondToAuthChallenge`. Secrets Manager: `GetSecretValue` (cell and sandbox accounts), `CreateSecret`, `PutSecretValue`, `TagResource` (the webhook's secret). S3: `PutObject`, `ListObjectsV2` (stage 1). Step Functions: `DescribeExecution`. CloudFormation and STS as above |
| `make demo-reset` | Cognito and Secrets Manager as for `make demo`. Step Functions: `ListStateMachines`, `ListExecutions`, `StopExecution`. S3: `HeadObject`, `DeleteObject` (the one live-uploaded document only) |

Everything else goes through the platform's API as a signed-in demo user, and through the sandbox TMS's admin API
with its client-credentials token.

## 2. Setup

Plan the setup for the day before, and rehearse within 24 hours of the demo (§13.6: preview services change).

```bash
export BOSUN_OWNER_EMAIL=<your address>
export AWS_PROFILE=bosun-dev        # or one BOSUN_PROFILE_* per account
make doctor STAGE=demo
make deploy STAGE=demo
make seed STAGE=demo
```

- `make deploy` creates the nine stacks (`docs/OPERATIONS.md`, "Deploy"). Its duration has not been measured yet;
  record it on the first deploy. Tenant `hanse` must be deployed the day before so its test graph is built (§13.2).
- `make seed` does four things, and can be run again at any time:
  1. Creates the demo users in the `users` pool with a generated password and TOTP MFA enrolled, and stores each
     user's `{ username, password, totpSecret }` in Secrets Manager at `bosun/<stage>/demo/users/<key>`. It
     never prints a password, a secret or a code.
  2. Uploads Hanse's seed documents to `hanse/test/context/documents/` in the pool's data bucket. It skips
     `reweigh-fee-policy-v2.md` (uploaded live in stage 1) and `customer-terms-baltic-timber.md` (withheld: commercial).
  3. Runs the control plane's registry seed as a one-off ECS task (`node dist/seed.mjs`), with each user's Cognito
     subject in `BOSUN_SEED_USER_<KEY>_SUB` and e-mail in `BOSUN_SEED_USER_<KEY>_EMAIL`.
  4. Resets the sandbox TMS to its seed.

The demo users (synthetic, on the reserved `.example` domain):

| Key | Person | Role in the script |
|---|---|---|
| `hanse-owner` | Anna Petersen | Owner: connects, authors the workflow, selects the variant, writes the custom rule. Also plays Ben and Sam of §13.2 |
| `hanse-carla` | Carla Jensen | Operations lead and approver, limit EUR 1,000 |
| `hanse-expert` | Erik Lund | Domain expert: edits and approves the ontology increment |
| `hanse-junior` | Dev Okafor | Junior operator, restricted persona |
| `northwind-owner` | Nora Lindqvist | Owner of the neighbour tenant |

### Signing in as a demo user (once per user)

1. In the AWS console of the cell account, open Secrets Manager, us-east-1.
2. Open `bosun/demo/demo/users/hanse-owner` and choose **Retrieve secret value**.
3. In the authenticator app, add an account by entering a setup key: paste `totpSecret`, choose time-based.
4. Open the web app, choose **Sign in**, enter `username` and `password` on the Cognito page, then the app's code.
5. Repeat for `hanse-carla` in a second browser profile, so that both inboxes can be shown side by side.

`make seed` keeps a user's password and secret as long as they still work. If it had to repair a user, the old
secret no longer works: read the new one and enrol it again. Cognito accepts each code only once. If the runner
signs in the same user in the same 30 seconds, wait for the next code.

## 3. Before the audience arrives

1. `make demo-reset STAGE=demo` (section 6).
2. Open the architecture page and the web app (signed in as Anna, and as Carla in the second profile).
3. Open these AWS console tabs: Step Functions (the state machine `bosun-demo-hanse-test-manifest-discrepancy`),
   the CloudWatch dashboard of the stage, the Bedrock model invocation logs, CloudTrail.
4. In a terminal at the repository root, `export BOSUN_STAGE=demo` (and the profile variables of section 2).
   To show an evaluation, stage 5 needs a complete primary-model `manifest-discrepancy` result for the stage that
   covers every agent of the version from one set of workflow sources; without one it is degraded (D-037). If
   `evals/results/` has none, run the suite well before the session, the day before if you can:
   `make eval STAGE=demo`, which runs `npm run eval -w @bosun/evals -- --suite manifest-discrepancy --stage demo`.
   It runs each agent's cases on that agent's pinned model: 26 cases, each three times by default, so 78 runs one
   after another (48 extractor runs of up to 60 s each, 30 investigator sessions of up to 300 s each). No run has
   been timed; the time-outs put the worst case at about 3 h 20 min. Adding `--repeat 1` at the end of the npm
   command runs each case once: 26 runs, worst case about 66 minutes. A task case then passes or fails on its one
   run instead of needing two runs of three, and a safety case (adversarial or policy) must pass its one run
   instead of all three, so a failure that shows only in some runs is less likely to be caught. Stage 5 shows such
   a report like any other: it checks that a report is complete, not how often each case ran. Choose before the
   day; the report records its `repeat`.
5. Warm the path a few minutes before: `npm run demo -w @bosun/demo -- --stage 5 --to 5`. It calls no model; its
   only write is a repeat compile, which gives the same hash. Agent sessions are warmed by the last rehearsal
   run; a cold first agent step takes longer.
6. Prepare `npm run demo -w @bosun/demo -- --pause` in that terminal.

## 4. Pack studio setup

Greenlight is used only at design time, by our pack engineer, to verify the freight pack's policy variants
(§13.3, stage 6). Enforcement at the gateway does not depend on it. Until this section has been done once, the
pack's policies are labelled "tested" in the product: they validate against the gateway schema and pass the allow
and deny tests in `policies/`. Nothing is called "verified".

What is known (2026-12-13): the Greenlight FAQ asks for "an AWS account with preview access" and does not say how
it is granted. Whether its plugin works with a coding agent whose model is served by Bedrock is assumption A-06,
not confirmed. The steps below are the plan. Correct them on the first real run.

1. Do B-01 and B-02. Work in us-east-1: Greenlight reads AWS Context only there (§13.4).
2. Ask AWS for Greenlight preview access for the pool account. Record the answer, with its date, in `docs/BLOCKED.md` B-03.
3. Install the Greenlight plugin and CLI in the coding agent, pinned to one version. Set the agent's model to the
   `agent` model id of `infra/lib/config.ts`, served by Bedrock.
4. Point it at the freight pack (`policies/freight/`: `pack.json`, the Cedar and Dogwood files, `tools.json`) and at
   the procedure document. Ask it to verify the three variants of `run_fee_limit` and the baseline.
5. Save the verification report at `policies/freight/reports/greenlight-verification.json` (the `reportPath` of
   `pack.json`), set `verification.status` in `pack.json`, and have the second pack reviewer approve the change.
6. Deploy (`make deploy STAGE=demo`). Check in Govern that the variants now show the verification status and the
   report reference, and that the replay report of the EUR 500 variant is there.

If access is not granted, stage 6 uses the fallback the design names: AgentCore Policy authoring and Cedar
analysis with our replay harness. Say so on stage, and keep the label "tested".

## 5. The script

About 42 minutes. Run the terminal runner with `--pause` next to the web app, or click through the web app and use
the runner's output as the check. The runner prints three things for each stage: what the audience sees, the
platform's real output (ids, decisions, model ids as the platform reports them; stage 5 may show the evaluation
harness's own files instead, and says so), and the time against the budget.

```bash
export BOSUN_STAGE=demo                           # `npm run` reads it; `make` sets it from STAGE
npm run demo -w @bosun/demo -- --pause            # all eight stages, Enter between stages
npm run demo -w @bosun/demo -- --stage 7 --to 7   # one stage
npm run demo -w @bosun/demo -- --trigger api      # start the run by hand instead of the signed webhook (labelled)
```

`make demo` is the same as the first line without `--pause`. The runner exits 0 when no stage failed, 1 when one
did, and 2 when something is missing (credentials, stack outputs, a flag). From stage 4 on, a failed stage stops
the demo, because the later stages build on it.

### Opening: sign-up (1 minute, web app only)

Nora signs up Northwind and the provisioning view runs. Leave it running and switch to Hanse. The runner does not
drive this; if provisioning is slower than rehearsed, say so and use the `studio` tenant as the neighbour.

### Stage 1. Connect (4 minutes)

- **Click**: as Anna, open **Connect**. Show the TMS connection (`hasCredential: true`, no secret anywhere), the
  Slack connection, the document source. Upload *Re-weigh fee policy v2*. Run the test call
  `tms___getShipment HF-SEA-10023`.
- **Runner**: lists connections and the test gateway's tools (the document source reads "reached with the
  platform's own role, no credential"), uploads `reweigh-fee-policy-v2.md` to the test document prefix, shows the
  object count before and after, runs the test call, and waits up to 3 minutes for the source to report a sync.
- **Say**: the agent never holds a credential; the gateway does, and the secret is in no definition, prompt or log.
- **Expected**: three sources; the gateway lists the TMS, Slack and mail tools; live booking data comes back.
- **Not automated**: the Slack consent flow, and the direct call to the TMS from the agent subnet that fails.

### Stage 2. Ontology (5 minutes)

- **Click**: as Erik, open **Understand** → ontology. Draft from the new document. Show each element's source
  sentence. Edit the fee rule to add "once per container per shipment" and approve. Publish.
- **Runner**: `draftOntologyIncrement` (a real model call by the platform), prints each element with its source
  sentence, applies Erik's edit, approves the increment, publishes the next version to the test graph.
- **Say**: every rule an agent will use has a source sentence and a named human approver. Prod is not touched;
  the promote button is shown and not pressed.
- **Expected**: a rule on `ReweighFee` ("EUR 180 per container when the declared weight deviates more than 5 %"),
  the edit, and the next version with its hash and approver. If the draft already says "once per container per
  shipment", Erik approves it as drafted.

### Stage 3. Context graph (4 minutes)

- **Click**: **Understand** → ask. Ask the question below as Carla, then as Dev.
- **Question**: "What applies when a carrier's declared container weight differs from the booking for consignee
  Baltic Timber?"
- **Runner**: asks as each user (the persona comes from the membership), prints the answer, the citations and what
  was withheld.
- **Say**: same agent, same prompt, different answer, because the data layer enforced the permission. The junior
  persona can still see that the column exists.
- **Expected**: Carla's answer cites the rule, the fee and the customer's commercial terms; Dev's has the rule and
  the fee, and lists the commercial columns as withheld.

### Stage 4. Workflow (5 minutes)

- **Click**: as Anna (playing Ben), open **Describe**. Type the task, review the drafted steps and the validator's
  findings. Set the approval expiry to 4 hours and add escalation to finance. Compile, then promote to test.
- **Runner**: drafts from the three sentences in `demo/src/lib/script.ts` (a real model call), prints the steps and
  issues, saves the version with the same edit, compiles and promotes it.
- **Fallback**: if the live draft has validation errors or does not compile, the runner says so in a line headed
  `FALLBACK` and continues with the reviewed reference spec `workflows/manifest-discrepancy/workflow.v1.json`. Say
  it aloud. The platform still validates, compiles and runs it, and every model call of the run stays live.
- **Not automated**: Ben giving the investigating agent the fee tool and the compiler refusing it. Show it in the
  editor; do not save it.

### Stage 5. Agents (3 minutes)

- **Click**: **Describe** → the compiled version: agents, model ids, tools, context pack, policy candidates.
  Then the Step Functions console.
- **Runner**: prints the bundle (each agent's model id and fallback, tools, limits, context pack), the tools bound
  per step and the policy candidates, checks every model id against the stage's pinned ids, compiles again to show
  the same hash, and lists the evaluation with the model each case ran on. That is the platform's record if there
  is one. Otherwise it is the harness's newest set of complete primary-model reports in `evals/results/` built
  from one set of workflow sources (one harness bundle hash) with a report for every agent of the version,
  matched by `name@version`, and the runner says these are the harness's own files (D-037). The stage is
  degraded, with a warning, when no such set exists, when a shown report failed its gate, or when an agent's
  newest primary report failed its gate; a newer passing report from other sources is named but never combined
  with the set shown. Run `npm run eval -w @bosun/evals -- --suite manifest-discrepancy --stage demo` well before
  the session (section 3, step 4) so there is one.
- **Say**: compile twice, get the same hash; what will run is exactly what was reviewed.

### Stage 6. Policies (8 minutes)

- **Pack studio (4 minutes)**: shown from the pack engineer's terminal (section 4). Not driven by the runner.
- **Click**: as Anna (playing Sam), open **Govern**. Read the proof statement and the replay report of the EUR 500
  variant, select it. Type the custom rule, read both readings, confirm. Type the ceiling rule and show the
  counterexample.
- **Runner**: lists the policies with labels and readings, shows the EUR 500 variant's report and selects it,
  drafts "A weight correction that lowers the declared weight needs approval." (a real model call), waits for its
  checks, confirms both readings, then moves it from log-only to enforcing on test. It drafts "Allow re-weigh fees
  up to EUR 5,000 per call." and shows the ceiling counterexample (never confirmed). It makes sure test
  enforcement is `ENFORCE`. Last, because the per-run limit is compiled into the release, it saves the same spec
  as the next workflow version, compiles it and promotes it to test. That step calls no model, and the runner
  says on screen why it does it.
- **Say**: the per-run limit is checked outside the agent; a rule the customer wrote in one sentence was checked
  against the pack's ceiling, and a rule past the ceiling was refused with the call that breaks it.
- **Labels**: until the proof job exists (B-04), the custom rule is labelled "analysed". Do not say "proven".
- **Soak**: the platform lets a custom rule enforce only after a log-only activation. In the demo, the soak lasts
  only the minutes between confirming and enforcing. Say so. The run's corrections raise weights, so the rule
  should not fire. If it does, the run asks for a second approval: decide it in Carla's inbox (section 8).

### Stage 7. Live run (8 minutes)

- **Runner**: resets the sandbox TMS and arms "commit, then drop the response" for one `correctWeight` call. It
  posts the sample manifest `workflows/manifest-discrepancy/samples/manifest-HF-SEA-10023.json` to the workflow's
  signed webhook. It then follows the run's events and prints each one.
- **Click**: the run in **Run**; Carla's inbox in the second browser profile; the Step Functions graph.
- **Moments, as they come**:
  1. *Allowed*: extraction, `tms___getShipment`, the agent's reads and the exception record.
  2. *Denied*: the first and second EUR 180 fees are allowed, the third is denied. The runner prints the
     gateway's answer: denied, with the determining policy as the run reports it (`policy_engine` when the policy
     engine refused it). That answer carries no reading, and nothing fills in the registry's policy id yet,
     because the engine's own decision log is not collected (BL-19). In its summary after the run, the runner
     waits 90 s for the id, then prints `(policy id not yet logged)`.
  3. *Approval*: the runner shows that Anna (the author) may not decide, then approves as Carla. The run's events
     then show `approval <id> decided: approve by <Carla's user id>` and `run resumed at <the fee step>[<key>]`,
     and the third fee posts in the approved lane. The key names the third fee's element of the `foreach`, in the
     form `<position>-<16 hex digits>`; the fee's own step lines and its `run parked: waiting for approval` line
     carry the same one.
  4. *Failure and recovery*: the weight correction's response is lost; the ledger entry goes from `RESERVED` to
     `COMMITTED` after the reconcile read (`tms___findChange`), and the call is answered from the ledger
     (`replayed`), not sent again. The runner's `Ledger states` line lists only the states the run's events carry,
     so it shows `COMMITTED` alone. The runner reads the TMS change log: one change for that container.
  5. *Completion*: the run completes with its cost.
- **Expected checks at the end** (printed, each ✓ or ✗): run completed; two fees allowed, one denied, one posted
  after approval; three EUR 180 fees posted in this rehearsal; the faulted correction changed the TMS exactly
  once; no container corrected twice; approved by Carla; every reported model id pinned; the run reported its
  model calls.
- **Not automated**: the direct `tms___cancelShipment` call with the agent lane's token (it needs that lane's
  credential, which no demo component holds), and the Northwind isolation checks. Show both from the web app.

### Stage 8. Observe and improve (5 minutes)

- **Click**: **Learn** → the run: trace, cost, audit. Then the improvement proposals.
- **Runner**: prints the trace (each step, model call with tokens, latency and cost, tool call with its decision,
  and the approval's verdict under the fee it gated), the cost per step, the audit chain verification with its
  retention date, and the improvement proposals (a real model call). It leaves every proposal for a person.
- **Say**: the platform proposed a change from evidence; a person still decides.
- **Not automated**: Greenlight's refinement in the pack studio and the AWS Context learning review (§13.4: it
  needs traces from earlier sessions).

### Evidence

Each runner run writes `demo/evidence/<stage>-<UTC timestamp>.json`, rewritten after every stage: the model ids as
the platform reported them (run events, bundle, evaluation) and, when the platform has no evaluation of the
version, the ones stage 5 read from the harness's result files, recorded with the source `harness` because the
platform never saw those files; the model calls whose id the API does not report (listed, never guessed), run id,
trace id, Step Functions execution name and status, the denied decision, the approval, the recovered failure, the
TMS counts, the audit result, the cost and the timing of each stage. The files are not committed.

## 6. Reset

```bash
make demo-reset STAGE=demo
```

It cancels unfinished runs of Hanse and Northwind and stops any execution still running; sets Hanse's fee-limit
variant back to the pack default; moves every copy of the scripted custom rule back to log-only on test (matched
by its sentence; other custom policies are left alone); removes the live-uploaded `reweigh-fee-policy-v2.md` (a delete marker: the
locked versions expire with their one-day retention); lists the ontology proposals left over (the API has no
route to delete them; stage 2 reviews only the elements its own draft returns); and last, resets the sandbox TMS
and checks that no fault is armed. The reset voids the charges posted since the previous reset instead of deleting
them, so each rehearsal leaves its fees on HF-SEA-10023 as VOID, and the next rehearsal's fees get new idempotency
keys (D-030, D-031). It prints what it changed and can be run again at any time.

It never touches the audit records (Object Lock, compliance mode). It does not remove published ontology
versions, workflow versions, confirmed custom policies or earlier webhooks; the API has no route for that. Each
rehearsal adds an ontology version, two workflow versions and one custom policy. The demo's webhook signing secret is
kept at `bosun/<stage>/demo/hooks/hanse-manifest-discrepancy` and reused.

## 7. Timings

| Stage | Budget | Waits inside it |
|---|---|---|
| Opening | 1:00 | Provisioning runs in the background |
| 1 Connect | 4:00 | Up to 3:00 for the source sync |
| 2 Ontology | 5:00 | The draft, about a minute |
| 3 Context graph | 4:00 | Two context queries |
| 4 Workflow | 5:00 | The draft, then promotion (state machine and runtime versions) |
| 5 Agents | 3:00 | None |
| 6 Policies | 8:00 | Two custom-policy pipelines |
| 7 Live run | 8:00 | The agent step, 30 to 60 s; narrate over it. After the run, 90 s waiting for the denial's policy id (section 5, stage 7) |
| 8 Observe and improve | 5:00 | The proposal call |
| **Total** | **43:00** | The runner's total leaves the opening out: 42:00 |

The runner prints each stage's time against its budget and keeps both in the evidence file.

## 8. When a live call is slow or fails

Never switch to recorded output in the main path. A recording of an earlier real run may exist as a last fallback
only; announce it as a recording if you use it (§13.6).

| What happens | What to do |
|---|---|
| A model-backed call is slow (draft, query, proposal) | Narrate; the runner waits up to 4 minutes. Say that the call is live |
| A model-backed call fails | Run the stage again: `npm run demo -w @bosun/demo -- --stage <n> --to <n>`. Drafts are not retried automatically, because a retry would cost a second model call |
| The workflow draft has validation errors | Nothing to do: the runner says so and uses the reference workflow, labelled `FALLBACK` (§13.6) |
| The custom rule's checks fail | The runner drafts it once more and shows both; that is the gate working (§13.6) |
| The ceiling rule is not refused | Do not confirm it (the runner never does). Say so, and show the bounded check's result |
| The policy id of the denial is not on screen | Expected for now: the denial is on screen from the gateway's answer, and no component fills in the id yet (BL-19). Say so, and open the CloudWatch dashboard as a second view |
| The source sync is not reported in stage 1 | Stage 2 drafts from the document itself. Say that ingestion lags (§13.6) |
| The run waits at the approval | Check Carla's inbox; the runner approves as soon as the request arrives. If the runner printed "Approval failed", approve in the web app as Carla |
| A second approval request appears | The runner decides only the scripted one and prints a warning for the other. Read it aloud and decide it in Carla's inbox; the runner keeps following the run for up to 20 minutes |
| The event stream drops | The runner reconnects from the last event, and polls if the stream is unavailable. Nothing is lost or shown twice |
| An `approval … decided` or `run resumed` line appears twice | The task that records the end of a wait was retried and put its events again under new sequence numbers (D-038). The decision was made once and no tool was called again; continue |
| A run ends in `Bosun.OutcomeUnknown` | Not an alarm: resolve it in Learn after the target system was checked. Never retry the write by hand (`docs/OPERATIONS.md`) |
| Sign-in fails | `make seed` repairs a user whose password or secret no longer works. Then enrol the new secret in the app |
| A fault is still armed after a stopped rehearsal | `make demo-reset` disarms it |
| Throttling in a new account | Quotas must be raised a week before (§13.6). A single run is low volume |
| Something fails that is not in this table | Say what failed, show it in the AWS console, and continue from the next stage that does not depend on it |

## 9. Cost of the demo

The stage's fixed cost and per-use prices are in `docs/OPERATIONS.md`, "Cost". The demo adds six secrets (five
users and one webhook) at $0.40 a secret a month. One run's model cost is measured from its token counts and
written to the evidence file; until it has been measured, budget $0.10 per run (`docs/OPERATIONS.md`). Destroy the
`demo` stage after the session: `make destroy STAGE=demo`.
