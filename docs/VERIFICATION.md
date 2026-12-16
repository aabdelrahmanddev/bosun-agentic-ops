# Verification

What was checked, how, and with what result. The other half matters as much: what was **not** checked, and why.

Last updated: 2026-12-16.

## Status in one paragraph

Local verification covered lint, types, unit, contract, policy and isolation tests,
the build, `cdk synth` of both stages with cdk-nag, a dependency audit, a secret scan of the files and the branch
history, screenshots of every screen, three adversarial reviews, and a check of the last review's fixes.
**Nothing ran on AWS.** `make doctor` exited 2 with no AWS credentials (`docs/BLOCKED.md`, B-01).
The account plan (B-02) and Greenlight preview access (B-03) remain unconfirmed. The demo has not run, no model was
called, and this document holds no trace id, run id, model latency or cost of a real run. Section 8 is the form
for that evidence, and section 9 lists the AWS behaviours to confirm first.

## 1. Phase 4 of the brief, step by step

| Step | Status | Evidence or reason |
|---|---|---|
| 1. Deploy `dev` from a clean checkout | **Not run** | B-01, B-02. `make deploy STAGE=dev` is written and synthesises; it has never run |
| 2. All tests and the CI pipeline locally | Done | Section 2. CI (`.github/workflows/ci.yml`) runs the same commands |
| 3. The full demo twice on real models | **Not run** | B-01 to B-03. No model was invoked. The demo runner refuses to start without credentials rather than simulate |
| 4. Screenshots of every screen, light and dark; the architecture views at 1920×1080 | Done, on the fixture preview | Section 4. The web app was shown with fixture data (D-015), not a deployed control plane |
| 5. The evaluation harness | **Not run on a model** | Section 5. The harness runs only on real Bedrock models; without credentials it calls nothing and exits 2 |
| 6. Security pass | Done | Section 6 |
| 7. `make destroy`, then redeploy | **Not run** | B-01, B-02. `make destroy` is written, and its tests cover what it deletes and what it refuses to touch |

## 2. Local checks

Run from the root of `rebuild/workflow-os` on 2026-12-16 using Node 24.22.3 and npm 11.19.1.

| Check | Command | Result |
|---|---|---|
| Lint and format | `npm run lint` | clean |
| Types, every workspace and scripts | `npm run typecheck` and `npx tsc -p scripts/tsconfig.json` | exit 0 |
| Tests, every workspace | `npm test -- --maxWorkers=4` with the JSON reporter | see the table below |
| Build | `npm run build` | ok (the web bundle warns about one chunk above 500 kB: BL-09) |
| CDK and cdk-nag | `npm run synth` and `BOSUN_STAGE=demo npm run synth` | Nine stacks per stage with placeholder accounts. CDK warned about the deprecated EventBridge policy principal property. |
| Architecture page | `node --test demo/architecture/build.test.mjs` | 12 passed |

Vitest files and cases by workspace, including files with a skipped case

| Workspace | Files | Tests passed | Skipped |
|---|---|---|---|
| `@bosun/agent-host` | 11 | 109 | 0 |
| `@bosun/contracts` | 7 | 276 | 0 |
| `@bosun/control-plane` | 26 | 225 | 1 |
| `@bosun/core` | 16 | 450 | 0 |
| `@bosun/demo` | 12 | 124 | 1 |
| `@bosun/evals` | 12 | 78 | 1 |
| `@bosun/executor` | 10 | 108 | 0 |
| `@bosun/infra` | 13 | 302 | 0 |
| `@bosun/interceptor` | 4 | 74 | 0 |
| `@bosun/policies` | 6 | 106 | 0 |
| `@bosun/policy-kit` | 8 | 82 | 0 |
| `@bosun/sandbox-tms` | 10 | 162 | 0 |
| `@bosun/web` | 15 | 142 | 0 |
| **Total** | **150** | **2,238** | **3** |

No failures. The 24 approval and wait tests also passed separately after changing the dummy callback names
flagged by the secret scanner. No new scan exceptions were needed.

Three tests skip unless they are asked for, even on a machine with AWS credentials: the two Bedrock integration
tests (`services/control-plane/test/bedrock.integration.test.ts`, `evals/test/bedrock.integration.test.ts`) run
only with `BOSUN_INTEGRATION=1` (`make test-integration`), and the end-to-end demo test
(`demo/test/e2e.test.ts`) only with `BOSUN_E2E=1` (`make test-e2e`) and a deployed, seeded stage it can reach;
otherwise its skipped test names the reason. Each one's name says so. They are the three skipped tests in the
table, one each in `control-plane`, `evals` and `demo`. They never stub the model.

