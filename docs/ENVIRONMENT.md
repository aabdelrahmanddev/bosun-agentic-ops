# Environment

What the build ran on and what the deployment targets. No secret is recorded here or anywhere in the repository.

Last updated: 2026-12-16.

## AWS access

| Item | Value | Evidence |
|---|---|---|
| AWS CLI | 2.43.7, installed | `aws --version` |
| Profile | **none** | `aws configure list-profiles` returned nothing |
| Account id | **unknown** | `aws sts get-caller-identity` returned `NoCredentials` |
| Account plan | Free plan, to be upgraded by the product owner | Stated by the product owner on 2026-12-12 |

No AWS call succeeded during the build. See `docs/BLOCKED.md`, B-01 and B-02. Once a profile exists, `make doctor`
runs the live checks and prints their results, marking each failure `FAIL`; it writes no file.
`npx tsx scripts/doctor.ts --markdown` prints the same results as a Markdown table: paste it here and fill in the
"live check" column of the tables below from it.

## Region

| Stage | Region | Why |
|---|---|---|
| `dev` | us-east-1 | Same as `demo`, so what is tested is what is shown |
| `demo` | us-east-1 | Confirmed by the product owner on 2026-12-12. Greenlight reads AWS Context only in this Region |
| production (not built) | eu-west-1 | Confirmed by the product owner on 2026-12-12. The only EU Region with AWS Context |

Service availability in us-east-1:

| Service | Documented | Read on | Live check |
|---|---|---|---|
| Amazon Bedrock AgentCore: Runtime, Gateway, Identity, Policy, Observability | Yes | 2026-12-12 | not run |
| AWS Context | Yes (us-east-1, us-west-2, eu-west-1) | 2026-12-12 | not run |
| AWS Greenlight (preview) | Yes; needs preview access | 2026-12-13 | not run; access unconfirmed (B-03) |
| Amazon Bedrock inference profiles `us.anthropic.claude-sonnet-5-5`, `us.anthropic.claude-haiku-5-5` | Yes | 2026-12-12 | not run |
| Amazon Bedrock Guardrails | Yes | prior knowledge | not run |
| Step Functions, Lambda, DynamoDB, S3 Object Lock, KMS, EventBridge, SQS, Cognito, Aurora Serverless v2 | Yes | prior knowledge | not run |

AgentCore Memory is not used: the design keeps no long-term agent memory (TD-14).

## Models

Pinned in `infra/lib/config.ts` and passed to every component as configuration. No model id appears anywhere else.

| Role | Model id | Fallback |
|---|---|---|
| Extraction and other single-call steps | `us.anthropic.claude-haiku-5-5` | `us.anthropic.claude-sonnet-5-5` |
| Agents, workflow and policy drafting, evaluation judge | `us.anthropic.claude-sonnet-5-5` | `us.anthropic.claude-haiku-5-5` |

Access was not confirmed with an invocation. `make doctor` sends one short request to each.

## Accounts per stage

The design uses three accounts for the demo: the cell, one pool account, and one for the sandbox systems.
`infra/lib/config.ts` maps each role to an account. The `dev` stage maps all three to one account, because the
product owner has one. The stacks, roles and boundaries are the same; only the account boundary is missing in `dev`.

## Cost guardrails

| Guardrail | Value | Where |
|---|---|---|
| Monthly budget | $100, the figure in `SYSTEM_DESIGN.md` §13.2 | `infra/lib/guardrails-stack.ts` |
| Alerts | 60 % actual, 85 % actual, 100 % forecast, by e-mail to the address in the stage config | same |
| Tags on every resource | `project=workflow-os`, `env=<stage>`, `owner=<from stage config>` | `infra/bin/bosun.ts` |
| Teardown | `make destroy STAGE=dev` | `Makefile` |

The $85 alert requires manual teardown. The stack has no budget action that stops spending automatically.

## Local toolchain

| Tool | Version | Note |
|---|---|---|
| Node.js | 24.22 | `.nvmrc` pins 24 |
| npm | 11.19 | workspaces |
| TypeScript | 7.0 | strict |
| AWS CDK CLI | 2.1150 (project dependency) | run through `npm run synth` |
| Docker | not installed | Not needed: `make deploy` builds the two container images in AWS CodeBuild (D-016, B-05), and `cdk synth` does not need it |
| Rust, cvc5 | not installed | Needed only by the proof job (B-04) |
