# Blocked items

Things the rebuild could not do without the product owner. Each entry says what is blocked, why, what was built
around it, and the exact steps that unblock it. Everything else continued.

Last updated: 2026-12-16.

## B-01 No AWS credentials on this machine

On 2026-12-16 the profile list was still empty and STS returned `NoCredentials`. Both `make doctor` and
`make eval STAGE=dev` exited 2 before making any model call. The account plan has not been independently checked.

**Original checks (2026-12-13).**

| Command | Result |
|---|---|
| `aws --version` | `aws-cli/2.43.7` is installed |
| `aws configure list-profiles` | empty: no profile exists |
| `aws sts get-caller-identity` | `NoCredentials: Unable to locate credentials` |
| `env` (names only) | no `AWS_*` variable is set |

**Why it is blocked.** Creating a profile means signing in (`aws configure sso` or `aws login`), which needs the
product owner at a browser. Entering credentials is theirs to do, so nothing was configured.

**What this stops.** Every step that touches AWS:

- verifying the Region and model access with real API calls (Phase 0, steps 3 and 4);
- creating the budget and the tagged resources (Phase 0, step 5);
- `make deploy`, integration tests against the `dev` stage, the end-to-end test on a real model;
- the two full demo runs and their evidence, the evaluation run, the cost of one run;
- `make destroy` followed by a redeploy.

**What was built around it.** All code, infrastructure-as-code, policies, tests that need no AWS, the web app,
the architecture page and the documentation. `cdk synth` needs no account and runs in CI. The integration and
end-to-end tests exist. They skip unless `BOSUN_INTEGRATION=1` (`make test-integration`) or `BOSUN_E2E=1`
(`make test-e2e`) is set, even where credentials are present, and their names say so.

**To unblock.**

1. Do B-02 first (the account plan).
2. Create a profile with IAM Identity Center, not long-lived keys:
   ```bash
   aws configure sso --profile bosun-dev
   ```
3. Check it:
   ```bash
   aws sts get-caller-identity --profile bosun-dev
   ```
4. Then follow `docs/OPERATIONS.md`, section "Deploy". It starts with `make doctor`, which repeats the Region and
   model checks with real calls and prints the results; `npx tsx scripts/doctor.ts --markdown` prints them as a
   table to paste into `docs/ENVIRONMENT.md`.

## B-02 The AWS account is on the free plan

**What is known.** The product owner stated on 2026-12-12 that their one AWS account is on the free plan with
about $100 in credits, and that they will upgrade it themselves (`SYSTEM_DESIGN.md` §13.2).

**Why it is blocked.** Amazon Bedrock AgentCore is available only on the paid plan, and the gateway, runtime,
identity and policy engine all depend on it. The upgrade starts real charges and cannot be undone, so it is the
product owner's action.

**To unblock.** In the Billing console: earn the remaining activity credits first, then choose "Upgrade plan".
The deployment creates the budget alarm (B-01 step 4) before anything else.

## B-03 AWS Greenlight preview access is not confirmed

**What is known.** The Greenlight FAQ requires "an AWS account with preview access". How access is granted or
checked is not documented, and it cannot be tested without B-01 and B-02.

**What was built around it.** Greenlight is used only at design time, in the pack studio. The policy pack in
`policies/` is plain Cedar and Dogwood text, tested locally with the official Cedar and Dogwood evaluators, and
deployed by IaC. Enforcement at the gateway does not depend on Greenlight. The pack's verification report is a
file that the studio step writes; until that step has run, the pack is labelled "tested, not verified" in the
product.

**To unblock.** After B-01 and B-02, follow `docs/DEMO_RUNBOOK.md`, section "Pack studio setup".

## B-04 The proof job for custom policies is not built

**Why.** It needs the Rust toolchain and the cvc5 solver to build Cedar's symbolic compiler, and assumption A-33
(that the compiler accepts AgentCore's policy sets) can only be tested with a deployed gateway. Neither is
available here, and installing a system toolchain was not something to do unattended.

**What was built around it.** The custom-policy path runs every step except the proof (draft, validate, replay,
confirm) and labels the result "analysed", which is the fallback the design names for this case. The proof step
is one interface with no implementation behind it; see `docs/BACKLOG.md`, item BL-01.

## B-05 Docker is not installed (worked around, no action needed)

**What was checked (2026-12-13).** `docker --version` → command not found.

**What was built around it.** Images are built in AWS CodeBuild during `make deploy` (`docs/DECISIONS.md`, D-016),
so a local Docker daemon is not needed to deploy. It is still useful for running the control plane image locally;
that is optional.