## 3. Which tests prove the properties the brief asks for

| Property | Proven by |
|---|---|
| A side effect is never repeated after a crash between reserve and commit | `services/interceptor/test/ledger-flow.test.ts`, "a crash between reserve and commit, then a retry, does not repeat the side effect" |
| A lost response ends reconciled, not repeated | same file, "a lost response (5xx after commit) ends as reconciled, not repeated" |
| A policy session change (409) neither repeats nor forgets a write | same file, "a policy session the engine refused"; `services/executor/test/policy-session.test.ts` |
| Ledger state machine for every interleaving | `libs/core/test/ledger.test.ts`, `libs/core/test/ledger.property.test.ts` |
| Retries with exponential backoff and full jitter; timeouts | `libs/core/test/retry.test.ts`; retry and timeout blocks of the compiled state machine in `libs/core/test/compile.test.ts`; each attempt answers within its step's time-out, before its state times it out, in `services/executor/test/timeouts.test.ts` (D-040) |
| Dead-letter queues on every queue | `infra/test/cell.test.ts`, "both queues have a dead-letter queue" |
| Compensation for partial failure | `services/executor/test/flow.test.ts`, "foreach and compensation"; `libs/core/test/compile.test.ts` |
| Tenant isolation in the registry (row-level security, forced) | `services/control-plane/test/isolation.test.ts`: through the API (404 and empty lists across tenants) and at the database |
| Tenant isolation in the pool account (session tags, role scoping) | `infra/test/isolation.test.ts` |
| Tenant isolation at the gateway | `services/interceptor/test/request.test.ts`: refuses a run context signed for another tenant or environment |
| Tenant isolation in the sandbox system of record | `services/sandbox-tms/test/isolation.test.ts` |
| Every policy has allow and deny tests | `policies/test/*` with the official Cedar and Dogwood evaluators (D-009) |
| The Rule of Two is enforced at compile time | `libs/core/test/validate.test.ts` |
| The audit chain detects an edit | `libs/core/test/audit.test.ts` |

All of these run without AWS. What they cannot show is that AWS behaves as the code assumes; section 9 lists
those assumptions.

## 4. Screenshots

Taken with `npx tsx scripts/screenshots.ts` against the fixture preview (`make preview`) in headless Chrome. No
screen logged a console error or an uncaught exception. The files are in `docs/verification/screens/`.

| Screen | Light | Dark |
|---|---|---|
| Connect | [app-light-1-connect.jpg](verification/screens/app-light-1-connect.jpg) | [app-dark-1-connect.jpg](verification/screens/app-dark-1-connect.jpg) |
| Understand | [app-light-2-understand.jpg](verification/screens/app-light-2-understand.jpg) | [app-dark-2-understand.jpg](verification/screens/app-dark-2-understand.jpg) |
| Describe | [app-light-3-describe.jpg](verification/screens/app-light-3-describe.jpg) | [app-dark-3-describe.jpg](verification/screens/app-dark-3-describe.jpg) |
| Describe, a step opened | [app-light-3-describe-step.jpg](verification/screens/app-light-3-describe-step.jpg) | [app-dark-3-describe-step.jpg](verification/screens/app-dark-3-describe-step.jpg) |
| Govern | [app-light-4-govern.jpg](verification/screens/app-light-4-govern.jpg) | [app-dark-4-govern.jpg](verification/screens/app-dark-4-govern.jpg) |
| Run | [app-light-5-run.jpg](verification/screens/app-light-5-run.jpg) | [app-dark-5-run.jpg](verification/screens/app-dark-5-run.jpg) |
| Run log | [app-light-5-run-log.jpg](verification/screens/app-light-5-run-log.jpg) | [app-dark-5-run-log.jpg](verification/screens/app-dark-5-run-log.jpg) |
| Operator request | [app-light-5-run-operator-request.jpg](verification/screens/app-light-5-run-operator-request.jpg) | [app-dark-5-run-operator-request.jpg](verification/screens/app-dark-5-run-operator-request.jpg) |
| Approvals | [app-light-5-approvals.jpg](verification/screens/app-light-5-approvals.jpg) | [app-dark-5-approvals.jpg](verification/screens/app-dark-5-approvals.jpg) |
| Approval | [app-light-5-approval.jpg](verification/screens/app-light-5-approval.jpg) | [app-dark-5-approval.jpg](verification/screens/app-dark-5-approval.jpg) |
| Learn | [app-light-6-learn.jpg](verification/screens/app-light-6-learn.jpg) | [app-dark-6-learn.jpg](verification/screens/app-dark-6-learn.jpg) |

