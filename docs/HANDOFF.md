# Handoff

For the product owner, on return. What was built, what state it is in, what was decided on your behalf, and what
only you can do next.

Date: 2026-12-16. Branch: `rebuild/workflow-os` (not pushed). The old proof of concept is at tag `poc-final` and
branch `archive/poc`.

## The short version

- **Built locally:** The Phase A demo implementation. That covers the control plane, compiler and deployer; the Step Functions
  executor; gateway interceptors with the idempotency ledger; the Strands agent host; the freight policy pack; the
  ontology and context configuration; the sandbox TMS; the web app; the demo runner; the evaluation harness; the
  CDK infrastructure for both stages; and the architecture page.
- **Checked:** lint, types, 2,238 passing Vitest cases, 12 architecture checks, the build,
  `cdk synth` with cdk-nag, a dependency audit, a secret scan of the branch history, screenshots of every screen
  in light and dark mode, and three adversarial reviews. The confirmed findings are fixed. Evidence:
  [VERIFICATION.md](VERIFICATION.md).
- **Latest fixes:** standalone approval gates appear in the trace and only the active role sees a waiting request
  in the run log. Out-of-order callbacks cannot overwrite a newer escalation token. D-041 explains the rollout.
- **Still open:** no AWS profile was available on December 16. Nothing is deployed. The two requested demo
  runs and the design's ten consecutive rehearsals are outstanding, along with live isolation, conformance,
  failure recovery and cost measurements. See [the remaining checks](VERIFICATION.md#9-aws-behaviours-to-confirm-first).

## Where to look

| To see | Open |
|---|---|
| What the product is and how to start | [README.md](../README.md) |
| The design, and where the build differs from it | [SYSTEM_DESIGN.md](../SYSTEM_DESIGN.md), §16 "As built" |
| Every decision taken while building | [DECISIONS.md](DECISIONS.md), D-001 to D-041 |
| What was checked and what was not | [VERIFICATION.md](VERIFICATION.md) |
| Screens of the web app, light and dark | [verification/screens/](verification/screens/) |
| The architecture diagrams (works offline) | `demo/architecture/index.html` |
| How to run the demo | [DEMO_RUNBOOK.md](DEMO_RUNBOOK.md) |
| How to deploy, roll back, watch and tear down | [OPERATIONS.md](OPERATIONS.md) |
| The threat model as built | [SECURITY.md](SECURITY.md) |
| What is blocked and how to unblock it | [BLOCKED.md](BLOCKED.md) |
| Known gaps, each with its trigger | [BACKLOG.md](BACKLOG.md) |
| Work packages and their state | [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) |
| What was removed from the POC | [MIGRATION_FROM_POC.md](MIGRATION_FROM_POC.md) |

## What only you can do

1. **Confirm the account plan** (B-02). The last report was a free plan on December 12. Check service eligibility
   and the credit balance before deciding whether to upgrade.
2. **Create an AWS CLI profile with IAM Identity Center** (B-01). Use `aws configure sso --profile bosun-dev`, not
   long-lived keys. Then `export AWS_PROFILE=bosun-dev` and `export BOSUN_OWNER_EMAIL=<your address>` so the
   budget alerts reach you.
3. **Run `make doctor`.** It checks the identity, the Region's services and model access with real calls, and
   prints the results; it writes no file. `npx tsx scripts/doctor.ts --markdown` prints the same results as a
   table to paste into `docs/ENVIRONMENT.md`. If Bedrock model access is missing, enable it for the two model ids
   it names.

Then `make deploy STAGE=dev` creates the budget first and everything else after it. `docs/OPERATIONS.md`, "Deploy",
walks through it, including the one CDK bootstrap command per account that the script prints.

For the policy studio stage of the demo, Greenlight preview access is also needed (B-03). Its absence does not
block deployment or enforcement. The pack is then labelled "tested, not verified".

## Decisions to review

Each is recorded in [DECISIONS.md](DECISIONS.md) with the alternatives and the reason. These are the ones where you
might reasonably choose differently:

| Id | Decision | Why it is worth a look |
|---|---|---|
| D-003 | Build everything that needs no AWS, and simulate nothing | The brief allowed adapters; nothing stands in for an AWS service, so nothing runs until you deploy |
| D-008 | `dev` puts the cell, pool and sandbox account roles in one account | Saves two accounts on a $100 budget. `demo` can use three accounts (set `BOSUN_ACCOUNT_CELL`, `BOSUN_ACCOUNT_POOL` and `BOSUN_ACCOUNT_SANDBOX`); without them it deploys to one |
| D-010 | Custom policies are labelled "analysed"; the proof job is not built | It needs Rust and the cvc5 solver, and a deployed gateway to test assumption A-33 |
| D-015 | A fixture preview of the web app exists, for visual checks only | It is never served by a stage, and the demo path never uses it |
| D-016 | Container images are built in AWS CodeBuild | Docker is not installed here; it adds a few minutes to a deploy |
| D-019 | What the policy pack settles locally, and what only AgentCore can confirm | The Dogwood event schema had to be overridden to validate AWS's own examples |
| D-020 | Infrastructure differences from the design | For example, Fargate tasks have public IPs and no NAT gateway, to save about $33 a month; ingress is only through CloudFront |
| D-021 | Weight decisions read the system of record's weighbridge reading; corrections are not undone on failure | A business rule the demo depends on |
| D-023, D-033 | A variant applies to test at once, also when a version compiled before it is promoted to test, and to prod only with a version compiled under it | A prod promotion is refused when the version was compiled under an earlier selection. On test, such a version runs under the new engine limit with its old durable limit. A selection that keeps changing while the test engine is written answers 409 after three passes; the test engine may then hold another option, possibly the looser one, until someone selects again |
| D-026 | The control plane may switch a gateway's enforcement mode; a redeploy can only reset it to ENFORCE | A governance power held outside IaC |
| D-029 | An agent that reads untrusted text may hold only reads, and an agent's write is bounded to one call per run | Stricter than the design's wording; a write that must be gated becomes a tool step |
| D-030 | A fee's idempotency key carries its generation | Changing what is hashed is a security change |
| D-036 | A refusal before dispatch does not close an open write | Found in review: a refused resend could have hidden a fee that had already posted |
| D-037 | The evaluation suite runs from a workstation; a deployed stage cannot record its result | Until BL-22 is built, no version can be promoted to prod on a deployed stage. The demo does not promote to prod |
| D-038 | The executor records the end of every wait in a task of its own | One more Lambda invocation per wait; the decider's user id now sits in the execution history; if that task's retries run out, the run shows as parked until it ends. Run events are not deduplicated: a retried record can put its events twice. The run's status comes out the same in all but one rare case; the run log shows the lines twice |
| D-039 | A control-plane task takes traffic only once it is ready | Only while another task is ready: a load balancer with no healthy target fails open. On a first deployment no client outside the VPC can reach it yet |
| D-040 | A step lasts at most 300 s, the executor function's 330 s less a report margin; its state times out 30 s after the step | Narrows what authors may write: a step time-out above 300 s, accepted before, is refused. A hung wait record, compensation or closing task holds its run up to 360 s an attempt. The AWS error name and start-up limit the margins rely on are documented, not observed |
| D-041 | An approval follows its current stage and retry | If the clock moves first, decisions pause until the new callback arrives. Deploy migration 0005 and the control plane before the new executor |

## Blocked items

From [BLOCKED.md](BLOCKED.md):

- **B-01:** no AWS credentials on this machine.
- **B-02:** the last reported plan was free. Current eligibility is unconfirmed.
- **B-03:** Greenlight preview access is unconfirmed.
- **B-04:** the proof job for custom policies is not built.
- **B-05:** Docker is not installed. This is worked around; nothing is needed from you.

No AWS resource of the old POC was found to delete, because no AWS call could be made.

## Cost

These are estimates from AWS pricing pages read on 2026-12-13, with resource counts from `cdk synth`. None is
measured; `docs/OPERATIONS.md`, "Cost", has the line items.

| | Estimate |
|---|---|
| `dev` deployed and idle, databases paused | about $49 a month |
| `demo` while deployed | about $0.19 an hour; destroy it after a rehearsal |
| One demo run | budget $0.10 until measured; model tokens dominate |
| Not published by AWS | AWS Context graph building |

The budget is $100 a month (D-002), with alerts at 60 % and 85 % of actual spend and at 100 % of forecast.
**The $85 alert requires manual action.** The stack does not stop spending automatically. Teardown and
redeployment still need a live rehearsal.

## Top three next steps

1. **Unblock and deploy `dev`.** Do the three steps above, then run `make deploy STAGE=dev` and the integration
   tests (`make test-integration`, which sets `BOSUN_INTEGRATION=1`; without it they skip. The control-plane one
   also needs `AWS_REGION`, `MODEL_AGENT_ID` and `MODEL_AGENT_FALLBACK_ID`, as its name says). Expect to correct
   a few AWS behaviours on the first deploy. [VERIFICATION.md](VERIFICATION.md), section 9, lists them in
   the order to check them.
2. **Run the demo twice from a reset on `demo`,** following the runbook. Fill section 8 of
   [VERIFICATION.md](VERIFICATION.md) with the model ids, run and trace ids, the denial, the approval, the
   recovered failure, timings and the cost of one run. Run the evaluation harness well before the session
   (`make eval STAGE=demo`: 78 model runs one after another by default, not timed yet), so stage 5 can show its
   result, and record it in section 5.
3. **Before a real tenant goes live (Phase B), build the evaluation runner job (BL-22)** so the prod gate can
   open, and run the pack studio with Greenlight once preview access is confirmed. Greenlight turns the pack
   from "tested, not verified" into "verified" and closes D-019's open questions.

## Disclosure

- **CDK telemetry:** the AWS CDK CLI sends anonymous usage telemetry by default. The first `cdk synth` runs did so
  before it was turned off in `infra/cdk.json`. No credential existed on the machine to be sent.
- **Not pushed:** the branch has not been pushed. Pushing and opening a pull request are left to you.
