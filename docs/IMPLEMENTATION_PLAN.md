# Implementation plan

Turns `SYSTEM_DESIGN.md` into work packages. Scope is Phase A of the design's roadmap (§14.2); see
`docs/DECISIONS.md` D-004 for what that leaves out.

Status values: **done** (built and its local checks pass), **built, not run on AWS** (code and local tests exist;
nothing was deployed, see `docs/BLOCKED.md`), **not built**. Updated 2026-12-16. What each
package leaves out is in `docs/BACKLOG.md`, and the local checks are in `docs/VERIFICATION.md`.

## Phase A closeout, 2026-12-16

- [x] Recover both review rounds in the original worktree and check AWS identity. No profile or credentials (B-01).
- [x] Check the executor, compiled routes, wait projections and web log together. Fixed standalone gate traces,
  stale escalation links and callback delivery order (D-041).
- [x] Retake the 22 fixture and five architecture screenshots. Capture the full run log in both themes.
- [x] Local CI and security checks passed. Vitest passed 2,238 cases and skipped three AWS cases. All 12
  architecture checks passed. See [verification](VERIFICATION.md) and [handoff](HANDOFF.md).
- [ ] Deploy, exercise real models, rehearse twice and verify teardown after AWS access is available.

## Slices

The build follows the demo stages, so that one run works end to end early and each slice deepens it.

| Slice | What works at the end of it | Demo stages |
|---|---|---|
| S1 One governed run | A manifest triggers the workflow; the extraction step calls a real model; deterministic steps call the sandbox TMS through the gateway; one policy permits a read and denies everything else | 7 (allowed) |
| S2 Deny and approve | The third fee is denied by the cumulative limit; the denial becomes an approval request; an approver decides; the call goes through in the approved lane | 7 (denied, approval) |
| S3 Recover | A committed write whose response was dropped is reconciled from the ledger, not repeated; a killed step resumes | 7 (failure and recovery) |
| S4 Author | Connections, ontology review, context queries, workflow drafting from a sentence, compilation, policy selection and a custom policy | 1 to 6 |
| S5 Observe and improve | Trace, audit chain, cost per step, online evaluation, a refinement proposal | 8 |

Each slice is "done" only when it has run on AWS. Without credentials, the slices were built in this order and
checked with the tests that need no AWS, so **no slice is done yet**: all five are built, not run on AWS.

## Work packages

| WP | Package | Contents | Depends on | Slice | Status |
|---|---|---|---|---|---|
| WP-00 | repository root | Workspaces, TypeScript, Biome, Vitest, Makefile, hooks, CI, secret scan | — | all | done |
| WP-01 | `libs/contracts` | Schemas and types: Workflow Spec, agent configuration, release bundle, signed run context, run events, ledger entry, approval, policy records, API payloads, stage config | WP-00 | S1 | built, not run on AWS |
| WP-02 | `libs/core` | Expressions, spec validation, compiler to Amazon States Language, business rules, action hash, ledger protocol, approval rules, retry with backoff and jitter, money in minor units, cost | WP-01 | S1–S3 | built, not run on AWS |
| WP-03 | `libs/policy-kit`, `policies/` | Cedar and Dogwood evaluation and replay; the freight pack: baseline, variants, ceiling set, tests, replay fixtures | WP-01 | S1–S2 | built, not run on AWS |
| WP-04 | `services/sandbox-tms`, `demo/seed` | Sandbox TMS with a change log and the "commit, then drop the response" switch; OpenAPI definition for the gateway target; seed data | WP-00 | S1, S3 | built, not run on AWS |
| WP-05 | `infra/` | Stacks: guardrails, cell, pool baseline, tenant slice, sandbox, web hosting; cdk-nag; assertion tests | WP-01 | S1 | built, not run on AWS |
| WP-06 | `services/interceptor` | Gateway request and response interceptors: run-context check, idempotency ledger, approval tokens, durable limits | WP-02 | S1–S3 | built, not run on AWS |
| WP-07 | `services/executor` | Step handlers for Step Functions: model step, tool step, rule step, agent step, approval wait, compensation; run events | WP-02 | S1–S3 | built, not run on AWS |
| WP-08 | `agents/host`, `agents/sops` | Generic Strands agent host for AgentCore Runtime; SOPs for the extractor and the investigator | WP-02 | S1, S4 | built, not run on AWS |
| WP-09 | `services/control-plane` | Registry with row-level security, sign-in, API, compile and release, deployer, trigger admission, approvals, run projector, drafting, policy path, ontology registry, live run stream | WP-02, WP-03 | S1–S5 | built, not run on AWS |
| WP-10 | `web/` | The web app: Connect, Understand, Describe, Govern, Run, Learn, approvals inbox | WP-01 | S4–S5 | built, not run on AWS |
| WP-11 | `context/` | Core ontology of the freight pack, source configurations, context setup | WP-01 | S4 | built, not run on AWS |
| WP-12 | `evals/` | Evaluation datasets, harness, promotion gate. The job that runs a suite for a deployed stage and records its result is not built (D-037, BL-22) | WP-02 | S5 | built, not run on AWS |
| WP-13 | `demo/` | Demo runner, architecture page, runbook | all | all | built, not run on AWS |
| WP-14 | `docs/` | Operations, security, verification, handoff; design brought in line with the build | all | all | done |

## Order

1. WP-00, then WP-01. Everything else imports the contracts.
2. In parallel: WP-02, WP-03, WP-04, WP-05, WP-10 (against the API contract), WP-11.
3. In parallel: WP-06, WP-07, WP-08, WP-09, WP-12.
4. WP-13, then WP-14 and verification.

## Interfaces between packages

- **Contracts first.** A package talks to another only through a type in `libs/contracts`. A change there is a
  change to every consumer, so it is made in one commit with them.
- **Ports for I/O.** `libs/core` takes clocks, stores, signers and clients as arguments. Services provide the AWS
  implementations. Tests provide in-memory ones. No in-memory implementation is reachable from a deployed stage.
- **Names.** Resource names, tags and model ids come from `infra/lib/config.ts`. Code receives them as environment
  variables; nothing else hard-codes an ARN, a Region or a model id.

## Definition of done per package

Lint and format clean; `tsc` strict clean; unit tests for logic; contract tests for every API and tool; for
anything with a side effect, a test that a retry does not repeat it; no `TODO` without an item in
`docs/BACKLOG.md`.