Architecture page at 1920×1080: [overview](verification/screens/architecture-1-overview.jpg),
[workflow run](verification/screens/architecture-2-run.jpg),
[governance](verification/screens/architecture-3-governance.jpg),
[context](verification/screens/architecture-4-context.jpg),
[security and multi-tenancy](verification/screens/architecture-5-security.jpg).

The 2026-12-16 capture includes the full run log (1440×4526 in both themes). A screen with a drawer open is
captured at 1440×900, as a user sees it. The capture waits for Chrome's first tab to be ready.

What the screenshots do not show: sign-in against a real Cognito pool, the live event stream from a running
control plane, and focus outlines and drawers in motion.

## 5. Evaluations

The harness (`evals/`) runs the suite `manifest-discrepancy` (16 extractor cases, 10 investigator cases) against
the model ids pinned in `infra/lib/config.ts`, and gates promotion on the results. It has no offline mode by
design, because an eval against a stub measures nothing. Run on 2026-12-16 without credentials:

```text
$ make eval STAGE=dev
No AWS credentials found: the evaluation runs on the real models in Amazon Bedrock and has called nothing.
```

Exit code 2, which the harness reserves for "nothing was evaluated". The scorers, case parsing and gate logic are
unit-tested (`evals/test/`). No result file exists yet. By default each case runs three times, 78 runs one after
another; no run has been timed.

A deployed stage cannot run the suite or record its result (D-037). The harness runs from a workstation
(`make eval STAGE=<stage>`) and writes `evals/results/`; demo stage 5 shows those files (one per agent, from one
set of workflow sources) when the platform has no record, and records the model ids it takes from them with the
source `harness`. Until the runner job is built (BL-22), the prod gate, which needs a passed evaluation, stays
closed on a deployed stage.

## 6. Security pass

| Check | Command | Result |
|---|---|---|
| Dependency audit | `npm audit` | 0 vulnerabilities |
| Infrastructure scan | cdk-nag (AWS Solutions rules) during `npm run synth`, both stages | no unacknowledged finding; every suppression carries its reason next to the construct |
| Secret scan of the tracked files, staged changes and branch history since `poc-final` | `bash scripts/secret-scan.sh --all` and `--staged` | clean with the existing fixture exceptions in `scripts/secret-scan.allow` |
| Pre-commit gate | lefthook: secret scan, Biome, type check | ran on every commit of the rebuild; none was skipped |

One disclosure: the AWS CDK CLI sends anonymous usage telemetry by default, and the first `cdk synth` runs did so
before it was turned off in `infra/cdk.json`. No credential exists on the machine, so none could be sent; the
payload was not inspected.

## 7. Review passes

Three adversarial reviews ran over the integration work, each finding checked by a second agent that tried to
refute it. The first two:

| Finding | Verdict | Outcome |
|---|---|---|
| A 409 on a resend of a native write closed the entry as failed and released its limit share, though an earlier attempt had landed | Confirmed (reproduced) | Fixed: a refused resend of an open write stays open; tests in `ledger-flow.test.ts` |
| Selecting a policy variant reached prod on any promotion, including of an unrelated workflow or a version compiled before the selection | Confirmed | Fixed: a prod promotion is refused unless the bundle was compiled under the current selection; the prod sync is scoped to the promoted bundle's tools and audited (D-033) |
| The recording alarm's description counted calls; the metric counts records, up to three per call | Confirmed | Fixed: description, runbook and a test pinning both |
| The threat model described the Rule-of-Two check as allowing approval-gated writes | Confirmed | Fixed in `docs/SECURITY.md` |
| A deploy whose migrations fail still succeeds; a migration that drops a column breaks image rollback | Refuted for this range (no stage ever ran an older image) | Closed anyway: a readiness check keeps traffic off an unready task while a ready one exists, and fails the deploy; a load balancer with no healthy target fails open, though on a first deployment no client outside the VPC can reach it yet (D-039). A test enforces expand-then-contract migrations |
| Tenant isolation | No finding | — |

The third, final review covered the documents, the demo, the web app and the control-plane changes after the
first two: 24 findings, 23 confirmed and 1 refuted.

| Finding | Verdict | Outcome |
|---|---|---|
| Nothing in production emitted `run.resumed`, `approval.decided` or `approval.expired`, so a run showed as parked from its first wait until it ended, and the run log called a park after an operator's answer "asked again" | Confirmed (fed the executor's real sequences to the log) | Fixed: the executor records the end of every wait (D-038); the run log decides "asked again" from the events of the same step and element |
| A test promotion re-installed the version's compiled policy option, undoing a selection on test; a selection and a sync could interleave and leave the older option | Confirmed (reproduced) | Fixed: a test promotion keeps the test engine on the selection, and every test sync reads the selection again after writing (D-033) |
| Demo stage 5 could show a passing fallback-model report over a failed primary one, one agent's report as the suite's result, and reports from different workflow sources as one result | Confirmed (reproduced) | Fixed: complete primary-model reports, grouped by the harness bundle hash, with every agent covered (D-037) |
| The run log said an earlier attempt "may have landed" for a first attempt refused by a 409 | Confirmed (reproduced on the executor harness) | Fixed (D-036) |
| The manual rollback `make deploy --from images`, fixing a failed migration with a new one, and `make eval` could not work | Confirmed (the two commands reproduced, the migration from the runner's code) | Fixed: `make deploy FROM=<step>`, `make eval` passes the suite and the stage, and a failed migration is corrected in place (`docs/OPERATIONS.md`) |
| The control plane stored `hasCredential: true` for the sources reached with the platform's own role | Confirmed | Fixed: false for `aws_iam` connections, which are connected at once |
| "A readiness check gates traffic" does not hold when no task is ready | Confirmed | Qualified as above (D-039) |
| The other 15 | 14 confirmed, 1 refuted | The confirmed ones fixed: wording, links and missing test branches in the web app, the command stage 5 prints, its audience line and evidence source, the variant API's summary, and document claims, this file's section 2 among them. The refuted one: a screen-reader concern that a cached query already avoids |

Two more agents then checked those fixes against the code, with mutants of each, and found eleven smaller issues:

| Issue | Outcome |
|---|---|
| A late copy of a wait's record could reopen state the projection had moved past | Fixed at the root: the record's state times out only after the executor function, so a retry follows all of the first invocation's events, and the folds ignore late events of an attempt that has ended (D-038, D-040) |
| `run.parked` and `run.resumed` did not name the element of a `foreach`, so answering one of two elements waiting at once showed the run as running | Fixed: both name the element, the run stays parked while any wait is open, and the run log, run screen and demo name each wait (D-038) |
| The evaluation 409 put the spec's suite, which a tenant or a model writes, into a command people are told to paste into a shell | Fixed: only a plain suite name is printed, anything else as `<suite>` (D-037) |
| Learn's trace used the same words for an escalation and for a request that ended unanswered | Fixed (D-038) |
| The run log said a write refused with the policy session would be sent again, which the step's last attempt does not do | Fixed: the sentence promises no resend (D-036) |
| Five behaviours had no test: the bound on the selection re-check, the harness reports of agents the version does not have, the stage in stage 5's command, stage 1's wording for sources reached with the platform's own role, and a condition and two wordings of the run log | Tests added; each fails on a mutant that brings the defect back |
| Screenshots taken before the run log's last changes | Retaken in both themes on December 16 (section 4) |

Fixing the first at its root found two more. The validator accepted a step time-out of up to 900 s while the
executor function stops at 330 s, and a step's state timed out at the step's time-out exactly, so Step Functions
could time an attempt out just before it reported and retry it beside the invocation that still ran. Both are
fixed (D-040), and every new test was shown to fail on its defect by a mutant or by the code before the change.

The visual review found 27 issues across the screens and diagrams, most of them in what the fixture data said
(three identical approvals of one fee, two ontology versions with one hash) rather than in the layout. A second
review of the retaken screenshots confirmed the fixes and found eleven smaller issues: fixture dates that ran
backwards across screens, wording on the blocked-call card, raw field names in the step drawer, a card stamp that
wrapped, and three finishing issues on the architecture page. Those were fixed and the screenshots retaken again.

Checking the Describe screen also showed that the preview named an evaluation suite that does not exist
(`evals/manifest-discrepancy/smoke`, five cases). It now uses the suite the workflow names, with its 26 cases;
following that thread found the gap recorded as D-037.

### December 16 follow-up

The previous session stopped during its final two verification passes. The follow-up compared compiled routes
with commit `84f6db6` for the reference plan, a standalone gate and an escalation on denial. After following the
new recording tasks, the only changed catches also handle `Bosun.ApprovalExpired` on the existing expiry path.
Feeding two concurrent executor waits to the web log showed the run still waiting after the first answer and
resuming after the second. Refusing every session through the final attempt produced no target writes.

Regression cases reproduced missing standalone gate traces, two active links for one escalated approval and
stale callback delivery. These failed before the fixes and passed afterwards. See D-041. This follow-up did
not repeat the earlier exhaustive mutation runs.

## 8. Evidence owed from the first real runs

To be filled after B-01 to B-03 are cleared, by following `docs/DEMO_RUNBOOK.md` twice from `make demo-reset`.

| Item | Run 1 | Run 2 |
|---|---|---|
| Date, stage, Region | | |
| Model ids called (from `infra/lib/config.ts`) | | |
| Run id and X-Ray trace id | | |
| Allowed tool call: policy decision id | | |
| Denied tool call: policy id and reason | | |
| Approval id, approver, action hash | | |
| Injected failure, and the ledger entry that shows no repeat | | |
| Wall time per stage | | |
| Cost of the run (model, AgentCore, other) | | |
| Evaluation result file | | |

In `demo/evidence/*.json`, a model id with the source `harness` comes from the harness's result files on the
presenter's machine, which stage 5 shows when the platform has no evaluation of the version; the platform never
saw it. Stage 5's note (`evaluation: …`) says which evaluation it showed: the platform's record, the harness's
files, or none. Fill "Model ids called" from the `run-event` and `bundle` entries, and "Evaluation result file"
from that note.

## 9. AWS behaviours to confirm first

These checks need a deployed stage. The two Bedrock integration tests, the demo E2E and `make doctor`
cover only part of this list. The local IAM assertions inspect template policies. Live cross-tenant probes
and gateway failure injection still need a deployed test setup. Record results for Hanse, Northwind and
Studio before claiming the isolation and failure-recovery criteria in §14.2. The brief requests two recorded
demonstrations. The design additionally requires ten consecutive successful rehearsals.

1. **Policy in AgentCore with temporal policies.** The form of the 409 when a temporal policy changes (HTTP
   status or a JSON-RPC error), the order of the policy engine and the interceptors, whether the response
   interceptor sees a denial, and the form of a renewed session id (D-032).
2. **Dogwood in AgentCore.** The event schema it evaluates, the scope of `history`, and the number of temporal
   operators allowed (D-019).
3. **Gateway management.** That `GetGateway` reads back the enforcement mode, and `ListTagsForResource` on a
   gateway (D-026).
4. **Interceptors.** The Lambda event shape, and whether Bosun's headers reach them.
5. **Bedrock application inference profiles.** Converse with a profile ARN, with prompt caching and a guardrail;
   the allowed name alphabet; whether the system profile also needs a grant (D-034).
6. **AWS Context.** The IAM action prefix, the ARN format, tag-based conditions, and the MCP endpoint, signing name
   and tool names (D-011).
7. **Isolation conditions.** An ABAC tag key containing a colon inside `dynamodb:LeadingKeys`, and Step Functions
   execution scoping by tag (D-027).
8. **S3 Object Lock.** A create-only `PutObject` with a checksum on a bucket in compliance mode (D-035).
9. **Traces.** ADOT export from AgentCore Runtime, and the two Transaction Search calls (D-024).
10. **Sandbox and registry.** Aurora PostgreSQL 17.5 availability, and the RDS Data API behaviours the sandbox
    relies on (integer parameters, `CAST(:x AS jsonb)` with null, `LIMIT :limit`).
11. **AgentCore names and scopes.** Name alphabets of gateways and runtimes, and whether `allowedScopes` means any
    of or all of.
12. **Step Functions with the wait records.** That it accepts the compiled `wait_end` states, the nested
    `ended.result.$` path in their payload and the `$.waitEndError` catcher (D-038). Standard ASL, checked only by
    the local checker.
13. **An executor stopped at its time-out.** Which error a Step Functions task gets when Lambda stops the Node.js
    24 executor at its time-out: the guide says newer runtimes report `Sandbox.Timedout` and older ones
    `Lambda.Unknown`, without naming them, and both are retried. Also that the 30 s margins cover a new execution
    environment's start, which Lambda limits to 10 s, and the invocation's round trip (D-040).
14. **Approval escalation.** Let the first role time out. Confirm only the second role can decide, the callback
    resumes the intended execution once, and the audit shows one escalation and one decision (D-041).
